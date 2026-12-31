import { AppState, InteractionManager } from "react-native";
import { Image } from "expo-image";
import {
  FEATURE_INTELLIGENT_PREFETCH,
  MESSAGES_PER_PAGE,
  IMAGE_PREFETCH_COUNT,
  PREFETCH_ROOM_WARM_COUNT,
  PREFETCH_MAX_CONCURRENT,
  PREFETCH_MEDIA_MAX_CONCURRENT,
  PREFETCH_IDLE_DELAY_MS,
} from "@/src/lib/constants";
import { cacheService } from "@/src/services/cacheService";
import { connectivity } from "@/src/services/connectivity";
import { messageService } from "@/src/services/messageService";
import { useChatStore } from "@/src/stores/chatStore";
import { diag } from "@/src/lib/diagnostics";
import { useRoomStore } from "@/src/stores/roomStore";
import { useRoomOpenStats } from "@/src/stores/roomOpenStats";
import type { MessageAttachment, MessageWithMeta } from "@/src/types";

// Speculative work is isolated from foreground sync and never swaps a chat
// window or advances a cursor. The scheduler owns only disposable requests.
export type PrefetchTier = "CRITICAL" | "HIGH" | "NORMAL" | "LOW" | "IDLE";
type PrefetchLane = "data" | "media";

export interface PrefetchTask {
  /** Dedup id — a queued/in-flight task with the same key is not re-added. */
  key: string;
  /** Cancellation group, e.g. `press` / `launch` / `list` / `room:${id}`. */
  scope: string;
  tier: PrefetchTier;
  /** Concurrency lane (independent caps). Defaults to "data". */
  lane?: PrefetchLane;
  /** Delegates to existing services; must honor the AbortSignal. */
  run: (signal: AbortSignal) => Promise<void>;
}

const TIER_RANK: Record<PrefetchTier, number> = {
  CRITICAL: 0,
  HIGH: 1,
  NORMAL: 2,
  LOW: 3,
  IDLE: 4,
};

const queue: PrefetchTask[] = [];
const running = new Map<string, { task: PrefetchTask; controller: AbortController }>();
const laneCap: Record<PrefetchLane, number> = {
  data: PREFETCH_MAX_CONCURRENT,
  media: PREFETCH_MEDIA_MAX_CONCURRENT,
};

let paused = false;
let quietUntil = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let appStateBound = false;

function available() {
  return !paused && connectivity.isOnline() && AppState.currentState === "active";
}

function ready(signal: AbortSignal) {
  return !signal.aborted && available() && Date.now() >= quietUntil;
}

function abortRunning() {
  for (const { controller } of running.values()) controller.abort();
  running.clear();
}

function bindAppState() {
  if (appStateBound) return;
  appStateBound = true;
  AppState.addEventListener("change", state => {
    if (state === "active") pump();
    else abortRunning();
  });
}

// Ordered insert: tier rank, then FIFO within a tier (stable by arrival).
function enqueue(task: PrefetchTask): void {
  const rank = TIER_RANK[task.tier];
  let i = queue.length;
  while (i > 0 && TIER_RANK[queue[i - 1].tier] > rank) i--;
  queue.splice(i, 0, task);
}

function pump(): void {
  if (!available() || queue.length === 0) return;
  const delay = quietUntil - Date.now();
  if (delay > 0) {
    if (!idleTimer) idleTimer = setTimeout(() => {
      idleTimer = undefined;
      pump();
    }, delay);
    return;
  }

  const counts = { data: 0, media: 0 };
  for (const { task } of running.values()) counts[task.lane ?? "data"]++;
  for (let i = 0; i < queue.length;) {
    const task = queue[i];
    const lane = task.lane ?? "data";
    if (counts[lane] >= laneCap[lane]) {
      i++;
      continue;
    }
    queue.splice(i, 1);
    counts[lane]++;
    start(task);
  }
}

function start(task: PrefetchTask) {
  const controller = new AbortController();
  running.set(task.key, { task, controller });
  const execute = async () => {
    const started = Date.now();
    try {
      if (ready(controller.signal)) await task.run(controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) console.error(`[prefetchService] ${task.key}`, err);
    } finally {
      // A cancelled job can finish after another account scheduled the same key.
      if (running.get(task.key)?.controller === controller) {
        running.delete(task.key);
        diag.observe("prefetch.duration.ms", Date.now() - started, { tier: task.tier });
        diag.gauge("prefetch.running", running.size);
        setTimeout(pump, 0);
      }
    }
  };
  if (task.tier === "CRITICAL") void execute();
  else InteractionManager.runAfterInteractions(() => void execute());
}

// Warm-set selection (recency + frequency + bookmarked, §2)
// ---------------------------------------------------------------------------
let lastListKeys: string[] = [];

function computeWarmRoomIds(): string[] {
  const rooms = useRoomStore.getState().rooms;
  if (rooms.length === 0) return [];

  // The list is already sorted bookmarked-first then by last_message_at, so the
  // top slice is the best cheap recency predictor (§2.1/§2.2).
  const ids = new Set<string>();
  for (let i = 0; i < rooms.length && ids.size < PREFETCH_ROOM_WARM_COUNT; i++) {
    ids.add(rooms[i].room_id);
  }
  // The list already puts bookmarks first. Bound the batch even for many pins.
  // Blend in up to 2 "frequent but not recent" rooms (§2.3), still visible.
  const frequent = useRoomOpenStats.getState().topRoomIds(2);
  for (const id of frequent) {
    if (rooms.some((r) => r.room_id === id)) ids.add(id);
  }
  return Array.from(ids);
}

// ---------------------------------------------------------------------------
// Task factories — delegate-only warming (§2.8, §3.3, §4)
// ---------------------------------------------------------------------------

function roomWarmRun(roomId: string) {
  return async (signal: AbortSignal): Promise<void> => {
    const ownerId = useRoomOpenStats.getState().ownerId;
    // Only warm cold SQLite rooms. Web and an active room already have an
    // on-demand network path. Never run a second full sync against that path.
    const eligible = () => !!ownerId && ready(signal) && cacheService.canQueue(ownerId) &&
      useRoomOpenStats.getState().ownerId === ownerId &&
      useRoomStore.getState().rooms.some(room => room.room_id === roomId) &&
      useChatStore.getState().activeRoomId !== roomId &&
      !useChatStore.getState().loadingByRoom[roomId] &&
      !useChatStore.getState().history[roomId];
    if (!eligible()) return;
    const cached = await cacheService.getRoomMessages(roomId, 1);
    if (!eligible()) return;
    if (cached.length) {
      diag.count("prefetch.hit", 1, { kind: "room" });
      return;
    }
    const rows = await messageService.getMessages(roomId, undefined, signal);
    if (eligible() && rows.length) cacheService.saveMessages(rows);
  };
}

function collectImageUrls(rows: MessageWithMeta[]): string[] {
  const urls: string[] = [];
  for (const m of rows) {
    if (urls.length >= IMAGE_PREFETCH_COUNT) break;
    const attachments = m.attachments as MessageAttachment[] | null;
    if (!Array.isArray(attachments)) continue;
    for (const a of attachments) {
      if (urls.length >= IMAGE_PREFETCH_COUNT) break;
      if (a.kind != null && a.kind !== "image") continue;
      if (typeof a.url === "string" && a.url.startsWith("http")) urls.push(a.url);
    }
  }
  return urls;
}

// expo-image has no cancellation API for an already dispatched prefetch.
// Issue one URL per lane, checking the account/task fence between images.
async function warmImages(rows: MessageWithMeta[], signal: AbortSignal) {
  for (const url of collectImageUrls(rows)) {
    if (!ready(signal)) return;
    try {
      await Image.prefetch(url);
    } catch {
      // Optional disk warming must not block the next thumbnail.
    }
  }
}

export const prefetchService = {
  /**
   * Enqueue a task (fire-and-forget). De-dupes by `key`. No-op when the flag is
   * off or the key is already queued/in-flight.
   */
  schedule(task: PrefetchTask): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    if (running.has(task.key) || queue.some(item => item.key === task.key)) {
      diag.count("prefetch.deduped", 1, { tier: task.tier });
      return;
    }
    bindAppState();
    enqueue(task);
    if (task.tier === "LOW" || task.tier === "IDLE") {
      quietUntil = Date.now() + PREFETCH_IDLE_DELAY_MS;
    }
    diag.count("prefetch.scheduled", 1, { tier: task.tier });
    pump();
  },

  /** Abort/drop a single task by key. */
  cancel(key: string): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    const idx = queue.findIndex((t) => t.key === key);
    if (idx !== -1) queue.splice(idx, 1);
    running.get(key)?.controller.abort();
    running.delete(key);
    diag.count("prefetch.cancelled", 1);
    if (queue.length) setTimeout(pump, 0);
  },

  cancelScope(scope: string): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    for (const task of [...queue, ...Array.from(running.values(), entry => entry.task)]) {
      if (task.scope === scope) this.cancel(task.key);
    }
  },

  cancelAll(): void {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    quietUntil = 0;
    queue.length = 0;
    lastListKeys = [];
    abortRunning();
  },

  noteActivity(): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    quietUntil = Date.now() + PREFETCH_IDLE_DELAY_MS;
    if (running.size) abortRunning();
    if (queue.length && !idleTimer) pump();
  },

  // -------------------------------------------------------------------------
  // High-level triggers (thin factories over schedule)
  // -------------------------------------------------------------------------

  /** Warm one room's newest window. `scope`/`tier` set the cancellation group. */
  warmRoom(
    roomId: string,
    opts?: { tier?: PrefetchTier; scope?: string }
  ): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    const scope = opts?.scope ?? `room:${roomId}`;
    this.schedule({
      key: `room:${roomId}`,
      scope,
      tier: opts?.tier ?? "NORMAL",
      run: roomWarmRun(roomId),
    });
  },

  /** Recompute the warm set and enqueue any newly-hot rooms (list-change diff). */
  warmRoomList(): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    const ids = computeWarmRoomIds();
    // Cancel queued (not-yet-started) warms that dropped out of the set.
    for (const prev of lastListKeys) {
      if (!ids.includes(prev)) this.cancel(`room:${prev}`);
    }
    lastListKeys = ids;
    for (const id of ids) this.warmRoom(id, { tier: "LOW", scope: "list" });
  },

  /** Warm the window around a search-jump target (Phase 9 `?focus=&at=`). */
  warmSearchAround(roomId: string, at: string): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    this.schedule({
      key: `search:${roomId}:${at}`,
      scope: `room:${roomId}`,
      tier: "HIGH",
      lane: "media",
      run: async (signal) => {
        const win = await cacheService.getRoomMessagesAround(
          roomId,
          at,
          MESSAGES_PER_PAGE
        );
        if (!ready(signal)) return;
        // The jump pipeline owns around-fetch. Only warm cached thumbnails.
        await warmImages(win, signal);
      },
    });
  },

  /** Warm expo-image's disk cache for a room's newest image attachments. */
  warmRoomMedia(
    roomId: string,
    opts?: { tier?: PrefetchTier; scope?: string }
  ): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    const scope = opts?.scope ?? `room:${roomId}`;
    this.schedule({
      key: `media:room:${roomId}`,
      scope,
      tier: opts?.tier ?? "NORMAL",
      lane: "media",
      run: async (signal) => {
        const rows = await cacheService.getRoomMessages(
          roomId,
          MESSAGES_PER_PAGE
        );
        if (!ready(signal)) return;
        await warmImages(rows, signal);
      },
    });
  },

  /**
   * Re-evaluate the warm set after a wakeup (reconnect/foreground/list change).
   * Called from the same seam as `outboxService.poke()` / `mediaService.poke()`.
   */
  poke(_reason?: string): void {
    if (!FEATURE_INTELLIGENT_PREFETCH) return;
    this.warmRoomList();
  },

  /** Suspend draining (AppState background / NetInfo offline / low battery). */
  pause(): void {
    paused = true;
    abortRunning();
  },

  /** Resume draining and re-pump. */
  resume(): void {
    paused = false;
    pump();
  },
};

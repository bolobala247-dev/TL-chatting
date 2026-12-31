import { create } from "zustand";
import { Image } from "expo-image";
import type {
  Message,
  MessageAttachment,
  MessageRecall,
  MessageWithMeta,
  RoomParticipant,
  RoomParticipantWithProfile,
} from "@/src/types";
import { messageService } from "@/src/services/messageService";
import { cacheService } from "@/src/services/cacheService";
import {
  MESSAGES_PER_PAGE,
  MESSAGE_WINDOW_SIZE,
  ROOM_CACHE_TRIM_SIZE,
  MAX_CACHED_ROOMS,
  FEATURE_MEDIA_PIPELINE,
  IMAGE_PREFETCH_COUNT,
} from "@/src/lib/constants";

type ReactionPatch = { user_id: string; emoji: string };
type VotePatch = { user_id: string; option_index: number };

// Per-message upload progress (Phase 7B): done/total tasks + failed count.
type UploadProgress = { done: number; total: number; failed: number };

interface ChatState {
  // Detached history never replaces the live sync/pagination window.
  history: Record<string, MessageWithMeta[] | undefined>;
  setHistory: (roomId: string, rows?: MessageWithMeta[]) => void;
  messages: Record<string, MessageWithMeta[]>;
  // Per-room loading so pagination in one room never blocks another
  loadingByRoom: Record<string, boolean>;
  // null = page one failed, string = failed history cursor, undefined = OK.
  failedPage: Record<string, string | null | undefined>;
  hasMore: Record<string, boolean>;
  activeRoomId: string | null;
  // Participants cached per room: header + read-receipt watermarks
  participantsByRoom: Record<string, RoomParticipantWithProfile[]>;
  // Media pipeline (Phase 7B): live upload progress keyed by message id.
  // RAM-only render annotation — durable truth lives in upload_queue.
  uploadProgress: Record<string, UploadProgress>;

  setActiveRoom: (roomId: string | null) => void;
  fetchMessages: (roomId: string, cursor?: string) => Promise<void>;
  addMessage: (message: Message) => void;
  updateMessage: (message: Message) => void;
  applyRecall: (event: MessageRecall) => void;
  removeMessage: (messageId: string, roomId: string) => void;
  addOptimisticMessage: (message: MessageWithMeta) => void;
  replaceOptimisticMessage: (tempId: string, message: Message) => void;
  // Outbox (Phase 5A, §11.1) — additive; flag-off never touches these.
  // enqueueOptimistic generalizes addOptimisticMessage (RAM prepend + durable
  // persist); markMessageSent generalizes replaceOptimisticMessage (adopt the
  // server row, clear the send-state annotation); markMessageFailed parks the
  // RAM row as failed (durable state is written by the worker via the repo).
  enqueueOptimistic: (message: MessageWithMeta) => Promise<void>;
  markMessageSent: (serverRow: Message) => void;
  markMessageFailed: (id: string) => void;
  // Media pipeline (Phase 7B) — additive; flag-off never touches these.
  // setUploadProgress drives the "n/N" pending footer; applyAttachmentsPatch
  // swaps a bubble's attachments in RAM (staged → remote at the completion
  // gate — same id, so expo-image transitions seamlessly); markMessagePending
  // is the RAM mirror of a media retry (failed → pending, no outbox write).
  setUploadProgress: (messageId: string, progress: UploadProgress | null) => void;
  applyAttachmentsPatch: (
    roomId: string,
    messageId: string,
    attachments: MessageAttachment[],
    mediaUrl: string | null
  ) => void;
  markMessagePending: (id: string) => void;
  // Dumb setter for the incremental-sync path (Phase 4): syncService merges
  // the server delta (repository-owned merge) then hands back the finished
  // window. The store just swaps the array — no merge logic lives here.
  setRoomMessages: (roomId: string, rows: MessageWithMeta[]) => void;
  applyReactionChange: (
    roomId: string,
    messageId: string,
    reaction: ReactionPatch,
    kind: "add" | "remove"
  ) => void;
  applyVoteChange: (
    roomId: string,
    messageId: string,
    vote: VotePatch,
    kind: "add" | "remove"
  ) => void;
  setRoomParticipants: (
    roomId: string,
    participants: RoomParticipantWithProfile[]
  ) => void;
  applyParticipantUpdate: (participant: RoomParticipant) => void;
  reset: () => void;
}

// ---------------------------------------------------------------------------
// Module-level (non-reactive) bookkeeping — no component ever renders from it.
// ---------------------------------------------------------------------------

// In-flight fetch dedup, keyed `${roomId}|${cursor}`. Lets the room list
// prefetch page 1 on press without racing the mount fetch into a duplicate
// request. Only *concurrent* requests dedup — a completed fetch never blocks
// a fresh one, so no realtime gap can hide behind a stale skip.
// Remember mutations that race the server snapshot. Hydrated rows are
// deliberately NOT mutations: a fresh empty response must clear stale cache.
type PageChange = "insert" | "update" | "delete";
const inFlightFetches = new Map<string, Map<string, PageChange>>();
let generation = 0;

function noteChange(roomId: string, id: string, change: PageChange) {
  const changes = inFlightFetches.get(`${roomId}|`);
  if (!changes || (change === "update" && changes.has(id))) return;
  changes.set(id, change);
}

// LRU recency stamps per room, used to pick eviction victims.
const lruStamp = new Map<string, number>();

// Immutably replaces one room's message array (shared patch helper).
function withRoomMessages(
  state: ChatState,
  roomId: string,
  rows: MessageWithMeta[]
): Pick<ChatState, "messages"> {
  return { messages: { ...state.messages, [roomId]: rows } };
}

// Immutably patches a single cached message; returns the state untouched
// when the message isn't in memory (realtime event for an evicted room).
function withPatchedMessage(
  state: ChatState,
  roomId: string,
  messageId: string,
  patch: (m: MessageWithMeta) => MessageWithMeta
): Partial<ChatState> {
  const changes: Partial<ChatState> = {};
  for (const key of ["messages", "history"] as const) {
    const rows = state[key][roomId];
    if (!rows?.some(m => m.id === messageId)) continue;
    const updated = rows.map(m => m.id === messageId ? patch(m) : m);
    if (key === "messages") changes.messages = { ...state.messages, [roomId]: updated };
    else changes.history = { ...state.history, [roomId]: updated };
  }
  return changes.messages || changes.history ? changes : state;
}

// Warm expo-image's disk/memory cache for the newest image attachments of a
// just-applied page/delta (design §8 step 4, roadmap §14 hook). Module-scope
// helper — NOT mediaService — so the store gains no service import (and no
// cycle: mediaService reads this store via getState()). Fire-and-forget;
// prefetch failures are invisible (the bubble just loads on scroll as today).
function prefetchAlbumImages(rows: MessageWithMeta[]): void {
  if (!FEATURE_MEDIA_PIPELINE) return;
  const urls: string[] = [];
  for (const m of rows) {
    if (urls.length >= IMAGE_PREFETCH_COUNT) break;
    const attachments = m.attachments as MessageAttachment[] | null;
    if (!Array.isArray(attachments)) continue;
    for (const a of attachments) {
      if (urls.length >= IMAGE_PREFETCH_COUNT) break;
      if (a.kind != null && a.kind !== "image") continue;
      if (typeof a.url === "string" && a.url.startsWith("http")) {
        urls.push(a.url);
      }
    }
  }
  if (urls.length === 0) return;
  try {
    void Image.prefetch(urls);
  } catch {
    // best-effort cache warm only
  }
}

export const useChatStore = create<ChatState>((set, get) => ({
  history: {},
  messages: {},
  setHistory: (roomId, rows) => set(state => {
    const history = { ...state.history };
    if (rows?.length) history[roomId] = rows;
    else delete history[roomId];
    return { history };
  }),
  loadingByRoom: {},
  failedPage: {},
  hasMore: {},
  activeRoomId: null,
  participantsByRoom: {},
  uploadProgress: {},

  // Besides switching the active room, this is where the bounded cache is
  // enforced: the room being left is trimmed to its re-open window and
  // least-recently-used rooms beyond MAX_CACHED_ROOMS are evicted. Both are
  // safe because a room mount always refetches page 1 (fetchMessages without
  // cursor replaces the array), so trimmed history never survives a re-open.
  setActiveRoom: (roomId) => {
    if (roomId) lruStamp.set(roomId, Date.now());

    set((state) => {
      const prev = state.activeRoomId;
      let messages = state.messages;
      let hasMore = state.hasMore;
      let loadingByRoom = state.loadingByRoom;
      let failedPage = state.failedPage;
      let participantsByRoom = state.participantsByRoom;

      // Trim the room we're leaving — never the active one, so trimming can
      // never yank rows out from under maintainVisibleContentPosition.
      if (prev && prev !== roomId) {
        const rows = messages[prev];
        if (rows && rows.length > ROOM_CACHE_TRIM_SIZE) {
          messages = {
            ...messages,
            [prev]: rows.filter((m, i) => i < ROOM_CACHE_TRIM_SIZE || m.outbox_status),
          };
          // Older pages were dropped — pagination must refetch them
          hasMore = { ...hasMore, [prev]: true };
        }
      }

      // Evict coldest rooms above the cap (the new active room is exempt).
      const cached = Object.keys(messages);
      if (cached.length > MAX_CACHED_ROOMS) {
        const victims = cached
          .filter((id) => id !== roomId)
          .sort((a, b) => (lruStamp.get(a) ?? 0) - (lruStamp.get(b) ?? 0))
          .slice(0, cached.length - MAX_CACHED_ROOMS);
        if (victims.length > 0) {
          messages = { ...messages };
          hasMore = { ...hasMore };
          loadingByRoom = { ...loadingByRoom };
          failedPage = { ...failedPage };
          participantsByRoom = { ...participantsByRoom };
          for (const id of victims) {
            delete messages[id];
            delete hasMore[id];
            delete loadingByRoom[id];
            delete failedPage[id];
            delete participantsByRoom[id];
            lruStamp.delete(id);
          }
        }
      }

      return {
        activeRoomId: roomId,
        messages,
        hasMore,
        loadingByRoom,
        failedPage,
        participantsByRoom,
      };
    });
  },

  fetchMessages: async (roomId, cursor) => {
    const flightKey = `${roomId}|${cursor ?? ""}`;
    if (inFlightFetches.has(flightKey)) return;
    const changes = new Map<string, PageChange>();
    let received = false;
    const started = generation;
    inFlightFetches.set(flightKey, changes);

    // Hydrate-first (Phase 3, page 1 only): a room with no rows in RAM
    // paints its newest cached window immediately, replacing the full-screen
    // spinner. The network page below stays authoritative — it replaces the
    // hydrated rows when it lands. SQLite feeds the store, never the UI.
    if (!cursor && (get().messages[roomId] ?? []).length === 0) {
      void cacheService
        .getRoomMessages(roomId, MESSAGES_PER_PAGE)
        .then((cached) => {
          if (cached.length === 0 || started !== generation) return;
          set((state) => {
            const live = state.messages[roomId] ?? [];
            const ids = new Set(live.map((m) => m.id));
            const extra = cached.filter((row) =>
              !ids.has(row.id) && !changes.has(row.id) &&
              (!received || row.outbox_status)
            );
            if (!extra.length) return state;
            const rows = [...live, ...extra].sort((a, b) =>
              Date.parse(b.created_at ?? "") - Date.parse(a.created_at ?? "")
            );
            return withRoomMessages(state, roomId, rows);
          });
        });
    }

    set((state) => ({
      loadingByRoom: { ...state.loadingByRoom, [roomId]: true },
      failedPage: { ...state.failedPage, [roomId]: undefined },
    }));
    try {
      const newMessages = await messageService.getMessages(roomId, cursor);
      if (started !== generation) return;
      received = true;
      const current = get().messages[roomId] ?? [];
      const pageIds = new Set(newMessages.map((row) => row.id));
      const existing = cursor
        ? current
        : current.filter((row) =>
            row.id.startsWith("temp-") || (row.outbox_status && !pageIds.has(row.id)) ||
            changes.get(row.id) === "insert" ||
            (changes.get(row.id) === "update" && pageIds.has(row.id))
          );
      const page = newMessages.filter((row) => changes.get(row.id) !== "delete");
      const merged = cursor ? [...existing, ...page] : [...page, ...existing];
      set((state) => {
        const unique = Array.from(
          new Map(merged.map((m) => [m.id, m])).values()
        );
        // Parse each timestamp once (not per comparison) before sorting
        const timeById = new Map(
          unique.map((m) => [m.id, new Date(m.created_at ?? 0).getTime()])
        );
        unique.sort((a, b) => timeById.get(b.id)! - timeById.get(a.id)!);

        return {
          ...withRoomMessages(state, roomId, unique),
          hasMore: {
            ...state.hasMore,
            [roomId]: newMessages.length >= MESSAGES_PER_PAGE,
          },
          loadingByRoom: { ...state.loadingByRoom, [roomId]: false },
        };
      });
      // Write-through (fire-and-forget): page 1 refreshes the newest cached
      // window; older pages extend the cached history
      if (cursor) {
        cacheService.saveMessages(newMessages);
      } else {
        // Persist the reconciled snapshot too. Pending/failed rows belong
        // to the outbox and must never be promoted to confirmed messages.
        cacheService.saveMessagePage(
          roomId,
          get().messages[roomId].filter(
            (row) => !row.outbox_status && !row.id.startsWith("temp-")
          ),
          newMessages
        );
        // Warm the image cache for the fresh newest window (§8 step 4)
        prefetchAlbumImages(newMessages);
      }
    } catch {
      if (started !== generation) return;
      set((state) => ({
        loadingByRoom: { ...state.loadingByRoom, [roomId]: false },
        failedPage: { ...state.failedPage, [roomId]: cursor ?? null },
      }));
    } finally {
      if (started === generation) inFlightFetches.delete(flightKey);
    }
  },

  addMessage: (message) => {
    noteChange(message.room_id, message.id, "insert");
    if (get().messages[message.room_id]?.some((m) => m.id === message.id && m.outbox_status)) {
      get().markMessageSent(message);
      void cacheService.markOutboxSent(message.id, message);
      return;
    }
    set((state) => {
      const roomMessages = state.messages[message.room_id] ?? [];
      if (roomMessages.some((m) => m.id === message.id)) {
        return state;
      }
      const next: MessageWithMeta[] = [message, ...roomMessages];
      // Bounded window on realtime inserts: inactive rooms stay at the
      // re-open size; the active room only sheds rows past the hard ceiling
      // (reachable only after ~10 pagination pages — accepted tradeoff).
      const cap =
        state.activeRoomId === message.room_id
          ? MESSAGE_WINDOW_SIZE
          : ROOM_CACHE_TRIM_SIZE;
      if (next.length <= cap) {
        return withRoomMessages(state, message.room_id, next);
      }
      return {
        ...withRoomMessages(state, message.room_id, next.filter((m, i) => i < cap || m.outbox_status)),
        // Dropped rows are server-side history — pagination can refetch
        hasMore: { ...state.hasMore, [message.room_id]: true },
      };
    });
    // Write-through: realtime inserts survive restarts even for rooms
    // that were never opened in this session
    cacheService.saveMessages([message]);
  },

  applyRecall: (event) => {
    const { room_id, message_id, deleted_at, deleted_by, updated_at } = event;
    if (get().messages[room_id]?.some(m => m.id === message_id)) {
      noteChange(room_id, message_id, "update");
    }
    set(state => withPatchedMessage(state, room_id, message_id, m => ({
      ...m, deleted_at, deleted_by, updated_at,
      content: null, attachments: null, metadata: null, media_url: null,
    })));
    cacheService.recallMessage(event);
  },

  updateMessage: (message) => {
    if (get().messages[message.room_id]?.some((row) => row.id === message.id)) {
      noteChange(message.room_id, message.id, "update");
    }
    set((state) =>
      withPatchedMessage(state, message.room_id, message.id, (m) => ({
        ...message,
        // Realtime UPDATE payloads carry no embeds: keep local meta
        message_reactions: m.message_reactions,
        poll_votes: m.poll_votes,
      }))
    );
    // Persist the merged row (with its meta) when the message is windowed;
    // fall back to the raw payload for rooms not resident in RAM
    const patched = get()
      .messages[message.room_id]?.find((m) => m.id === message.id)
      ?? get().history[message.room_id]?.find(m => m.id === message.id);
    cacheService.saveMessages([patched ?? message]);
  },

  removeMessage: (messageId, roomId) => {
    noteChange(roomId, messageId, "delete");
    const history = get().history[roomId];
    if (history?.some(m => m.id === messageId)) {
      get().setHistory(roomId, history.filter(m => m.id !== messageId));
    }
    set((state) => {
      const roomMessages = state.messages[roomId] ?? [];
      return withRoomMessages(
        state,
        roomId,
        roomMessages.filter((m) => m.id !== messageId)
      );
    });
    // Hard deletes leave the cache too (temp- ids are ignored inside)
    cacheService.deleteMessage(messageId);
  },

  addOptimisticMessage: (message) => {
    set((state) =>
      withRoomMessages(state, message.room_id, [
        message,
        ...(state.messages[message.room_id] ?? []),
      ])
    );
  },

  replaceOptimisticMessage: (tempId, message) => {
    noteChange(message.room_id, message.id, "insert");
    set((state) => {
      const roomMessages = state.messages[message.room_id] ?? [];
      // Realtime INSERT may have already delivered the real message:
      // drop the temp copy instead of creating a duplicate id
      if (roomMessages.some((m) => m.id === message.id)) {
        return withRoomMessages(
          state,
          message.room_id,
          roomMessages.filter((m) => m.id !== tempId)
        );
      }
      return withRoomMessages(
        state,
        message.room_id,
        roomMessages.map((m) => (m.id === tempId ? message : m))
      );
    });
    // The send is confirmed server-side — safe to persist (upsert dedups
    // against the realtime echo)
    cacheService.saveMessages([message]);
  },

  // Outbox enqueue (Phase 5A, §11.1 / §13.1): prepend the optimistic send AND
  // persist it durably (message row status=pending + outbox row, one txn), so
  // it survives a restart and renders "đang gửi". The id is the final client
  // UUID (no temp-), so echo/ACK/merge all reconcile to this same row.
  enqueueOptimistic: async (message) => {
    const started = generation;
    const retry = get().messages[message.room_id]?.some((row) => row.id === message.id);
    const pending: MessageWithMeta = { ...message, outbox_status: "pending" };
    set((state) => {
      const rows = state.messages[pending.room_id] ?? [];
      // Retry re-enters PENDING for a row already on screen (§13.4): patch it
      // in place (same id) so we never duplicate the bubble. A first send has
      // no such row → prepend the fresh optimistic one.
      const exists = rows.some((m) => m.id === pending.id);
      return withRoomMessages(
        state,
        pending.room_id,
        exists
          ? rows.map((m) => (m.id === pending.id ? { ...m, ...pending } : m))
          : [pending, ...rows]
      );
    });
    try {
      await cacheService.enqueueOutbox(
        pending,
        pending.created_at ?? new Date().toISOString()
      );
    } catch (error) {
      if (started === generation) {
        if (retry) get().markMessageFailed(message.id);
        else set((state) => withRoomMessages(
          state, message.room_id,
          (state.messages[message.room_id] ?? []).filter((m) => m.id !== message.id)
        ));
      }
      throw error;
    }
  },

  // ACK (§4.2): adopt the server row and drop the send-state annotation. Keyed
  // by id; a no-op when the row is gone (discarded) — and idempotent if the
  // realtime echo already promoted it (same id). RAM only: the durable
  // status=sent + outbox-row deletion is done by cacheService.markOutboxSent.
  markMessageSent: (serverRow) => {
    set((state) =>
      withPatchedMessage(state, serverRow.room_id, serverRow.id, (m) => ({
        ...serverRow,
        // Server INSERT row carries no embeds; keep any local meta
        message_reactions: m.message_reactions,
        poll_votes: m.poll_votes,
        // outbox_status intentionally absent → renders as a normal sent bubble
      }))
    );
  },

  // Park a send as FAILED in RAM (§11.1). Durable state (messages.status +
  // outbox.state) is written by the worker via cacheService.markOutboxFailed;
  // this only flips the render annotation. Scans rooms since only the id is
  // known (the failed path is rare and user-visible).
  markMessageFailed: (id) => {
    set((state) => {
      for (const roomId of Object.keys(state.messages)) {
        const rows = state.messages[roomId];
        if (rows.some((m) => m.id === id)) {
          return withRoomMessages(
            state,
            roomId,
            rows.map((m) =>
              m.id === id ? { ...m, outbox_status: "failed" } : m
            )
          );
        }
      }
      return state;
    });
  },

  // Swap in the already-merged window from the incremental-sync path. The
  // merge (dedup, server-wins, meta-preserve, sort, cap) has already happened
  // in the repository layer via cacheService.mergeMessages — this only writes
  // the finished array into RAM so the list re-renders.
  setRoomMessages: (roomId, rows) => {
    set((state) => withRoomMessages(state, roomId, rows));
    // Delta may carry fresh media — warm the newest image URLs (§8 step 4)
    prefetchAlbumImages(rows);
  },

  // -------------------------------------------------------------------------
  // Media pipeline (Phase 7B) — RAM-only annotations; durable state is the
  // upload_queue via cacheService (written by mediaService, never here).
  // -------------------------------------------------------------------------

  setUploadProgress: (messageId, progress) => {
    set((state) => {
      if (progress == null) {
        if (!(messageId in state.uploadProgress)) return state;
        const next = { ...state.uploadProgress };
        delete next[messageId];
        return { uploadProgress: next };
      }
      return {
        uploadProgress: { ...state.uploadProgress, [messageId]: progress },
      };
    });
  },

  // Completion-gate swap (§4.4): same row id, attachments local → remote.
  // RAM only — the durable rewrite happened in the completeMessage txn.
  applyAttachmentsPatch: (roomId, messageId, attachments, mediaUrl) => {
    set((state) =>
      withPatchedMessage(state, roomId, messageId, (m) => ({
        ...m,
        // MessageAttachment is a domain view over the Json column
        attachments: attachments as unknown as Message["attachments"],
        media_url: mediaUrl,
      }))
    );
  },

  // Media retry re-enters PENDING (mirror of markMessageFailed — flips the
  // render annotation only; upload_queue/messages.status are reset by the
  // repository's resetForRetry). Scans rooms since only the id is known.
  markMessagePending: (id) => {
    set((state) => {
      for (const roomId of Object.keys(state.messages)) {
        const rows = state.messages[roomId];
        if (rows.some((m) => m.id === id)) {
          return withRoomMessages(
            state,
            roomId,
            rows.map((m) =>
              m.id === id ? { ...m, outbox_status: "pending" } : m
            )
          );
        }
      }
      return state;
    });
  },

  applyReactionChange: (roomId, messageId, reaction, kind) => {
    set((state) =>
      withPatchedMessage(state, roomId, messageId, (m) => {
        const current = m.message_reactions ?? [];
        // Dedup by user+emoji so optimistic + realtime echo don't double
        const without = current.filter(
          (r) =>
            !(r.user_id === reaction.user_id && r.emoji === reaction.emoji)
        );
        return {
          ...m,
          message_reactions: kind === "add" ? [...without, reaction] : without,
        };
      })
    );
    // Keep the cached row's embeds current (optimistic reverts re-persist,
    // so a failed toggle self-corrects on disk as well)
    const patched = get().messages[roomId]?.find(m => m.id === messageId)
      ?? get().history[roomId]?.find(m => m.id === messageId);
    if (patched) cacheService.saveMessages([patched]);
  },

  applyVoteChange: (roomId, messageId, vote, kind) => {
    set((state) =>
      withPatchedMessage(state, roomId, messageId, (m) => {
        // Single choice: any change replaces the user's previous vote
        const without = (m.poll_votes ?? []).filter(
          (v) => v.user_id !== vote.user_id
        );
        return {
          ...m,
          poll_votes: kind === "add" ? [...without, vote] : without,
        };
      })
    );
    const patched = get().messages[roomId]?.find(m => m.id === messageId)
      ?? get().history[roomId]?.find(m => m.id === messageId);
    if (patched) cacheService.saveMessages([patched]);
  },

  setRoomParticipants: (roomId, participants) => {
    set((state) => ({
      participantsByRoom: {
        ...state.participantsByRoom,
        [roomId]: participants,
      },
    }));
  },

  // Realtime watermark update (last_read_at) → live read receipts
  applyParticipantUpdate: (participant) => {
    set((state) => {
      const roomParticipants = state.participantsByRoom[participant.room_id];
      if (!roomParticipants) return state;

      return {
        participantsByRoom: {
          ...state.participantsByRoom,
          [participant.room_id]: roomParticipants.map((p) =>
            p.user_id === participant.user_id
              ? { ...p, ...participant, profiles: p.profiles }
              : p
          ),
        },
      };
    });
  },

  reset: () => {
    generation++;
    inFlightFetches.clear();
    lruStamp.clear();
    set({
      history: {},
      messages: {},
      loadingByRoom: {},
      failedPage: {},
      hasMore: {},
      activeRoomId: null,
      participantsByRoom: {},
      uploadProgress: {},
    });
  },
}));

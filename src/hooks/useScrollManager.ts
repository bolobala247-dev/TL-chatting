import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewabilityConfig,
} from "react-native";
import type { FlashListRef, ViewToken } from "@shopify/flash-list";
import {
  ANCHOR_FLUSH_MS,
  FEATURE_SCROLL_RESTORE,
  FEATURE_SCROLL_TO_MESSAGE,
  JUMP_HIGHLIGHT_DURATION_MS,
  JUMP_LOAD_TIMEOUT_MS,
  JUMP_WINDOW_RADIUS,
  SCROLL_BOTTOM_THRESHOLD_PX,
} from "@/src/lib/constants";
import { useFocusEffect } from "expo-router";
import { useAuthStore } from "@/src/stores/authStore";
import { cacheService } from "@/src/services/cacheService";
import { messageService } from "@/src/services/messageService";
import { jumpBus, type JumpTarget } from "@/src/lib/jumpBus";
import { useChatStore } from "@/src/stores/chatStore";
import { useJumpStore, type JumpReturnAnchor } from "@/src/stores/jumpStore";
import { useRoomStore } from "@/src/stores/roomStore";
import {
  isRestorable,
  useScrollAnchorStore,
} from "@/src/stores/scrollAnchorStore";
import type { MessageRow } from "@/src/lib/messageRows";
import type { MessageWithMeta } from "@/src/types";

// Phase 11: the scroll machinery (refs, handlers, candidate tracking) activates
// when EITHER scroll restoration or scroll-to-message is on; only the durable
// anchor writes stay gated on FEATURE_SCROLL_RESTORE. Both off ⇒ fully inert.
const SCROLL_ACTIVE = FEATURE_SCROLL_RESTORE || FEATURE_SCROLL_TO_MESSAGE;

// Phase 9 §8. A search result (or future jump-to-reply) opens the room focused
// on a specific message rather than at the bottom.
export interface ScrollFocusTarget {
  messageId: string;
  createdAt: string;
}

// A live scroll-position candidate — the topmost visible message. Kept in a
// ref (never rendered) and flushed to the durable anchor store on a throttle /
// lifecycle edge (§2.1).
interface AnchorCandidate {
  messageId: string;
  createdAt: string;
  offsetRatio: number;
}

// Stable viewability config (identity must not change — FlashList forbids it).
const VIEWABILITY_CONFIG: ViewabilityConfig = {
  itemVisiblePercentThreshold: 10,
  minimumViewTime: 0,
  waitForInteraction: false,
};

// The messages array is newest-first (chatStore order); FlashList renders it
// reversed (chronological). Map a newest-first index to the rendered index.
function toRenderedIndex(total: number, newestFirstIndex: number): number {
  return total - 1 - newestFirstIndex;
}

// Reject after `ms` so a slow server around-fetch degrades to the fallback (§14).
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("jump-timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function renderedIndex(rows: MessageWithMeta[], id: string) {
  const index = rows.findIndex(row => row.id === id);
  return index < 0 ? undefined : toRenderedIndex(rows.length, index);
}

// A nonempty local window can still be on the wrong side of a cache gap.
// Reply previews sometimes carry only an id, so resolve its time on demand.
export async function loadJumpWindow(target: JumpTarget, current: () => boolean) {
  const { roomId, messageId } = target;
  let at = target.createdAt ?? await cacheService.getMessageTimestamp(roomId, messageId);
  if (!at && current()) {
    at = await withTimeout(messageService.getMessageTimestamp(roomId, messageId), JUMP_LOAD_TIMEOUT_MS);
  }
  if (!at || !current()) return [];
  const cached = await cacheService.getRoomMessagesAround(roomId, at, JUMP_WINDOW_RADIUS);
  if (!current()) return [];
  if (cached.some(row => row.id === messageId)) return cached;
  const rows = await withTimeout(
    messageService.getMessagesAround(roomId, at, JUMP_WINDOW_RADIUS), JUMP_LOAD_TIMEOUT_MS
  );
  if (!current() || !rows.some(row => row.id === messageId)) return [];
  cacheService.saveMessages(rows);
  return rows;
}

// A passive restore must not race the initial SQLite/server page. Explicit
// search and notification targets can resolve even if the live page is empty.
export function shouldWaitForLive(focus: ScrollFocusTarget | null, count: number) {
  return !focus && count === 0;
}

export function sendFromLive<Args extends unknown[]>(
  send: (...args: Args) => Promise<void>,
  inHistory: boolean,
  scrollToBottom: () => void
) {
  if (!inHistory) return send;
  return (...args: Args) => {
    scrollToBottom();
    return send(...args);
  };
}

export function useScrollManager(
  roomId: string,
  messages: MessageWithMeta[],
  focus: ScrollFocusTarget | null
) {
  const version = useAuthStore(s => s.accountVersion);
  const history = useChatStore(s => s.history[roomId]);
  const displayMessages = history ?? messages;
  const listRef = useRef<FlashListRef<MessageRow>>(null);
  const [away, setAway] = useState(false);
  const atBottom = useRef(true);
  const candidate = useRef<AnchorCandidate | null>(null);
  const flushTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const highlightTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const generation = useRef(0);
  const pending = useRef(false);
  const initial = useRef<number | undefined>(undefined);
  const initialized = useRef(false);
  const opened = useRef<string | null>(null);
  const [landing, setLanding] = useState<{
    id: string;
    token: number;
    highlight: boolean;
  } | null>(null);

  // Read once on open/hydration, without subscribing ChatScreen to every
  // throttled position write during a fling.
  const anchor = useScrollAnchorStore.getState().anchors[roomId];
  const [hydrated, setHydrated] = useState(useScrollAnchorStore.persist.hasHydrated);
  useEffect(() => {
    const stop = useScrollAnchorStore.persist.onFinishHydration(() => setHydrated(true));
    if (useScrollAnchorStore.persist.hasHydrated()) setHydrated(true);
    return stop;
  }, []);
  const restore = FEATURE_SCROLL_RESTORE && isRestorable(anchor) ? anchor : null;
  const target = focus ?? restore;
  if (SCROLL_ACTIVE && !initialized.current && displayMessages.length) {
    initialized.current = true;
    if (target) initial.current = renderedIndex(displayMessages, target.messageId);
  }

  const flush = useCallback(() => {
    if (!FEATURE_SCROLL_RESTORE || pending.current || atBottom.current ||
        useAuthStore.getState().accountVersion !== version) return;
    const row = candidate.current;
    if (row) useScrollAnchorStore.getState().setAnchor({
      ...row, roomId, updatedAt: Date.now(), atBottom: false,
    });
  }, [roomId, version]);

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (pending.current || useAuthStore.getState().accountVersion !== version) return;
    const { contentSize, layoutMeasurement, contentOffset } = event.nativeEvent;
    // The end of a historical slice is never the bottom of the live conversation.
    const bottom = !history &&
      contentSize.height - layoutMeasurement.height - contentOffset.y <= SCROLL_BOTTOM_THRESHOLD_PX;
    if (bottom !== atBottom.current) {
      atBottom.current = bottom;
      setAway(!bottom);
      if (bottom) {
        useScrollAnchorStore.getState().clearAnchor(roomId);
        useRoomStore.getState().clearUnread(roomId);
        candidate.current = null;
      }
    }
    if (!bottom && !flushTimer.current) {
      flushTimer.current = setTimeout(() => {
        flushTimer.current = undefined;
        flush();
      }, ANCHOR_FLUSH_MS);
    }
  }, [history, roomId, version, flush]);

  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<MessageRow>[] }) => {
      const top = viewableItems.find(token => !token.item.message.id.startsWith("temp-"))?.item.message;
      if (top?.created_at) candidate.current = {
        messageId: top.id, createdAt: top.created_at, offsetRatio: 0,
      };
    }, []
  );

  const scrollToBottom = useCallback(() => {
    ++generation.current;
    pending.current = false;
    initial.current = undefined;
    setLanding(null);
    const chat = useChatStore.getState();
    if (chat.history[roomId]) {
      // Remount at the newest live row, including arrivals during the jump.
      chat.setHistory(roomId);
      if (!chat.messages[roomId]?.length) void chat.fetchMessages(roomId);
    } else {
      void listRef.current?.scrollToEnd({ animated: true });
    }
    atBottom.current = true;
    candidate.current = null;
    setAway(false);
    useJumpStore.getState().clearRoom(roomId);
    useScrollAnchorStore.getState().clearAnchor(roomId);
    useRoomStore.getState().clearUnread(roomId);
  }, [roomId]);

  const jump = useCallback(async (request: JumpTarget, returning = false) => {
    if (request.messageId.startsWith("temp-") ||
        useAuthStore.getState().accountVersion !== version) return;
    const token = ++generation.current;
    const current = () => token === generation.current &&
      useAuthStore.getState().accountVersion === version;
    const from: JumpReturnAnchor = atBottom.current || !candidate.current
      ? "bottom" : candidate.current;
    pending.current = true;
    const chat = useChatStore.getState();
    const live = chat.messages[roomId] ?? [];
    const old = chat.history[roomId];
    let next = old;
    const id = request.messageId;
    if (renderedIndex(live, id) !== undefined) {
      next = undefined;
    } else if (!old || renderedIndex(old, id) === undefined) {
      try {
        next = await loadJumpWindow(request, current);
      } catch {
        next = [];
      }
      if (!current()) return;
      // A concurrent page fetch may have filled the live window meanwhile.
      if (renderedIndex(useChatStore.getState().messages[roomId] ?? [], id) !== undefined) {
        next = undefined;
      } else if (!next.length) {
        pending.current = false;
        if (returning && old) scrollToBottom();
        return;
      }
    }
    if (next !== old) {
      initial.current = renderedIndex(next ?? useChatStore.getState().messages[roomId] ?? [], id);
      chat.setHistory(roomId, next);
    }
    if (!returning && FEATURE_SCROLL_TO_MESSAGE) {
      useJumpStore.getState().pushHistory(roomId, from);
    }
    atBottom.current = false;
    setAway(true);
    setLanding({ id, token, highlight: request.highlight !== false });
  }, [roomId, version, scrollToBottom]);

  // Wait for React to commit the new MessageRow array before asking FlashList
  // to center the target. A delta or another jump can change indices meanwhile.
  useEffect(() => {
    if (!landing || landing.token !== generation.current) return;
    const frame = requestAnimationFrame(() => {
      if (landing.token !== generation.current ||
          useAuthStore.getState().accountVersion !== version) return;
      const index = renderedIndex(displayMessages, landing.id);
      if (index !== undefined) {
        const row = displayMessages[displayMessages.length - 1 - index];
        if (row.created_at) candidate.current = {
          messageId: row.id, createdAt: row.created_at, offsetRatio: 0,
        };
        void listRef.current?.scrollToIndex({
          index, animated: false, viewPosition: landing.highlight ? 0.5 : 0,
        }).catch(() => {});
        if (landing.highlight && FEATURE_SCROLL_TO_MESSAGE) {
          useJumpStore.getState().setHighlight(roomId, landing.id);
          clearTimeout(highlightTimer.current);
          highlightTimer.current = setTimeout(
            () => useJumpStore.getState().clearHighlight(roomId), JUMP_HIGHLIGHT_DURATION_MS
          );
        }
      }
      pending.current = false;
      setLanding(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [landing, displayMessages, roomId, version]);

  useFocusEffect(useCallback(() => {
    if (!FEATURE_SCROLL_TO_MESSAGE) return;
    jumpBus.register(roomId, request => void jump(request));
    return () => jumpBus.unregister(roomId);
  }, [roomId, jump]));

  const returnToPrevious = useCallback(() => {
    const entry = useJumpStore.getState().popHistory(roomId);
    if (!entry || entry.anchor === "bottom") return scrollToBottom();
    void jump({ ...entry.anchor, roomId, source: "unread", highlight: false }, true);
  }, [roomId, jump, scrollToBottom]);

  useEffect(() => {
    if (!SCROLL_ACTIVE || (!focus && !hydrated)) return;
    if (target && shouldWaitForLive(focus, messages.length)) return;
    const key = roomId + ":" + (focus?.messageId ?? "");
    if (opened.current === key) return;
    // Consume the initial anchor once. Writing a new anchor during scrolling
    // must never trigger a second restore.
    opened.current = key;
    if (!target) return;
    void jump({
      roomId, messageId: target.messageId, createdAt: target.createdAt,
      source: focus ? "search" : "unread", highlight: !!focus,
    }, !focus);
  }, [roomId, target, focus, hydrated, messages.length, jump]);

  useEffect(() => {
    if (!SCROLL_ACTIVE) return;
    const app = AppState.addEventListener("change", state => {
      if (state !== "active") flush();
    });
    return () => {
      flush();
      ++generation.current;
      opened.current = null;
      initialized.current = false;
      initial.current = undefined;
      candidate.current = null;
      atBottom.current = true;
      pending.current = false;
      clearTimeout(flushTimer.current);
      flushTimer.current = undefined;
      clearTimeout(highlightTimer.current);
      app.remove();
      useChatStore.getState().setHistory(roomId);
      useJumpStore.getState().clearRoom(roomId);
    };
  }, [roomId, flush]);

  return {
    displayMessages,
    inHistory: !!history,
    listRef,
    initialScrollIndex: initial.current,
    onScroll: SCROLL_ACTIVE ? onScroll : undefined,
    onViewableItemsChanged: SCROLL_ACTIVE ? onViewableItemsChanged : undefined,
    viewabilityConfig: SCROLL_ACTIVE ? VIEWABILITY_CONFIG : undefined,
    showPill: !!history || away,
    scrollToBottom,
    returnToPrevious,
  };
}

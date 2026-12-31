import { useEffect } from "react";
import { AppState } from "react-native";
import { FEATURE_USER_BROADCAST } from "@/src/lib/constants";
import { supabase } from "@/src/lib/supabase";
import { useChatStore } from "@/src/stores/chatStore";
import { useRoomStore } from "@/src/stores/roomStore";
import { useAuthStore } from "@/src/stores/authStore";
import { connectivity } from "@/src/services/connectivity";
import { syncService } from "@/src/services/syncService";
import { outboxService } from "@/src/services/outboxService";
import { mediaService } from "@/src/services/mediaService";
import { prefetchService } from "@/src/services/prefetchService";
import { presenceService } from "@/src/services/presenceService";
import type { RealtimeChannel } from "@supabase/supabase-js";
import type {
  Message,
  MessageReaction,
  MessageRecall,
  PollVote,
  RoomParticipant,
  RoomRead,
} from "@/src/types";

const RESUBSCRIBE_DELAY_MS = 3000;

// Cache sender names for room list previews (audit P14).
// LRU-capped so the map cannot grow unbounded over a long session.
const SENDER_NAME_CACHE_MAX = 200;
const senderNameCache = new Map<string, string>();

async function resolveSenderName(
  senderId: string,
  currentUserId: string
): Promise<string | null> {
  if (senderId === currentUserId) {
    const profile = useAuthStore.getState().profile;
    return profile?.display_name || profile?.username || null;
  }

  const cached = senderNameCache.get(senderId);
  if (cached) {
    // Refresh recency (Map preserves insertion order)
    senderNameCache.delete(senderId);
    senderNameCache.set(senderId, cached);
    return cached;
  }

  const { data } = await supabase
    .from("profiles")
    .select("display_name, username")
    .eq("id", senderId)
    .maybeSingle();

  const name = data?.display_name || data?.username || null;
  if (name) {
    if (senderNameCache.size >= SENDER_NAME_CACHE_MAX) {
      // Evict the least recently used entry
      const oldest = senderNameCache.keys().next().value;
      if (oldest !== undefined) senderNameCache.delete(oldest);
    }
    senderNameCache.set(senderId, name);
  }
  return name;
}

export function useRealtimeMessages(roomId: string) {
  const userId = useAuthStore((s) => s.user?.id);
  useEffect(() => {
    if (!userId || !roomId) return;
    const version = useAuthStore.getState().accountVersion;
    let disposed = false;
    let channel: RealtimeChannel | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let hadDrop = false;

    const scheduleReconnect = () => {
      if (disposed) return;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (disposed) return;
        if (channel) supabase.removeChannel(channel);
        connect();
      }, RESUBSCRIBE_DELAY_MS);
    };

    const connect = () => {
      if (disposed) return;

      const built = supabase
        .channel(`room:${roomId}`)
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "messages",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            if (disposed) return;
            useChatStore.getState().addMessage(payload.new as Message);
          }
        )
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "messages",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            if (disposed) return;
            useChatStore.getState().updateMessage(payload.new as Message);
          }
        )
        .on(
          "postgres_changes",
          {
            event: "DELETE",
            schema: "public",
            table: "messages",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            if (disposed) return;
            useChatStore
              .getState()
              .removeMessage((payload.old as any).id, roomId);
          }
        )
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "message_reactions",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            const reaction = payload.new as MessageReaction;
            useChatStore
              .getState()
              .applyReactionChange(
                roomId,
                reaction.message_id,
                { user_id: reaction.user_id, emoji: reaction.emoji },
                "add"
              );
          }
        )
        .on(
          "postgres_changes",
          {
            event: "DELETE",
            schema: "public",
            table: "message_reactions",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            // REPLICA IDENTITY FULL: old row carries all columns
            const reaction = payload.old as MessageReaction;
            useChatStore
              .getState()
              .applyReactionChange(
                roomId,
                reaction.message_id,
                { user_id: reaction.user_id, emoji: reaction.emoji },
                "remove"
              );
          }
        )
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "poll_votes",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            const vote = payload.new as PollVote;
            useChatStore
              .getState()
              .applyVoteChange(
                roomId,
                vote.message_id,
                { user_id: vote.user_id, option_index: vote.option_index },
                "add"
              );
          }
        )
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "poll_votes",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            // Vote change (upsert): 'add' replaces the user's previous vote
            const vote = payload.new as PollVote;
            useChatStore
              .getState()
              .applyVoteChange(
                roomId,
                vote.message_id,
                { user_id: vote.user_id, option_index: vote.option_index },
                "add"
              );
          }
        )
        .on(
          "postgres_changes",
          {
            event: "DELETE",
            schema: "public",
            table: "poll_votes",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            const vote = payload.old as PollVote;
            useChatStore
              .getState()
              .applyVoteChange(
                roomId,
                vote.message_id,
                { user_id: vote.user_id, option_index: vote.option_index },
                "remove"
              );
          }
        )
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "room_participants",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            // last_read_at watermark moved → live read receipts
            useChatStore
              .getState()
              .applyParticipantUpdate(payload.new as RoomParticipant);
          }
        );

      // Presence rides this SAME room channel (Phase 10 §6): register the
      // sync/join/leave handlers BEFORE subscribe. Returns `built` unchanged
      // when FEATURE_PUSH_PRESENCE is off, so the channel stays byte-identical.
      const subscribed = presenceService.bindRoomChannel(built);
      channel = subscribed;

      subscribed.subscribe((status) => {
        if (disposed || channel !== subscribed || useAuthStore.getState().accountVersion !== version) return;

        if (status === "SUBSCRIBED") {
          // Begin broadcasting our own presence (visibility-gated; no-op when
          // the flag is off). Re-fires on reconnect → automatic re-track.
          presenceService.onSubscribed(subscribed, roomId, userId);
          if (hadDrop) {
            // Recover messages missed while offline. The room is resident
            // (the user is viewing it) → syncService takes the delta lane
            // when the flag is on; with the flag off this delegates to the
            // exact page-1 fetch used before (§10.4).
            hadDrop = false;
            void syncService.syncNow({ room: roomId });
          }
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          presenceService.detach(roomId, subscribed);
          hadDrop = true;
          scheduleReconnect();
        }
      });
    };

    connect();

    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      presenceService.detach(roomId, channel);
      if (channel) supabase.removeChannel(channel);
    };
  }, [roomId, userId]);
}

export function useRealtimeRooms() {
  const userId = useAuthStore((s) => s.user?.id);

  useEffect(() => {
    if (!userId) return;

    const version = useAuthStore.getState().accountVersion;
    let disposed = false;
    const isCurrent = () => !disposed && useAuthStore.getState().accountVersion === version;
    let channel: RealtimeChannel | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let hadDrop = false;

    const resync = () => {
      if (!isCurrent()) return;
      void useRoomStore.getState().fetchRooms(userId);
    };

    // Reconnect / foreground recovery: syncService takes the room-list delta
    // lane when the flag is on (payload ≪ full get_user_rooms); with the flag
    // off it delegates to the exact fetchRooms above (§10.4). Membership
    // add/remove events keep the full resync() — a delta can't express
    // "you were removed from room X" (§12 R4).
    const deltaResync = () => {
      void syncService.syncNow("rooms");
      // Connectivity/foreground regained is also an outbox wakeup (§3.4 #2/#3):
      // drain any queued sends that were waiting for the network. No-op when
      // FEATURE_OFFLINE_OUTBOX is off.
      outboxService.poke();
      // Same wakeup for the media plane (Phase 7A §11.2 trigger): drive any
      // uploads that were blocked offline. No-op when FEATURE_MEDIA_PIPELINE off.
      mediaService.poke();
      // Re-evaluate the warm set on the same wakeup (Phase 10 §2.1/§6): reconnect
      // and foreground are exactly when neighbors are most worth warming. No-op
      // when FEATURE_INTELLIGENT_PREFETCH is off.
      prefetchService.poke("wakeup");
    };

    const handleRead = (read: RoomRead) => {
      if (isCurrent() && read.user_id === userId && read.last_read_at) {
        useRoomStore.getState().clearUnread(read.room_id, read.last_read_at);
      }
    };

    const handleNewMessage = (
      message: Pick<Message, "room_id" | "content" | "sender_id" | "type" | "created_at">,
      senderName: string | null = null
    ) => {
      if (!isCurrent()) return;
      const roomStore = useRoomStore.getState();

      // Room not in local state yet (brand-new conversation): full refetch
      if (!roomStore.rooms.some((r) => r.room_id === message.room_id)) {
        resync();
        return;
      }

      // Publish the timestamp before looking up the name. A delayed read
      // receipt must be compared with this message, not the previous one.
      const timestamp = message.created_at ?? new Date().toISOString();
      roomStore.updateRoomLastMessage(
        message.room_id, message.content, senderName, timestamp, message.type
      );

      // activeRoomId read at event time to avoid stale-closure increments
      const activeRoomId = useChatStore.getState().activeRoomId;
      if (message.sender_id !== userId && message.room_id !== activeRoomId) {
        roomStore.incrementUnread(message.room_id);
      }

      if (FEATURE_USER_BROADCAST) return;
      void resolveSenderName(message.sender_id, userId)
        .catch(() => null)
        .then((senderName) => {
          if (!isCurrent() || !senderName) return;
          useRoomStore
            .getState()
            .updateRoomLastMessage(
              message.room_id,
              message.content,
              senderName,
              timestamp,
              message.type
            );
        });
    };

    const scheduleReconnect = () => {
      if (!isCurrent()) return;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(async () => {
        if (!isCurrent() || !channel) return;
        // Supabase reuses a channel with the same topic until removal finishes.
        const previous = channel;
        channel = null;
        await supabase.removeChannel(previous);
        connect();
      }, RESUBSCRIBE_DELAY_MS);
    };

    const legacyChannel = () =>
      supabase
        .channel("global:messages")
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "messages",
          },
          (payload) => {
            handleNewMessage(payload.new as Message);
          }
        )
        .on(
          "postgres_changes",
          { event: "UPDATE", schema: "public", table: "messages" },
          (payload) => {
            const message = payload.new as Message;
            const chat = useChatStore.getState();
            // Active room already receives its own filtered UPDATE stream.
            if (isCurrent() && message.deleted_at && chat.activeRoomId !== message.room_id) {
              chat.updateMessage(message);
            }
          }
        )
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "room_participants",
          },
          () => {
            // Membership changed (added to a room): refetch list
            resync();
          }
        )
        .on(
          "postgres_changes",
          {
            event: "DELETE",
            schema: "public",
            table: "room_participants",
          },
          () => {
            resync();
          }
        )
        // Only room_reads is the private read watermark. A participant
        // UPDATE can be a bookmark or a role change, not a read.
        .on(
          "postgres_changes",
          { event: "INSERT", schema: "public", table: "room_reads" },
          (payload) => handleRead(payload.new as RoomRead)
        )
        .on(
          "postgres_changes",
          { event: "UPDATE", schema: "public", table: "room_reads" },
          (payload) => handleRead(payload.new as RoomRead)
        );

    const privateChannel = () => {
      const feed = supabase.channel(`user:${userId}`, { config: { private: true } });
      const live = () => isCurrent() && channel === feed;
      return feed
        .on("broadcast", { event: "new_message" }, ({ payload }) => {
          if (live()) handleNewMessage(payload, payload.sender_name);
        })
        .on("broadcast", { event: "message_recalled" }, ({ payload }) => {
          if (!live()) return;
          const recall: MessageRecall = payload;
          useChatStore.getState().applyRecall(recall);
          const rooms = useRoomStore.getState();
          const room = rooms.rooms.find(r => r.room_id === recall.room_id);
          if (room && recall.created_at && room.last_message_at === recall.created_at) {
            rooms.updateRoomLastMessage(room.room_id, null, room.last_message_sender,
              recall.created_at, room.last_message_type);
          }
        })
        .on("broadcast", { event: "read_advanced" }, ({ payload }) => {
          if (live() && payload.last_read_at) {
            useRoomStore.getState().clearUnread(payload.room_id, payload.last_read_at);
          }
        })
        .on("broadcast", { event: "membership_changed" }, () => {
          if (live()) resync();
        });
    };

    const connect = () => {
      if (!isCurrent()) return;
      const feed = FEATURE_USER_BROADCAST ? privateChannel() : legacyChannel();
      channel = feed;
      feed.subscribe((status) => {
        if (!isCurrent() || channel !== feed) return;

        if (status === "SUBSCRIBED") {
          clearTimeout(retryTimer);
          connectivity.setSocketDown(false);
          if (hadDrop) {
            // Recover unread counts / last messages missed while offline
            hadDrop = false;
            deltaResync();
          }
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          connectivity.setSocketDown(true);
          hadDrop = true;
          scheduleReconnect();
        }
      });
    };

    connect();

    // Android tears the socket down in background: resync on foreground
    const appStateSub = AppState.addEventListener("change", (state) => {
      if (!isCurrent() || state !== "active") return;

      deltaResync();
      void syncService.syncNow("active-room");
      if (channel?.state !== "joined") {
        hadDrop = false;
        scheduleReconnect();
      }
    });

    return () => {
      disposed = true;
      connectivity.setSocketDown(false);
      clearTimeout(retryTimer);
      appStateSub.remove();
      if (channel) supabase.removeChannel(channel);
    };
  }, [userId]);
}

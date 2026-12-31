import { AppState } from "react-native";
import * as Crypto from "expo-crypto";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { FEATURE_PUSH_PRESENCE } from "@/src/lib/constants";
import { usePresenceStore, type PresenceMeta } from "@/src/stores/presenceStore";
import { usePrivacyStore } from "@/src/stores/privacyStore";

// The room signal supplements the private, owner-only foreground heartbeat.
// Never publish last_seen_at: the server gates it separately for each viewer.
interface RoomPresence {
  channel: RealtimeChannel;
  roomId: string;
  tracked: boolean;
  dispose: () => void;
}

let active: RoomPresence | undefined;

function canBroadcast(userId: string): boolean {
  const { settings, confirmedPublic } = usePrivacyStore.getState();
  return confirmedPublic && settings?.user_id === userId &&
    settings.online_visibility === "everyone";
}

function apply(channel: RealtimeChannel) {
  if (active?.channel !== channel || AppState.currentState !== "active") return;
  const metas: PresenceMeta[] = [];
  for (const entries of Object.values(channel.presenceState<Partial<PresenceMeta>>())) {
    for (const m of entries) {
      if (typeof m.user_id === "string" && typeof m.device_id === "string" &&
          (m.state === "online" || m.state === "away")) {
        metas.push({ user_id: m.user_id, device_id: m.device_id, state: m.state });
      }
    }
  }
  usePresenceStore.getState().setFromMetas(metas);
}

function untrack(room: RoomPresence) {
  if (!room.tracked) return;
  room.tracked = false;
  void room.channel.untrack().catch(err => console.error("[presence] untrack", err));
}

function reset() {
  const room = active;
  active = undefined;
  if (room) {
    room.dispose();
    untrack(room);
  }
  usePresenceStore.getState().reset();
}

export const presenceService = {
  reset,

  bindRoomChannel(channel: RealtimeChannel): RealtimeChannel {
    if (!FEATURE_PUSH_PRESENCE) return channel;
    // Supabase emits sync after applying join/leave to the full presence map.
    return channel.on("presence", { event: "sync" }, () => apply(channel));
  },

  onSubscribed(channel: RealtimeChannel, roomId: string, userId: string): void {
    if (!FEATURE_PUSH_PRESENCE) return;
    reset();
    const deviceId = Crypto.randomUUID();
    const reconcile = () => {
      const room = active;
      if (!room || channel !== room.channel) return;
      if (AppState.currentState !== "active" || !canBroadcast(userId)) {
        untrack(room);
        return;
      }
      if (room.tracked) return;
      room.tracked = true;
      const meta: PresenceMeta = { user_id: userId, device_id: deviceId, state: "online" };
      void channel.track(meta).then(status => {
        if (status !== "ok") room.tracked = false;
      }).catch(err => {
        room.tracked = false;
        console.error("[presence] track", err);
      });
    };
    const unsubscribe = usePrivacyStore.subscribe(reconcile);
    const app = AppState.addEventListener("change", state => {
      if (active?.channel !== channel) return;
      if (state === "active") {
        apply(channel);
        reconcile();
      } else {
        untrack(active);
        usePresenceStore.getState().reset();
      }
    });
    active = {
      channel, roomId, tracked: false,
      dispose() {
        app.remove();
        unsubscribe();
      },
    };
    apply(channel);
    reconcile();
  },

  detach(roomId: string, channel: RealtimeChannel | null): void {
    if (active?.roomId === roomId && active.channel === channel) reset();
  },
};

import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import { useAuthStore } from "@/src/stores/authStore";
import { usePresenceStore } from "@/src/stores/presenceStore";
import { usePrivacyStore } from "@/src/stores/privacyStore";
import { privacyService } from "@/src/services/privacyService";
import {
  FEATURE_PUSH_PRESENCE,
  PRESENCE_HEARTBEAT_MS,
  PEER_PRESENCE_POLL_MS,
} from "@/src/lib/constants";
import type { PeerProfile } from "@/src/types";

// Own presence heartbeat, mounted once at the root while signed in.
// Writes only the caller's user_presence row (owner-only RLS); peers can
// only see the derived online flag through get_peer_profile, which applies
// the owner's online_visibility setting server-side.
// Also bootstraps privacy settings into the store so typing/receipt gating
// has them available before the settings screen is ever opened.
export function usePresenceHeartbeat(enabled: boolean) {
  const userId = useAuthStore((s) => s.user?.id);

  useEffect(() => {
    if (!enabled || !userId) return;

    let active = true;
    let interval: ReturnType<typeof setInterval> | null = null;

    const beat = () => {
      if (!active || useAuthStore.getState().user?.id !== userId) return;
      privacyService
        .heartbeat(userId)
        .catch((err) => console.error("[usePresenceHeartbeat]", err));
    };

    const start = () => {
      if (!active || interval) return;
      beat();
      // The foreground heartbeat also covers the room list and other rooms.
      interval = setInterval(beat, PRESENCE_HEARTBEAT_MS);
    };

    const stop = () => {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
    };

    usePrivacyStore.getState().fetchSettings(userId);
    if (AppState.currentState === "active") start();

    // Pause the heartbeat in background so "online" reflects real activity
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") start();
      else stop();
    });

    return () => {
      active = false;
      stop();
      sub.remove();
    };
  }, [enabled, userId]);
}

// Privacy-gated peer status for a direct chat: polls get_peer_profile while
// the screen is mounted. Returns null until loaded (header falls back to
// its member-count/offline copy).
export function usePeerPresence(peerId: string | null | undefined) {
  const version = useAuthStore(s => s.accountVersion);
  const [result, setResult] = useState<{ version: number; peer: PeerProfile | null } | null>(null);
  // Bumped by refresh() so block/unblock reflect immediately, not on next poll
  const [refreshKey, setRefreshKey] = useState(0);

  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  useEffect(() => {
    if (!peerId) {
      setResult(null);
      return;
    }

    let cancelled = false;
    let request = 0;
    let interval: ReturnType<typeof setInterval> | null = null;

    const fetchPeer = () => {
      if (useAuthStore.getState().accountVersion !== version) return;
      const id = ++request;
      privacyService
        .getPeerProfile(peerId)
        .then((data) => {
          if (!cancelled && id === request) setResult({ version, peer: data });
        })
        .catch((err) => console.error("[usePeerPresence]", err));
    };

    const start = () => {
      if (cancelled || interval) return;
      fetchPeer();
      // A peer can leave this room while remaining active elsewhere.
      interval = setInterval(fetchPeer, PEER_PRESENCE_POLL_MS);
    };

    const stop = () => {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
    };

    if (AppState.currentState === "active") start();

    // Leaving a channel does not imply going offline. Refresh the private
    // profile immediately rather than waiting up to a full polling interval.
    const unsubscribe = FEATURE_PUSH_PRESENCE
      ? usePresenceStore.subscribe((state, previous) => {
          if (AppState.currentState === "active" && previous.byUser[peerId] && !state.byUser[peerId]) {
            fetchPeer();
          }
        })
      : undefined;

    // Pause polling in background (same gating as the own heartbeat) —
    // otherwise every open chat keeps hitting get_peer_profile while
    // the app is suspended
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") start();
      else stop();
    });

    return () => {
      cancelled = true;
      unsubscribe?.();
      stop();
      sub.remove();
    };
  }, [peerId, refreshKey, version]);

  const peer = result?.version === version ? result.peer : null;
  return { peer: peer?.id === peerId ? peer : null, refresh };
}

import { useEffect, useCallback } from "react";
import { useAuthStore } from "@/src/stores/authStore";
import { prefetchService } from "@/src/services/prefetchService";
import { useRoomStore } from "@/src/stores/roomStore";

export function useRooms() {
  const userId = useAuthStore((s) => s.user?.id);
  // Individual selectors (not a whole-store destructure) so consumers only
  // re-render when a selected field actually changes
  const rooms = useRoomStore((s) => s.rooms);
  const loading = useRoomStore((s) => s.loading);
  const error = useRoomStore((s) => s.error);
  const fetchRooms = useRoomStore((s) => s.fetchRooms);

  // Manual refresh must reconcile removed memberships as well as new rooms.
  // Token refreshes keep the same user id and need no extra list request.
  const refresh = useCallback(() => {
    if (userId) void fetchRooms(userId);
  }, [userId, fetchRooms]);

  useEffect(refresh, [refresh]);

  // Launch often precedes the first room snapshot. Warm once it is available.
  const hasRooms = rooms.length > 0;
  useEffect(() => {
    if (userId && hasRooms) prefetchService.warmRoomList();
  }, [userId, hasRooms]);

  return { rooms, loading, error, refresh };
}

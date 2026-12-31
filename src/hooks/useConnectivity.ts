import { useEffect, useSyncExternalStore } from "react";
import { connectivity } from "@/src/services/connectivity";
import { mediaService } from "@/src/services/mediaService";
import { outboxService } from "@/src/services/outboxService";
import { prefetchService } from "@/src/services/prefetchService";
import { syncService } from "@/src/services/syncService";

export function useConnectivityMonitor(userId?: string) {
  useEffect(() => {
    if (!userId) return;
    return connectivity.start(
      online => online ? prefetchService.resume() : prefetchService.pause(),
      async () => {
        outboxService.poke();
        mediaService.poke();
        await Promise.allSettled([
          syncService.syncNow("rooms"),
          syncService.syncNow("active-room"),
        ]);
      }
    );
  }, [userId]);
}

export function useConnectivity() {
  const status = useSyncExternalStore(
    connectivity.subscribe, connectivity.status, () => "online" as const
  );
  return { status, isOnline: status !== "waiting_network" };
}

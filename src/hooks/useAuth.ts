import { useEffect } from "react";
import { useAuthStore } from "@/src/stores/authStore";

export function useAuth() {
  const initialize = useAuthStore((s) => s.initialize);
  const initialized = useAuthStore((s) => s.initialized);
  const session = useAuthStore((s) => s.session);

  useEffect(initialize, [initialize]);

  return { initialized, session };
}

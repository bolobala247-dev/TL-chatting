import { AppState, Platform } from "react-native";
import type { NetInfoState } from "@react-native-community/netinfo";

export type ConnectivityStatus = "online" | "waiting_network" | "connecting" | "updating";

const listeners = new Set<() => void>();
let reachable: boolean | null = null;
let socketDown = false;
let updating = false;
let generation = 0;

function publish() {
  for (const listener of listeners) listener();
}

function observe(report: (online: boolean) => void) {
  if (Platform.OS === "web") {
    if (typeof window === "undefined") return () => {};
    const online = () => report(true);
    const offline = () => report(false);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    report(window.navigator.onLine !== false);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }

  // Keep SSR and older native builds without the module usable.
  try {
    const NetInfo: typeof import("@react-native-community/netinfo").default =
      require("@react-native-community/netinfo").default;
    const unsubscribe = NetInfo.addEventListener((state: NetInfoState) => {
      if (state.isConnected === false || state.isInternetReachable === false) report(false);
      else if (state.isConnected || state.isInternetReachable) report(true);
    });
    // iOS can miss network changes in the background.
    const app = AppState.addEventListener("change", state => {
      if (state === "active") void NetInfo.refresh().catch(() => {});
    });
    return () => {
      app.remove();
      unsubscribe();
    };
  } catch {
    report(true);
    return () => {};
  }
}

export const connectivity = {
  // Unknown reachability or a dropped socket alone must not block HTTP sends.
  isOnline: () => reachable !== false,
  status(): ConnectivityStatus {
    if (reachable === false) return "waiting_network";
    if (reachable === null || socketDown) return "connecting";
    return updating ? "updating" : "online";
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  setSocketDown(value: boolean) {
    socketDown = value;
    publish();
  },
  // Owned once by AuthGate, independent of the number of mounted headers.
  start(onChange: (online: boolean) => void, recover: () => Promise<void>) {
    let active = true;
    const stop = observe(online => {
      if (!active || reachable === online) return;
      const reconnect = reachable === false && online;
      const current = ++generation;
      reachable = online;
      updating = reconnect;
      publish();
      onChange(online);
      if (reconnect) {
        void recover().finally(() => {
          if (current !== generation) return;
          updating = false;
          publish();
        });
      }
    });
    return () => {
      active = false;
      stop();
      generation++;
      reachable = null;
      updating = socketDown = false;
      publish();
    };
  },
};

import { create } from "zustand";
import { privacyService } from "@/src/services/privacyService";
import type {
  BlockedProfile,
  PrivacySettings,
  UpdateTables,
} from "@/src/types";

interface PrivacyState {
  // Public tracking requires a server-confirmed choice. Optimistic UI can
  // revoke access immediately but must never grant it before the ACK.
  confirmedPublic: boolean;
  settings: PrivacySettings | null;
  blocked: BlockedProfile[];
  loading: boolean;
  blockedLoading: boolean;

  fetchSettings: (userId: string) => Promise<void>;
  updateSettings: (
    userId: string,
    updates: UpdateTables<"privacy_settings">
  ) => Promise<void>;
  fetchBlocked: () => Promise<void>;
  blockUser: (blockerId: string, blockedId: string) => Promise<void>;
  unblockUser: (blockerId: string, blockedId: string) => Promise<void>;
  reset: () => void;
}

let settingsRequest = 0;
export const usePrivacyStore = create<PrivacyState>((set, get) => ({
  confirmedPublic: false,
  settings: null,
  blocked: [],
  loading: false,
  blockedLoading: false,

  fetchSettings: async (userId) => {
    const request = ++settingsRequest;
    set({ loading: true });
    try {
      const settings = await privacyService.getSettings(userId);
      if (request === settingsRequest) {
        set({ settings, confirmedPublic: settings?.online_visibility === "everyone" });
      }
    } catch (error) {
      console.error("[PrivacyStore.fetchSettings]", error);
    } finally {
      if (request === settingsRequest) set({ loading: false });
    }
  },

  updateSettings: async (userId, updates) => {
    const request = ++settingsRequest;
    const previous = get().settings;
    set({ loading: false });
    // Optimistic: settings screen toggles feel instant, revert on error
    if (previous) {
      set({ settings: { ...previous, ...updates } as PrivacySettings });
    }
    try {
      const settings = await privacyService.updateSettings(userId, updates);
      if (request === settingsRequest) {
        set({ settings, confirmedPublic: settings?.online_visibility === "everyone" });
      }
    } catch (error) {
      console.error("[PrivacyStore.updateSettings]", error);
      if (request === settingsRequest) set({ settings: previous });
      throw error;
    }
  },

  fetchBlocked: async () => {
    set({ blockedLoading: true });
    try {
      const blocked = await privacyService.getBlockedProfiles();
      set({ blocked });
    } catch (error) {
      console.error("[PrivacyStore.fetchBlocked]", error);
    } finally {
      set({ blockedLoading: false });
    }
  },

  blockUser: async (blockerId, blockedId) => {
    await privacyService.blockUser(blockerId, blockedId);
    await get().fetchBlocked();
  },

  unblockUser: async (blockerId, blockedId) => {
    const previous = get().blocked;
    set({ blocked: previous.filter((b) => b.id !== blockedId) });
    try {
      await privacyService.unblockUser(blockerId, blockedId);
    } catch (error) {
      console.error("[PrivacyStore.unblockUser]", error);
      set({ blocked: previous });
      throw error;
    }
  },

  reset: () => {
    settingsRequest++;
    set({ settings: null, confirmedPublic: false, blocked: [], loading: false, blockedLoading: false });
  },
}));

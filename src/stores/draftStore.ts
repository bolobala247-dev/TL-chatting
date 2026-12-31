import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import AsyncStorage from "@react-native-async-storage/async-storage";

// Legacy room-only keys have no trustworthy owner. Keep them untouched but
// never display them to whichever account happens to sign in first.
export function draftKey(userId: string, roomId: string): string {
  return `${userId}:${roomId}`;
}

interface DraftEntry {
  text: string;
  updatedAt: number;
}

interface DraftState {
  drafts: Record<string, DraftEntry>;

  failed: Record<string, string[]>;
  rememberFailed: (key: string, text: string) => void;
  takeFailed: (key: string) => string | undefined;
  setDraft: (key: string, text: string) => void;
  clearDraft: (key: string) => void;
}

// Device-local drafts: survive restarts, work fully offline, never synced
export const useDraftStore = create<DraftState>()(
  persist(
    (set, get) => ({
      drafts: {},
      failed: {},

      // A later draft may already be in progress when a send fails.
      rememberFailed: (key, text) =>
        set(({ failed }) => ({
          failed: { ...failed, [key]: [...(failed[key] ?? []), text] },
        })),

      takeFailed: (key) => {
        const [text, ...rest] = get().failed[key] ?? [];
        if (text === undefined) return;
        set(({ failed }) => {
          const next = { ...failed };
          if (rest.length) next[key] = rest;
          else delete next[key];
          return { failed: next };
        });
        return text;
      },

      setDraft: (key, text) => {
        set((state) => {
          if (!text.trim()) {
            if (!state.drafts[key]) return state;
            const { [key]: _, ...rest } = state.drafts;
            return { drafts: rest };
          }
          return {
            drafts: {
              ...state.drafts,
              [key]: { text, updatedAt: Date.now() },
            },
          };
        });
      },

      clearDraft: (key) => {
        set((state) => {
          if (!state.drafts[key]) return state;
          const { [key]: _, ...rest } = state.drafts;
          return { drafts: rest };
        });
      },
    }),
    {
      name: "talo-drafts",
      storage: createJSONStorage(() => AsyncStorage),
    }
  )
);

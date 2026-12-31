import { create } from "zustand";
import type { Session, User } from "@supabase/supabase-js";
import * as Linking from "expo-linking";
import i18n, {
  getStoredLanguage,
  isSupportedLanguage,
  setAppLanguage,
} from "@/src/i18n";
import { supabase } from "@/src/lib/supabase";
import { profileService } from "@/src/services/profileService";
import { removeCurrentPushRegistration } from "@/src/services/notificationService";
import { cacheService } from "@/src/services/cacheService";
import { outboxService } from "@/src/services/outboxService";
import { prefetchService } from "@/src/services/prefetchService";
import { presenceService } from "@/src/services/presenceService";
import { useRoomOpenStats } from "@/src/stores/roomOpenStats";
import { mediaService } from "@/src/services/mediaService";
import { OUTBOX_LOGOUT_DRAIN_MS } from "@/src/lib/constants";
import { useChatStore } from "@/src/stores/chatStore";
import { useRoomStore } from "@/src/stores/roomStore";
import { usePrivacyStore } from "@/src/stores/privacyStore";
import { useScrollAnchorStore } from "@/src/stores/scrollAnchorStore";
import { useJumpStore } from "@/src/stores/jumpStore";
import type { Profile } from "@/src/types";

interface AuthState {
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  accountVersion: number;
  initialized: boolean;
  loading: boolean;

  setSession: (session: Session | null) => void;
  setProfile: (profile: Profile | null) => void;
  setInitialized: (initialized: boolean) => void;
  initialize: () => () => void;
  fetchProfile: () => Promise<void>;
  // Trả về true nếu có session ngay (auto-confirm email đang bật)
  signUp: (email: string, password: string, username: string) => Promise<boolean>;
  signIn: (identifier: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  updatePassword: (newPassword: string) => Promise<void>;
}

let cleanup = Promise.resolve();
let profileRequest = 0;

export async function waitForAccountCleanup() {
  await cleanup;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  session: null,
  user: null,
  profile: null,
  accountVersion: 0,
  initialized: false,
  loading: false,

  setSession: (session) => {
    const previous = get().user?.id;
    const user = session?.user ?? null;
    if (previous !== user?.id) {
      profileRequest++;
      prefetchService.cancelAll();
      presenceService.reset();
      useRoomOpenStats.getState().setOwner(user?.id ?? null);
      useScrollAnchorStore.getState().setOwner(user?.id ?? null);
      if (previous) {
        // Includes expired sessions and password recovery, not just the
        // Settings button. Detach the old cache before rendering a new user.
        useChatStore.getState().reset();
        useRoomStore.getState().reset();
        usePrivacyStore.getState().reset();
        useJumpStore.getState().reset();
        cleanup = Promise.all([cacheService.wipe(), mediaService.wipe(previous)]).then(() => {});
      }
      set({ session, user, profile: null, accountVersion: get().accountVersion + 1 });
    } else {
      set({ session, user });
    }
  },

  setProfile: (profile) => set({ profile }),

  setInitialized: (initialized) => set({ initialized }),

  initialize: () => {
    // Supabase emits INITIAL_SESSION after restoring local credentials.
    // Don't block navigation on a profile request or fetch it twice at boot.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      get().setSession(session);
      set({ initialized: true });
      if (!session || (event === "TOKEN_REFRESHED" && get().profile)) return;
      clearTimeout(timer);
      // Never await another Supabase request inside the auth callback.
      timer = setTimeout(() => {
        if (get().user?.id === session.user.id) {
          void get().fetchProfile().catch((error) => console.error("[AuthStore.fetchProfile]", error));
        }
      }, 0);
    });
    return () => {
      clearTimeout(timer);
      subscription.unsubscribe();
    };
  },

  fetchProfile: async () => {
    const user = get().user;
    if (!user) return;

    const request = ++profileRequest;
    const { data } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", user.id)
      .single();

    if (data && request === profileRequest) {
      set({ profile: data });

      // An explicit choice on this device (e.g. the login-screen toggle)
      // wins over the profile and is synced up to it; the profile language
      // only applies when this device has no local choice yet.
      const localChoice = await getStoredLanguage();
      if (request !== profileRequest) return;
      if (localChoice) {
        if (data.preferred_language !== localChoice) {
          try {
            await profileService.updateProfile(user.id, {
              preferred_language: localChoice,
            });
            const profile = get().profile;
            if (request === profileRequest && profile) {
              set({ profile: { ...profile, preferred_language: localChoice } });
            }
          } catch (error) {
            console.error("[AuthStore.fetchProfile] sync language", error);
          }
        }
      } else if (
        isSupportedLanguage(data.preferred_language) &&
        data.preferred_language !== i18n.language
      ) {
        void setAppLanguage(data.preferred_language);
      }
    }
  },

  signUp: async (email, password, username) => {
    set({ loading: true });
    try {
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: { username, display_name: username },
        },
      });
      if (error) throw error;
      return !!data.session;
    } finally {
      set({ loading: false });
    }
  },

  signIn: async (identifier, password) => {
    set({ loading: true });
    try {
      // Cho phép đăng nhập bằng email hoặc username
      let email = identifier;
      if (!identifier.includes("@")) {
        const resolved = await profileService.getEmailByUsername(identifier);
        if (!resolved) {
          throw new Error(i18n.t("auth:errors.usernameNotFound"));
        }
        email = resolved;
      }

      const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });
      if (error) throw error;
    } finally {
      set({ loading: false });
    }
  },

  signOut: async () => {
    try {
      await removeCurrentPushRegistration();
    } catch (error) {
      console.error("[AuthStore.signOut] remove push registration", error);
    }

    // The outbox needs the current session to send, so drain before logout.
    await Promise.race([
      outboxService.resume(),
      new Promise<void>((resolve) => setTimeout(resolve, OUTBOX_LOGOUT_DRAIN_MS)),
    ]);
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
    await cleanup;
  },

  resetPassword: async (email) => {
    set({ loading: true });
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: Linking.createURL("/(auth)/reset-password"),
      });
      if (error) throw error;
    } finally {
      set({ loading: false });
    }
  },

  updatePassword: async (newPassword) => {
    set({ loading: true });
    try {
      const { error } = await supabase.auth.updateUser({
        password: newPassword,
      });
      if (error) throw error;

      await get().signOut();
    } finally {
      set({ loading: false });
    }
  },
}));

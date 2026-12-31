import { useEffect, useState, useCallback, useRef, useMemo, lazy, Suspense } from "react";
import { View, Text, TextInput, Pressable, InteractionManager } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  useReanimatedKeyboardAnimation,
} from "react-native-keyboard-controller";
import Animated, {
  interpolate,
  useAnimatedStyle,
} from "react-native-reanimated";
import * as ImagePicker from "expo-image-picker";
import { useTranslation } from "react-i18next";
import { KeyboardAvoidingView } from "@/src/lib/keyboard";
import { useMessages } from "@/src/hooks/useMessages";
import { useScrollManager, type ScrollFocusTarget } from "@/src/hooks/useScrollManager";
import { useTypingIndicator } from "@/src/hooks/useTypingIndicator";
import { useRoomParticipants } from "@/src/hooks/useRoomParticipants";
import { usePeerPresence } from "@/src/hooks/usePresence";
import { messageService } from "@/src/services/messageService";
import { roomService } from "@/src/services/roomService";
import { savedMessageService } from "@/src/services/savedMessageService";
import { scheduledMessageService } from "@/src/services/scheduledMessageService";
import { useAuthStore } from "@/src/stores/authStore";
import { useChatStore } from "@/src/stores/chatStore";
import { useRoomStore } from "@/src/stores/roomStore";
import { useVoiceCallStore } from "@/src/stores/voiceCallStore";
import { VOICE_CALL_SUPPORTED } from "@/src/lib/voiceCall";
import { FEATURE_VIDEO_CALLS } from "@/src/lib/constants";
import { draftKey, useDraftStore } from "@/src/stores/draftStore";
import { usePrivacyStore } from "@/src/stores/privacyStore";
import { usePresenceStore } from "@/src/stores/presenceStore";
import { prefetchService } from "@/src/services/prefetchService";
import { jumpBus } from "@/src/lib/jumpBus";
import { DRAFT_SAVE_DEBOUNCE_MS, MAX_ALBUM_IMAGES, FEATURE_PUSH_PRESENCE } from "@/src/lib/constants";
import { getAttachments } from "@/src/lib/messageMeta";
import {
  getMentionQuery,
  insertMention,
  extractMentions,
} from "@/src/lib/mentions";
import { ChatHeader } from "@/src/components/chat/ChatHeader";
import { MessageList } from "@/src/components/chat/MessageList";
import { NewMessagesPill } from "@/src/components/chat/NewMessagesPill";
import { JumpReturnChip } from "@/src/components/chat/JumpReturnChip";
import { MessageInput } from "@/src/components/chat/MessageInput";
import { MentionAutocomplete } from "@/src/components/chat/MentionAutocomplete";
import { TypingIndicator } from "@/src/components/chat/TypingIndicator";
import { MessageActions } from "@/src/components/chat/MessageActions";
import type { MessageLayout } from "@/src/components/chat/MessageBubble";
import { ReactionsSheet } from "@/src/components/chat/ReactionBar";
import { ReplyPreview } from "@/src/components/chat/ReplyPreview";
import { PinnedBanner } from "@/src/components/chat/PinnedBanner";
import { PollVotersSheet } from "@/src/components/chat/PollBubble";
import { Icon } from "@/src/components/ui/Icon";
import { Spinner } from "@/src/components/ui/LoadingSpinner";
import { ConfirmDialog } from "@/src/components/ui/ConfirmDialog";
import { Dialog } from "@/src/components/ui/Dialog";
import { Button } from "@/src/components/ui/Button";
import { FormMessage } from "@/src/components/ui/FormMessage";
import type { Message, MessageWithMeta, MessageAttachment, MessageMention, ScheduledMessage, Room } from "@/src/types";

// Lazy: sheets/modals below are chat-screen-only and closed at mount — on web
// they split out of the route chunk, on native their evaluation is deferred
// (same pattern as EmojiPicker in MessageInput)
const ReadReceiptsSheet = lazy(() =>
  import("@/src/components/chat/ReadReceiptsSheet").then((m) => ({
    default: m.ReadReceiptsSheet,
  }))
);
const AttachmentSheet = lazy(() =>
  import("@/src/components/chat/AttachmentSheet").then((m) => ({
    default: m.AttachmentSheet,
  }))
);
const ImageViewerModal = lazy(() =>
  import("@/src/components/chat/ImageViewerModal").then((m) => ({
    default: m.ImageViewerModal,
  }))
);
const PollComposer = lazy(() =>
  import("@/src/components/chat/PollComposer").then((m) => ({
    default: m.PollComposer,
  }))
);
const PinnedMessagesSheet = lazy(() =>
  import("@/src/components/chat/PinnedMessagesSheet").then((m) => ({
    default: m.PinnedMessagesSheet,
  }))
);
const ScheduleSheet = lazy(() =>
  import("@/src/components/chat/ScheduleSheet").then((m) => ({
    default: m.ScheduleSheet,
  }))
);
const ScheduledMessagesSheet = lazy(() =>
  import("@/src/components/chat/ScheduledMessagesSheet").then((m) => ({
    default: m.ScheduledMessagesSheet,
  }))
);
const ContactInfoSheet = lazy(() =>
  import("@/src/components/chat/ContactInfoSheet").then((m) => ({
    default: m.ContactInfoSheet,
  }))
);
const GroupInfoSheet = lazy(() =>
  import("@/src/components/chat/GroupInfoSheet").then((m) => ({
    default: m.GroupInfoSheet,
  }))
);
const ReportUserSheet = lazy(() =>
  import("@/src/components/chat/ReportUserSheet").then((m) => ({
    default: m.ReportUserSheet,
  }))
);

export default function ChatScreen() {
  const { t } = useTranslation(["chat", "common", "errors"]);
  const { roomId, focus, at } = useLocalSearchParams<{
    roomId: string;
    // Phase 9 §8: optional deep-link to a specific message (from search).
    focus?: string;
    at?: string;
  }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const user = useAuthStore((s) => s.user);
  const updateMessageInStore = useChatStore((s) => s.updateMessage);
  const {
    messages,
    loading,
    hasMore,
    loadFailed,
    retryLoad,
    sendMessage,
    sendAlbum,
    sendPoll,
    toggleReaction,
    votePoll,
    loadMore,
    retryMessage,
    discardMessage,
  } = useMessages(roomId!);
  const { typingUsers, startTyping, stopTyping } = useTypingIndicator(roomId!);

  // Phase 9 §8: a search result opens the room focused on one message. Freeze
  // the target from the launch params so re-renders never re-trigger the jump.
  const focusTarget = useMemo<ScrollFocusTarget | null>(
    () => (focus && at ? { messageId: focus, createdAt: at } : null),
    [focus, at]
  );
  const {
    listRef,
    initialScrollIndex,
    onScroll,
    onViewableItemsChanged,
    viewabilityConfig,
    showPill,
    scrollToBottom,
    returnToPrevious,
  } = useScrollManager(roomId!, messages, focusTarget);

  // Single participants fetch: header + read receipts share it
  const { participants, otherProfile } = useRoomParticipants(roomId!);

  // Room row: authoritative type + group name/avatar
  const [room, setRoom] = useState<Room | null>(null);
  useEffect(() => {
    if (!roomId) return;
    let disposed = false;
    setRoom(null);
    roomService
      .getRoom(roomId)
      .then((result) => {
        if (!disposed) setRoom(result);
      })
      .catch((err) => console.error("[ChatScreen] getRoom", err));
    return () => {
      disposed = true;
    };
  }, [roomId]);

  const participantCount = participants.length;
  const isGroup = room ? room.type === "group" : participantCount > 2;

  // Direct: the other person's name/avatar. Group: the room's own name/avatar.
  const roomName = isGroup
    ? room?.name ?? ""
    : otherProfile
      ? otherProfile.display_name || otherProfile.username
      : "";
  const roomAvatar = isGroup
    ? room?.avatar_url ?? null
    : otherProfile?.avatar_url ?? null;

  // Group info edit gate — mirrors the rooms_update RLS (admins only)
  const isRoomAdmin =
    participants.find((p) => p.user_id === user?.id)?.role === "admin";

  const handleRoomUpdated = useCallback((updated: Room) => {
    setRoom(updated);
    // Keep the room list in sync with the new name/avatar
    const uid = useAuthStore.getState().user?.id;
    if (uid) void useRoomStore.getState().fetchRooms(uid);
  }, []);

  // DM-only: privacy-gated peer presence + block state (get_peer_profile)
  const peerId = !isGroup ? otherProfile?.id ?? null : null;
  const { peer, refresh: refreshPeer } = usePeerPresence(peerId);
  const isDmBlocked = !!peer?.is_blocked_by_me;

  // Phase 10 §9: when push presence is on, prefer the live read model fed by the
  // room presence channel; otherwise fall back to the durable, privacy-gated
  // last-seen from get_peer_profile. Flag-off ⇒ selector is always undefined,
  // so this is byte-identical to the poll-only path.
  const livePresence = usePresenceStore((s) =>
    FEATURE_PUSH_PRESENCE && peerId ? s.byUser[peerId] : undefined
  );
  const isPeerOnline = livePresence
    ? livePresence.status === "online"
    : peer?.is_online;
  const peerLastSeenAt = livePresence
    ? livePresence.lastActiveAt
    : peer?.last_seen_at;

  // Phase 10 §5: a search jump wants the window AROUND the target, not just the
  // newest page — warm it as soon as the deep-link params resolve. No-op when
  // FEATURE_INTELLIGENT_PREFETCH is off; cancelled with the room scope on leave.
  useEffect(() => {
    if (roomId && at) prefetchService.warmSearchAround(roomId, at);
  }, [roomId, at]);

  // Composer text lives here so drafts can persist per room
  const [inputText, setInputText] = useState("");
  const inputTextRef = useRef("");
  const key = user && roomId ? draftKey(user.id, roomId) : null;
  const activeDraft = useRef<string | null>(null);
  const failedText = useDraftStore((s) => key ? s.failed[key]?.[0] : undefined);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  const updateInputText = useCallback((text: string) => {
    inputTextRef.current = text;
    setInputText(text);
  }, []);

  const [selectedMessage, setSelectedMessage] = useState<MessageWithMeta | null>(null);
  const [selectedMessageLayout, setSelectedMessageLayout] =
    useState<MessageLayout | null>(null);
  const [showActions, setShowActions] = useState(false);
  const [reactionsTarget, setReactionsTarget] = useState<MessageWithMeta | null>(null);
  const [receiptsTarget, setReceiptsTarget] = useState<MessageWithMeta | null>(null);
  const [votersTarget, setVotersTarget] = useState<MessageWithMeta | null>(null);
  const [showAttachSheet, setShowAttachSheet] = useState(false);
  const [showPollComposer, setShowPollComposer] = useState(false);
  const [albumView, setAlbumView] = useState<{
    images: MessageAttachment[];
    index: number;
  } | null>(null);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [chatError, setChatError] = useState("");
  // Users picked from the @ autocomplete; pruned against the text on send
  const [trackedMentions, setTrackedMentions] = useState<MessageMention[]>([]);
  const mentionQuery = getMentionQuery(inputText);
  const [showContactInfo, setShowContactInfo] = useState(false);
  const [showGroupInfo, setShowGroupInfo] = useState(false);
  // Report target: DM peer (from contact sheet) or a message sender
  const [reportTarget, setReportTarget] = useState<{
    userId: string;
    messageId?: string;
  } | null>(null);

  const [recallTarget, setRecallTarget] = useState<Message | null>(null);
  const [editingMessage, setEditingMessage] = useState<Message | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editError, setEditError] = useState("");

  const [pinnedMessages, setPinnedMessages] = useState<Message[]>([]);
  const [showPinnedSheet, setShowPinnedSheet] = useState(false);
  const [savedIds, setSavedIds] = useState<Set<string>>(new Set());
  const [scheduled, setScheduled] = useState<ScheduledMessage[]>([]);
  const [showScheduledList, setShowScheduledList] = useState(false);
  // Draft captured on long-press send; non-null while the schedule sheet is open
  const [scheduleDraft, setScheduleDraft] = useState<string | null>(null);

  // Collapse the bottom safe-area padding in sync with the keyboard so the
  // composer sits flush above it (no double gap, no jump) — runs on UI thread
  const { progress } = useReanimatedKeyboardAnimation();
  const composerInsetStyle = useAnimatedStyle(
    () => ({
      paddingBottom: interpolate(progress.value, [0, 1], [insets.bottom, 0]),
    }),
    [insets.bottom]
  );

  // Seed the composer from this account's draft. A late send failure from
  // another room must never replace what the user is currently typing.
  useEffect(() => {
    activeDraft.current = key;
    const readDraft = () => key ? useDraftStore.getState().drafts[key]?.text ?? "" : "";
    updateInputText(readDraft());
    const unsubscribe = useDraftStore.persist.onFinishHydration(() => {
      if (!inputTextRef.current) updateInputText(readDraft());
    });
    setReplyTo(null);
    setTrackedMentions([]);
    setChatError("");
    return () => {
      unsubscribe();
      activeDraft.current = null;
      clearTimeout(draftTimerRef.current);
      if (key) useDraftStore.getState().setDraft(key, inputTextRef.current);
    };
  }, [key, updateInputText]);

  const handleChangeText = useCallback(
    (text: string) => {
      updateInputText(text);
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = setTimeout(() => {
        if (key) useDraftStore.getState().setDraft(key, inputTextRef.current);
      }, DRAFT_SAVE_DEBOUNCE_MS);
    },
    [key, updateInputText]
  );

  // Feature data: pinned list, saved bookmarks, pending scheduled sends.
  // Deferred past the navigation transition (InteractionManager) — none of it
  // is needed for first paint, so the message list becomes interactive first.
  useEffect(() => {
    if (!roomId || !user) return;

    const task = InteractionManager.runAfterInteractions(() => {
      messageService
        .getPinnedMessages(roomId)
        .then(setPinnedMessages)
        .catch((err) => console.error("[ChatScreen] load pinned", err));
      savedMessageService
        .getSavedIdsForRoom(roomId)
        .then(setSavedIds)
        .catch((err) => console.error("[ChatScreen] load saved ids", err));
      scheduledMessageService
        .getPendingForRoom(roomId)
        .then(setScheduled)
        .catch((err) => console.error("[ChatScreen] load scheduled", err));
    });
    return () => task.cancel();
  }, [roomId, user]);

  // Keep the pinned list in sync with realtime pin/unpin/recall updates
  useEffect(() => {
    setPinnedMessages((prev) => {
      const byId = new Map(prev.map((m) => [m.id, m]));
      let changed = false;

      for (const m of messages) {
        if (m.pinned_at && !m.deleted_at) {
          const existing = byId.get(m.id);
          if (
            !existing ||
            existing.pinned_at !== m.pinned_at ||
            existing.content !== m.content
          ) {
            byId.set(m.id, m);
            changed = true;
          }
        } else if (byId.has(m.id)) {
          byId.delete(m.id);
          changed = true;
        }
      }

      if (!changed) return prev;
      return [...byId.values()].sort((a, b) =>
        (b.pinned_at ?? "").localeCompare(a.pinned_at ?? "")
      );
    });
  }, [messages]);

  const handleLongPress = useCallback(
    (message: MessageWithMeta, layout?: MessageLayout) => {
      setSelectedMessage(message);
      setSelectedMessageLayout(layout ?? null);
      setShowActions(true);
    },
    []
  );

  const handleShowReactions = useCallback((message: MessageWithMeta) => {
    setReactionsTarget(message);
  }, []);

  const handleViewReceipts = useCallback((message: MessageWithMeta) => {
    setReceiptsTarget(message);
  }, []);

  const handleViewVoters = useCallback((message: MessageWithMeta) => {
    setVotersTarget(message);
  }, []);

  const handleReportMessage = useCallback((message: MessageWithMeta) => {
    setReportTarget({ userId: message.sender_id, messageId: message.id });
  }, []);

  const handleUnblockPeer = useCallback(async () => {
    if (!user || !peer) return;
    try {
      await usePrivacyStore.getState().unblockUser(user.id, peer.id);
      refreshPeer();
    } catch {
      setChatError(t("block.unblockFailed"));
    }
  }, [user, peer, refreshPeer, t]);

  const handleOpenAlbum = useCallback(
    (message: MessageWithMeta, index: number) => {
      const images = getAttachments(message);
      if (images.length > 0) setAlbumView({ images, index });
    },
    []
  );

  const handleReply = useCallback((message: Message) => {
    setReplyTo(message);
  }, []);

  // Phase 11 §2: jump from the pinned sheet to a message in the conversation
  // (close the sheet first, then dispatch through the shared jump pipeline).
  const handleJumpToMessage = useCallback(
    (message: Message) => {
      setShowPinnedSheet(false);
      jumpBus.request({
        roomId: roomId!,
        messageId: message.id,
        createdAt: message.created_at ?? undefined,
        source: "pinned",
      });
    },
    [roomId]
  );

  const handleSelectMention = useCallback(
    (mention: MessageMention) => {
      updateInputText(insertMention(inputTextRef.current, mention.username));
      setTrackedMentions((prev) =>
        prev.some((m) => m.id === mention.id) ? prev : [...prev, mention]
      );
    },
    [updateInputText]
  );

  const handleEdit = useCallback((message: Message) => {
    setEditingMessage(message);
    setEditContent(message.content || "");
    setEditError("");
  }, []);

  const confirmEdit = async () => {
    if (!editingMessage || !editContent.trim()) {
      setEditError(t("message.editEmpty"));
      return;
    }

    try {
      const updated = await messageService.updateMessage(
        editingMessage.id,
        editContent.trim()
      );
      updateMessageInStore(updated);
      setEditingMessage(null);
      setEditContent("");
      setEditError("");
    } catch (err: unknown) {
      console.error("[ChatScreen] edit message", err);
      const msg =
        err instanceof Error ? err.message : t("message.editFailed");
      setEditError(msg);
    }
  };

  const handleRecall = useCallback((message: Message) => {
    setRecallTarget(message);
  }, []);

  const confirmRecall = async () => {
    if (!recallTarget || !user) return;

    const target = recallTarget;
    setRecallTarget(null);

    try {
      const updated = await messageService.deleteForEveryone(
        target,
        user.id
      );
      updateMessageInStore(updated);
    } catch (err: unknown) {
      console.error("[ChatScreen] recall message", err);
      const msg =
        err instanceof Error ? err.message : t("message.recallFailed");
      setChatError(msg);
    }
  };

  const handlePin = useCallback(
    async (message: Message, pinned: boolean) => {
      try {
        const updated = await messageService.setPinned(message.id, pinned);
        updateMessageInStore(updated);
        setPinnedMessages((prev) => {
          const rest = prev.filter((m) => m.id !== updated.id);
          if (!updated.pinned_at) return rest;
          return [updated, ...rest].sort((a, b) =>
            (b.pinned_at ?? "").localeCompare(a.pinned_at ?? "")
          );
        });
      } catch (err: unknown) {
        console.error("[ChatScreen] pin message", err);
        setChatError(t("message.pinFailed"));
      }
    },
    [updateMessageInStore, t]
  );

  const handleSave = useCallback(
    async (message: Message, save: boolean) => {
      if (!user) return;
      try {
        if (save) {
          await savedMessageService.save(user.id, message.id);
          setSavedIds((prev) => new Set(prev).add(message.id));
        } else {
          await savedMessageService.unsave(message.id);
          setSavedIds((prev) => {
            const next = new Set(prev);
            next.delete(message.id);
            return next;
          });
        }
      } catch (err: unknown) {
        console.error("[ChatScreen] save message", err);
        setChatError(t("message.saveFailed"));
      }
    },
    [user, t]
  );

  const handleLongPressSend = useCallback(
    (content: string) => {
      setScheduleDraft(content);
      updateInputText("");
    },
    [updateInputText]
  );

  const handleSchedulePick = useCallback(
    async (date: Date) => {
      if (!user || !roomId || !scheduleDraft) return;

      const draft = scheduleDraft;
      setScheduleDraft(null);

      try {
        const created = await scheduledMessageService.schedule(
          roomId,
          user.id,
          draft,
          date,
          replyTo?.id
        );
        setScheduled((prev) =>
          [...prev, created].sort((a, b) =>
            a.scheduled_at.localeCompare(b.scheduled_at)
          )
        );
        setReplyTo(null);
      } catch (err: unknown) {
        console.error("[ChatScreen] schedule message", err);
        updateInputText(draft);
        setChatError(t("schedule.failed"));
      }
    },
    [user, roomId, scheduleDraft, replyTo, updateInputText, t]
  );

  const handleScheduleClose = useCallback(() => {
    // Dismissed without picking — hand the draft back to the composer
    if (scheduleDraft) updateInputText(scheduleDraft);
    setScheduleDraft(null);
  }, [scheduleDraft, updateInputText]);

  const handleCancelScheduled = useCallback(
    async (item: ScheduledMessage) => {
      try {
        await scheduledMessageService.cancel(item.id);
        setScheduled((prev) => prev.filter((s) => s.id !== item.id));
      } catch (err: unknown) {
        console.error("[ChatScreen] cancel scheduled", err);
        setChatError(t("schedule.cancelFailed"));
      }
    },
    [t]
  );

  const handleSend = useCallback(
    async (content: string) => {
      if (!key || !content.trim() || !inputTextRef.current.trim()) return;
      const mentions = extractMentions(content, trackedMentions);
      setChatError("");
      setTrackedMentions([]);
      setReplyTo(null);
      updateInputText("");
      clearTimeout(draftTimerRef.current);
      useDraftStore.getState().clearDraft(key);

      try {
        await sendMessage(content, mentions, replyTo?.id);
      } catch {
        const drafts = useDraftStore.getState();
        if (activeDraft.current !== key || inputTextRef.current) {
          drafts.rememberFailed(key, content);
          return;
        }
        updateInputText(content);
        drafts.setDraft(key, content);
        setTrackedMentions(mentions);
        setReplyTo((current) => current ?? replyTo);
        setChatError(t("message.sendFailed"));
      }
    },
    [key, replyTo, sendMessage, updateInputText, trackedMentions, t]
  );

  const restoreFailed = () => {
    if (!key || inputTextRef.current) return;
    const drafts = useDraftStore.getState();
    const text = drafts.takeFailed(key);
    if (!text) return;
    updateInputText(text);
    drafts.setDraft(key, text);
  };

  // "+" opens the attachment sheet; the picker/composer follow from there
  const handleAttach = useCallback(() => {
    if (chatError) setChatError("");
    setShowAttachSheet(true);
  }, [chatError]);

  const handlePickPhotos = useCallback(async () => {
    if (!user || !roomId) return;

    const permission =
      await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      setChatError(t("errors:mediaLibraryPermission"));
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: true,
      selectionLimit: MAX_ALBUM_IMAGES,
      quality: 0.8,
    });

    if (result.canceled || result.assets.length === 0) return;

    try {
      await sendAlbum(result.assets.map((asset) => asset.uri));
    } catch (err: unknown) {
      console.error("[ChatScreen] send album", err);
      setChatError(t("album.sendFailed"));
    }
  }, [roomId, user, sendAlbum, t]);

  const handleSendPoll = useCallback(
    async (question: string, options: string[]) => {
      try {
        await sendPoll(question, options);
      } catch (err: unknown) {
        console.error("[ChatScreen] send poll", err);
        setChatError(t("poll.sendFailed"));
      }
    },
    [sendPoll, t]
  );

  // 1:1 voice calling — DM only.
  const startVoiceCall = useVoiceCallStore((s) => s.startCall);
  const handleStartVoiceCall = useCallback(
    () => {
      if (!roomId || !otherProfile) return;
      void startVoiceCall(
        roomId,
        {
          id: otherProfile.id,
          name: otherProfile.display_name || otherProfile.username,
          avatar: otherProfile.avatar_url ?? null,
        },
      );
    },
    [roomId, otherProfile, startVoiceCall]
  );
  const handleStartVideoCall = useCallback(
    () => {
      if (!roomId || !otherProfile) return;
      void startVoiceCall(roomId, {
        id: otherProfile.id,
        name: otherProfile.display_name || otherProfile.username,
        avatar: otherProfile.avatar_url ?? null,
      }, "video");
    },
    [roomId, otherProfile, startVoiceCall]
  );
  const canCall = !isGroup && !!otherProfile && VOICE_CALL_SUPPORTED && !isDmBlocked;

  if (!roomId) {
    return <Spinner fullScreen />;
  }

  return (
    <KeyboardAvoidingView
      className="flex-1 bg-background"
      behavior="padding"
    >
      <View style={{ paddingTop: insets.top }}>
        <ChatHeader
          name={roomName || t("defaultRoomName")}
          avatarUrl={roomAvatar}
          isOnline={!isGroup ? isPeerOnline : undefined}
          lastSeenAt={!isGroup ? peerLastSeenAt : undefined}
          participantCount={isGroup ? participantCount : undefined}
          onPressInfo={
            isGroup && room
              ? () => setShowGroupInfo(true)
              : otherProfile
                ? () => setShowContactInfo(true)
                : undefined
          }
          onStartAudioCall={canCall ? handleStartVoiceCall : undefined}
          onStartVideoCall={canCall && FEATURE_VIDEO_CALLS ? handleStartVideoCall : undefined}
          onPressMedia={() =>
            router.push({ pathname: "/chat/media", params: { roomId } })
          }
        />
        <PinnedBanner
          pinnedMessages={pinnedMessages}
          onPress={() => setShowPinnedSheet(true)}
        />
      </View>

      <View className="flex-1">
        {loadFailed && (
          <Pressable
            accessibilityRole="button"
            onPress={retryLoad}
            className="mx-4 my-2 rounded-xl bg-danger-bg px-4 py-3"
          >
            <Text className="font-sans text-caption text-danger">
              {t("message.loadFailed")} {t("rooms.retry")}
            </Text>
          </Pressable>
        )}
        <MessageList
          loadFailed={loadFailed}
          messages={messages}
          loading={loading}
          hasMore={hasMore}
          participants={participants}
          showPollVoters={isGroup}
          onLoadMore={loadMore}
          onMessageLongPress={handleLongPress}
          onSwipeReply={handleReply}
          onToggleReaction={toggleReaction}
          onShowReactions={handleShowReactions}
          onOpenAlbum={handleOpenAlbum}
          onVote={votePoll}
          onViewVoters={handleViewVoters}
          onRetryMessage={retryMessage}
          onDiscardMessage={discardMessage}
          listRef={listRef}
          initialScrollIndex={initialScrollIndex}
          onScroll={onScroll}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={viewabilityConfig}
        />
        <NewMessagesPill
          visible={showPill}
          roomId={roomId!}
          onPress={scrollToBottom}
        />
        <JumpReturnChip roomId={roomId!} onPress={returnToPrevious} />
      </View>

      <Animated.View style={composerInsetStyle}>
        <TypingIndicator typingUsers={typingUsers} />
        {chatError ? (
          <View className="border-t border-divider bg-danger-bg px-4 py-2">
            <FormMessage>{chatError}</FormMessage>
          </View>
        ) : null}
        {failedText && (
          <Pressable
            onPress={restoreFailed}
            disabled={!!inputText}
            accessibilityRole="button"
            className="border-t border-divider bg-danger-bg px-4 py-2"
          >
            <FormMessage>
              {inputText ? t("message.failedPending") : t("message.restoreFailed")}
            </FormMessage>
            <Text numberOfLines={1} className="font-sans text-caption text-fg">
              {failedText}
            </Text>
          </Pressable>
        )}
        {scheduled.length > 0 && (
          <Pressable
            className="flex-row items-center gap-2 border-t border-divider bg-surface px-4 py-2 active:bg-pressed"
            onPress={() => setShowScheduledList(true)}
            accessibilityRole="button"
            accessibilityLabel={t("schedule.listTitle")}
          >
            <Icon
              name={{ ios: "clock", android: "schedule", web: "schedule" }}
              tone="secondary"
              size="sm"
            />
            <Text className="font-sans text-caption text-fg-secondary">
              {t("schedule.pending", { count: scheduled.length })}
            </Text>
          </Pressable>
        )}
        {replyTo && (
          <ReplyPreview
            message={replyTo}
            onDismiss={() => setReplyTo(null)}
          />
        )}
        {mentionQuery !== null && !isDmBlocked && (
          <MentionAutocomplete
            participants={participants}
            query={mentionQuery}
            excludeUserId={user?.id}
            onSelect={handleSelectMention}
          />
        )}
        {isDmBlocked ? (
          // Blocked DM: composer is replaced — RLS also rejects sends server-side
          <View className="flex-row items-center justify-between border-t border-divider bg-surface px-4 py-3">
            <Text className="flex-1 font-sans text-caption text-fg-secondary">
              {t("block.blockedBanner")}
            </Text>
            <Pressable
              onPress={handleUnblockPeer}
              className="rounded-full border border-border px-3 py-1.5 active:bg-pressed"
              accessibilityRole="button"
            >
              <Text className="font-sans-medium text-caption text-fg">
                {t("block.unblock")}
              </Text>
            </Pressable>
          </View>
        ) : (
          <MessageInput
            value={inputText}
            onChangeText={handleChangeText}
            onSend={handleSend}
            onAttach={handleAttach}
            onLongPressSend={handleLongPressSend}
            onTypingStart={startTyping}
            onTypingStop={stopTyping}
          />
        )}
      </Animated.View>

      <MessageActions
        message={selectedMessage}
        visible={showActions}
        messageLayout={selectedMessageLayout}
        isSaved={selectedMessage ? savedIds.has(selectedMessage.id) : false}
        onClose={() => {
          setShowActions(false);
          setSelectedMessageLayout(null);
        }}
        onReply={handleReply}
        onPin={handlePin}
        onSave={handleSave}
        onEdit={handleEdit}
        onDelete={handleRecall}
        onReact={toggleReaction}
        onViewReceipts={handleViewReceipts}
        onReport={handleReportMessage}
      />

      <ReactionsSheet
        message={reactionsTarget}
        visible={!!reactionsTarget}
        onClose={() => setReactionsTarget(null)}
      />

      {/* Closed-at-mount sheets — fallback null is invisible while chunks load */}
      <Suspense fallback={null}>
        <ContactInfoSheet
          visible={showContactInfo}
          peer={peer}
          fallbackName={roomName || t("defaultRoomName")}
          fallbackAvatarUrl={roomAvatar}
          onClose={() => setShowContactInfo(false)}
          onReport={() => {
            if (otherProfile) setReportTarget({ userId: otherProfile.id });
          }}
          onBlockChanged={refreshPeer}
        />

        {room && (
          <GroupInfoSheet
            visible={showGroupInfo}
            room={room}
            participants={participants}
            isAdmin={isRoomAdmin}
            onClose={() => setShowGroupInfo(false)}
            onRoomUpdated={handleRoomUpdated}
          />
        )}

        <ReportUserSheet
          visible={!!reportTarget}
          reportedUserId={reportTarget?.userId ?? null}
          messageId={reportTarget?.messageId ?? null}
          onClose={() => setReportTarget(null)}
        />

        <ReadReceiptsSheet
          message={receiptsTarget}
          visible={!!receiptsTarget}
          onClose={() => setReceiptsTarget(null)}
        />

        <PollVotersSheet
          message={votersTarget}
          visible={!!votersTarget}
          onClose={() => setVotersTarget(null)}
        />

        <AttachmentSheet
          visible={showAttachSheet}
          onClose={() => setShowAttachSheet(false)}
          onPickPhotos={handlePickPhotos}
          onCreatePoll={() => setShowPollComposer(true)}
        />

        <PollComposer
          visible={showPollComposer}
          onClose={() => setShowPollComposer(false)}
          onSubmit={handleSendPoll}
        />

        <ImageViewerModal
          attachments={albumView?.images ?? []}
          initialIndex={albumView?.index ?? 0}
          visible={!!albumView}
          onClose={() => setAlbumView(null)}
        />

        <PinnedMessagesSheet
          visible={showPinnedSheet}
          pinnedMessages={pinnedMessages}
          onClose={() => setShowPinnedSheet(false)}
          onUnpin={(message) => handlePin(message, false)}
          onJump={handleJumpToMessage}
        />

        <ScheduleSheet
          visible={scheduleDraft !== null}
          onClose={handleScheduleClose}
          onPick={handleSchedulePick}
        />

        <ScheduledMessagesSheet
          visible={showScheduledList}
          scheduledMessages={scheduled}
          onClose={() => setShowScheduledList(false)}
          onCancel={handleCancelScheduled}
        />
      </Suspense>

      <ConfirmDialog
        visible={!!recallTarget}
        title={t("message.recallTitle")}
        message={t("message.recallConfirm")}
        confirmText={t("message.recallAction")}
        cancelText={t("common:actions.cancel")}
        destructive
        onConfirm={confirmRecall}
        onCancel={() => setRecallTarget(null)}
      />

      <Dialog
        visible={!!editingMessage}
        onClose={() => setEditingMessage(null)}
        title={t("message.editTitle")}
        footer={
          <>
            <View className="flex-1">
              <Button
                title={t("common:actions.cancel")}
                variant="secondary"
                size="md"
                onPress={() => setEditingMessage(null)}
              />
            </View>
            <View className="flex-1">
              <Button
                title={t("common:actions.save")}
                size="md"
                onPress={confirmEdit}
              />
            </View>
          </>
        }
      >
        <TextInput
          className={`mt-2 min-h-[88px] rounded-xl border bg-surface-secondary px-4 py-3 font-sans text-body text-fg ${
            editError ? "border-danger" : "border-border"
          }`}
          value={editContent}
          onChangeText={(text) => {
            setEditContent(text);
            if (editError) setEditError("");
          }}
          multiline
          autoFocus
        />
        {editError ? (
          <FormMessage className="mt-2">{editError}</FormMessage>
        ) : null}
      </Dialog>
    </KeyboardAvoidingView>
  );
}

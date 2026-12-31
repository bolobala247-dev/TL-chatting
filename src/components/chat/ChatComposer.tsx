import { lazy, memo, Suspense, useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { InteractionManager, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  useReanimatedKeyboardAnimation,
} from "react-native-keyboard-controller";
import Animated, {
  interpolate,
  useAnimatedStyle,
} from "react-native-reanimated";
import { useTranslation } from "react-i18next";
import { useTypingIndicator } from "@/src/hooks/useTypingIndicator";
import { prefetchService } from "@/src/services/prefetchService";
import { scheduledMessageService } from "@/src/services/scheduledMessageService";
import { draftKey, useDraftStore } from "@/src/stores/draftStore";
import {
  getMentionQuery,
  insertMention,
  extractMentions,
} from "@/src/lib/mentions";
import { MessageInput } from "@/src/components/chat/MessageInput";
import { MentionAutocomplete } from "@/src/components/chat/MentionAutocomplete";
import { TypingIndicator } from "@/src/components/chat/TypingIndicator";
import { ReplyPreview } from "@/src/components/chat/ReplyPreview";
import { Icon } from "@/src/components/ui/Icon";
import { FormMessage } from "@/src/components/ui/FormMessage";
import { useAuthStore } from "@/src/stores/authStore";
import { DRAFT_SAVE_DEBOUNCE_MS } from "@/src/lib/constants";
import type { useMessages } from "@/src/hooks/useMessages";
import type { Message, MessageMention, RoomParticipantWithProfile, ScheduledMessage } from "@/src/types";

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

export interface ComposerHandle {
  reply: (message: Message) => void;
}

interface ComposerProps {
  ref: Ref<ComposerHandle>;
  roomId: string;
  participants: RoomParticipantWithProfile[];
  isDmBlocked: boolean;
  sendMessage: ReturnType<typeof useMessages>["sendMessage"];
  chatError: string;
  setChatError: (error: string) => void;
  onAttach: () => void;
  onUnblock: () => void;
}

export const ChatComposer = memo(function ChatComposer({
  ref, roomId, participants, isDmBlocked, sendMessage,
  chatError, setChatError, onAttach, onUnblock,
}: ComposerProps) {
  const { t } = useTranslation("chat");
  const user = useAuthStore(s => s.user);
  const insets = useSafeAreaInsets();
  const { typingUsers, startTyping, stopTyping } = useTypingIndicator(roomId);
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

  const [replyTo, setReplyTo] = useState<Message | null>(null);
  useImperativeHandle(ref, () => ({ reply: setReplyTo }), []);
  // Users picked from the @ autocomplete; pruned against the text on send
  const [trackedMentions, setTrackedMentions] = useState<MessageMention[]>([]);
  const mentionQuery = getMentionQuery(inputText);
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
  }, [key, updateInputText, setChatError]);

  const handleChangeText = useCallback(
    (text: string) => {
      prefetchService.noteActivity();
      updateInputText(text);
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = setTimeout(() => {
        if (key) useDraftStore.getState().setDraft(key, inputTextRef.current);
      }, DRAFT_SAVE_DEBOUNCE_MS);
    },
    [key, updateInputText]
  );

  useEffect(() => {
    if (!user) return;
    let disposed = false;
    const task = InteractionManager.runAfterInteractions(() => {
      scheduledMessageService
        .getPendingForRoom(roomId)
        .then(rows => { if (!disposed) setScheduled(rows); })
        .catch((err) => console.error("[ChatComposer] load scheduled", err));
    });
    return () => {
      disposed = true;
      task.cancel();
    };
  }, [roomId, user]);

  const handleSelectMention = useCallback(
    (mention: MessageMention) => {
      updateInputText(insertMention(inputTextRef.current, mention.username));
      setTrackedMentions((prev) =>
        prev.some((m) => m.id === mention.id) ? prev : [...prev, mention]
      );
    },
    [updateInputText]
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
        setReplyTo(current => current === replyTo ? null : current);
      } catch (err: unknown) {
        console.error("[ChatComposer] schedule message", err);
        if (key && (activeDraft.current !== key || inputTextRef.current)) {
          useDraftStore.getState().rememberFailed(key, draft);
          return;
        }
        updateInputText(draft);
        setChatError(t("schedule.failed"));
      }
    },
    [user, roomId, key, scheduleDraft, replyTo, updateInputText, setChatError, t]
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
        console.error("[ChatComposer] cancel scheduled", err);
        setChatError(t("schedule.cancelFailed"));
      }
    },
    [setChatError, t]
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
    [key, replyTo, sendMessage, updateInputText, trackedMentions, setChatError, t]
  );

  const restoreFailed = () => {
    if (!key || inputTextRef.current) return;
    const drafts = useDraftStore.getState();
    const text = drafts.takeFailed(key);
    if (!text) return;
    updateInputText(text);
    drafts.setDraft(key, text);
  };

  return (
    <>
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
              onPress={onUnblock}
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
            onAttach={onAttach}
            onLongPressSend={handleLongPressSend}
            onTypingStart={startTyping}
            onTypingStop={stopTyping}
          />
        )}
      </Animated.View>
      <Suspense fallback={null}>
        {scheduleDraft !== null && (
          <ScheduleSheet
            visible
            onClose={handleScheduleClose}
            onPick={handleSchedulePick}
          />
        )}

        {showScheduledList && (
          <ScheduledMessagesSheet
            visible
            scheduledMessages={scheduled}
            onClose={() => setShowScheduledList(false)}
            onCancel={handleCancelScheduled}
          />
        )}
      </Suspense>
    </>
  );
});

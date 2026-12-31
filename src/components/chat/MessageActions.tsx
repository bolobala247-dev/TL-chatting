import { lazy, Suspense, useEffect, useState } from "react";
import {
  Modal,
  ScrollView,
  Pressable,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MessageWithMeta } from "@/src/types";
import { useAuthStore } from "@/src/stores/authStore";
import { useTranslation } from "react-i18next";
import { QUICK_REACTIONS, EDIT_MESSAGE_WINDOW_MS } from "@/src/lib/constants";
import { useThemeColors, elevationOverlay } from "@/src/theme";
import { Icon, type IconName } from "@/src/components/ui/Icon";
import { Emoji } from "@/src/components/ui/Emoji";
import type { MessageLayout } from "./MessageBubble";

interface MessageActionsProps {
  message: MessageWithMeta | null;
  visible: boolean;
  /** Window coordinates of the selected bubble, used to anchor the reaction bar. */
  messageLayout?: MessageLayout | null;
  /** Whether the current user already bookmarked this message. */
  isSaved: boolean;
  onClose: () => void;
  onReply: (message: MessageWithMeta) => void;
  onPin: (message: MessageWithMeta, pinned: boolean) => void;
  onSave: (message: MessageWithMeta, save: boolean) => void;
  onEdit: (message: MessageWithMeta) => void;
  /** Recall — "delete for everyone" (soft delete). */
  onDelete: (message: MessageWithMeta) => void;
  /** Toggle a quick reaction on the message. */
  onReact: (message: MessageWithMeta, emoji: string) => void;
  /** Open the "seen by" list for an own message. */
  onViewReceipts: (message: MessageWithMeta) => void;
  /** Report someone else's message (evidence snapshotted server-side). */
  onReport: (message: MessageWithMeta) => void;
}

interface MoreAction {
  label: string;
  icon: IconName;
  run: () => void;
  destructive?: boolean;
}

const EmojiPicker = lazy(() => import("./EmojiPicker"));

export function MessageActions({
  message,
  visible,
  messageLayout,
  isSaved,
  onClose,
  onReply,
  onPin,
  onSave,
  onEdit,
  onDelete,
  onReact,
  onViewReceipts,
  onReport,
}: MessageActionsProps) {
  const userId = useAuthStore((s) => s.user?.id);
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const { t } = useTranslation(["chat", "common"]);
  const [panel, setPanel] = useState<"quick" | "more" | "emoji">("quick");
  const [expired, setExpired] = useState(false);
  const sentAt = message?.created_at ? Date.parse(message.created_at) : NaN;
  const expiresAt = sentAt + EDIT_MESSAGE_WINDOW_MS;
  const isMine = !!userId && message?.sender_id === userId;

  useEffect(() => {
    setPanel("quick");
    setExpired(false);
    if (!visible || !isMine || message?.type !== "text") return;
    const remaining = expiresAt - Date.now();
    if (remaining > 0) {
      const timer = setTimeout(() => setExpired(true), Math.min(remaining, EDIT_MESSAGE_WINDOW_MS));
      return () => clearTimeout(timer);
    }
  }, [visible, message?.id, message?.type, isMine, expiresAt]);

  if (!visible || !message || message.deleted_at || message.outbox_status ||
      message.id.startsWith("temp-") || message.type === "system") return null;

  const isPinned = !!message.pinned_at;
  const reactionBarWidth = Math.min(screenWidth - 32, 360);
  const reactionBarLeft = messageLayout
    ? Math.min(
        Math.max(16, messageLayout.x + messageLayout.width / 2 - reactionBarWidth / 2),
        Math.max(16, screenWidth - reactionBarWidth - 16)
      )
    : 16;
  const reactionBarTop = messageLayout
    ? Math.max(insets.top + 12, messageLayout.y - 68)
    : Math.max(insets.top + 80, screenHeight * 0.35);

  const react = (emoji: string) => {
    onReact(message, emoji);
    onClose();
  };
  const moreActions: MoreAction[] = [
    {
      label: t(isPinned ? "actions.unpin" : "actions.pin"),
      icon: isPinned
        ? { ios: "pin.slash", android: "keep_off", web: "keep_off" }
        : { ios: "pin", android: "keep", web: "keep" },
      run: () => onPin(message, !isPinned),
    },
  ];
  if (isMine) {
    const now = Date.now();
    if (message.type === "text" && !expired && Number.isFinite(sentAt) && now < expiresAt) {
      moreActions.push({
        label: t("common:actions.edit"),
        icon: { ios: "pencil", android: "edit", web: "edit" },
        run: () => { if (Date.now() < expiresAt) onEdit(message); },
      });
    }
    moreActions.push({
      label: t("receipts.viewSeen"),
      icon: { ios: "eye", android: "visibility", web: "visibility" },
      run: () => onViewReceipts(message),
    }, {
      label: t("actions.recall"),
      icon: { ios: "trash", android: "delete", web: "delete" },
      destructive: true,
      run: () => onDelete(message),
    });
  } else {
    moreActions.push({
      label: t("report.action"),
      icon: { ios: "flag", android: "flag", web: "flag" },
      destructive: true,
      run: () => onReport(message),
    });
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={() => (panel !== "quick" ? setPanel("quick") : onClose())}
    >
      <View className="flex-1">
        <Pressable
          className="absolute inset-0"
          style={{ backgroundColor: colors.scrim }}
          onPress={onClose}
          accessibilityLabel={t("common:actions.close")}
        />

        {panel === "emoji" ? (
          <View className="absolute inset-x-0 bottom-0 bg-surface" style={{ paddingBottom: insets.bottom }}>
            <Suspense fallback={null}>
              <EmojiPicker onPick={react} />
            </Suspense>
          </View>
        ) : panel === "more" ? (
          <View
            className="absolute self-center rounded-3xl border border-border bg-surface px-7 py-6"
            style={[elevationOverlay, { top: "20%", maxHeight: "75%", width: "84%", maxWidth: 420 }]}
          >
            <Text className="font-sans text-headline text-fg">{t("actions.more")}</Text>
            <ScrollView className="mt-4">
              {moreActions.map((action) => (
                <Pressable
                  key={action.label}
                  className="flex-row items-center gap-4 py-3 active:bg-pressed"
                  onPress={() => { action.run(); onClose(); }}
                  accessibilityRole="button"
                >
                  <Icon
                    name={action.icon}
                    tone={action.destructive ? "danger" : "secondary"}
                    size="md"
                  />
                  <Text
                    className={`font-sans text-body ${
                      action.destructive ? "text-danger" : "text-fg"
                    }`}
                  >
                    {action.label}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        ) : (
          <>
            <View
              className="absolute flex-row items-center rounded-full border border-border bg-surface-secondary px-2 py-2"
              style={{
                left: reactionBarLeft,
                top: reactionBarTop,
                width: reactionBarWidth,
              }}
            >
              {QUICK_REACTIONS.map((emoji) => {
                const reacted = (message.message_reactions ?? []).some(
                  (reaction) =>
                    reaction.user_id === userId && reaction.emoji === emoji
                );
                return (
                  <Pressable
                    key={emoji}
                    className={`flex-1 items-center justify-center rounded-full py-1 ${
                      reacted ? "bg-ink/10" : "active:bg-pressed"
                    }`}
                    onPress={() => react(emoji)}
                    accessibilityRole="button"
                    accessibilityLabel={emoji}
                  >
                    <Emoji emoji={emoji} size={27} />
                  </Pressable>
                );
              })}
              <Pressable
                className="h-11 w-11 items-center justify-center rounded-full bg-ink/10"
                onPress={() => setPanel("emoji")}
                accessibilityRole="button"
                accessibilityLabel={t("actions.addReaction")}
              >
                <Icon
                  name={{ ios: "plus", android: "add", web: "add" }}
                  tone="secondary"
                  size="lg"
                />
              </Pressable>
            </View>

            <View
              className="absolute inset-x-0 bottom-0 flex-row border-t border-divider bg-surface"
              style={{
                paddingBottom: Math.max(insets.bottom, 12),
                paddingTop: 12,
              }}
            >
              <Pressable
                className="flex-1 items-center gap-2 py-1 active:bg-pressed"
                onPress={() => {
                  onReply(message);
                  onClose();
                }}
                accessibilityRole="button"
              >
                <Icon
                  name={{
                    ios: "arrowshape.turn.up.left.fill",
                    android: "reply",
                    web: "reply",
                  }}
                  tone="primary"
                  size="lg"
                />
                <Text className="font-sans text-body text-fg">{t("common:actions.reply")}</Text>
              </Pressable>
              <Pressable
                className="flex-1 items-center gap-2 py-1 active:bg-pressed"
                onPress={() => { onSave(message, !isSaved); onClose(); }}
                accessibilityRole="button"
              >
                <Icon
                  name={isSaved
                    ? { ios: "bookmark.slash", android: "bookmark_remove", web: "bookmark_remove" }
                    : { ios: "bookmark", android: "bookmark", web: "bookmark" }}
                  tone="primary"
                  size="lg"
                />
                <Text className="text-center font-sans text-body text-fg">
                  {t(isSaved ? "actions.unsave" : "actions.save")}
                </Text>
              </Pressable>
              <Pressable
                className="flex-1 items-center gap-2 py-1 active:bg-pressed"
                onPress={() => setPanel("more")}
                accessibilityRole="button"
              >
                <Icon
                  name={{ ios: "line.3.horizontal", android: "menu", web: "menu" }}
                  tone="primary"
                  size="lg"
                />
                <Text className="font-sans text-body text-fg">{t("actions.more")}</Text>
              </Pressable>
            </View>
          </>
        )}
      </View>
    </Modal>
  );
}

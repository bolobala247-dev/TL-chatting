import type { MessageWithMeta } from "@/src/types";

export interface MessageRow {
  message: MessageWithMeta;
  showDate: boolean;
  isFirstInGroup: boolean;
  isLastInGroup: boolean;
}

const GROUP_GAP_MS = 2 * 60_000;

// Store order is newest first. Compute each chronological boundary once,
// without mutating the store or inserting extra rows into scroll indices.
export function buildMessageRows(messages: readonly MessageWithMeta[]): MessageRow[] {
  const rows: MessageRow[] = [];
  let previousDate: Date | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const previous = rows[rows.length - 1];
    const date = message.created_at ? new Date(message.created_at) : undefined;
    const showDate = !!date && (!previousDate ||
      date.getFullYear() !== previousDate.getFullYear() ||
      date.getMonth() !== previousDate.getMonth() ||
      date.getDate() !== previousDate.getDate());
    const gap = date && previousDate ? date.getTime() - previousDate.getTime() : Infinity;
    const grouped = !showDate && gap >= 0 && gap <= GROUP_GAP_MS &&
      previous?.message.sender_id === message.sender_id &&
      message.type !== "system" && previous.message.type !== "system" &&
      !message.deleted_at && !previous.message.deleted_at;
    if (grouped) previous.isLastInGroup = false;
    rows.push({ message, showDate, isFirstInGroup: !grouped, isLastInGroup: true });
    previousDate = date;
  }
  return rows;
}

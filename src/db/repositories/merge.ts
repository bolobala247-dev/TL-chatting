import type { MessageWithMeta } from "@/src/types";

/**
 * Repository-layer merge logic for synchronization batches (Invariant #3).
 *
 * Pure and idempotent: applying the same server batch twice yields the same
 * window. Dedups by message id (server row wins on content/flags), preserves
 * local reactions/votes only if omitted from the server response, re-sorts
 * newest-first by created_at, and caps to the in-memory window size.
 *
 * No SQLite, no store, no side effects — this is the single place that knows
 * how server rows reconcile with an existing window. Both the RAM patch
 * (via syncService/chatStore) and reasoning about persistence use it.
 */

// A delta select includes embeds. An empty array means the last vote or
// reaction was removed. Only a raw event missing the embed needs a fallback.
function mergeRow(
  existing: MessageWithMeta,
  server: MessageWithMeta
): MessageWithMeta {
  return {
    ...server,
    message_reactions: server.message_reactions ?? existing.message_reactions,
    poll_votes: server.poll_votes ?? existing.poll_votes,
  };
}

export function mergeMessageWindow(
  existing: MessageWithMeta[],
  incoming: MessageWithMeta[],
  cap: number
): MessageWithMeta[] {
  if (incoming.length === 0) return existing;

  const byId = new Map(existing.map((m) => [m.id, m]));
  for (const row of incoming) {
    const prev = byId.get(row.id);
    byId.set(row.id, prev ? mergeRow(prev, row) : row);
  }

  const merged = Array.from(byId.values());
  // Parse each timestamp once (not per comparison) before sorting — mirrors
  // the one-parse sort in chatStore.fetchMessages.
  const timeById = new Map(
    merged.map((m) => [m.id, new Date(m.created_at ?? 0).getTime()])
  );
  merged.sort((a, b) => timeById.get(b.id)! - timeById.get(a.id)!);

  return merged.length > cap ? merged.filter((m, i) => i < cap || m.outbox_status) : merged;
}

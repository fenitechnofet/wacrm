import type { SupabaseClient } from '@supabase/supabase-js';

import { allowedPredecessors, isRecipientStatus } from '@/lib/broadcast-status';
import type { RecipientStatus } from '@/types';

export const BROADCAST_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// Mirrors PENDING_STATUS_TTL_MS in message-status-sync.ts — a parked
// status (real race, or a wamid that never belonged to a broadcast at
// all) is reclaimed after a day either way.
export const PENDING_RECIPIENT_STATUS_TTL_MS = 24 * 60 * 60 * 1000;

export interface RecipientStatusFailure {
  code: number;
  title: string;
  details: string | null;
}

export interface RecipientStatusEvent {
  whatsappMessageId: string;
  status: string;
  occurredAt: string;
  failure: RecipientStatusFailure | null;
}

export type RecipientStatusOutcome = 'updated' | 'skipped' | 'parked' | 'error';

interface PendingRecipientStatusRow {
  status: string;
  error_code: number | null;
  error_title: string | null;
  error_details: string | null;
  occurred_at: string | null;
}

function failureMessage(failure: RecipientStatusFailure): string {
  return (
    `[${failure.code}] ${failure.title}` +
    (failure.details ? `: ${failure.details}` : '')
  );
}

/**
 * Apply one status event to whichever recipient row already carries
 * this wamid. Distinguishes three outcomes the caller needs to tell
 * apart:
 *   - 'parked': no row carries this wamid *yet* — either the send
 *     path's `whatsapp_message_id` write hasn't committed (a real
 *     race), or this wamid never belongs to a broadcast at all.
 *   - 'skipped': a row exists but the transition isn't valid from its
 *     current status (duplicate redelivery, or a terminal/out-of-order
 *     status arriving late) — a normal, expected no-op.
 *   - 'error' / 'updated' as before.
 */
async function applyRecipientStatusUpdate(
  db: SupabaseClient,
  event: RecipientStatusEvent,
  predecessors: RecipientStatus[],
): Promise<RecipientStatusOutcome> {
  const { data: existing, error: existError } = await db
    .from('broadcast_recipients')
    .select('id')
    .eq('whatsapp_message_id', event.whatsappMessageId);

  if (existError) {
    console.error('Error checking broadcast recipient for status update:', existError);
    return 'error';
  }
  if (!existing || existing.length === 0) return 'parked';

  const update: Record<string, unknown> = { status: event.status };
  if (event.status === 'sent') update.sent_at = event.occurredAt;
  if (event.status === 'delivered') update.delivered_at = event.occurredAt;
  if (event.status === 'read') update.read_at = event.occurredAt;
  if (event.failure) {
    // Structured alongside the existing flattened string (migration
    // 067) — error_code is what makes "every 131049 in this campaign"
    // a direct filter instead of a LIKE scan over error_message.
    // error_subcode and meta_trace_id are left untouched: Meta's
    // `statuses` webhook payload never carries either field, only a
    // synchronous API error response does.
    update.error_message = failureMessage(event.failure);
    update.error_code = event.failure.code;
    update.error_title = event.failure.title;
    update.error_details = event.failure.details;
  }

  const { data, error } = await db
    .from('broadcast_recipients')
    .update(update)
    .eq('whatsapp_message_id', event.whatsappMessageId)
    .in('status', predecessors)
    .select('id');

  if (error) {
    console.error('Error updating broadcast recipient status:', error);
    return 'error';
  }
  return data && data.length > 0 ? 'updated' : 'skipped';
}

async function storePendingRecipientStatus(
  db: SupabaseClient,
  event: RecipientStatusEvent,
): Promise<void> {
  const { error } = await db.from('pending_broadcast_recipient_statuses').upsert(
    {
      whatsapp_message_id: event.whatsappMessageId,
      status: event.status,
      error_code: event.failure?.code ?? null,
      error_title: event.failure?.title ?? null,
      error_details: event.failure?.details ?? null,
      occurred_at: event.occurredAt,
    },
    { onConflict: 'whatsapp_message_id,status', ignoreDuplicates: true },
  );
  if (error) {
    console.error('Error parking early broadcast recipient status:', error);
    return;
  }

  const { error: pruneError } = await db
    .from('pending_broadcast_recipient_statuses')
    .delete()
    .lt('created_at', new Date(Date.now() - PENDING_RECIPIENT_STATUS_TTL_MS).toISOString());
  if (pruneError) {
    console.error('Error pruning stale parked broadcast recipient statuses:', pruneError);
  }
}

export async function applyBroadcastRecipientStatus(
  db: SupabaseClient,
  event: RecipientStatusEvent
): Promise<RecipientStatusOutcome> {
  if (!isRecipientStatus(event.status)) return 'skipped';
  const predecessors = allowedPredecessors(event.status);
  if (predecessors.length === 0) return 'skipped';

  const outcome = await applyRecipientStatusUpdate(db, event, predecessors);
  if (outcome !== 'parked') return outcome;

  // No recipient row claims this wamid yet. Park it so the send path's
  // replay (see applyPendingBroadcastRecipientStatuses) can pick it up
  // once `whatsapp_message_id` lands — and so a wamid that never
  // belongs to a broadcast just ages out via the TTL prune above
  // instead of silently vanishing with no record either way.
  await storePendingRecipientStatus(db, event);

  // Close the second race the parking itself can lose to: the send
  // path's write may have committed in the instant between the
  // existence check above and the park INSERT. Retry immediately
  // rather than waiting on some later webhook to trigger a replay.
  const retried = await applyRecipientStatusUpdate(db, event, predecessors);
  if (retried !== 'parked') {
    await db
      .from('pending_broadcast_recipient_statuses')
      .delete()
      .eq('whatsapp_message_id', event.whatsappMessageId)
      .eq('status', event.status);
    return retried;
  }
  return 'parked';
}

/**
 * Replay any status events parked for `whatsappMessageId`, in the
 * order Meta actually reported them (not insertion order) — so a
 * `failed` that raced ahead of an earlier `sent` can't apply out of
 * sequence and a later `delivered` can't be undone by an earlier
 * `sent` replaying after it.
 *
 * Call this immediately after the send path persists
 * `whatsapp_message_id` on a recipient row (both `deliverBroadcast`
 * and the dashboard broadcast route's replay endpoint do), so a
 * status that arrived before that row existed is applied without
 * waiting for Meta to redeliver it.
 */
export async function applyPendingBroadcastRecipientStatuses(
  db: SupabaseClient,
  whatsappMessageId: string,
): Promise<RecipientStatusOutcome[]> {
  if (!whatsappMessageId) return [];

  const { data: pending, error } = await db
    .from('pending_broadcast_recipient_statuses')
    .select('status, error_code, error_title, error_details, occurred_at')
    .eq('whatsapp_message_id', whatsappMessageId);

  if (error) {
    console.error('Error reading parked broadcast recipient statuses:', error);
    return [];
  }
  const parked = (pending ?? []) as PendingRecipientStatusRow[];
  if (parked.length === 0) return [];

  const ordered = [...parked].sort((a, b) => {
    const at = a.occurred_at ? Date.parse(a.occurred_at) : 0;
    const bt = b.occurred_at ? Date.parse(b.occurred_at) : 0;
    return at - bt;
  });

  const outcomes: RecipientStatusOutcome[] = [];
  for (const p of ordered) {
    if (!isRecipientStatus(p.status)) continue;
    const predecessors = allowedPredecessors(p.status);
    if (predecessors.length === 0) continue;
    outcomes.push(
      await applyRecipientStatusUpdate(
        db,
        {
          whatsappMessageId,
          status: p.status,
          occurredAt: p.occurred_at ?? new Date().toISOString(),
          failure:
            p.status === 'failed' && p.error_code !== null
              ? { code: p.error_code, title: p.error_title ?? '', details: p.error_details }
              : null,
        },
        predecessors,
      ),
    );
  }

  const { error: clearError } = await db
    .from('pending_broadcast_recipient_statuses')
    .delete()
    .eq('whatsapp_message_id', whatsappMessageId);
  if (clearError) {
    console.error('Error clearing applied parked broadcast recipient statuses:', clearError);
  }

  return outcomes;
}

interface LatestBroadcastRecipient {
  id: string;
  status: string;
  sent_at: string | null;
}

export function isReplyAttributable(
  recipient: LatestBroadcastRecipient,
  now: Date
): boolean {
  if (!isRecipientStatus(recipient.status)) return false;
  if (!allowedPredecessors('replied').includes(recipient.status)) return false;
  if (!recipient.sent_at) return false;
  const sentAt = Date.parse(recipient.sent_at);
  if (Number.isNaN(sentAt)) return false;
  return now.getTime() - sentAt <= BROADCAST_REPLY_WINDOW_MS;
}

export async function flagBroadcastReply(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  now: Date = new Date()
): Promise<RecipientStatusOutcome> {
  const { data: rows, error } = await db
    .from('broadcast_recipients')
    .select('id, status, sent_at, broadcasts!inner(account_id)')
    .eq('contact_id', contactId)
    .eq('broadcasts.account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(1);

  if (error) {
    console.error('Error fetching latest broadcast recipient:', error);
    return 'error';
  }
  const latest = (rows?.[0] ?? null) as LatestBroadcastRecipient | null;
  if (!latest || !isReplyAttributable(latest, now)) return 'skipped';

  const { data: updated, error: updateError } = await db
    .from('broadcast_recipients')
    .update({ status: 'replied', replied_at: now.toISOString() })
    .eq('id', latest.id)
    .in('status', allowedPredecessors('replied'))
    .select('id');

  if (updateError) {
    console.error('Error marking broadcast recipient replied:', updateError);
    return 'error';
  }
  return updated && updated.length > 0 ? 'updated' : 'skipped';
}

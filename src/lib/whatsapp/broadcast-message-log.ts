// ============================================================
// Record a successfully-sent broadcast template as an outgoing
// message in the recipient's conversation history.
//
// Before this, a broadcast send only ever touched `broadcast_recipients`
// (status/whatsapp_message_id/error fields) — it never wrote to
// `messages`, so the Inbox had no record of what was sent, a reply
// opened a conversation with no trace of the template that prompted it,
// and the AI auto-reply context builder (which reads `messages`) had no
// idea what the customer was responding to.
//
// This reuses the existing building blocks end to end rather than
// growing new ones:
//   - `findOrCreateConversationByContact` — the same one-conversation-
//     per-(account, contact) lookup the inbound webhook and the public
//     send API already use, so a broadcast recipient who already has a
//     conversation gets this message appended to it instead of a
//     second thread.
//   - `templateContentText` / `templateHeaderMediaUrl` — the same
//     substituted-body / header-media resolution `sendMessageToConversation`
//     already uses for a composer template send, so a broadcast message
//     and a composer-sent template render identically in the thread
//     (rendered body text, buttons via the existing `template_name`
//     join, header media via `media_url`).
//   - the `(conversation_id, message_id)` unique index (migration 037)
//     — the same idempotency boundary the inbound webhook relies on —
//     to make a retried/resumed/replayed call a safe no-op instead of a
//     duplicate row.
//   - `applyMessageStatus` (already invoked by every status webhook,
//     unconditionally) picks up delivered/read updates for this row by
//     `message_id` with no further code change, exactly as it does for
//     any other outbound message.
//
// Inbox visibility: a conversation that is brand new ONLY because of
// this broadcast (no prior send or reply) must not surface in the
// active Inbox until the recipient replies (`conversation-list.tsx`
// filters on `last_message_at IS NOT NULL`). So `conversations.last_message_at`
// / `last_message_text` are bumped only when the conversation already
// had a value there — i.e. it was already visible/active for some
// other reason. A conversation that has never been surfaced (its
// `last_message_at` is still NULL, whether this is the first broadcast
// to it or a later one before any reply) stays hidden; the inbound
// webhook's `bump_conversation_on_inbound` is what first sets
// `last_message_at` once the recipient actually replies, which is also
// what makes the thread (broadcast message followed by the reply)
// appear.
//
// Best-effort: a logging failure must never undo or fail a send that
// already reached Meta, and must never turn a real delivery into a
// reported failure in `broadcast_recipients` (that table's analytics
// are untouched by this module). Errors are caught and logged here;
// callers never see them.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { findOrCreateConversationByContact } from '@/lib/whatsapp/resolve-conversation';
import {
  templateBodyParams,
  templateContentText,
  templateHeaderMediaUrl,
} from '@/lib/whatsapp/template-body';
import type { MessageTemplate } from '@/types';

export interface RecordBroadcastMessageParams {
  accountId: string;
  /** Owner stamped on a newly-created conversation (NOT NULL FK). */
  ownerUserId: string;
  contactId: string;
  /** Meta's wamid for the delivered send — the idempotency + status-sync key. */
  whatsappMessageId: string;
  templateName: string;
  templateRow: MessageTemplate | null;
  /** Legacy positional body params. */
  params?: string[];
  /** Structured params (header/body/buttons), when the caller has them. */
  templateMessageParams?: unknown;
}

/**
 * Append a successfully-sent broadcast template to the recipient's
 * conversation. Never throws — call only after a confirmed Meta
 * success, and let a logging failure stay invisible to the send path.
 */
export async function recordBroadcastMessage(
  db: SupabaseClient,
  params: RecordBroadcastMessageParams
): Promise<void> {
  try {
    const {
      accountId,
      ownerUserId,
      contactId,
      whatsappMessageId,
      templateName,
      templateRow,
      params: bodyParams,
      templateMessageParams,
    } = params;

    const conversation = await findOrCreateConversationByContact(
      db,
      accountId,
      contactId,
      ownerUserId
    );

    const persistedText = templateContentText(
      templateRow,
      templateBodyParams(bodyParams, templateMessageParams),
      null
    );
    const mediaUrl = templateHeaderMediaUrl(templateRow, templateMessageParams);

    // Idempotent on (conversation_id, message_id) — a retried send
    // attempt, a resume that re-delivers the same recipient, or any
    // other replay collapses into a no-op instead of a duplicate row.
    const { error: msgError } = await db.from('messages').upsert(
      {
        conversation_id: conversation.id,
        sender_type: 'agent',
        content_type: 'template',
        content_text: persistedText,
        media_url: mediaUrl,
        template_name: templateName,
        message_id: whatsappMessageId,
        status: 'sent',
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
    );

    if (msgError) {
      console.error('[broadcast-message-log] message insert failed:', msgError);
      return;
    }

    // Only surface the conversation once it already was (or just got,
    // via some other path) a real last_message_at — never for a thread
    // that exists solely because of broadcast sends with no reply yet.
    if (conversation.lastMessageAt) {
      const { error: convError } = await db
        .from('conversations')
        .update({
          last_message_text: persistedText || `[${templateName}]`,
          last_message_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', conversation.id);
      if (convError) {
        console.error('[broadcast-message-log] conversation bump failed:', convError);
      }
    }
  } catch (err) {
    console.error('[broadcast-message-log] unexpected error:', err);
  }
}

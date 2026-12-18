// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast and fan out afterwards (in `after()`):
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending'), return a plan.
//   deliverBroadcast() — send each recipient's template via Meta
//                        (phone-variant retry), stamp each recipient
//                        row + the aggregate counts, finalize status.
//
// Recipient rows carry `whatsapp_message_id`, so the inbound webhook's
// status handler (which matches on that column) updates delivered/read
// for API broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendTemplateMessage,
  sendMarketingMessage,
  MetaApiError,
} from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  parseInternationalPhone,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';
import {
  evaluateMarketingMessagesEligibility,
  marketingMessagesIneligibleMessage,
} from '@/lib/whatsapp/marketing-messages-eligibility';
import { recordBroadcastMessage } from '@/lib/whatsapp/broadcast-message-log';
import { applyPendingBroadcastRecipientStatuses } from '@/lib/whatsapp/broadcast-recipient-webhook';

export type SendingApi = 'cloud_api' | 'marketing_messages';

/**
 * Meta error codes that mean "this recipient is restricted from
 * receiving marketing messages right now" — never worth a phone
 * variant retry, and never a reason to fall back to the Cloud API.
 * 131049: per-user marketing template limit / healthy ecosystem
 * engagement restriction (the Saaransh campaign's failure mode).
 */
const RECIPIENT_MARKETING_RESTRICTED_CODES = new Set([131049]);

export function isRecipientMarketingRestrictedCode(
  code: number | null | undefined,
): boolean {
  return typeof code === 'number' && RECIPIENT_MARKETING_RESTRICTED_CODES.has(code);
}

interface RecipientErrorFields {
  error_message: string;
  error_code: number | null;
  error_subcode: number | null;
  error_title: string | null;
  error_details: string | null;
  meta_trace_id: string | null;
}

function recipientErrorFields(error: unknown): RecipientErrorFields {
  if (error instanceof MetaApiError) {
    return {
      error_message: error.message,
      error_code: error.code,
      error_subcode: error.subcode,
      error_title: error.message,
      error_details: error.details,
      meta_trace_id: error.fbtraceId,
    };
  }
  const message = error instanceof Error ? error.message : 'Unknown error';
  return {
    error_message: message,
    error_code: null,
    error_subcode: null,
    error_title: null,
    error_details: null,
    meta_trace_id: null,
  };
}

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  recipients: BroadcastRecipientInput[];
  /** Defaults to 'cloud_api' — every existing caller is unaffected. */
  sendingApi?: SendingApi;
}

interface PlannedRecipient {
  recipientRowId: string;
  phone: string;
  params: string[];
  contactId: string;
}

export interface BroadcastPlan {
  broadcastId: string;
  accountId: string;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  planned: PlannedRecipient[];
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
  /** Which Meta API this plan sends through. Fixed at creation time. */
  sendingApi: SendingApi;
  /**
   * Owner stamped on a conversation created for a recipient with no
   * existing one — same convention as the inbound webhook's
   * `configOwnerUserId` / the public send API's `resolveAuditUserId`.
   */
  auditUserId: string;
}

export interface CreatedBroadcastPlan extends BroadcastPlan {
  duplicates: number;
}

const MAX_RECIPIENTS = 1000;

/**
 * Validate + persist a broadcast, resolving each recipient to a
 * contact. Returns a plan for {@link deliverBroadcast}. Throws
 * {@link BroadcastError} on bad input / missing config / a malformed
 * template / a DB failure — nothing is sent in this phase.
 */
export async function createBroadcast(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<CreatedBroadcastPlan> {
  const { name, templateName, recipients } = params;
  const sendingApi: SendingApi = params.sendingApi ?? 'cloud_api';

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  // Config (fail fast + provides the audit trail owner already resolved
  // by the caller). Meta send needs phone_number_id + decrypted token.
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (configError || !config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const accessToken = decrypt(config.access_token);

  // Template row (once) for header/button components; guard a
  // malformed local row rather than N identical opaque failures.
  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    templateName,
    params.templateLanguage
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }
  const templateRow = resolvedTemplate.row;

  // Re-validated here (not just in the UI) per the Phase 2 requirement
  // that eligibility is enforced on the backend. A stale wizard state,
  // a direct public-API call, or the flag being flipped off between
  // page load and submit must all land here, not slip through.
  if (sendingApi === 'marketing_messages') {
    const { data: account, error: accountError } = await db
      .from('accounts')
      .select('feature_flags')
      .eq('id', accountId)
      .single();
    // A failed fetch here must never be read as "flag absent" — that
    // silently collapses into the same 'feature_disabled' rejection an
    // account that is genuinely not enabled would get, hiding a real
    // infra failure behind a misleading eligibility message.
    if (accountError) {
      console.error('[broadcast-core] account feature_flags fetch error:', accountError);
      throw new BroadcastError(
        'internal',
        'Could not verify Marketing Messages eligibility — account lookup failed.',
        500
      );
    }
    const { eligible, reason } = evaluateMarketingMessagesEligibility({
      featureEnabled: Boolean(account?.feature_flags?.includes('marketing_messages_api')),
      onboardingStatus: config.marketing_messages_onboarding_status ?? null,
      templateCategory: templateRow?.category ?? null,
      templateStatus: templateRow?.status ?? null,
    });
    if (!eligible) {
      throw new BroadcastError(
        'marketing_messages_ineligible',
        marketingMessagesIneligibleMessage(reason!),
        400
      );
    }
  }

  // Resolve each recipient to a contact. Invalid phones are dropped
  // (counted as rejected) rather than aborting the whole broadcast.
  // `to` is raw integrator input, so the leading `+` is required — a
  // national-format number would otherwise be delivered to whichever
  // country its leading digits spell (issue #586).
  const resolved: { contactId: string; phone: string; params: string[] }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const to = typeof r.to === 'string' ? r.to : '';
    const sanitized = parseInternationalPhone(to);
    if (!sanitized) {
      rejected++;
      continue;
    }
    const { id } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: to,
    });
    resolved.push({
      contactId: id,
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const deduped = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  if (deduped.length === 0) {
    throw new BroadcastError(
      'bad_request',
      'No recipients had a valid international phone number (leading + and country code, e.g. +14155550123)',
      400
    );
  }

  // Persist the broadcast + its recipients. The count columns
  // (sent/delivered/read/replied/failed) are owned by the DB aggregate
  // trigger (migrations 003/005) and derived purely from
  // broadcast_recipients rows — we deliberately do NOT seed them here
  // (a manual value would be clobbered by the trigger on the first
  // recipient change). `rejected` phones have no recipient row, so they
  // are reported to the caller in the POST response, not in these
  // persisted counts.
  // Insert the parent broadcast and its recipient rows in ONE transaction
  // (migration 037's create_broadcast_with_recipients). Previously these
  // were two separate inserts: if the recipient insert failed, the parent
  // was already persisted with status 'sending' and no recipients, leaving
  // an orphaned campaign that looked like it was sending but had no
  // delivery plan (issue #370). The function body is atomic, so a recipient
  // failure now rolls the parent back and nothing orphaned survives.
  const { data: createdRows, error: createErr } = await db.rpc(
    'create_broadcast_with_recipients',
    {
      p_account_id: accountId,
      p_user_id: auditUserId,
      p_name: name || `API broadcast (${templateName})`,
      p_template_name: templateName,
      p_template_language: resolvedTemplate.language,
      p_total_recipients: deduped.length,
      p_contact_ids: deduped.map((r) => r.contactId),
      // Frozen per-recipient params (migration 038) — without them a
      // resume of this broadcast has no way to reconstruct {{1}}.
      p_template_params: deduped.map((r) => r.params),
      p_sending_api: sendingApi,
    }
  );
  if (createErr || !createdRows || createdRows.length === 0) {
    console.error('[broadcast-core] create broadcast error:', createErr);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }

  const broadcastId = createdRows[0].broadcast_id as string;

  // Pair each inserted recipient row back to its phone/params by
  // contact_id — unambiguous now that duplicates are collapsed.
  const byContact = new Map(deduped.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = createdRows.map(
    (row: { recipient_id: string; contact_id: string }) => {
      const r = byContact.get(row.contact_id)!;
      return {
        recipientRowId: row.recipient_id,
        phone: r.phone,
        params: r.params,
        contactId: r.contactId,
      };
    }
  );

  return {
    broadcastId,
    accountId,
    templateName,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken,
    templateRow,
    planned,
    rejected,
    sendingApi,
    auditUserId,
    duplicates: resolved.length - deduped.length,
  };
}

/**
 * Fan out a {@link BroadcastPlan}: send each recipient's template
 * (phone-variant retry) and stamp its `broadcast_recipients` row.
 * Best-effort per recipient — one failure never aborts the rest.
 * Designed to run inside `after()`.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * below advances them automatically, and later Meta delivery/read
 * webhooks keep advancing them. We therefore never write those columns
 * here — only the terminal `status` — otherwise a manual value would
 * race and clobber the trigger-maintained counts.
 */
/**
 * Re-checks the account flag + Meta onboarding status immediately
 * before each marketing_messages send inside deliverBroadcast's loop.
 *
 * createBroadcast / planBroadcastResume already gate eligibility once,
 * up front — but a `BroadcastPlan` can carry up to MAX_RECIPIENTS
 * (1000) sends inside a single deliverBroadcast() call running in
 * `after()`, which can take minutes. An account admin disabling the
 * flag mid-campaign must stop the REST of that in-flight pass, not
 * just block the next campaign — otherwise "disabling the flag stops
 * further Marketing Messages sends" is only true between campaigns,
 * never during one. Template category/approval are not re-checked
 * here: they come from the plan's already-resolved `templateRow` and
 * do not change within the lifetime of one delivery pass the way an
 * account-level flag or a WABA's onboarding status can.
 */
async function isMarketingMessagesStillEligible(
  db: SupabaseClient,
  plan: BroadcastPlan,
): Promise<boolean> {
  const [{ data: account, error: accountError }, { data: config }] = await Promise.all([
    db.from('accounts').select('feature_flags').eq('id', plan.accountId).single(),
    db
      .from('whatsapp_config')
      .select('marketing_messages_onboarding_status')
      .eq('account_id', plan.accountId)
      .single(),
  ]);
  // Same rule as createBroadcast: a failed fetch is not "flag absent".
  // Log it loudly but don't let a transient lookup failure trip the
  // sticky mid-run stop for the rest of this delivery pass.
  if (accountError) {
    console.error('[broadcast-core] account feature_flags fetch error:', accountError);
    return true;
  }
  const { eligible } = evaluateMarketingMessagesEligibility({
    featureEnabled: Boolean(account?.feature_flags?.includes('marketing_messages_api')),
    onboardingStatus: config?.marketing_messages_onboarding_status ?? null,
    templateCategory: plan.templateRow?.category ?? null,
    templateStatus: plan.templateRow?.status ?? null,
  });
  return eligible;
}

export async function deliverBroadcast(
  db: SupabaseClient,
  plan: BroadcastPlan
): Promise<void> {
  const send = plan.sendingApi === 'marketing_messages' ? sendMarketingMessage : sendTemplateMessage;
  // Sticky once tripped — no need to re-query Meta/account state for
  // every remaining recipient once this pass has already been told to
  // stop; every recipient after this point gets the same outcome.
  let marketingMessagesDisabledMidRun = false;

  for (const recipient of plan.planned) {
    if (plan.sendingApi === 'marketing_messages') {
      if (!marketingMessagesDisabledMidRun) {
        const stillEligible = await isMarketingMessagesStillEligible(db, plan);
        if (!stillEligible) marketingMessagesDisabledMidRun = true;
      }
      if (marketingMessagesDisabledMidRun) {
        // Never falls back to Cloud API — the campaign stops, with a
        // reason an operator can act on, rather than silently
        // switching sending method mid-campaign.
        await db
          .from('broadcast_recipients')
          .update({
            status: 'failed',
            error_message:
              'Marketing Messages API was disabled for this account while the campaign was still sending.',
          })
          .eq('id', recipient.recipientRowId);
        continue;
      }
    }

    const variants = phoneVariants(recipient.phone);
    let sentMessageId: string | null = null;
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        const result = await send({
          phoneNumberId: plan.phoneNumberId,
          accessToken: plan.accessToken,
          to: variant,
          templateName: plan.templateName,
          language: plan.templateLanguage,
          template: plan.templateRow ?? undefined,
          params: recipient.params,
        });
        sentMessageId = result.messageId;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        // A recipient-level marketing restriction (131049) is never
        // worth another variant — a different phone shape reaches the
        // same restricted recipient, and retrying risks extending the
        // 24h restriction window per Meta's guidance. Everything else
        // falls through to the existing "not in allowed list" retry.
        const code = error instanceof MetaApiError ? error.code : null;
        if (isRecipientMarketingRestrictedCode(code)) break;
        const message = error instanceof Error ? error.message : 'Unknown error';
        if (!isRecipientNotAllowedError(message)) break;
      }
    }

    if (sentMessageId) {
      await db
        .from('broadcast_recipients')
        .update({
          status: 'sent',
          sent_at: new Date().toISOString(),
          whatsapp_message_id: sentMessageId,
          error_message: null,
          error_code: null,
          error_subcode: null,
          error_title: null,
          error_details: null,
          meta_trace_id: null,
        })
        .eq('id', recipient.recipientRowId);

      // Replay any status webhook that raced ahead of the UPDATE
      // above and found no row to match (see broadcast-recipient-
      // webhook.ts) — must run right after whatsapp_message_id is
      // persisted, before anything else that could add latency.
      await applyPendingBroadcastRecipientStatuses(db, sentMessageId);

      // Record the send in the recipient's conversation history. Only
      // reached on a confirmed Meta success — a failed send (below)
      // never creates a conversation or message row.
      await recordBroadcastMessage(db, {
        accountId: plan.accountId,
        ownerUserId: plan.auditUserId,
        contactId: recipient.contactId,
        whatsappMessageId: sentMessageId,
        templateName: plan.templateName,
        templateRow: plan.templateRow,
        params: recipient.params,
      });
    } else {
      const fields = recipientErrorFields(lastError ?? new Error('Unknown error'));
      await db
        .from('broadcast_recipients')
        .update({
          status: 'failed',
          error_message: fields.error_message,
          error_code: fields.error_code,
          error_subcode: fields.error_subcode,
          error_title: fields.error_title,
          error_details: fields.error_details,
          meta_trace_id: fields.meta_trace_id,
        })
        .eq('id', recipient.recipientRowId);
    }
  }

  await finalizeBroadcastStatus(db, plan.broadcastId);
}

/**
 * Flip a broadcast out of `sending` once no recipient is left pending.
 *
 * Derived from the recipient rows rather than from a counter local to
 * one delivery pass: a resume (issue #472) delivers only the leftovers,
 * so "nothing sent *this* pass" must not mark a campaign failed when
 * 800 of its 1 000 recipients went out earlier. `failed` means every
 * single recipient failed; anything else that reached Meta is `sent`,
 * with the per-recipient failures visible in `failed_count`.
 *
 * Per-status counts stay trigger-owned (migrations 003/005) — only the
 * terminal `status` is written here.
 */
export async function finalizeBroadcastStatus(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  const countWhere = async (status: string): Promise<number> => {
    const { count } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', status);
    return count ?? 0;
  };

  // Still work outstanding (a capped resume pass) — leave it 'sending'
  // so the UI keeps offering Resume.
  if ((await countWhere('pending')) > 0) return;

  const failed = await countWhere('failed');
  const { count: total } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId);

  await db
    .from('broadcasts')
    .update({
      status: failed > 0 && failed === (total ?? 0) ? 'failed' : 'sent',
      updated_at: new Date().toISOString(),
    })
    .eq('id', broadcastId);
}

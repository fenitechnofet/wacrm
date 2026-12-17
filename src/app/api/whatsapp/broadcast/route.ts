import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { sendTemplateMessage, sendMarketingMessage, MetaApiError } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import {
  evaluateMarketingMessagesEligibility,
  marketingMessagesIneligibleMessage,
} from '@/lib/whatsapp/marketing-messages-eligibility'
import { isRecipientMarketingRestrictedCode, type SendingApi } from '@/lib/whatsapp/broadcast-core'
import { recordBroadcastMessage } from '@/lib/whatsapp/broadcast-message-log'

const t = getT('Api')

interface BroadcastResult {
  phone: string
  status: 'sent' | 'failed'
  whatsapp_message_id?: string
  error?: string
  error_code?: number | null
  error_subcode?: number | null
  error_title?: string | null
  error_details?: string | null
  meta_trace_id?: string | null
}

/**
 * Two input shapes are accepted:
 *
 *   NEW (preferred — supports per-recipient variable substitution):
 *     {
 *       recipients: Array<{ phone: string; params: string[] }>,
 *       template_name, template_language
 *     }
 *
 *   LEGACY (all phones receive the same params — kept so existing
 *   callers don't break):
 *     {
 *       phone_numbers: string[],
 *       template_params: string[],
 *       template_name, template_language
 *     }
 *
 * Previous implementation only supported the legacy shape, and the
 * sending hook was forced to ship every batch with `templateParams[0]`
 * — meaning every recipient got contact-0's personalization. The new
 * shape is what actually fixes that.
 */
interface NewRecipient {
  phone: string
  /** Body variable values, one per {{N}}. Legacy field. */
  params?: string[]
  /**
   * Structured per-send values (header text variable, media URL
   * override, URL/COPY_CODE button values). When set, takes
   * precedence over `params` for the body too — see
   * sendTemplateMessage for the merge rules.
   */
  messageParams?: SendTimeParams
  /**
   * The recipient's `contacts.id`, when the caller has it (the wizard
   * always does — it resolved these rows from `broadcast_recipients`).
   * Drives recording the send in that contact's conversation history;
   * optional so the legacy `phone_numbers` shape (which never carried
   * one) keeps working exactly as before, just without a history entry.
   */
  contactId?: string
}

export async function POST(request: Request) {
  try {
    // Requires the 'agent' role — `canSendMessages` in lib/auth/roles is
    // explicit that running broadcasts is a write operation and that
    // viewers are read-only.
    //
    // This endpoint writes NOTHING to the database: it reads the config
    // and template, then calls Meta directly. So unlike the rest of the
    // app there was no RLS policy backstopping a missing role check —
    // resolving `account_id` straight off the profile (which only needs
    // 'viewer') was the ONLY gate, and it let a viewer blast a template
    // to arbitrary phone numbers from the account's WhatsApp number.
    // Nothing about that is recoverable after the fact, so the check has
    // to happen here.
    const { supabase, accountId, userId } = await requireRole('agent')

    // Per-user broadcast budget. Note: this limits how often a user
    // can *start* a campaign, not how many messages go out inside
    // one — the fan-out loop below runs without additional gating.
    const limit = checkRateLimit(`broadcast:${userId}`, RATE_LIMITS.broadcast)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    const body = await request.json()
    const {
      recipients: newRecipients,
      phone_numbers,
      template_name,
      template_language,
      template_params,
      sending_api,
    } = body

    // The wizard sends this once per campaign on every batch call
    // (SEND_BATCH_SIZE recipients at a time) — re-validated on every
    // call rather than trusted from the first, since the flag or the
    // template's approval could change mid-campaign.
    const sendingApi: SendingApi = sending_api === 'marketing_messages' ? 'marketing_messages' : 'cloud_api'

    // Normalize to a list of {phone, params} regardless of shape.
    let recipients: NewRecipient[]
    if (Array.isArray(newRecipients) && newRecipients.length > 0) {
      recipients = newRecipients
    } else if (Array.isArray(phone_numbers) && phone_numbers.length > 0) {
      const shared: string[] = Array.isArray(template_params)
        ? template_params
        : []
      recipients = phone_numbers.map((phone: string) => ({
        phone,
        params: shared,
      }))
    } else {
      return NextResponse.json(
        {
          error:
            t('broadcast.recipientsRequired'),
        },
        { status: 400 }
      )
    }

    if (!template_name) {
      return NextResponse.json(
        { error: t('broadcast.templateNameRequired') },
        { status: 400 }
      )
    }

    const { data: config, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .single()

    if (configError || !config) {
      return NextResponse.json(
        {
          error:
            t('common.whatsappNotConfiguredSetup'),
        },
        { status: 400 }
      )
    }

    const accessToken = decrypt(config.access_token)

    // Load the template row once so sendTemplateMessage can build
    // header + button components on each iteration. Loading inside
    // the loop would N+1 against Supabase for every recipient.
    // Guard against a malformed local row crashing every send in
    // the loop with the same opaque TypeError — fail loudly once.
    const resolvedTemplate = await resolveTemplateRow(
      supabase,
      accountId,
      template_name,
      template_language,
    )
    if (resolvedTemplate.malformed) {
      return NextResponse.json(
        {
          error:
            t('broadcast.templateMalformed'),
        },
        { status: 500 },
      )
    }
    const templateRow = resolvedTemplate.row

    // Backend enforcement — re-checked on every batch call, not trusted
    // from the wizard's earlier eligibility read. A direct API call
    // bypassing the UI, or the flag/onboarding state changing mid-
    // campaign, must still be caught here.
    if (sendingApi === 'marketing_messages') {
      const { data: account, error: accountError } = await supabaseAdmin()
        .from('accounts')
        .select('feature_flags')
        .eq('id', accountId)
        .single()
      // A failed fetch must not be read as "flag absent" — that would
      // silently collapse into the same feature_disabled rejection a
      // genuinely ineligible account gets, hiding a real lookup failure.
      if (accountError) {
        console.error('[broadcast route] account feature_flags fetch error:', accountError)
        return NextResponse.json(
          { error: 'Could not verify Marketing Messages eligibility — account lookup failed.' },
          { status: 500 },
        )
      }
      const { eligible, reason } = evaluateMarketingMessagesEligibility({
        featureEnabled: Boolean(account?.feature_flags?.includes('marketing_messages_api')),
        onboardingStatus: config.marketing_messages_onboarding_status ?? null,
        templateCategory: templateRow?.category ?? null,
        templateStatus: templateRow?.status ?? null,
      })
      if (!eligible) {
        return NextResponse.json(
          { error: marketingMessagesIneligibleMessage(reason!) },
          { status: 400 },
        )
      }
    }

    const send = sendingApi === 'marketing_messages' ? sendMarketingMessage : sendTemplateMessage

    const results: BroadcastResult[] = []
    let sentCount = 0
    let failedCount = 0

    for (const recipient of recipients) {
      const sanitized = sanitizePhoneForMeta(recipient.phone)

      if (!isValidE164(sanitized)) {
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: t('broadcast.invalidPhoneFormat'),
        })
        failedCount++
        continue
      }

      // Retry with phone variants on "not in allowed list" so numbers
      // that differ only in a trunk-prefix 0 still reach recipients.
      const variants = phoneVariants(sanitized)
      let sentMessageId: string | null = null
      let lastError: unknown = null

      for (const variant of variants) {
        try {
          const result = await send({
            phoneNumberId: config.phone_number_id,
            accessToken,
            to: variant,
            templateName: template_name,
            language: resolvedTemplate.language,
            template: templateRow ?? undefined,
            messageParams: recipient.messageParams,
            params: recipient.params ?? [],
          })
          sentMessageId = result.messageId
          lastError = null
          break
        } catch (error) {
          lastError = error
          // A recipient-level marketing restriction (131049) never
          // deserves a retry — see broadcast-core.ts for the same rule
          // applied to the public API's send loop.
          const code = error instanceof MetaApiError ? error.code : null
          if (isRecipientMarketingRestrictedCode(code)) break
          const errorMessage =
            error instanceof Error ? error.message : t('common.unknownError')
          if (!isRecipientNotAllowedError(errorMessage)) break
          // retry with next variant
        }
      }

      if (sentMessageId) {
        results.push({
          phone: recipient.phone,
          status: 'sent',
          whatsapp_message_id: sentMessageId,
        })
        sentCount++

        // Record the send in the recipient's conversation history. Only
        // reached on a confirmed Meta success — a failed send never
        // creates a conversation or message row. Skipped (not an error)
        // when the caller used the legacy phone_numbers shape and never
        // supplied a contactId.
        if (recipient.contactId) {
          await recordBroadcastMessage(supabaseAdmin(), {
            accountId,
            ownerUserId: userId,
            contactId: recipient.contactId,
            whatsappMessageId: sentMessageId,
            templateName: template_name,
            templateRow,
            params: recipient.params,
            templateMessageParams: recipient.messageParams,
          })
        }
      } else {
        const err = lastError instanceof MetaApiError ? lastError : null
        const errorMessage =
          lastError instanceof Error ? lastError.message : t('common.unknownError')
        console.error(
          `Failed to send broadcast to ${recipient.phone}:`,
          errorMessage
        )
        results.push({
          phone: recipient.phone,
          status: 'failed',
          error: errorMessage,
          error_code: err?.code ?? null,
          error_subcode: err?.subcode ?? null,
          error_title: err?.message ?? null,
          error_details: err?.details ?? null,
          meta_trace_id: err?.fbtraceId ?? null,
        })
        failedCount++
      }
    }

    return NextResponse.json({
      success: true,
      total: recipients.length,
      sent: sentCount,
      failed: failedCount,
      results,
    })
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp broadcast POST:', error)
    return toErrorResponse(error)
  }
}

/**
 * Gate for the Marketing Messages API sending method. Checked in TWO
 * places with the exact same function — the UI (to decide whether to
 * offer the option) and the backend (createBroadcast, and again at
 * delivery time) — so the UI can never show an option the backend
 * would reject, and a stale UI state can never smuggle an ineligible
 * send through.
 *
 * All four conditions are required per the Phase 2 spec:
 *   - the account's feature flag is enabled (independent of Meta)
 *   - the WABA is onboarded for Marketing Messages (per Meta)
 *   - the template is in the Marketing category
 *   - the template is Approved
 */

export type MarketingMessagesIneligibleReason =
  | 'feature_disabled'
  | 'not_onboarded'
  | 'template_not_marketing'
  | 'template_not_approved'

export interface MarketingMessagesEligibilityInput {
  /** accounts.feature_flags includes 'marketing_messages_api'. */
  featureEnabled: boolean
  /** whatsapp_config.marketing_messages_onboarding_status. */
  onboardingStatus: string | null | undefined
  /** message_templates.category for the template being sent. */
  templateCategory: string | null | undefined
  /** message_templates.status for the template being sent. */
  templateStatus: string | null | undefined
}

export interface MarketingMessagesEligibilityResult {
  eligible: boolean
  reason: MarketingMessagesIneligibleReason | null
}

const ONBOARDED_STATUS = 'ONBOARDED'

export function evaluateMarketingMessagesEligibility(
  input: MarketingMessagesEligibilityInput,
): MarketingMessagesEligibilityResult {
  if (!input.featureEnabled) {
    return { eligible: false, reason: 'feature_disabled' }
  }
  if (input.onboardingStatus !== ONBOARDED_STATUS) {
    return { eligible: false, reason: 'not_onboarded' }
  }
  if (input.templateCategory !== 'Marketing') {
    return { eligible: false, reason: 'template_not_marketing' }
  }
  if (input.templateStatus !== 'APPROVED') {
    return { eligible: false, reason: 'template_not_approved' }
  }
  return { eligible: true, reason: null }
}

export function marketingMessagesIneligibleMessage(
  reason: MarketingMessagesIneligibleReason,
): string {
  switch (reason) {
    case 'feature_disabled':
      return 'Marketing Messages API is not enabled for this account.'
    case 'not_onboarded':
      return 'This WhatsApp account is not onboarded for the Marketing Messages API.'
    case 'template_not_marketing':
      return 'Marketing Messages API requires a Marketing-category template.'
    case 'template_not_approved':
      return 'Marketing Messages API requires an Approved template.'
  }
}

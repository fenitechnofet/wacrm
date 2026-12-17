import { describe, expect, it } from 'vitest'
import {
  evaluateMarketingMessagesEligibility,
  marketingMessagesIneligibleMessage,
} from './marketing-messages-eligibility'

const ELIGIBLE = {
  featureEnabled: true,
  onboardingStatus: 'ONBOARDED',
  templateCategory: 'Marketing',
  templateStatus: 'Approved',
}

describe('evaluateMarketingMessagesEligibility', () => {
  it('is eligible only when every condition holds', () => {
    expect(evaluateMarketingMessagesEligibility(ELIGIBLE)).toEqual({
      eligible: true,
      reason: null,
    })
  })

  it('rejects when the account feature flag is off, independent of onboarding', () => {
    expect(
      evaluateMarketingMessagesEligibility({ ...ELIGIBLE, featureEnabled: false }),
    ).toEqual({ eligible: false, reason: 'feature_disabled' })
  })

  it('rejects when the WABA is not onboarded, even with the flag on', () => {
    expect(
      evaluateMarketingMessagesEligibility({ ...ELIGIBLE, onboardingStatus: null }),
    ).toEqual({ eligible: false, reason: 'not_onboarded' })
    expect(
      evaluateMarketingMessagesEligibility({ ...ELIGIBLE, onboardingStatus: 'PENDING' }),
    ).toEqual({ eligible: false, reason: 'not_onboarded' })
  })

  it('rejects a non-Marketing-category template', () => {
    expect(
      evaluateMarketingMessagesEligibility({ ...ELIGIBLE, templateCategory: 'Utility' }),
    ).toEqual({ eligible: false, reason: 'template_not_marketing' })
  })

  it('rejects a template that is not Approved', () => {
    expect(
      evaluateMarketingMessagesEligibility({ ...ELIGIBLE, templateStatus: 'Pending' }),
    ).toEqual({ eligible: false, reason: 'template_not_approved' })
  })

  it('checks the feature flag first — disabled always wins regardless of other gaps', () => {
    expect(
      evaluateMarketingMessagesEligibility({
        featureEnabled: false,
        onboardingStatus: null,
        templateCategory: 'Utility',
        templateStatus: 'Pending',
      }),
    ).toEqual({ eligible: false, reason: 'feature_disabled' })
  })
})

describe('marketingMessagesIneligibleMessage', () => {
  it('returns a distinct, non-empty message for every reason', () => {
    const reasons = [
      'feature_disabled',
      'not_onboarded',
      'template_not_marketing',
      'template_not_approved',
    ] as const
    const messages = reasons.map(marketingMessagesIneligibleMessage)
    expect(new Set(messages).size).toBe(reasons.length)
    for (const m of messages) expect(m.length).toBeGreaterThan(0)
  })
})

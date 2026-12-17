import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createBroadcast,
  deliverBroadcast,
  isRecipientMarketingRestrictedCode,
  BroadcastError,
  type BroadcastPlan,
} from './broadcast-core';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-access-token',
}));
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./meta-api')>();
  return {
    ...actual,
    sendTemplateMessage: vi.fn(),
    sendMarketingMessage: vi.fn(),
  };
});

import { sendTemplateMessage, sendMarketingMessage, MetaApiError } from '@/lib/whatsapp/meta-api';

// ============================================================
// isRecipientMarketingRestrictedCode — the no-retry / no-fallback gate.
// ============================================================

describe('isRecipientMarketingRestrictedCode', () => {
  it('flags 131049 (healthy ecosystem engagement restriction)', () => {
    expect(isRecipientMarketingRestrictedCode(131049)).toBe(true);
  });

  it('does not flag an unrelated code, null, or undefined', () => {
    expect(isRecipientMarketingRestrictedCode(131030)).toBe(false);
    expect(isRecipientMarketingRestrictedCode(null)).toBe(false);
    expect(isRecipientMarketingRestrictedCode(undefined)).toBe(false);
  });
});

// ============================================================
// createBroadcast — backend eligibility enforcement (Phase 2 §1/§3).
// ============================================================

function eligibilityDb(opts: {
  featureFlags?: string[];
  onboardingStatus?: string | null;
  templateCategory?: string | null;
  templateStatus?: string | null;
  captureRpcArgs?: { value: Record<string, unknown> | null };
}) {
  const {
    featureFlags = ['marketing_messages_api'],
    onboardingStatus = 'ONBOARDED',
    templateCategory = 'Marketing',
    templateStatus = 'APPROVED',
    captureRpcArgs,
  } = opts;

  return {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: {
                    phone_number_id: 'pn-1',
                    access_token: 'enc',
                    marketing_messages_onboarding_status: onboardingStatus,
                  },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'message_templates') {
        // Matches resolveTemplateRow's actual query shape:
        // .select('*').eq('account_id', id).eq('name', name) — awaited
        // directly as { data }, no .maybeSingle() call.
        const rows = templateCategory
          ? [
              {
                id: 'tmpl-1',
                user_id: 'user',
                name: 'promo',
                category: templateCategory,
                status: templateStatus,
                language: 'en_US',
                body_text: 'Hi {{1}}',
              },
            ]
          : [];
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
            resolve({ data: rows, error: null }),
        };
        return chain;
      }
      if (table === 'accounts') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({ data: { feature_flags: featureFlags }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
    rpc: (_name: string, args: Record<string, unknown>) => {
      if (captureRpcArgs) captureRpcArgs.value = args;
      return Promise.resolve({
        data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
        error: null,
      });
    },
  } as unknown as SupabaseClient;
}

describe('createBroadcast — marketing_messages eligibility', () => {
  it('allows marketing_messages when every condition holds', async () => {
    const db = eligibilityDb({});
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
      sendingApi: 'marketing_messages',
    });
    expect(plan.sendingApi).toBe('marketing_messages');
  });

  it('rejects when the account feature flag is off, even if Meta onboarding is fine', async () => {
    const db = eligibilityDb({ featureFlags: [] });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
        sendingApi: 'marketing_messages',
      }),
    ).rejects.toMatchObject({
      code: 'marketing_messages_ineligible',
      status: 400,
    });
  });

  it('rejects when the WABA is not onboarded', async () => {
    const db = eligibilityDb({ onboardingStatus: null });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
        sendingApi: 'marketing_messages',
      }),
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects a non-Marketing-category template', async () => {
    const db = eligibilityDb({ templateCategory: 'Utility' });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
        sendingApi: 'marketing_messages',
      }),
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('defaults to cloud_api and never checks eligibility when not requested', async () => {
    // featureFlags empty + not onboarded — would fail eligibility, but
    // cloud_api is the default and must not be gated by this at all.
    const db = eligibilityDb({ featureFlags: [], onboardingStatus: null });
    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });
    expect(plan.sendingApi).toBe('cloud_api');
  });

  it('passes p_sending_api through to the atomic RPC', async () => {
    const captureRpcArgs: { value: Record<string, unknown> | null } = { value: null };
    const db = eligibilityDb({ captureRpcArgs });

    await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
      sendingApi: 'marketing_messages',
    });
    expect(captureRpcArgs.value!.p_sending_api).toBe('marketing_messages');
  });
});

// ============================================================
// deliverBroadcast — branches to the right Meta API, never retries or
// falls back on a recipient-level marketing restriction.
// ============================================================

/**
 * One fake `broadcast_recipients` table backing BOTH the per-recipient
 * `.update().eq()` writes in deliverBroadcast and the `.select().eq()`
 * count reads finalizeBroadcastStatus runs afterwards, plus a
 * `broadcasts` table backing its terminal status write.
 */
/**
 * `featureFlags`/`onboardingStatus` back the mid-run eligibility
 * re-check (isMarketingMessagesStillEligible) — only consulted by
 * deliverBroadcast when a recipient's plan.sendingApi is
 * 'marketing_messages'. cloud_api-only tests never touch these.
 */
function deliveryDb(opts: { featureFlags?: string[]; onboardingStatus?: string | null } = {}) {
  const { featureFlags = ['marketing_messages_api'], onboardingStatus = 'ONBOARDED' } = opts;
  const recipientUpdates: { id: string; patch: Record<string, unknown> }[] = [];
  const db = {
    from(table: string) {
      if (table === 'broadcast_recipients') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: (col: string) => {
            // finalizeBroadcastStatus's count query — no pending/failed
            // rows left, so it proceeds straight to the terminal write.
            if (col === 'status') return Promise.resolve({ count: 0, error: null });
            return chain;
          },
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({ count: 1, error: null }),
          update: (patch: Record<string, unknown>) => ({
            eq: (_col: string, id: string) => {
              recipientUpdates.push({ id, patch });
              return Promise.resolve({ data: null, error: null });
            },
          }),
        };
        return chain;
      }
      if (table === 'broadcasts') {
        return {
          update: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }),
        };
      }
      if (table === 'accounts') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({ data: { feature_flags: featureFlags }, error: null }),
            }),
          }),
        };
      }
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { marketing_messages_onboarding_status: onboardingStatus },
                  error: null,
                }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
  } as unknown as SupabaseClient;
  return { db, recipientUpdates };
}

function basePlan(overrides: Partial<BroadcastPlan>): BroadcastPlan {
  return {
    broadcastId: 'b-1',
    accountId: 'acc-1',
    templateName: 'promo',
    templateLanguage: 'en_US',
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
    templateRow: {
      id: 'tmpl-1',
      user_id: 'u1',
      name: 'promo',
      category: 'Marketing',
      status: 'APPROVED',
      body_text: 'Hi',
      created_at: '',
    } as unknown as BroadcastPlan['templateRow'],
    planned: [{ recipientRowId: 'r-1', phone: '14155550123', params: [] }],
    rejected: 0,
    sendingApi: 'cloud_api',
    ...overrides,
  };
}

describe('deliverBroadcast — sending API branch', () => {
  beforeEach(() => {
    vi.mocked(sendTemplateMessage).mockReset();
    vi.mocked(sendMarketingMessage).mockReset();
  });

  it('calls sendTemplateMessage for a cloud_api plan', async () => {
    vi.mocked(sendTemplateMessage).mockResolvedValue({ messageId: 'wamid.1' });
    const { db } = deliveryDb();
    await deliverBroadcast(db, basePlan({ sendingApi: 'cloud_api' }));
    expect(sendTemplateMessage).toHaveBeenCalled();
    expect(sendMarketingMessage).not.toHaveBeenCalled();
  });

  it('calls sendMarketingMessage for a marketing_messages plan', async () => {
    vi.mocked(sendMarketingMessage).mockResolvedValue({ messageId: 'wamid.1' });
    const { db } = deliveryDb();
    await deliverBroadcast(db, basePlan({ sendingApi: 'marketing_messages' }));
    expect(sendMarketingMessage).toHaveBeenCalled();
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('never retries a phone variant on a 131049 marketing restriction', async () => {
    const err = new MetaApiError('Blocked', { code: 131049, httpStatus: 400 });
    vi.mocked(sendMarketingMessage).mockRejectedValue(err);
    const { db, recipientUpdates } = deliveryDb();
    await deliverBroadcast(
      db,
      basePlan({
        sendingApi: 'marketing_messages',
        // A phone that DOES generate more than one variant (trunk-0
        // alternative) — proves the restriction stops the loop early.
        planned: [{ recipientRowId: 'r-1', phone: '919974574553', params: [] }],
      }),
    );
    expect(sendMarketingMessage).toHaveBeenCalledTimes(1);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(recipientUpdates[0].patch).toMatchObject({
      status: 'failed',
      error_code: 131049,
    });
  });

  it('persists structured error fields on a synchronous MetaApiError failure', async () => {
    const err = new MetaApiError('This message was not delivered...', {
      code: 131049,
      subcode: 2494055,
      fbtraceId: 'trace-1',
      details: 'Per-user marketing limit reached',
      httpStatus: 400,
    });
    vi.mocked(sendMarketingMessage).mockRejectedValue(err);
    const { db, recipientUpdates } = deliveryDb();
    await deliverBroadcast(db, basePlan({ sendingApi: 'marketing_messages' }));
    expect(recipientUpdates[0].patch).toMatchObject({
      status: 'failed',
      error_code: 131049,
      error_subcode: 2494055,
      meta_trace_id: 'trace-1',
      error_details: 'Per-user marketing limit reached',
    });
  });

  it('clears structured error fields on a successful send', async () => {
    vi.mocked(sendTemplateMessage).mockResolvedValue({ messageId: 'wamid.ok' });
    const { db, recipientUpdates } = deliveryDb();
    await deliverBroadcast(db, basePlan({ sendingApi: 'cloud_api' }));
    expect(recipientUpdates[0].patch).toMatchObject({
      status: 'sent',
      error_code: null,
      error_message: null,
    });
  });
});

// ============================================================
// Phase 3 §3 — the feature flag must stop an ALREADY-RUNNING
// deliverBroadcast pass, not just the next campaign. A BroadcastPlan
// can carry up to MAX_RECIPIENTS (1000) sends inside one call running
// in `after()`; disabling the flag mid-pass must stop the remainder
// of THAT pass, never silently continue it and never fall back to
// Cloud API.
// ============================================================

describe('deliverBroadcast — feature flag disabled mid-run (marketing_messages only)', () => {
  beforeEach(() => {
    vi.mocked(sendTemplateMessage).mockReset();
    vi.mocked(sendMarketingMessage).mockReset();
  });

  it('never sends when the flag is already off at the start of the pass', async () => {
    vi.mocked(sendMarketingMessage).mockResolvedValue({ messageId: 'wamid.1' });
    const { db, recipientUpdates } = deliveryDb({ featureFlags: [] });
    await deliverBroadcast(
      db,
      basePlan({
        sendingApi: 'marketing_messages',
        planned: [
          { recipientRowId: 'r-1', phone: '14155550123', params: [] },
          { recipientRowId: 'r-2', phone: '14155550124', params: [] },
        ],
      }),
    );
    expect(sendMarketingMessage).not.toHaveBeenCalled();
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(recipientUpdates).toHaveLength(2);
    for (const u of recipientUpdates) {
      expect(u.patch.status).toBe('failed');
      expect(u.patch.error_message).toMatch(/disabled/i);
    }
  });

  it('never sends when Meta onboarding is no longer ONBOARDED at the start of the pass', async () => {
    vi.mocked(sendMarketingMessage).mockResolvedValue({ messageId: 'wamid.1' });
    const { db } = deliveryDb({ onboardingStatus: null });
    await deliverBroadcast(db, basePlan({ sendingApi: 'marketing_messages' }));
    expect(sendMarketingMessage).not.toHaveBeenCalled();
  });

  it('stops SENDING THE REST of an in-flight pass once the flag flips off mid-loop, and never falls back to Cloud API', async () => {
    vi.mocked(sendMarketingMessage).mockResolvedValue({ messageId: 'wamid.ok' });
    let featureFlags = ['marketing_messages_api'];
    const recipientUpdates: { id: string; patch: Record<string, unknown> }[] = [];
    const db = {
      from(table: string) {
        if (table === 'broadcast_recipients') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: (col: string) =>
              col === 'status' ? Promise.resolve({ count: 0, error: null }) : chain,
            then: (resolve: (r: { count: number; error: null }) => unknown) =>
              resolve({ count: 1, error: null }),
            update: (patch: Record<string, unknown>) => ({
              eq: (_col: string, id: string) => {
                recipientUpdates.push({ id, patch });
                return Promise.resolve({ data: null, error: null });
              },
            }),
          };
          return chain;
        }
        if (table === 'broadcasts') {
          return { update: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }) };
        }
        if (table === 'accounts') {
          return {
            select: () => ({
              eq: () => ({
                single: () => {
                  // An admin disables the flag after recipient 1's
                  // eligibility check has already passed — simulates
                  // a concurrent UPDATE landing mid-pass.
                  const flagsNow = featureFlags;
                  featureFlags = [];
                  return Promise.resolve({ data: { feature_flags: flagsNow }, error: null });
                },
              }),
            }),
          };
        }
        if (table === 'whatsapp_config') {
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({
                    data: { marketing_messages_onboarding_status: 'ONBOARDED' },
                    error: null,
                  }),
              }),
            }),
          };
        }
        throw new Error(`unexpected table: ${table}`);
      },
    } as unknown as SupabaseClient;

    await deliverBroadcast(
      db,
      basePlan({
        sendingApi: 'marketing_messages',
        planned: [
          { recipientRowId: 'r-1', phone: '14155550123', params: [] },
          { recipientRowId: 'r-2', phone: '14155550124', params: [] },
          { recipientRowId: 'r-3', phone: '14155550125', params: [] },
        ],
      }),
    );

    // Recipient 1 sent while still eligible; 2 and 3 stopped once the
    // flag flipped off mid-pass — never retried, never routed to
    // sendTemplateMessage.
    expect(sendMarketingMessage).toHaveBeenCalledTimes(1);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(recipientUpdates.find((u) => u.id === 'r-1')?.patch.status).toBe('sent');
    expect(recipientUpdates.find((u) => u.id === 'r-2')?.patch.status).toBe('failed');
    expect(recipientUpdates.find((u) => u.id === 'r-3')?.patch.status).toBe('failed');
  });

  it('delivers to every recipient when the account is enabled and onboarded (regression: a transient accounts-table fetch error must never be read as the flag being off)', async () => {
    vi.mocked(sendMarketingMessage).mockResolvedValue({ messageId: 'wamid.ok' });
    const { db, recipientUpdates } = deliveryDb({
      featureFlags: ['marketing_messages_api'],
      onboardingStatus: 'ONBOARDED',
    });
    await deliverBroadcast(
      db,
      basePlan({
        sendingApi: 'marketing_messages',
        planned: [
          { recipientRowId: 'r-1', phone: '14155550123', params: [] },
          { recipientRowId: 'r-2', phone: '14155550124', params: [] },
        ],
      }),
    );
    expect(sendMarketingMessage).toHaveBeenCalledTimes(2);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    for (const u of recipientUpdates) {
      expect(u.patch.status).toBe('sent');
    }
  });

  it('does not stop the campaign when the accounts-table lookup itself errors (distinct from the flag genuinely being off)', async () => {
    vi.mocked(sendMarketingMessage).mockResolvedValue({ messageId: 'wamid.ok' });
    const recipientUpdates: { id: string; patch: Record<string, unknown> }[] = [];
    const db = {
      from(table: string) {
        if (table === 'broadcast_recipients') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: (col: string) =>
              col === 'status' ? Promise.resolve({ count: 0, error: null }) : chain,
            then: (resolve: (r: { count: number; error: null }) => unknown) =>
              resolve({ count: 1, error: null }),
            update: (patch: Record<string, unknown>) => ({
              eq: (_col: string, id: string) => {
                recipientUpdates.push({ id, patch });
                return Promise.resolve({ data: null, error: null });
              },
            }),
          };
          return chain;
        }
        if (table === 'broadcasts') {
          return { update: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }) };
        }
        if (table === 'accounts') {
          // Simulates a transient fetch failure (timeout, stale
          // PostgREST schema cache, etc.) — `data` comes back null
          // alongside a non-null `error`, the real-world shape that
          // let `Boolean(account?.feature_flags?.includes(...))`
          // silently collapse to false and misreport an enabled
          // account as 'feature_disabled'.
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({ data: null, error: { message: 'fetch failed' } }),
              }),
            }),
          };
        }
        if (table === 'whatsapp_config') {
          return {
            select: () => ({
              eq: () => ({
                single: () =>
                  Promise.resolve({
                    data: { marketing_messages_onboarding_status: 'ONBOARDED' },
                    error: null,
                  }),
              }),
            }),
          };
        }
        throw new Error(`unexpected table: ${table}`);
      },
    } as unknown as SupabaseClient;

    await deliverBroadcast(db, basePlan({ sendingApi: 'marketing_messages' }));
    expect(sendMarketingMessage).toHaveBeenCalledTimes(1);
    expect(recipientUpdates[0].patch.status).toBe('sent');
  });

  it('does not run the eligibility re-check at all for a cloud_api plan', async () => {
    vi.mocked(sendTemplateMessage).mockResolvedValue({ messageId: 'wamid.1' });
    // deliveryDb() with no 'accounts'/'whatsapp_config' handling would
    // throw "unexpected table" if deliverBroadcast queried them for a
    // cloud_api plan — it must not.
    const db = {
      from(table: string) {
        if (table === 'broadcast_recipients') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: (col: string) =>
              col === 'status' ? Promise.resolve({ count: 0, error: null }) : chain,
            then: (resolve: (r: { count: number; error: null }) => unknown) =>
              resolve({ count: 1, error: null }),
            update: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }),
          };
          return chain;
        }
        if (table === 'broadcasts') {
          return { update: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }) };
        }
        throw new Error(`unexpected table queried for a cloud_api plan: ${table}`);
      },
    } as unknown as SupabaseClient;

    await expect(
      deliverBroadcast(db, basePlan({ sendingApi: 'cloud_api' })),
    ).resolves.toBeUndefined();
    expect(sendTemplateMessage).toHaveBeenCalled();
  });
});

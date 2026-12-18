import { describe, expect, it, vi, beforeEach } from 'vitest'
import { UnauthorizedError } from '@/lib/auth/account'

// Hoisted mock state the per-test setup mutates before each request.
const h = vi.hoisted(() => ({
  requireRoleResult: { accountId: 'acc-1' } as { accountId: string } | null,
  requireRoleError: null as Error | null,
  ownershipRows: [] as { id: string }[] | null,
  ownershipError: null as { message: string } | null,
}))

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/account')>()
  return {
    ...actual,
    requireRole: vi.fn(async () => {
      if (h.requireRoleError) throw h.requireRoleError
      return h.requireRoleResult
    }),
  }
})

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table !== 'broadcast_recipients') throw new Error(`unexpected table: ${table}`)
      return {
        select: () => ({
          eq: () => ({
            eq: () =>
              Promise.resolve({ data: h.ownershipRows, error: h.ownershipError }),
          }),
        }),
      }
    },
  }),
}))

vi.mock('@/lib/whatsapp/broadcast-recipient-webhook', () => ({
  applyPendingBroadcastRecipientStatuses: vi.fn(async () => ['updated']),
}))

import { POST } from './route'
import { applyPendingBroadcastRecipientStatuses } from '@/lib/whatsapp/broadcast-recipient-webhook'
import { requireRole } from '@/lib/auth/account'

function req(body: unknown) {
  return new Request('http://localhost/api/whatsapp/broadcast/replay-recipient-status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/whatsapp/broadcast/replay-recipient-status', () => {
  beforeEach(() => {
    h.requireRoleResult = { accountId: 'acc-1' }
    h.requireRoleError = null
    h.ownershipRows = [{ id: 'rec-1' }]
    h.ownershipError = null
    vi.mocked(applyPendingBroadcastRecipientStatuses).mockClear()
  })

  it('requires an authenticated agent — an unauthenticated caller never reaches the replay', async () => {
    h.requireRoleError = new UnauthorizedError()
    const res = await POST(req({ recipientId: 'rec-1', whatsappMessageId: 'wamid.1' }))
    expect(res.status).toBe(401)
    expect(applyPendingBroadcastRecipientStatuses).not.toHaveBeenCalled()
  })

  it('requires both recipientId and whatsappMessageId', async () => {
    const res = await POST(req({ whatsappMessageId: 'wamid.1' }))
    expect(res.status).toBe(400)
    expect(applyPendingBroadcastRecipientStatuses).not.toHaveBeenCalled()
  })

  it('verifies the recipient belongs to the caller\'s own account before replaying (account-scoped authorization)', async () => {
    // requireRole proves the caller is an agent on acc-1 — it says
    // nothing about whether this particular recipientId/wamid belongs
    // to acc-1. The ownership query must run with that account filter,
    // and a caller from a different account (or a recipientId that
    // simply isn't theirs) must get nothing back from it.
    h.ownershipRows = []
    const res = await POST(req({ recipientId: 'someone-elses-recipient', whatsappMessageId: 'wamid.1' }))
    expect(res.status).toBe(404)
    expect(applyPendingBroadcastRecipientStatuses).not.toHaveBeenCalled()
  })

  it('refuses the request on an ownership-check database error rather than replaying anyway', async () => {
    h.ownershipError = { message: 'boom' }
    const res = await POST(req({ recipientId: 'rec-1', whatsappMessageId: 'wamid.1' }))
    expect(res.status).toBe(500)
    expect(applyPendingBroadcastRecipientStatuses).not.toHaveBeenCalled()
  })

  it('replays once ownership is confirmed for the caller\'s own account', async () => {
    const res = await POST(req({ recipientId: 'rec-1', whatsappMessageId: 'wamid.1' }))
    expect(res.status).toBe(200)
    expect(applyPendingBroadcastRecipientStatuses).toHaveBeenCalledWith(expect.anything(), 'wamid.1')
  })

  it('calls requireRole with the agent role, matching the other broadcast send routes', async () => {
    await POST(req({ recipientId: 'rec-1', whatsappMessageId: 'wamid.1' }))
    expect(requireRole).toHaveBeenCalledWith('agent')
  })
})

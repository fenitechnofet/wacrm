import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UnauthorizedError } from '@/lib/auth/account'

const auth = vi.hoisted(() => ({ getCurrentAccount: vi.fn() }))
const admin = vi.hoisted(() => ({
  config: null as Record<string, unknown> | null,
  filters: [] as [string, unknown][],
  error: null as { message: string } | null,
}))

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return { ...actual, getCurrentAccount: auth.getCurrentAccount }
})

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: vi.fn((table: string) => {
      expect(table).toBe('whatsapp_config')
      const builder: Record<string, unknown> = {}
      builder.select = vi.fn(() => builder)
      builder.eq = vi.fn((column: string, value: unknown) => {
        admin.filters.push([column, value])
        return builder
      })
      builder.maybeSingle = vi.fn(async () => ({ data: admin.config, error: admin.error }))
      return builder
    }),
  }),
}))

import { GET } from './route'

beforeEach(() => {
  admin.config = null
  admin.filters = []
  admin.error = null
  auth.getCurrentAccount.mockReset()
  auth.getCurrentAccount.mockResolvedValue({ accountId: 'acct-1' })
})

describe('GET /api/whatsapp/config/metadata', () => {
  it('requires an authenticated account', async () => {
    auth.getCurrentAccount.mockRejectedValue(new UnauthorizedError())

    const res = await GET()

    expect(res.status).toBe(401)
  })

  it('scopes the privileged configuration query to the current account', async () => {
    const res = await GET()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ config: null })
    expect(admin.filters).toEqual([['account_id', 'acct-1']])
  })

  it('returns metadata without credential material', async () => {
    admin.config = {
      id: 'cfg-1',
      account_id: 'acct-1',
      phone_number_id: 'phone-1',
      waba_id: 'waba-1',
      status: 'connected',
      access_token: 'encrypted-access-token',
      verify_token: 'verification-secret',
    }

    const res = await GET()
    const body = await res.json()

    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(body).toMatchObject({
      config: {
        id: 'cfg-1',
        account_id: 'acct-1',
        phone_number_id: 'phone-1',
        waba_id: 'waba-1',
        has_verify_token: true,
      },
    })
    expect(body.config).not.toHaveProperty('access_token')
    expect(body.config).not.toHaveProperty('verify_token')
  })
})

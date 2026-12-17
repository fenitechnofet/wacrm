import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MetaApiError, sendMarketingMessage, sendTemplateMessage } from './meta-api'
import type { MessageTemplate } from '@/types'

let captured: { url: string; body: Record<string, unknown> } | null = null

function captureFetch(status = 200, responseBody: unknown = { messages: [{ id: 'wamid.OK' }] }) {
  return vi.fn(async (url: string, init: RequestInit) => {
    captured = { url, body: JSON.parse(String(init.body)) }
    return new Response(JSON.stringify(responseBody), { status })
  })
}

const BASE = {
  phoneNumberId: 'pn-1',
  accessToken: 'tok',
  to: '919974574553',
  templateName: 'saaransh_curiosity',
} as const

beforeEach(() => {
  captured = null
  vi.stubGlobal('fetch', captureFetch())
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('sendMarketingMessage', () => {
  it('posts to the marketing_messages endpoint on a locally scoped v22.0, not the Cloud API version', async () => {
    await sendMarketingMessage(BASE)
    expect(captured?.url).toBe('https://graph.facebook.com/v22.0/pn-1/marketing_messages')
  })

  it('matches the verified payload shape: messaging_product, recipient fields, template, product_policy', async () => {
    await sendMarketingMessage({
      ...BASE,
      params: ['Sir'],
    })
    expect(captured?.body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '919974574553',
      type: 'template',
      template: {
        name: 'saaransh_curiosity',
        language: { code: 'en_US' },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: 'Sir' }] },
        ],
      },
      product_policy: 'STRICT',
    })
  })

  it('defaults product_policy to STRICT — never auto-falls-back to Cloud API', async () => {
    await sendMarketingMessage(BASE)
    expect(captured?.body.product_policy).toBe('STRICT')
  })

  it('never calls the Cloud API /messages endpoint', async () => {
    await sendMarketingMessage(BASE)
    expect(captured?.url).not.toContain('/messages')
  })

  it('does not change sendTemplateMessage — still v21.0 /messages, no product_policy', async () => {
    await sendTemplateMessage(BASE)
    expect(captured?.url).toBe('https://graph.facebook.com/v21.0/pn-1/messages')
    expect(captured?.body).not.toHaveProperty('product_policy')
  })

  it('builds header/body/button components identically to sendTemplateMessage for a full template row', async () => {
    const template: MessageTemplate = {
      id: 't1',
      user_id: 'u1',
      name: 'promo',
      category: 'Marketing',
      language: 'en_US',
      header_type: 'image',
      header_content: null,
      header_media_url: 'https://cdn.test/banner.jpg',
      body_text: 'Hello {{1}}',
      footer_text: null,
      buttons: null,
      status: 'Approved',
      created_at: '',
      updated_at: '',
    } as unknown as MessageTemplate

    await sendMarketingMessage({
      ...BASE,
      template,
      messageParams: { body: ['Ann'] },
    })
    expect(captured?.body.template).toMatchObject({
      name: 'saaransh_curiosity',
      components: [
        { type: 'header', parameters: [{ type: 'image', image: { link: 'https://cdn.test/banner.jpg' } }] },
        { type: 'body', parameters: [{ type: 'text', text: 'Ann' }] },
      ],
    })
  })

  it('throws a MetaApiError carrying code/subcode/title/details/fbtrace_id on a failed send', async () => {
    vi.stubGlobal(
      'fetch',
      captureFetch(400, {
        error: {
          message: 'This message was not delivered to maintain healthy ecosystem engagement.',
          code: 131049,
          error_subcode: 2494055,
          type: 'OAuthException',
          fbtrace_id: 'Aabbccddee',
          error_data: { messaging_product: 'whatsapp', details: 'Per-user marketing limit reached' },
        },
      }),
    )
    await expect(sendMarketingMessage(BASE)).rejects.toMatchObject({
      code: 131049,
      subcode: 2494055,
      fbtraceId: 'Aabbccddee',
      details: 'Per-user marketing limit reached',
    })
  })

  it('MetaApiError is an instanceof Error and MetaApiError', async () => {
    vi.stubGlobal(
      'fetch',
      captureFetch(400, { error: { message: 'bad', code: 131049 } }),
    )
    try {
      await sendMarketingMessage(BASE)
      throw new Error('expected rejection')
    } catch (err) {
      expect(err).toBeInstanceOf(MetaApiError)
      expect(err).toBeInstanceOf(Error)
    }
  })
})

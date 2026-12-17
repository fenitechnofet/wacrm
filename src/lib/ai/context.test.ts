import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().in().order().limit() → { data, error }. */
function fakeDb(rows: unknown[]): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })

  it('includes a broadcast template message as context ahead of the reply (regression: the AI must know what the customer is responding to)', async () => {
    // DB order is newest-first; the broadcast template was sent before
    // the customer's reply.
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: 'yes please' },
        { sender_type: 'agent', content_text: 'Hi Jane, 20% off this week only!' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([
      { role: 'assistant', content: 'Hi Jane, 20% off this week only!' },
      { role: 'user', content: 'yes please' },
    ])
  })

  it('queries content_type in (text, template, interactive) — not text-only', async () => {
    let capturedTypes: unknown = null
    const chain = {
      from: () => chain,
      select: () => chain,
      eq: () => chain,
      in: (_col: string, vals: unknown) => {
        capturedTypes = vals
        return chain
      },
      order: () => chain,
      limit: () => Promise.resolve({ data: [], error: null }),
    }
    await buildConversationContext(chain as unknown as SupabaseClient, 'conv-1')
    expect(capturedTypes).toEqual(['text', 'template', 'interactive'])
  })
})

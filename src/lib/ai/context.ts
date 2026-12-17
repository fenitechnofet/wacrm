import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_text: string | null
}

/**
 * Content types that carry meaningful `content_text` worth modeling.
 * `template` is a broadcast/composer send — `content_text` is its
 * rendered body, so the model sees what the customer actually read
 * (otherwise a reply to a broadcast arrives with zero history of what
 * prompted it). `interactive` is a quick-reply button tap — its
 * `content_text` is the tapped label, and the PRECEDING `template` row
 * is what makes that tap legible. Plain media/location rows carry no
 * usable text and stay excluded.
 */
const CONTEXT_CONTENT_TYPES = ['text', 'template', 'interactive'] as const;

/**
 * Fetch the last N messages of a conversation and map them to the
 * provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
): Promise<ChatMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_text')
    .eq('conversation_id', conversationId)
    .in('content_type', CONTEXT_CONTENT_TYPES)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()
  return rows
    .filter((m) => m.content_text && m.content_text.trim())
    .map((m) => ({
      role: m.sender_type === 'customer' ? 'user' : 'assistant',
      content: m.content_text!.trim(),
    }))
}

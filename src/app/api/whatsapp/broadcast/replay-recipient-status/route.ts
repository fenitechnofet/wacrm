import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { applyPendingBroadcastRecipientStatuses } from '@/lib/whatsapp/broadcast-recipient-webhook'

/**
 * Replay any status webhook that was parked for a wamid because it
 * arrived before `broadcast_recipients.whatsapp_message_id` existed
 * (see broadcast-recipient-webhook.ts). The dashboard wizard's send
 * path persists that column from the browser (use-broadcast-sending.ts),
 * not from a server route — so unlike the public API / resume paths
 * (which call the same replay in-process inside deliverBroadcast right
 * after their own write), the wizard needs a small authenticated
 * endpoint to trigger it from the client immediately after its own
 * `whatsapp_message_id` UPDATE commits.
 *
 * Read/write access to `pending_broadcast_recipient_statuses` and the
 * replay's own `broadcast_recipients` UPDATE both run under the
 * service role here — the authenticated browser session only proves
 * the caller may act on this account, it is never given direct table
 * access to either.
 *
 * `requireRole` alone proves the caller is an agent (or above) on
 * *some* account — it says nothing about whether `whatsappMessageId`
 * belongs to that account's own broadcast. `recipientId` (the
 * `broadcast_recipients.id` the hook already has in scope) closes
 * that gap: the replay only runs once this recipient row is verified
 * to belong to a broadcast owned by the caller's account. A caller
 * cannot use this endpoint to trigger a replay for another account's
 * wamid even if they somehow guessed one.
 */
export async function POST(request: Request) {
  try {
    const { accountId } = await requireRole('agent')

    const body = (await request.json().catch(() => null)) as
      | { whatsappMessageId?: unknown; recipientId?: unknown }
      | null
    const whatsappMessageId = typeof body?.whatsappMessageId === 'string' ? body.whatsappMessageId : null
    const recipientId = typeof body?.recipientId === 'string' ? body.recipientId : null
    if (!whatsappMessageId || !recipientId) {
      return NextResponse.json({ error: 'whatsappMessageId and recipientId are required' }, { status: 400 })
    }

    const admin = supabaseAdmin()

    const { data: owned, error: ownershipError } = await admin
      .from('broadcast_recipients')
      .select('id, broadcasts!inner(account_id)')
      .eq('id', recipientId)
      .eq('broadcasts.account_id', accountId)

    if (ownershipError) {
      console.error('[replay-recipient-status] ownership check failed:', ownershipError)
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
    if (!owned || owned.length === 0) {
      // Either this recipient belongs to another account, or doesn't
      // exist — either way, this caller may not trigger a replay for it.
      return NextResponse.json({ error: 'Recipient not found' }, { status: 404 })
    }

    await applyPendingBroadcastRecipientStatuses(admin, whatsappMessageId)

    return NextResponse.json({ status: 'ok' })
  } catch (error) {
    return toErrorResponse(error)
  }
}

/**
 * Client-side trigger for the dashboard broadcast wizard's replay
 * endpoint (see src/app/api/whatsapp/broadcast/replay-recipient-status).
 * Extracted from use-broadcast-sending.ts so it's unit-testable without
 * a React/hook test harness — this project has neither installed.
 *
 * Best-effort by design: a status webhook parked server-side for this
 * wamid is not lost or corrupted if this call fails, just delayed — it
 * still exists in pending_broadcast_recipient_statuses and ages out
 * after 24h if nothing ever claims it (see broadcast-recipient-webhook.ts).
 * So this never throws and never blocks the send loop it's called from.
 */
export async function replayRecipientStatus(params: {
  recipientId: string
  whatsappMessageId: string
}): Promise<void> {
  try {
    await fetch('/api/whatsapp/broadcast/replay-recipient-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  } catch {
    // Network failure, offline, etc. — nothing to recover client-side.
  }
}

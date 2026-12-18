-- ============================================================
-- Campaign-scoped reconciliation for broadcast
--   7a409478-2cd8-4ba2-9591-114cd3e54ac3
--
-- Root cause (see investigation): a Meta status webhook could reach
-- applyBroadcastRecipientStatus() before the send path's own
-- `whatsapp_message_id` write committed, so the webhook's
-- `.eq('whatsapp_message_id', wamid)` filter matched zero rows and
-- the status was silently dropped. `messages` (which has its own
-- `pending_message_statuses` fallback) ended up with the correct
-- terminal status/error detail for the same wamid; `broadcast_recipients`
-- did not. Migration 068 (applied) fixes this going forward (park +
-- replay). This script repairs the recipients already affected, by
-- copying the already-correct state back from `messages` — no resend,
-- no new Meta API call, no fabricated timestamp.
--
-- Written for the Supabase SQL Editor — no psql meta-commands
-- (\set, \gexec, etc.), the broadcast id is inlined as a literal in
-- every statement below instead of a psql variable.
--
-- Expected result for THIS campaign per the latest production
-- snapshot:
--   6 recipients -> failed (131049)      [this script updates them]
--   2 recipients -> delivered            [this script updates them]
--   0 recipients -> read                 [none pending this round]
--   2 recipients already correct         [already delivered/read — untouched]
--   0 recipients left incorrectly marked 'sent'
--
-- Run PREVIEW first. Run UPDATE only after reviewing the preview.
-- Run VERIFY after. Nothing here resends a WhatsApp message.
-- ============================================================

-- ------------------------------------------------------------
-- 0. Context: current state of every recipient in this campaign.
-- ------------------------------------------------------------
SELECT
  br.id,
  br.status            AS recipient_status,
  br.whatsapp_message_id,
  br.error_code,
  br.sent_at,
  br.delivered_at,
  br.read_at,
  m.status             AS message_status,
  m.error_code         AS message_error_code,
  m.error_title        AS message_error_title,
  m.error_details      AS message_error_details
FROM broadcast_recipients br
LEFT JOIN messages m ON m.message_id = br.whatsapp_message_id
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
ORDER BY br.id;

-- ------------------------------------------------------------
-- 1. PREVIEW (read-only) — exactly what each UPDATE below would
--    change, for this campaign only. Review this before running
--    anything that writes.
-- ------------------------------------------------------------

-- 1a. Recipients that would advance to 'failed' (expect 6).
SELECT
  br.id                AS recipient_id,
  br.status            AS current_status,
  'failed'             AS new_status,
  m.error_code,
  m.error_title,
  m.error_details
FROM broadcast_recipients br
JOIN messages m ON m.message_id = br.whatsapp_message_id
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
  AND m.status = 'failed'
  AND br.status IN ('pending', 'sent'); -- same predecessor guard applyBroadcastRecipientStatus uses

-- 1b. Recipients that would advance to 'delivered' (expect 2).
--     delivered_at is NOT fabricated — messages has no delivered-at
--     column of its own, so this only ever sets `status`; the real
--     Meta delivery timestamp was never captured for these rows and
--     is left NULL rather than guessed.
SELECT
  br.id                AS recipient_id,
  br.status            AS current_status,
  'delivered'          AS new_status
FROM broadcast_recipients br
JOIN messages m ON m.message_id = br.whatsapp_message_id
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
  AND m.status = 'delivered'
  AND br.status IN ('pending', 'sent'); -- predecessors of 'delivered' that are also behind 'delivered'

-- 1c. Recipients that would advance to 'read' (expect 0 this round —
--     included for completeness/future reuse of this script).
SELECT
  br.id                AS recipient_id,
  br.status            AS current_status,
  'read'               AS new_status
FROM broadcast_recipients br
JOIN messages m ON m.message_id = br.whatsapp_message_id
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
  AND m.status = 'read'
  AND br.status IN ('pending', 'sent', 'delivered');

-- 1d. Recipients already correct (expect 2) — listed for visibility
--     only; no statement below touches these.
SELECT
  br.id                AS recipient_id,
  br.status            AS recipient_status,
  m.status             AS message_status
FROM broadcast_recipients br
JOIN messages m ON m.message_id = br.whatsapp_message_id
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
  AND br.status = m.status
  AND br.status IN ('delivered', 'read', 'failed');

-- ------------------------------------------------------------
-- 2. UPDATE — run only after reviewing the preview above.
--    Each statement only ever advances a row forward (the same
--    predecessor set applyBroadcastRecipientStatus itself enforces),
--    so a row already correctly 'delivered' or 'read' can never be
--    regressed by an earlier-stage messages row, and nothing outside
--    this one broadcast_id is touched.
-- ------------------------------------------------------------

BEGIN;

-- 2a. failed (expected: 6 rows, all error_code = 131049 per the
--     production snapshot — the join only copies whatever messages
--     actually recorded, it does not assume 131049).
UPDATE broadcast_recipients br
SET
  status        = 'failed',
  error_code    = m.error_code,
  error_title   = m.error_title,
  error_details = m.error_details,
  error_message = '[' || m.error_code || '] ' || m.error_title ||
                  COALESCE(': ' || m.error_details, '')
FROM messages m
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
  AND m.message_id = br.whatsapp_message_id
  AND m.status = 'failed'
  AND br.status IN ('pending', 'sent');

-- 2b. delivered (expected: 2 rows). delivered_at is left as whatever
--     it already was (NULL for a row that never got one) — never
--     backfilled with today's timestamp or any other guess.
UPDATE broadcast_recipients br
SET status = 'delivered'
FROM messages m
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
  AND m.message_id = br.whatsapp_message_id
  AND m.status = 'delivered'
  AND br.status IN ('pending', 'sent');

-- 2c. read (expected: 0 rows this round). read_at left untouched for
--     the same reason as delivered_at above. Kept so this script
--     stays correct if re-run later against fresher messages data.
UPDATE broadcast_recipients br
SET status = 'read'
FROM messages m
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
  AND m.message_id = br.whatsapp_message_id
  AND m.status = 'read'
  AND br.status IN ('pending', 'sent', 'delivered');

-- The broadcast_recipients_aggregate trigger (migration 003) recomputes
-- broadcasts.sent_count/delivered_count/read_count/failed_count
-- automatically on each of the UPDATEs above — nothing else to do.

COMMIT;

-- ------------------------------------------------------------
-- 3. VERIFY — confirm the expected end state and that nothing is
--    left incorrectly on 'sent'.
-- ------------------------------------------------------------

-- 3a. Recipient status breakdown for this campaign.
SELECT status, COUNT(*) AS recipients
FROM broadcast_recipients
WHERE broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
GROUP BY status
ORDER BY status;
-- Expected: failed=6, delivered=2 (this run) + whatever was already
-- delivered/read among the 2 already-correct rows — 10 total, no
-- 'sent' rows left.

-- 3b. Zero rows expected — would list anything still stuck on 'sent'
--     despite its messages row having moved on.
SELECT br.id, br.status AS recipient_status, m.status AS message_status
FROM broadcast_recipients br
JOIN messages m ON m.message_id = br.whatsapp_message_id
WHERE br.broadcast_id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3'
  AND br.status = 'sent'
  AND m.status IN ('delivered', 'read', 'failed');

-- 3c. Aggregate counts on the parent broadcast row, recomputed by the
--     trigger — should match the breakdown in 3a.
SELECT id, sent_count, delivered_count, read_count, failed_count, status
FROM broadcasts
WHERE id = '7a409478-2cd8-4ba2-9591-114cd3e54ac3';

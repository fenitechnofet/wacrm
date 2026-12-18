-- ============================================================
-- 068_pending_broadcast_recipient_statuses
--
-- Fixes a concurrency gap found in production broadcast
-- 7a409478-2cd8-4ba2-9591-114cd3e54ac3: a Meta status webhook
-- (sent/delivered/read/failed, including error 131049) can reach
-- applyBroadcastRecipientStatus() before the send path's own
-- `UPDATE broadcast_recipients SET whatsapp_message_id = ...`
-- commits. That UPDATE is the only thing the webhook's
-- `.eq('whatsapp_message_id', wamid)` filter can match, so a
-- status arriving inside that window matches zero rows and is
-- silently dropped — `messages` advances correctly (it already
-- has `pending_message_statuses`, migration 054), but
-- `broadcast_recipients` has no equivalent and never catches up.
--
-- This table is `messages`' `pending_message_statuses` pattern,
-- reused for recipients: park a status that can't yet find its
-- row, and replay it the moment the send path persists
-- `whatsapp_message_id`. No account scoping is needed here (unlike
-- `pending_message_statuses`) because `whatsapp_message_id` already
-- has a global unique index (migration 003) once a recipient row
-- claims it.
--
-- Grants are explicit rather than relied on as defaults: service_role
-- is not automatically omnipotent — table privileges are a separate
-- axis from RLS bypass, and a role with no explicit GRANT on a table
-- gets "permission denied" even with RLS disabled or bypassed.
--
-- Also absorbs status webhooks for wamids that never belong to a
-- broadcast at all (the common case — most sends are 1:1, not
-- broadcasts): those park here too, indistinguishable at insert
-- time from a genuine race, and are reclaimed by the same
-- 24h TTL prune `pending_message_statuses` uses.
--
-- Idempotent — safe to re-run.
-- ============================================================

CREATE TABLE IF NOT EXISTS pending_broadcast_recipient_statuses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  whatsapp_message_id TEXT NOT NULL,
  status TEXT NOT NULL,
  error_code INTEGER,
  error_title TEXT,
  error_details TEXT,
  occurred_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pending_broadcast_recipient_statuses_wamid_status_key
    UNIQUE (whatsapp_message_id, status)
);

CREATE INDEX IF NOT EXISTS idx_pending_broadcast_recipient_statuses_created_at
  ON pending_broadcast_recipient_statuses(created_at);

-- Fast path for the replay lookup keyed by wamid alone.
CREATE INDEX IF NOT EXISTS idx_pending_broadcast_recipient_statuses_wamid
  ON pending_broadcast_recipient_statuses(whatsapp_message_id);

ALTER TABLE pending_broadcast_recipient_statuses ENABLE ROW LEVEL SECURITY;

-- Same posture as pending_message_statuses: this table is written
-- and read exclusively by the webhook handler and the send paths,
-- all running under the service role. No policy is installed for
-- anon/authenticated — RLS with zero policies denies them outright,
-- and the explicit REVOKE below removes the table-privilege grant
-- too, so even a future permissive policy can't expose it without
-- a deliberate GRANT alongside it.
REVOKE ALL ON TABLE pending_broadcast_recipient_statuses FROM anon, authenticated;

-- Explicit, least-privilege grant for the one role that ever touches
-- this table (the webhook handler and both send paths, all running
-- under the service role) — SELECT for the replay lookup, INSERT for
-- parking, UPDATE for nothing today but kept symmetric with
-- pending_message_statuses in case a future upsert path needs it,
-- DELETE for the replay cleanup and the 24h TTL prune. No sequence
-- grant is needed: the primary key default is gen_random_uuid(), not
-- a sequence.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE pending_broadcast_recipient_statuses
  TO service_role;

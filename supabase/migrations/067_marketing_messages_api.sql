-- ============================================================
-- 067_marketing_messages_api
--
-- Adds opt-in support for Meta's WhatsApp Marketing Messages API
-- (POST /{phone_number_id}/marketing_messages) as an alternative send
-- path for marketing-category campaigns, alongside the existing
-- Cloud API /messages path. Fully additive — no existing column is
-- altered or removed, no existing trigger is touched, and every new
-- column has a default that preserves current behaviour for rows that
-- predate this migration.
--
-- 1. accounts.feature_flags — account-level opt-in flags, independent
--    of Meta's onboarding status. Mirrors the existing
--    profiles.beta_features TEXT[] pattern (migration 011): toggled
--    via Supabase Studio / an admin update, no deploy required. The
--    'marketing_messages_api' key gates whether an account may select
--    the Marketing Messages sending method at all; it is checked on
--    the backend (createBroadcast / the broadcast route), not just
--    rendered conditionally in the UI.
--
-- 2. whatsapp_config.marketing_messages_onboarding_status — cached
--    copy of Meta's WABA-level onboarding state (e.g. 'ONBOARDED'),
--    refreshed whenever the integration is verified. Lets the UI gate
--    the sending-method selector without a live Meta call on every
--    wizard load. NULL means "unknown / not yet checked" and is
--    treated as not-eligible.
--
-- 3. broadcasts.sending_api — which API a campaign uses, decided once
--    at creation and immutable afterwards. Defaults to 'cloud_api' so
--    every existing and future default-path campaign is unaffected.
--
-- 4. broadcast_recipients.sending_api — mirrors the parent campaign's
--    choice onto each recipient row, so a recipient-level report or
--    join never needs to hit the parent broadcast to know which API
--    sent it. Also defaults to 'cloud_api'.
--
-- 5. broadcast_recipients structured error columns — error_code /
--    error_subcode / error_title / error_details / meta_trace_id,
--    alongside the existing free-text error_message (migration 001).
--    Populated by BOTH the synchronous send path (MetaApiError) and
--    the asynchronous webhook path (status.errors[0]), the same way
--    messages.error_code/error_title/error_details already work
--    (migration 042) — this brings broadcast_recipients up to the
--    same structured-error standard instead of only ever having a
--    flattened string. error_code is indexed so "show me every 131049
--    in this campaign" is a direct lookup, not a string LIKE scan.
--
-- No RLS policy changes: every new column rides on the existing
-- row-ownership policies on accounts / whatsapp_config / broadcasts /
-- broadcast_recipients (migrations 001 / 017). No trigger changes:
-- the aggregate count trigger (migrations 003/005) keys only off the
-- `status` column, which this migration does not touch.
--
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS feature_flags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

COMMENT ON COLUMN accounts.feature_flags IS
  'Account-level opt-in feature keys (e.g. ''marketing_messages_api''). '
  'Toggled directly in the database; enforced on the backend wherever a '
  'gated feature is used, not only in the UI.';

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS marketing_messages_onboarding_status TEXT;

COMMENT ON COLUMN whatsapp_config.marketing_messages_onboarding_status IS
  'Cached copy of Meta''s WABA-level Marketing Messages onboarding status '
  '(e.g. ''ONBOARDED''). NULL means unknown/unchecked and is treated as '
  'not eligible for the Marketing Messages sending method.';

ALTER TABLE broadcasts
  ADD COLUMN IF NOT EXISTS sending_api TEXT NOT NULL DEFAULT 'cloud_api'
    CHECK (sending_api IN ('cloud_api', 'marketing_messages'));

COMMENT ON COLUMN broadcasts.sending_api IS
  'Which Meta send API this campaign uses. Decided once at creation time '
  'and not changed afterwards; a resume or background delivery pass reads '
  'this rather than re-deciding it.';

ALTER TABLE broadcast_recipients
  ADD COLUMN IF NOT EXISTS sending_api TEXT NOT NULL DEFAULT 'cloud_api'
    CHECK (sending_api IN ('cloud_api', 'marketing_messages')),
  ADD COLUMN IF NOT EXISTS error_code INTEGER,
  ADD COLUMN IF NOT EXISTS error_subcode INTEGER,
  ADD COLUMN IF NOT EXISTS error_title TEXT,
  ADD COLUMN IF NOT EXISTS error_details TEXT,
  ADD COLUMN IF NOT EXISTS meta_trace_id TEXT;

COMMENT ON COLUMN broadcast_recipients.sending_api IS
  'Mirrors the parent broadcast''s sending_api at the time this recipient '
  'was sent, so recipient-level reporting never needs to join back to '
  'broadcasts to know which API delivered it.';

COMMENT ON COLUMN broadcast_recipients.error_code IS
  'Meta''s numeric error code (errors[0].code from a failed webhook, or '
  'MetaApiError.code from a synchronous send failure). NULL unless the '
  'recipient failed. Not cleared by a later non-failed status.';

COMMENT ON COLUMN broadcast_recipients.error_subcode IS
  'Meta''s error_subcode, when present. Synchronous failures only — the '
  'statuses webhook does not carry a subcode field.';

COMMENT ON COLUMN broadcast_recipients.error_title IS
  'Meta''s short error label (errors[0].title on webhook failures, or '
  'MetaApiError.message on synchronous failures).';

COMMENT ON COLUMN broadcast_recipients.error_details IS
  'Meta''s human-readable explanation (errors[0].error_data.details on '
  'webhook failures, or MetaApiError.details on synchronous failures).';

COMMENT ON COLUMN broadcast_recipients.meta_trace_id IS
  'Meta''s fbtrace_id, when available, for quoting back to Meta support. '
  'Synchronous failures only — not present on the statuses webhook.';

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_error_code
  ON broadcast_recipients(error_code)
  WHERE error_code IS NOT NULL;

-- ============================================================
-- create_broadcast_with_recipients — add an optional sending-api
-- parameter, defaulted so every existing caller (the public v1 API,
-- any in-flight request mid-deploy) keeps working unchanged.
-- ============================================================

DROP FUNCTION IF EXISTS public.create_broadcast_with_recipients(
  UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB
);

CREATE OR REPLACE FUNCTION public.create_broadcast_with_recipients(
  p_account_id        UUID,
  p_user_id           UUID,
  p_name              TEXT,
  p_template_name     TEXT,
  p_template_language TEXT,
  p_total_recipients  INTEGER,
  p_contact_ids       UUID[],
  p_template_params   JSONB,
  p_sending_api       TEXT DEFAULT 'cloud_api'
)
RETURNS TABLE(broadcast_id UUID, recipient_id UUID, contact_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_broadcast_id UUID;
BEGIN
  IF p_sending_api NOT IN ('cloud_api', 'marketing_messages') THEN
    RAISE EXCEPTION 'p_sending_api must be ''cloud_api'' or ''marketing_messages'''
      USING ERRCODE = '22023';
  END IF;

  IF p_template_params IS NULL OR jsonb_typeof(p_template_params) <> 'array' THEN
    RAISE EXCEPTION 'p_template_params must be a JSON array with one params array per contact'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(p_template_params) <> COALESCE(cardinality(p_contact_ids), 0) THEN
    RAISE EXCEPTION 'p_template_params has % entries but p_contact_ids has %',
      jsonb_array_length(p_template_params), COALESCE(cardinality(p_contact_ids), 0)
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_template_params) AS params(value)
    WHERE jsonb_typeof(params.value) <> 'array'
  ) THEN
    RAISE EXCEPTION 'every p_template_params entry must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO broadcasts (
    account_id, user_id, name, template_name,
    template_language, status, total_recipients, sending_api
  )
  VALUES (
    p_account_id, p_user_id, p_name, p_template_name,
    p_template_language, 'sending', p_total_recipients, p_sending_api
  )
  RETURNING id INTO v_broadcast_id;

  RETURN QUERY
  WITH ins AS (
    INSERT INTO broadcast_recipients (
      broadcast_id, contact_id, status, template_params, sending_api
    )
    SELECT v_broadcast_id, contacts_in.cid, 'pending', params_in.prm, p_sending_api
    FROM unnest(p_contact_ids) WITH ORDINALITY AS contacts_in(cid, ordinal)
    JOIN jsonb_array_elements(p_template_params) WITH ORDINALITY AS params_in(prm, ordinal)
      ON params_in.ordinal = contacts_in.ordinal
    ORDER BY contacts_in.ordinal
    RETURNING id, broadcast_recipients.contact_id
  )
  SELECT v_broadcast_id, ins.id, ins.contact_id
  FROM ins;
END;
$$;

REVOKE ALL ON FUNCTION public.create_broadcast_with_recipients(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_broadcast_with_recipients(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.create_broadcast_with_recipients(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.create_broadcast_with_recipients(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB, TEXT) TO service_role;

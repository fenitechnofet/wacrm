BEGIN;

-- Account settings
GRANT UPDATE (
    name,
    default_currency,
    reply_target_minutes
) ON TABLE public.accounts TO authenticated;

-- Settings modules
GRANT SELECT ON TABLE
    public.message_templates,
    public.quick_replies,
    public.message_reactions
TO authenticated;

-- Invitation metadata
GRANT SELECT (
    id, account_id, role, label,
    created_by_user_id, created_at,
    expires_at, accepted_at, accepted_by_user_id
) ON TABLE public.account_invitations TO authenticated;

-- API key metadata
GRANT SELECT (
    id, account_id, name, key_prefix,
    scopes, last_used_at, expires_at,
    revoked_at, created_at
) ON TABLE public.api_keys TO authenticated;

-- Outbound messages
GRANT INSERT, UPDATE
ON TABLE public.conversations TO authenticated;

GRANT INSERT
ON TABLE public.messages TO authenticated;

-- Backend message processing
GRANT SELECT, INSERT, UPDATE ON TABLE
    public.contacts,
    public.conversations,
    public.messages
TO service_role;

GRANT SELECT, UPDATE
ON TABLE public.flow_runs TO service_role;

GRANT SELECT, INSERT, DELETE
ON TABLE public.pending_message_statuses TO service_role;

GRANT SELECT, INSERT, UPDATE, DELETE
ON TABLE public.message_reactions TO service_role;

GRANT SELECT
ON TABLE public.whatsapp_config TO service_role;

-- Remove unsafe table-wide deletion permission
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public
FROM authenticated, anon, PUBLIC;

COMMIT;
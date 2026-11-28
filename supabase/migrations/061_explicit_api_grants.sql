-- Explicit API permissions for core CRM modules.
-- Existing RLS policies remain enabled.

BEGIN;

GRANT SELECT ON TABLE
    public.profiles,
    public.accounts,
    public.conversations,
    public.messages
TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
    public.contacts,
    public.contact_notes,
    public.contact_tags,
    public.contact_custom_values,
    public.custom_fields,
    public.tags,
    public.pipelines,
    public.pipeline_stages,
    public.deals
TO authenticated;

GRANT SELECT, UPDATE ON TABLE
    public.notifications
TO authenticated;

COMMIT;
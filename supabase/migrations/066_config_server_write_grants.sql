BEGIN;

-- Server-side configuration management
GRANT SELECT, INSERT, UPDATE, DELETE
ON TABLE
    public.whatsapp_config,
    public.ai_configs
TO service_role;

-- Keep credentials inaccessible to browser roles
REVOKE SELECT, INSERT, UPDATE, DELETE
ON TABLE
    public.whatsapp_config,
    public.ai_configs
FROM authenticated, anon, PUBLIC;

COMMIT;
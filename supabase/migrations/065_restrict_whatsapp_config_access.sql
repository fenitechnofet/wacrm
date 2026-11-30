BEGIN;

REVOKE SELECT, INSERT, UPDATE, DELETE
ON TABLE public.whatsapp_config
FROM authenticated, anon, PUBLIC;

COMMIT;
BEGIN;

GRANT SELECT ON TABLE public.ai_configs
TO service_role;

COMMIT;
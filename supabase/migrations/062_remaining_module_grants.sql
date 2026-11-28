BEGIN;

-- Broadcasts
GRANT SELECT ON TABLE
    public.broadcasts,
    public.broadcast_recipients
TO authenticated;

-- Automations
GRANT SELECT ON TABLE
    public.automations,
    public.automation_steps,
    public.automation_logs
TO authenticated;

-- User presence
GRANT SELECT ON TABLE
    public.member_presence
TO authenticated;

-- Flows
GRANT SELECT ON TABLE
    public.flows,
    public.flow_nodes,
    public.flow_runs,
    public.flow_run_events
TO authenticated;

-- AI knowledge and usage
GRANT SELECT ON TABLE
    public.ai_knowledge_documents,
    public.ai_usage_log
TO authenticated;

-- Flow creation through backend
GRANT SELECT, INSERT, DELETE ON TABLE
    public.flows,
    public.flow_nodes
TO service_role;

COMMIT;
-- Indexes for the queries the queue runs on every wake.
-- Without them each D1 statement walked the whole table (agent_steps, ai_runs,
-- creative_requests, agent_workflows), which is what exhausted the daily
-- rows-read quota while the queue was looping.
CREATE INDEX IF NOT EXISTS agent_steps_status_started ON agent_steps(status,started_at);
CREATE INDEX IF NOT EXISTS agent_steps_job_agent_started ON agent_steps(job_id,agent,started_at);
CREATE INDEX IF NOT EXISTS agent_workflows_status_updated ON agent_workflows(status,updated_at);
CREATE INDEX IF NOT EXISTS agent_workflows_status_lease ON agent_workflows(status,lease_until);
CREATE INDEX IF NOT EXISTS ai_runs_article_created ON ai_runs(article_key,created_at);
-- The budget guard sums a month and a week on every reservation.
CREATE INDEX IF NOT EXISTS ai_runs_month ON ai_runs(month);
CREATE INDEX IF NOT EXISTS ai_runs_week ON ai_runs(week);
CREATE INDEX IF NOT EXISTS creative_requests_site_kind_status_created ON creative_requests(site_id,kind,status,created_at);

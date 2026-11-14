import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import { z, ZodError } from "zod";
import { authenticate, principalSubject, requireWorkspace } from "./auth.js";
import { config } from "./config.js";
import { pool, rows, withWorkspace } from "./db.js";
import { disconnectKafka, publishCommand } from "./kafka.js";
import { openApiSpec } from "./openapi.js";

const app = express();
app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "research-api" }));
app.get("/readyz", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  } catch (error) {
    res.status(503).json({ ok: false, error: error instanceof Error ? error.message : "database_unavailable" });
  }
});
app.get("/openapi.json", (_req, res) => res.json(openApiSpec));
app.use("/v1", authenticate);

function requestPrincipal(req: Request): string {
  if (!req.identity) throw Object.assign(new Error("authenticated_identity_required"), { statusCode: 401 });
  return principalSubject(req.identity);
}

const workspaceInput = z.object({
  workspaceKey: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(2).max(160)
});

app.post("/v1/workspaces", async (req, res) => {
  const input = workspaceInput.parse(req.body);
  const workspaceId = randomUUID();
  const record = await withWorkspace(workspaceId, async (client) => {
    const [workspace] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.workspaces (id, workspace_key, name)
       VALUES ($1, $2, $3)
       RETURNING id, workspace_key, name, status, created_at`,
      [workspaceId, input.workspaceKey, input.name]);
    await client.query(
      `INSERT INTO research.workspace_principals
        (workspace_id, subject_type, subject_id, workspace_role, status)
       VALUES ($1, 'user', $2, 'owner', 'active')`,
      [workspaceId, requestPrincipal(req)]);
    return workspace;
  });
  res.status(201).json({ workspace: record });
});

app.get("/v1/workspaces", async (req, res) => {
  const result = await pool.query(
    `SELECT id, workspace_key, name, status, workspace_role, created_at, updated_at
     FROM research.list_principal_workspaces($1)`,
    [requestPrincipal(req)]
  );
  res.json({ workspaces: result.rows });
});

app.use("/v1", requireWorkspace);
app.use("/v1", async (req: Request, res: Response, next: NextFunction) => {
  const allowed = await withWorkspace(req.workspaceId!, async (client) => {
    const result = await client.query(
      `SELECT 1 FROM research.workspace_principals
       WHERE workspace_id = $1 AND subject_type = 'user' AND subject_id = $2 AND status = 'active'`,
      [req.workspaceId, requestPrincipal(req)]);
    return result.rowCount === 1;
  });
  if (!allowed) {
    res.status(403).json({ error: "workspace_membership_required" });
    return;
  }
  next();
});

app.get("/v1/projects", async (req, res) => {
  const projects = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT p.id, p.project_key, p.name, p.description, p.research_question, p.status,
            p.settings, p.created_at, p.updated_at,
            (SELECT count(*)::int FROM research.collection_specs cs WHERE cs.project_id = p.id) AS task_count,
            (SELECT count(*)::int FROM research.artifacts a WHERE a.project_id = p.id) AS artifact_count,
            (SELECT count(*)::int FROM research.observations o WHERE o.project_id = p.id) AS observation_count
     FROM research.projects p WHERE p.workspace_id = $1 ORDER BY p.updated_at DESC`, [req.workspaceId]));
  res.json({ projects });
});

const projectInput = z.object({
  projectKey: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(2).max(160),
  description: z.string().max(4000).optional(),
  researchQuestion: z.string().max(4000).optional(),
  domainPackKey: z.string().default("app-opportunity"),
  domainPackVersion: z.string().default("1.0.0")
});

app.post("/v1/projects", async (req, res) => {
  const input = projectInput.parse(req.body);
  const project = await withWorkspace(req.workspaceId!, async (client) => {
    const [created] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.projects
        (workspace_id, project_key, name, description, research_question, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, project_key, name, description, research_question, status, created_at`,
      [req.workspaceId, input.projectKey, input.name, input.description ?? null, input.researchQuestion ?? null, requestPrincipal(req)]);
    await client.query(
      `INSERT INTO research.project_domain_packs
        (project_id, domain_pack_key, domain_pack_version)
       VALUES ($1, $2, $3)`,
      [created!.id, input.domainPackKey, input.domainPackVersion]);
    return created;
  });
  res.status(201).json({ project });
});

app.get("/v1/projects/:projectId", async (req, res) => {
  const project = await withWorkspace(req.workspaceId!, async (client) => {
    const [record] = await rows(client,
      `SELECT p.id, p.project_key, p.name, p.description, p.research_question, p.status,
              p.settings, p.created_at, p.updated_at,
              (SELECT count(*)::int FROM research.collection_specs cs WHERE cs.project_id = p.id) AS task_count,
              (SELECT count(*)::int FROM research.collection_runs cr WHERE cr.project_id = p.id) AS run_count,
              (SELECT count(*)::int FROM research.artifacts a WHERE a.project_id = p.id) AS artifact_count,
              (SELECT count(*)::int FROM research.evidence_items ei WHERE ei.project_id = p.id) AS evidence_count,
              (SELECT count(*)::int FROM research.observations o WHERE o.project_id = p.id) AS observation_count
       FROM research.projects p WHERE p.id = $1`, [req.params.projectId]);
    return record;
  });
  if (!project) return res.status(404).json({ error: "project_not_found" });
  res.json({ project });
});

app.get("/v1/source-types", async (req, res) => {
  const sourceTypes = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT source_type_key, category, name, auth_type, enabled_by_default, capabilities, policy,
            source_type_key IN ('manual-note','public-web','public-api','rss-atom') AS connector_available
     FROM research.source_types ORDER BY category, name`));
  res.json({ sourceTypes });
});

const sourceInput = z.object({
  sourceTypeKey: z.string().min(1),
  connectionKey: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(2).max(160),
  credentialRef: z.string().max(500).optional(),
  configuration: z.record(z.string(), z.unknown()).default({}),
  queryKey: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  queryText: z.string().max(8000).optional(),
  queryDefinition: z.record(z.string(), z.unknown()).default({}),
  scheduleType: z.enum(["manual", "interval", "cron"]).default("manual"),
  scheduleExpression: z.string().max(160).optional(),
  scheduleTimezone: z.string().max(80).default("UTC")
});

app.post("/v1/projects/:projectId/sources", async (req, res) => {
  const input = sourceInput.parse(req.body);
  const result = await withWorkspace(req.workspaceId!, async (client) => {
    const project = await client.query("SELECT id FROM research.projects WHERE id = $1", [req.params.projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    const [connection] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.source_connections
        (workspace_id, source_type_key, connection_key, name, status, credential_ref, configuration)
       VALUES ($1, $2, $3, $4, 'configured', $5, $6)
       RETURNING id, source_type_key, connection_key, name, status`,
      [req.workspaceId, input.sourceTypeKey, input.connectionKey, input.name, input.credentialRef ?? null, input.configuration]);
    const [query] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.search_queries
        (project_id, query_key, name, query_text, query_definition)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, query_key, name`,
      [req.params.projectId, input.queryKey, `${input.name} query`, input.queryText ?? null, input.queryDefinition]);
    const [spec] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.collection_specs
        (project_id, source_connection_id, search_query_id, spec_key, name,
         schedule_type, schedule_expression, schedule_timezone, next_run_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
         CASE WHEN $6 = 'manual' THEN NULL ELSE now() END)
       RETURNING id, spec_key, name, status, schedule_type, schedule_expression, next_run_at`,
      [req.params.projectId, connection!.id, query!.id, input.queryKey, input.name,
       input.scheduleType, input.scheduleExpression ?? null, input.scheduleTimezone]);
    return { connection, query, collectionSpec: spec };
  });
  res.status(201).json(result);
});

app.get("/v1/projects/:projectId/sources", async (req, res) => {
  const tasks = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT cs.id AS task_id, cs.spec_key, cs.name, cs.status,
            cs.schedule_type, cs.schedule_expression, cs.schedule_timezone, cs.next_run_at,
            cs.created_at, cs.updated_at,
            sc.id AS source_connection_id, sc.source_type_key, sc.connection_key,
            sc.name AS source_name, sc.status AS source_status, sc.configuration AS connection_configuration,
            sq.id AS query_id, sq.query_key, sq.query_text, sq.query_definition,
            latest.id AS latest_run_id, latest.status AS latest_run_status,
            latest.requested_at AS latest_run_requested_at, latest.finished_at AS latest_run_finished_at,
            latest.records_seen AS latest_records_seen, latest.artifacts_created AS latest_artifacts_created,
            latest.error_summary AS latest_error_summary
     FROM research.collection_specs cs
     JOIN research.source_connections sc ON sc.id = cs.source_connection_id
     LEFT JOIN research.search_queries sq ON sq.id = cs.search_query_id
     LEFT JOIN LATERAL (
       SELECT cr.id, cr.status, cr.requested_at, cr.finished_at, cr.records_seen,
              cr.artifacts_created, cr.error_summary
       FROM research.collection_runs cr
       WHERE cr.collection_spec_id = cs.id
       ORDER BY cr.requested_at DESC LIMIT 1
     ) latest ON true
     WHERE cs.project_id = $1
     ORDER BY cs.updated_at DESC`, [req.params.projectId]));
  res.json({ tasks });
});

const taskUpdateInput = z.object({
  name: z.string().min(2).max(160).optional(),
  status: z.enum(["draft", "active", "paused", "archived"]).optional(),
  scheduleType: z.enum(["manual", "interval", "cron"]).optional(),
  scheduleExpression: z.string().max(160).nullable().optional(),
  scheduleTimezone: z.string().max(80).optional(),
  queryText: z.string().max(8000).nullable().optional(),
  queryDefinition: z.record(z.string(), z.unknown()).optional(),
  connectionConfiguration: z.record(z.string(), z.unknown()).optional()
}).refine((value) => Object.keys(value).length > 0, { message: "at_least_one_update_required" });

app.patch("/v1/projects/:projectId/collection-specs/:specId", async (req, res) => {
  const input = taskUpdateInput.parse(req.body);
  const task = await withWorkspace(req.workspaceId!, async (client) => {
    const existing = await client.query(
      `SELECT cs.id, cs.search_query_id, cs.source_connection_id
       FROM research.collection_specs cs WHERE cs.id = $1 AND cs.project_id = $2`,
      [req.params.specId, req.params.projectId]);
    if (existing.rowCount !== 1) return null;
    const current = existing.rows[0]!;
    await client.query(
      `UPDATE research.collection_specs SET
         name = COALESCE($2, name),
         status = COALESCE($3, status),
         schedule_type = COALESCE($4, schedule_type),
         schedule_expression = CASE WHEN $5 THEN $6 ELSE schedule_expression END,
         schedule_timezone = COALESCE($7, schedule_timezone),
         next_run_at = CASE
           WHEN COALESCE($4, schedule_type) = 'manual' OR COALESCE($3, status) <> 'active' THEN NULL
           WHEN $4 IS NOT NULL OR $5 OR $7 IS NOT NULL THEN now()
           ELSE next_run_at
         END,
         updated_at = now()
       WHERE id = $1`,
      [req.params.specId, input.name ?? null, input.status ?? null, input.scheduleType ?? null,
       input.scheduleExpression !== undefined, input.scheduleExpression ?? null, input.scheduleTimezone ?? null]);
    if (input.queryText !== undefined || input.queryDefinition !== undefined) {
      await client.query(
        `UPDATE research.search_queries SET
           query_text = CASE WHEN $2 THEN $3 ELSE query_text END,
           query_definition = COALESCE($4, query_definition),
           updated_at = now()
         WHERE id = $1`,
        [current.search_query_id, input.queryText !== undefined, input.queryText ?? null, input.queryDefinition ?? null]);
    }
    if (input.connectionConfiguration !== undefined) {
      await client.query(
        `UPDATE research.source_connections SET configuration = $2, updated_at = now()
         WHERE id = $1`, [current.source_connection_id, input.connectionConfiguration]);
    }
    const [updated] = await rows(client,
      `SELECT id AS task_id, spec_key, name, status, schedule_type, schedule_expression,
              schedule_timezone, next_run_at, updated_at
       FROM research.collection_specs WHERE id = $1`, [req.params.specId]);
    return updated;
  });
  if (!task) return res.status(404).json({ error: "collection_spec_not_found" });
  res.json({ task });
});

app.get("/v1/projects/:projectId/runs", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(200).default(50).parse(req.query.limit);
  const runs = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT cr.id, cr.collection_spec_id AS task_id, cs.name AS task_name,
            sc.source_type_key, cr.status, cr.requested_at, cr.started_at, cr.finished_at,
            cr.records_seen, cr.artifacts_created, cr.artifacts_updated, cr.errors_count,
            cr.error_summary, cr.correlation_id
     FROM research.collection_runs cr
     JOIN research.collection_specs cs ON cs.id = cr.collection_spec_id
     JOIN research.source_connections sc ON sc.id = cs.source_connection_id
     WHERE cr.project_id = $1
     ORDER BY cr.requested_at DESC LIMIT $2`, [req.params.projectId, limit]));
  res.json({ runs });
});

app.get("/v1/projects/:projectId/artifacts", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(200).default(50).parse(req.query.limit);
  const artifacts = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT a.id, a.title, a.canonical_url, a.media_type, a.published_at, a.captured_at,
            a.content_bytes, a.storage_profile, sc.source_type_key, sc.name AS source_name,
            analysis.summary_text, analysis.result AS analysis_result,
            analysis.confidence, analysis.model_ref,
            processing.status AS processing_status, processing.error_summary AS processing_error
     FROM research.artifacts a
     JOIN research.source_connections sc ON sc.id = a.source_connection_id
     LEFT JOIN LATERAL (
       SELECT aa.summary_text, aa.result, aa.confidence, aa.model_ref
       FROM research.artifact_analyses aa WHERE aa.artifact_id = a.id
       ORDER BY aa.created_at DESC LIMIT 1
     ) analysis ON true
     LEFT JOIN LATERAL (
       SELECT pr.status, pr.error_summary
       FROM research.processing_runs pr WHERE pr.artifact_id = a.id
       ORDER BY pr.started_at DESC NULLS LAST LIMIT 1
     ) processing ON true
     WHERE a.project_id = $1
     ORDER BY a.captured_at DESC LIMIT $2`, [req.params.projectId, limit]));
  res.json({ artifacts });
});

app.get("/v1/projects/:projectId/observations", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(500).default(100).parse(req.query.limit);
  const observations = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT o.id, o.observation_type, o.label, o.polarity, o.value_text, o.value_number,
            o.confidence, o.evidence_count, o.model_ref, o.observed_at,
            e.entity_key, e.display_name AS entity_name,
            ei.id AS evidence_item_id, a.title AS artifact_title, a.canonical_url
     FROM research.observations o
     LEFT JOIN research.entities e ON e.id = o.entity_id
     LEFT JOIN research.observation_evidence oe ON oe.observation_id = o.id
     LEFT JOIN research.evidence_items ei ON ei.id = oe.evidence_item_id
     LEFT JOIN research.artifacts a ON a.id = ei.artifact_id
     WHERE o.project_id = $1
     ORDER BY o.observed_at DESC LIMIT $2`, [req.params.projectId, limit]));
  res.json({ observations });
});

app.get("/v1/projects/:projectId/processing-failures", async (req, res) => {
  const failures = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT id, stage, source_reference, correlation_id, error_class, error_message,
            retryable, attempts, created_at, resolved_at
     FROM research.processing_failures WHERE project_id = $1
     ORDER BY created_at DESC LIMIT 100`, [req.params.projectId]));
  res.json({ failures });
});

app.get("/v1/projects/:projectId/opportunities", async (req, res) => {
  const opportunities = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT * FROM research.opportunity_feed WHERE project_id = $1 ORDER BY current_score DESC NULLS LAST, updated_at DESC LIMIT 200`,
    [req.params.projectId]));
  res.json({ opportunities });
});

app.get("/v1/projects/:projectId/concepts", async (req, res) => {
  const concepts = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT * FROM research.concept_popularity WHERE project_id = $1
     ORDER BY window_end DESC, importance_score DESC NULLS LAST LIMIT 500`, [req.params.projectId]));
  res.json({ concepts });
});

app.get("/v1/evidence/:evidenceId", async (req, res) => {
  const evidence = await withWorkspace(req.workspaceId!, async (client) => {
    const [record] = await rows(client,
      `SELECT ei.*, a.title AS artifact_title, a.canonical_url, a.published_at, a.captured_at,
              sc.name AS source_name, sc.source_type_key
       FROM research.evidence_items ei
       JOIN research.artifacts a ON a.id = ei.artifact_id
       JOIN research.source_connections sc ON sc.id = a.source_connection_id
       WHERE ei.id = $1`, [req.params.evidenceId]);
    return record;
  });
  if (!evidence) return res.status(404).json({ error: "evidence_not_found" });
  res.json({ evidence });
});

app.post("/v1/projects/:projectId/collection-specs/:specId/runs", async (req, res) => {
  const exists = await withWorkspace(req.workspaceId!, async (client) => {
    const result = await client.query(
      "SELECT 1 FROM research.collection_specs WHERE id = $1 AND project_id = $2 AND status = 'active'",
      [req.params.specId, req.params.projectId]);
    return result.rowCount === 1;
  });
  if (!exists) return res.status(404).json({ error: "collection_spec_not_found" });
  const requestId = randomUUID();
  await publishCommand({
    topic: "research.collection.commands.v1",
    eventType: "research.collection.requested",
    workspaceId: req.workspaceId!,
    projectId: req.params.projectId,
    idempotencyKey: requestId,
    payload: { collection_spec_id: req.params.specId, requested_by: req.identity!.subject }
  });
  res.status(202).json({ requestId, status: "queued" });
});

const questionInput = z.object({ question: z.string().min(3).max(8000), filters: z.record(z.string(), z.unknown()).default({}) });
app.get("/v1/projects/:projectId/questions", async (req, res) => {
  const questions = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT rq.id, rq.question_text, rq.status, rq.created_at, rq.answered_at,
            ga.id AS answer_id, ga.answer_text, ga.model_ref, ga.confidence
     FROM research.research_questions rq
     LEFT JOIN LATERAL (
       SELECT id, answer_text, model_ref, confidence
       FROM research.generated_answers
       WHERE question_id = rq.id
       ORDER BY answer_version DESC LIMIT 1
     ) ga ON true
     WHERE rq.project_id = $1
     ORDER BY rq.created_at DESC LIMIT 100`, [req.params.projectId]));
  res.json({ questions });
});

app.post("/v1/projects/:projectId/questions", async (req, res) => {
  const input = questionInput.parse(req.body);
  const questionId = randomUUID();
  await withWorkspace(req.workspaceId!, async (client) => {
    const project = await client.query("SELECT 1 FROM research.projects WHERE id = $1", [req.params.projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    await client.query(
      `INSERT INTO research.research_questions
        (id, workspace_id, project_id, question_text, asked_by, filters)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [questionId, req.workspaceId, req.params.projectId, input.question, requestPrincipal(req), input.filters]);
  });
  try {
    await publishCommand({
      topic: "research.question.commands.v1",
      eventType: "research.question.requested",
      workspaceId: req.workspaceId!,
      projectId: req.params.projectId,
      idempotencyKey: questionId,
      payload: { question_id: questionId }
    });
  } catch (error) {
    await withWorkspace(req.workspaceId!, (client) => client.query(
      "UPDATE research.research_questions SET status = 'failed' WHERE id = $1", [questionId])).catch(() => undefined);
    throw error;
  }
  res.status(202).json({ questionId, status: "queued" });
});

app.get("/v1/questions/:questionId", async (req, res) => {
  const result = await withWorkspace(req.workspaceId!, async (client) => {
    const [question] = await rows<Record<string, unknown>>(client,
      `SELECT id, project_id, question_text, asked_by, status, filters, created_at, answered_at
       FROM research.research_questions WHERE id = $1`, [req.params.questionId]);
    if (!question) return null;
    const [answer] = await rows<Record<string, unknown>>(client,
      `SELECT id, answer_version, answer_text, model_ref, confidence, status, created_at
       FROM research.generated_answers WHERE question_id = $1
       ORDER BY answer_version DESC LIMIT 1`, [req.params.questionId]);
    const citations = answer ? await rows(client,
      `SELECT ac.ordinal, ac.claim_text, ei.id AS evidence_item_id, ei.excerpt,
              a.title AS artifact_title, a.canonical_url
       FROM research.answer_citations ac
       JOIN research.evidence_items ei ON ei.id = ac.evidence_item_id
       JOIN research.artifacts a ON a.id = ei.artifact_id
       WHERE ac.answer_id = $1 ORDER BY ac.ordinal`, [answer.id]) : [];
    return { question, answer: answer ?? null, citations };
  });
  if (!result) return res.status(404).json({ error: "question_not_found" });
  res.json(result);
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof ZodError) {
    res.status(400).json({ error: "invalid_request", issues: error.issues });
    return;
  }
  const statusCode = typeof error === "object" && error && "statusCode" in error
    ? Number((error as { statusCode: unknown }).statusCode)
    : typeof error === "object" && error && "code" in error && (error as { code: unknown }).code === "23505"
      ? 409
      : 500;
  console.error("[research-api] request failed", error);
  res.status(statusCode).json({ error: error instanceof Error ? error.message : "internal_error" });
});

const server = app.listen(config.PORT, () => console.log(`[research-api] listening on ${config.PORT}`));

async function shutdown(signal: string): Promise<void> {
  console.log(`[research-api] ${signal} received`);
  server.close();
  await Promise.allSettled([disconnectKafka(), pool.end()]);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

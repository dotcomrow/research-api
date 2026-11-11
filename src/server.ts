import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import { z, ZodError } from "zod";
import { authenticate, requireWorkspace } from "./auth.js";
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
      [workspaceId, req.identity!.subject]);
    return workspace;
  });
  res.status(201).json({ workspace: record });
});

app.use("/v1", requireWorkspace);
app.use("/v1", async (req: Request, res: Response, next: NextFunction) => {
  const allowed = await withWorkspace(req.workspaceId!, async (client) => {
    const result = await client.query(
      `SELECT 1 FROM research.workspace_principals
       WHERE workspace_id = $1 AND subject_type = 'user' AND subject_id = $2 AND status = 'active'`,
      [req.workspaceId, req.identity!.subject]);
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
    `SELECT id, project_key, name, description, research_question, status, settings, created_at, updated_at
     FROM research.projects WHERE workspace_id = $1 ORDER BY updated_at DESC`, [req.workspaceId]));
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
      [req.workspaceId, input.projectKey, input.name, input.description ?? null, input.researchQuestion ?? null, req.identity!.subject]);
    await client.query(
      `INSERT INTO research.project_domain_packs
        (project_id, domain_pack_key, domain_pack_version)
       VALUES ($1, $2, $3)`,
      [created!.id, input.domainPackKey, input.domainPackVersion]);
    return created;
  });
  res.status(201).json({ project });
});

app.get("/v1/source-types", async (req, res) => {
  const sourceTypes = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT source_type_key, category, name, auth_type, capabilities, policy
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
      [questionId, req.workspaceId, req.params.projectId, input.question, req.identity!.subject, input.filters]);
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
    ? Number((error as { statusCode: unknown }).statusCode) : 500;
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

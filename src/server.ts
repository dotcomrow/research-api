import { createHash, randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type { PoolClient } from "pg";
import { z, ZodError } from "zod";
import { authenticate, extractBearer, principalSubject, requireWorkspace } from "./auth.js";
import { config } from "./config.js";
import { pool, rows, withWorkspace } from "./db.js";
import { disconnectKafka, publishCommand } from "./kafka.js";
import { provisionOpenWebUiUser } from "./openwebui.js";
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

function claimString(req: Request, key: string): string | null {
  const value = req.identity?.claims[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

app.use("/v1", async (req: Request, _res: Response, next: NextFunction) => {
  const requestStartedAt = Date.now();
  const requestId = req.header("x-request-id")?.trim() || randomUUID();
  _res.setHeader("x-request-id", requestId);
  const principalId = requestPrincipal(req);
  const identity = req.identity!;
  const result = await pool.query<{ openwebui_user_id: string | null }>(
    `INSERT INTO research.principals
      (principal_id, subject_type, issuer, subject, email, display_name, preferred_username, attributes)
     VALUES ($1, 'user', $2, $3, $4, $5, $6, $7)
     ON CONFLICT (principal_id) DO UPDATE SET
       email = EXCLUDED.email,
       display_name = EXCLUDED.display_name,
       preferred_username = EXCLUDED.preferred_username,
       attributes = research.principals.attributes || EXCLUDED.attributes,
       last_seen_at = now()
     RETURNING openwebui_user_id`,
    [principalId, identity.issuer, identity.subject, claimString(req, "email"), claimString(req, "name"),
     claimString(req, "preferred_username"), { authorized_party: claimString(req, "azp") }]
  );
  let openWebUiUserId = result.rows[0]?.openwebui_user_id ?? null;
  const mutation = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
  if (mutation && config.OPENWEBUI_IDENTITY_ENABLED && !openWebUiUserId) {
    const subjectToken = extractBearer(req.header("authorization"));
    if (!subjectToken) throw Object.assign(new Error("authenticated_identity_required"), { statusCode: 401 });
    const provisioned = await provisionOpenWebUiUser(subjectToken, identity.subject);
    openWebUiUserId = provisioned.userId;
    await pool.query(
      `UPDATE research.principals SET openwebui_user_id = $2, last_seen_at = now()
       WHERE principal_id = $1`,
      [principalId, openWebUiUserId]
    );
  }
  if (openWebUiUserId) req.openWebUiIdentity = { userId: openWebUiUserId };
  _res.on("finish", () => {
    console.info("[research-api] authenticated request", JSON.stringify({
      request_id: requestId,
      actor_principal_id: principalId,
      openwebui_user_id: openWebUiUserId,
      method: req.method,
      path: req.path,
      status: _res.statusCode,
      duration_ms: Date.now() - requestStartedAt
    }));
  });
  next();
});

async function recordAction(client: PoolClient, req: Request, input: {
  workspaceId?: string;
  actionKey: string;
  resourceType: string;
  resourceId?: string;
  projectId?: string;
  correlationId?: string;
  status?: "requested" | "running" | "succeeded" | "partial" | "failed" | "cancelled";
  metadata?: Record<string, unknown>;
}): Promise<void> {
  await client.query(
    `INSERT INTO research.action_audit
      (workspace_id, project_id, actor_principal_id, action_key, resource_type,
       resource_id, correlation_id, status, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [input.workspaceId ?? req.workspaceId, input.projectId ?? null, requestPrincipal(req), input.actionKey,
     input.resourceType, input.resourceId ?? null, input.correlationId ?? null,
     input.status ?? "succeeded", input.metadata ?? {}]
  );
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
    await recordAction(client, req, {
      workspaceId,
      actionKey: "workspace.create",
      resourceType: "workspace",
      resourceId: workspaceId
    });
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
    await recordAction(client, req, {
      actionKey: "project.create",
      resourceType: "project",
      resourceId: String(created!.id),
      projectId: String(created!.id)
    });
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
            source_type_key IN ('manual-note','public-web','public-api','rss-atom','apple-app-store','hacker-news') AS connector_available
     FROM research.source_types ORDER BY category, name`));
  res.json({ sourceTypes });
});

type InvestigationRecipeStep = {
  step_key: string;
  name: string;
  source_type_key: string;
  requires_target_uri?: boolean;
  query_definition?: Record<string, unknown>;
};

function safeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "research";
}

app.get("/v1/investigation-recipes", async (req, res) => {
  const recipes = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT recipe_key, version, domain_pack_key, name, description, target_kinds, definition
     FROM research.investigation_recipes WHERE status = 'active'
     ORDER BY CASE WHEN recipe_key = 'product-landscape' THEN 0 ELSE 1 END, name`));
  res.json({ recipes });
});

app.get("/v1/projects/:projectId/investigations", async (req, res) => {
  const investigations = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT i.id, i.parent_investigation_id, i.target_kind, i.target_id, i.target_name,
            i.target_uri, i.status, i.depth, i.max_depth, i.budget, i.context,
            i.recipe_key, i.recipe_version, ir.name AS recipe_name,
            i.requested_by, i.started_at, i.completed_at, i.created_at, i.updated_at,
            COALESCE(jsonb_agg(jsonb_build_object(
              'id', s.id, 'step_key', s.step_key, 'name', s.name,
              'source_type_key', s.source_type_key, 'status', s.status,
              'step_order', s.step_order, 'required', s.required,
              'collection_spec_id', cs.id, 'task_name', cs.name,
              'latest_run_status', latest.status,
              'latest_artifacts_created', latest.artifacts_created,
              'error_summary', COALESCE(s.error_summary, latest.error_summary)
            ) ORDER BY s.step_order) FILTER (WHERE s.id IS NOT NULL), '[]'::jsonb) AS steps
     FROM research.investigations i
     JOIN research.investigation_recipes ir
       ON ir.recipe_key = i.recipe_key AND ir.version = i.recipe_version
     LEFT JOIN research.investigation_steps s ON s.investigation_id = i.id
     LEFT JOIN research.investigation_task_links itl ON itl.investigation_step_id = s.id
     LEFT JOIN research.collection_specs cs ON cs.id = itl.collection_spec_id
     LEFT JOIN LATERAL (
       SELECT cr.status, cr.artifacts_created, cr.error_summary
       FROM research.collection_runs cr WHERE cr.collection_spec_id = cs.id
       ORDER BY cr.requested_at DESC LIMIT 1
     ) latest ON true
     WHERE i.project_id = $1
     GROUP BY i.id, ir.name
     ORDER BY i.created_at DESC`, [req.params.projectId]));
  res.json({ investigations });
});

const investigationInput = z.object({
  recipeKey: z.string().min(1).default("product-landscape"),
  recipeVersion: z.string().min(1).default("1.0.0"),
  targetKind: z.enum(["entity", "finding", "observation", "artifact", "topic"]).default("topic"),
  targetId: z.string().uuid().optional(),
  targetName: z.string().min(2).max(300),
  targetUri: z.string().url().max(2000).optional(),
  parentInvestigationId: z.string().uuid().optional(),
  maxDepth: z.number().int().min(0).max(10).default(2),
  runNow: z.boolean().default(true),
  context: z.record(z.string(), z.unknown()).default({})
});

app.post("/v1/projects/:projectId/investigations", async (req, res) => {
  const input = investigationInput.parse(req.body);
  const investigationId = randomUUID();
  const suffix = investigationId.replace(/-/g, "").slice(0, 10);
  const actorPrincipalId = requestPrincipal(req);
  const created = await withWorkspace(req.workspaceId!, async (client) => {
    const project = await client.query("SELECT id FROM research.projects WHERE id = $1", [req.params.projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    const recipeResult = await client.query(
      `SELECT recipe_key, version, definition, target_kinds
       FROM research.investigation_recipes
       WHERE recipe_key = $1 AND version = $2 AND status = 'active'`,
      [input.recipeKey, input.recipeVersion]);
    if (recipeResult.rowCount !== 1) throw Object.assign(new Error("investigation_recipe_not_found"), { statusCode: 404 });
    const recipe = recipeResult.rows[0] as { recipe_key: string; version: string; definition: { steps?: InvestigationRecipeStep[] }; target_kinds: string[] };
    if (!recipe.target_kinds.includes(input.targetKind)) throw Object.assign(new Error("target_kind_not_supported_by_recipe"), { statusCode: 400 });
    let depth = 0;
    if (input.parentInvestigationId) {
      const parent = await client.query(
        "SELECT depth, max_depth FROM research.investigations WHERE id = $1 AND project_id = $2",
        [input.parentInvestigationId, req.params.projectId]);
      if (parent.rowCount !== 1) throw Object.assign(new Error("parent_investigation_not_found"), { statusCode: 404 });
      depth = Number(parent.rows[0]!.depth) + 1;
      if (depth > Number(parent.rows[0]!.max_depth)) throw Object.assign(new Error("investigation_depth_limit_reached"), { statusCode: 409 });
    }
    const recipeSteps = Array.isArray(recipe.definition.steps) ? recipe.definition.steps : [];
    const steps = recipeSteps
      .filter((step) => !(step.requires_target_uri && !input.targetUri))
      .slice(0, 8);
    if (steps.length === 0) throw Object.assign(new Error("investigation_recipe_has_no_applicable_steps"), { statusCode: 400 });
    await client.query(
      `INSERT INTO research.investigations
        (id, workspace_id, project_id, recipe_key, recipe_version, parent_investigation_id,
         target_kind, target_id, target_name, target_uri, status, depth, max_depth,
         context, requested_by, idempotency_key, started_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
         CASE WHEN $11 = 'running' THEN now() ELSE NULL END)`,
      [investigationId, req.workspaceId, req.params.projectId, recipe.recipe_key, recipe.version,
       input.parentInvestigationId ?? null, input.targetKind, input.targetId ?? null,
       input.targetName, input.targetUri ?? null, input.runNow ? "running" : "planned",
       depth, input.maxDepth, input.context, requestPrincipal(req), `manual:${investigationId}`]);
    const spawned: Array<{ stepId: string; collectionSpecId: string; name: string }> = [];
    for (const [index, step] of steps.entries()) {
      const stepId = randomUUID();
      const stepKey = safeKey(step.step_key);
      const connectionKey = `inv-${suffix}-${stepKey}`.slice(0, 63);
      const queryKey = `inv-${suffix}-${stepKey}`.slice(0, 63);
      const queryDefinition = {
        ...(step.query_definition ?? {}),
        target_name: input.targetName,
        target_uri: input.targetUri,
        target_kind: input.targetKind,
        target_id: input.targetId,
        investigation_id: investigationId,
        country: "us",
        limit: 20,
        review_limit: 25
      };
      const connection = await client.query(
        `INSERT INTO research.source_connections
          (workspace_id, source_type_key, connection_key, name, status, configuration, created_by)
         VALUES ($1,$2,$3,$4,'configured',$5,$6) RETURNING id`,
        [req.workspaceId, step.source_type_key, connectionKey, `${step.name}: ${input.targetName}`,
         input.targetUri ? { url: input.targetUri } : {}, actorPrincipalId]);
      const query = await client.query(
        `INSERT INTO research.search_queries
          (project_id, query_key, name, query_text, query_definition, created_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [req.params.projectId, queryKey, `${step.name}: ${input.targetName}`, input.targetName, queryDefinition, actorPrincipalId]);
      const spec = await client.query(
        `INSERT INTO research.collection_specs
          (project_id, source_connection_id, search_query_id, spec_key, name,
           schedule_type, schedule_expression, schedule_timezone, next_run_at, created_by)
         VALUES ($1,$2,$3,$4,$5,'manual',NULL,'UTC',NULL,$6) RETURNING id, name`,
        [req.params.projectId, connection.rows[0]!.id, query.rows[0]!.id, queryKey,
         `${step.name}: ${input.targetName}`, actorPrincipalId]);
      await client.query(
        `INSERT INTO research.investigation_steps
          (id, investigation_id, step_key, name, source_type_key, status, step_order, query_definition)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [stepId, investigationId, stepKey, step.name, step.source_type_key,
         input.runNow ? "queued" : "planned", index, queryDefinition]);
      await client.query(
        `INSERT INTO research.investigation_task_links (investigation_step_id, collection_spec_id)
         VALUES ($1,$2)`, [stepId, spec.rows[0]!.id]);
      spawned.push({ stepId, collectionSpecId: spec.rows[0]!.id as string, name: spec.rows[0]!.name as string });
    }
    await recordAction(client, req, {
      actionKey: "investigation.create",
      resourceType: "investigation",
      resourceId: investigationId,
      projectId: req.params.projectId,
      status: input.runNow ? "requested" : "succeeded",
      metadata: { recipe_key: input.recipeKey, target_kind: input.targetKind, task_count: spawned.length }
    });
    return spawned;
  });

  const queueErrors: string[] = [];
  if (input.runNow) {
    for (const task of created) {
      try {
        await publishCommand({
          topic: "research.collection.commands.v1",
          eventType: "research.collection.requested",
          workspaceId: req.workspaceId!,
          projectId: req.params.projectId,
          actorPrincipalId,
          idempotencyKey: `investigation:${investigationId}:${task.collectionSpecId}`,
          payload: {
            collection_spec_id: task.collectionSpecId,
            investigation_id: investigationId,
            investigation_step_id: task.stepId,
            requested_by: requestPrincipal(req)
          }
        });
      } catch (error) {
        queueErrors.push(`${task.name}: ${error instanceof Error ? error.message : "queue failed"}`);
      }
    }
  }
  if (queueErrors.length > 0) {
    await withWorkspace(req.workspaceId!, (client) => client.query(
      `UPDATE research.investigations SET status = 'partial', context = context || $2::jsonb, updated_at = now()
       WHERE id = $1`, [investigationId, JSON.stringify({ queue_errors: queueErrors })]));
  }
  res.status(201).json({ investigationId, status: queueErrors.length > 0 ? "partial" : input.runNow ? "running" : "planned", tasks: created, queueErrors });
});

const continuousSourceKeys = ["apple-app-store", "hacker-news", "public-web"] as const;
const programInput = z.object({
  programKey: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(2).max(160),
  description: z.string().max(4000).optional(),
  seedTerms: z.array(z.string().min(2).max(300)).min(1).max(50),
  seedUrls: z.array(z.string().url().max(2000)).max(50).default([]),
  sources: z.array(z.enum(continuousSourceKeys)).min(1),
  scanInterval: z.string().regex(/^\d+(s|m|h|d)$/i).default("1d"),
  followLinks: z.boolean().default(true),
  maxDepth: z.number().int().min(0).max(10).default(2),
  maxLinksPerPage: z.number().int().min(1).max(200).default(40),
  maxPagesPerCycle: z.number().int().min(1).max(1000).default(100),
  startNow: z.boolean().default(true)
});

app.get("/v1/projects/:projectId/programs", async (req, res) => {
  const programs = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT * FROM research.research_program_status
     WHERE project_id = $1 ORDER BY updated_at DESC`, [req.params.projectId]));
  res.json({ programs });
});

app.post("/v1/projects/:projectId/programs", async (req, res) => {
  const input = programInput.parse(req.body);
  const programId = randomUUID();
  const status = input.startNow ? "active" : "draft";
  const actorPrincipalId = requestPrincipal(req);
  const created = await withWorkspace(req.workspaceId!, async (client) => {
    const project = await client.query("SELECT id FROM research.projects WHERE id = $1", [req.params.projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    await client.query(
      `INSERT INTO research.research_programs
        (id, workspace_id, project_id, program_key, name, description, status,
         seed_terms, seed_urls, discovery_policy, revisit_policy, budget, created_by, started_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
         CASE WHEN $7 = 'active' THEN now() ELSE NULL END)`,
      [programId, req.workspaceId, req.params.projectId, input.programKey, input.name,
       input.description ?? null, status, input.seedTerms, input.seedUrls,
       { follow_links: input.followLinks, max_depth: input.maxDepth, max_links_per_page: input.maxLinksPerPage },
       { broad_interval: input.scanInterval, candidate_interval: "1d", opportunity_interval: "2h" },
       { max_pages_per_cycle: input.maxPagesPerCycle, max_artifacts_per_day: 10000, max_ai_tokens_per_day: 1000000 },
       requestPrincipal(req)]);
    const tasks: Array<{ collectionSpecId: string; sourceTypeKey: string; seedValue: string }> = [];
    for (const sourceTypeKey of [...new Set(input.sources)]) {
      const sourceId = randomUUID();
      await client.query(
        `INSERT INTO research.research_program_sources
          (id, program_id, source_type_key, status, scan_interval, configuration, next_scan_at)
         VALUES ($1,$2,$3,$4,$5,$6,CASE WHEN $4 = 'active' THEN now() ELSE NULL END)`,
        [sourceId, programId, sourceTypeKey, input.startNow ? "active" : "paused", input.scanInterval,
         { follow_links: input.followLinks, max_depth: input.maxDepth, max_links_per_page: input.maxLinksPerPage }]);
      const seeds = sourceTypeKey === "public-web" ? input.seedUrls : input.seedTerms;
      for (const [seedIndex, seedValue] of seeds.entries()) {
        const taskSuffix = `${sourceTypeKey}-${seedIndex}-${programId.replace(/-/g, "").slice(0, 8)}`;
        const taskKey = safeKey(taskSuffix).slice(0, 63);
        const connection = await client.query(
          `INSERT INTO research.source_connections
            (workspace_id, source_type_key, connection_key, name, status, configuration, created_by)
           VALUES ($1,$2,$3,$4,'configured',$5,$6) RETURNING id`,
          [req.workspaceId, sourceTypeKey, taskKey, `${input.name}: ${seedValue}`,
           { program_id: programId, program_source_id: sourceId, url: sourceTypeKey === "public-web" ? seedValue : undefined },
           actorPrincipalId]);
        const query = await client.query(
          `INSERT INTO research.search_queries
            (project_id, query_key, name, query_text, query_definition, created_by)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [req.params.projectId, taskKey, `${sourceTypeKey}: ${seedValue}`, seedValue,
           { target_name: seedValue, urls: sourceTypeKey === "public-web" ? [seedValue] : undefined,
             program_id: programId, program_source_id: sourceId, continuous: true, country: "us", limit: 50, review_limit: 100 },
           actorPrincipalId]);
        const spec = await client.query(
          `INSERT INTO research.collection_specs
            (project_id, source_connection_id, search_query_id, spec_key, name, status,
             schedule_type, schedule_expression, schedule_timezone, next_run_at,
             cursor_policy, capture_policy, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,'interval',$7,'UTC',
             CASE WHEN $6 = 'active' THEN now() ELSE NULL END,
             '{"mode":"incremental","persist_watermark":true}'::jsonb,
             '{"preserve_original":true,"deduplicate_by_hash":true}'::jsonb,$8)
           RETURNING id`,
          [req.params.projectId, connection.rows[0]!.id, query.rows[0]!.id, taskKey,
           `${sourceTypeKey}: ${seedValue}`, input.startNow ? "active" : "paused", input.scanInterval,
           actorPrincipalId]);
        await client.query(
          `INSERT INTO research.research_program_tasks
            (program_id, program_source_id, collection_spec_id, seed_kind, seed_value)
           VALUES ($1,$2,$3,$4,$5)`,
          [programId, sourceId, spec.rows[0]!.id, sourceTypeKey === "public-web" ? "url" : "term", seedValue]);
        tasks.push({ collectionSpecId: spec.rows[0]!.id as string, sourceTypeKey, seedValue });
        if (sourceTypeKey === "public-web") {
          await client.query(
            `INSERT INTO research.discovery_frontier
              (workspace_id, project_id, program_id, program_source_id, collection_spec_id,
               source_connection_id, canonical_url, url_sha256, depth, status, discovered_from)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,'discovered','seed')
             ON CONFLICT (program_id, url_sha256) DO NOTHING`,
            [req.workspaceId, req.params.projectId, programId, sourceId, spec.rows[0]!.id,
             connection.rows[0]!.id, seedValue, createHash("sha256").update(seedValue).digest("hex")]);
        }
      }
    }
    await recordAction(client, req, {
      actionKey: "research_program.create",
      resourceType: "research_program",
      resourceId: programId,
      projectId: req.params.projectId,
      status: input.startNow ? "requested" : "succeeded",
      metadata: { task_count: tasks.length, source_count: input.sources.length }
    });
    return tasks;
  });
  res.status(201).json({ programId, status, taskCount: created.length, tasks: created });
});

const programUpdateInput = z.object({ status: z.enum(["active", "paused", "stopped"]) });
app.patch("/v1/projects/:projectId/programs/:programId", async (req, res) => {
  const input = programUpdateInput.parse(req.body);
  const program = await withWorkspace(req.workspaceId!, async (client) => {
    const updated = await client.query(
      `UPDATE research.research_programs SET status = $3,
         started_at = CASE WHEN $3 = 'active' THEN COALESCE(started_at, now()) ELSE started_at END,
         paused_at = CASE WHEN $3 = 'paused' THEN now() ELSE paused_at END,
         stopped_at = CASE WHEN $3 = 'stopped' THEN now() ELSE stopped_at END,
         updated_at = now()
       WHERE id = $1 AND project_id = $2 RETURNING *`,
      [req.params.programId, req.params.projectId, input.status]);
    if (updated.rowCount !== 1) return null;
    const taskStatus = input.status === "active" ? "active" : "paused";
    await client.query(
      `UPDATE research.collection_specs cs SET status = $2,
         next_run_at = CASE WHEN $2 = 'active' THEN now() ELSE NULL END, updated_at = now()
       FROM research.research_program_tasks pt
       WHERE pt.collection_spec_id = cs.id AND pt.program_id = $1`,
      [req.params.programId, taskStatus]);
    await client.query(
      `UPDATE research.research_program_sources SET status = $2,
         next_scan_at = CASE WHEN $2 = 'active' THEN now() ELSE NULL END, updated_at = now()
       WHERE program_id = $1`, [req.params.programId, input.status === "active" ? "active" : "paused"]);
    if (input.status === "stopped") {
      await client.query(
        `UPDATE research.discovery_frontier SET status = 'stopped', updated_at = now()
         WHERE program_id = $1 AND status IN ('discovered','queued','retry')`, [req.params.programId]);
    } else if (input.status === "active") {
      await client.query(
        `UPDATE research.discovery_frontier SET status = 'discovered', next_fetch_at = now(), updated_at = now()
         WHERE program_id = $1 AND status = 'stopped'`, [req.params.programId]);
    }
    await recordAction(client, req, {
      actionKey: "research_program.status.update",
      resourceType: "research_program",
      resourceId: req.params.programId,
      projectId: req.params.projectId,
      metadata: { status: input.status }
    });
    return updated.rows[0];
  });
  if (!program) return res.status(404).json({ error: "research_program_not_found" });
  res.json({ program });
});

app.get("/v1/projects/:projectId/programs/:programId/frontier", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(500).default(100).parse(req.query.limit);
  const frontier = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT id, parent_frontier_id, canonical_url, depth, priority, status, attempts,
            last_http_status, last_content_sha256, last_fetched_at, next_fetch_at,
            discovered_from, metadata, error_summary, created_at, updated_at
     FROM research.discovery_frontier
     WHERE project_id = $1 AND program_id = $2
     ORDER BY priority DESC, next_fetch_at, created_at DESC LIMIT $3`,
    [req.params.projectId, req.params.programId, limit]));
  res.json({ frontier });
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
  const actorPrincipalId = requestPrincipal(req);
  const result = await withWorkspace(req.workspaceId!, async (client) => {
    const project = await client.query("SELECT id FROM research.projects WHERE id = $1", [req.params.projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    const [connection] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.source_connections
        (workspace_id, source_type_key, connection_key, name, status, credential_ref, configuration, created_by)
       VALUES ($1, $2, $3, $4, 'configured', $5, $6, $7)
       RETURNING id, source_type_key, connection_key, name, status`,
      [req.workspaceId, input.sourceTypeKey, input.connectionKey, input.name, input.credentialRef ?? null, input.configuration, actorPrincipalId]);
    const [query] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.search_queries
        (project_id, query_key, name, query_text, query_definition, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, query_key, name`,
      [req.params.projectId, input.queryKey, `${input.name} query`, input.queryText ?? null, input.queryDefinition, actorPrincipalId]);
    const [spec] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.collection_specs
        (project_id, source_connection_id, search_query_id, spec_key, name,
         schedule_type, schedule_expression, schedule_timezone, next_run_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
         CASE WHEN $6 = 'manual' THEN NULL ELSE now() END, $9)
       RETURNING id, spec_key, name, status, schedule_type, schedule_expression, next_run_at`,
      [req.params.projectId, connection!.id, query!.id, input.queryKey, input.name,
       input.scheduleType, input.scheduleExpression ?? null, input.scheduleTimezone, actorPrincipalId]);
    await recordAction(client, req, {
      actionKey: "collection_source.create",
      resourceType: "collection_spec",
      resourceId: String(spec!.id),
      projectId: req.params.projectId,
      metadata: { source_type_key: input.sourceTypeKey, source_connection_id: connection!.id, search_query_id: query!.id }
    });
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
    await recordAction(client, req, {
      actionKey: "collection_spec.update",
      resourceType: "collection_spec",
      resourceId: req.params.specId,
      projectId: req.params.projectId,
      metadata: { changed_fields: Object.keys(input) }
    });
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
            parent_investigation.id AS investigation_id,
            analysis.summary_text, analysis.result AS analysis_result,
            analysis.confidence, analysis.model_ref,
            processing.status AS processing_status, processing.error_summary AS processing_error
     FROM research.artifacts a
     JOIN research.source_connections sc ON sc.id = a.source_connection_id
     LEFT JOIN research.collection_runs artifact_run ON artifact_run.id = a.collection_run_id
     LEFT JOIN research.investigation_task_links artifact_link ON artifact_link.collection_spec_id = artifact_run.collection_spec_id
     LEFT JOIN research.investigation_steps parent_step ON parent_step.id = artifact_link.investigation_step_id
     LEFT JOIN research.investigations parent_investigation ON parent_investigation.id = parent_step.investigation_id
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
  const actorPrincipalId = requestPrincipal(req);
  const correlationId = await publishCommand({
    topic: "research.collection.commands.v1",
    eventType: "research.collection.requested",
    workspaceId: req.workspaceId!,
    projectId: req.params.projectId,
    actorPrincipalId,
    idempotencyKey: requestId,
    payload: { collection_spec_id: req.params.specId, requested_by: actorPrincipalId }
  });
  await withWorkspace(req.workspaceId!, (client) => recordAction(client, req, {
    actionKey: "collection_run.request",
    resourceType: "collection_spec",
    resourceId: req.params.specId,
    projectId: req.params.projectId,
    correlationId,
    status: "requested"
  }));
  res.status(202).json({ requestId, status: "queued" });
});

const questionInput = z.object({ question: z.string().min(3).max(8000), filters: z.record(z.string(), z.unknown()).default({}) });
app.get("/v1/projects/:projectId/questions", async (req, res) => {
  const questions = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT rq.id, rq.question_text, rq.asked_by, rq.status, rq.created_at, rq.answered_at,
            rq.openwebui_user_id, rq.openwebui_chat_id,
            ga.id AS answer_id, ga.answer_text, ga.model_ref, ga.confidence,
            ga.generated_for
     FROM research.research_questions rq
     LEFT JOIN LATERAL (
       SELECT id, answer_text, model_ref, confidence, generated_for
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
  const actorPrincipalId = requestPrincipal(req);
  await withWorkspace(req.workspaceId!, async (client) => {
    const project = await client.query("SELECT 1 FROM research.projects WHERE id = $1", [req.params.projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    await client.query(
      `INSERT INTO research.research_questions
        (id, workspace_id, project_id, question_text, asked_by, filters, openwebui_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [questionId, req.workspaceId, req.params.projectId, input.question, actorPrincipalId, input.filters,
       req.openWebUiIdentity?.userId ?? null]);
  });
  try {
    const correlationId = await publishCommand({
      topic: "research.question.commands.v1",
      eventType: "research.question.requested",
      workspaceId: req.workspaceId!,
      projectId: req.params.projectId,
      actorPrincipalId,
      idempotencyKey: questionId,
      payload: { question_id: questionId }
    });
    await withWorkspace(req.workspaceId!, (client) => recordAction(client, req, {
      actionKey: "research_question.ask",
      resourceType: "research_question",
      resourceId: questionId,
      projectId: req.params.projectId,
      correlationId,
      status: "requested",
      metadata: { openwebui_user_id: req.openWebUiIdentity?.userId ?? null }
    }));
  } catch (error) {
    await withWorkspace(req.workspaceId!, async (client) => {
      await client.query("UPDATE research.research_questions SET status = 'failed' WHERE id = $1", [questionId]);
      await recordAction(client, req, {
        actionKey: "research_question.ask",
        resourceType: "research_question",
        resourceId: questionId,
        projectId: req.params.projectId,
        status: "failed"
      });
    }).catch(() => undefined);
    throw error;
  }
  res.status(202).json({ questionId, status: "queued" });
});

app.get("/v1/questions/:questionId", async (req, res) => {
  const result = await withWorkspace(req.workspaceId!, async (client) => {
    const [question] = await rows<Record<string, unknown>>(client,
      `SELECT id, project_id, question_text, asked_by, status, filters, openwebui_user_id,
              openwebui_chat_id, created_at, answered_at
       FROM research.research_questions WHERE id = $1`, [req.params.questionId]);
    if (!question) return null;
    const [answer] = await rows<Record<string, unknown>>(client,
      `SELECT id, answer_version, answer_text, model_ref, confidence, status, generated_for,
              openwebui_chat_id, created_at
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

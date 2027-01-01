import { ProductionWorkspaceConflict, productionBillingWorkspacePrefix, provisionProductionBillingWorkspace } from "./production-billing-workspace.js";
import { createHash, randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type { PoolClient } from "pg";
import { z, ZodError } from "zod";
import { authenticate, extractBearer, principalSubject, requireWorkspace } from "./auth.js";
import { config } from "./config.js";
import { pool, rows, withWorkspace } from "./db.js";
import { prepareQueryDefinition, validateGooglePlaySource } from "./extraction.js";
import { programInput, programSeeds, programQuery } from "./program-sources.js";
import { consumeFindingInvestigations, disconnectKafka, publishCommand } from "./kafka.js";
import {
  getOpenWebUiResearchQuestion,
  listOpenWebUiResearchQuestions,
  provisionOpenWebUiUser
} from "./openwebui.js";
import { openApiSpec } from "./openapi.js";
import {
  previewBillingWorkspaceBinding, previewBillingWorkspacePrefix,
  PreviewWorkspaceConflict, purgePreviewWorkspaceStorage, reconcilePreviewBillingWorkspace
} from "./preview-billing-workspace.js";
import { jsonbParameter } from "./sql.js";
import { resolveArtifactInvestigationTarget, type InvestigationTargetResolution } from "./investigation.js";
import { getWorkspaceStorageUsage, previewCleanupRule, resolveStorageEntitlement, STORAGE_ENTITLEMENTS } from "./storage.js";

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
app.get("/v1/storage/entitlement", async (req, res) => {
  const { claims, preview } = req.identity!;
  const hasWorkspace = !preview || (await accountWorkspaces(req)).length > 0;
  const entitlement = resolveStorageEntitlement(hasWorkspace ? claims : {}, preview);
  res.json({
    entitlement,
    requiredStorageRoles: STORAGE_ENTITLEMENTS.map((tier) => tier.role),
  });
});
app.use("/v1", (req, res, next) => {
  const entitlement = resolveStorageEntitlement(req.identity!.claims, req.identity!.preview);
  if (entitlement.entitlementStatus === "missing") {
    res.status(403).json({
      error: "storage_tier_membership_required",
      message: "A Research storage subscription group is required.",
      required_storage_roles: STORAGE_ENTITLEMENTS.map((tier) => tier.role),
    });
    return;
  }
  next();
});

function requestPrincipal(req: Request): string {
  if (!req.identity) throw Object.assign(new Error("authenticated_identity_required"), { statusCode: 401 });
  return principalSubject(req.identity);
}

function requestBearer(req: Request): string {
  const token = extractBearer(req.header("authorization"));
  if (!token) throw Object.assign(new Error("authenticated_identity_required"), { statusCode: 401 });
  return token;
}

function claimString(req: Request, key: string): string | null {
  const value = req.identity?.claims[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

app.post("/v1/workspaces", (req, res, next) => {
  if (req.identity!.preview) {
    res.status(403).json({ error: "preview_workspace_provisioned_by_billing" });
    return;
  }
  next();
});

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
     claimString(req, "preferred_username"), {
       authorized_party: claimString(req, "azp"),
       keycloak_subject: identity.keycloakSubject
     }]
  );
  let openWebUiUserId = result.rows[0]?.openwebui_user_id ?? null;
  const mutation = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
  if (mutation && config.OPENWEBUI_IDENTITY_ENABLED) {
    const subjectToken = extractBearer(req.header("authorization"));
    if (!subjectToken) throw Object.assign(new Error("authenticated_identity_required"), { statusCode: 401 });
    const provisioned = await provisionOpenWebUiUser(subjectToken);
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
  if (req.identity!.preview) {
    res.status(403).json({ error: "preview_workspace_managed_by_billing" });
    return;
  }
  const input = workspaceInput.parse(req.body);
  if (input.workspaceKey.startsWith(previewBillingWorkspacePrefix) ||
      input.workspaceKey.startsWith(productionBillingWorkspacePrefix)) {
    res.status(400).json({ error: "reserved_workspace_key" });
    return;
  }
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

async function workspaceAccessible(workspaceId: string, principal: string, preview: boolean): Promise<boolean> {
  return withWorkspace(workspaceId, async (client) => {
    const result = await client.query(
      `SELECT 1 FROM research.workspace_principals p
       JOIN research.workspaces w ON w.id = p.workspace_id
       WHERE p.workspace_id = $1 AND p.subject_type = 'user' AND p.subject_id = $2
         AND p.status = 'active' AND w.status = 'active'
         AND CASE WHEN $3::boolean THEN
           p.workspace_role = 'owner' AND w.workspace_key = $4 AND w.metadata->>'billing_preview_binding' = $5
         ELSE w.workspace_key <> $4 AND NOT (w.metadata ? 'billing_preview_binding') END`,
      [workspaceId, principal, preview, previewBillingWorkspacePrefix + workspaceId,
        previewBillingWorkspaceBinding(workspaceId, principal)]);
    return result.rowCount === 1;
  });
}

async function accountWorkspaces(req: Request) {
  const principal = requestPrincipal(req);
  const preview = req.identity!.preview;
  const result = await pool.query<{ id: string; workspace_key: string; workspace_role: string }>(
    `SELECT id, workspace_key, name, status, workspace_role, created_at, updated_at
     FROM research.list_principal_workspaces($1)
     WHERE (workspace_key = $2 || id::text) = $3`,
    [principal, previewBillingWorkspacePrefix, preview]
  );
  if (!preview) return result.rows;
  const candidates = result.rows.filter(row => row.workspace_role === "owner");
  const accessible = await Promise.all(candidates.map(row => workspaceAccessible(row.id, principal, true)));
  return candidates.filter((_row, index) => accessible[index]);
}

app.get("/v1/workspaces", async (req, res) => {
  res.json({ workspaces: await accountWorkspaces(req) });
});

app.use("/v1", requireWorkspace);
app.use("/v1", async (req: Request, res: Response, next: NextFunction) => {
  const allowed = await workspaceAccessible(req.workspaceId!, requestPrincipal(req), req.identity!.preview);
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
            (SELECT count(*)::int FROM research.observations o WHERE o.project_id = p.id) AS observation_count,
            (SELECT count(*)::int FROM research.findings f WHERE f.project_id = p.id AND f.status <> 'archived') AS finding_count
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
              (SELECT count(*)::int FROM research.observations o WHERE o.project_id = p.id) AS observation_count,
              (SELECT count(*)::int FROM research.findings f WHERE f.project_id = p.id AND f.status <> 'archived') AS finding_count
       FROM research.projects p WHERE p.id = $1`, [req.params.projectId]);
    return record;
  });
  if (!project) return res.status(404).json({ error: "project_not_found" });
  res.json({ project });
});

type ProjectDeletionImpact = {
  project_id: string;
  project_key: string;
  project_name: string;
  task_count: number;
  run_count: number;
  artifact_count: number;
  external_object_count: number;
  evidence_count: number;
  observation_count: number;
  finding_count: number;
  question_count: number;
  investigation_count: number;
  program_count: number;
  policy_rule_count: number;
};

async function requireWorkspaceAdministrator(client: PoolClient, req: Request): Promise<void> {
  const membership = await client.query<{ workspace_role: string }>(
    `SELECT workspace_role FROM research.workspace_principals
     WHERE workspace_id = $1 AND subject_type = 'user' AND subject_id = $2 AND status = 'active'`,
    [req.workspaceId, requestPrincipal(req)]
  );
  if (!['owner', 'administrator'].includes(membership.rows[0]?.workspace_role ?? '')) {
    throw Object.assign(new Error('workspace_administrator_required'), { statusCode: 403 });
  }
}

const cleanupRuleConditionsInput = z.object({
  olderThanDays: z.number().int().min(1).max(3650),
  sourceTypes: z.array(z.string().min(1).max(100)).max(25).default([]),
  storageProfiles: z.array(z.string().min(1).max(100)).max(10).default([]),
});

const cleanupRuleScheduleInput = z.object({
  cadence: z.enum(["daily", "weekly", "monthly"]),
  hourUtc: z.number().int().min(0).max(23).default(3),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  dayOfMonth: z.number().int().min(1).max(28).optional(),
});

const cleanupRuleInput = z.object({
  name: z.string().trim().min(2).max(120),
  projectId: z.string().uuid().nullable().optional(),
  schedule: cleanupRuleScheduleInput,
  conditions: cleanupRuleConditionsInput,
});

app.get("/v1/storage/usage", async (req, res) => {
  const usage = await withWorkspace(req.workspaceId!, (client) =>
    getWorkspaceStorageUsage(client, req.workspaceId!, requestPrincipal(req), req.identity!.claims,
      req.identity!.preview));
  res.json({
    usage,
    accounting: {
      basis: "logical-user-data",
      excludes: ["indexes", "caches", "replicas", "shared-platform-data"],
      externalObjectsComplete: usage.unmeteredExternalObjects === 0,
    },
  });
});

app.get("/v1/storage/cleanup-rules", async (req, res) => {
  const rules = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT id, workspace_id, project_id, name, status, schedule, conditions, actions,
            next_run_at, last_run_at, last_result, created_at, updated_at
     FROM research.storage_cleanup_rules
     WHERE workspace_id = $1
     ORDER BY created_at DESC`,
    [req.workspaceId],
  ));
  res.json({ rules });
});

app.post("/v1/storage/cleanup-rules", async (req, res) => {
  const input = cleanupRuleInput.parse(req.body);
  const rule = await withWorkspace(req.workspaceId!, async (client) => {
    await requireWorkspaceAdministrator(client, req);
    if (input.projectId) {
      const project = await client.query(
        `SELECT 1 FROM research.projects WHERE id = $1 AND workspace_id = $2`,
        [input.projectId, req.workspaceId],
      );
      if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    }
    const [created] = await rows<Record<string, unknown>>(client,
      `INSERT INTO research.storage_cleanup_rules
        (workspace_id, project_id, name, status, schedule, conditions, actions, created_by, updated_by)
       VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$7)
       RETURNING id, workspace_id, project_id, name, status, schedule, conditions, actions,
         next_run_at, last_run_at, last_result, created_at, updated_at`,
      [req.workspaceId, input.projectId ?? null, input.name, jsonbParameter(input.schedule),
       jsonbParameter(input.conditions), jsonbParameter({ deleteArtifacts: true, cascadeDerivedData: true }),
       requestPrincipal(req)],
    );
    await recordAction(client, req, {
      actionKey: "storage.cleanup-rule.create",
      resourceType: "storage-cleanup-rule",
      resourceId: String(created?.id ?? ""),
      projectId: input.projectId ?? undefined,
      metadata: { status: "draft", execution_enabled: false },
    });
    return created;
  });
  res.status(201).json({ rule, executionEnabled: false });
});

app.get("/v1/storage/cleanup-rules/:ruleId/preview", async (req, res) => {
  const preview = await withWorkspace(req.workspaceId!, async (client) => {
    const result = await client.query<{
      project_id: string | null;
      conditions: unknown;
    }>(
      `SELECT project_id, conditions
       FROM research.storage_cleanup_rules
       WHERE id = $1 AND workspace_id = $2`,
      [req.params.ruleId, req.workspaceId],
    );
    const rule = result.rows[0];
    if (!rule) throw Object.assign(new Error("storage_cleanup_rule_not_found"), { statusCode: 404 });
    return previewCleanupRule(client, {
      workspaceId: req.workspaceId!,
      projectId: rule.project_id,
      conditions: cleanupRuleConditionsInput.parse(rule.conditions),
    });
  });
  res.json({ preview, executionEnabled: false });
});

async function projectDeletionImpact(client: PoolClient, projectId: string, lock = false): Promise<ProjectDeletionImpact> {
  const result = await client.query<ProjectDeletionImpact>(
    `SELECT p.id AS project_id, p.project_key, p.name AS project_name,
       (SELECT count(*)::int FROM research.collection_specs cs WHERE cs.project_id = p.id) AS task_count,
       (SELECT count(*)::int FROM research.collection_runs cr WHERE cr.project_id = p.id) AS run_count,
       (SELECT count(*)::int FROM research.artifacts a WHERE a.project_id = p.id) AS artifact_count,
       (SELECT count(*)::int FROM research.artifacts a WHERE a.project_id = p.id AND a.object_uri IS NOT NULL) AS external_object_count,
       (SELECT count(*)::int FROM research.evidence_items ei WHERE ei.project_id = p.id) AS evidence_count,
       (SELECT count(*)::int FROM research.observations o WHERE o.project_id = p.id) AS observation_count,
       (SELECT count(*)::int FROM research.findings f WHERE f.project_id = p.id) AS finding_count,
       (SELECT count(*)::int FROM research.research_questions rq WHERE rq.project_id = p.id) AS question_count,
       (SELECT count(*)::int FROM research.investigations i WHERE i.project_id = p.id) AS investigation_count,
       (SELECT count(*)::int FROM research.research_programs rp WHERE rp.project_id = p.id) AS program_count,
       (SELECT count(*)::int FROM research.project_policy_rules pr WHERE pr.project_id = p.id AND pr.status <> 'deleted') AS policy_rule_count
     FROM research.projects p WHERE p.id = $1${lock ? ' FOR UPDATE' : ''}`,
    [projectId]
  );
  const impact = result.rows[0];
  if (!impact) throw Object.assign(new Error('project_not_found'), { statusCode: 404 });
  return impact;
}

app.get("/v1/projects/:projectId/deletion-impact", async (req, res) => {
  const impact = await withWorkspace(req.workspaceId!, async (client) => {
    await requireWorkspaceAdministrator(client, req);
    return projectDeletionImpact(client, req.params.projectId);
  });
  res.json({ impact, externalObjectsRetained: true });
});

const deleteProjectInput = z.object({ confirmation: z.string().min(1).max(160) });

app.delete("/v1/projects/:projectId", async (req, res) => {
  const input = deleteProjectInput.parse(req.body);
  const result = await withWorkspace(req.workspaceId!, async (client) => {
    await requireWorkspaceAdministrator(client, req);
    const impact = await projectDeletionImpact(client, req.params.projectId, true);
    if (input.confirmation !== impact.project_name) {
      throw Object.assign(new Error('project_name_confirmation_mismatch'), { statusCode: 409 });
    }
    const sourceConnections = await client.query<{ source_connection_id: string }>(
      `SELECT DISTINCT source_connection_id FROM research.collection_specs WHERE project_id = $1`,
      [req.params.projectId]
    );
    await recordAction(client, req, {
      actionKey: 'project.delete',
      resourceType: 'project',
      resourceId: impact.project_id,
      status: 'succeeded',
      metadata: { project_key: impact.project_key, project_name: impact.project_name, impact, external_objects_retained: true }
    });
    await client.query('DELETE FROM research.projects WHERE id = $1', [impact.project_id]);
    const connectionIds = sourceConnections.rows.map((row) => row.source_connection_id);
    const removedConnections = connectionIds.length === 0 ? 0 : (await client.query(
      `DELETE FROM research.source_connections sc
       WHERE sc.id = ANY($1::uuid[])
         AND NOT EXISTS (SELECT 1 FROM research.collection_specs cs WHERE cs.source_connection_id = sc.id)
         AND NOT EXISTS (SELECT 1 FROM research.artifacts a WHERE a.source_connection_id = sc.id)`,
      [connectionIds]
    )).rowCount ?? 0;
    return { impact, removedConnections };
  });
  res.json({
    deletedProjectId: result.impact.project_id,
    impact: result.impact,
    externalObjectsRetained: true,
    orphanedSourceConnectionsRemoved: result.removedConnections
  });
});

const policyRuleConditions = z.object({
  minimum_complaints: z.number().int().min(0).max(10000).default(0),
  minimum_feature_requests: z.number().int().min(0).max(10000).default(0),
  minimum_strengths: z.number().int().min(0).max(10000).default(0),
  minimum_distinct_sources: z.number().int().min(0).max(10000).default(0),
  minimum_rating_count: z.number().int().min(0).max(100000000).default(0),
  maximum_rating: z.number().min(0).max(5).nullable().default(null),
  minimum_engagement_score: z.number().min(0).max(100000000).default(0),
  source_types: z.array(z.string().min(1).max(100)).max(50).default([])
});

const policyRuleActions = z.object({
  base_score: z.number().min(0).max(100).default(0),
  complaint_weight: z.number().min(0).max(100).default(0),
  feature_request_weight: z.number().min(0).max(100).default(0),
  source_weight: z.number().min(0).max(100).default(0),
  strength_weight: z.number().min(-100).max(100).default(0),
  maximum_score_contribution: z.number().min(0).max(100).default(100),
  priority: z.number().int().min(0).max(1000).default(100),
  revisit_hours: z.number().int().min(1).max(8760).default(168),
  minimum_confidence: z.number().min(0).max(1).nullable().default(null),
  use_ai_summary: z.boolean().nullable().default(null),
  promote_immediately: z.boolean().default(false),
  reason: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/)
});

const policyRuleCreateInput = z.object({
  ruleKey: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(2).max(160),
  description: z.string().max(2000).optional(),
  decisionPoint: z.string().min(2).max(100).default("artifact-processing"),
  status: z.enum(["active", "disabled"]).default("active"),
  sortOrder: z.number().int().min(0).max(10000).default(100),
  conditions: policyRuleConditions,
  actions: policyRuleActions
});

const policyRuleUpdateInput = z.object({
  expectedVersion: z.number().int().positive(),
  name: z.string().min(2).max(160).optional(),
  description: z.string().max(2000).nullable().optional(),
  decisionPoint: z.string().min(2).max(100).optional(),
  status: z.enum(["active", "disabled"]).optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
  conditions: policyRuleConditions.optional(),
  actions: policyRuleActions.optional()
});

async function recordPolicyRuleVersion(client: PoolClient, ruleId: string, actor: string, changeKind: "created" | "updated" | "deleted"): Promise<void> {
  await client.query(
    `INSERT INTO research.project_policy_rule_versions
      (rule_id, workspace_id, project_id, rule_key, version, name, description,
       decision_point, status, sort_order, conditions, actions, changed_by, change_kind)
     SELECT id, workspace_id, project_id, rule_key, version, name, description,
       decision_point, status, sort_order, conditions, actions, $2, $3
     FROM research.project_policy_rules WHERE id = $1`,
    [ruleId, actor, changeKind]
  );
}

app.get("/v1/projects/:projectId/policy-rules", async (req, res) => {
  const rules = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT id, rule_key, name, description, decision_point, status, sort_order,
            conditions, actions, version, created_by, updated_by, created_at, updated_at
     FROM research.project_policy_rules
     WHERE project_id = $1 AND status <> 'deleted'
     ORDER BY sort_order, rule_key`, [req.params.projectId]));
  res.json({ rules });
});

app.get("/v1/projects/:projectId/policy-rules/:ruleId/versions", async (req, res) => {
  const versions = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT version, rule_key, name, description, decision_point, status, sort_order,
            conditions, actions, changed_by, change_kind, created_at
     FROM research.project_policy_rule_versions
     WHERE project_id = $1 AND rule_id = $2 ORDER BY version DESC`,
    [req.params.projectId, req.params.ruleId]));
  res.json({ versions });
});

app.post("/v1/projects/:projectId/policy-rules", async (req, res) => {
  const input = policyRuleCreateInput.parse(req.body);
  const rule = await withWorkspace(req.workspaceId!, async (client) => {
    await requireWorkspaceAdministrator(client, req);
    const project = await client.query("SELECT id FROM research.projects WHERE id = $1", [req.params.projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    const result = await client.query(
      `INSERT INTO research.project_policy_rules
        (workspace_id, project_id, rule_key, name, description, decision_point,
         status, sort_order, conditions, actions, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)
       RETURNING *`,
      [req.workspaceId, req.params.projectId, input.ruleKey, input.name, input.description ?? null,
       input.decisionPoint, input.status, input.sortOrder, input.conditions, input.actions, requestPrincipal(req)]
    );
    const created = result.rows[0]!;
    await recordPolicyRuleVersion(client, String(created.id), requestPrincipal(req), "created");
    await recordAction(client, req, {
      actionKey: "policy_rule.create", resourceType: "project_policy_rule",
      resourceId: String(created.id), projectId: req.params.projectId,
      metadata: { rule_key: input.ruleKey, version: 1 }
    });
    return created;
  });
  res.status(201).json({ rule });
});

app.patch("/v1/projects/:projectId/policy-rules/:ruleId", async (req, res) => {
  const input = policyRuleUpdateInput.parse(req.body);
  const rule = await withWorkspace(req.workspaceId!, async (client) => {
    await requireWorkspaceAdministrator(client, req);
    const result = await client.query(
      `UPDATE research.project_policy_rules SET
         name = COALESCE($4, name),
         description = CASE WHEN $5 THEN $6 ELSE description END,
         decision_point = COALESCE($7, decision_point),
         status = COALESCE($8, status),
         sort_order = COALESCE($9, sort_order),
         conditions = COALESCE($10, conditions),
         actions = COALESCE($11, actions),
         version = version + 1,
         updated_by = $12,
         updated_at = now()
       WHERE id = $1 AND project_id = $2 AND version = $3 AND status <> 'deleted'
       RETURNING *`,
      [req.params.ruleId, req.params.projectId, input.expectedVersion, input.name ?? null,
       input.description !== undefined, input.description ?? null, input.decisionPoint ?? null,
       input.status ?? null, input.sortOrder ?? null, input.conditions ?? null, input.actions ?? null,
       requestPrincipal(req)]
    );
    const updated = result.rows[0];
    if (!updated) throw Object.assign(new Error("policy_rule_version_conflict"), { statusCode: 409 });
    await recordPolicyRuleVersion(client, String(updated.id), requestPrincipal(req), "updated");
    await recordAction(client, req, {
      actionKey: "policy_rule.update", resourceType: "project_policy_rule",
      resourceId: String(updated.id), projectId: req.params.projectId,
      metadata: { rule_key: updated.rule_key, version: updated.version, changed_fields: Object.keys(input).filter((key) => key !== "expectedVersion") }
    });
    return updated;
  });
  res.json({ rule });
});

app.delete("/v1/projects/:projectId/policy-rules/:ruleId", async (req, res) => {
  const input = z.object({ expectedVersion: z.number().int().positive() }).parse(req.body);
  const rule = await withWorkspace(req.workspaceId!, async (client) => {
    await requireWorkspaceAdministrator(client, req);
    const result = await client.query(
      `UPDATE research.project_policy_rules SET status = 'deleted', version = version + 1,
         updated_by = $4, updated_at = now()
       WHERE id = $1 AND project_id = $2 AND version = $3 AND status <> 'deleted'
       RETURNING *`,
      [req.params.ruleId, req.params.projectId, input.expectedVersion, requestPrincipal(req)]
    );
    const deleted = result.rows[0];
    if (!deleted) throw Object.assign(new Error("policy_rule_version_conflict"), { statusCode: 409 });
    await recordPolicyRuleVersion(client, String(deleted.id), requestPrincipal(req), "deleted");
    await recordAction(client, req, {
      actionKey: "policy_rule.delete", resourceType: "project_policy_rule",
      resourceId: String(deleted.id), projectId: req.params.projectId,
      metadata: { rule_key: deleted.rule_key, version: deleted.version }
    });
    return deleted;
  });
  res.json({ deletedRuleId: rule.id, version: rule.version });
});

app.post("/v1/projects/:projectId/policy-re-evaluations", async (req, res) => {
  const input = z.object({ limit: z.number().int().min(1).max(5000).default(5000) }).parse(req.body ?? {});
  const actorPrincipalId = requestPrincipal(req);
  const batchId = randomUUID();
  const artifactIds = await withWorkspace(req.workspaceId!, async (client) => {
    await requireWorkspaceAdministrator(client, req);
    const project = await client.query("SELECT id FROM research.projects WHERE id = $1", [req.params.projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    const result = await client.query<{ id: string }>(
      `SELECT DISTINCT a.id
       FROM research.artifacts a
       JOIN research.artifact_analyses aa ON aa.artifact_id = a.id
       WHERE a.project_id = $1 AND a.deleted_at IS NULL
       ORDER BY a.id LIMIT $2`, [req.params.projectId, input.limit]
    );
    await recordAction(client, req, {
      actionKey: "project_policy.reevaluate", resourceType: "policy_reevaluation",
      resourceId: batchId, projectId: req.params.projectId, status: "requested",
      metadata: { artifact_count: result.rowCount, recollection: false }
    });
    return result.rows.map((row) => row.id);
  });
  const queueErrors: string[] = [];
  for (let offset = 0; offset < artifactIds.length; offset += 25) {
    const chunk = artifactIds.slice(offset, offset + 25);
    const results = await Promise.allSettled(chunk.map((artifactId) => publishCommand({
      topic: "research.artifact.ingested.v1",
      eventType: "research.policy.reevaluation.requested",
      workspaceId: req.workspaceId!,
      projectId: req.params.projectId,
      actorPrincipalId,
      idempotencyKey: `policy-reevaluation:${batchId}:${artifactId}`,
      payload: { artifact_id: artifactId, reevaluation_batch_id: batchId, recollect: false }
    })));
    results.forEach((result, index) => {
      if (result.status === "rejected") queueErrors.push(`${chunk[index]}: ${result.reason instanceof Error ? result.reason.message : "queue failed"}`);
    });
  }
  res.status(202).json({ batchId, artifactsQueued: artifactIds.length - queueErrors.length, queueErrors });
});

app.get("/v1/source-types", async (req, res) => {
  const sourceTypes = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT source_type_key, category, name, auth_type, enabled_by_default, capabilities, policy,
            source_type_key IN ('manual-note','public-web','public-api','public-video','rss-atom','apple-app-store','google-play','hacker-news') AS connector_available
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

async function resolveInvestigationTarget(
  client: PoolClient,
  projectId: string,
  input: { targetKind: string; targetId?: string; targetName: string }
): Promise<InvestigationTargetResolution> {
  if (input.targetKind !== "artifact" || !input.targetId) {
    return { searchText: input.targetName, context: { analysis_source: "submitted-target" } };
  }
  const result = await client.query(
    `SELECT a.id AS artifact_id, a.title, analysis.summary_text, analysis.result AS analysis_result
     FROM research.artifacts a
     LEFT JOIN LATERAL (
       SELECT aa.summary_text, aa.result
       FROM research.artifact_analyses aa
       WHERE aa.artifact_id = a.id
       ORDER BY aa.created_at DESC LIMIT 1
     ) analysis ON true
     WHERE a.id = $1 AND a.project_id = $2 AND a.deleted_at IS NULL`,
    [input.targetId, projectId]
  );
  if (result.rowCount !== 1) throw Object.assign(new Error("investigation_artifact_not_found"), { statusCode: 404 });
  return resolveArtifactInvestigationTarget(result.rows[0] as {
    artifact_id: string;
    title: string | null;
    summary_text: string | null;
    analysis_result: unknown;
  });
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

async function createInvestigation(
  input: z.infer<typeof investigationInput>,
  scope: { workspaceId: string; projectId: string; actorPrincipalId: string; investigationId?: string },
  audit: (client: PoolClient, data: Parameters<typeof recordAction>[2]) => Promise<void>,
  seed?: { query: string; evidenceIds: string[] },
  heartbeat: () => Promise<void> = async () => {},
) {
  const { workspaceId, projectId, actorPrincipalId, investigationId = randomUUID() } = scope;
  const idempotencyKey = seed ? `finding-workflow:${investigationId}` : `manual:${investigationId}`;
  const suffix = investigationId.replace(/-/g, "").slice(0, 10);
  const created = await withWorkspace(workspaceId, async (client) => {
    if (seed) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [idempotencyKey]);
    const existing = seed && await client.query(
      `SELECT id FROM research.investigations WHERE id=$1 AND workspace_id=$2 AND project_id=$3 AND idempotency_key=$4`,
      [investigationId, workspaceId, projectId, idempotencyKey],
    );
    if (existing && existing.rowCount) return rows<{ stepId: string; collectionSpecId: string; name: string }>(client,
      `SELECT s.id AS "stepId", cs.id AS "collectionSpecId", cs.name
       FROM research.investigation_steps s
       JOIN research.investigation_task_links l ON l.investigation_step_id=s.id
       JOIN research.collection_specs cs ON cs.id=l.collection_spec_id
       WHERE s.investigation_id=$1 AND s.status IN ('planned','queued') ORDER BY s.step_order`,
      [investigationId],
    );
    const project = await client.query("SELECT id FROM research.projects WHERE id = $1", [projectId]);
    if (project.rowCount !== 1) throw Object.assign(new Error("project_not_found"), { statusCode: 404 });
    const recipeResult = await client.query(
      `SELECT recipe_key, version, definition, target_kinds
       FROM research.investigation_recipes
       WHERE recipe_key = $1 AND version = $2 AND status = 'active'`,
      [input.recipeKey, input.recipeVersion]);
    if (recipeResult.rowCount !== 1) throw Object.assign(new Error("investigation_recipe_not_found"), { statusCode: 404 });
    const recipe = recipeResult.rows[0] as { recipe_key: string; version: string; definition: { steps?: InvestigationRecipeStep[] }; target_kinds: string[] };
    if (!recipe.target_kinds.includes(input.targetKind)) throw Object.assign(new Error("target_kind_not_supported_by_recipe"), { statusCode: 400 });
    const resolvedTarget = seed
      ? { searchText: seed.query, context: {
        analysis_source: "finding-workflow-search", evidence_item_ids: seed.evidenceIds, finding_workflow_run_id: investigationId,
      } }
      : await resolveInvestigationTarget(client, projectId, input);
    const investigationContext = { ...input.context, ...resolvedTarget.context };
    let depth = 0;
    if (input.parentInvestigationId) {
      const parent = await client.query(
        "SELECT depth, max_depth FROM research.investigations WHERE id = $1 AND project_id = $2",
        [input.parentInvestigationId, projectId]);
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
      [investigationId, workspaceId, projectId, recipe.recipe_key, recipe.version,
       input.parentInvestigationId ?? null, input.targetKind, input.targetId ?? null,
       input.targetName, input.targetUri ?? null, input.runNow ? "running" : "planned",
       depth, input.maxDepth, investigationContext, actorPrincipalId, idempotencyKey]);
    const spawned: Array<{ stepId: string; collectionSpecId: string; name: string }> = [];
    for (const [index, step] of steps.entries()) {
      const stepId = randomUUID();
      const stepKey = safeKey(step.step_key);
      const connectionKey = `inv-${suffix}-${stepKey}`.slice(0, 63);
      const queryKey = `inv-${suffix}-${stepKey}`.slice(0, 63);
      const queryDefinition = prepareQueryDefinition(step.source_type_key, {
        ...(step.query_definition ?? {}),
        target_name: resolvedTarget.searchText,
        display_target_name: input.targetName,
        target_uri: input.targetUri,
        target_kind: input.targetKind,
        target_id: input.targetId,
        investigation_id: investigationId,
        investigation_context: resolvedTarget.context,
        country: "us",
        limit: 20,
        review_limit: 25
      });
      const connection = await client.query(
        `INSERT INTO research.source_connections
          (workspace_id, source_type_key, connection_key, name, status, configuration, created_by)
         VALUES ($1,$2,$3,$4,'configured',$5,$6) RETURNING id`,
        [workspaceId, step.source_type_key, connectionKey, `${step.name}: ${input.targetName}`,
         input.targetUri ? { url: input.targetUri } : {}, actorPrincipalId]);
      const query = await client.query(
        `INSERT INTO research.search_queries
          (project_id, query_key, name, query_text, query_definition, created_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [projectId, queryKey, `${step.name}: ${input.targetName}`, resolvedTarget.searchText, queryDefinition, actorPrincipalId]);
      const spec = await client.query(
        `INSERT INTO research.collection_specs
          (project_id, source_connection_id, search_query_id, spec_key, name,
           schedule_type, schedule_expression, schedule_timezone, next_run_at, created_by)
         VALUES ($1,$2,$3,$4,$5,'manual',NULL,'UTC',NULL,$6) RETURNING id, name`,
        [projectId, connection.rows[0]!.id, query.rows[0]!.id, queryKey,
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
    await audit(client, {
      actionKey: "investigation.create",
      resourceType: "investigation",
      resourceId: investigationId,
      projectId: projectId,
      status: input.runNow ? "requested" : "succeeded",
      metadata: { recipe_key: input.recipeKey, target_kind: input.targetKind, task_count: spawned.length,
        analysis_source: resolvedTarget.context.analysis_source ?? "submitted-target" }
    });
    return spawned;
  });

  const queueErrors: string[] = [];
  if (input.runNow) {
    for (const task of created) {
      try {
        await heartbeat();
        await publishCommand({
          topic: "research.collection.commands.v1",
          eventType: "research.collection.requested",
          workspaceId: workspaceId,
          projectId: projectId,
          actorPrincipalId,
          idempotencyKey: `investigation:${investigationId}:${task.collectionSpecId}`,
          payload: {
            collection_spec_id: task.collectionSpecId,
            investigation_id: investigationId,
            investigation_step_id: task.stepId,
            requested_by: actorPrincipalId
          }
        });
      } catch (error) {
        queueErrors.push(`${task.name}: ${error instanceof Error ? error.message : "queue failed"}`);
      }
    }
  }
  if (queueErrors.length > 0) {
    await withWorkspace(workspaceId, (client) => client.query(
      `UPDATE research.investigations SET status = 'partial', context = context || $2::jsonb, updated_at = now()
       WHERE id = $1`, [investigationId, JSON.stringify({ queue_errors: queueErrors })]));
  }
  return { investigationId, status: queueErrors.length > 0 ? "partial" : input.runNow ? "running" : "planned", tasks: created, queueErrors };
}

app.post("/v1/projects/:projectId/investigations", async (req, res) => {
  const result = await createInvestigation(investigationInput.parse(req.body), {
    workspaceId: req.workspaceId!, projectId: req.params.projectId, actorPrincipalId: requestPrincipal(req),
  }, (client, data) => recordAction(client, req, data));
  res.status(201).json(result);
});

const findingInvestigationEvent = z.object({
  event_type: z.literal("research.investigation.requested"),
  workspace_id: z.uuid(),
  project_id: z.uuid(),
  actor_principal_id: z.string().regex(/^google:[A-Za-z0-9_-]{1,128}$/),
  payload: z.strictObject({ run_id: z.uuid(), release_channel: z.enum(["preview", "production"]) }),
});
const investigationSeed = z.object({
  investigationQuery: z.string().trim().min(2).max(300),
  evidenceIds: z.array(z.uuid()).min(1).max(12),
});
const findingRecipe = z.strictObject({ key: z.enum(["generic-landscape", "product-landscape"]), version: z.literal("1.0.0") });

async function processFindingInvestigation(command: unknown, heartbeat: () => Promise<void>) {
  const parsed = findingInvestigationEvent.safeParse(command);
  if (!parsed.success) return;
  const { workspace_id: workspaceId, project_id: projectId, actor_principal_id: actorPrincipalId,
    payload: { run_id: runId, release_channel: channel } } = parsed.data;
  if (!await workspaceAccessible(workspaceId, actorPrincipalId, channel === "preview")) return;
  const entry = await withWorkspace(workspaceId, async (client) => {
    const { rows: [row] } = await client.query(
      `SELECT r.finding_id, f.title, r.search_result, r.definition->'steps'->1->'recipe' AS recipe
       FROM research.finding_workflow_runs r
       JOIN research.finding_workflows w ON w.id=r.workflow_id AND w.workspace_id=r.workspace_id
         AND w.project_id=r.project_id AND w.release_channel=r.release_channel
       JOIN research.findings f ON f.id=r.finding_id AND f.workspace_id=r.workspace_id AND f.project_id=r.project_id
       JOIN research.projects p ON p.id=r.project_id AND p.workspace_id=r.workspace_id AND p.status='active'
       WHERE r.id=$1 AND r.workspace_id=$2 AND r.project_id=$3 AND r.release_channel=$4
         AND r.status='investigating' AND w.principal_id=$5 AND f.status<>'archived'`,
      [runId, workspaceId, projectId, channel, actorPrincipalId],
    );
    if (!row) return null;
    const seed = investigationSeed.safeParse(row.search_result);
    const recipe = findingRecipe.safeParse(row.recipe);
    if (!seed.success || !recipe.success) return null;
    const evidence = [...new Set(seed.data.evidenceIds)];
    const checked = await client.query(
      `SELECT e.id FROM research.evidence_items e JOIN research.artifacts a ON a.id=e.artifact_id AND a.project_id=e.project_id
       WHERE e.workspace_id=$1 AND e.project_id=$2 AND e.id=ANY($3::uuid[]) AND a.deleted_at IS NULL`,
      [workspaceId, projectId, evidence],
    );
    if (checked.rowCount !== evidence.length) return null;
    return { findingId: row.finding_id as string, title: row.title as string,
      seed: { query: seed.data.investigationQuery, evidenceIds: evidence }, recipe: recipe.data };
  });
  if (!entry) return;
  const targetName = entry.title.trim().slice(0, 300);
  await createInvestigation(investigationInput.parse({
    recipeKey: entry.recipe.key, recipeVersion: entry.recipe.version,
    targetKind: "finding", targetId: entry.findingId, targetName: targetName.length >= 2 ? targetName : "Saved finding",
    context: { seed_evidence_ids: entry.seed.evidenceIds }, runNow: true,
  }), { workspaceId, projectId, actorPrincipalId, investigationId: runId }, async (client, data) => {
    await client.query(
      `INSERT INTO research.action_audit
        (workspace_id,project_id,actor_principal_id,action_key,resource_type,resource_id,correlation_id,status,metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [workspaceId, projectId, actorPrincipalId, data.actionKey, data.resourceType, data.resourceId, runId, data.status, data.metadata],
    );
  }, entry.seed, heartbeat);
}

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
       input.description ?? null, status, jsonbParameter(input.seedTerms), jsonbParameter(input.seedUrls),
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
         { follow_links: input.followLinks, max_depth: input.maxDepth, max_links_per_page: input.maxLinksPerPage, ...(input.market ? {market:input.market} : {}), ...(sourceTypeKey === "google-play" ? {categories: input.googlePlayCategories} : {}) }]);
      const seeds = programSeeds(input, sourceTypeKey);
      for (const [seedIndex, seedValue] of seeds.entries()) {
        const taskSuffix = `${sourceTypeKey}-${seedIndex}-${programId.replace(/-/g, "").slice(0, 8)}`;
        const taskKey = safeKey(taskSuffix).slice(0, 63);
        const connection = await client.query(
          `INSERT INTO research.source_connections
            (workspace_id, source_type_key, connection_key, name, status, configuration, created_by)
           VALUES ($1,$2,$3,$4,'configured',$5,$6) RETURNING id`,
          [req.workspaceId, sourceTypeKey, taskKey, `${input.name}: ${seedValue}`,
           sourceTypeKey === "google-play" ? {provider:"public-storefront"} :
            { program_id: programId, program_source_id: sourceId, url: sourceTypeKey === "public-web" ? seedValue : undefined },
           actorPrincipalId]);
        const query = await client.query(
          `INSERT INTO research.search_queries
            (project_id, query_key, name, query_text, query_definition, created_by)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [req.params.projectId, taskKey, `${sourceTypeKey}: ${seedValue}`, seedValue,
           programQuery(input, sourceTypeKey, seedValue, programId, sourceId),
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
          [programId, sourceId, spec.rows[0]!.id, sourceTypeKey === "public-web" ? "url" : sourceTypeKey === "google-play" ? "category" : "term", seedValue]);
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
  const limit = z.coerce.number().int().min(1).max(100).default(10).parse(req.query.limit);
  const offset = z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const result = await withWorkspace(req.workspaceId!, async (client) => {
    const [summary] = await rows<{ total: number; pending: number; indexed: number; failed: number }>(client,
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status IN ('discovered','queued','retry'))::int AS pending,
              count(*) FILTER (WHERE status IN ('fetched','indexed'))::int AS indexed,
              count(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM research.discovery_frontier
       WHERE project_id = $1 AND program_id = $2`,
      [req.params.projectId, req.params.programId]);
    const frontier = await rows(client,
      `SELECT id, parent_frontier_id, canonical_url, depth, priority, status, attempts,
              last_http_status, last_content_sha256, last_fetched_at, next_fetch_at,
              discovered_from, metadata, error_summary, created_at, updated_at
       FROM research.discovery_frontier
       WHERE project_id = $1 AND program_id = $2
       ORDER BY priority DESC, next_fetch_at, created_at DESC, id
       LIMIT $3 OFFSET $4`,
      [req.params.projectId, req.params.programId, limit + 1, offset]);
    return { summary: summary ?? { total: 0, pending: 0, indexed: 0, failed: 0 }, frontier };
  });
  res.json({
    frontier: result.frontier.slice(0, limit),
    summary: result.summary,
    pagination: { limit, offset, hasMore: result.frontier.length > limit, total: result.summary.total }
  });
});

const flatCredentialRef = z.string().regex(/^secret\/(?:research-api|research-source)-[A-Za-z0-9_-]+$/, "credential reference must use a flat secret/research-api-<name> or secret/research-source-<name> path");
const sourceAuthenticationInput = z.object({
  type: z.enum(["none", "bearer", "api-key", "basic", "oauth2-client-credentials"]),
  api_key_name: z.string().max(160).optional(),
  api_key_location: z.enum(["header", "query"]).optional(),
  username: z.string().max(500).optional(),
  token_url: z.string().url().refine((value) => value.startsWith("https://") || value.startsWith("http://"), "token URL must use HTTP or HTTPS").optional(),
  client_id: z.string().max(500).optional(),
  scopes: z.string().max(2000).optional(),
  audience: z.string().max(2000).optional()
}).default({ type: "none" });
const publicApiConfigurationInput = z.object({
  endpoint: z.string().url().refine((value) => value.startsWith("https://") || value.startsWith("http://"), "endpoint must use HTTP or HTTPS"),
  protocol: z.enum(["rest", "graphql"]),
  response_format: z.enum(["auto", "json", "xml", "text"]).default("auto"),
  method: z.enum(["GET", "POST", "PUT", "PATCH"]),
  headers: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  query_parameters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  auth: sourceAuthenticationInput,
  pagination: z.object({
    type: z.enum(["none", "page", "offset", "cursor"]),
    page_parameter: z.string().max(160).optional(),
    page_size_parameter: z.string().max(160).optional(),
    cursor_parameter: z.string().max(160).optional(),
    next_cursor_path: z.string().max(500).optional(),
    page_size: z.number().int().min(1).max(500),
    max_pages: z.number().int().min(1).max(20)
  }),
  rate_limit: z.object({ delay_ms: z.number().int().min(0).max(10000) })
}).passthrough();
const publicApiQueryDefinitionInput = z.object({
  request_body: z.record(z.string(), z.unknown()).default({}),
  graphql_query: z.string().max(8000).default(""),
  variables: z.record(z.string(), z.unknown()).default({}),
  response: z.object({
    records_path: z.string().max(500).default(""), id_path: z.string().max(500).default(""),
    title_path: z.string().max(500).default(""), url_path: z.string().max(500).default(""),
    content_path: z.string().max(500).default(""), published_at_path: z.string().max(500).default("")
  }),
  response_schema: z.record(z.string(), z.unknown()).default({})
}).passthrough();

const publicWebConfigurationInput = z.object({
  url: z.string().url().refine((value) => value.startsWith("https://") || value.startsWith("http://")),
  headers: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  auth: sourceAuthenticationInput
}).passthrough();
const publicWebQueryDefinitionInput = z.object({
  urls: z.array(z.string().url()).min(1).max(50)
}).passthrough();
const publicVideoConfigurationInput = z.object({
  video_url: z.string().url().refine((value) => value.startsWith("https://") || value.startsWith("http://")),
  transcript_mode: z.enum(["provided", "transcript-url", "transcription-api", "openwebui"]),
  transcript_endpoint: z.string().url().refine((value) => value.startsWith("https://") || value.startsWith("http://")).optional(),
  headers: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  auth: sourceAuthenticationInput
}).passthrough();
const publicVideoQueryDefinitionInput = z.object({
  title: z.string().max(500).optional(),
  transcript: z.string().max(2_000_000).optional(),
  transcript_url: z.string().url().refine((value) => value.startsWith("https://") || value.startsWith("http://")).optional(),
  transcript_response_format: z.enum(["auto", "json", "xml", "text"]).default("auto"),
  transcript_text_path: z.string().max(500).default("text"),
  language: z.string().max(80).optional()
}).passthrough();

function validateSourceAuthentication(configuration: { headers: Record<string, string | number | boolean>; auth: z.infer<typeof sourceAuthenticationInput> }, credentialRef: string | null | undefined): void {
  const forbidden = Object.keys(configuration.headers).find((key) => ["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key"].includes(key.toLowerCase()));
  if (forbidden) throw Object.assign(new Error(`${forbidden} must be supplied through Vault-backed authentication`), { statusCode: 400 });
  if (configuration.auth.type === "none" && credentialRef) throw Object.assign(new Error("credential_reference_requires_authentication"), { statusCode: 400 });
  if (configuration.auth.type !== "none") {
    flatCredentialRef.parse(credentialRef);
    if (configuration.auth.type === "api-key" && !configuration.auth.api_key_name?.trim()) throw Object.assign(new Error("api_key_name_required"), { statusCode: 400 });
    if (configuration.auth.type === "basic" && !configuration.auth.username?.trim()) throw Object.assign(new Error("basic_username_required"), { statusCode: 400 });
    if (configuration.auth.type === "oauth2-client-credentials" && (!configuration.auth.token_url || !configuration.auth.client_id?.trim())) throw Object.assign(new Error("oauth_token_url_and_client_id_required"), { statusCode: 400 });
  }
}

function validatePublicApiSource(configuration: Record<string, unknown>, queryDefinition: Record<string, unknown>, credentialRef: string | null | undefined): void {
  const parsed = publicApiConfigurationInput.parse(configuration);
  const definition = publicApiQueryDefinitionInput.parse(queryDefinition);
  if (parsed.protocol === "graphql" && !definition.graphql_query.trim()) throw Object.assign(new Error("graphql_query_required"), { statusCode: 400 });
  if (parsed.protocol === "graphql" && parsed.response_format !== "auto" && parsed.response_format !== "json") throw Object.assign(new Error("graphql_response_format_must_be_json"), { statusCode: 400 });
  validateSourceAuthentication(parsed, credentialRef);
}

function validatePublicWebSource(configuration: Record<string, unknown>, queryDefinition: Record<string, unknown>, credentialRef: string | null | undefined): void {
  const parsed = publicWebConfigurationInput.parse(configuration);
  publicWebQueryDefinitionInput.parse(queryDefinition);
  validateSourceAuthentication(parsed, credentialRef);
}

function validatePublicVideoSource(configuration: Record<string, unknown>, queryDefinition: Record<string, unknown>, credentialRef: string | null | undefined): void {
  const parsed = publicVideoConfigurationInput.parse(configuration);
  const definition = publicVideoQueryDefinitionInput.parse(queryDefinition);
  if (parsed.transcript_mode === "provided" && !definition.transcript?.trim()) throw Object.assign(new Error("provided_transcript_required"), { statusCode: 400 });
  if (parsed.transcript_mode === "transcript-url" && !definition.transcript_url) throw Object.assign(new Error("transcript_url_required"), { statusCode: 400 });
  if (parsed.transcript_mode === "transcription-api" && !parsed.transcript_endpoint) throw Object.assign(new Error("transcription_endpoint_required"), { statusCode: 400 });
  if (parsed.transcript_mode === "openwebui" && parsed.auth.type !== "none") throw Object.assign(new Error("openwebui_transcription_uses_user_identity"), { statusCode: 400 });
  validateSourceAuthentication(parsed, credentialRef);
}

function prepareSourceQuery(sourceTypeKey: string, configuration: Record<string, unknown>, queryDefinition: Record<string, unknown>, credentialRef: string | null | undefined, queryText?: string | null): Record<string, unknown> {
  if (sourceTypeKey === "google-play") validateGooglePlaySource(configuration, queryDefinition, credentialRef, queryText);
  if (sourceTypeKey === "public-api") validatePublicApiSource(configuration, queryDefinition, credentialRef);
  if (sourceTypeKey === "public-web") validatePublicWebSource(configuration, queryDefinition, credentialRef);
  if (sourceTypeKey === "public-video") validatePublicVideoSource(configuration, queryDefinition, credentialRef);
  return prepareQueryDefinition(sourceTypeKey, queryDefinition);
}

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
  const queryDefinition = prepareSourceQuery(input.sourceTypeKey, input.configuration, input.queryDefinition, input.credentialRef, input.queryText);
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
      [req.params.projectId, input.queryKey, `${input.name} query`, input.queryText ?? null, queryDefinition, actorPrincipalId]);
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
            sc.name AS source_name, sc.status AS source_status, sc.credential_ref, sc.configuration AS connection_configuration,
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
  credentialRef: z.string().max(500).nullable().optional(),
  connectionConfiguration: z.record(z.string(), z.unknown()).optional()
}).refine((value) => Object.keys(value).length > 0, { message: "at_least_one_update_required" });

app.patch("/v1/projects/:projectId/collection-specs/:specId", async (req, res) => {
  const input = taskUpdateInput.parse(req.body);
  const task = await withWorkspace(req.workspaceId!, async (client) => {
    const existing = await client.query(
      `SELECT cs.id, cs.search_query_id, cs.source_connection_id,
              sc.source_type_key, sc.configuration, sc.credential_ref, sq.query_definition, sq.query_text
       FROM research.collection_specs cs
       JOIN research.source_connections sc ON sc.id = cs.source_connection_id
       LEFT JOIN research.search_queries sq ON sq.id = cs.search_query_id
       WHERE cs.id = $1 AND cs.project_id = $2`,
      [req.params.specId, req.params.projectId]);
    if (existing.rowCount !== 1) return null;
    const current = existing.rows[0]!;
    let queryDefinition: Record<string, unknown> | undefined;
    if (input.connectionConfiguration !== undefined || input.queryDefinition !== undefined
      || input.credentialRef !== undefined || input.queryText !== undefined) {
      queryDefinition = prepareSourceQuery(current.source_type_key,
        input.connectionConfiguration ?? current.configuration ?? {},
        input.queryDefinition ?? current.query_definition ?? {},
        input.credentialRef !== undefined ? input.credentialRef : current.credential_ref,
        input.queryText !== undefined ? input.queryText : current.query_text
      );
    }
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
        [current.search_query_id, input.queryText !== undefined, input.queryText ?? null, input.queryDefinition === undefined ? null : queryDefinition]);
    }
    if (input.connectionConfiguration !== undefined || input.credentialRef !== undefined) {
      await client.query(
        `UPDATE research.source_connections SET
           configuration = COALESCE($2, configuration),
           credential_ref = CASE WHEN $3 THEN $4 ELSE credential_ref END,
           updated_at = now()
         WHERE id = $1`, [current.source_connection_id, input.connectionConfiguration ?? null,
         input.credentialRef !== undefined, input.credentialRef ?? null]);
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

const deleteTaskInput = z.object({ confirmation: z.string().min(1).max(160) });

app.delete("/v1/projects/:projectId/collection-specs/:specId", async (req, res) => {
  const input = deleteTaskInput.parse(req.body);
  const result = await withWorkspace(req.workspaceId!, async (client) => {
    await requireWorkspaceAdministrator(client, req);
    const existing = await client.query<{
      id: string;
      name: string;
      search_query_id: string | null;
      source_connection_id: string;
      run_count: string;
      active_run_count: string;
      artifact_count: string;
    }>(
      `SELECT cs.id, cs.name, cs.search_query_id, cs.source_connection_id,
              count(DISTINCT cr.id)::text AS run_count,
              count(DISTINCT cr.id) FILTER (WHERE cr.status IN ('queued','running'))::text AS active_run_count,
              count(DISTINCT a.id)::text AS artifact_count
       FROM research.collection_specs cs
       LEFT JOIN research.collection_runs cr ON cr.collection_spec_id = cs.id
       LEFT JOIN research.artifacts a ON a.collection_run_id = cr.id
       WHERE cs.id = $1 AND cs.project_id = $2
       GROUP BY cs.id, cs.name, cs.search_query_id, cs.source_connection_id`,
      [req.params.specId, req.params.projectId]
    );
    if (existing.rowCount !== 1) return null;
    const task = existing.rows[0]!;
    if (input.confirmation !== task.name) {
      throw Object.assign(new Error("collection_task_name_confirmation_mismatch"), { statusCode: 409 });
    }
    if (Number(task.active_run_count) > 0) {
      throw Object.assign(new Error("collection_task_has_active_run"), { statusCode: 409 });
    }
    const impact = {
      task_id: task.id,
      task_name: task.name,
      run_count: Number(task.run_count),
      artifact_count: Number(task.artifact_count),
    };
    await recordAction(client, req, {
      actionKey: "collection_spec.delete",
      resourceType: "collection_spec",
      resourceId: task.id,
      projectId: req.params.projectId,
      status: "succeeded",
      metadata: { impact, artifacts_retained: true }
    });
    await client.query("DELETE FROM research.collection_specs WHERE id = $1", [task.id]);
    const removedQuery = task.search_query_id ? (await client.query(
      `DELETE FROM research.search_queries sq
       WHERE sq.id = $1
         AND NOT EXISTS (SELECT 1 FROM research.collection_specs cs WHERE cs.search_query_id = sq.id)`,
      [task.search_query_id]
    )).rowCount ?? 0 : 0;
    const removedConnection = (await client.query(
      `DELETE FROM research.source_connections sc
       WHERE sc.id = $1
         AND NOT EXISTS (SELECT 1 FROM research.collection_specs cs WHERE cs.source_connection_id = sc.id)
         AND NOT EXISTS (SELECT 1 FROM research.artifacts a WHERE a.source_connection_id = sc.id)`,
      [task.source_connection_id]
    )).rowCount ?? 0;
    return { impact, removedQuery, removedConnection };
  });
  if (!result) return res.status(404).json({ error: "collection_spec_not_found" });
  res.json({
    deletedTaskId: result.impact.task_id,
    impact: result.impact,
    artifactsRetained: true,
    orphanedQueryRemoved: result.removedQuery === 1,
    orphanedSourceConnectionRemoved: result.removedConnection === 1,
  });
});

app.get("/v1/projects/:projectId/runs", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(200).default(50).parse(req.query.limit);
  const offset = z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const runs = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT cr.id, cr.collection_spec_id AS task_id, cs.name AS task_name,
            sc.source_type_key, cr.status, cr.requested_at, cr.started_at, cr.finished_at,
            cr.records_seen, cr.artifacts_created, cr.artifacts_updated, cr.errors_count,
            cr.error_summary, cr.correlation_id
     FROM research.collection_runs cr
     JOIN research.collection_specs cs ON cs.id = cr.collection_spec_id
     JOIN research.source_connections sc ON sc.id = cs.source_connection_id
     WHERE cr.project_id = $1
     ORDER BY cr.requested_at DESC LIMIT $2 OFFSET $3`, [req.params.projectId, limit + 1, offset]));
  res.json({ runs: runs.slice(0, limit), pagination: { limit, offset, hasMore: runs.length > limit } });
});

app.get("/v1/projects/:projectId/artifacts", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(200).default(50).parse(req.query.limit);
  const offset = z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const artifacts = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT a.id, a.title, a.canonical_url, a.media_type, a.published_at, a.captured_at,
            a.content_bytes, a.storage_profile, sc.source_type_key, sc.name AS source_name,
            parent_investigation.id AS investigation_id,
            analysis.summary_text,
            analysis.confidence, analysis.model_ref,
            processing.status AS processing_status, processing.error_summary AS processing_error
     FROM research.artifacts a
     JOIN research.source_connections sc ON sc.id = a.source_connection_id
     LEFT JOIN research.collection_runs artifact_run ON artifact_run.id = a.collection_run_id
     LEFT JOIN research.investigation_task_links artifact_link ON artifact_link.collection_spec_id = artifact_run.collection_spec_id
     LEFT JOIN research.investigation_steps parent_step ON parent_step.id = artifact_link.investigation_step_id
     LEFT JOIN research.investigations parent_investigation ON parent_investigation.id = parent_step.investigation_id
     LEFT JOIN LATERAL (
       SELECT aa.summary_text, aa.confidence, aa.model_ref
       FROM research.artifact_analyses aa WHERE aa.artifact_id = a.id
       ORDER BY aa.created_at DESC LIMIT 1
     ) analysis ON true
     LEFT JOIN LATERAL (
       SELECT pr.status, pr.error_summary
       FROM research.processing_runs pr WHERE pr.artifact_id = a.id
       ORDER BY pr.started_at DESC NULLS LAST LIMIT 1
     ) processing ON true
     WHERE a.project_id = $1
     ORDER BY a.captured_at DESC LIMIT $2 OFFSET $3`, [req.params.projectId, limit + 1, offset]));
  res.json({ artifacts: artifacts.slice(0, limit), pagination: { limit, offset, hasMore: artifacts.length > limit } });
});

app.get("/v1/projects/:projectId/observations", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(500).default(100).parse(req.query.limit);
  const offset = z.coerce.number().int().min(0).default(0).parse(req.query.offset);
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
     ORDER BY o.observed_at DESC LIMIT $2 OFFSET $3`, [req.params.projectId, limit + 1, offset]));
  res.json({ observations: observations.slice(0, limit), pagination: { limit, offset, hasMore: observations.length > limit } });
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
  const limit = z.coerce.number().int().min(1).max(100).default(25).parse(req.query.limit);
  const offset = z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const includeEvidence = String(req.query.includeEvidence ?? "true") !== "false";
  const opportunities = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT opportunity.*,
            CASE WHEN $4 THEN COALESCE(evidence.items, '[]'::jsonb) ELSE '[]'::jsonb END AS evidence
     FROM research.opportunity_feed opportunity
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object(
         'id', ei.id,
         'excerpt', ei.excerpt,
         'confidence', ei.confidence,
         'artifact_title', a.title,
         'canonical_url', a.canonical_url,
         'source_name', sc.name,
         'source_type_key', sc.source_type_key,
         'weight', fe.weight,
         'rationale', fe.rationale
       ) ORDER BY fe.weight DESC, ei.created_at DESC) AS items
       FROM research.finding_evidence fe
       JOIN research.evidence_items ei ON ei.id = fe.evidence_item_id
       JOIN research.artifacts a ON a.id = ei.artifact_id
       JOIN research.source_connections sc ON sc.id = a.source_connection_id
       WHERE fe.finding_id = opportunity.id
     ) evidence ON $4
     WHERE opportunity.project_id = $1
     ORDER BY opportunity.current_score DESC NULLS LAST, opportunity.updated_at DESC LIMIT $2 OFFSET $3`,
    [req.params.projectId, limit + 1, offset, includeEvidence]));
  res.json({ opportunities: opportunities.slice(0, limit), pagination: { limit, offset, hasMore: opportunities.length > limit } });
});

app.get("/v1/projects/:projectId/opportunities/:opportunityId", async (req, res) => {
  const opportunities = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT opportunity.*, COALESCE(evidence.items, '[]'::jsonb) AS evidence
     FROM research.opportunity_feed opportunity
     LEFT JOIN LATERAL (
       SELECT jsonb_agg(jsonb_build_object(
         'id', ei.id, 'excerpt', ei.excerpt, 'confidence', ei.confidence,
         'artifact_title', a.title, 'canonical_url', a.canonical_url,
         'source_name', sc.name, 'source_type_key', sc.source_type_key,
         'weight', fe.weight, 'rationale', fe.rationale
       ) ORDER BY fe.weight DESC, ei.created_at DESC) AS items
       FROM research.finding_evidence fe
       JOIN research.evidence_items ei ON ei.id = fe.evidence_item_id
       JOIN research.artifacts a ON a.id = ei.artifact_id
       JOIN research.source_connections sc ON sc.id = a.source_connection_id
       WHERE fe.finding_id = opportunity.id
     ) evidence ON true
     WHERE opportunity.project_id = $1 AND opportunity.id = $2`,
    [req.params.projectId, req.params.opportunityId]));
  if (!opportunities[0]) return res.status(404).json({ error: "opportunity_not_found" });
  res.json({ opportunity: opportunities[0] });
});

app.get("/v1/projects/:projectId/concepts", async (req, res) => {
  const limit = z.coerce.number().int().min(1).max(200).default(50).parse(req.query.limit);
  const offset = z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const concepts = await withWorkspace(req.workspaceId!, (client) => rows(client,
    `SELECT * FROM research.concept_popularity WHERE project_id = $1
     ORDER BY window_end DESC, importance_score DESC NULLS LAST LIMIT $2 OFFSET $3`, [req.params.projectId, limit + 1, offset]));
  res.json({ concepts: concepts.slice(0, limit), pagination: { limit, offset, hasMore: concepts.length > limit } });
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
  const limit = z.coerce.number().int().min(1).max(100).default(25).parse(req.query.limit);
  const offset = z.coerce.number().int().min(0).default(0).parse(req.query.offset);
  const chats = await listOpenWebUiResearchQuestions({
    subjectToken: requestBearer(req),
    workspaceId: req.workspaceId!,
    projectId: req.params.projectId,
    limit: limit + 1,
    offset
  });
  res.json({
    questions: chats.slice(0, limit).map((chat) => ({ ...chat.question, answer_text: null })),
    pagination: { limit, offset, hasMore: chats.length > limit }
  });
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
  const chat = await getOpenWebUiResearchQuestion({
    subjectToken: requestBearer(req),
    workspaceId: req.workspaceId!,
    questionId: req.params.questionId
  });
  if (chat) {
    const { workspaceId: _workspaceId, ...result } = chat;
    res.json(result);
    return;
  }

  // The database remains the async work ledger only. It provides no displayed
  // question or answer content while OpenWebUI is still creating the chat.
  const pending = await withWorkspace(req.workspaceId!, async (client) => {
    const [record] = await rows<{ id: string; project_id: string; status: string; created_at: Date }>(client,
      `SELECT id, project_id, status, created_at
       FROM research.research_questions WHERE id = $1 AND asked_by = $2`,
      [req.params.questionId, requestPrincipal(req)]);
    return record;
  });
  if (!pending) return res.status(404).json({ error: "question_not_found" });
  res.json({
    question: {
      id: pending.id,
      project_id: pending.project_id,
      question_text: "",
      status: pending.status,
      created_at: pending.created_at,
      answered_at: null,
      answer_id: null,
      answer_text: null,
      model_ref: null,
      confidence: null,
      source: "processing-ledger"
    },
    answer: null,
    citations: []
  });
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

void consumeFindingInvestigations(processFindingInvestigation).catch(() => {
  console.error("[research-api] finding investigation command consumer could not start");
});

const previewFulfillment = express();
previewFulfillment.disable("x-powered-by");
previewFulfillment.use(express.json({ limit: "2kb" }));
const previewWorkspaceRequest = z.strictObject({
  action: z.enum(["provision", "cleanup"]),
  principal: z.string().regex(/^google:[A-Za-z0-9_-]{1,128}$/),
});
previewFulfillment.post("/v1/orders/:orderId/workspace", async (req, res) => {
  const orderId = z.uuid().safeParse(req.params.orderId);
  const command = previewWorkspaceRequest.safeParse(req.body);
  if (!orderId.success || !command.success) {
    res.status(400).json({ error: "invalid_workspace_command" });
    return;
  }
  try {
    const workspaceId = orderId.data.toLowerCase();
    let result = await withWorkspace(workspaceId, client => reconcilePreviewBillingWorkspace(client, workspaceId, command.data));
    if (result === "purge") {
      const origins = [config.BILLING_PREVIEW_COLLECTION_CLEANUP_URL, config.BILLING_PREVIEW_CHAT_CLEANUP_URL];
      if (!origins[0] || !origins[1]) throw new Error("preview workspace cleanup endpoints unavailable");
      await purgePreviewWorkspaceStorage([origins[0], origins[1]], workspaceId, command.data.principal);
      result = await withWorkspace(workspaceId, client => reconcilePreviewBillingWorkspace(client, workspaceId, command.data, true));
    }
    res.json({ result });
  } catch (error) {
    if (error instanceof PreviewWorkspaceConflict) {
      res.status(409).json({ error: error.message });
      return;
    }
    console.error("[research-api] preview billing workspace operation failed");
    res.status(503).json({ error: "workspace_operation_failed" });
  }
});
const previewServer = config.BILLING_PREVIEW_PORT
  ? previewFulfillment.listen(config.BILLING_PREVIEW_PORT)
  : undefined;

const productionFulfillment = express();
productionFulfillment.disable("x-powered-by");
productionFulfillment.use(express.json({ limit: "2kb" }));
const productionWorkspaceRequest = z.strictObject({
  principal: z.string().regex(/^google:[A-Za-z0-9_-]{1,128}$/),
});
productionFulfillment.post("/v1/orders/:orderId/workspace", async (req, res) => {
  const orderId = z.uuidv4().safeParse(req.params.orderId);
  const command = productionWorkspaceRequest.safeParse(req.body);
  if (!orderId.success || !command.success) {
    res.status(400).json({ error: "invalid_workspace_command" });
    return;
  }
  try {
    const workspaceId = orderId.data.toLowerCase();
    await withWorkspace(workspaceId, client =>
      provisionProductionBillingWorkspace(client, workspaceId, command.data.principal));
    res.json({ result: "ready" });
  } catch (error) {
    if (error instanceof ProductionWorkspaceConflict) {
      res.status(409).json({ error: error.message });
      return;
    }
    console.error("[research-api] production billing workspace operation failed");
    res.status(503).json({ error: "workspace_operation_failed" });
  }
});
const productionBillingServer = config.BILLING_PRODUCTION_PORT
  ? productionFulfillment.listen(config.BILLING_PRODUCTION_PORT)
  : undefined;

async function shutdown(signal: string): Promise<void> {
  console.log(`[research-api] ${signal} received`);
  server.close();
  previewServer?.close();
  productionBillingServer?.close();
  await Promise.allSettled([disconnectKafka(), pool.end()]);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));


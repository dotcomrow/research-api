import type { PoolClient } from "pg";
import type { JWTPayload } from "jose";
import { membershipRoles } from "./membership.js";

const DEFAULT_WARNING_PERCENT = 80;
const GIBIBYTE = 1024 * 1024 * 1024;

export const STORAGE_ENTITLEMENTS = [
  { role: "suncoast-research-storage-10gb", planKey: "storage-10gb", planName: "10 GB", quotaBytes: 10 * GIBIBYTE },
  { role: "suncoast-research-storage-5gb", planKey: "storage-5gb", planName: "5 GB", quotaBytes: 5 * GIBIBYTE },
  { role: "suncoast-research-storage-1gb", planKey: "storage-1gb", planName: "1 GB", quotaBytes: GIBIBYTE },
] as const;

export type StorageEntitlement = {
  planKey: string;
  planName: string;
  quotaBytes: number;
  entitlementRole: string | null;
  entitlementStatus: "assigned" | "missing";
};

export function resolveStorageEntitlement(claims: JWTPayload, preview = false): StorageEntitlement {
  const roles = membershipRoles(claims);
  const tier = STORAGE_ENTITLEMENTS.find((candidate) =>
    roles.has(candidate.role) && (!preview || candidate.planKey === "storage-1gb"));
  return tier
    ? { ...tier, entitlementRole: tier.role, entitlementStatus: "assigned" }
    : { planKey: "unassigned", planName: "No tier assigned", quotaBytes: 0, entitlementRole: null, entitlementStatus: "missing" };
}

export type StorageUsageCategory = {
  key: string;
  bytes: number;
  recordCount: number;
};

export type WorkspaceStorageUsage = {
  workspaceId: string;
  planKey: string;
  planName: string;
  quotaBytes: number;
  entitlementRole: string | null;
  entitlementStatus: "assigned" | "missing";
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
  warningPercent: number;
  enforcementMode: "observe" | "warn" | "block";
  state: "ok" | "warning" | "limit_reached" | "unassigned";
  categories: StorageUsageCategory[];
  unmeteredExternalObjects: number;
  calculatedAt: string;
};

function finiteNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export async function getWorkspaceStorageUsage(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  claims: JWTPayload,
  preview = false,
): Promise<WorkspaceStorageUsage> {
  const membership = await client.query<{ workspace_role: string }>(
    `SELECT workspace_role FROM research.workspace_principals
     WHERE workspace_id = $1 AND subject_type = 'user' AND subject_id = $2 AND status = 'active'`,
    [workspaceId, principalId],
  );
  if (membership.rows[0]?.workspace_role === "owner") {
    const entitlement = resolveStorageEntitlement(claims, preview);
    await client.query(
      `INSERT INTO research.workspace_storage_limits
        (workspace_id, plan_key, quota_bytes, entitlement_role, entitlement_synced_at, configured_by)
       VALUES ($1,$2,$3,$4,now(),$5)
       ON CONFLICT (workspace_id) DO UPDATE SET
         plan_key = EXCLUDED.plan_key,
         quota_bytes = EXCLUDED.quota_bytes,
         entitlement_role = EXCLUDED.entitlement_role,
         entitlement_synced_at = now(),
         configured_by = EXCLUDED.configured_by`,
      [workspaceId, entitlement.planKey, entitlement.quotaBytes, entitlement.entitlementRole, principalId],
    );
  }
  const [usageResult, limitResult, externalResult] = await Promise.all([
    client.query<{ category: string; bytes: string; record_count: string }>(
      `SELECT category, bytes::text, record_count::text
       FROM research.workspace_storage_usage($1)`,
      [workspaceId],
    ),
    client.query<{
      plan_key: string;
      quota_bytes: string;
      entitlement_role: string | null;
      warning_percent: number;
      enforcement_mode: "observe" | "warn" | "block";
    }>(
      `SELECT plan_key, quota_bytes::text, entitlement_role, warning_percent, enforcement_mode
       FROM research.workspace_storage_limits
       WHERE workspace_id = $1`,
      [workspaceId],
    ),
    client.query<{ count: string }>(
      `SELECT (
         (SELECT count(*) FROM research.artifacts
          WHERE workspace_id = $1 AND object_uri IS NOT NULL AND content_bytes IS NULL) +
         (SELECT count(*) FROM research.embeddings
          WHERE workspace_id = $1 AND object_uri IS NOT NULL AND content_bytes IS NULL) +
         (SELECT count(*) FROM research.report_versions rv
          JOIN research.reports r ON r.id = rv.report_id
          WHERE r.workspace_id = $1 AND rv.object_uri IS NOT NULL AND rv.content_bytes IS NULL)
       )::text AS count`,
      [workspaceId],
    ),
  ]);

  const categories = usageResult.rows.map((row) => ({
    key: row.category,
    bytes: finiteNumber(row.bytes),
    recordCount: finiteNumber(row.record_count),
  }));
  // The supplemental meter is optional during a rolling schema/API deployment.
  const datasetMeter = await client.query<{available:boolean}>("SELECT to_regprocedure('research.dataset_workflow_storage_usage(uuid)') IS NOT NULL AS available");
  if (datasetMeter.rows[0]?.available) {
    const {rows:[additional]} = await client.query<{bytes:string;record_count:string}>(
      "SELECT bytes::text,record_count::text FROM research.dataset_workflow_storage_usage($1)",[workspaceId]);
    const category = categories.find(x=>x.key==="configuration");
    if(category&&additional){
      category.bytes+=finiteNumber(additional.bytes);
      category.recordCount+=finiteNumber(additional.record_count);
    }
  }
  const usedBytes = categories.reduce((total, category) => total + category.bytes, 0);
  const configured = limitResult.rows[0];
  const quotaBytes = finiteNumber(configured?.quota_bytes);
  const warningPercent = configured?.warning_percent ?? DEFAULT_WARNING_PERCENT;
  const entitlement = STORAGE_ENTITLEMENTS.find((candidate) => candidate.planKey === configured?.plan_key);
  const entitlementStatus = entitlement ? "assigned" : "missing";
  const usedPercent = quotaBytes > 0 ? Math.min(100, (usedBytes / quotaBytes) * 100) : 0;
  const state = entitlementStatus === "missing"
    ? "unassigned"
    : usedBytes >= quotaBytes
    ? "limit_reached"
    : usedPercent >= warningPercent
      ? "warning"
      : "ok";

  return {
    workspaceId,
    planKey: configured?.plan_key ?? "unassigned",
    planName: entitlement?.planName ?? "No tier assigned",
    quotaBytes,
    entitlementRole: configured?.entitlement_role ?? null,
    entitlementStatus,
    usedBytes,
    availableBytes: Math.max(0, quotaBytes - usedBytes),
    usedPercent,
    warningPercent,
    enforcementMode: configured?.enforcement_mode ?? "observe",
    state,
    categories,
    unmeteredExternalObjects: finiteNumber(externalResult.rows[0]?.count),
    calculatedAt: new Date().toISOString(),
  };
}

export type CleanupRuleConditions = {
  olderThanDays: number;
  sourceTypes: string[];
  storageProfiles: string[];
};

export async function previewCleanupRule(
  client: PoolClient,
  input: {
    workspaceId: string;
    projectId: string | null;
    conditions: CleanupRuleConditions;
  },
): Promise<{ artifactCount: number; estimatedBytes: number; oldestCapturedAt: string | null }> {
  const clauses = ["a.workspace_id = $1", "a.captured_at < now() - ($2::int * interval '1 day')"];
  const values: unknown[] = [input.workspaceId, input.conditions.olderThanDays];
  if (input.projectId) {
    values.push(input.projectId);
    clauses.push(`a.project_id = $${values.length}`);
  }
  if (input.conditions.sourceTypes.length > 0) {
    values.push(input.conditions.sourceTypes);
    clauses.push(`sc.source_type_key = ANY($${values.length}::text[])`);
  }
  if (input.conditions.storageProfiles.length > 0) {
    values.push(input.conditions.storageProfiles);
    clauses.push(`a.storage_profile = ANY($${values.length}::text[])`);
  }
  const result = await client.query<{
    artifact_count: string;
    estimated_bytes: string;
    oldest_captured_at: string | null;
  }>(
    `SELECT count(*)::text AS artifact_count,
            COALESCE(sum(pg_column_size(a)::bigint +
              CASE WHEN a.object_uri IS NOT NULL THEN COALESCE(a.content_bytes, 0) ELSE 0 END), 0)::text AS estimated_bytes,
            min(a.captured_at)::text AS oldest_captured_at
     FROM research.artifacts a
     JOIN research.source_connections sc ON sc.id = a.source_connection_id
     WHERE ${clauses.join(" AND ")}`,
    values,
  );
  const row = result.rows[0];
  return {
    artifactCount: finiteNumber(row?.artifact_count),
    estimatedBytes: finiteNumber(row?.estimated_bytes),
    oldestCapturedAt: row?.oldest_captured_at ?? null,
  };
}


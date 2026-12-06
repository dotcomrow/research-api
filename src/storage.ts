import type { PoolClient } from "pg";

const DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_WARNING_PERCENT = 80;

export type StorageUsageCategory = {
  key: string;
  bytes: number;
  recordCount: number;
};

export type WorkspaceStorageUsage = {
  workspaceId: string;
  planKey: string;
  quotaBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
  warningPercent: number;
  enforcementMode: "observe" | "warn" | "block";
  state: "ok" | "warning" | "limit_reached";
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
): Promise<WorkspaceStorageUsage> {
  const [usageResult, limitResult, externalResult] = await Promise.all([
    client.query<{ category: string; bytes: string; record_count: string }>(
      `SELECT category, bytes::text, record_count::text
       FROM research.workspace_storage_usage($1)`,
      [workspaceId],
    ),
    client.query<{
      plan_key: string;
      quota_bytes: string;
      warning_percent: number;
      enforcement_mode: "observe" | "warn" | "block";
    }>(
      `SELECT plan_key, quota_bytes::text, warning_percent, enforcement_mode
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
  const usedBytes = categories.reduce((total, category) => total + category.bytes, 0);
  const configured = limitResult.rows[0];
  const quotaBytes = finiteNumber(configured?.quota_bytes) || DEFAULT_QUOTA_BYTES;
  const warningPercent = configured?.warning_percent ?? DEFAULT_WARNING_PERCENT;
  const usedPercent = quotaBytes > 0 ? Math.min(100, (usedBytes / quotaBytes) * 100) : 100;
  const state = usedBytes >= quotaBytes
    ? "limit_reached"
    : usedPercent >= warningPercent
      ? "warning"
      : "ok";

  return {
    workspaceId,
    planKey: configured?.plan_key ?? "preview",
    quotaBytes,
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

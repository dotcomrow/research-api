import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { getWorkspaceStorageUsage, previewCleanupRule, resolveStorageEntitlement } from "../src/storage.js";

test("storage entitlement chooses the highest Google group tier", () => {
  const entitlement = resolveStorageEntitlement({
    suncoast_roles: ["suncoast-research-storage-1gb", "suncoast-research-storage-10gb"],
  });
  assert.equal(entitlement.planKey, "storage-10gb");
  assert.equal(entitlement.quotaBytes, 10 * 1024 * 1024 * 1024);
  assert.equal(entitlement.entitlementRole, "suncoast-research-storage-10gb");
});

test("storage entitlement fails closed when no tier group is present", () => {
  assert.deepEqual(resolveStorageEntitlement({ suncoast_roles: ["research_application_users"] }), {
    planKey: "unassigned",
    planName: "No tier assigned",
    quotaBytes: 0,
    entitlementRole: null,
    entitlementStatus: "missing",
  });
});

test("storage usage totals every category and syncs the owner group entitlement", async () => {
  const queries: string[] = [];
  const client = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.includes("SELECT workspace_role")) return { rows: [{ workspace_role: "owner" }] };
      if (sql.includes("INSERT INTO research.workspace_storage_limits")) return { rows: [] };
      if (sql.includes("workspace_storage_usage")) return { rows: [
        { category: "collected_data", bytes: "600", record_count: "3" },
        { category: "generated_data", bytes: "250", record_count: "9" },
        { category: "questions_answers", bytes: "100", record_count: "2" },
        { category: "configuration", bytes: "25", record_count: "4" },
        { category: "activity_history", bytes: "25", record_count: "5" },
      ] };
      if (sql.includes("workspace_storage_limits")) return { rows: [{
        plan_key: "storage-10gb", quota_bytes: String(10 * 1024 * 1024 * 1024),
        entitlement_role: "suncoast-research-storage-10gb", warning_percent: 80, enforcement_mode: "warn",
      }] };
      return { rows: [{ count: "0" }] };
    },
  } as unknown as PoolClient;

  const usage = await getWorkspaceStorageUsage(
    client,
    "00000000-0000-0000-0000-000000000001",
    "principal-1",
    { suncoast_roles: ["suncoast-research-storage-1gb", "suncoast-research-storage-10gb"] },
  );
  assert.equal(usage.usedBytes, 1000);
  assert.equal(usage.planName, "10 GB");
  assert.equal(usage.quotaBytes, 10 * 1024 * 1024 * 1024);
  assert.equal(usage.state, "ok");
  assert.equal(usage.categories.length, 5);
  assert.equal(usage.unmeteredExternalObjects, 0);
  assert.ok(queries.some((sql) => sql.includes("ON CONFLICT (workspace_id) DO UPDATE")));
});

test("cleanup preview keeps every filter parameterized", async () => {
  let capturedSql = "";
  let capturedValues: unknown[] = [];
  const client = {
    query: async (sql: string, values: unknown[]) => {
      capturedSql = sql;
      capturedValues = values;
      return { rows: [{ artifact_count: "7", estimated_bytes: "4096", oldest_captured_at: "2026-01-01T00:00:00Z" }] };
    },
  } as unknown as PoolClient;

  const preview = await previewCleanupRule(client, {
    workspaceId: "00000000-0000-0000-0000-000000000001",
    projectId: "00000000-0000-0000-0000-000000000002",
    conditions: { olderThanDays: 30, sourceTypes: ["public-web"], storageProfiles: ["inline"] },
  });
  assert.deepEqual(preview, { artifactCount: 7, estimatedBytes: 4096, oldestCapturedAt: "2026-01-01T00:00:00Z" });
  assert.match(capturedSql, /sc\.source_type_key = ANY\(\$4::text\[\]\)/);
  assert.match(capturedSql, /a\.storage_profile = ANY\(\$5::text\[\]\)/);
  assert.deepEqual(capturedValues, [
    "00000000-0000-0000-0000-000000000001", 30,
    "00000000-0000-0000-0000-000000000002", ["public-web"], ["inline"],
  ]);
});

test("preview has a 1 GB entitlement only when that exact storage group is present", () => {
  const high = "suncoast-research-storage-10gb";
  const trial = "suncoast-research-storage-1gb";
  assert.equal(resolveStorageEntitlement({ suncoast_roles: [high] }, true).entitlementStatus, "missing");
  assert.equal(resolveStorageEntitlement({ suncoast_roles: [high, trial] }, true).planKey, "storage-1gb");
  assert.equal(resolveStorageEntitlement({ suncoast_roles: [high, trial] }).planKey, "storage-10gb");
});

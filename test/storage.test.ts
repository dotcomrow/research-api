import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { getWorkspaceStorageUsage, previewCleanupRule } from "../src/storage.js";

test("storage usage totals every category and applies the configured quota", async () => {
  const client = {
    query: async (sql: string) => {
      if (sql.includes("workspace_storage_usage")) return { rows: [
        { category: "collected_data", bytes: "600", record_count: "3" },
        { category: "generated_data", bytes: "250", record_count: "9" },
        { category: "questions_answers", bytes: "100", record_count: "2" },
        { category: "configuration", bytes: "25", record_count: "4" },
        { category: "activity_history", bytes: "25", record_count: "5" },
      ] };
      if (sql.includes("workspace_storage_limits")) return { rows: [{
        plan_key: "starter", quota_bytes: "1250", warning_percent: 80, enforcement_mode: "warn",
      }] };
      return { rows: [{ count: "0" }] };
    },
  } as unknown as PoolClient;

  const usage = await getWorkspaceStorageUsage(client, "00000000-0000-0000-0000-000000000001");
  assert.equal(usage.usedBytes, 1000);
  assert.equal(usage.availableBytes, 250);
  assert.equal(usage.usedPercent, 80);
  assert.equal(usage.state, "warning");
  assert.equal(usage.categories.length, 5);
  assert.equal(usage.unmeteredExternalObjects, 0);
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

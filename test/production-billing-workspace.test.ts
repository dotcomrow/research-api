import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { ProductionWorkspaceConflict, provisionProductionBillingWorkspace } from "../src/production-billing-workspace.js";

test("production creates the subscriber's workspace once and rejects a different owner", async () => {
  const orderId = "27d2422a-6092-45aa-b406-e648da24ce68";
  const principal = "google:fresh";
  let workspace: { workspace_key: string; status: string } | undefined;
  let owner: string | undefined;
  let inserts = 0;
  const client = {
    async query(sql: string, parameters: string[] = []) {
      if (sql.startsWith("SELECT workspace_key")) return { rows: workspace ? [workspace] : [] };
      if (sql.trim().startsWith("SELECT 1 FROM research.workspace_principals")) {
        return { rows: owner === parameters[1] ? [{}] : [] };
      }
      if (sql.startsWith("INSERT INTO research.workspaces")) {
        assert.equal(parameters[0], orderId);
        workspace = { workspace_key: parameters[1]!, status: "active" };
        inserts++;
      }
      if (sql.startsWith("INSERT INTO research.workspace_principals")) owner = parameters[1];
      return { rows: [] };
    },
  } as Pick<PoolClient, "query">;
  await provisionProductionBillingWorkspace(client, orderId, principal);
  await provisionProductionBillingWorkspace(client, orderId, principal);
  await assert.rejects(() => provisionProductionBillingWorkspace(client, orderId, "google:other"), ProductionWorkspaceConflict);
  assert.equal(inserts, 1);
  assert.equal(owner, principal);
  assert.equal(workspace?.workspace_key, `billing-production-${orderId}`);
});

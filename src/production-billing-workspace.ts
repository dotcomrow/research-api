import type { PoolClient } from "pg";

export class ProductionWorkspaceConflict extends Error {}

export const productionBillingWorkspacePrefix = "billing-production-";

export async function provisionProductionBillingWorkspace(
  client: Pick<PoolClient, "query">,
  orderId: string,
  principal: string,
): Promise<void> {
  const key = productionBillingWorkspacePrefix + orderId;
  await client.query("SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true)");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  const { rows: [workspace] } = await client.query<{ workspace_key: string; status: string }>(
    "SELECT workspace_key, status FROM research.workspaces WHERE id = $1 FOR UPDATE", [orderId],
  );
  if (workspace) {
    const { rows: [owner] } = await client.query(
      `SELECT 1 FROM research.workspace_principals WHERE workspace_id = $1 AND subject_type = 'user'
         AND subject_id = $2 AND workspace_role = 'owner' AND status = 'active'`, [orderId, principal],
    );
    if (workspace.workspace_key !== key || workspace.status !== "active" || !owner) {
      throw new ProductionWorkspaceConflict("workspace_binding_mismatch");
    }
    return;
  }

  await client.query("INSERT INTO research.workspaces (id, workspace_key, name) VALUES ($1, $2, $3)",
    [orderId, key, "My workspace"]);
  await client.query(
    `INSERT INTO research.workspace_principals (workspace_id, subject_type, subject_id, workspace_role, status)
       VALUES ($1, 'user', $2, 'owner', 'active')`, [orderId, principal],
  );
}

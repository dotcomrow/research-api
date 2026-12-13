import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

export type PreviewWorkspaceCommand = {
  action: "provision" | "cleanup";
  principal: string;
};

type Workspace = { workspace_key: string; status: string; binding: string | null; closed: string | null };
type Owner = { subject_type: string; subject_id: string; workspace_role: string; status: string };

export class PreviewWorkspaceConflict extends Error {}

export const previewBillingWorkspacePrefix = "billing-preview-";

export function previewBillingWorkspaceBinding(orderId: string, principal: string): string {
  return createHash("sha256").update(JSON.stringify(["preview", orderId, principal])).digest("hex");
}

export async function reconcilePreviewBillingWorkspace(
  client: Pick<PoolClient, "query">,
  orderId: string,
  command: PreviewWorkspaceCommand,
): Promise<"ready" | "cleaned" | "closed"> {
  const key = previewBillingWorkspacePrefix + orderId;
  const binding = previewBillingWorkspaceBinding(orderId, command.principal);
  const metadata = JSON.stringify({ billing_preview_binding: binding });
  const previewName = `Signal preview test · ${orderId.slice(0, 8)}`;

  // Lock the order even when its workspace does not exist yet.
  await client.query("SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true)");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  const { rows: [workspace] } = await client.query<Workspace>(
    `SELECT workspace_key, status, metadata->>'billing_preview_binding' AS binding,
            metadata->>'billing_preview_closed' AS closed
       FROM research.workspaces WHERE id = $1 FOR UPDATE`, [orderId],
  );

  if (workspace && (workspace.workspace_key !== key || workspace.binding !== binding)) {
    throw new PreviewWorkspaceConflict("workspace_binding_mismatch");
  }

  if (workspace?.status === "archived" && workspace.closed === "true") {
    return command.action === "cleanup" ? "cleaned" : "closed";
  }

  if (workspace) {
    const { rows: owners } = await client.query<Owner>(
      `SELECT subject_type, subject_id, workspace_role, status FROM research.workspace_principals
       WHERE workspace_id = $1 FOR UPDATE`, [orderId],
    );
    const [owner] = owners;
    if (owners.length !== 1 || owner?.subject_id !== command.principal || owner.subject_type !== "user" ||
        owner.workspace_role !== "owner" || owner.status !== "active") {
      throw new PreviewWorkspaceConflict("workspace_is_shared_or_owner_changed");
    }
  }

  if (command.action === "provision") {
    if (!workspace) {
      await client.query(
        `INSERT INTO research.workspaces (id, workspace_key, name, metadata) VALUES ($1, $2, $3, $4::jsonb)`,
        [orderId, key, previewName, metadata],
      );
      await client.query(
        `INSERT INTO research.workspace_principals (workspace_id, subject_type, subject_id, workspace_role, status)
         VALUES ($1, 'user', $2, 'owner', 'active')`, [orderId, command.principal],
      );
    }
    return "ready";
  }

  if (workspace) await client.query("DELETE FROM research.workspaces WHERE id = $1", [orderId]);
  // Keep only the opaque order binding so a delayed activation cannot recreate the workspace.
  await client.query(
    `INSERT INTO research.workspaces (id, workspace_key, name, status, metadata)
     VALUES ($1, $2, 'Closed billing preview workspace', 'archived', $3::jsonb)`,
    [orderId, key, JSON.stringify({ billing_preview_binding: binding, billing_preview_closed: true })],
  );
  return "cleaned";
}

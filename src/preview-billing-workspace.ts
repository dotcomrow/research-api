import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

export type PreviewWorkspaceCommand = {
  action: "provision" | "cleanup";
  principal: string;
};

type Workspace = { workspace_key: string; status: string; binding: string | null; closed: string | null; purged: string | null };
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
  storagePurged = false,
): Promise<"ready" | "purge" | "cleaned" | "closed"> {
  const key = previewBillingWorkspacePrefix + orderId;
  const binding = previewBillingWorkspaceBinding(orderId, command.principal);
  const metadata = JSON.stringify({ billing_preview_binding: binding });
  const previewName = `Signal preview test · ${orderId.slice(0, 8)}`;

  // Lock the order even when its workspace does not exist yet.
  await client.query("SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true)");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  const { rows: [workspace] } = await client.query<Workspace>(
    `SELECT workspace_key, status, metadata->>'billing_preview_binding' AS binding,
            metadata->>'billing_preview_closed' AS closed,
            metadata->>'billing_preview_storage_purged' AS purged
       FROM research.workspaces WHERE id = $1 FOR UPDATE`, [orderId],
  );

  if (workspace && (workspace.workspace_key !== key || workspace.binding !== binding)) {
    throw new PreviewWorkspaceConflict("workspace_binding_mismatch");
  }

  if (command.action === "provision" && workspace?.status === "archived") return "closed";
  const alreadyClosed = workspace?.status === "archived" && workspace.closed === "true";
  if (alreadyClosed && workspace.purged === "true") return "cleaned";

  if (workspace && !alreadyClosed) {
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

  if (workspace) {
    // Commit the archive before the caller purges external data. Storage writers
    // take a shared lock on this same order and check that it is still active.
    if (!storagePurged) {
      if (workspace.status !== "archived") {
        await client.query("UPDATE research.workspaces SET status = 'archived' WHERE id = $1", [orderId]);
      }
      return "purge";
    }

    if (workspace.status !== "archived") throw new PreviewWorkspaceConflict("workspace_not_archived");
    const { rows: [objects] } = await client.query<{ unsupported: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM research.artifacts
        WHERE workspace_id = $1 AND object_uri IS NOT NULL
          AND (storage_profile <> 'cluster-staging' OR object_uri NOT LIKE $2)
        UNION ALL
        SELECT 1 FROM research.embeddings WHERE workspace_id = $1 AND object_uri IS NOT NULL
        UNION ALL
        SELECT 1 FROM research.report_versions rv JOIN research.reports r ON r.id = rv.report_id
        WHERE r.workspace_id = $1 AND rv.object_uri IS NOT NULL
      ) AS unsupported`,
      [orderId, "file:///var/lib/research-artifacts/" + orderId + "/%"],
    );
    if (objects?.unsupported !== false) throw new PreviewWorkspaceConflict("workspace_has_unsupported_object_storage");
    await client.query("DELETE FROM research.workspaces WHERE id = $1", [orderId]);
  }
  // Keep only the opaque order binding so a delayed activation cannot recreate the workspace.
  await client.query(
    `INSERT INTO research.workspaces (id, workspace_key, name, status, metadata)
     VALUES ($1, $2, 'Closed billing preview workspace', 'archived', $3::jsonb)`,
    [orderId, key, JSON.stringify({ billing_preview_binding: binding, billing_preview_closed: true, billing_preview_storage_purged: true })],
  );
  return "cleaned";
}

export async function purgePreviewWorkspaceStorage(
  origins: readonly string[],
  workspaceId: string,
  principal: string,
): Promise<void> {
  const results = await Promise.allSettled(origins.map(async (origin) => {
    const response = await fetch(new URL("/v1/preview-workspaces/" + workspaceId + "/purge", origin), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ principal }),
      redirect: "error",
      signal: AbortSignal.timeout(50_000),
    });
    if (!response.ok || (await response.json()).result !== "purged") {
      throw new Error("preview workspace storage purge failed");
    }
  }));
  if (results.some((result) => result.status === "rejected")) {
    throw new Error("preview workspace storage purge incomplete");
  }
}

import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { reconcilePreviewBillingWorkspace, PreviewWorkspaceConflict } from "../src/preview-billing-workspace.js";

const orderId = "f484679a-75de-4d28-b71d-e6e4dd0a63cc";
const owner = { subject_type: "user", subject_id: "google:preview-tester", workspace_role: "owner", status: "active" };
const provision = { action: "provision", principal: owner.subject_id } as const;
const cleanup = { ...provision, action: "cleanup" } as const;

function database() {
  let workspace: { workspace_key: string; status: string; binding: string | null; closed?: string; purged?: string } | undefined;
  let members: typeof owner[] = [];
  let deletes = 0;
  let unsupported = false;
  const query = async (text: string, parameters: string[] = []) => {
    if (text.startsWith("SELECT") && text.includes("FROM research.workspaces")) return { rows: workspace ? [workspace] : [] };
    if (text.includes("FROM research.workspace_principals")) return { rows: members };
    if (text.startsWith("SELECT EXISTS")) return { rows: [{ unsupported }] };
    if (text.startsWith("UPDATE research.workspaces") && workspace) workspace.status = "archived";
    if (text.includes("INSERT INTO research.workspaces")) {
      const metadata = JSON.parse(parameters[3] ?? parameters[2]);
      workspace = { workspace_key: parameters[1], status: metadata.billing_preview_closed ? "archived" : "active",
        binding: metadata.billing_preview_binding, closed: metadata.billing_preview_closed ? "true" : undefined,
        purged: metadata.billing_preview_storage_purged ? "true" : undefined };
    }
    if (text.includes("INSERT INTO research.workspace_principals")) members.push({ ...owner, subject_id: parameters[1] });
    if (text.includes("DELETE FROM research.workspaces")) {
      deletes++;
      workspace = undefined;
      members = [];
    }
    return { rows: [] };
  };
  return {
    client: { query } as unknown as Pick<PoolClient, "query">,
    seedUnrelated() { workspace = { workspace_key: "existing", status: "active", binding: null }; },
    share() { members.push({ ...owner, subject_id: "google:another-person", status: "removed" }); },
    setUnsupported() { unsupported = true; },
    get members() { return members; },
    get deletes() { return deletes; },
    get workspace() { return workspace; },
  };
}

test("provision is idempotent and cleanup removes ownership while retaining a closed order marker", async () => {
  const db = database();
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, provision), "ready");
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, provision), "ready");
  assert.deepEqual(db.members, [owner]);
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, cleanup), "purge");
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, provision), "closed");
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, cleanup), "purge");
  assert.deepEqual(db.members, [owner]);
  assert.equal(db.deletes, 0);
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, cleanup, true), "cleaned");
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, cleanup), "cleaned");
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, provision), "closed");
  assert.equal(db.workspace?.status, "archived");
  assert.deepEqual(db.members, []);
  assert.equal(db.deletes, 1);
});

test("cleanup before a delayed provisioning event closes an otherwise empty workspace", async () => {
  const db = database();
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, cleanup), "cleaned");
  assert.equal(await reconcilePreviewBillingWorkspace(db.client, orderId, provision), "closed");
  assert.deepEqual(db.members, []);
  assert.equal(db.deletes, 0);
});

test("the handler rejects mismatched ownership, a shared workspace, and a pre-existing workspace", async () => {
  const other = database();
  other.seedUnrelated();
  await assert.rejects(reconcilePreviewBillingWorkspace(other.client, orderId, cleanup), PreviewWorkspaceConflict);
  assert.equal(other.deletes, 0);

  const shared = database();
  await reconcilePreviewBillingWorkspace(shared.client, orderId, provision);
  await assert.rejects(reconcilePreviewBillingWorkspace(shared.client, orderId, { ...cleanup, principal: "google:other" }),
    PreviewWorkspaceConflict);
  shared.share();
  await assert.rejects(reconcilePreviewBillingWorkspace(shared.client, orderId, cleanup), PreviewWorkspaceConflict);
  assert.equal(shared.deletes, 0);
});


test("unknown object storage keeps the workspace archived for cleanup review", async () => {
  const db = database();
  await reconcilePreviewBillingWorkspace(db.client, orderId, provision);
  await reconcilePreviewBillingWorkspace(db.client, orderId, cleanup);
  db.setUnsupported();
  await assert.rejects(reconcilePreviewBillingWorkspace(db.client, orderId, cleanup, true), /workspace_has_unsupported_object_storage/);
  assert.equal(db.workspace?.status, "archived");
  assert.equal(db.deletes, 0);
});

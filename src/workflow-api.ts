import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { pool } from "./db.js";
import { publishWorkflowDispatch } from "./kafka.js";

type Channel = "preview" | "production";
const channelSchema = z.enum(["preview", "production"]);
const commandInput = z.strictObject({ input: z.record(z.string().min(1).max(64), z.json()) });
const keySchema = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/);
const runBase = "/workflows/:channel/:workflowId/runs";

function credentials(req: Request) {
  const channel = channelSchema.safeParse(req.params.channel);
  const workflow = z.uuid().safeParse(req.params.workflowId);
  const token = req.header("authorization")?.match(/^Bearer (swf_[a-f0-9]{64})$/i)?.[1];
  if (!channel.success || !workflow.success || !token) return null;
  return { channel: channel.data, workflow: workflow.data, hash: createHash("sha256").update(token).digest("hex") };
}

export const workflowApi = Router();
workflowApi.use("/workflows", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

workflowApi.post(runBase, async (req, res) => {
  const scope = credentials(req);
  if (!scope) { res.status(404).json({ error: "workflow_unavailable" }); return; }
  const input = commandInput.safeParse(req.body);
  const key = keySchema.safeParse(req.header("idempotency-key"));
  if (!input.success || !key.success) { res.status(400).json({ error: "invalid_workflow_request" }); return; }
  const body = JSON.stringify(input.data.input);
  // PostgreSQL jsonb::text adds whitespace, so measure the persisted representation before inserting.
  if (Buffer.byteLength(body) > 8192) { res.status(413).json({ error: "workflow_input_too_large" }); return; }
  try {
    const { rows: [row] } = await pool.query<{ result: { error?: string } | null }>(
      `SELECT CASE WHEN octet_length(($5::jsonb)::text) > 8192
        THEN jsonb_build_object('error','workflow_input_too_large')
        ELSE research.start_api_workflow($1,$2,$3,$4,$5::jsonb) END AS result`,
      [scope.channel, scope.workflow, scope.hash, key.data, body],
    );
    if (!row?.result) { res.status(404).json({ error: "workflow_unavailable" }); return; }
    const status = row.result.error === "workflow_run_limit" ? 429
      : row.result.error === "workflow_input_too_large" ? 413
      : ["required_input_missing", "unexpected_input_fields"].includes(row.result.error ?? "") ? 400
      : row.result.error ? 409 : 202;
    if (status === 429) res.set("Retry-After", "60");
    res.status(status).json(row.result);
  } catch {
    res.status(503).json({ error: "workflow_api_unavailable" });
  }
});

workflowApi.get(runBase + "/:runId", async (req, res) => {
  const scope = credentials(req);
  const run = z.uuid().safeParse(req.params.runId);
  if (!scope || !run.success) { res.status(404).json({ error: "run_unavailable" }); return; }
  try {
    const { rows: [row] } = await pool.query<{ result: object | null }>(
      "SELECT research.read_api_workflow_run($1,$2,$3,$4) AS result",
      [scope.channel, scope.workflow, run.data, scope.hash],
    );
    if (!row?.result) { res.status(404).json({ error: "run_unavailable" }); return; }
    res.json(row.result);
  } catch {
    res.status(503).json({ error: "workflow_api_unavailable" });
  }
});

type PendingRun = { run_id: string; workspace_id: string; release_channel: Channel };

async function relay() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<PendingRun>("SELECT * FROM research.pending_api_workflow_dispatch()");
    for (const row of rows) {
      await publishWorkflowDispatch(row.release_channel, row.workspace_id, row.run_id);
      await client.query("SELECT research.mark_api_workflow_dispatched($1)", [row.run_id]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function startWorkflowRelay() {
  let active: Promise<void> | undefined;
  let nextCleanup = 0;
  let nextWarning = 0;
  const interval = setInterval(() => {
    active ??= (async () => {
      if (Date.now() >= nextCleanup) {
        await pool.query("SELECT research.reap_api_workflow_runs()");
        nextCleanup = Date.now() + 60_000;
      }
      await relay();
    })().catch(() => {
      if (Date.now() >= nextWarning) {
        console.warn("[research-api] workflow dispatch delayed");
        nextWarning = Date.now() + 60_000;
      }
    }).finally(() => { active = undefined; });
  }, 2000);
  interval.unref();
  return async () => {
    clearInterval(interval);
    await active;
  };
}

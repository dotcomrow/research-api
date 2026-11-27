import assert from "node:assert/strict";
import test from "node:test";
import { resolveArtifactInvestigationTarget } from "../src/investigation.js";

test("artifact investigations use successful AI extraction output as the search seed", () => {
  const resolved = resolveArtifactInvestigationTarget({
    artifact_id: "11111111-1111-4111-8111-111111111111",
    title: "Raw source title",
    summary_text: "A summary derived from the extracted material.",
    analysis_result: {
      custom_extraction: {
        status: "succeeded",
        output_format: "json",
        output: {
          customer_problem: "Teams lose inspection evidence when they work offline.",
          requested_capability: "Reliable offline sync"
        },
        chat_id: "chat-123"
      }
    }
  });

  assert.equal(resolved.context.analysis_source, "task-ai-extraction");
  assert.match(resolved.searchText, /Teams lose inspection evidence/);
  assert.match(resolved.searchText, /Reliable offline sync/);
  assert.equal(resolved.context.ai_extraction_chat_id, "chat-123");
});

test("artifact investigations fall back to the processed summary when extraction did not succeed", () => {
  const resolved = resolveArtifactInvestigationTarget({
    artifact_id: "22222222-2222-4222-8222-222222222222",
    title: "Raw source title",
    summary_text: "Processed evidence summary",
    analysis_result: { custom_extraction: { status: "invalid-json" } }
  });

  assert.equal(resolved.searchText, "Processed evidence summary");
  assert.equal(resolved.context.analysis_source, "artifact-analysis-summary");
});

test("artifact investigation search seeds are bounded for downstream connectors", () => {
  const resolved = resolveArtifactInvestigationTarget({
    artifact_id: "33333333-3333-4333-8333-333333333333",
    title: "Raw source title",
    summary_text: null,
    analysis_result: { custom_extraction: { status: "succeeded", output: "x".repeat(600) } }
  });

  assert.ok(resolved.searchText.length <= 280);
  assert.match(resolved.searchText, /…$/);
});

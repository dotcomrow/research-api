import assert from "node:assert/strict";
import test from "node:test";

process.env.DB_HOST ??= "database.test";
process.env.DB_USER ??= "research";
process.env.DB_PASSWORD ??= "test";
process.env.KAFKA_BROKERS ??= "kafka.test:9092";
process.env.OIDC_ISSUERS ??= "https://issuer.test";

const { listOpenWebUiResearchQuestions, normalizeOpenWebUiResearchChat } = await import("../src/openwebui.js");

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

test("normalizes a legacy OpenWebUI research chat without reading database content", () => {
  const result = normalizeOpenWebUiResearchChat({
    id: "chat-1",
    user_id: "user-1",
    title: "Research answer: What changed?",
    created_at: 1_700_000_000,
    updated_at: 1_700_000_010,
    variables: {
      workspace_id: "workspace-1",
      project_id: "project-1",
      question_id: "question-1"
    },
    chat: {
      models: ["qwen3:14b"],
      messages: [
        { role: "user", content: "Answer using evidence.\n\nQuestion: What changed?\n\nEvidence:\n" },
        { role: "assistant", content: "There is not enough evidence." }
      ]
    }
  });

  assert.equal(result?.workspaceId, "workspace-1");
  assert.equal(result?.question.question_text, "What changed?");
  assert.equal(result?.question.answer_text, "There is not enough evidence.");
  assert.equal(result?.question.source, "openwebui");
  assert.equal(result?.answer?.model_ref, "qwen3:14b");
  assert.deepEqual(result?.citations, []);
});

test("normalizes OpenWebUI-owned question, answer, confidence, and citations", () => {
  const result = normalizeOpenWebUiResearchChat({
    id: "chat-2",
    user_id: "user-1",
    title: "Research answer: Why do scans fail?",
    created_at: 1_700_000_000,
    updated_at: 1_700_000_010,
    variables: {
      kind: "research-answer",
      workspace_id: "workspace-1",
      project_id: "project-1",
      question_id: "question-2",
      question_text: "Why do scans fail?",
      model_ref: "qwen3:14b",
      confidence: 0.8,
      citations: [{
        ordinal: 1,
        evidence_item_id: "evidence-1",
        excerpt: "Scheduled scans can fail silently.",
        artifact_title: "Platform verification",
        canonical_url: "https://example.test/source"
      }]
    },
    chat: {
      models: ["qwen3:14b"],
      messages: [
        { role: "user", content: "Why do scans fail?" },
        { role: "assistant", content: "The evidence reports silent failures. [1]" }
      ]
    }
  });

  assert.equal(result?.question.question_text, "Why do scans fail?");
  assert.equal(result?.question.confidence, 0.8);
  assert.equal(result?.answer?.answer_text, "The evidence reports silent failures. [1]");
  assert.equal(result?.citations[0]?.evidence_item_id, "evidence-1");
  assert.equal(result?.citations[0]?.canonical_url, "https://example.test/source");
});

test("lists displayed question history from the authenticated user's OpenWebUI chats", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/token")) return jsonResponse({ access_token: "openwebui-token", user_id: "user-1" });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer openwebui-token");
    if (url.endsWith("/api/v1/chats/tags")) return jsonResponse([]);
    if (url.includes("/api/v1/chats/search")) {
      return jsonResponse(url.includes("page=1")
        ? [
          { id: "chat-2", title: "Research answer: Why do scans fail?", created_at: 1_700_000_000, updated_at: 1_700_000_010 },
          { id: "other-project", title: "Research answer: Other project", created_at: 1_700_000_000, updated_at: 1_700_000_010 },
          { id: "other-user", title: "Research answer: Other user", created_at: 1_700_000_000, updated_at: 1_700_000_010 }
        ]
        : []);
    }
    if (url.includes("/api/v1/chats/")) {
      const id = url.split("/").at(-1);
      return jsonResponse({
        id,
        user_id: id === "other-user" ? "user-2" : "user-1",
        title: "Research answer: Why do scans fail?",
        created_at: 1_700_000_000,
        updated_at: 1_700_000_010,
        variables: {
          workspace_id: "workspace-1",
          project_id: id === "other-project" ? "project-2" : "project-1",
          question_id: id === "chat-2" ? "question-2" : `question-${id}`,
          question_text: "Why do scans fail?"
        },
        chat: { models: ["qwen3:14b"], messages: [{ role: "user", content: "Why do scans fail?" }, { role: "assistant", content: "Silent failures recur." }] }
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const result = await listOpenWebUiResearchQuestions({
      subjectToken: "keycloak-token",
      workspaceId: "workspace-1",
      projectId: "project-1"
    });
    assert.equal(result.length, 1);
    assert.equal(result[0]?.question.id, "question-2");
    assert.equal(result[0]?.question.source, "openwebui");
    assert.equal(result[0]?.answer?.answer_text, "Silent failures recur.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("filters OpenWebUI candidates before paginating saved question history", async () => {
  const originalFetch = globalThis.fetch;
  const validHeader = {
    id: "saved-question",
    title: "Research answer: What remains visible?",
    created_at: 1_700_000_000,
    updated_at: 1_700_000_010
  };
  const unrelatedHeaders = Array.from({ length: 24 }, (_, index) => ({
    id: `unrelated-${index}`,
    title: "Research summary from collected evidence",
    created_at: 1_700_001_000 - index,
    updated_at: 1_700_001_000 - index
  }));

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/token")) return jsonResponse({ access_token: "openwebui-token", user_id: "user-1" });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer openwebui-token");
    if (url.endsWith("/api/v1/chats/tags")) return jsonResponse([...unrelatedHeaders, validHeader]);
    if (url.includes("/api/v1/chats/search")) {
      return jsonResponse(url.includes("page=1") ? [...unrelatedHeaders, validHeader] : []);
    }
    if (url.includes("/api/v1/chats/")) {
      const id = url.split("/").at(-1);
      const valid = id === validHeader.id;
      return jsonResponse({
        id,
        user_id: "user-1",
        title: valid ? validHeader.title : "Research summary from collected evidence",
        created_at: valid ? validHeader.created_at : 1_700_001_000,
        updated_at: valid ? validHeader.updated_at : 1_700_001_000,
        variables: valid ? {
          workspace_id: "workspace-1",
          project_id: "project-1",
          question_id: "question-1",
          question_text: "What remains visible?"
        } : {
          workspace_id: "workspace-1",
          project_id: "project-1"
        },
        chat: valid
          ? { models: ["qwen3:14b"], messages: [{ role: "user", content: "What remains visible?" }, { role: "assistant", content: "The saved answer remains visible." }] }
          : { models: ["qwen3:14b"], messages: [] }
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const result = await listOpenWebUiResearchQuestions({
      subjectToken: "keycloak-token",
      workspaceId: "workspace-1",
      projectId: "project-1",
      limit: 21,
      offset: 0
    });
    assert.equal(result.length, 1);
    assert.equal(result[0]?.question.id, "question-1");
    assert.equal(result[0]?.question.question_text, "What remains visible?");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

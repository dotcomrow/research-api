import { config } from "./config.js";

type JsonRecord = Record<string, unknown>;

type TokenExchangeResponse = {
  access_token?: unknown;
  user_id?: unknown;
};

type OpenWebUiSession = {
  accessToken: string;
  userId: string;
};

type OpenWebUiChatHeader = {
  id: string;
  title: string;
  updated_at: number;
  created_at: number;
};

type OpenWebUiChat = OpenWebUiChatHeader & {
  user_id: string;
  chat: JsonRecord;
  variables: JsonRecord;
};

export type OpenWebUiResearchQuestion = {
  workspaceId: string;
  question: {
    id: string;
    project_id: string;
    question_text: string;
    status: string;
    created_at: string;
    answered_at: string | null;
    answer_id: string | null;
    answer_text: string | null;
    model_ref: string | null;
    confidence: number | null;
    source: "openwebui";
  };
  answer: {
    id: string;
    answer_text: string;
    model_ref: string;
    confidence: number;
    status: string;
    source: "openwebui";
  } | null;
  citations: Array<{
    ordinal: number;
    claim_text: string | null;
    evidence_item_id: string;
    excerpt: string | null;
    artifact_title: string | null;
    canonical_url: string | null;
  }>;
};

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoFromEpoch(value: unknown): string {
  const epoch = numberValue(value) ?? 0;
  return new Date(epoch > 10_000_000_000 ? epoch : epoch * 1000).toISOString();
}

async function exchangeOpenWebUiToken(subjectToken: string): Promise<OpenWebUiSession> {
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: subjectToken,
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token"
  });
  const response = await fetch(`${config.OPENWEBUI_AUTH_BRIDGE_URL.replace(/\/$/, "")}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form,
    signal: AbortSignal.timeout(config.OPENWEBUI_IDENTITY_TIMEOUT_MS)
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw Object.assign(new Error(`openwebui_identity_provisioning_failed: HTTP ${response.status} ${detail}`), { statusCode: 503 });
  }
  const result = await response.json() as TokenExchangeResponse;
  if (typeof result.access_token !== "string" || !result.access_token) {
    throw Object.assign(new Error("openwebui_identity_provisioning_failed: token missing"), { statusCode: 503 });
  }
  if (typeof result.user_id !== "string" || !result.user_id) {
    throw Object.assign(new Error("openwebui_identity_provisioning_failed: user_id missing"), { statusCode: 503 });
  }
  return { accessToken: result.access_token, userId: result.user_id };
}

async function openWebUiJson(session: OpenWebUiSession, path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(`${config.OPENWEBUI_BASE_URL.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers
    },
    signal: AbortSignal.timeout(config.OPENWEBUI_IDENTITY_TIMEOUT_MS)
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw Object.assign(new Error(`openwebui_chat_request_failed: HTTP ${response.status} ${detail}`), { statusCode: 503 });
  }
  return response.json();
}

async function chatHeadersByTag(session: OpenWebUiSession, tag: string): Promise<OpenWebUiChatHeader[]> {
  const result = await openWebUiJson(session, "/api/v1/chats/tags", {
    method: "POST",
    body: JSON.stringify({ name: tag, skip: 0, limit: 200 })
  });
  return Array.isArray(result) ? result as OpenWebUiChatHeader[] : [];
}

async function legacyResearchChatHeaders(session: OpenWebUiSession): Promise<OpenWebUiChatHeader[]> {
  const collected: OpenWebUiChatHeader[] = [];
  for (let page = 1; page <= 10 && collected.length < 200; page += 1) {
    const result = await openWebUiJson(session,
      `/api/v1/chats/search?text=${encodeURIComponent("Research answer:")}&page=${page}`);
    const pageItems = Array.isArray(result) ? result as OpenWebUiChatHeader[] : [];
    if (pageItems.length === 0) break;
    collected.push(...pageItems.filter((item) => /^Research answer:\s*/i.test(item.title)));
  }
  return collected.slice(0, 200);
}

async function researchChatHeaders(session: OpenWebUiSession, tags: string[]): Promise<OpenWebUiChatHeader[]> {
  const groups = await Promise.all([
    ...tags.map((tag) => chatHeadersByTag(session, tag)),
    legacyResearchChatHeaders(session)
  ]);
  const unique = new Map<string, OpenWebUiChatHeader>();
  for (const item of groups.flat()) if (stringValue(item.id)) unique.set(item.id, item);
  return [...unique.values()].sort((left, right) => right.created_at - left.created_at);
}

async function chatDetails(session: OpenWebUiSession, headers: OpenWebUiChatHeader[]): Promise<OpenWebUiChat[]> {
  const details: OpenWebUiChat[] = [];
  for (let offset = 0; offset < headers.length; offset += 8) {
    const batch = await Promise.all(headers.slice(offset, offset + 8).map(async (header) => {
      const value = await openWebUiJson(session, `/api/v1/chats/${encodeURIComponent(header.id)}`);
      return record(value) as OpenWebUiChat;
    }));
    details.push(...batch);
  }
  return details;
}

function storedQuestionText(chat: OpenWebUiChat, messages: JsonRecord[]): string {
  const fromVariables = stringValue(chat.variables.question_text);
  if (fromVariables) return fromVariables;
  const userMessage = messages.find((message) => message.role === "user");
  const content = stringValue(userMessage?.content);
  if (content) {
    const legacy = content.match(/(?:^|\n)Question:\s*([\s\S]*?)(?:\n\nEvidence:|$)/i)?.[1]?.trim();
    if (legacy) return legacy;
    return content;
  }
  return chat.title.replace(/^Research answer:\s*/i, "").trim();
}

function storedCitations(value: unknown): OpenWebUiResearchQuestion["citations"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry, index) => {
    const item = record(entry);
    const evidenceItemId = stringValue(item.evidence_item_id);
    if (!evidenceItemId) return [];
    return [{
      ordinal: numberValue(item.ordinal) ?? index + 1,
      claim_text: stringValue(item.claim_text),
      evidence_item_id: evidenceItemId,
      excerpt: stringValue(item.excerpt),
      artifact_title: stringValue(item.artifact_title),
      canonical_url: stringValue(item.canonical_url)
    }];
  });
}

export function normalizeOpenWebUiResearchChat(chat: OpenWebUiChat): OpenWebUiResearchQuestion | null {
  const variables = record(chat.variables);
  const questionId = stringValue(variables.question_id);
  const workspaceId = stringValue(variables.workspace_id);
  const projectId = stringValue(variables.project_id);
  if (!questionId || !workspaceId || !projectId) return null;
  const chatData = record(chat.chat);
  const messages = Array.isArray(chatData.messages) ? chatData.messages.map(record) : [];
  const assistant = [...messages].reverse().find((message) => message.role === "assistant");
  const answerText = stringValue(assistant?.content);
  const models = Array.isArray(chatData.models) ? chatData.models : [];
  const modelRef = stringValue(variables.model_ref) ?? stringValue(models[0]);
  const confidence = numberValue(variables.confidence) ?? (answerText ? 0 : null);
  const createdAt = isoFromEpoch(chat.created_at);
  const answeredAt = answerText ? isoFromEpoch(chat.updated_at) : null;
  const questionText = storedQuestionText(chat, messages);
  return {
    workspaceId,
    question: {
      id: questionId,
      project_id: projectId,
      question_text: questionText,
      status: answerText ? "answered" : "answering",
      created_at: createdAt,
      answered_at: answeredAt,
      answer_id: answerText ? chat.id : null,
      answer_text: answerText,
      model_ref: modelRef,
      confidence,
      source: "openwebui"
    },
    answer: answerText ? {
      id: chat.id,
      answer_text: answerText,
      model_ref: modelRef ?? "unknown",
      confidence: confidence ?? 0,
      status: "ready",
      source: "openwebui"
    } : null,
    citations: storedCitations(variables.citations)
  };
}

export async function provisionOpenWebUiUser(subjectToken: string): Promise<{ userId: string }> {
  const session = await exchangeOpenWebUiToken(subjectToken);
  return { userId: session.userId };
}

export async function listOpenWebUiResearchQuestions(input: {
  subjectToken: string;
  workspaceId: string;
  projectId: string;
  limit?: number;
  offset?: number;
}): Promise<OpenWebUiResearchQuestion[]> {
  const session = await exchangeOpenWebUiToken(input.subjectToken);
  const headers = await researchChatHeaders(session, [`suncoast-project-${input.projectId}`]);
  const offset = Math.max(0, input.offset ?? 0);
  const limit = Math.max(1, input.limit ?? 50);
  const required = offset + limit;
  const matches: OpenWebUiResearchQuestion[] = [];

  for (let headerOffset = 0; headerOffset < headers.length && matches.length < required; headerOffset += 8) {
    const details = await chatDetails(session, headers.slice(headerOffset, headerOffset + 8));
    for (const chat of details) {
      if (chat.user_id !== session.userId) continue;
      const value = normalizeOpenWebUiResearchChat(chat);
      if (!value || value.question.project_id !== input.projectId || value.workspaceId !== input.workspaceId) continue;
      matches.push(value);
    }
  }

  return matches.slice(offset, required);
}

export async function getOpenWebUiResearchQuestion(input: {
  subjectToken: string;
  workspaceId: string;
  questionId: string;
}): Promise<OpenWebUiResearchQuestion | null> {
  const session = await exchangeOpenWebUiToken(input.subjectToken);
  const headers = await researchChatHeaders(session, [`suncoast-question-${input.questionId}`]);
  const details = await chatDetails(session, headers);
  const chat = details.find((candidate) => candidate.user_id === session.userId
    && stringValue(record(candidate.variables).workspace_id) === input.workspaceId
    && stringValue(record(candidate.variables).question_id) === input.questionId);
  return chat ? normalizeOpenWebUiResearchChat(chat) : null;
}

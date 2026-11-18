import { config } from "./config.js";

type TokenExchangeResponse = {
  access_token?: unknown;
  user_id?: unknown;
};

export async function provisionOpenWebUiUser(subjectToken: string): Promise<{ userId: string }> {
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
  return { userId: result.user_id };
}

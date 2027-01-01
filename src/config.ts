import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  BILLING_PRODUCTION_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  BILLING_PREVIEW_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  BILLING_PREVIEW_COLLECTION_CLEANUP_URL: z.url().optional(),
  BILLING_PREVIEW_CHAT_CLEANUP_URL: z.url().optional(),
  DB_HOST: z.string().min(1),
  DB_PORT: z.coerce.number().int().positive().default(5433),
  DB_NAME: z.string().min(1).default("research"),
  DB_SSLMODE: z.enum(["disable", "require"]).default("disable"),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string(),
  KAFKA_BROKERS: z.string().min(1),
  KAFKA_SECURITY_PROTOCOL: z.enum(["PLAINTEXT", "SASL_PLAINTEXT", "SASL_SSL"]).default("SASL_PLAINTEXT"),
  KAFKA_SASL_MECHANISM: z.enum(["plain", "scram-sha-256", "scram-sha-512"]).default("scram-sha-256"),
  KAFKA_SASL_USERNAME: z.string().default(""),
  KAFKA_SASL_PASSWORD: z.string().default(""),
  OIDC_ISSUERS: z.string().min(1),
  OIDC_AUDIENCES: z.string().default(""),
  REQUIRED_MEMBERSHIP_ROLE: z.string().default(""),
  PREVIEW_MEMBERSHIP_ROLE: z.string().trim().toLowerCase().default(""),
  PREVIEW_OIDC_ISSUER: z.string().default(""),
  OPENAPI_SERVER_URL: z.string().default("/research"),
  OPENWEBUI_IDENTITY_ENABLED: z.string().default("false").transform((value) => value.toLowerCase() === "true"),
  OPENWEBUI_BASE_URL: z.string().url().default("http://open-webui.ollama.svc.cluster.local:80"),
  OPENWEBUI_AUTH_BRIDGE_URL: z.string().url().default("http://openwebui-auth-bridge.ollama.svc.cluster.local:8080"),
  OPENWEBUI_IDENTITY_TIMEOUT_MS: z.coerce.number().int().positive().default(10000)
});

const parsed = schema.parse(process.env);

export const config = {
  ...parsed,
  kafkaBrokers: parsed.KAFKA_BROKERS.split(",").map((value) => value.trim()).filter(Boolean),
  oidcIssuers: parsed.OIDC_ISSUERS.split(",").map((value) => value.trim().replace(/\/$/, "")).filter(Boolean),
  oidcAudiences: parsed.OIDC_AUDIENCES.split(",").map((value) => value.trim()).filter(Boolean),
  requiredMembershipRole: parsed.REQUIRED_MEMBERSHIP_ROLE.trim().toLowerCase()
};

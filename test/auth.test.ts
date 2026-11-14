import assert from "node:assert/strict";
import test from "node:test";

process.env.DB_HOST = "localhost";
process.env.DB_USER = "test";
process.env.DB_PASSWORD = "test";
process.env.KAFKA_BROKERS = "localhost:9092";
process.env.OIDC_ISSUERS = "https://auth.example.test/realms/test";

const { extractBearer, principalSubject } = await import("../src/auth.js");

test("extractBearer accepts one bearer token", () => {
  assert.equal(extractBearer("Bearer abc.def.ghi"), "abc.def.ghi");
  assert.equal(extractBearer("bearer token"), "token");
});

test("extractBearer rejects missing and malformed values", () => {
  assert.equal(extractBearer(undefined), null);
  assert.equal(extractBearer("Basic abc"), null);
  assert.equal(extractBearer("Bearer a b"), null);
});

test("principalSubject scopes an identity by its token issuer", () => {
  assert.equal(
    principalSubject({ issuer: "https://auth.example.test/realms/internal", subject: "user-123" }),
    "https://auth.example.test/realms/internal#user-123"
  );
});

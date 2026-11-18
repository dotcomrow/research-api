import assert from "node:assert/strict";
import test from "node:test";

process.env.DB_HOST = "localhost";
process.env.DB_USER = "test";
process.env.DB_PASSWORD = "test";
process.env.KAFKA_BROKERS = "localhost:9092";
process.env.OIDC_ISSUERS = "https://auth.example.test/realms/test";

const { extractBearer, hasRequiredMembershipRole, membershipRoles, principalSubject } = await import("../src/auth.js");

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

test("membershipRoles reads normalized Suncoast membership claims", () => {
  assert.deepEqual(
    [...membershipRoles({ suncoast_roles: ["research_application_users", "Another_Role"] })].sort(),
    ["another_role", "research_application_users"]
  );
  assert.deepEqual(
    [...membershipRoles({ suncoast: { roles: ["research_application_users"] } })],
    ["research_application_users"]
  );
});

test("hasRequiredMembershipRole fails closed when the required group is absent", () => {
  assert.equal(
    hasRequiredMembershipRole({ suncoast_roles: ["research_application_users"] }, "research_application_users"),
    true
  );
  assert.equal(hasRequiredMembershipRole({ suncoast_roles: ["other_group"] }, "research_application_users"), false);
  assert.equal(hasRequiredMembershipRole({}, "research_application_users"), false);
  assert.equal(hasRequiredMembershipRole({}, ""), true);
});

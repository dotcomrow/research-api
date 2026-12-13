import assert from "node:assert/strict";
import test from "node:test";

process.env.DB_HOST = "localhost";
process.env.DB_USER = "test";
process.env.DB_PASSWORD = "test";
process.env.KAFKA_BROKERS = "localhost:9092";
process.env.OIDC_ISSUERS = "https://auth.example.test/realms/test";

const { extractBearer, hasPreviewMembership, hasRequiredMembershipRole, membershipRoles, principalSubject, resolveResearchChannel, stableIdentityId } = await import("../src/auth.js");

test("extractBearer accepts one bearer token", () => {
  assert.equal(extractBearer("Bearer abc.def.ghi"), "abc.def.ghi");
  assert.equal(extractBearer("bearer token"), "token");
});

test("extractBearer rejects missing and malformed values", () => {
  assert.equal(extractBearer(undefined), null);
  assert.equal(extractBearer("Basic abc"), null);
  assert.equal(extractBearer("Bearer a b"), null);
});

test("principalSubject uses the rebuild-stable Suncoast identity", () => {
  assert.equal(principalSubject({ subject: "github:123456789" }), "github:123456789");
});

test("stableIdentityId requires the canonical identity claim", () => {
  assert.equal(stableIdentityId({ suncoast_identity_id: " google:abc123 " }), "google:abc123");
  assert.equal(stableIdentityId({ sub: "keycloak-generated-uuid" }), null);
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

test("a preview request requires its own Google membership and external issuer", () => {
  const issuer = "https://auth.example.test/realms/external";
  const group = "suncoast-research-preview-testers";
  const claims = { iss: issuer, suncoast_identity_id: "google:fixture", suncoast_roles: [group] };
  assert.equal(resolveResearchChannel(undefined), "prod");
  assert.equal(resolveResearchChannel("preview"), "preview");
  assert.equal(resolveResearchChannel("preview, prod"), null);
  assert.equal(hasPreviewMembership(claims, issuer, group), true);
  assert.equal(hasRequiredMembershipRole(claims, "research_application_users"), false);
  assert.equal(hasPreviewMembership({ ...claims, suncoast_roles: ["research_application_users"] }, issuer, group), false);
  assert.equal(hasPreviewMembership(claims, issuer + "-internal", group), false);
  assert.equal(hasPreviewMembership({ ...claims, suncoast_identity_id: "github:fixture" }, issuer, group), false);
  assert.equal(hasPreviewMembership(claims, issuer, ""), false);
});

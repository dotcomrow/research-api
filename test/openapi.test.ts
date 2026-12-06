import assert from "node:assert/strict";
import test from "node:test";

process.env.DB_HOST ??= "database.test";
process.env.DB_USER ??= "research";
process.env.DB_PASSWORD ??= "test";
process.env.KAFKA_BROKERS ??= "kafka.test:9092";
process.env.OIDC_ISSUERS ??= "https://issuer.test";

const { openApiSpec } = await import("../src/openapi.js");

test("every HTTP operation has a stable unique operationId", () => {
  const operationIds: string[] = [];
  for (const methods of Object.values(openApiSpec.paths)) {
    for (const operation of Object.values(methods)) {
      assert.equal(typeof operation.operationId, "string");
      assert.ok(operation.operationId.length > 0);
      operationIds.push(operation.operationId);
    }
  }
  assert.equal(new Set(operationIds).size, operationIds.length);
});

test("workspace and project operations retain the action names used by the MFE", () => {
  assert.equal(openApiSpec.paths["/v1/workspaces"].get.operationId, "listWorkspaces");
  assert.equal(openApiSpec.paths["/v1/workspaces"].post.operationId, "createWorkspace");
  assert.equal(openApiSpec.paths["/v1/projects"].get.operationId, "listProjects");
  assert.equal(openApiSpec.paths["/v1/projects"].post.operationId, "createProject");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}"].delete.operationId, "deleteProject");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/deletion-impact"].get.operationId, "getProjectDeletionImpact");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/policy-rules"].get.operationId, "listProjectPolicyRules");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/policy-rules"].post.operationId, "createProjectPolicyRule");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/policy-rules/{ruleId}"].patch.operationId, "updateProjectPolicyRule");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/policy-rules/{ruleId}"].delete.operationId, "deleteProjectPolicyRule");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/policy-re-evaluations"].post.operationId, "reevaluateProjectPolicy");
});

test("investigation and continuous-research operations retain the action names used by the MFE", () => {
  assert.equal(openApiSpec.paths["/v1/investigation-recipes"].get.operationId, "listInvestigationRecipes");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/investigations"].get.operationId, "listInvestigations");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/investigations"].post.operationId, "createInvestigation");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/programs"].get.operationId, "listResearchPrograms");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/programs"].post.operationId, "createResearchProgram");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/programs/{programId}"].patch.operationId, "updateResearchProgram");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/programs/{programId}/frontier"].get.operationId, "listDiscoveryFrontier");
  assert.match(openApiSpec.paths["/v1/projects/{projectId}/programs/{programId}/frontier"].get.summary, /paginated/i);
});

test("paged research feeds expose the finding detail operation used for on-demand evidence", () => {
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/opportunities"].get.operationId, "listOpportunities");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/opportunities/{opportunityId}"].get.operationId, "getOpportunity");
  assert.equal(openApiSpec.paths["/v1/projects/{projectId}/questions"].get.operationId, "listQuestions");
});

test("collection tasks expose stable edit and delete operations", () => {
  const taskPath = openApiSpec.paths["/v1/projects/{projectId}/collection-specs/{specId}"];
  assert.equal(taskPath.patch.operationId, "updateResearchTask");
  assert.equal(taskPath.delete.operationId, "deleteResearchTask");
});

test("collection task creation documents flexible APIs, authenticated web, video, and AI extraction", () => {
  const operation = openApiSpec.paths["/v1/projects/{projectId}/sources"]?.post;
  assert.match(operation?.summary ?? "", /JSON\/XML\/plain-text API/);
  assert.match(operation?.summary ?? "", /authenticated web/);
  assert.match(operation?.summary ?? "", /video transcript/);
  assert.match(operation?.summary ?? "", /OpenWebUI extraction/);
});

test("storage operations expose usage and preview-safe cleanup rules", () => {
  assert.equal(openApiSpec.paths["/v1/storage/entitlement"].get.operationId, "getStorageEntitlement");
  assert.equal(openApiSpec.paths["/v1/storage/usage"].get.operationId, "getStorageUsage");
  assert.equal(openApiSpec.paths["/v1/storage/cleanup-rules"].get.operationId, "listStorageCleanupRules");
  assert.equal(openApiSpec.paths["/v1/storage/cleanup-rules"].post.operationId, "createStorageCleanupRule");
  assert.equal(openApiSpec.paths["/v1/storage/cleanup-rules/{ruleId}/preview"].get.operationId, "previewStorageCleanupRule");
});

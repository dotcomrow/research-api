import { config } from "./config.js";

export const openApiSpec = {
  openapi: "3.1.0",
  info: { title: "Suncoast Research API", version: "0.1.0" },
  servers: [{ url: config.OPENAPI_SERVER_URL }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      workflowKey: { type: "http", scheme: "bearer", description: "Workflow key generated in Signal." },
    },
    parameters: {
      workspace: { name: "X-Workspace-ID", in: "header", required: true, schema: { type: "string", format: "uuid" } }
    }
  },
  paths: {
    "/v1/workflows/{channel}/{workflowId}/runs": {
      post: {
        servers: [{ url: "https://api.suncoast.systems/research" }],
        operationId: "startApiWorkflow", summary: "Queue one run of an API-triggered Signal workflow",
        security: [{ workflowKey: [] }],
        parameters: [
          { name: "channel", in: "path", required: true, schema: { type: "string", enum: ["preview", "production"] } },
          { name: "workflowId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 128 } },
        ],
        requestBody: { required: true, content: { "application/json": {
          schema: { type: "object", required: ["input"], additionalProperties: false, properties: { input: { type: "object" } } },
        } } },
        responses: {
          "202": { description: "Run accepted or previously accepted for this key" },
          "400": { description: "Invalid key or input" }, "404": { description: "Workflow unavailable" },
          "409": { description: "Workflow paused or key used with different input" },
          "413": { description: "Workflow input exceeds the size limit" }, "429": { description: "Workflow run limit reached" },
        },
      },
    },
    "/v1/workflows/{channel}/{workflowId}/runs/{runId}": {
      get: {
        parameters: [
          { name: "channel", in: "path", required: true, schema: { type: "string", enum: ["preview", "production"] } },
          { name: "workflowId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "runId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
        ],
        servers: [{ url: "https://api.suncoast.systems/research" }],
        operationId: "getApiWorkflowRun", summary: "Read a run's state and mapped output",
        security: [{ workflowKey: [] }],
        responses: { "200": { description: "Run state and mapped output" }, "404": { description: "Run unavailable" } },
      },
    },
    "/healthz": { get: { operationId: "healthCheck", security: [], responses: { "200": { description: "Process is alive" } } } },
    "/readyz": { get: { operationId: "readinessCheck", security: [], responses: { "200": { description: "Database is ready" } } } },
    "/v1/workspaces": {
      get: { operationId: "listWorkspaces", summary: "List workspaces available to the authenticated principal", responses: { "200": { description: "Workspaces" } } },
      post: { operationId: "createWorkspace", summary: "Create a workspace", responses: { "201": { description: "Created" } } }
    },
    "/v1/projects": {
      get: { operationId: "listProjects", summary: "List projects", parameters: [{ $ref: "#/components/parameters/workspace" }], responses: { "200": { description: "Projects" } } },
      post: { operationId: "createProject", summary: "Create a project", parameters: [{ $ref: "#/components/parameters/workspace" }], responses: { "201": { description: "Created" } } }
    },
    "/v1/projects/{projectId}": {
      get: { operationId: "getProject", summary: "Get a project and live counts", responses: { "200": { description: "Project" } } },
      delete: { operationId: "deleteProject", summary: "Permanently delete a project after exact-name confirmation", responses: { "200": { description: "Deleted" }, "403": { description: "Workspace administrator required" }, "409": { description: "Confirmation mismatch" } } }
    },
    "/v1/projects/{projectId}/deletion-impact": { get: { operationId: "getProjectDeletionImpact", summary: "Preview the records affected by permanent project deletion", responses: { "200": { description: "Deletion impact" }, "403": { description: "Workspace administrator required" } } } },
    "/v1/storage/entitlement": { get: { operationId: "getStorageEntitlement", summary: "Resolve the authenticated user's Google Groups storage tier", responses: { "200": { description: "Storage entitlement" } } } },
    "/v1/storage/usage": { get: { operationId: "getStorageUsage", summary: "Measure all logical user data stored by the selected workspace", responses: { "200": { description: "Storage usage and quota" }, "403": { description: "Storage tier membership required" } } } },
    "/v1/storage/cleanup-rules": {
      get: { operationId: "listStorageCleanupRules", summary: "List workspace storage cleanup rules", responses: { "200": { description: "Cleanup rules" } } },
      post: { operationId: "createStorageCleanupRule", summary: "Create a preview-only storage cleanup rule", responses: { "201": { description: "Draft cleanup rule" }, "403": { description: "Workspace administrator required" } } }
    },
    "/v1/storage/cleanup-rules/{ruleId}/preview": { get: { operationId: "previewStorageCleanupRule", summary: "Estimate the artifacts and bytes a cleanup rule would reclaim without deleting data", responses: { "200": { description: "Cleanup preview" }, "404": { description: "Rule not found" } } } },
    "/v1/projects/{projectId}/policy-rules": {
      get: { operationId: "listProjectPolicyRules", summary: "List the versioned Drools policy rules for a project", responses: { "200": { description: "Policy rules" } } },
      post: { operationId: "createProjectPolicyRule", summary: "Create a project policy rule", responses: { "201": { description: "Created" }, "403": { description: "Workspace administrator required" } } }
    },
    "/v1/projects/{projectId}/policy-rules/{ruleId}": {
      patch: { operationId: "updateProjectPolicyRule", summary: "Update and version a project policy rule", responses: { "200": { description: "Updated" }, "409": { description: "Version conflict" } } },
      delete: { operationId: "deleteProjectPolicyRule", summary: "Soft-delete and version a project policy rule", responses: { "200": { description: "Deleted" }, "409": { description: "Version conflict" } } }
    },
    "/v1/projects/{projectId}/policy-rules/{ruleId}/versions": { get: { operationId: "listProjectPolicyRuleVersions", summary: "List immutable policy rule versions", responses: { "200": { description: "Rule versions" } } } },
    "/v1/projects/{projectId}/policy-re-evaluations": { post: { operationId: "reevaluateProjectPolicy", summary: "Re-evaluate existing analyzed evidence without recollecting sources", responses: { "202": { description: "Queued" }, "403": { description: "Workspace administrator required" } } } },
    "/v1/source-types": { get: { operationId: "listSourceTypes", summary: "List source types", responses: { "200": { description: "Source types" } } } },
    "/v1/investigation-recipes": { get: { operationId: "listInvestigationRecipes", summary: "List reusable research expansion recipes", responses: { "200": { description: "Recipes" } } } },
    "/v1/projects/{projectId}/investigations": {
      get: { operationId: "listInvestigations", summary: "List recursive investigations and their child tasks", responses: { "200": { description: "Investigations" } } },
      post: { operationId: "createInvestigation", summary: "Expand research around an entity, finding, artifact, observation, or topic", responses: { "201": { description: "Investigation created" } } }
    },
    "/v1/projects/{projectId}/programs": {
      get: { operationId: "listResearchPrograms", summary: "List continuous research programs and coverage", responses: { "200": { description: "Programs" } } },
      post: { operationId: "createResearchProgram", summary: "Create an always-on source scanning program", responses: { "201": { description: "Program created" } } }
    },
    "/v1/projects/{projectId}/programs/{programId}": {
      patch: { operationId: "updateResearchProgram", summary: "Start, pause, resume, or stop a continuous program", responses: { "200": { description: "Program updated" } } }
    },
    "/v1/projects/{projectId}/programs/{programId}/frontier": {
      get: { operationId: "listDiscoveryFrontier", summary: "Inspect a paginated page of discovered URLs and aggregate revisit state", responses: { "200": { description: "Paginated frontier" } } }
    },
    "/v1/projects/{projectId}/opportunities": { get: { operationId: "listOpportunities", summary: "Paged opportunity summaries with optional evidence", responses: { "200": { description: "Findings" } } } },
    "/v1/projects/{projectId}/opportunities/{opportunityId}": { get: { operationId: "getOpportunity", summary: "Get one opportunity with its evidence", responses: { "200": { description: "Finding detail" }, "404": { description: "Finding not found" } } } },
    "/v1/projects/{projectId}/concepts": { get: { operationId: "listConcepts", summary: "Concept popularity", responses: { "200": { description: "Concepts" } } } },
    "/v1/projects/{projectId}/sources": {
      get: { operationId: "listResearchTasks", summary: "List configured research tasks and latest run state", responses: { "200": { description: "Tasks" } } },
      post: { operationId: "createResearchTask", summary: "Configure text, authenticated web, JSON/XML/plain-text API, video transcript, and optional OpenWebUI extraction sources", responses: { "201": { description: "Created" } } }
    },
    "/v1/projects/{projectId}/collection-specs/{specId}": {
      patch: { operationId: "updateResearchTask", summary: "Update a research task and its source configuration", responses: { "200": { description: "Updated" } } },
      delete: { operationId: "deleteResearchTask", summary: "Permanently delete a research task after exact-name confirmation", responses: { "200": { description: "Deleted; collected artifacts retained" }, "403": { description: "Workspace administrator required" }, "409": { description: "Confirmation mismatch or active run" } } }
    },
    "/v1/projects/{projectId}/collection-specs/{specId}/runs": { post: { operationId: "queueCollectionRun", summary: "Queue a collection run", responses: { "202": { description: "Queued" } } } },
    "/v1/projects/{projectId}/runs": { get: { operationId: "listCollectionRuns", summary: "List collection runs", responses: { "200": { description: "Runs" } } } },
    "/v1/projects/{projectId}/artifacts": { get: { operationId: "listArtifacts", summary: "List collected artifacts and latest analysis", responses: { "200": { description: "Artifacts" } } } },
    "/v1/projects/{projectId}/observations": { get: { operationId: "listObservations", summary: "List classified observations and evidence", responses: { "200": { description: "Observations" } } } },
    "/v1/projects/{projectId}/processing-failures": { get: { operationId: "listProcessingFailures", summary: "List unresolved and historical processing failures", responses: { "200": { description: "Failures" } } } },
    "/v1/projects/{projectId}/questions": {
      get: { operationId: "listQuestions", summary: "List paged OpenWebUI research question summaries without full answer bodies", responses: { "200": { description: "OpenWebUI research chats" } } },
      post: { operationId: "askQuestion", summary: "Ask an evidence-grounded question", responses: { "202": { description: "Queued" } } }
    },
    "/v1/questions/{questionId}": { get: { operationId: "getQuestion", summary: "Get a user-owned OpenWebUI research question and answer", responses: { "200": { description: "OpenWebUI research chat" } } } }
  }
};

import { config } from "./config.js";

export const openApiSpec = {
  openapi: "3.1.0",
  info: { title: "Suncoast Research API", version: "0.1.0" },
  servers: [{ url: config.OPENAPI_SERVER_URL }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
    parameters: {
      workspace: { name: "X-Workspace-ID", in: "header", required: true, schema: { type: "string", format: "uuid" } }
    }
  },
  paths: {
    "/healthz": { get: { security: [], responses: { "200": { description: "Process is alive" } } } },
    "/readyz": { get: { security: [], responses: { "200": { description: "Database is ready" } } } },
    "/v1/workspaces": {
      get: { summary: "List workspaces available to the authenticated principal", responses: { "200": { description: "Workspaces" } } },
      post: { summary: "Create a workspace", responses: { "201": { description: "Created" } } }
    },
    "/v1/projects": {
      get: { summary: "List projects", parameters: [{ $ref: "#/components/parameters/workspace" }], responses: { "200": { description: "Projects" } } },
      post: { summary: "Create a project", parameters: [{ $ref: "#/components/parameters/workspace" }], responses: { "201": { description: "Created" } } }
    },
    "/v1/projects/{projectId}": { get: { summary: "Get a project and live counts", responses: { "200": { description: "Project" } } } },
    "/v1/source-types": { get: { summary: "List source types", responses: { "200": { description: "Source types" } } } },
    "/v1/projects/{projectId}/opportunities": { get: { summary: "Opportunity feed", responses: { "200": { description: "Findings" } } } },
    "/v1/projects/{projectId}/concepts": { get: { summary: "Concept popularity", responses: { "200": { description: "Concepts" } } } },
    "/v1/projects/{projectId}/sources": {
      get: { summary: "List configured research tasks and latest run state", responses: { "200": { description: "Tasks" } } },
      post: { summary: "Configure a source, query, and collection task", responses: { "201": { description: "Created" } } }
    },
    "/v1/projects/{projectId}/collection-specs/{specId}": { patch: { summary: "Update a research task", responses: { "200": { description: "Updated" } } } },
    "/v1/projects/{projectId}/collection-specs/{specId}/runs": { post: { summary: "Queue a collection run", responses: { "202": { description: "Queued" } } } },
    "/v1/projects/{projectId}/runs": { get: { summary: "List collection runs", responses: { "200": { description: "Runs" } } } },
    "/v1/projects/{projectId}/artifacts": { get: { summary: "List collected artifacts and latest analysis", responses: { "200": { description: "Artifacts" } } } },
    "/v1/projects/{projectId}/observations": { get: { summary: "List classified observations and evidence", responses: { "200": { description: "Observations" } } } },
    "/v1/projects/{projectId}/processing-failures": { get: { summary: "List unresolved and historical processing failures", responses: { "200": { description: "Failures" } } } },
    "/v1/projects/{projectId}/questions": {
      get: { summary: "List research questions and latest answers", responses: { "200": { description: "Questions" } } },
      post: { summary: "Ask an evidence-grounded question", responses: { "202": { description: "Queued" } } }
    },
    "/v1/questions/{questionId}": { get: { summary: "Get question and latest answer", responses: { "200": { description: "Question" } } } }
  }
};

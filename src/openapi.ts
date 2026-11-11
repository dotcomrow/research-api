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
    "/v1/workspaces": { post: { summary: "Create a workspace", responses: { "201": { description: "Created" } } } },
    "/v1/projects": {
      get: { summary: "List projects", parameters: [{ $ref: "#/components/parameters/workspace" }], responses: { "200": { description: "Projects" } } },
      post: { summary: "Create a project", parameters: [{ $ref: "#/components/parameters/workspace" }], responses: { "201": { description: "Created" } } }
    },
    "/v1/source-types": { get: { summary: "List source types", responses: { "200": { description: "Source types" } } } },
    "/v1/projects/{projectId}/opportunities": { get: { summary: "Opportunity feed", responses: { "200": { description: "Findings" } } } },
    "/v1/projects/{projectId}/concepts": { get: { summary: "Concept popularity", responses: { "200": { description: "Concepts" } } } },
    "/v1/projects/{projectId}/sources": { post: { summary: "Configure a source and collection specification", responses: { "201": { description: "Created" } } } },
    "/v1/projects/{projectId}/collection-specs/{specId}/runs": { post: { summary: "Queue a collection run", responses: { "202": { description: "Queued" } } } },
    "/v1/projects/{projectId}/questions": { post: { summary: "Ask an evidence-grounded question", responses: { "202": { description: "Queued" } } } },
    "/v1/questions/{questionId}": { get: { summary: "Get question and latest answer", responses: { "200": { description: "Question" } } } }
  }
};

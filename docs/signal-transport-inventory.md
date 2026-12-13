# Signal preview transport inventory

Verified December 13, 2026 against the [Signal preview page](https://research-preview.suncoast.systems/), the served MFE revision `33f399093726`, live Hasura metadata, published Research API routes, and the deployed backend revisions.

## Findings

- The deployed Signal MFE sends its application calls through the shell's shared GraphQL WebSocket. The preview endpoint negotiated `graphql-transport-ws` with HTTP 101. The 39 client operations each set WebSocket transport explicitly.
- All 43 registered Research actions are synchronous Hasura actions routed through the HTTP proxy to Research API. The browser's 39 calls are part of that set. The other four are registered service operations. A Kafka publish after the API receives a request does not change that dispatch.
- The UI polls for answers about every 1.6 seconds while a question is pending. Guided evidence checks send four reads about every 2.2 seconds and guided finding checks run about every 2.4 seconds, plus follow-up reads. These requests reuse the shared socket, but the backend work repeats.
- Signal already queues collection, question processing, and artifact policy reevaluation. OpenWebUI identity, history, generation, persistence, transcription, and cleanup currently include direct HTTP across service boundaries.

## Published operation inventory

Every row below was matched to a live Hasura action. The common dispatch is GraphQL → HTTP proxy → Research API. Downstream transport lists notable calls past the API. In addition, **every POST, PATCH, and DELETE currently runs OpenWebUI identity provisioning over HTTP** when the deployed identity integration is enabled.

| Operation | Research API route | Used by Signal MFE | Downstream work |
| --- | --- | --- | --- |
| `healthCheck` | `GET /healthz` | — | Process health |
| `readinessCheck` | `GET /readyz` | — | Dependency readiness |
| `listWorkspaces` | `GET /v1/workspaces` | Yes | Research API and owned data store |
| `createWorkspace` | `POST /v1/workspaces` | Yes | Research API and owned data store |
| `listProjects` | `GET /v1/projects` | Yes | Research API and owned data store |
| `createProject` | `POST /v1/projects` | Yes | Research API and owned data store |
| `getProject` | `GET /v1/projects/{projectId}` | Yes | Research API and owned data store |
| `deleteProject` | `DELETE /v1/projects/{projectId}` | Yes | Research API and owned data store |
| `getProjectDeletionImpact` | `GET /v1/projects/{projectId}/deletion-impact` | Yes | Research API and owned data store |
| `getStorageEntitlement` | `GET /v1/storage/entitlement` | Yes | Research API and owned data store |
| `getStorageUsage` | `GET /v1/storage/usage` | Yes | Research API and owned data store |
| `listStorageCleanupRules` | `GET /v1/storage/cleanup-rules` | Yes | Research API and owned data store |
| `createStorageCleanupRule` | `POST /v1/storage/cleanup-rules` | Yes | Research API and owned data store |
| `previewStorageCleanupRule` | `GET /v1/storage/cleanup-rules/{ruleId}/preview` | Yes | Research API and owned data store |
| `listProjectPolicyRules` | `GET /v1/projects/{projectId}/policy-rules` | Yes | Research API and owned data store |
| `createProjectPolicyRule` | `POST /v1/projects/{projectId}/policy-rules` | Yes | Research API and owned data store |
| `updateProjectPolicyRule` | `PATCH /v1/projects/{projectId}/policy-rules/{ruleId}` | Yes | Research API and owned data store |
| `deleteProjectPolicyRule` | `DELETE /v1/projects/{projectId}/policy-rules/{ruleId}` | Yes | Research API and owned data store |
| `listProjectPolicyRuleVersions` | `GET /v1/projects/{projectId}/policy-rules/{ruleId}/versions` | — | Research API and owned data store |
| `reevaluateProjectPolicy` | `POST /v1/projects/{projectId}/policy-re-evaluations` | Yes | Kafka artifact reevaluation commands |
| `listSourceTypes` | `GET /v1/source-types` | Yes | Research API and owned data store |
| `listInvestigationRecipes` | `GET /v1/investigation-recipes` | Yes | Research API and owned data store |
| `listInvestigations` | `GET /v1/projects/{projectId}/investigations` | Yes | Research API and owned data store |
| `createInvestigation` | `POST /v1/projects/{projectId}/investigations` | Yes | Kafka collection commands when run now is selected |
| `listResearchPrograms` | `GET /v1/projects/{projectId}/programs` | Yes | Research API and owned data store |
| `createResearchProgram` | `POST /v1/projects/{projectId}/programs` | Yes | Research API and owned data store |
| `updateResearchProgram` | `PATCH /v1/projects/{projectId}/programs/{programId}` | Yes | Research API and owned data store |
| `listDiscoveryFrontier` | `GET /v1/projects/{projectId}/programs/{programId}/frontier` | Yes | Research API and owned data store |
| `listOpportunities` | `GET /v1/projects/{projectId}/opportunities` | Yes | Research API and owned data store |
| `getOpportunity` | `GET /v1/projects/{projectId}/opportunities/{opportunityId}` | Yes | Research API and owned data store |
| `listConcepts` | `GET /v1/projects/{projectId}/concepts` | Yes | Research API and owned data store |
| `listResearchTasks` | `GET /v1/projects/{projectId}/sources` | Yes | Research API and owned data store |
| `createResearchTask` | `POST /v1/projects/{projectId}/sources` | Yes | Research API and owned data store |
| `updateResearchTask` | `PATCH /v1/projects/{projectId}/collection-specs/{specId}` | Yes | Research API and owned data store |
| `deleteResearchTask` | `DELETE /v1/projects/{projectId}/collection-specs/{specId}` | Yes | Research API and owned data store |
| `queueCollectionRun` | `POST /v1/projects/{projectId}/collection-specs/{specId}/runs` | Yes | Kafka collection command |
| `listCollectionRuns` | `GET /v1/projects/{projectId}/runs` | Yes | Research API and owned data store |
| `listArtifacts` | `GET /v1/projects/{projectId}/artifacts` | Yes | Research API and owned data store |
| `listObservations` | `GET /v1/projects/{projectId}/observations` | Yes | Research API and owned data store |
| `listProcessingFailures` | `GET /v1/projects/{projectId}/processing-failures` | — | Research API and owned data store |
| `listQuestions` | `GET /v1/projects/{projectId}/questions` | Yes | HTTP OpenWebUI identity and chat history |
| `askQuestion` | `POST /v1/projects/{projectId}/questions` | Yes | HTTP OpenWebUI identity setup. Kafka question command. Processing calls OpenWebUI over HTTP |
| `getQuestion` | `GET /v1/questions/{questionId}` | Yes | HTTP OpenWebUI identity and chat detail. Local ledger supplies pending status |

## OpenWebUI migration priority

| Workflow | Verified current path | Required change |
| --- | --- | --- |
| Identity | Research API → auth bridge over HTTP on every write. Chat reads exchange identity again. Research Processing also uses a service-only token exchange over HTTP | Move provisioning and identity lookup into the OpenWebUI service boundary. Use authenticated, scoped Kafka commands and results. Keep user and service bearer tokens at their auth boundaries. |
| Answers and artifact analysis | Research API → Research Processing through Kafka for question generation and artifact events. Research Processing → OpenWebUI HTTP for completion, chat creation, and tagging | Reuse the deployed Kafka request/response pattern at the OpenWebUI boundary. Store the user-owned chat once and publish its correlated result. Drive the browser state from the shared subscription. |
| History and details | Research API → OpenWebUI HTTP for tag lookup, legacy history search, and chat detail. Detail polling also runs during generation | Queue scoped history reads or publish a user-authorized history projection. Preserve legacy history and question ownership. Subscribe for completion. |
| Transcription | Research Processing → OpenWebUI HTTP upload for selected recordings | Queue a scoped media reference. The worker retrieves the media at its authorized storage boundary. Keep large binary media out of Kafka. |
| Cancellation cleanup | Billing → Research API → Research Processing and Collection over HTTP. Research Processing → OpenWebUI preview cleanup over HTTP | Queue owner-scoped cleanup. Return a correlated result after deletion. Prevent delayed generation from recreating a chat after cancellation. |

The deployed Ollama async subscription worker already consumes and returns the GraphQL Kafka envelopes. Its live model target is **Ollama**, and its registered operation is chat completion. Reuse its transport pattern for OpenWebUI at the owning service boundary. The user-owned operations need their own authorization and lifecycle handling. An internal runtime API can stay local to that service boundary.

First migrate answer creation and completion as one path. Exercise duplicate delivery, replays, access checks after entitlement changes, and response delivery after browser reconnect. Then finish identity, history, transcription, and cleanup. Verify the complete OpenWebUI migration with the old service-to-service HTTP access blocked. Redis cache access uses its cache interface.

For low-volume Signal, the other existing synchronous CRUD routes can be prioritized by observed load and workflow needs. The timed status checks are the next useful target because they multiply backend reads for each open session. New apps and pages use the existing shared WebSocket and GraphQL Kafka patterns from their first release. New backend service integrations use Kafka.

## Evidence

- [Signal MFE release](https://github.com/dotcomrow/research-app-mfe/actions/runs/49057940719).
- [Research API release](https://github.com/dotcomrow/research-api/actions/runs/49125338648) and [Research Processing release](https://github.com/dotcomrow/research-processing-service/actions/runs/49131915110).
- [Existing GraphQL async Kafka bridge](https://github.com/dotcomrow/k8s-graphql-server/blob/prod/README.md#async-kafka-bridge).

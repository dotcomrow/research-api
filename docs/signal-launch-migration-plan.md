# Signal Kafka migration and launch plan

Planning date December 13, 2026. Target launch window December 27 through January 3. Plan toward the later end of the window and reserve the final two working days for full preview verification and release readiness.

Complete the OpenWebUI migration as the launch-critical transport work. Use the first Signal answer to prove the existing GraphQL Kafka bridge, the OpenWebUI service boundary, and the shared WebSocket result path. Then finish identity, history, artifact analysis, extraction, transcription, and cleanup. Fit one legacy Signal API batch into the release only if those checks pass early and the remaining general launch work has capacity.

The [verified Signal inventory](signal-transport-inventory.md) records 39 browser operations and four other registered GraphQL actions. The browser already uses the shared GraphQL WebSocket. GraphQL currently dispatches those actions to Research API over HTTP, and Research already queues several kinds of work farther downstream. Reuse the [GraphQL async bridge](https://github.com/dotcomrow/k8s-graphql-server/blob/prod/README.md#async-kafka-bridge) and the transport pattern of the existing Ollama async worker. The deployed worker serves Ollama chat completion. Signal needs scoped OpenWebUI operations that preserve the user's chat ownership and history.

## Launch-critical work

| Slice | Work | Effort | Risk |
| --- | --- | ---: | --- |
| 1. Shared path and identity | Register explicitly authorized Signal routes. Accept through the existing GraphQL outbox. Add an OpenWebUI-owned Kafka consumer using the existing envelope, request IDs, and result conventions. Provision or resolve the same user only when an OpenWebUI operation needs it. Pass scoped identity and workspace context from a trusted producer, and keep bearer tokens at the auth boundary. | 2–3 days | High. Identity drift or channel mix-ups could hide history or expose another user's data. |
| 2. First answer | Move `askQuestion` to durable submission. Have Research Processing use Kafka for user-scoped completion and chat persistence. Publish progress and the result to the shared WebSocket. Replace `getQuestion` polling with a subscription and a recoverable status read. | 2–3 days | High. Duplicate delivery and stale responses could create extra chats or re-open a completed operation. |
| 3. History and remaining OpenWebUI work | Migrate list and detail reads with stable paging and support for legacy chats. Move artifact analysis, extraction, and transcription onto the same OpenWebUI-owned consumer. Pass scoped media references for transcription and give long jobs their own bounded concurrency. | 2–4 days | Medium to high. Preserve history, citations, processing status, and retry behavior. |
| 4. Cancellation and launch verification | Queue OpenWebUI cleanup and require a correlated purge result before Research marks cleanup complete. Fence late chat writes at the OpenWebUI boundary using workspace closure state and the command's workspace generation. Run preview recovery, isolation, and checkout-to-cancellation tests with the former OpenWebUI HTTP access for Signal blocked. | 3–5 days | High. Cleanup can destroy data and must preserve independently owned resources. |

Budget **9–15 engineering days** for these slices, including tests and preview validation. Estimates assume one engineer, reuse of the existing bridge, and established GitOps access. Review, image publication, and coordination can add elapsed time. Individual API estimates below are marginal effort after the shared path is working. The answer and history API estimates are included in the slices above.

### Sequence and rollout gates

1. **December 14–18.** Prove the Kafka receiver and protected identity flow in preview. Finish one answer from acceptance through persisted chat and shared WebSocket delivery. Verify duplicate requests return the same outcome.
2. **Week of December 21.** Prioritize user-owned history, artifact analysis, transcription, and cancellation cleanup. Run replay and reconnect tests as each path lands. End-of-period cancellation keeps access until the effective date. After it takes effect, await workspace purge and the existing group outcomes before sending the cancellation email.
3. **December 28–January 3.** Close gaps, verify launch configuration, and test signup, answer history, cancellation, and delivery end to end. If the launch gates pass early, take the collection and guided-progress batch below. Use the rest of the window for general launch readiness.

Publish and reconcile the receiving worker plus its scoped routes and Kafka permissions first. Roll out producers and result consumers with each migrated route inactive in preview until the receiver is verified. Switch one workflow at a time with a single executor for each command. Record which path owns accepted work during a rollback and drain or reconcile it by request ID before switching ownership. Keep behavior parallel in preview through configuration and maintain independent production configuration.

**Release evidence.** Demonstrate one authorized operation across the outbox, Kafka, OpenWebUI, and shared WebSocket. Replay the request and restart a consumer with work pending. Verify existing chat IDs and historical paging. Verify submissions and result reads enforce session validity, workspace ownership, and preview versus production scope. Cancel while generation is in flight and verify the late result cannot recreate the chat. Confirm preview inbox delivery after cleanup and normal signup still completes. Compare queue age, time to first progress, and completion latency under a mixed preview workload before expanding the cutover.

## Repositories and review order

| Repository | Change | Review dependency |
| --- | --- | --- |
| `ollama-async-subscription-service` | Reuse the async transport for explicit OpenWebUI operations. Add an isolated handler with stable reply shapes, deduplication, and focused tests. Keep existing Ollama chat traffic in its own execution path. | Receiver and contract first. |
| `k8s-ollama` | Run the OpenWebUI consumer inside the owning service boundary. Provision its scoped identity and runtime access through GitOps. Use local runtime calls for auth, chat persistence, and cleanup. Narrow the old Signal ingress after preview verification. | Receiver image and reviewed permissions. |
| `k8s-graphql-server` | Use the existing request publisher, transactional outbox, and response writer. Register or verify per-operation authorization and trusted identity context. Change shared bridge code only if the current envelope cannot carry the needed trusted context. | Verify current claims and route contract before altering the shared bridge. |
| `research-api` | Register Signal routes and extract existing workspace-scoped behavior for the consumer. Remove blanket OpenWebUI identity exchange on all HTTP writes. Replace history calls and coordinate pending cleanup with the Kafka result. | Receiver and response shapes. |
| `research-processing-service` | Route completion, chat persistence, tagging, artifact analysis, extraction, transcription, and OpenWebUI cleanup through Kafka. Preserve one authoritative phase per request and fence late persistence at cancellation. | OpenWebUI receiver and identity binding. |
| `research-app-mfe` | Submit via the shell's existing durable operation API and watch scoped results on the shared WebSocket. Recover after reconnect and preserve pagination, loading, and retry behavior. | Backend responses and route registration. |
| `research-data-platform` and `k8s-kafka` | Use the existing Research topics and GitOps ownership. Update topic ACLs and durable result, deduplication, or workspace closure data only where the current definitions need an additive change. | Required configuration and schema before enabling producers. |
| `research-collection-service` | Supply correlated collection progress if the optional next batch needs it. Preserve collection ownership and keep staged file cleanup in the existing cancellation checks. | After OpenWebUI completion and cleanup. |
| `platform-billing-service` | Verify the current cancellation retry and onboarding contracts against Research's asynchronous purge. Make a focused change only if the existing contract cannot expose a pending result safely. | Cleanup gate before cancellation-email verification. |

## Per-API migration review

Every migrated Research API operation uses the same baseline changes in `research-api` and `research-app-mfe`, with authorization and route registration through `k8s-graphql-server` as needed. The table lists additional repositories where an API depends on a special worker or configuration. Health and readiness remain infrastructure probes. Estimates are engineering days after the shared path, and paired APIs and shared handlers should be reviewed as batches.

| API | Priority | Work and any additional repositories | Effort | Risk |
| --- | --- | --- | ---: | --- |
| `askQuestion` | Launch | Durable submission and one user-owned completion. `research-processing-service`, `ollama-async-subscription-service`, `k8s-ollama`. | 1.5–2 | High |
| `getQuestion` | Launch | Subscribe to new results and recover existing answer detail by scoped request or chat ID. `ollama-async-subscription-service`, `k8s-ollama`. | 0.5–1 | High |
| `listQuestions` | Launch | Preserve owner-scoped legacy and recent history, cursor behavior, and page boundaries. `ollama-async-subscription-service`, `k8s-ollama`. | 1–1.5 | High |
| `queueCollectionRun` | Next | Accept on the bridge and link the existing collection command and result. `research-collection-service` if result correlation needs a change. | 0.5–1 | Medium |
| `listCollectionRuns` | Next | Replace guided timer reads with scoped run state and a recoverable snapshot. `research-collection-service` if progress events need expansion. | 0.5–1 | Medium |
| `listArtifacts` | Next | Page existing artifacts and update progress from collection or processing results. `research-processing-service` if result metadata needs expansion. | 0.5–1 | Medium |
| `listConcepts` | Next | Subscribe to current project evidence state while keeping pagination. Share the processing progress path. | 0.25–0.5 | Low |
| `listObservations` | Next | Share the evidence result path and retain filters and page ordering. | 0.25–0.5 | Low |
| `listOpportunities` | Next | Replace guided finding polling with a project-scoped result. | 0.5–1 | Medium |
| `getOpportunity` | Next | Preserve detail and evidence visibility for the chosen finding. | 0.25–0.5 | Low |
| `getStorageEntitlement` | Later | Keep the sign-in gate responsive with an authorized initial projection and Kafka-driven changes. Preserve both channel-specific groups. | 0.75–1.5 | High |
| `listWorkspaces` | Later | Verify owner and release scope on every restored session. Support empty state and revoked access. | 0.5–1 | High |
| `createWorkspace` | Later | Make ownership creation idempotent and preserve Billing's exclusive preview provisioning path. | 0.5–1 | High |
| `listProjects` | Later | Reuse workspace authorization and refresh selection from the result. | 0.25–0.5 | Low |
| `getProject` | Later | Preserve detail shape and access checks. | 0.25–0.5 | Low |
| `createProject` | Later | Deduplicate retries and preserve owner-visible updates. | 0.5–1 | Medium |
| `getProjectDeletionImpact` | Later | Bind a scoped impact preview to the current project state. | 0.5–1 | Medium |
| `deleteProject` | Later | Validate confirmation and current ownership at execution. Reconcile partial cleanup and replay against existing retention rules. | 1–2 | High |
| `getStorageUsage` | Later | Preserve totals, refresh behavior, and entitlement scope. | 0.25–0.5 | Low |
| `listStorageCleanupRules` | Later | Preserve rule visibility and ordering. | 0.25–0.5 | Low |
| `createStorageCleanupRule` | Later | Preserve validation and deduplicate creation. | 0.5–1 | Medium |
| `previewStorageCleanupRule` | Later | Carry the selection bounds and return a read-only preview result. | 0.5–1 | Medium |
| `listProjectPolicyRules` | Later | Preserve scope and saved rule versions. | 0.25–0.5 | Low |
| `createProjectPolicyRule` | Later | Make creation idempotent and preserve rule validation. | 0.5–1 | Medium |
| `updateProjectPolicyRule` | Later | Preserve version checks and reject stale edits. | 0.5–1 | Medium |
| `deleteProjectPolicyRule` | Later | Preserve versioned deletion and its effect on subsequent evaluation. | 0.5–1 | Medium |
| `reevaluateProjectPolicy` | Later | Correlate the existing artifact fan-out, retries, and partial errors. `research-processing-service` if aggregate status needs a new result. | 0.75–1.5 | High |
| `listSourceTypes` | Later | Serve stable lookup data from the initial snapshot or a local projection updated through Kafka. | 0.25–0.5 | Low |
| `listInvestigationRecipes` | Later | Share the lookup projection and preserve recipe availability. | 0.25–0.5 | Low |
| `listInvestigations` | Later | Preserve project scope, lineage, and state display. | 0.25–0.5 | Low |
| `createInvestigation` | Later | Deduplicate child task creation and the optional run-now fan-out. `research-collection-service` if completion requires correlation. | 0.75–1.5 | High |
| `listResearchPrograms` | Later | Preserve state, filtering, and refresh behavior. | 0.25–0.5 | Low |
| `createResearchProgram` | Later | Create recurring tasks once and preserve the initial schedule. | 0.75–1.5 | High |
| `updateResearchProgram` | Later | Preserve pause and resume ordering under retries. | 0.5–1 | Medium |
| `listDiscoveryFrontier` | Later | Preserve cursor and summary consistency while new results arrive. | 0.5–1 | Medium |
| `listResearchTasks` | Later | Preserve project configuration and row ordering. | 0.25–0.5 | Low |
| `createResearchTask` | Later | Validate source config and keep credential contents at their owning service. Deduplicate creation. | 0.5–1 | Medium |
| `updateResearchTask` | Later | Handle concurrent updates and preserve scheduler state. | 0.5–1 | Medium |
| `deleteResearchTask` | Later | Recheck confirmation and stop duplicate or late scheduling. | 0.75–1.5 | High |
| `listProjectPolicyRuleVersions` | Audit after launch | Check non-MFE callers before moving the existing version history read. | 0.25–0.5 | Low |
| `listProcessingFailures` | Audit after launch | Check operational callers and preserve filtering and visibility. | 0.25–0.5 | Low |
| `healthCheck` | Infrastructure | Keep the HTTP liveness probe. | — | — |
| `readinessCheck` | Infrastructure | Keep the HTTP readiness probe. | — | — |

Budget a separate **3–5 days** for the optional collection and guided-progress batch if the shared state events can be reused. The 29 later browser operations add up to roughly **14–28 engineering days** when estimated individually. Shared read handlers, policy edits, and scheduler operations can reduce that total when delivered as batches. Keep simple reads responsive through authorized projections where appropriate. Use Kafka for work dispatched to a separate backend service.

## Capacity and portability

Rate-limit admission and bound model concurrency per workload so a later high-volume app can queue work without exhausting Signal's model slots or saturating the shared response writer. Measure acceptance latency, oldest pending command, worker completion latency, and browser delivery separately. Reuse the existing Kafka and shared WebSocket integrations for launch. Keep versioned messages, stable request IDs, deduplication, and durable operation state independent of the broker so a later move to managed queues has a defined adapter boundary.

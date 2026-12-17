# Research API

Authenticated HTTP API between the Suncoast research MFE and the research data
platform. It exposes workspace/project configuration, source setup,
opportunities, concept metrics, evidence, collection requests, and
evidence-grounded questions.

The service validates Keycloak JWTs itself, verifies active
`workspace_principals` membership, and sets `research.workspace_id` inside every
database transaction. Browser code never receives database, Kafka, Redis, or
Vault credentials.

## Local development

```sh
cp .env.example .env
npm install
npm run dev
```

Required request headers after authentication:

- `Authorization: Bearer <keycloak-jwt>`
- `X-Workspace-ID: <uuid>` for workspace-scoped routes
- `X-Research-Channel: preview` for Signal preview. The default channel is
  production. Each channel checks its own Google group against the verified
  identity. Preview requires the 1 GB storage group and an active workspace
  created for that account by sandbox billing. Production storage tiers are
  resolved independently.

`GET /v1/workspaces` discovers memberships using the required
`suncoast_identity_id` claim (`github:<numeric-id>`, `google:<sub>`, or
`service:<realm>:<client-id>`). Keycloak's generated `sub` is retained only as audit
metadata and is never used as the application principal. `POST /v1/workspaces`
creates a workspace and its first owner. These
two routes do not require `X-Workspace-ID`.

The GUI uses project-scoped browse routes for configured tasks, collection
runs, artifacts and analyses, observations, and processing failures. Question
and answer history is read from the authenticated user's OpenWebUI chats; the
research database remains the asynchronous work ledger and evidence store.
Mutations remain narrow: project creation, source/task creation, task
schedule/status updates, run-now, and evidence-grounded questions.

The API also exposes reusable investigation recipes. Creating an investigation
around any entity, finding, observation, artifact, or topic materializes bounded
child collection tasks, records their lineage, and can queue them immediately.
This is the generic expansion mechanism used by the initial product and
competitor research workflow.

Continuous research programs can be created, listed, paused, resumed, and
stopped through the same API. A program materializes recurring collection tasks
for its selected sources and exposes its durable URL frontier for operational
visibility. The program model is source-neutral; Apple App Store and Hacker News
are the first structured sources, while public-web seeds can expand by links.

Task source configuration also supports JSON, XML, and plain-text public API
responses; authenticated websites; supplied or remotely generated video
transcripts; and an optional user-scoped OpenWebUI extraction prompt. Credential
references are restricted to flat `secret/research-api-*` or
`secret/research-source-*` Vault paths whose single key is named `value`.

## Validate

```sh
npm run typecheck
npm test
npm run build
kubectl apply --dry-run=client -f manifests/
```

### Signal billing preview workspace

The main Research API continues to use port 8080. Port 8081, when enabled, serves
only the internal billing preview workspace callback. The separate service is
not registered through the public gateway. The checked-in Linkerd policy accepts
only the dedicated billing preview service account on that port.

The worker provisions a disposable workspace bound to a sandbox subscription
and its verified Google principal. Effective cancellation removes only the
database records in that dedicated, exclusively owned workspace. The handler
keeps an archived order marker without membership to reject delayed activations.
A shared workspace, changed owner or missing binding is rejected. Existing
workspaces, files held outside the Research database and global identity records
are outside this workspace cleanup.

## Signal API-triggered workflows

In Signal, open **Result actions**, select **API request**, and configure the API
input field, public HTTPS endpoint, JSON request field, and response field path.
Choose **Generate key** and **Accept API runs**, then save. Copy the displayed
key into the calling system's secret store. Replacing or revoking the key
invalidates it immediately.

The editor shows the workflow-specific URL under
`https://api.suncoast.systems/research/v1/workflows/{channel}/{workflowId}/runs`.
Use `preview` or `production` as shown by the editor. A workflow key is
bound to its workspace, workflow and channel.

- POST with `Authorization: Bearer <key>` and an `Idempotency-Key` header.
  The JSON body is `{"input":{"query":"sample"}}` when the configured field is
  `query`. Signal returns HTTP 202 with a `runId` and status.
- GET the same endpoint followed by `/{runId}` with the same authorization
  header. A successful run includes the mapped JSON in `output`. The editor
  also shows recent runs and their mapped output.
- Keep the idempotency key the same for retries of one invocation. Use a new
  key for a new operation. Signal rejects a reused key with different input.
  Run history is retained for 30 days.

The initial web-service block sends an unauthenticated JSON POST to a public
HTTPS hostname reachable over IPv4. It sends the configured field and the run
ID as the outbound idempotency key. The mapping block extracts a value using
a dot-separated path, such as `data.items.0.summary`. A run with an ambiguous
outbound outcome needs review before a caller starts another run.

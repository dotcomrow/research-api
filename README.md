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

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

`GET /v1/workspaces` discovers memberships for the authenticated issuer and
subject. `POST /v1/workspaces` creates a workspace and its first owner. These
two routes do not require `X-Workspace-ID`.

The GUI uses project-scoped browse routes for configured tasks, collection
runs, artifacts and analyses, observations, processing failures, and question
history. Mutations remain narrow: project creation, source/task creation, task
schedule/status updates, run-now, and evidence-grounded questions.

## Validate

```sh
npm run typecheck
npm test
npm run build
kubectl apply --dry-run=client -f manifests/
```

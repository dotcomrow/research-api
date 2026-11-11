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

`POST /v1/workspaces` creates a workspace and its first owner and therefore
does not require `X-Workspace-ID`.

## Validate

```sh
npm run typecheck
npm test
npm run build
kubectl apply --dry-run=client -f manifests/
```

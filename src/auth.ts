import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload } from "jose";
import { config } from "./config.js";
import { membershipRoles } from "./membership.js";

export { membershipRoles } from "./membership.js";

declare global {
  namespace Express {
    interface Request {
      identity?: { subject: string; keycloakSubject: string; issuer: string; claims: JWTPayload; preview: boolean };
      openWebUiIdentity?: { userId: string };
      workspaceId?: string;
    }
  }
}

const jwksByIssuer = new Map(
  config.oidcIssuers.map((issuer) => [
    issuer,
    createRemoteJWKSet(new URL(`${issuer}/protocol/openid-connect/certs`))
  ])
);

export function extractBearer(value: string | undefined): string | null {
  const match = value?.match(/^Bearer\s+([^\s]+)$/i);
  return match?.[1] ?? null;
}

export function principalSubject(identity: { subject: string }): string {
  return identity.subject;
}

export function stableIdentityId(claims: JWTPayload): string | null {
  const value = claims.suncoast_identity_id;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function hasRequiredMembershipRole(claims: JWTPayload, requiredRole: string): boolean {
  const normalized = requiredRole.trim().toLowerCase();
  return !normalized || membershipRoles(claims).has(normalized);
}

export function resolveResearchChannel(value: string | undefined): "prod" | "preview" | null {
  if (value === undefined || value === "prod") return "prod";
  return value === "preview" ? "preview" : null;
}

export function hasPreviewMembership(claims: JWTPayload, issuer: string, role: string): boolean {
  return Boolean(issuer && role && claims.iss === issuer &&
    /^google:[A-Za-z0-9_-]{1,128}$/.test(stableIdentityId(claims) ?? "") &&
    hasRequiredMembershipRole(claims, role));
}

export async function authenticate(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = extractBearer(req.header("authorization"));
    if (!token) {
      res.status(401).json({ error: "missing_bearer_token" });
      return;
    }
    const unverified = decodeJwt(token);
    const issuer = typeof unverified.iss === "string" ? unverified.iss.replace(/\/$/, "") : "";
    const jwks = jwksByIssuer.get(issuer);
    if (!jwks) {
      res.status(401).json({ error: "unsupported_token_issuer" });
      return;
    }
    const options = config.oidcAudiences.length > 0
      ? { issuer, audience: config.oidcAudiences }
      : { issuer };
    const verified = await jwtVerify(token, jwks, options);
    if (!verified.payload.sub) {
      res.status(401).json({ error: "token_subject_missing" });
      return;
    }
    const stableSubject = stableIdentityId(verified.payload);
    if (!stableSubject) {
      res.status(401).json({ error: "stable_identity_missing" });
      return;
    }
    const channel = resolveResearchChannel(req.header("x-research-channel"));
    if (channel === null) {
      res.status(400).json({ error: "invalid_research_channel" });
      return;
    }
    const preview = channel === "preview";
    const role = preview ? config.PREVIEW_MEMBERSHIP_ROLE : config.requiredMembershipRole;
    const authorized = preview
      ? hasPreviewMembership(verified.payload, config.PREVIEW_OIDC_ISSUER, role)
      : hasRequiredMembershipRole(verified.payload, role);
    if (!authorized) {
      res.status(403).json({ error: "required_membership_role_missing", required_role: role });
      return;
    }
    req.identity = {
      preview,
      subject: stableSubject,
      keycloakSubject: verified.payload.sub,
      issuer,
      claims: verified.payload
    };
    next();
  } catch (error) {
    console.warn("[research-api] token validation failed", error instanceof Error ? error.message : error);
    res.status(401).json({ error: "invalid_bearer_token" });
  }
}

export function requireWorkspace(req: Request, res: Response, next: NextFunction): void {
  const value = req.header("x-workspace-id")?.trim();
  if (!value || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    res.status(400).json({ error: "valid_x_workspace_id_required" });
    return;
  }
  req.workspaceId = value;
  next();
}

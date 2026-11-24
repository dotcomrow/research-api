import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload } from "jose";
import { config } from "./config.js";

declare global {
  namespace Express {
    interface Request {
      identity?: { subject: string; keycloakSubject: string; issuer: string; claims: JWTPayload };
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

function addRoleValues(value: unknown, roles: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) roles.add(entry.trim().toLowerCase());
  }
}

export function membershipRoles(claims: JWTPayload): Set<string> {
  const roles = new Set<string>();
  addRoleValues(claims.suncoast_roles, roles);
  addRoleValues(claims.suncoastRoles, roles);
  const suncoast = claims.suncoast;
  if (suncoast && typeof suncoast === "object" && !Array.isArray(suncoast)) {
    addRoleValues((suncoast as Record<string, unknown>).roles, roles);
  }
  return roles;
}

export function hasRequiredMembershipRole(claims: JWTPayload, requiredRole: string): boolean {
  const normalized = requiredRole.trim().toLowerCase();
  return !normalized || membershipRoles(claims).has(normalized);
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
    if (!hasRequiredMembershipRole(verified.payload, config.requiredMembershipRole)) {
      res.status(403).json({
        error: "required_membership_role_missing",
        required_role: config.REQUIRED_MEMBERSHIP_ROLE
      });
      return;
    }
    req.identity = {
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

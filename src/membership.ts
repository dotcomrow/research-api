import type { JWTPayload } from "jose";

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

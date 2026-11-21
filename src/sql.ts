// node-postgres serializes JavaScript arrays as PostgreSQL array literals.
// JSONB array parameters must be encoded explicitly to remain valid JSON.
export function jsonbParameter(value: unknown): string {
  return JSON.stringify(value);
}

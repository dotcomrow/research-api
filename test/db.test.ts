import assert from "node:assert/strict";
import test from "node:test";
import { jsonbParameter } from "../src/sql.js";

test("jsonbParameter encodes arrays as JSON rather than PostgreSQL array literals", () => {
  assert.equal(
    jsonbParameter(["field service scheduling", "property inspection software"]),
    '["field service scheduling","property inspection software"]'
  );
  assert.equal(jsonbParameter([]), "[]");
});

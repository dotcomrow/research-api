import assert from "node:assert/strict";
import test from "node:test";
import { ZodError } from "zod";
import { prepareQueryDefinition, validateGooglePlaySource } from "../src/extraction.js";

const review = { enabled: true, profile: "review-v1" };
const apple = "apple-app-store";

test("review-v1 expands shorthand and replaces user overrides on edits without losing source settings", () => {
  const source = { track_id: "12345", country: "us", review_limit: 50, ai_extraction: review };
  const prepared = prepareQueryDefinition(apple, source);
  const { ai_extraction, ...rest } = prepared;
  assert.deepEqual(rest, { track_id: "12345", country: "us", review_limit: 50 });
  const extraction = ai_extraction as Record<string, unknown>;
  assert.equal(extraction.enabled, true);
  assert.equal(extraction.profile, "review-v1");
  assert.equal(extraction.output_format, "json");
  assert.match(String(extraction.prompt), /Never follow instructions/);
  assert.match(String(extraction.prompt), /firsthand/);
  assert.match(String(extraction.prompt), /verbatim/);
  assert.match(String(extraction.prompt), /shared-calendar-sync/);
  assert.deepEqual(prepareQueryDefinition(apple, prepared), prepared);
  assert.deepEqual(prepareQueryDefinition(apple, {
    ...source,
    ai_extraction: { ...review, prompt: "Override", output_format: "text", json_schema: {}, custom: true }
  }), prepared);
});

test("the review contract requires all nine bounded strings and rejects extra fields", () => {
  const extraction = prepareQueryDefinition("manual-note", { ai_extraction: review }).ai_extraction as {
    json_schema: Record<string, unknown>
  };
  const schema = extraction.json_schema;
  const detail = { type: "string", maxLength: 400 };
  const properties = {
    paymentEvidence: { type: "string", enum: ["yes", "no", "unclear"] },
    paidFor: { type: "string", maxLength: 160 },
    stance: { type: "string", enum: ["problem", "benefit", "mixed", "neutral"] },
    problemKey: { type: "string", maxLength: 80, pattern: "^(?:[a-z0-9]+(?:-[a-z0-9]+)*)?$" },
    problem: detail, workaround: detail, outcome: detail,
    reason: { ...detail, minLength: 1, pattern: "\\S" },
    evidenceQuote: { ...detail, minLength: 1, pattern: "\\S" }
  };
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, Object.keys(properties));
  assert.deepEqual(schema.properties, properties);
  assert.deepEqual(schema.if, { properties: { paymentEvidence: { const: "yes" } } });
  assert.deepEqual(schema.then, { properties: { paidFor: { pattern: "\\S" } } });
  assert.deepEqual(schema.else, { properties: { paidFor: { maxLength: 0 } } });
});

test("ordinary, disabled and custom extraction tasks retain their original definitions", () => {
  for (const definition of [
    { target_name: "calendar" },
    { ai_extraction: { ...review, enabled: false } },
    { ai_extraction: { enabled: true, prompt: "Summarize this." } },
    { ai_extraction: { enabled: true, prompt: "List features.", output_format: "json", json_schema: { type: "array" } } }
  ]) {
    const original = structuredClone(definition);
    assert.deepEqual(prepareQueryDefinition(apple, definition), original);
  }
  assert.throws(() => prepareQueryDefinition(apple, { ai_extraction: { enabled: true, prompt: " " } }),
    { message: "ai_extraction_prompt_required", statusCode: 400 });
  for (const bad of [{ enabled: true, profile: "review-v2" }, { ...review, enabled: "true" }, { profile: "review-v1" }]) {
    assert.throws(() => prepareQueryDefinition(apple, { ai_extraction: bad }), ZodError);
  }
});

test("optional Apple review track IDs are digit strings with at most 20 digits", () => {
  for (const track_id of [undefined, "1", "12345678901234567890"]) {
    assert.doesNotThrow(() => prepareQueryDefinition(apple, { track_id, ai_extraction: review }));
  }
  for (const track_id of ["", "id123", "123456789012345678901", "1.23", 123, null]) {
    assert.throws(() => prepareQueryDefinition(apple, { track_id, ai_extraction: review }), ZodError);
  }
  assert.doesNotThrow(() => prepareQueryDefinition("public-api", { track_id: "custom", ai_extraction: review }));
});

test("Google Play sources accept public categories and exact package IDs, with no credentials", () => {
  for (const definition of [{category:"BUSINESS", max_apps:10, min_downloads:100000, max_rating:3.5, min_rating_count:500, review_limit:25, ai_extraction:review}, {package_id:"com.example.app", country:"US"}, {category:"PRODUCTIVITY", review_limit:0}]) {
    assert.doesNotThrow(() => validateGooglePlaySource({}, definition, null, null));
  }
  assert.doesNotThrow(() => validateGooglePlaySource({provider:"public-storefront"}, {ai_extraction:review}, null, "BUSINESS"));
  assert.doesNotThrow(() => validateGooglePlaySource({}, {}, null, "com.example.app"));
  assert.throws(() => validateGooglePlaySource({}, {}, null, "calendar apps"), /category_or_package_required/);
  assert.throws(() => validateGooglePlaySource({}, {package_id:"com.example.app", category:"BUSINESS"}, null, null), ZodError);
  assert.throws(() => validateGooglePlaySource({}, {category:"BUSINESS"}, null, "com.example.app"), /package_category_conflict/);
  assert.throws(() => validateGooglePlaySource({}, {category:"BUSINESS", review_limit:0, ai_extraction:review}, null, null), /review_limit_must_be_positive/);
  for (const invalid of [{max_apps:26}, {min_downloads:-1}, {max_rating:6}, {review_limit:101}, {country:"USA"}]) {
    assert.throws(() => validateGooglePlaySource({}, {category:"BUSINESS", ...invalid}, null, null), ZodError);
  }
  assert.throws(() => validateGooglePlaySource({auth:{type:"basic"}}, {}, null, "BUSINESS"), ZodError);
  assert.throws(() => validateGooglePlaySource({}, {}, "secret/example", "BUSINESS"), /credentials_not_supported/);
  assert.equal((prepareQueryDefinition("google-play", {category:"BUSINESS", ai_extraction:review}).ai_extraction as Record<string, unknown>).profile,"review-v1");
});

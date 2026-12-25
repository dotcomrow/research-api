import { z } from "zod";
import { prepareQueryDefinition, validateGooglePlaySource } from "./extraction.js";

export const continuousSourceKeys = ["apple-app-store", "google-play", "hacker-news", "public-web"] as const;
const category = z.string().regex(/^[A-Z][A-Z0-9_]{1,49}$/);
const market = z.strictObject({
  country: z.string().regex(/^[a-z]{2}$/i).default("us"),
  maxApps: z.number().int().min(1).max(25).default(10),
  reviewLimit: z.number().int().min(1).max(100).default(25),
  maxRating: z.number().min(1).max(5).optional(),
  minRatingCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  minDownloads: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  reviewAnalysis: z.boolean().default(true),
});
export const programInput = z.object({
  programKey: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(2).max(160),
  description: z.string().max(4000).optional(),
  seedTerms: z.array(z.string().trim().min(2).max(300)).max(50).default([]),
  seedUrls: z.array(z.string().url().max(2000)).max(50).default([]),
  googlePlayCategories: z.array(category).max(25).default([]),
  sources: z.array(z.enum(continuousSourceKeys)).min(1).max(4),
  market: market.optional(),
  scanInterval: z.string().regex(/^\d+(s|m|h|d)$/i).default("1d"),
  followLinks: z.boolean().default(true),
  maxDepth: z.number().int().min(0).max(10).default(2),
  maxLinksPerPage: z.number().int().min(1).max(200).default(40),
  maxPagesPerCycle: z.number().int().min(1).max(1000).default(100),
  startNow: z.boolean().default(true),
}).superRefine((input, ctx) => {
  if (input.sources.includes("google-play") && !input.googlePlayCategories.length)
    ctx.addIssue({code:"custom", path:["googlePlayCategories"], message:"Choose at least one Google Play category"});
  if (input.sources.some(s => s === "apple-app-store" || s === "hacker-news") && !input.seedTerms.length)
    ctx.addIssue({code:"custom", path:["seedTerms"], message:"Provide at least one search term for Apple or Hacker News"});
  if (input.sources.includes("public-web") && !input.seedUrls.length)
    ctx.addIssue({code:"custom", path:["seedUrls"], message:"Provide at least one public website URL"});
  if (input.sources.includes("google-play") || input.market) {
    const candidatePages =
      (input.sources.includes("google-play") ? new Set(input.googlePlayCategories).size : 0) +
      (input.sources.includes("apple-app-store") && input.market ? new Set(input.seedTerms).size : 0);
    if (candidatePages * (input.market?.maxApps ?? 10) > input.maxPagesPerCycle)
      ctx.addIssue({code:"custom",path:["maxPagesPerCycle"],message:"App candidates across all selected marketplace scans must fit the per-cycle page budget"});
    const m = /^(\d+)(s|m|h|d)$/i.exec(input.scanInterval)!;
    const seconds = Number(m[1]) * ({s:1,m:60,h:3600,d:86400}[m[2]!.toLowerCase()] ?? 0);
    if (!Number.isSafeInteger(seconds) || seconds < 3600)
      ctx.addIssue({code:"custom", path:["scanInterval"], message:"Marketplace programs must run at least one hour apart"});
  }
});
type Program = z.infer<typeof programInput>;
type Source = typeof continuousSourceKeys[number];

export function programSeeds(input: Program, source: Source): string[] {
  return [...new Set(source === "public-web" ? input.seedUrls : source === "google-play" ? input.googlePlayCategories : input.seedTerms)];
}

/** Keep the marketplace filters source-specific; Apple rating counts are never called downloads. */
export function programQuery(input: Program, source: Source, seed: string, programId: string, sourceId: string): Record<string, unknown> {
  const base = { target_name: seed, program_id: programId, program_source_id: sourceId, continuous: true };
  const m = input.market ?? (source === "google-play" ? market.parse({}) : undefined);
  if ((source === "google-play" || source === "apple-app-store") && m) {
    const filters = {
      ...base, country: m.country.toLowerCase(), max_apps: m.maxApps, review_limit: m.reviewLimit,
      ...(m.minRatingCount !== undefined ? {min_rating_count:m.minRatingCount} : {}),
      ...(m.maxRating !== undefined ? {max_rating:m.maxRating} : {}),
      include_listings: true,
      ...(m.reviewAnalysis ? {ai_extraction:{enabled:true,profile:"review-v1"}} : {}),
    };
    const definition = source === "google-play"
      ? {...filters, category:seed, ...(m.minDownloads !== undefined ? {min_downloads:m.minDownloads} : {})}
      : {...filters, limit:m.maxApps};
    if (source === "google-play") validateGooglePlaySource({}, definition, null, seed);
    return prepareQueryDefinition(source, definition);
  }
  return { ...base, ...(source === "public-web" ? {urls:[seed]} : {}), country:"us", limit:50, review_limit:100 };
}

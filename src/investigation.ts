type ArtifactInvestigationRow = {
  artifact_id: string;
  title: string | null;
  summary_text: string | null;
  analysis_result: unknown;
};

export type InvestigationTargetResolution = {
  searchText: string;
  context: Record<string, unknown>;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function extractedText(value: unknown, depth = 0): string[] {
  if (depth > 4 || value === null || value === undefined) return [];
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (Array.isArray(value)) return value.flatMap((item) => extractedText(item, depth + 1));
  return Object.values(record(value)).flatMap((item) => extractedText(item, depth + 1));
}

function boundedSearchText(value: unknown, fallback: string): string {
  const compact = extractedText(value).join(" ").replace(/\s+/g, " ").trim();
  const selected = compact || fallback.trim();
  return selected.length <= 280 ? selected : `${selected.slice(0, 277).trimEnd()}…`;
}

export function resolveArtifactInvestigationTarget(row: ArtifactInvestigationRow): InvestigationTargetResolution {
  const analysis = record(row.analysis_result);
  const extraction = record(analysis.custom_extraction);
  const extractionSucceeded = extraction.status === "succeeded" && extraction.output !== undefined;
  const fallback = row.summary_text?.trim() || row.title?.trim() || "Collected source";
  const searchText = boundedSearchText(extractionSucceeded ? extraction.output : row.summary_text, fallback);

  return {
    searchText,
    context: {
      analysis_source: extractionSucceeded ? "task-ai-extraction" : row.summary_text ? "artifact-analysis-summary" : "artifact-title",
      artifact_id: row.artifact_id,
      processed_search_seed: searchText,
      analysis_summary: row.summary_text,
      ai_extraction_status: extraction.status ?? null,
      ai_extraction_output_format: extraction.output_format ?? null,
      ai_extraction_chat_id: extraction.chat_id ?? null,
      artifact_analysis_result_retained: true
    }
  };
}

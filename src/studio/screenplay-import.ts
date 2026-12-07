import type { Film, Theme } from "./model";

export const maximumScreenplayFileBytes = 4 * 1024 * 1024;
const invalid = () => new Error("Choose a valid Lineage project JSON with a complete screenplay.");
const sourceMismatch = () => new Error("The source IDs in this screenplay must match this draft’s sources.");

export function editableScreenplayDraft(film: Film): boolean {
  return !film.productionPreparation && !film.paymentReference && !film.job && !film.outputId
    && !film.outputAt && !film.outputType && !film.archivedAt && !film.trashedAt
    && !film.localVideoJobId && !film.localVideoRequestId && !film.aiVideoJobId && !film.aiVideoRequestId
    && !film.ltxFilmJobId && !film.ltxFilmRequestId && !film.ltxFilmSubmission
    && Array.isArray(film.scenes) && film.scenes.every(scene => !scene.shot);
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) throw invalid();
  return value;
}
function text(value: unknown, limit = 20_000, required = false): string {
  if (typeof value !== "string" || value.length > limit || (required && !value.trim())) throw invalid();
  return value;
}
function id(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)) throw invalid();
  return value;
}
function unique(values: string[]): Set<string> {
  const ids = new Set(values);
  if (ids.size !== values.length) throw invalid();
  return ids;
}
function rows(value: unknown, limit: number) {
  const values = list(value, limit).map(record);
  unique(values.map(row => id(row.id)));
  return values;
}
function references(value: unknown, allowed: Set<string>): string[] {
  const ids = list(value, allowed.size).map(ref => {
    if (typeof ref !== "string" || !allowed.has(ref)) throw sourceMismatch();
    return ref;
  });
  unique(ids);
  return ids;
}
function themes(value: unknown, limit: number): Theme[] {
  return rows(value, limit).map(row => ({ id: id(row.id), title: text(row.title, 500, true),
    plot: text(row.plot), climax: text(row.climax), reason: text(row.reason) }));
}

// Project exports can contain private source text, saved receipts, and provider
// metadata. Only the explicitly selected creative fields below enter this draft.
export function importScreenplay(draft: Film, json: string): Film {
  if (!editableScreenplayDraft(draft)) throw new Error("Open a separate editable draft before importing a screenplay.");
  if (new TextEncoder().encode(json).byteLength > maximumScreenplayFileBytes) throw invalid();
  let value: unknown;
  try { value = JSON.parse(json.replace(/^\uFEFF/, "")); } catch { throw invalid(); }
  const input = record(value);
  const incoming = rows(input.sources, 200);
  const linked = unique(draft.sources.map(source => source.id));
  if (incoming.length !== linked.size || incoming.some(source => !linked.has(id(source.id)))) throw sourceMismatch();
  const script = text(input.script, 200_000);
  if (script.trim()) linked.add("@family-narrative");

  const characters = rows(input.characters, 16).map(row => {
    const characterId = id(row.id), name = text(row.name, 500, true);
    const basis = row.basis;
    if (basis !== "documented" && basis !== "inferred" && basis !== "invented") throw invalid();
    const sourceIds = references(row.sourceIds, linked);
    const existing = draft.characters.find(actor => actor.id === characterId && actor.name === name)?.referencePhotoId;
    if (row.referencePhotoId && row.referencePhotoId !== existing)
      throw new Error("Select any new cast reference photo in the studio before importing this screenplay.");
    if (existing && !sourceIds.includes(existing)) throw new Error("Keep the existing cast reference photo linked to its character.");
    return { id: characterId, name, basis, role: text(row.role), description: text(row.description), sourceIds,
      ...(existing ? { referencePhotoId: existing } : {}) } satisfies Film["characters"][number];
  });
  const cast = new Set(characters.map(actor => actor.id));
  const scenes = rows(input.scenes, 30).map(row => ({
    id: id(row.id), title: text(row.title, 500, true), narration: text(row.narration), visual: text(row.visual, 20_000, true),
    dialogue: text(row.dialogue), dramatization: text(row.dramatization),
    sourceIds: references(row.sourceIds, linked), characterIds: references(row.characterIds, cast),
  }));
  const duration = input.duration, style = input.style, factuality = input.factuality;
  if (!scenes.length || typeof duration !== "number" || !Number.isInteger(duration) || duration < 15 || duration > 600
    || (style !== "Documentary" && style !== "Cinematic") || (factuality !== "based-on-a-true-story" && factuality !== "documentary")
    || typeof input.music !== "boolean") throw invalid();
  const assumptions = rows(input.assumptions, 40).map(row => ({
    id: id(row.id), description: text(row.description, 20_000, true), reason: text(row.reason),
  }));
  const screenplay = { title: text(input.title, 200, true), ancestor: text(input.ancestor, 150, true), era: text(input.era, 200), script,
    style, duration, factuality, music: input.music, logline: text(input.logline), themes: themes(input.themes, 40),
    selectedThemes: themes(input.selectedThemes, 3), characters, scenes, assumptions } satisfies Partial<Film>;
  if (new TextEncoder().encode(JSON.stringify(screenplay)).byteLength > 1_500_000) throw invalid();
  return { ...draft, ...screenplay, sourceCoverage: undefined, generatedBy: "Imported screenplay", updatedAt: new Date().toISOString() };
}

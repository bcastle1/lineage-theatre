import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { buildFilmManifest } from "../api/_lib/film-production.mjs";
import { planSeedanceShots } from "../api/_lib/kling-film-plan.mjs";

async function compiledUrl(name, modelUrl) {
  const source = await readFile(new URL(`../src/studio/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
  const code = modelUrl ? outputText.replace('from "./model"', `from "${modelUrl}"`) : outputText;
  return `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
}
const modelUrl = await compiledUrl("model");
const { newFilm, productionPreparationInput } = await import(modelUrl);
const { importScreenplay, editableScreenplayDraft } = await import(await compiledUrl("screenplay-import", modelUrl));
function fixture() {
  const sources = Array.from({ length: 6 }, (_, i) => ({ id: crypto.randomUUID(), name: `Letter ${i + 1}.txt`, type: "text/plain", size: 10, text: "Original." }));
  const draft = { ...newFilm(), title: "Separate draft", sources, sourceCoverage: { readSources: 6 } };
  const theme = { id: "orchard", title: "The apple harvest", plot: "A family picks apples.", climax: "They share the harvest.", reason: "From the family letters." };
  const input = { ...newFilm(), title: "The Apple Basket", ancestor: "A fictional orchard family", script: "A family grew an orchard.",
    era: "1910", duration: 60, music: false, logline: "One family's first harvest.", themes: [theme], selectedThemes: [theme],
    sources: sources.map(source => ({ ...source, text: "This export must never overwrite the letter." })),
    characters: [{ id: "jo", name: "Jo", role: "Daughter", description: "An orchard keeper.", basis: "documented", sourceIds: [sources[0].id] }],
    assumptions: [{ id: "note-1", description: "Spoken dialogue is dramatized.", reason: "The letters describe the visit." }],
    scenes: sources.map((source, i) => ({ id: `scene-${i}`, title: `Harvest ${i + 1}`, visual: "Jo picks an apple.",
      narration: "", dialogue: "Jo: Take this one.", dramatization: "Reconstructed conversation.", characterIds: ["jo"], sourceIds: [source.id] })) };
  return { draft, input };
}
test("six-scene import preserves the editable identity, local originals and authored plan through production preparation", () => {
  const { draft, input } = fixture();
  Object.assign(input, { job: { id: "external-job" }, paymentReference: { orderId: "foreign" }, outputId: "foreign",
    consent: true, sourceCoverage: { readSources: 40 }, providerId: "external" });
  input.scenes[0].shot = { id: "foreign-shot" };
  const result = importScreenplay(draft, "\ufeff" + JSON.stringify(input));
  assert.equal(result.sources, draft.sources);
  assert.equal(result.id, draft.id);
  assert.equal(draft.title, "Separate draft");
  assert.equal(result.title, input.title);
  assert.equal(result.duration, 60);
  assert.deepEqual(result.scenes.map(x => x.id), input.scenes.map(x => x.id));
  for (const key of ["paymentReference", "job", "consent", "outputId", "sourceCoverage"]) assert.equal(result[key], undefined);
  assert.equal(result.scenes[0].shot, undefined);
  assert.equal(result.providerId, draft.providerId);
  const expected = productionPreparationInput({ ...input, id: draft.id, sources: draft.sources });
  assert.deepEqual(productionPreparationInput(result), expected);
  const manifest = planSeedanceShots(buildFilmManifest(productionPreparationInput(result)).manifest);
  assert.equal(manifest.targetDurationSeconds, 60);
  assert.deepEqual(manifest.screenplay.scenes.map(scene => scene.dialogue), input.scenes.map(scene => scene.dialogue));
});
test("invalid or foreign source, cast, scene, screenplay or photo references cannot be imported", () => {
  for (const mutate of [
    p => p.sources.pop(), p => p.sources[0].id = "other-source", p => p.sources[1].id = p.sources[0].id,
    p => p.scenes[0].sourceIds = ["other-source"], p => p.scenes[0].characterIds = ["missing-actor"],
    p => p.characters[0].referencePhotoId = p.sources[0].id, p => p.characters[0].basis = "unknown",
    p => p.scenes[1].id = p.scenes[0].id, p => p.scenes[0].id = "bad/id", p => p.scenes[0].dialogue = {},
    p => p.scenes = [], p => p.duration = 1000, p => p.scenes[0].visual = "z".repeat(20_001),
  ]) {
    const { draft, input } = fixture(); mutate(input);
    assert.throws(() => importScreenplay(draft, JSON.stringify(input)));
    assert.equal(draft.title, "Separate draft");
  }
});
test("prepared, paid, submitted, completed, archived and trashed local drafts are protected", () => {
  const { draft, input } = fixture();
  for (const field of ["productionPreparation", "paymentReference", "job", "outputId", "archivedAt", "trashedAt",
    "localVideoRequestId", "aiVideoJobId", "ltxFilmSubmission"]) {
    const protectedDraft = { ...draft, [field]: {} };
    assert.equal(editableScreenplayDraft(protectedDraft), false);
    assert.throws(() => importScreenplay(protectedDraft, JSON.stringify(input)), /separate editable draft/);
  }
  assert.throws(() => importScreenplay({ ...draft, scenes: [{ ...input.scenes[0], shot: {} }] }, JSON.stringify(input)));
});

test("an imported historical documentary screenplay keeps its sources and wording in a cinematic draft", () => {
  const { draft, input } = fixture();
  input.style = "Documentary"; input.factuality = "documentary";
  input.script += " Quote the family's words exactly.";
  const before = structuredClone(input);
  const result = importScreenplay(draft, JSON.stringify(input));
  assert.equal(result.style, "Cinematic");
  assert.equal(result.factuality, "based-on-a-true-story");
  assert.equal(result.id, draft.id);
  assert.equal(result.script, input.script);
  assert.deepEqual(result.scenes, input.scenes);
  assert.deepEqual(result.assumptions, input.assumptions);
  assert.deepEqual(result.sources, draft.sources);
  assert.deepEqual(input, before);
});

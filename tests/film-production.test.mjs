import test from "node:test";
import assert from "node:assert/strict";
import { buildFilmManifest, createFilmProductionService, fictionalOperatorProject, productionJobPath, validateProviderOutput } from "../api/_lib/film-production.mjs";
import { userPath, digest } from "../api/_lib/auth.mjs";
import { planKlingShots, planSeedanceShots } from '../api/_lib/kling-film-plan.mjs';
import { testSeedanceQualification } from './fixtures/seedance-qualification.mjs';
import { FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { FAL_FUNDING_PATH } from '../api/_lib/fal-funding.mjs';
import { createFalProductionAdapter, FAL_RECIPE_VERSION, SEEDANCE_RECIPE_VERSION } from '../api/_lib/fal-production.mjs';

const email = "customer@example.invalid";
const owner = { email: "erik@brocotech.ai", role: "owner", status: "active" };
const idempotencyKey = "fictional-test-request-001";
const at = Date.parse("2026-09-14T12:00:00Z");
function store() {
  const records = new Map(); let revision = 0;
  return { records,
    readRecordImpl: async path => records.has(path) ? structuredClone(records.get(path)) : null,
    writeRecordImpl: async (path, value, etag) => {
      if (records.has(path) ? records.get(path).etag !== etag : etag !== undefined) throw new Error("precondition failed");
      records.set(path, { value: structuredClone(value), etag: `etag-${++revision}` });
    },
  };
}
function adapter(overrides = {}) {
  // In-memory mock of production branching only. These fabricated capabilities,
  // grants and outputs are not provider approval or production readiness evidence.
  return { id: "magiclight", environment: "production", available: true,
    evidence: { apiVerified: true, qualityVerified: true, commercialTermsVerified: true, reconciliationVerified: true }, outputHosts: ["media.example.invalid"],
    validateManifest: async () => ({ ready: true, maximumCostCents: 300 }),
    quote: async ({ manifestHash }) => ({ manifestHash, quoteReference: "fixture-price-1", currency: "USD", providerCostCents: 300, expiresAt: new Date(at + 60_000).toISOString() }),
    submitShot: async ({ shot }) => ({ status: "queued", providerJobId: `fixture-job-${shot.id}` }),
    reconcileShot: async () => ({ status: "uncertain" }),
    pollShot: async ({ providerJobId }) => ({ status: "completed", providerJobId, output: { url: "https://media.example.invalid/fixture.mp4?token=private-test-token", contentType: "video/mp4", sizeBytes: 200, durationSeconds: 5 } }),
    ...overrides,
  };
}
const grant = async ({ manifestHash }) => ({ allowed: true, manifestHash, environment: "production", budgetCents: 300, expiresAt: new Date(at + 600_000).toISOString(), fictionalOnly: false });
const prepare = (service, overrides = {}) => service.prepare({ email, project: fictionalOperatorProject(), idempotencyKey, preparationConsent: true, ...overrides });

test('new preparations require cinematic treatment and existing documentary preparations keep their original hash when retried or repriced', async () => {
  const data = store(), service = createFilmProductionService({...data, now:()=>at, adapter:adapter()});
  const project = {...fictionalOperatorProject(),style:'Documentary',factuality:'documentary'};
  for (const treatment of [{style:'Documentary'}, {factuality:'documentary'}, {style:'Cinematic',factuality:'documentary'}]) {
    await assert.rejects(prepare(service,{project:{...fictionalOperatorProject(),...treatment}}),{status:422,code:'CINEMATIC_FILM_REQUIRED'});
  }
  assert.equal(data.records.size,0);
  const implicit = fictionalOperatorProject(); delete implicit.style; delete implicit.factuality;
  const original = await prepare(service,{project:implicit});
  assert.equal(original.manifestHash,buildFilmManifest(fictionalOperatorProject()).manifestHash);
  const path = productionJobPath(email,original.id), record = data.records.get(path);
  const historical = buildFilmManifest(project);
  Object.assign(record.value,historical);
  const unchanged = structuredClone(record);
  assert.equal((await prepare(service,{project})).manifestHash,historical.manifestHash);
  assert.equal((await service.getPrepared({email,id:original.id})).manifest.style,'Documentary');
  const repriced = await service.quoteForPayment(project,{email},{preparedId:original.id,manifestHash:historical.manifestHash,idempotencyKey});
  assert.equal(repriced.manifestHash,historical.manifestHash);
  await assert.rejects(prepare(service,{project:{...project,title:'A changed film'}}),{code:'IDEMPOTENCY_CONFLICT'});
  assert.deepEqual(data.records.get(path),unchanged);
});

test('an existing Seedance preparation retries and reprices with its original shot plan',async()=>{
  const data=store(), service=createFilmProductionService({...data,now:()=>at,adapter:adapter({id:'fal',model:'seedance',modelVersion:SEEDANCE_RECIPE_VERSION})});
  const project={...fictionalOperatorProject(),duration:60};
  const first=await prepare(service,{project});
  const path=productionJobPath(email,first.id),saved=data.records.get(path),manifest=planSeedanceShots(buildFilmManifest(project).manifest,{pacingVersion:0});
  const manifestHash=digest(JSON.stringify(manifest));
  assert.notEqual(manifestHash,first.manifestHash);
  saved.value={...saved.value,manifestHash,manifest,shots:manifest.shots.map(shot=>({id:shot.id,status:'prepared'}))};
  assert.equal((await prepare(service,{project})).manifestHash,manifestHash);
  const repriced=await service.quoteForPayment(project,{email},{preparedId:first.id,manifestHash,idempotencyKey});
  assert.equal(repriced.manifestHash,manifestHash);
  assert.equal((await service.getPrepared({email,id:first.id})).manifest.productionPlan.pacingVersion,undefined);
  await assert.rejects(prepare(service,{project:{...project,title:'An actual edit'}}),{code:'IDEMPOTENCY_CONFLICT'});
});

test('cast preflight rejection remains terminal and preserves only fixed diagnostics without another submission', async () => {
  for (const failureCode of ['CAST_START_FRAME_MISMATCH', 'CAST_START_FRAME_GENERATION_FAILED', 'private-provider-response']) {
    const data = store(); let calls = 0;
    const service = createFilmProductionService({ ...data, now: () => at, authorize: grant,
      adapter: adapter({ submitShot: async input => {
        assert.equal(input.email, email); calls++; return { status: 'failed', failureCode };
      } }) });
    const prepared = await prepare(service);
    const result = await service.advance({ email, id: prepared.id });
    assert.equal(result.status, 'failed');
    const saved = await service.getPrepared({ email, id: prepared.id });
    assert.equal(saved.shots[0].failureCode, failureCode.startsWith('CAST_') ? failureCode : undefined);
    assert.doesNotMatch(JSON.stringify(result), /CAST_START_FRAME|private-provider-response/);
    await service.advance({ email, id: prepared.id }); assert.equal(calls, 1);
  }
});

test('parallel-capable providers admit distinct authorized scenes before polling, without duplicating a shot', async()=>{
  const data=store(),submitted=[],polled=[];let clock=at;
  const service=createFilmProductionService({...data,now:()=>clock,authorize:grant,
    adapter:adapter({maxConcurrentShots:4,submitShot:async({shot})=>{submitted.push(shot.id);return {status:'queued',providerJobId:`fixture-${shot.id}`};},
      pollShot:async({shot,providerJobId})=>{polled.push(shot.id);return {status:'processing',providerJobId};}})});
  const job=await prepare(service);
  for(let n=0;n<job.shotCount;n++){clock+=1000;await service.advance({email,id:job.id});}
  assert.equal(new Set(submitted).size,job.shotCount);assert.equal(polled.length,0);
  for(let n=0;n<job.shotCount;n++){clock+=1000;await service.advance({email,id:job.id});}
  assert.equal(submitted.length,job.shotCount);assert.deepEqual(polled,submitted);
});

test('retired v1 plans reconcile in-flight scenes before surfacing unstarted scenes for review', async () => {
  for (const maxConcurrentShots of [1, 4]) {
    const data = store(), polled = [];
    const service = createFilmProductionService({ ...data, now: () => at,
      authorize: () => assert.fail('Retired plans cannot request another spending grant'),
      adapter: adapter({ id: 'fal', model: 'kling', modelVersion: FAL_RECIPE_VERSION, maxConcurrentShots,
        validateManifest: () => assert.fail('Do not validate another new request'), submitShot: () => assert.fail('No submission'),
        pollShot: async ({ shot, providerJobId, authorizeSpend }) => {
          polled.push(shot.id); assert.equal(await authorizeSpend(), false);
          return { status: 'completed', providerJobId, output: { url: 'https://media.example.invalid/existing.mp4',
            contentType: 'video/mp4', sizeBytes: 200, durationSeconds: 5 } };
        } }) });
    const prepared = await prepare(service), path = productionJobPath(email, prepared.id), saved = data.records.get(path);
    const manifest = planKlingShots(buildFilmManifest(fictionalOperatorProject()).manifest, { characterBindingVersion: 1 });
    saved.value.manifest = manifest; saved.value.manifestHash = digest(JSON.stringify(manifest));
    saved.value.provider = { id: 'fal', model: 'kling', recipe: FAL_RECIPE_VERSION }; saved.value.status = 'processing';
    saved.value.shots.forEach((shot, index) => { shot.requestKey = digest(`${prepared.id}:${saved.value.manifestHash}:${shot.id}`);
      if (index === 0) Object.assign(shot, { status: 'queued', providerJobId: 'existing-fixture-request', submittedAt: new Date(at - 5000).toISOString() }); });
    await service.advance({ email, id: prepared.id });
    assert.deepEqual(polled, [manifest.shots[0].id]);
    const before = JSON.stringify(data.records.get(path));
    await assert.rejects(service.advance({ email, id: prepared.id }), { code: 'FILM_CHARACTER_BINDING_RETIRED' });
    assert.equal(JSON.stringify(data.records.get(path)), before);
    data.records.get(path).value.status = 'failed';
    const failed = JSON.stringify(data.records.get(path));
    assert.equal((await service.advance({ email, id: prepared.id })).status, 'failed');
    assert.equal(JSON.stringify(data.records.get(path)), failed);
  }
});

test("manifest preserves reviewed screenplay, hashes evidence, sets exact target timing and excludes client provider flags", () => {
  assert.equal(buildFilmManifest(fictionalOperatorProject()).manifestHash, "18e3e118024fbae9006336b9de74187777bcf8126ac83ee7929d74eee16ee46f", "previously prepared valid films keep their exact manifest hash");
  const project = fictionalOperatorProject(); project.apiVerified = true; project.providerKey = "must-not-save"; project.outputUrl = "https://untrusted.invalid";
  const result = buildFilmManifest(project);
  assert.equal(result.manifest.shots.reduce((sum, shot) => sum + shot.targetDurationMs, 0), 15000);
  assert.equal(result.manifest.shots.at(-1).startMs + result.manifest.shots.at(-1).targetDurationMs, 15000);
  assert.equal(result.manifest.continuity.length, 2); assert.equal(result.manifest.qualityVerified, false);
  assert.equal(result.manifestHash, buildFilmManifest(structuredClone(project)).manifestHash);
  project.scenes[0].narration = "A revised fictional opening.";
  assert.notEqual(result.manifestHash, buildFilmManifest(project).manifestHash);
  assert.doesNotMatch(JSON.stringify(result), /must-not-save|apiVerified|outputUrl|providerKey|"script"|"text"/);
});

test("malformed film fields, invalid source IDs, duration and oversized screenplay fail before persistence", async () => {
  const data = store(), service = createFilmProductionService(data);
  for (const change of [p => p.scenes[0].sourceIds = "invalid", p => p.scenes[0].characterIds.push({ id: "invalid" }),
    p => p.characters = {}, p => p.scenes = [], p => p.scenes[0].dialogue = 42, p => p.assumptions = null,
    p => p.selectedThemes[0].reason = { text: "invalid" }, p => p.scenes.push(...Array(30).fill(p.scenes[0])),
    p => p.sources.push(p.sources[0]), p => p.sources[0].id = "@family-narrative", p => p.sources[0].id = " ",
    p => p.duration = 0, p => p.scenes[0].narration = "x".repeat(1_600_000)]) {
    const project = fictionalOperatorProject(); change(project);
    await assert.rejects(prepare(service, { project }));
  }
  assert.equal(data.records.size, 0);
});

test("photo evidence and edited references do not require a screenplay review to prepare pricing", async () => {
  const project = fictionalOperatorProject(), before = structuredClone(project);
  project.sources[0] = { id: "fictional-source", name: "fictional-garden.png", type: "image/png", text: "", note: "" };
  project.characters[0].basis = "inferred";
  project.characters[0].sourceIds.push("earlier-source-reference");
  project.scenes[0].characterIds.push("earlier-cast-reference");
  project.scenes[0].dramatization = "";
  const original = structuredClone(project), data = store(), service = createFilmProductionService(data);
  const prepared = await prepare(service, { project });
  const { manifest } = await service.manifest({ email, id: prepared.id });
  assert.equal(prepared.status, "prepared");
  assert.deepEqual(manifest.screenplay.characters, project.characters);
  assert.deepEqual(manifest.screenplay.scenes, project.scenes);
  assert.equal(manifest.sources[0].hasReadableText, false);
  assert.equal(manifest.sources[0].name, "fictional-garden.png");
  assert.deepEqual(project, original);
  assert.equal(manifest.screenplay.scenes[0].narration, before.scenes[0].narration);
});

test("one or two saved scenes and absent optional story metadata remain priceable without invented content", () => {
  for (const count of [1, 2]) {
    const project = fictionalOperatorProject();
    project.scenes = project.scenes.slice(0, count).map(({ title, narration, visual }) => ({ title, narration, visual }));
    delete project.characters; delete project.assumptions; delete project.selectedThemes; delete project.logline;
    const original = structuredClone(project), { manifest } = buildFilmManifest(project);
    assert.equal(manifest.shots.length, count);
    assert.equal(manifest.shots.reduce((sum, shot) => sum + shot.targetDurationMs, 0), project.duration * 1000);
    assert.deepEqual(manifest.screenplay.characters, []);
    assert.deepEqual(manifest.screenplay.assumptions, []);
    assert.deepEqual(manifest.screenplay.selectedThemes, []);
    assert.equal(manifest.screenplay.logline, "");
    assert.deepEqual(manifest.screenplay.scenes.map(({ title, narration, visual }) => ({ title, narration, visual })), project.scenes);
    assert.ok(manifest.screenplay.scenes.every(scene => !scene.dramatization && !scene.dialogue && !scene.characterIds.length));
    assert.deepEqual(project, original);
  }
});

test("all 200 uploaded sources plus the family narrative can remain referenced", () => {
  const project = fictionalOperatorProject();
  project.sources = Array.from({ length: 200 }, (_, index) => ({ id: `source-${index}`, name: `Source ${index}`, type: "text/plain", text: "Fictional source." }));
  const ids = ["@family-narrative", ...project.sources.map(source => source.id)];
  project.characters[0].sourceIds = ids;
  project.scenes[0].sourceIds = ids;
  const { manifest } = buildFilmManifest(project);
  assert.deepEqual(manifest.screenplay.characters[0].sourceIds, ids);
  assert.deepEqual(manifest.screenplay.scenes[0].sourceIds, ids);
});

test("a very uneven script never creates zero-length or overlapping scene targets", () => {
  const project = fictionalOperatorProject();
  project.scenes[0].narration = "word ".repeat(100_000);
  project.scenes[1].narration = ""; project.scenes[2].narration = "";
  const { manifest } = buildFilmManifest(project);
  assert.equal(manifest.shots.reduce((sum, shot) => sum + shot.targetDurationMs, 0), 15_000);
  for (const [index, shot] of manifest.shots.entries()) {
    assert.ok(shot.targetDurationMs > 0);
    if (index) assert.equal(shot.startMs, manifest.shots[index - 1].startMs + manifest.shots[index - 1].targetDurationMs);
  }
});

test("preparation requires storage consent, remains private per account and is durable across service instances", async () => {
  const data = store(), service = createFilmProductionService(data);
  await assert.rejects(prepare(service, { preparationConsent: false }), /saved privately/);
  assert.equal(data.records.size, 0);
  const result = await prepare(service);
  assert.equal(result.status, "prepared"); assert.equal(result.preparationOnly, true);
  assert.equal((await createFilmProductionService(data).status({ email, id: result.id })).manifestHash, result.manifestHash);
  await assert.rejects(service.status({ email: "other@example.invalid", id: result.id }), e => e.status === 404);
  const downloaded = await service.manifest({ email, id: result.id }); downloaded.manifest.title = "Changed outside storage";
  assert.notEqual((await service.manifest({ email, id: result.id })).manifest.title, downloaded.manifest.title);
  assert.doesNotMatch(JSON.stringify(result), /magiclight|supplier|provider|media\.example/i);
});

test("concurrent and lost-response preparation retries reuse one immutable job; changed content conflicts", async () => {
  const data = store(), service = createFilmProductionService(data);
  const results = await Promise.all([prepare(service), prepare(service), prepare(service)]);
  assert.equal(new Set(results.map(r => r.id)).size, 1); assert.equal(data.records.size, 1);
  const project = fictionalOperatorProject(); project.title = "Changed title";
  await assert.rejects(prepare(service, { project }), e => e.status === 409 && e.code === "IDEMPOTENCY_CONFLICT");
  assert.equal((await service.manifest({ email, id: results[0].id })).manifest.title, fictionalOperatorProject().title);
});

test("keys, environment flags and browser evidence never enable the default production adapter", async () => {
  const data = store(), service = createFilmProductionService(data);
  const project = { ...fictionalOperatorProject(), preparationConsent: true, apiVerified: true, qualityVerified: true, providerCostCents: 1 };
  await assert.rejects(service.quoteForPayment(project, { email }, { idempotencyKey }), e => e.code === "PRODUCTION_UNAVAILABLE");
  const job = await prepare(service);
  await assert.rejects(service.advance({ email, id: job.id, apiVerified: true, paid: true }), e => e.code === "PRODUCTION_UNAVAILABLE");
  assert.equal((await service.status({ email, id: job.id })).status, "prepared");
});

test("server quote is bound to validated immutable manifest and exact cost, never browser amounts", async () => {
  const data = store(), service = createFilmProductionService({ ...data, adapter: adapter(), now: () => at });
  const project = { ...fictionalOperatorProject(), preparationConsent: true, providerCostCents: 1, amountCents: 1 };
  const quote = await service.quoteForPayment(project, { email }, { idempotencyKey });
  assert.equal(quote.providerCostCents, 300); assert.equal(quote.manifestHash, buildFilmManifest(project).manifestHash);
  assert.equal(quote.amountCents, undefined); assert.equal(quote.environment, "production");
  const invalid = createFilmProductionService({ ...data, adapter: adapter({ quote: async () => ({ currency: "USD", providerCostCents: 1, manifestHash: "wrong" }) }), now: () => at });
  await assert.rejects(invalid.quoteForPayment(project, { email }, { idempotencyKey }), e => e.code === "PRODUCTION_UNAVAILABLE");
});

test("renewed quotes retain the owned prepared plan and use a separate stable provider retry key", async () => {
  const data = store(), calls = [];
  let time = at;
  const service = createFilmProductionService({ ...data, now: () => time, adapter: adapter({
    quote: async request => {
      calls.push(request);
      return { manifestHash: request.manifestHash, quoteReference: `fixture-price-${time}`, currency: "USD", providerCostCents: 300, expiresAt: new Date(time + 60_000).toISOString() };
    },
  }) });
  const prepared = await prepare(service), project = fictionalOperatorProject();
  const input = { preparedId: prepared.id, manifestHash: prepared.manifestHash, idempotencyKey: "first-price-request-001" };
  const first = await service.quoteForPayment(project, { email }, input);
  await service.quoteForPayment(project, { email }, input);
  assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
  time += 120_000;
  const renewed = await service.quoteForPayment(project, { email }, { ...input, idempotencyKey: "renew-price-request-002" });
  assert.equal(first.preparedId, prepared.id); assert.equal(renewed.preparedId, prepared.id);
  assert.equal(renewed.manifestHash, prepared.manifestHash);
  assert.notEqual(calls[0].idempotencyKey, calls[2].idempotencyKey);
  assert.notEqual(first.quoteReference, renewed.quoteReference);
  assert.equal(data.records.size, 1);
  assert.equal((await service.status({ email, id: prepared.id })).status, "prepared");
});

test("saved-plan pricing rejects changed content, foreign accounts and invalid references before provider calls", async () => {
  const data = store(); let providerCalls = 0;
  const service = createFilmProductionService({ ...data, now: () => at, adapter: adapter({
    validateManifest: async () => { providerCalls++; return { ready: true }; },
    quote: async () => { providerCalls++; },
  }) });
  const prepared = await prepare(service), project = fictionalOperatorProject();
  const input = { preparedId: prepared.id, manifestHash: prepared.manifestHash, idempotencyKey: "saved-price-request-001" };
  const changed = structuredClone(project); changed.scenes[0].narration = "A different opening scene.";
  await assert.rejects(service.quoteForPayment(changed, { email }, input), e => e.code === "PRODUCTION_PLAN_CHANGED");
  await assert.rejects(service.quoteForPayment(project, { email }, { ...input, manifestHash: "a".repeat(64) }), e => e.code === "PRODUCTION_PLAN_CHANGED");
  await assert.rejects(service.quoteForPayment(project, { email: "other@example.invalid" }, input), e => e.code === "PRODUCTION_NOT_FOUND");
  await assert.rejects(service.quoteForPayment(project, { email }, { ...input, preparedId: "../other" }), e => e.status === 400);
  await assert.rejects(service.quoteForPayment(project, { email }, { ...input, idempotencyKey: "short" }), e => e.status === 400);
  assert.equal(providerCalls, 0); assert.equal(data.records.size, 1);
});

test("a started plan cannot be priced again and owner test plans retain owner authorization", async () => {
  const data = store(); let priceCalls = 0;
  const service = createFilmProductionService({ ...data, now: () => at, authorize: grant, adapter: adapter({ quote: async () => { priceCalls++; } }) });
  const project = fictionalOperatorProject(), prepared = await prepare(service);
  await service.advance({ email, id: prepared.id });
  await assert.rejects(service.quoteForPayment(project, { email }, { preparedId: prepared.id, idempotencyKey }), e => e.code === "PRODUCTION_ALREADY_STARTED");
  await data.writeRecordImpl(userPath(owner.email), owner);
  const operatorPlan = await service.prepareOperatorTest({ actor: owner, idempotencyKey });
  await assert.rejects(service.quoteForPayment(project, { email: owner.email, role: "customer", status: "active" }, { preparedId: operatorPlan.id, idempotencyKey }), e => e.code === "OWNER_REQUIRED");
  assert.equal(priceCalls, 0);
});

test("no submit before trusted budget and matching environment authorization", async () => {
  let submissions = 0; const data = store();
  for (const authorize of [undefined, async args => ({ ...await grant(args), budgetCents: 299 }), async args => ({ ...await grant(args), environment: "sandbox" }), async args => ({ ...await grant(args), expiresAt: "invalid" }), async args => ({ ...await grant(args), fictionalOnly: true })]) {
    const service = createFilmProductionService({ ...data, adapter: adapter({ submitShot: async () => { submissions++; } }), now: () => at, authorize });
    const job = await prepare(service);
    await assert.rejects(service.advance({ email, id: job.id, paid: true, budgetCents: 999999 }));
  }
  assert.equal(submissions, 0);
});

test("authorization expiring during manifest validation leaves the unsubmitted plan resumable", async () => {
  let time = at, submissions = 0, slow = true;
  const data = store(), service = createFilmProductionService({ ...data, now: () => time,
    authorize: async args => ({ ...await grant(args), expiresAt: new Date(time + 1000).toISOString() }),
    adapter: adapter({ validateManifest: async () => { if (slow) time += 1000; return { ready: true, maximumCostCents: 300 }; },
      submitShot: async () => { submissions++; return { status: "queued", providerJobId: "resumed-clip" }; } }) });
  const job = await prepare(service), before = await service.getPrepared({ email, id: job.id });
  await assert.rejects(service.advance({ email, id: job.id }), error => error.code === "PRODUCTION_GRANT_EXPIRED");
  assert.equal(submissions, 0);
  assert.deepEqual(await service.getPrepared({ email, id: job.id }), before);
  slow = false;
  assert.equal((await service.advance({ email, id: job.id })).status, "processing");
  assert.equal(submissions, 1);
});

test("authorization expiring during the saved claim restores only unsubmitted work and resumes with the same request key", async () => {
  let time = at, slow = true;
  const data = store(), submitted = [], service = createFilmProductionService({ ...data, now: () => time,
    writeRecordImpl: async (path, value, etag) => {
      await data.writeRecordImpl(path, value, etag);
      if (slow && value.shots?.some(shot => shot.status === "submitting")) time += 1000;
    },
    authorize: async args => ({ ...await grant(args), expiresAt: new Date(time + 1000).toISOString() }),
    adapter: adapter({ submitShot: async request => { submitted.push(request); return { status: "queued", providerJobId: "resumed-clip" }; } }) });
  const job = await prepare(service), before = await service.getPrepared({ email, id: job.id });
  await assert.rejects(service.advance({ email, id: job.id }), error => error.code === "PRODUCTION_GRANT_EXPIRED");
  const restored = await service.getPrepared({ email, id: job.id });
  assert.equal(submitted.length, 0); assert.equal(restored.status, "prepared");
  assert.deepEqual(restored.shots, before.shots); assert.equal(restored.lease, undefined); assert.equal(restored.authorization, undefined);
  slow = false;
  const restarted = createFilmProductionService({ ...data, now: () => time,
    authorize: async args => ({ ...await grant(args), expiresAt: new Date(time + 1000).toISOString() }),
    adapter: adapter({ submitShot: async request => { submitted.push(request); return { status: "queued", providerJobId: "resumed-clip" }; } }) });
  assert.equal((await restarted.advance({ email, id: job.id })).status, "processing");
  assert.equal(submitted.length, 1); assert.equal(submitted[0].idempotencyKey, before.shots[0].requestKey);
});

test("expiry cleanup cannot overwrite a replacement claim or turn it into a submission retry", async () => {
  let time = at, submissions = 0, reconciliations = 0;
  const data = store(), service = createFilmProductionService({ ...data, now: () => time,
    writeRecordImpl: async (path, value, etag) => {
      await data.writeRecordImpl(path, value, etag);
      if (value.shots?.some(shot => shot.status === "submitting")) {
        time += 1000;
        const saved = data.records.get(path);
        await data.writeRecordImpl(path, { ...saved.value, lease: { token: "replacement-claim", expiresAt: time + 90_000 } }, saved.etag);
      }
    },
    authorize: async args => ({ ...await grant(args), expiresAt: new Date(time + 1000).toISOString() }),
    adapter: adapter({ submitShot: async () => { submissions++; }, reconcileShot: async () => { reconciliations++; return { status: "uncertain" }; } }) });
  const job = await prepare(service);
  await assert.rejects(service.advance({ email, id: job.id }), error => error.code === "PRODUCTION_GRANT_EXPIRED");
  const saved = await service.getPrepared({ email, id: job.id });
  assert.equal(saved.shots[0].status, "submitting"); assert.equal(saved.lease.token, "replacement-claim");
  assert.equal(submissions, 0);
  time += 90_001;
  const restarted = createFilmProductionService({ ...data, now: () => time, adapter: adapter({
    submitShot: async () => { submissions++; }, reconcileShot: async () => { reconciliations++; return { status: "uncertain" }; } }) });
  assert.equal((await restarted.advance({ email, id: job.id })).status, "uncertain");
  assert.equal(submissions, 0); assert.equal(reconciliations, 1);
});

test("uncertain submission never blindly resubmits; subsequent calls reconcile the same stable request key", async () => {
  let submitted = 0, reconciled = 0, requestKey;
  const data = store();
  const service = createFilmProductionService({ ...data, now: () => at, authorize: grant, adapter: adapter({
    submitShot: async request => { submitted++; requestKey = request.idempotencyKey; throw new Error("Timeout with private credential and provider output"); },
    reconcileShot: async request => { reconciled++; assert.equal(request.idempotencyKey, requestKey); return { status: "not-found" }; },
  }) });
  const job = await prepare(service);
  assert.equal((await service.advance({ email, id: job.id })).status, "uncertain");
  assert.equal((await service.advance({ email, id: job.id })).status, "uncertain");
  assert.equal(submitted, 1); assert.equal(reconciled, 1);
  assert.doesNotMatch(JSON.stringify(await service.status({ email, id: job.id })), /private credential|provider|Timeout/i);
});

test("concurrent advance obtains one durable lease and permits only one submit", async () => {
  let submitted = 0; const data = store();
  const service = createFilmProductionService({ ...data, now: () => at, authorize: grant, adapter: adapter({ submitShot: async () => { submitted++; return { status: "queued", providerJobId: "test-job" }; } }) });
  const job = await prepare(service);
  await Promise.all([service.advance({ email, id: job.id }), service.advance({ email, id: job.id })]);
  assert.equal(submitted, 1);
});

test("read-only reconciliation continues after the spending grant expires", async () => {
  let clock = at, checks = 0;
  const data = store();
  const service = createFilmProductionService({ ...data, now: () => clock, authorize: async args => { checks++; return grant(args); }, adapter: adapter({ submitShot: async () => { throw new Error("Ambiguous timeout"); } }) });
  const job = await prepare(service);
  await service.advance({ email, id: job.id });
  clock += 700_000;
  assert.equal((await service.advance({ email, id: job.id })).status, "uncertain");
  assert.equal(checks, 1);
});

test("a process crash after submit claim is reconciled after lease expiry, never resubmitted", async () => {
  let clock = at, submitted = 0, reconciled = 0; const data = store();
  const service = createFilmProductionService({ ...data, now: () => clock, authorize: grant, adapter: adapter({
    submitShot: async () => { submitted++; return { status: "queued", providerJobId: "test-job" }; },
    reconcileShot: async () => { reconciled++; return { status: "queued", providerJobId: "recovered-job" }; },
  }) });
  const job = await prepare(service); const path = productionJobPath(email, job.id), record = data.records.get(path);
  record.value.shots[0].status = "submitting"; record.value.status = "processing"; record.value.lease = { token: "interrupted-worker", expiresAt: at + 90_000 };
  await service.advance({ email, id: job.id }); assert.equal(reconciled, 0);
  clock += 90_001;
  await service.advance({ email, id: job.id }); assert.equal(reconciled, 1); assert.equal(submitted, 0);
});

test("provider output must be approved HTTPS media and cannot expose internal URLs to the customer", () => {
  const output = { url: "https://media.example.invalid/clip.mp4", contentType: "video/mp4", sizeBytes: 200, durationSeconds: 5 };
  assert.equal(validateProviderOutput(output, ["media.example.invalid"]).url, output.url);
  for (const url of ["http://media.example.invalid/a", "https://127.0.0.1/a", "https://media.example.invalid.evil.invalid/a", "https://user:pass@media.example.invalid/a", "https://media.example.invalid:444/a"]) {
    assert.throws(() => validateProviderOutput({ ...output, url }, ["media.example.invalid"]));
  }
  assert.throws(() => validateProviderOutput({ ...output, contentType: "text/html" }, ["media.example.invalid"]));
});

test("separate reviewed audio is validated, retained privately and never exposed in customer status", async () => {
  const audio = { url: "https://media.example.invalid/voice.m4a?token=private-audio", contentType: "audio/mp4", sizeBytes: 100, durationSeconds: 5 };
  const output = { url: "https://media.example.invalid/clip.mp4", contentType: "video/mp4", sizeBytes: 200, durationSeconds: 5, audio };
  assert.deepEqual(validateProviderOutput({ ...output, audio: { ...audio, apiKey: "do-not-retain", localPath: "private-file" } }, ["media.example.invalid"]), output);
  for (const invalidAudio of [null, { ...audio, url: "https://untrusted.invalid/voice.m4a" },
    { ...audio, url: "file:///voice.m4a" }, { ...audio, contentType: "text/html" },
    { ...audio, sizeBytes: 0 }, { ...audio, durationSeconds: Infinity }]) {
    assert.throws(() => validateProviderOutput({ ...output, audio: invalidAudio }, ["media.example.invalid"]));
  }
  const data = store();
  const service = createFilmProductionService({ ...data, now: () => at, authorize: grant, adapter: adapter({
    pollShot: async ({ providerJobId }) => ({ status: "completed", providerJobId, output }),
  }) });
  const job = await prepare(service);
  await service.advance({ email, id: job.id });
  const status = await service.advance({ email, id: job.id });
  assert.deepEqual((await service.getPrepared({ email, id: job.id })).shots[0].output.audio, audio);
  assert.doesNotMatch(JSON.stringify(status), /voice\.m4a|media\.example|private-audio/);
});

test("untrusted separate audio cannot move a completed provider result into assembly", async () => {
  const data = store();
  const service = createFilmProductionService({ ...data, now: () => at, authorize: grant, adapter: adapter({
    pollShot: async ({ providerJobId }) => ({ status: "completed", providerJobId, output: {
      url: "https://media.example.invalid/clip.mp4", contentType: "video/mp4", sizeBytes: 200, durationSeconds: 5,
      audio: { url: "https://other.invalid/voice.mp3", contentType: "audio/mpeg", sizeBytes: 100, durationSeconds: 5 },
    } }),
  }) });
  const job = await prepare(service);
  await service.advance({ email, id: job.id });
  assert.equal((await service.advance({ email, id: job.id })).status, "uncertain");
  assert.equal((await service.getPrepared({ email, id: job.id })).shots[0].output, undefined);
});

test("completed clips remain processing until actual private assembled media passes playback and duration verification", async () => {
  const data = store(); let verified = false, clock = at;
  const service = createFilmProductionService({ ...data, now: () => clock, authorize: grant, adapter: adapter(),
    verifyAssembledMedia: async ({ email, id, manifestHash }) => ({ playable: verified, manifestHash, pathname: productionJobPath(email, id).replace("jobs", "media").replace(".json", "/final.mp4"), sha256: "a".repeat(64), contentType: "video/mp4", sizeBytes: 2000, durationSeconds: 15, width: 1920, height: 1080, frameRate: 24 }),
  });
  const job = await prepare(service);
  for (let i = 0; i < 6; i++) { clock += 10_000; await service.advance({ email, id: job.id }); }
  assert.equal((await service.status({ email, id: job.id })).status, "processing");
  assert.equal((await service.getPrepared({ email, id: job.id })).status, "awaiting-assembly");
  await assert.rejects(service.acceptAssembly({ email, id: job.id, manifestHash: job.manifestHash }), e => e.code === "OUTPUT_UNVERIFIED");
  const waiting = await service.getPrepared({ email, id: job.id });
  assert.equal(waiting.productionStartedAt, new Date(at + 10_000).toISOString());
  assert.equal(waiting.finishingStartedAt, new Date(at + 60_000).toISOString());
  assert.equal(waiting.lastCheckedAt, waiting.finishingStartedAt);
  assert.deepEqual(waiting.timingBaseline.samples, []);
  assert.equal(data.records.has(`production/timing/${waiting.timingProfile}.json`), false);
  clock += 10_000;
  verified = true;
  const result = await service.acceptAssembly({ email, id: job.id, manifestHash: job.manifestHash });
  assert.equal(result.status, "completed"); assert.equal(result.mediaReady, true);
  assert.equal((await service.getPrepared({ email, id: job.id })).media.height, 1080);
  const timing = data.records.get(`production/timing/${waiting.timingProfile}.json`).value;
  assert.equal(timing.samples.length, 1);
  assert.equal(timing.samples[0].totalSeconds, 60);
  assert.equal(timing.samples[0].renderSeconds, 50);
  await service.acceptAssembly({ email, id: job.id, manifestHash: job.manifestHash });
  assert.equal(data.records.get(`production/timing/${waiting.timingProfile}.json`).value.samples.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /private-test-token|media\.example|pathname|provider/);
});

test("assembly releases only a verified saved film, and replay retries a missed release without rewriting it", async () => {
  const data = store(), env = { FAL_BILLING_ACCOUNT: "fixture" }, sha256 = digest("assembled");
  let clock = at, heads = 0;
  const service = createFilmProductionService({ ...data, env, now: () => clock, authorize: grant, adapter: adapter(),
    verifyAssembledMedia: async ({ id, manifestHash }) => ({ playable: true, manifestHash, sha256, sizeBytes: 2000,
      pathname: `production/media/${digest(email)}/${id}/${sha256}.mp4`, contentType: "video/mp4",
      durationSeconds: 15, width: 1920, height: 1080, frameRate: 24 }),
    headBlob: async pathname => ++heads === 1 ? null : { pathname, size: 2000, contentType: "video/mp4" },
  });
  const { id, manifestHash } = await prepare(service), input = { email, id, manifestHash };
  const hold = { preparedId: id, manifestHash, orderId: digest(`${email}:production:${manifestHash}`),
    ownerHash: digest(email), quoteId: digest("quote"), maximumCostCents: 300, createdAt: new Date(at).toISOString() };
  await data.writeRecordImpl(FAL_FUNDING_PATH, { version: 1, revision: 1, account: env.FAL_BILLING_ACCOUNT, entries: [hold] });
  for (let i = 0; i < 6; i++) { clock += 10_000; await service.advance({ email, id }); }
  assert.equal((await service.acceptAssembly(input)).status, "completed");
  assert.equal(heads, 1);
  assert.deepEqual(data.records.get(FAL_FUNDING_PATH).value.entries, [hold]);
  const saved = data.records.get(productionJobPath(email, id));
  assert.equal((await service.acceptAssembly(input)).status, "completed");
  const released = data.records.get(FAL_FUNDING_PATH);
  assert.deepEqual(released.value.entries, []);
  await service.acceptAssembly(input);
  assert.equal(data.records.get(productionJobPath(email, id)), saved);
  assert.equal(data.records.get(FAL_FUNDING_PATH), released);
});

test("owner test uses fixed fictional material and still requires a server budget; customer role cannot invoke it", async () => {
  const data = store(), service = createFilmProductionService({ ...data, now: () => at, adapter: adapter({ environment: "sandbox" }) });
  await assert.rejects(service.prepareOperatorTest({ actor: { email, role: "customer" }, idempotencyKey }), e => e.status === 403);
  await assert.rejects(service.prepareOperatorTest({ actor: owner, idempotencyKey }), e => e.code === "OWNER_REQUIRED");
  await data.writeRecordImpl(userPath(owner.email), owner);
  const job = await service.prepareOperatorTest({ actor: owner, idempotencyKey });
  assert.match((await service.manifest({ email: owner.email, id: job.id })).manifest.title, /SAMPLE ONLY - FICTIONAL DATA/);
  await assert.rejects(service.advance({ email: owner.email, id: job.id, actor: owner }), e => e.code === "PRODUCTION_AUTHORIZATION_REQUIRED");
  await assert.rejects(service.advance({ email: owner.email, id: job.id, actor: { email: owner.email, role: "customer" } }), e => e.status === 403);
});

test("a persisted legacy owner can prepare the fixed operator plan while unavailable rendering remains blocked", async () => {
  const legacy = { email: owner.email, role: "owner" };
  for (const [actor, current] of [[legacy, legacy], [owner, legacy], [legacy, owner]]) {
    const data = store();
    await data.writeRecordImpl(userPath(owner.email), current);
    const original = structuredClone(data.records.get(userPath(owner.email)));
    const service = createFilmProductionService({ ...data, now: () => at });
    const job = await service.prepareOperatorTest({ actor, idempotencyKey });
    assert.equal(job.status, "prepared");
    assert.equal(data.records.get(productionJobPath(owner.email, job.id)).value.mode, "operator-test");
    assert.equal(job.manifestHash, buildFilmManifest(fictionalOperatorProject()).manifestHash);
    assert.equal((await service.prepareOperatorTest({ actor, idempotencyKey })).id, job.id);
    await assert.rejects(service.advance({ email: owner.email, id: job.id, actor }), error => error.code === "PRODUCTION_UNAVAILABLE");
    assert.deepEqual(data.records.get(userPath(owner.email)), original);
    assert.equal(data.records.size, 2);
  }
});

test("operator preparation requires both current and session owner roles without suspension or password setup", async () => {
  const legacy = { email: owner.email, role: "owner" };
  for (const invalid of [null, { email: owner.email }, { ...owner, role: "customer" }, { ...owner, role: "admin" },
    { ...owner, email }, { ...owner, status: "suspended" }, { ...owner, mustChangePassword: true }]) {
    for (const [actor, current] of [[invalid, legacy], [legacy, invalid]]) {
      const data = store();
      await data.writeRecordImpl(userPath(owner.email), current);
      const before = structuredClone([...data.records]);
      const service = createFilmProductionService({ ...data, now: () => at });
      await assert.rejects(service.prepareOperatorTest({ actor, idempotencyKey }), error => error.code === "OWNER_REQUIRED");
      assert.deepEqual([...data.records], before);
    }
  }
});

test("sandbox refuses normal customer plans even for the owner and ignores a caller's fictional-only claim", async () => {
  const data = store(); let calls = 0;
  await data.writeRecordImpl(userPath(owner.email), owner);
  const service = createFilmProductionService({ ...data, now: () => at,
    adapter: adapter({ environment: "sandbox", validateManifest: async () => { calls++; return { ready: true, maximumCostCents: 300 }; },
      quote: async () => { calls++; }, submitShot: async () => { calls++; } }),
    authorize: async args => ({ ...await grant(args), environment: "sandbox", fictionalOnly: true }) });
  for (const actor of [{ email, role: "customer", status: "active" }, owner]) {
    const project = fictionalOperatorProject();
    const job = await prepare(service, { email: actor.email, project });
    await assert.rejects(service.quoteForPayment(project, actor, { preparedId: job.id, idempotencyKey }), e => e.code === "SANDBOX_OPERATOR_REQUIRED");
    await assert.rejects(service.advance({ email: actor.email, id: job.id, actor, fictionalOnly: true }), e => e.code === "SANDBOX_OPERATOR_REQUIRED");
  }
  assert.equal(calls, 0);
});

test("operator-test mode cannot authorize altered family material or a tampered saved sample", async () => {
  const mutations = [
    job => { job.manifest.title = "A real family story"; },
    job => { job.manifestHash = "f".repeat(64); },
    job => { job.shots[0].id = "arbitrary-shot"; },
  ];
  for (const mutate of mutations) {
    const data = store(); let calls = 0;
    await data.writeRecordImpl(userPath(owner.email), owner);
    const service = createFilmProductionService({ ...data, now: () => at,
      adapter: adapter({ environment: "sandbox", validateManifest: async () => { calls++; }, submitShot: async () => { calls++; } }),
      authorize: async args => ({ ...await grant(args), environment: "sandbox", fictionalOnly: true }) });
    const job = await service.prepareOperatorTest({ actor: owner, idempotencyKey });
    mutate(data.records.get(productionJobPath(owner.email, job.id)).value);
    await assert.rejects(service.advance({ email: owner.email, id: job.id, actor: owner }), e => e.code === "OPERATOR_PLAN_REQUIRED");
    await assert.rejects(service.quoteForPayment(fictionalOperatorProject(), owner, { preparedId: job.id, idempotencyKey }),
      e => ["OPERATOR_PLAN_REQUIRED", "PRODUCTION_PLAN_CHANGED"].includes(e.code));
    assert.equal(calls, 0);
  }
  const data = store(); await data.writeRecordImpl(userPath(owner.email), owner);
  const service = createFilmProductionService({ ...data, now: () => at, adapter: adapter({ environment: "sandbox" }) });
  const project = fictionalOperatorProject(); project.scenes[0].narration = "User-provided private family history.";
  const forged = await prepare(service, { email: owner.email, project, mode: "operator-test" });
  await assert.rejects(service.quoteForPayment(project, owner, { preparedId: forged.id, idempotencyKey }), e => e.code === "OPERATOR_PLAN_REQUIRED");
});

test("a fixed sandbox sample quotes and submits only for the persisted active owner and a fictional grant", async () => {
  const data = store(); let submits = 0, polls = 0;
  await data.writeRecordImpl(userPath(owner.email), owner);
  const service = createFilmProductionService({ ...data, now: () => at,
    adapter: adapter({ environment: "sandbox", submitShot: async () => { submits++; return { status: "queued", providerJobId: "fictional-job" }; },
      pollShot: async () => { polls++; return { status: "processing", providerJobId: "fictional-job" }; } }),
    authorize: async args => ({ ...await grant(args), environment: "sandbox", fictionalOnly: true }) });
  const job = await service.prepareOperatorTest({ actor: owner, idempotencyKey });
  assert.equal((await service.quoteForPayment(fictionalOperatorProject(), owner, { preparedId: job.id, idempotencyKey })).environment, "sandbox");
  for (const mutation of [{ role: "customer" }, { status: "suspended" }, { mustChangePassword: true }]) {
    data.records.get(userPath(owner.email)).value = { ...owner, ...mutation };
    await assert.rejects(service.advance({ email: owner.email, id: job.id, actor: owner }), e => e.code === "OWNER_REQUIRED");
    await assert.rejects(service.quoteForPayment(fictionalOperatorProject(), owner, { preparedId: job.id, idempotencyKey }), e => e.code === "OWNER_REQUIRED");
  }
  assert.equal(submits, 0);
  data.records.get(userPath(owner.email)).value = { ...owner };
  await service.advance({ email: owner.email, id: job.id, actor: owner }); assert.equal(submits, 1);
  data.records.get(userPath(owner.email)).value.status = "suspended";
  await assert.rejects(service.advance({ email: owner.email, id: job.id, actor: owner }), e => e.code === "OWNER_REQUIRED");
  assert.equal(polls, 0);
  data.records.get(userPath(owner.email)).value = { ...owner };
  await service.advance({ email: owner.email, id: job.id, actor: owner }); assert.equal(polls, 1);
  const unrestricted = createFilmProductionService({ ...data, now: () => at, adapter: adapter({ environment: "sandbox" }),
    authorize: async args => ({ ...await grant(args), environment: "sandbox", fictionalOnly: false }) });
  const next = await unrestricted.prepareOperatorTest({ actor: owner, idempotencyKey: "fictional-other-test-002" });
  await assert.rejects(unrestricted.advance({ email: owner.email, id: next.id, actor: owner }), e => e.code === "PRODUCTION_AUTHORIZATION_REQUIRED");
});

test('new paid plans pin Seedance at preparation, quote the same plan and send only one native-audio video per scene', async () => {
  const data = store(), calls = [], receipts = new Map();
  const client = {
    get: async id => receipts.get(id),
    submit: async request => {
      calls.push(request);
      const receipt = { endpoint: request.endpoint, state: 'queued', requestId: 'fixture-request' };
      receipts.set(request.identity, receipt);
      return receipt;
    },
  };
  const rates = { videoMicroUsdPerSecond: 1200000, referenceMicroUsd: 0, expiresAt: new Date(at + 360000).toISOString() };
  await data.writeRecordImpl('production/worker-health.json',{ready:true,model:'seedance',recipe:SEEDANCE_RECIPE_VERSION,
    deliveryChecksVersion:1,visualChecksVersion:1,pacedSpeechVersion:1,stagingVersion:1,cutGroundingVersion:2,trailerVersion:1,trailerScoreVersion:1,checkedAt:new Date(at).toISOString()});
  const provider = createFalProductionAdapter({ qualification: testSeedanceQualification(), key: 'offline-only',
    now: () => at, read: data.readRecordImpl, client, pricing: async () => rates });
  const service = createFilmProductionService({ ...data, adapter: provider, now: () => at,
    authorize: async input => ({ ...await grant(input), budgetCents: 10000, quoteReference: 'paid-fixture' }) });
  const prepared = await prepare(service);
  const saved = await service.getPrepared({ email, id: prepared.id });
  assert.deepEqual(saved.provider, { id: 'fal', model: 'seedance', recipe: SEEDANCE_RECIPE_VERSION });
  assert.equal(saved.manifest.productionPlan.provider, 'seedance');
  assert.equal(saved.manifest.productionPlan.characterBindingVersion, undefined);
  assert.equal(service.readiness().productionProvider, 'seedance');
  const quote = await service.quoteForPayment(fictionalOperatorProject(), { email },
    { preparedId: prepared.id, manifestHash: prepared.manifestHash, idempotencyKey });
  assert.equal(quote.manifestHash, saved.manifestHash);
  assert.ok(quote.providerCostCents > 0);
  for (const shot of saved.shots) await service.advance({ email, id: saved.id });
  assert.deepEqual(calls.map(call => call.endpoint), saved.shots.map(() => FAL_MODELS.seedanceText));
  assert.equal(new Set(calls.map(call => call.identity)).size, saved.shots.length);
  for (const call of calls) {
    assert.equal(call.input.generate_audio, true);
    assert.equal(call.input.resolution, '1080p');
    assert.equal(call.input.image_urls, undefined);
  }
});

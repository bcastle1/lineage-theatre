import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { digest, userPath } from '../api/_lib/auth.mjs';
import { createPacFilmService } from '../api/_lib/pac-film.mjs';
import { runwayRequestPath } from '../api/_lib/runway-kling.mjs';

const provider = 'runway-kling-4';
const actor = { email: 'studio@example.org', role: 'admin', status: 'active' };
const plan = { filmId: randomUUID(), requestId: randomUUID(), title: 'Fields',
  scenes: [{ duration: 5, visual: 'An open field.' }, { duration: 6, visual: 'A clearing.', dialogue: 'Hello.' }] };

async function setup() {
  let time = Date.now(), photoVersion = 1;
  const env = { PAC_FILM_ACCOUNT_EMAIL: actor.email, PAC_FILM_ENABLED: 'true', PAC_FILM_MAX_COST_CENTS: '5000' };
  const records = new Map(), posts = new Set();
  const read = async key => structuredClone(records.get(key));
  async function write(key, value, etag) {
    if (records.get(key)?.etag !== etag) throw new Error('Conflict');
    records.set(key, { value: structuredClone(value), etag: randomUUID() });
  }
  await write(userPath(actor.email), actor);
  const state = { budgetCents: 5000, fingerprint: digest('worker'),
    rates: { videoMicroUsdPerSecond: 1_300_000, actionMicroUsdPerSecond: 246_000 } };
  const providers = {
    snapshot: async () => state,
    async advance({ identity, scene, getPhoto, authorize }) {
      if (!posts.has(identity)) {
        if (scene.photoId) await getPhoto(scene.photoId);
        if (!await authorize()) throw new Error('Denied');
        // The real worker can only resume a submission with a durable receipt.
        await write(runwayRequestPath(identity), { identity, inputHash: digest(scene.visual),
          endpoint: 'kling_4', state: 'processing', requestId: randomUUID() });
        posts.add(identity);
      }
      return { state: 'processing' };
    },
  };
  const photo = async ({ sourceId }) => ({ binding: { sourceId, photoVersion }, dataUrl: 'photo' });
  const service = createPacFilmService({ env, read, write, now: () => time, providers, photo });
  const run = (action, input = {}, selected = provider) => service.execute(actor, { action, provider: selected, input });
  async function approved(input = plan, selected = provider) {
    const { quoteId, estimatedCostCents } = await run('quote', input, selected);
    return { ...input, quoteId, maxCostCents: estimatedCostCents, consent: true };
  }
  const ready = await service.heartbeat();
  const claim = () => service.claim(ready);
  return { service, env, state, records, posts, ready, run, approved, claim,
    advanceTime: n => { time += n; }, changePhoto: () => { photoVersion++; } };
}

test('quotes are private, provider-specific and generation-free', async () => {
  const { run, posts, service, ready } = await setup();
  assert.deepEqual(ready.sort(), ['fal', provider]);
  const quote = await run('quote', plan);
  assert.equal(quote.estimatedCostCents, 259);
  assert.equal(quote.runwayCredits, 259);
  assert.equal(quote.durationSeconds, 11);
  assert.equal((await run('quote', plan, 'fal')).estimatedCostCents, 903);
  assert.equal((await run('capabilities')).available, true);
  assert.deepEqual((await run('history')).jobs, []);
  await assert.rejects(service.execute({ ...actor, email: 'different@example.org' }, { action: 'history', provider, input: {} }));
  await assert.rejects(run('quote', plan, 'kling'));
  for (const scene of [{ duration: 3 }, { duration: 16 }, { duration: 4.5 }, { photoId: 'bad' },
    { visual: 'https://example.org/' }, { image: 'x' }, { dialogue: 'x '.repeat(20) }])
    await assert.rejects(run('quote', { ...plan, scenes: [{ ...plan.scenes[0], ...scene }] }));
  assert.equal(posts.size, 0);
});

test('a quote binds the scenes, provider, consent, budget and request across retries', async () => {
  const { run, approved, posts, claim, advanceTime } = await setup();
  const input = await approved();
  for (const change of [{ consent: false }, { requestId: randomUUID() }, { title: 'Changed' },
    { maxCostCents: 1 }, { maxCostCents: 5001 }, { scenes: [...input.scenes].reverse() }])
    await assert.rejects(run('start', { ...input, ...change }));
  await assert.rejects(run('start', input, 'fal'));
  const [first, second] = await Promise.all([run('start', input), run('start', input)]);
  assert.deepEqual(first, second);
  assert.equal(first.status, 'queued');
  assert.equal((await run('history')).jobs.length, 1);
  assert.equal((await run('history', {}, 'fal')).jobs.length, 0);
  assert.ok(!JSON.stringify(first).includes('clearing'));
  await assert.rejects(run('status', { id: first.id }, 'fal'));
  await assert.rejects(run('start', await approved(plan, 'fal'), 'fal'));
  const jobs = await Promise.all([claim(), claim()]);
  assert.equal(jobs.filter(Boolean).length, 1);
  advanceTime(1000 * 1000);
  assert.equal((await run('start', input)).id, first.id);
  assert.equal(posts.size, 0);
});

test('expired quote, stale worker, account change or depleted credits cannot initiate work', async () => {
  const { service, approved, run, state, advanceTime } = await setup();
  const input = await approved();
  advanceTime(121_000);
  assert.equal((await run('capabilities')).available, false);
  await assert.rejects(run('start', input));
  state.budgetCents = 100;
  await service.heartbeat();
  await assert.rejects(run('start', input));
  state.budgetCents = 1000;
  state.fingerprint = digest('changed');
  await service.heartbeat();
  await assert.rejects(run('start', input));
  state.fingerprint = digest('worker');
  advanceTime(900_000);
  await service.heartbeat();
  await assert.rejects(run('start', input), { code: 'PAC_FILM_QUOTE_EXPIRED' });
});

test('library photos are pinned at quote, start and dispatch', async () => {
  const { service, run, approved, changePhoto, claim, posts } = await setup();
  const input = { ...plan, scenes: [{ ...plan.scenes[0], photoId: randomUUID() }] };
  const stale = await approved(input);
  changePhoto();
  await assert.rejects(run('start', stale), { code: 'PAC_FILM_PHOTO_CHANGED' });
  await run('start', await approved(input));
  const job = await claim();
  changePhoto();
  await assert.rejects(service.advance(job, 0), { code: 'PAC_FILM_PHOTO_CHANGED' });
  assert.equal(posts.size, 0);
});

test('workers can only claim the first unfinished request per provider wallet', async () => {
  const { run, approved, claim, service } = await setup();
  const first = await run('start', await approved());
  const second = await run('start', await approved({ ...plan, requestId: randomUUID() }));
  const job = await claim();
  assert.equal(job.id, first.id);
  assert.equal(await claim(), null);
  await service.failed(job, false);
  assert.equal((await claim()).id, second.id);
});

test('lost lease and uncertain job never create a replacement shot or switch providers', async () => {
  const { service, run, approved, claim, posts, advanceTime } = await setup();
  const { id } = await run('start', await approved());
  const old = await claim();
  assert.equal((await service.advance(old, 0)).state, 'processing');
  advanceTime(300_001);
  const next = await claim();
  await assert.rejects(service.advance(old, 1));
  await assert.rejects(service.failed(old, true));
  assert.equal((await service.advance(next, 0)).state, 'processing');
  await service.progress(next, 40);
  await service.failed(next, true);
  const status = await run('status', { id });
  assert.equal(status.status, 'failed');
  assert.match(status.message, /reconciliation/);
  assert.equal(status.progress, 40);
  assert.equal(await claim(), null);
  assert.equal(posts.size, 1);
  await assert.rejects(service.video(actor, id));
});

test('suspended owner, smaller cap, or drained balance blocks the next shot at dispatch', async () => {
  for (const reason of ['suspension', 'funds', 'cap']) {
    const { service, run, approved, claim, posts, records, state, env } = await setup();
    await run('start', await approved());
    const job = await claim();
    if (reason === 'suspension') records.get(userPath(actor.email)).value.status = 'suspended';
    if (reason === 'funds') state.budgetCents = 1;
    if (reason === 'cap') env.PAC_FILM_MAX_COST_CENTS = '1';
    await assert.rejects(service.advance(job, 0));
    assert.equal(posts.size, 0);
  }
});

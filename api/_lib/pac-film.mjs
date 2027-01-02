import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { get, put } from '@vercel/blob';
import { accessStatusForUser } from './access.mjs';
import { digest, readRecord, userPath, writeRecord } from './auth.mjs';
import { passwordSetupRequired } from './auth-security.mjs';
import { readProductionPhoto } from './production-photo-reference.mjs';
import { seedanceSpokenWords } from './seedance-pacing.mjs';
import { createPacProviders, models, priceFilm } from './pac-film-providers.mjs';
import { failureMessage, failureReport, falBillingReceipts, sceneGuard, shotIdentity } from './pac-film-failure.mjs';
import { falItemizedMessage } from './pac-film-itemization.mjs';
import { archivePath, archivedFilms } from './pac-film-archive.mjs';

const id = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const uuid = s => typeof s === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);
const hash = value => digest(JSON.stringify(value));
const validCost = n => Number.isSafeInteger(n) && n > 0 && n <= 100_000;
const active = job => ['queued', 'rendering'].includes(job.status);
const leaseMs = 300_000, quoteMs = 900_000, maxMediaSize = 500 * 1024 * 1024;
const planKeys = ['filmId', 'requestId', 'title', 'scenes'];
export class PacFilmError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
function fail(code, message, status) { throw new PacFilmError('PAC_FILM_' + code, message, status); }
function check(ok) { if (!ok) fail('INVALID', 'Check the film plan and selected provider.'); }
function match(ok) { if (!ok) fail('CONFLICT', 'Film approval or request identity changed. Review the original request.', 409); }
function fields(input, allowed) {
  check(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(k => allowed.includes(k)));
}
function clean(text, max, required = false) {
  check(typeof text === 'string' && text.length <= max && (!required || text.trim())
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f]|https?:\/\/|data:[a-z]+\/|file:\/\//i.test(text));
  return text.trim();
}
function planFor(input) {
  check(uuid(input.filmId) && uuid(input.requestId) && Array.isArray(input.scenes)
    && input.scenes.length >= 1 && input.scenes.length <= 30);
  const scenes = input.scenes.map(s => {
    fields(s, ['duration', 'visual', 'dialogue', 'narration', 'photoId']);
    check(Number.isInteger(s.duration) && s.duration >= 4 && s.duration <= 15
      && (s.photoId === undefined || uuid(s.photoId)));
    const scene = { duration: s.duration, visual: clean(s.visual, 2400, true),
      dialogue: clean(s.dialogue === undefined ? '' : s.dialogue, 1000),
      narration: clean(s.narration === undefined ? '' : s.narration, 1000),
      ...(s.photoId ? { photoId: s.photoId } : {}) };
    if (seedanceSpokenWords(scene) > scene.duration * 3.2)
      fail('PACING', 'Shorten the dialogue or narration, or split this shot before requesting a quote.');
    return scene;
  });
  return { filmId: input.filmId, requestId: input.requestId, title: clean(input.title, 200, true), scenes };
}
function summary(plan, provider, state) {
  return { ...priceFilm(provider, plan.scenes, state.rates), currency: 'USD',
    durationSeconds: plan.scenes.reduce((n, s) => n + s.duration, 0), shotCount: plan.scenes.length };
}

export function createPacFilmService({ env = process.env, read = readRecord, write = writeRecord,
  getBlob = get, putBlob = put, now = Date.now, fetchImpl = fetch, photo = readProductionPhoto,
  providers = createPacProviders({ env, read, write, fetchImpl, now }) } = {}) {
  const email = env.PAC_FILM_ACCOUNT_EMAIL, owner = digest(email || '');
  const prefix = 'pac-films/' + owner + '/', indexPath = prefix + 'index.json', pulsePath = prefix + 'worker.json';
  const guard = sceneGuard({ owner, read, write });
  const jobPath = key => prefix + 'jobs/' + key + '.json';
  const quotePath = key => prefix + 'quotes/' + key + '.json';
  const mediaPath = (key, sha) => prefix + 'media/' + key + '/' + sha + '.mp4';
  const jobKey = plan => hash(['pac-film-v1', owner, plan.requestId]);
  const reservation = job => ({ customerEmail: email, preparedId: job.requestId,
    manifestHash: hash(['pac-film-fal-v1', job.owner, job.id, job.quoteId, planFor(job)]),
    quoteId: job.quoteId, maximumCostCents: job.maxCostCents });
  const cap = () => Number(env.PAC_FILM_MAX_COST_CENTS);
  const date = () => new Date(now()).toISOString();

  function account(actor) {
    if (env.PAC_FILM_ENABLED !== 'true' || !email || email !== email.trim().toLowerCase()
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || actor?.email !== email
      || passwordSetupRequired(actor, now()) || accessStatusForUser(actor) !== 'approved')
      fail('ACCOUNT_UNAVAILABLE', 'The private film account is unavailable.', 403);
  }
  const currentAccount = async () => account((await read(userPath(email)))?.value);
  async function update(path, change) {
    for (let i = 0; i < 5; i++) {
      const record = await read(path);
      const next = change(record?.value);
      if (!next) return null;
      try { await write(path, next, record?.etag); return next; }
      catch (error) { if (i === 4) throw error; }
    }
  }
  async function index(job, keepPending = false) {
    await update(indexPath, (value = { pending: [], recent: {} }) => {
      const { pending, recent } = value;
      const ids = recent[job.provider] || [];
      if (active(job)) {
        if (pending.includes(job.id)) return;
        return { ...value, pending: [...pending, job.id], recent: { ...recent,
          [job.provider]: [job.id, ...ids.filter(k => k !== job.id)].slice(0, 11) } };
      }
      if (!pending.includes(job.id)) return;
      // Register billing in the same conditional write that removes a render.
      // Keep its schedule independent of the short history and release retries.
      const billing = value.billing || [];
      const enqueue = job.provider === 'fal' && job.falBilling?.charges.length
        && !job.falBilling.final && !billing.some(b => b.id === job.id);
      if (keepPending && !enqueue) return;
      return { ...value, pending: keepPending ? pending : pending.filter(k => k !== job.id),
        ...(enqueue && { billing: [...billing, { id: job.id, due: 0, tries: 0 }] }) };
    });
  }
  async function heartbeat() {
    await currentAccount();
    const states = {};
    if (validCost(cap())) await Promise.all(Object.keys(models).map(async provider => {
      try {
        const state = await providers.snapshot(provider);
        if (id(state.fingerprint) && Number.isSafeInteger(state.budgetCents) && state.budgetCents >= 0)
          states[provider] = state;
      } catch { /* One provider outage must not disable the other. */ }
    }));
    await update(pulsePath, () => ({ owner, at: now(), cap: cap(), states }));
    return Object.keys(states);
  }
  async function live(provider) {
    const pulse = (await read(pulsePath))?.value;
    if (pulse?.owner === owner && validCost(cap()) && cap() === pulse.cap && Number.isSafeInteger(pulse.at)
      && pulse.at <= now() + 5000 && now() - pulse.at <= 120_000 && pulse.states?.[provider]?.budgetCents > 0)
      return pulse.states[provider];
    return null;
  }
  function funded(state, amount) {
    if (!state || !validCost(amount) || !validCost(cap()) || amount > cap() || state.budgetCents < amount)
      fail('UNAVAILABLE', 'Check worker availability, provider funding and the per-film limit.', 503);
  }
  async function reference(sourceId, expected) {
    try {
      const result = await photo({ ownerHash: owner, sourceId, expected }, { read, getBlob });
      if (!result.dataUrl || !result.binding || (expected && hash(result.binding) !== hash(expected))) throw new Error();
      return result;
    } catch { fail('PHOTO_CHANGED', 'A selected library photo is unavailable or changed. Review the film again.', 409); }
  }
  async function bind(plan, expected) {
    const photos = {};
    for (const { photoId } of plan.scenes) if (photoId && !photos[photoId])
      photos[photoId] = (await reference(photoId, expected?.[photoId])).binding;
    return photos;
  }
  async function checkScenes(plan, provider, photos) {
    const blocked = await guard.inspect(plan, provider, photos);
    if (!blocked) return;
    const n = blocked.sceneNumber;
    if (blocked.reason === 'duplicate')
      fail('SCENE_' + n + '_PREVIOUSLY_REJECTED_REVISE_BEFORE_REQUOTING',
        'Scene ' + n + ' was previously rejected. Review and revise its content before requesting a new quote.', 409);
    fail('SCENE_' + n + '_PRIOR_SUBMISSION_UNCONFIRMED',
      'Check the previous submission for scene ' + n + ' before requesting another render.', 409);
  }
  async function quote(plan, provider) {
    const state = await live(provider);
    if (!state) fail('UNAVAILABLE', 'The selected provider is unavailable.', 503);
    const info = summary(plan, provider, state);
    funded(state, info.estimatedCostCents);
    const photos = await bind(plan);
    await checkScenes(plan, provider, photos);
    const grant = { version: 1, owner, provider, planHash: hash(plan), photos, info,
      fingerprint: state.fingerprint, nonce: randomUUID(), expiresAt: new Date(now() + quoteMs).toISOString() };
    const quoteId = hash(grant);
    await write(quotePath(quoteId), grant);
    return { quoteId, expiresAt: grant.expiresAt, ...info };
  }
  async function grantFor(plan, provider, quoteId, maxCostCents) {
    check(id(quoteId) && validCost(maxCostCents));
    const grant = (await read(quotePath(quoteId)))?.value;
    match(grant?.version === 1 && hash(grant) === quoteId && grant.owner === owner && grant.provider === provider
      && grant.planHash === hash(plan) && grant.info.estimatedCostCents <= maxCostCents);
    return grant;
  }
  function verifiedMedia(job) {
    const media = job.media;
    if (job.status !== 'completed' || !id(media?.sha256) || media.pathname !== mediaPath(job.id, media.sha256)
      || media.contentType !== 'video/mp4' || !Number.isSafeInteger(media.sizeBytes)
      || media.sizeBytes < 100 || media.sizeBytes > maxMediaSize)
      fail('MEDIA_UNAVAILABLE', 'This film is unavailable.', 404);
    return media;
  }
  function view(job) {
    const { id, filmId, title, status, progress, createdAt, provider } = job;
    const result = { id, filmId, title, provider, model: models[provider], status, progress, createdAt, ...job.info };
    if (status === 'completed') {
      const media = verifiedMedia(job);
      result.mediaUrl = 'https://lineagetheater.com/api/pac-film?action=video&id=' + id;
      result.mediaSha256 = media.sha256;
      result.sizeBytes = media.sizeBytes;
    }
    const message = falItemizedMessage(job) ?? (status === 'failed' ? failureMessage(job) : undefined);
    if (message) result.message = message;
    return result;
  }
  async function load(key, provider) {
    check(id(key));
    const job = (await read(jobPath(key)))?.value;
    if (job?.owner !== owner || job.id !== key || !Object.hasOwn(models, job.provider) || (provider && job.provider !== provider))
      fail('NOT_FOUND', 'Film unavailable for this account and provider.', 404);
    return job;
  }
  async function start(plan, provider, { consent, quoteId, maxCostCents }) {
    check(consent === true);
    const grant = await grantFor(plan, provider, quoteId, maxCostCents);
    const key = jobKey(plan);
    let job = (await read(jobPath(key)))?.value;
    if (!job) {
      const state = await live(provider);
      funded(state, state?.sharedFunding ? maxCostCents : grant.info.estimatedCostCents);
      match(state.fingerprint === grant.fingerprint && maxCostCents <= cap()
        && hash(summary(plan, provider, state)) === hash(grant.info));
      await bind(plan, grant.photos);
      await checkScenes(plan, provider, grant.photos);
      if (!(Date.parse(grant.expiresAt) > now())) fail('QUOTE_EXPIRED', 'Review a new quote before starting.', 409);
      const next = { id: key, owner, provider, ...plan, quoteId, maxCostCents, info: grant.info,
        consent: true, status: 'queued', createdAt: date(), progress: 0, attempts: 0 };
      // The identity deliberately excludes the provider. A changed provider needs a new approval and request.
      try { await write(jobPath(key), next); job = next; }
      catch (error) { job = (await read(jobPath(key)))?.value; if (!job) throw error; }
    }
    match(job.id === key && job.owner === owner && job.provider === provider && job.quoteId === quoteId
      && job.maxCostCents === maxCostCents && hash(planFor(job)) === grant.planHash);
    // A replayed start must not prune a completed job awaiting a worker-only release.
    if (active(job)) await index(job);
    return view(job);
  }
  async function historyReceipts(provider) {
    return archivedFilms((await read(archivePath(owner)))?.value, owner, provider);
  }
  async function execute(actor, { action, provider, input }) {
    account(actor);
    check(typeof provider === 'string' && Object.hasOwn(models, provider));
    const result = { action, provider, model: models[provider], source: 'Lineage Theater' };
    if (action === 'capabilities') {
      fields(input, []);
      const available = !!await live(provider);
      return { ...result, available, format: '1920x1080', nativeAudio: true, maxCostCents: validCost(cap()) ? cap() : 0,
        message: available ? 'Request a quote before paid rendering.' : 'Check the private worker and provider configuration.' };
    }
    if (action === 'history') {
      fields(input, []);
      const [indexRecord, receipts] = await Promise.all([read(indexPath), historyReceipts(provider)]);
      const keys = indexRecord?.value.recent[provider] || [];
      const jobs = await Promise.all(keys.slice(0, 10).map(async key => view(await load(key, provider))));
      const combined = [...jobs, ...receipts.filter(r => !keys.includes(r.id))];
      if (receipts.length) combined.sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      return { ...result, jobs: combined.slice(0, 10), limit: 10, truncated: keys.length > 10 || combined.length > 10 };
    }
    if (action === 'status') {
      fields(input, ['id']);
      try { return { ...result, ...view(await load(input.id, provider)) }; }
      catch (error) {
        if (error.code !== 'PAC_FILM_NOT_FOUND') throw error;
        const receipt = (await historyReceipts(provider)).find(r => r.id === input.id);
        if (!receipt) throw error;
        return { ...result, ...receipt };
      }
    }
    check(action === 'start' || action === 'quote');
    fields(input, action === 'start' ? [...planKeys, 'quoteId', 'consent', 'maxCostCents'] : planKeys);
    const plan = planFor(input);
    return { ...result, ...await (action === 'start' ? start(plan, provider, input) : quote(plan, provider)) };
  }
  async function video(actor, key) {
    account(actor);
    return verifiedMedia(await load(key));
  }

  function owns(current, job) {
    match(current?.id === job.id && current.owner === owner && current.status === 'rendering'
      && current.claim === job.claim && current.leaseUntil > now() && current.quoteId === job.quoteId);
  }
  async function claim(ready) {
    await currentAccount();
    const pending = (await read(indexPath))?.value.pending || [];
    // Only the head of each provider queue may draw on its wallet. Competing
    // workers must win the exact same conditional lease before spending.
    const considered = new Set();
    for (const key of pending) {
      const stored = await load(key);
      if (!active(stored)) { await settle(stored); continue; }
      if (!ready.includes(stored.provider) || considered.has(stored.provider)) continue;
      considered.add(stored.provider);
      const next = await update(jobPath(key), job => {
        if (!active(job) || job.leaseUntil > now()) return;
        match(job.owner === owner && job.id === key && job.provider === stored.provider);
        if (job.attempts >= 3) return { ...job, status: 'failed', uncertain: true,
          ...(job.provider === 'fal' && { falBilling: { version: 1, charges: job.scenes.map(() => null) } }),
          claim: null, leaseUntil: null, finishedAt: date(), failure: { reason: 'interrupted' } };
        return { ...job, status: 'rendering', claim: randomUUID(), leaseUntil: now() + leaseMs,
          attempts: job.attempts + 1 };
      });
      if (next && active(next)) {
        // A plan may have been queued before an earlier film was rejected.
        // Stop before paying even for the first shot of a now-blocked plan.
        const plan = planFor(next);
        const grant = await grantFor(plan, next.provider, next.quoteId, next.maxCostCents);
        const blocked = await guard.inspect(plan, next.provider, grant.photos, next);
        if (blocked) {
          await failed(next, false, { ...blocked, phase: 'preflight' });
          continue;
        }
        return next;
      }
      if (next) await index(next);
    }
    return null;
  }
  async function progress(job, percent) {
    check(Number.isInteger(percent) && percent >= 0 && percent < 100);
    await update(jobPath(job.id), current => {
      owns(current, job);
      return { ...current, leaseUntil: now() + leaseMs, progress: Math.max(current.progress, percent) };
    });
  }
  async function advance(job, i) {
    const current = await load(job.id, job.provider);
    owns(current, job);
    const { provider, quoteId, maxCostCents } = current, plan = planFor(current);
    check(Number.isInteger(i) && i >= 0 && i < plan.scenes.length);
    const grant = await grantFor(plan, provider, quoteId, maxCostCents);
    match(current.consent === true && jobKey(plan) === current.id && hash(grant.info) === hash(current.info)
      && Date.parse(current.createdAt) < Date.parse(grant.expiresAt));
    const identity = shotIdentity(current, i);
    async function authorize() {
      const state = await providers.snapshot(provider, { forSubmission: true });
      const remaining = priceFilm(provider, plan.scenes.slice(i), state.rates).estimatedCostCents;
      funded(state, remaining);
      match(maxCostCents <= cap() && grant.fingerprint === state.fingerprint
        && hash(summary(plan, provider, state)) === hash(grant.info));
      await currentAccount();
      // The provider has durably claimed this request but has not sent it.
      // Only one identity may submit these inputs while the outcome is open.
      if (await guard.acquire(provider, plan.scenes[i], grant.photos, identity)) return false;
      if (provider === 'fal' && state.sharedFunding) {
        match(await providers.sharedFunding.reservePac(reservation(current), i === 0, remaining) === true);
      }
      const latest = await load(job.id, provider);
      owns(latest, job);
      return hash(planFor(latest)) === grant.planHash && latest.consent === true && latest.maxCostCents === maxCostCents;
    }
    return providers.advance({ provider, identity, scene: plan.scenes[i], authorize,
      getPhoto: async sourceId => {
        match(!!grant.photos[sourceId]);
        return (await reference(sourceId, grant.photos[sourceId])).dataUrl;
      } });
  }
  async function settle(job) {
    // The pending index is also the retry queue. A failed release or interrupted
    // cleanup leaves a completed film here, never eligible for another render.
    if (job.falReleaseProof) {
      try {
        match(job.provider === 'fal' && job.id === jobKey(job) && job.consent === true && job.progress === 100);
        const held = reservation(job);
        match(job.falReleaseProof === hash([held, verifiedMedia(job)]));
        match(await providers.sharedFunding?.releasePac(held) === true);
      } catch {
        console.warn('Completed private fal film release pending. The worker will retry.');
        await index(job, true);
        return;
      }
    }
    await index(job);
  }
  async function finish(job, details) {
    const saved = await update(jobPath(job.id), current => {
      owns(current, job);
      return { ...current, ...details, claim: null, leaseUntil: null, finishedAt: date() };
    });
    try {
      if (saved.falReleaseProof) match(hash(await load(job.id, job.provider)) === hash(saved));
      await settle(saved);
    } catch { /* The next worker pass reads the authoritative job again. */ }
  }
  async function complete(job, output, report) {
    const current = await load(job.id, job.provider);
    owns(current, job);
    check(report?.width === 1920 && report.height === 1080 && report.hasAudio === true
      && report.durationSeconds === current.info.durationSeconds && id(report.sha256));
    const { sha256, sizeBytes } = report, pathname = mediaPath(job.id, sha256);
    const media = verifiedMedia({ ...current, status: 'completed',
      media: { sha256, sizeBytes, pathname, contentType: 'video/mp4' } });
    const stream = createReadStream(output);
    try {
      await putBlob(pathname, stream, { access: 'private', addRandomSuffix: false, allowOverwrite: false,
        contentType: media.contentType, multipart: true, cacheControlMaxAge: 60 });
    } catch { /* An interrupted acknowledgement is safe only after a full readback. */ }
    finally { stream.destroy(); }
    const saved = await getBlob(pathname, { access: 'private', useCache: false,
      headers: { 'accept-encoding': 'identity' }, abortSignal: AbortSignal.timeout(180_000) });
    try {
      match(saved?.stream && saved.blob?.pathname === pathname && saved.blob.size === sizeBytes
        && saved.blob.contentType === media.contentType);
      const checksum = createHash('sha256');
      let bytes = 0;
      for await (const chunk of saved.stream) {
        bytes += chunk.byteLength;
        match(bytes <= sizeBytes);
        checksum.update(chunk);
      }
      match(bytes === sizeBytes && checksum.digest('hex') === sha256);
    } finally { await saved?.stream?.cancel?.().catch(() => {}); }
    // Persist the binding only after the entire immutable upload passed readback.
    const proof = current.provider === 'fal' && providers.sharedFunding
      ? { falReleaseProof: hash([reservation(current), media]) } : {};
    const billing = job.provider === 'fal' ? { falBilling: { version: 1, charges: current.scenes.map(() => null) } } : {};
    await finish(job, { status: 'completed', progress: 100, media, ...proof, ...billing });
  }
  async function failed(job, uncertain, detail = {}) {
    const current = await load(job.id, job.provider);
    owns(current, job);
    const { falBilling, ...failure } = await failureReport(current, detail, uncertain, { read, falCharges: providers.falCharges });
    await finish(job, { status: 'failed', uncertain: uncertain === true, failure, ...(falBilling && { falBilling }) });
  }
  async function reconcileBilling() {
    if (!providers.falCharges) return;
    const item = (await read(indexPath))?.value.billing?.find(b => b.due <= now());
    if (!item) return;
    // Re-read only immutable scene identities. A provider outage cannot erase
    // prior evidence. A later exact match may correct a previous amount.
    let due, final;
    try {
      const job = await load(item.id, 'fal'), prior = job.falBilling;
      match(['completed', 'failed'].includes(job.status) && job.id === jobKey(job) && job.consent === true
        && prior?.version === 1 && Array.isArray(prior.charges) && prior.charges.length <= job.scenes.length);
      final = prior.final;
      if (!final) {
        const receipts = await falBillingReceipts(job, read);
        const amounts = await providers.falCharges(receipts);
        match(Array.isArray(amounts) && amounts.length === receipts.length);
        for (const [i, r] of receipts.entries()) {
          // These local stops happen before fal accepts any task.
          if (r && !r.requestId && (r.state === 'awaiting-authorization'
            || (r.state === 'failed' && r.blockedBy && r.failureType === 'content_policy_violation'))) amounts[i] = 0;
        }
        const valid = n => Number.isSafeInteger(n) && n >= 0;
        const charges = prior.charges.map((n, i) =>
          valid(amounts[i]) ? amounts[i] : n);
        const complete = charges.every(valid);
        const confirmedAt = complete ? prior.confirmedAt ?? now() : null;
        // Check confirmed films again after a day for pricing adjustments.
        final = complete && now() >= confirmedAt + 86_400_000 && charges.every((_, i) => valid(amounts[i]));
        if (complete && !final && confirmedAt + 86_400_000 > now()) due = confirmedAt + 86_400_000;
        const next = { version: 1, charges, confirmedAt, final };
        if (hash(next) !== hash(prior)) await update(jobPath(job.id), current => {
          match(hash(current) === hash(job));
          return { ...current, falBilling: next };
        });
      }
    } catch { final = false; }
    const wait = [1, 5, 30, 120, 360][Math.min(item.tries, 4)] * 60_000;
    await update(indexPath, value => {
      if (!value.billing?.some(b => b.id === item.id && b.tries === item.tries)) return;
      const billing = value.billing.filter(b => b.id !== item.id);
      if (!final) billing.push({ id: item.id, tries: item.tries + 1, due: due ?? now() + wait });
      return { ...value, billing };
    });
  }
  return { execute, video, heartbeat, claim, progress, advance, complete, failed, reconcileBilling };
}

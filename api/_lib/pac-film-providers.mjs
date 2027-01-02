import { digest } from './auth.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { createFalClient, falMediaUrl, falRequestPath, ROUTED_ENDPOINTS } from './fal-client.mjs';
import { createFalFunding, readFalCreditCents } from './fal-funding.mjs';
import { createFalPricing, hybridCostCents } from './fal-pricing.mjs';
import { falSceneCharges } from './pac-film-billing.mjs';
import { actionEndpoint, videoEndpoint, workerRoutingCapability } from './film-engine-routing.mjs';
import { buildRunwayInput, createRunwayClient, runwayCredits, runwayMediaHosts,
  runwayMediaUrl, runwayRequestPath } from './runway-kling.mjs';

export const models = Object.freeze({ fal: 'Seedance 2.6 + Kling 4.5 Preview', 'runway-kling-4': 'Kling 4.0' });
const manifest = { productionPlan: { provider: 'seedance', pacingVersion: 1, stagingVersion: 1, engineRoutingVersion: 1 } };
const route = scene => videoEndpoint(manifest, scene, scene.photoId ? 1 : 0);
const invalid = () => new Error('Private film provider unavailable.');

export function priceFilm(provider, scenes, rates) {
  if (provider === 'runway-kling-4') {
    const credits = scenes.reduce((total, s) => total + runwayCredits(s.duration), 0);
    return { estimatedCostCents: credits, runwayCredits: credits };
  }
  if (provider !== 'fal') throw invalid();
  const shots = scenes.map(s => ({ endpoint: route(s), seconds: s.duration }));
  return { estimatedCostCents: hybridCostCents(shots, rates) };
}

export function scenePrompt({ visual, dialogue, narration, photoId }) {
  return [visual, photoId && 'Match the appearance in @Image1 throughout the shot.',
    dialogue && 'Synchronized spoken dialogue: ' + dialogue, narration && 'Offscreen narration: ' + narration,
    'Cinematic live action. Natural ambient sound. No music, additional speech, captions or on-screen text.']
    .filter(Boolean).join('\n');
}
function sceneInput(provider, scene, photo, identity) {
  const { duration } = scene, prompt = scenePrompt(scene);
  if (provider === 'runway-kling-4')
    return { input: buildRunwayInput({ promptText: prompt, duration, images: photo ? [photo] : [] }) };
  if (provider !== 'fal') throw invalid();
  const endpoint = route(scene);
  const common = { prompt, resolution: '1080p', aspect_ratio: '16:9', ...(photo ? { image_urls: [photo] } : {}) };
  return { endpoint, input: actionEndpoint(endpoint) ? { ...common, duration }
    : { ...common, duration: String(duration), generate_audio: true, codec: 'H264', output_format: 'mp4',
      bitrate_mode: 'high', ...(photo ? { task: 'reference', seed: parseInt(identity.slice(0, 7), 16) } : {}) } };
}

export function createPacProviders({ env, read, write, fetchImpl: request = fetch, now, listBlobs }) {
  // Only retry safe reads. The clients retain one non-replayable generation claim per shot.
  async function fetchImpl(url, options) {
    if ((options.method ?? 'GET') !== 'GET') return request(url, options);
    try {
      const response = await request(url, options);
      if (![429, 502, 503, 504].includes(response.status)) return response;
      await response.body?.cancel().catch(() => {});
    } catch (error) { if (options.signal?.aborted) throw error; }
    await wait(1000, undefined, { signal: options.signal });
    return request(url, options);
  }
  const runway = createRunwayClient({ env, read, write, fetchImpl, now });
  const fal = createFalClient({ routedKey: () => env.PAC_FILM_FAL_KEY, submissionEndpoints: ROUTED_ENDPOINTS,
    read, write, fetchImpl, now });
  const pricing = createFalPricing({ key: () => env.PAC_FILM_FAL_KEY, fetchImpl, now });
  const shared = env.PAC_FILM_FAL_FUNDING === 'shared-ledger-v1';
  const sharedFunding = shared ? createFalFunding({ read, write, fetchImpl, now, listBlobs,
    env: { FAL_BILLING_ACCOUNT: env.PAC_FILM_FAL_BILLING_ACCOUNT, FAL_BILLING_KEY: env.PAC_FILM_FAL_BILLING_KEY } }) : null;

  // Only this worker sees generation credentials. A key or pricing change invalidates an outstanding quote.
  async function snapshot(provider, { forSubmission = false } = {}) {
    if (provider === 'runway-kling-4') {
      runwayMediaHosts(env);
      return { budgetCents: Math.floor(await runway.balance()),
        fingerprint: digest('kling_4-1080p-23.5-v1:' + env.RUNWAYML_API_SECRET) };
    }
    const account = env.PAC_FILM_FAL_BILLING_ACCOUNT;
    const config = { FAL_BILLING_KEY: env.PAC_FILM_FAL_BILLING_KEY, FAL_BILLING_ACCOUNT: account,
      FAL_ROUTED_VIDEO_KEY: env.PAC_FILM_FAL_KEY, FILM_ROUTING_QUALIFICATION: env.PAC_FILM_FAL_QUALIFICATION };
    if (provider !== 'fal' || !account || !env.FAL_BILLING_ACCOUNT
      || (env.PAC_FILM_FAL_FUNDING !== undefined && !shared)
      || shared !== (account === env.FAL_BILLING_ACCOUNT)
      || !workerRoutingCapability(config).engineRoutingVersion) throw invalid();
    const [balance, live] = await Promise.all([readFalCreditCents({ env: config, fetchImpl }), pricing('hybrid')]);
    // Quotes exclude all holds. An authorized shot verifies its own reservation
    // and the remaining costs separately so it never subtracts its hold twice.
    const budgetCents = shared && !forSubmission ? await sharedFunding.pacAvailableCents(balance) : balance;
    const rates = { videoMicroUsdPerSecond: live.videoMicroUsdPerSecond,
      actionMicroUsdPerSecond: live.actionMicroUsdPerSecond, pricingVersion: live.pricingVersion };
    const binding = [account, rates, env.PAC_FILM_FAL_KEY];
    if (shared) binding.push('shared-ledger-v1');
    return { budgetCents, rates, ...(shared ? { sharedFunding: true } : {}),
      fingerprint: digest(JSON.stringify(binding)) };
  }

  async function advance({ provider, identity, scene, getPhoto, authorize }) {
    if (!Object.hasOwn(models, provider)) throw invalid();
    const isFal = provider === 'fal', client = isFal ? fal : runway;
    const saved = (await read(isFal ? falRequestPath(identity) : runwayRequestPath(identity)))?.value;
    if (saved && (saved.identity !== identity || saved.endpoint !== (isFal ? route(scene) : 'kling_4'))) throw invalid();
    if (!saved || saved.state === 'awaiting-authorization') {
      const photo = scene.photoId ? await getPhoto(scene.photoId) : null;
      const receipt = await client.submit({ identity, ...sceneInput(provider, scene, photo, identity),
        policyAccount: env.PAC_FILM_ACCOUNT_EMAIL }, authorize);
      if (!receipt.requestId) return { state: receipt.state === 'failed' ? 'failed' : 'uncertain' };
    }
    const result = await client.poll(identity, { requireRequestMatch: true });
    if (result.state !== 'completed') return { state: ['failed', 'queued', 'processing'].includes(result.state)
      ? result.state : 'uncertain' };
    const url = result.result?.video?.url;
    return { state: 'completed', url: isFal ? falMediaUrl(url) : runwayMediaUrl(url, env) };
  }

  return { snapshot, advance, sharedFunding,
    falCharges: receipts => falSceneCharges(receipts, { env, fetchImpl: request }) };
}

import { digest, userPath } from '../../api/_lib/auth.mjs';
import { createFalFunding } from '../../api/_lib/fal-funding.mjs';
import { hybridCostCents } from '../../api/_lib/fal-pricing.mjs';
import { falRequestPath } from '../../api/_lib/fal-client.mjs';
import { cutawayInput, cutawayOperationIdentity, cutawayIdFor, policyMemoryPath, seedancePolicyBinding } from '../../api/_lib/fal-policy-cutaway.mjs';
import { buildFilmManifest, fictionalOperatorProject } from '../../api/_lib/film-production.mjs';
import { SEEDANCE_RECIPE_VERSION, falPlan, falShotInput } from '../../api/_lib/fal-production.mjs';
import { planSeedanceShots } from '../../api/_lib/kling-film-plan.mjs';
import { PRERENDER_FLOW, preRenderPath } from '../../api/_lib/film-prerender.mjs';
import { authorizePrerenderCutaway } from '../../api/_lib/prerender-cutaway.mjs';

const hash = value => digest(JSON.stringify(value));
export async function cutawayFixture(project = fictionalOperatorProject(), { engineRoutingVersion = 0 } = {}) {
  const records = new Map(); let seq = 0, balance = 150;
  const read = async path => structuredClone(records.get(path) || null);
  const seed = (path, value) => records.set(path, { value: structuredClone(value), etag: String(++seq) });
  const write = async (path, value, etag) => {
    if (records.get(path)?.etag !== etag) throw Error('conditional conflict');
    seed(path, value);
    return read(path);
  };
  const now = () => Date.parse('2026-12-01T00:00:00Z'), email = 'sisters@example.invalid', owner = digest(email);
  const id = '11111111-1111-4111-8111-111111111111', leaseToken = 'leased-queue';
  const manifest = planSeedanceShots(buildFilmManifest(project).manifest, { engineRoutingVersion }), manifestHash = hash(manifest);
  const plan = falPlan(manifest, 'seedance'), source = plan.shots[0], shotId = source.id, recipe = SEEDANCE_RECIPE_VERSION;
  const jobPath = `production/jobs/${owner}/${id}.json`, ticketPath = `production/queue/${owner}/${id}.json`;
  const originalGrantId = digest(`prerender:${email}:${manifestHash}`), routed = engineRoutingVersion === 1;
  const cost = routed ? hybridCostCents(plan.shots, { videoMicroUsdPerSecond: 1_300_000, actionMicroUsdPerSecond: 246_000 })
    : plan.generatedSeconds * 120;
  const markupCents = Math.round(cost / 2);
  const grant = { version: 1, kind: PRERENDER_FLOW, id: originalGrantId, model: 'seedance', recipe,
    preparedId: id, ownerHash: owner, manifestHash, filmId: manifest.filmId, orderId: digest(`${email}:production:${manifestHash}`),
    fundingId: digest(`prerender-funding:${originalGrantId}`), quoteId: digest(`prerender-price:${originalGrantId}`),
    maximumCostCents: cost, providerCostCents: cost, amountCents: cost + markupCents, markupCents, pricingRevision: 1,
    quoteReference: 'verified quote', createdAt: new Date(now()).toISOString() };
  const requestKey = digest(`${id}:${manifestHash}:${shotId}`), originalIdentity = digest(`${recipe}:seedance:${requestKey}`);
  const alternativeId = cutawayIdFor(manifest), operationIdentity = cutawayOperationIdentity(originalIdentity, alternativeId), sourceRequestId = 'source-request-0001';
  const sourceBody = falShotInput(manifest, source, 'seedance', {}), sourceHash = hash(sourceBody), endpoint = source.endpoint;
  const policy = seedancePolicyBinding(email, endpoint, sourceBody), fingerprint = policy.fingerprint;
  const marker = { alternativeId, originalIdentity, sourceIdentity: originalIdentity, sourceRequestId, fingerprint };
  const shot = { id: shotId, status: 'failed', requestKey, providerJobId: `fal-${originalIdentity}` };
  const job = { id, filmId: grant.filmId, manifest, manifestHash, ownerHash: owner, mode: 'customer', status: 'failed',
    provider: { id: 'fal', model: 'seedance', recipe },
    authorization: { environment: 'production', manifestHash, budgetCents: cost, quoteReference: grant.quoteReference },
    shots: [shot, ...plan.shots.slice(1).map(s => ({ id: s.id, status: 'prepared' }))],
    prerenderCutaway: { version: 1, shotId, ...marker, originalShot: structuredClone(shot), state: 'planned' } };
  const input = { id, productionId: id, email, manifestHash, shotId, ...marker, operationIdentity,
    inputHash: hash(cutawayInput(source.seconds, alternativeId, manifest.shots[0], routed)),
    maximumCostCents: routed ? Math.ceil(source.seconds * 246_000 / 10_000) : source.seconds * 120, leaseToken };
  seed(userPath(email), { email, role: 'customer', status: 'active', approvedBy: 'admin@example.invalid', approvedAt: grant.createdAt });
  seed(jobPath, job); seed(preRenderPath(email, id), grant);
  seed(`production/prerenders/${owner}/active.json`, { ownerHash: owner, preparedId: id, manifestHash });
  seed(ticketPath, { version: 1, id, email, manifestHash, state: 'pending', authorizationKind: PRERENDER_FLOW,
    preRenderGrantId: grant.id, orderId: grant.orderId, lease: { token: leaseToken, expiresAt: now() + 30000 } });
  seed(falRequestPath(originalIdentity), { identity: originalIdentity, state: 'failed', failureCode: 'FAL_RENDER_FAILED',
    requestId: sourceRequestId, inputHash: sourceHash, endpoint });
  const policyPath = policyMemoryPath(owner, fingerprint);
  seed(policyPath, { version: 1, ...policy, endpoint, sourceIdentity: originalIdentity, sourceInputHash: sourceHash, sourceRequestId });
  const env = { QUICKBOOKS_ENVIRONMENT: 'production', LINEAGE_PAYMENT_ACCESS: 'approved', FAL_BILLING_ACCOUNT: 'studio', FAL_BILLING_KEY: 'test' };
  const funding = createFalFunding({ read, write, now, env, listBlobs: async () => ({ blobs: [], hasMore: false }),
    headBlob: async pathname => ({ pathname, size: 1024, contentType: 'video/mp4' }),
    fetchImpl: async () => Response.json({ username: 'studio', credits: { currency: 'USD', current_balance: balance } }) });
  const original = { orderId: grant.fundingId, customerEmail: email, preparedId: id, manifestHash, quoteId: grant.quoteId, maximumCostCents: cost };
  await funding.reserve(original);
  const deps = { read, write, env, now, funding }, authorize = () => authorizePrerenderCutaway(input, deps);
  return { records, seed, read, deps, authorize, input, grant, job, jobPath, ticketPath, policyPath, source, original,
    funding, setBalance: v => { balance = v; } };
}

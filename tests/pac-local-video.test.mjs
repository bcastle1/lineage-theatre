import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPacLocalVideoHandler } from '../api/pac-local-video.mjs';

const key = 'a'.repeat(43), workerKey = 'w'.repeat(48), id = '1'.repeat(64);
const account = { email: 'studio@example.invalid', status: 'active', approvedAt: '2026-12-07T00:00:00Z', approvedBy: 'owner@example.invalid' };
function fixture(options = {}) {
  const calls = [], limits = [], audits = [];
  let actor = structuredClone(account);
  const services = Object.fromEntries(['archive', 'ltx'].map(profile => [profile, Object.fromEntries(
    ['capabilities', 'start', 'history', 'status', 'review'].map(action => [action, async (...args) => {
      calls.push({ profile, action, args });
      return action === 'capabilities' ? { available: true, format: 'preview MP4' }
        : action === 'history' ? { jobs: [] } : { id, status: action === 'start' ? 'queued' : 'review' };
    }]))]));
  const env = { PAC_LOCAL_VIDEO_ENABLED: 'true', PAC_LOCAL_VIDEO_KEY: key, PAC_LOCAL_VIDEO_ACCOUNT_EMAIL: account.email,
    LINEAGE_LOCAL_VIDEO_WORKER_KEY: workerKey, LINEAGE_AI_VIDEO_WORKER_KEY: workerKey, ...options.env };
  const handler = createPacLocalVideoHandler({ env, services, accountFor: async email => { assert.equal(email, account.email); return actor; },
    limiter: async (...args) => { limits.push(args); return true; }, readBodyImpl: async req => req.body,
    auditImpl: async (...args) => { audits.push(args); },
    workerHandlerFor: profile => async (req, res) => { calls.push({ profile, action: 'worker', url: req.url }); res.statusCode = 200; res.end(JSON.stringify({ ok: true })); },
    ...options.dependencies });
  async function request(body = { action: 'capabilities', profile: 'archive', input: {} }, requestOptions = {}) {
    const headers = {}, res = { statusCode: 0, setHeader: (name, value) => { headers[name] = value; },
      end: value => { res.value = JSON.parse(value); } };
    await handler({ method: 'POST', url: '/api/pac-local-video', body, headers: { authorization: `Bearer ${key}` }, ...requestOptions }, res);
    return { status: res.statusCode, body: res.value, headers };
  }
  return { request, calls, limits, audits, setActor: value => { actor = value; } };
}

test('private bridge is disabled until configured and rejects absent/wrong credentials without service access', async () => {
  const disabled = fixture({ env: { PAC_LOCAL_VIDEO_ENABLED: undefined } });
  assert.equal((await disabled.request()).status, 503);
  assert.equal(disabled.calls.length, 0);
  const f = fixture();
  for (const authorization of [undefined, 'Bearer wrong', `Bearer ${workerKey}`]) {
    const result = await f.request(undefined, { headers: { authorization } });
    assert.equal(result.status, 401);
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await f.request(undefined, { method: 'GET' })).status, 405);
});

test('strict actions cannot choose an account, workflow, remote URL or paid provider', async () => {
  const f = fixture();
  for (const body of [
    { action: 'capabilities', profile: 'archive', input: {}, actor: 'other@example.invalid' },
    { action: 'capabilities', profile: 'runway', input: {} },
    { action: 'execute', profile: 'ltx', input: {} },
    { action: 'history', profile: 'archive', input: { email: 'other@example.invalid' } },
    { action: 'start', profile: 'archive', input: { workflow: { arbitrary: true } } },
    { action: 'start', profile: 'ltx', input: { provider: 'fal', url: 'https://example.invalid' } },
    { action: 'status', profile: 'archive', input: { id, email: account.email } },
  ]) assert.equal((await f.request(body)).status, 400);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.request(undefined, { url: '/api/pac-local-video?profile=archive' })).status, 400);
});

test('capabilities truthfully identify previews and return no configured identity or key', async () => {
  const f = fixture(), result = await f.request();
  assert.equal(result.status, 200);
  assert.equal(result.body.available, true);
  assert.equal(result.body.preview, true);
  assert.equal(result.body.paidProviderCalls, false);
  assert.equal(result.body.finalQualityVerified, false);
  assert.equal(result.headers['Cache-Control'], 'private, no-store');
  assert.ok(!JSON.stringify(result).includes(account.email));
  assert.ok(!JSON.stringify(result).includes(key));
});

test('every action rechecks the configured persisted account including suspension and password setup', async () => {
  const f = fixture();
  assert.equal((await f.request()).status, 200);
  for (const actor of [null, { ...account, status: 'suspended' }, { ...account, mustChangePassword: true },
    { ...account, approvedAt: undefined }, { ...account, email: 'someone@example.invalid' }]) {
    f.setActor(actor);
    assert.equal((await f.request()).status, 403);
  }
  assert.equal(f.calls.length, 1);
});

test('start retains caller request identity for reconciliation and uses only the fixed account', async () => {
  const f = fixture(), input = { filmId: 'a0000000-0000-4000-8000-000000000001',
    requestId: 'a0000000-0000-4000-8000-000000000002', consent: true, title: 'Fictional garden', duration: 15,
    scenes: [{ title: 'Harvest', narration: 'A fictional family shares a harvest.', visual: 'A garden' }] };
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await f.request({ action: 'start', profile: 'archive', input })).status, 202);
  for (const call of f.calls) {
    assert.deepEqual(call.args[0], account);
    assert.deepEqual(call.args[1], input);
  }
  assert.equal(f.limits.filter(row => row[0].startsWith('pac-local-video-start:')).length, 2);
  assert.ok(!JSON.stringify(f.audits).includes(input.scenes[0].narration));
});

test('history/status/review use existing account checks and exact artifact review input', async () => {
  const f = fixture();
  assert.equal((await f.request({ action: 'history', profile: 'ltx', input: {} })).status, 200);
  assert.equal((await f.request({ action: 'status', profile: 'ltx', input: { id } })).status, 200);
  const review = { id, sha256: '2'.repeat(64), decision: 'changes', notes: 'Check the surname.' };
  assert.equal((await f.request({ action: 'review', profile: 'ltx', input: review })).status, 200);
  assert.deepEqual(f.calls.map(row => row.args[0]), [account, account, account]);
  assert.deepEqual(f.calls.at(-1).args[1], review);
});

test('tool responses bound history and exclude screenplay plans and account data', async () => {
  const jobs = Array.from({ length: 50 }, (_, index) => ({ id: String(index).padStart(64, '0'), title: 'Preview',
    status: 'review', plan: { narration: 'private story '.repeat(50_000) }, email: account.email }));
  const f = fixture({ dependencies: { services: { archive: { history: async () => ({ jobs }), status: async () => jobs[0] } } } });
  const history = await f.request({ action: 'history', profile: 'archive', input: {} });
  assert.equal(history.status, 200);
  assert.equal(history.body.jobs.length, 10);
  assert.equal(history.body.truncated, true);
  const status = await f.request({ action: 'status', profile: 'archive', input: { id } });
  assert.equal(status.status, 200);
  for (const result of [history, status]) {
    assert.ok(!JSON.stringify(result).includes('private story'));
    assert.ok(!JSON.stringify(result).includes(account.email));
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 56_000);
  }
});

test('quota failure prevents submission; durable result survives audit failure', async () => {
  let limits = 0;
  const f = fixture({ dependencies: { limiter: async () => ++limits === 1 } });
  assert.equal((await f.request({ action: 'start', profile: 'ltx', input: {} })).status, 429);
  assert.equal(f.calls.length, 0);
  const auditFailure = fixture({ dependencies: { auditImpl: async () => { throw Error('audit offline'); } } });
  assert.equal((await auditFailure.request({ action: 'start', profile: 'archive', input: {} })).status, 202);
});

test('unexpected failures redact internal data and instruct reconciliation', async () => {
  const f = fixture({ dependencies: { services: { archive: { capabilities: async () => { throw Error('secret-provider-body'); } } } } });
  const result = await f.request();
  assert.equal(result.status, 503);
  assert.equal(result.body.error_code, 'PAC_VIDEO_UNAVAILABLE');
  assert.match(result.body.message, /same saved request/);
  assert.ok(!JSON.stringify(result).includes('secret-provider-body'));
});

test('worker bridge accepts only profile worker key and rejects PAC key and malformed query', async () => {
  const f = fixture(), url = '/api/pac-local-video?worker=1&profile=ltx';
  assert.equal((await f.request({}, { url })).status, 401);
  assert.equal((await f.request({}, { url, headers: { authorization: `Bearer ${workerKey}` } })).status, 200);
  assert.deepEqual(f.calls, [{ profile: 'ltx', action: 'worker', url }]);
  for (const suffix of ['&profile=archive', '&url=https://example.invalid'])
    assert.equal((await f.request({}, { url: url + suffix, headers: { authorization: `Bearer ${workerKey}` } })).status, 400);
});

test('worker opt-in uses fixed private route and never arbitrary origins', () => {
  const code = `import ast\nfrom pathlib import Path\np=Path('scripts/local-video-worker.py')\nt=ast.parse(p.read_text())\nf=next(n for n in t.body if isinstance(n,ast.FunctionDef) and n.name=='queue_endpoint')\nn={}\nexec(compile(ast.Module(body=[f],type_ignores=[]),str(p),'exec'),n)\nendpoint=n['queue_endpoint']\nassert endpoint('https://lineagetheater.com',False,True)=='https://lineagetheater.com/api/pac-local-video?worker=1&profile=archive'\nassert endpoint('https://www.lineagetheater.com',True,True)=='https://www.lineagetheater.com/api/pac-local-video?worker=1&profile=ltx'\nassert endpoint('https://lineagetheater.com',True)=='https://lineagetheater.com/api/studio?local=ltx&worker=1'\ntry:\n endpoint('https://example.invalid',False,True)\nexcept RuntimeError:\n pass\nelse:\n raise AssertionError('unexpected origin accepted')\n`;
  const child = spawnSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', code], { encoding: 'utf8', cwd: new URL('..', import.meta.url) });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});


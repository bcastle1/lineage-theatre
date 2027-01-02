import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { archivedFilms, archivePath } from '../api/_lib/pac-film-archive.mjs';
import { createPacFilmService } from '../api/_lib/pac-film.mjs';

const email = 'archive@example.invalid', owner = digest(email);
const actor = { email, role: 'admin', status: 'active' };
const env = { PAC_FILM_ENABLED: 'true', PAC_FILM_ACCOUNT_EMAIL: email };
const a = digest('fal accepted'), b = digest('fal failed'), c = digest('runway accepted');
const film = (slug, scenes, provider = 'fal') => ({ slug, provider, title: 'Example - ' + slug,
  createdAt: '2027-01-01T10:00:00.000Z', scenes });
const dataset = () => ({ version: 1, owner, films: [
  film('original', [[b,a]]), film('recut', [[a],[a]]), film('comparison', [[c]], 'runway-kling-4'),
], attempts: [
  { ref:a, slug:'original', provider:'fal', model:'Seedance 2.6', amount:1234000002, number:1, failed:false },
  { ref:b, slug:'original', provider:'fal', model:'Seedance 2.6', amount:0, number:1, failed:true },
  { ref:c, slug:'comparison', provider:'runway-kling-4', model:'Kling 4.0', amount:235, number:1, failed:false },
] });

function fixture(data=dataset()) {
  const records = new Map([[archivePath(owner), data]]);
  let writes = 0;
  const service = createPacFilmService({ env, providers: {}, read: async path =>
    records.has(path) ? { value: structuredClone(records.get(path)) } : null,
    write: async () => { writes++; throw Error('write prohibited'); },
    fetchImpl: async () => { throw Error('network prohibited'); } });
  const run = (action, input={}, provider='fal', who=actor) => service.execute(who,{ action, input, provider });
  return { service, run, records, writes: () => writes };
}

test('archive: provider-scoped history and status include actuals once, retain zero failures and distinguish recuts', async () => {
  const h = fixture();
  const history = await h.run('history');
  assert.equal(history.jobs.length, 2);
  assert.deepEqual(await h.run('history'),history);
  const [original, recut] = history.jobs;
  assert.match(original.message, /1 \$1\.234000002 \(1 failed, \$0\.00 included\)/);
  assert.match(original.message, /Film total \$1\.234000002/);
  assert.match(recut.message, /Unique source footage \$1\.234000002/);
  assert.match(recut.message, /New generation for this edit \$0\.00/);
  assert.equal((await h.run('status',{id:original.id})).message,original.message);
  assert.equal(original.archived,true);
  for (const key of ['mediaUrl','quoteId','requestId','estimatedCostCents','attempts','scenes'])
    assert.equal(Object.hasOwn(original,key),false);
  assert.ok(!JSON.stringify(history).includes(a));
  const rw = await h.run('history',{},'runway-kling-4');
  assert.equal(rw.jobs.length,1);
  assert.match(rw.jobs[0].message,/Film total 235 credits \(\$2\.35\)/);
  await assert.rejects(h.run('status',{id:original.id},'runway-kling-4'),{code:'PAC_FILM_NOT_FOUND'});
  await assert.rejects(h.run('history',{},'fal',{...actor,email:'other@example.invalid'}),{code:'PAC_FILM_ACCOUNT_UNAVAILABLE'});
  await assert.rejects(h.service.video(actor,original.id),{code:'PAC_FILM_NOT_FOUND'});
  await assert.rejects(h.run('start',original),{code:'PAC_FILM_INVALID'});
  assert.equal(h.writes(),0);
});

test('archive: incomplete, ambiguous, redirected and invalid charges cannot be reported as exact', () => {
  for (const edit of [d=>d.owner=digest('other'),d=>d.attempts.push(d.attempts[0]),
    d=>d.films.push(d.films[0]),d=>d.films[0].scenes[0].push(a),d=>d.films[0].scenes[0].shift(),
    d=>d.films[1].scenes[0]=[b],d=>d.films[1].scenes[0]=[c],d=>d.films[0].title='https://example.invalid/',
    d=>d.attempts[0].amount=null,d=>d.attempts[0].amount=0.1,d=>d.attempts[0].amount=-1,
    d=>d.attempts[0].model='private prompt',d=>d.attempts[0].number=2]) {
    const data=dataset();
    edit(data);
    assert.throws(()=>archivedFilms(data,owner,'fal'),/Invalid historical/);
  }
});

test('archive: live jobs stay in chronological history and the ten-result limit never affects direct status',async()=>{
  const data=dataset(), h=fixture(data);
  const prefix='pac-films/'+owner+'/', recent=[];
  for(let i=0;i<10;i++){
    const id=digest(String(i)); recent.push(id);
    h.records.set(prefix+'jobs/'+id+'.json',{id,owner,provider:'fal',status:'queued',title:'Newer',
      createdAt:new Date(Date.UTC(2027,1,12-i)).toISOString()});
  }
  h.records.set(prefix+'index.json',{pending:recent,recent:{fal:recent}});
  const r=await h.run('history');
  assert.deepEqual(r.jobs.map(j=>j.id),recent);
  assert.equal(r.truncated,true);
  const id = archivedFilms(data,owner,'fal')[0].id;
  assert.equal((await h.run('status',{id})).archived,true);
  assert.equal(h.writes(),0);
});

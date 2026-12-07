import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const helperUrl = moduleUrl(compile(await readFile(new URL('../src/studio/film-production-progress.ts', import.meta.url), 'utf8')));
const { filmProductionProgress, normalizeFilmProgress } = await import(helperUrl);
const source = compile(await readFile(new URL('../src/studio/FilmProductionProgress.tsx', import.meta.url), 'utf8'))
  .replace(/import "\.\/film-production-progress\.css";\s*/g, '')
  .replaceAll('from "./film-production-progress"', `from "${helperUrl}"`)
  .replaceAll('from "react"', `from "${pathToFileURL(require.resolve('react')).href}"`)
  .replaceAll('from "react/jsx-runtime"', `from "${pathToFileURL(require.resolve('react/jsx-runtime')).href}"`);
const { default: FilmProductionProgress } = await import(moduleUrl(source));
const NOW = Date.parse('2026-10-08T12:00:00Z'), input = { paid: true, ready: false, now: NOW };
const time = seconds => new Date(NOW + seconds * 1000).toISOString();
const progress = () => ({ version: 1, stage: 'creating', percent: 42, basis: 'measured-estimate', timing: 'available',
  asOf: time(0), observedAt: time(-15), completedScenes: 2, totalScenes: 5,
  estimate: { earliestAt: time(600), latestAt: time(900), sampleCount: 8 } });

test('measured delivery range and ongoing percentage render together without exposing the supplier', () => {
  const html = renderToStaticMarkup(React.createElement(FilmProductionProgress, { ...input, progress: progress() }));
  assert.match(html, /42%/); assert.match(html, /About 10–15 minutes remaining/); assert.match(html, /Delivery window:/);
  assert.match(html, /aria-current="step"/); assert.match(html, /Last production update/);
  assert.doesNotMatch(html, /MagicLight|provider|credits|API|task.id/i);
});
test('unverified and stale timing never produces a fake countdown', () => {
  const unknown = filmProductionProgress({ ...input, status: 'processing' });
  assert.equal(unknown.percent, 10); assert.equal(unknown.estimate, null);
  assert.equal(filmProductionProgress({ ...input, status: 'processing', now: NOW + 1000000 }).percent, 10);
  const stale = filmProductionProgress({ ...input, progress: progress(), now: NOW + 601000 });
  assert.equal(stale.percent, 42); assert.equal(stale.timing, 'stale'); assert.equal(stale.estimate, null);
  const delayed = filmProductionProgress({ ...input, progress: { ...progress(), asOf: time(900) }, now: NOW + 900000 });
  assert.equal(delayed.timing, 'delayed'); assert.equal(delayed.estimate, null); assert.doesNotMatch(delayed.remaining, /0 minutes/);
});
test('only independently verified playback reaches one hundred percent', () => {
  const completed = { ...progress(), stage: 'ready', percent: 100, timing: 'complete', estimate: null };
  assert.equal(filmProductionProgress({ ...input, progress: completed }).percent, 90);
  assert.equal(filmProductionProgress({ ...input, progress: completed }).stageKey, 'finishing');
  assert.equal(filmProductionProgress({ ...input, progress: completed, ready: true }).percent, 100);
  assert.equal(filmProductionProgress({ ...input, status: 'completed' }).percent, 90);
});
test('attention and waiting retain an accessible numeric bar while the delivery estimate pauses', () => {
  const html = renderToStaticMarkup(React.createElement(FilmProductionProgress, { ...input, progress: progress(), needsAttention: true }));
  assert.match(html, /Delivery estimate paused/); assert.match(html, /<progress max="100" value="42"/);
  assert.match(html, /aria-valuetext="42% · Your film needs attention"/); assert.doesNotMatch(html, /Delivery window:|>Paused</);
  assert.match(html, /do not need to pay again/);
  assert.match(renderToStaticMarkup(React.createElement(FilmProductionProgress, { ...input, paid: false })), /value="0".*aria-valuetext="0%/);
});
test('automatic reconciliation retains durable work while keeping resolution time unconfirmed', () => {
  const snapshot = { ...progress(), stage: 'reconciling', percent: null, basis: 'confirmed-work', timing: 'checking', estimate: null };
  const view = filmProductionProgress({ ...input, status: 'uncertain', progress: snapshot });
  assert.equal(view.stageKey, 'reconciling'); assert.equal(view.percent, 40); assert.equal(view.estimate, null);
  const html = renderToStaticMarkup(React.createElement(FilmProductionProgress, { ...input, status: 'uncertain', progress: snapshot }));
  assert.match(html, /40% · Checking your film/); assert.match(html, /existing production request automatically/);
  assert.match(html, /time to resolve the hold is not yet known/); assert.doesNotMatch(html, /Delivery window:|>Checking<|>Paused</);
  for (const patch of [{ needsAttention: true }, { status: 'failed' }]) {
    const held = filmProductionProgress({ ...input, status: 'uncertain', progress: snapshot, ...patch });
    assert.equal(held.stageKey, 'attention'); assert.equal(held.timing, 'paused'); assert.equal(held.percent, 40);
  }
  for (const patch of [{ percent: 100 }, { timing: 'learning' }, { estimate: progress().estimate }, { basis: 'measured-estimate' }]) {
    assert.equal(normalizeFilmProgress({ ...snapshot, ...patch }), null);
    assert.equal(filmProductionProgress({ ...input, status: 'uncertain', progress: { ...snapshot, ...patch } }).stageKey, 'attention');
  }
});
test('fresh or legacy interruption holds only the last observed value for the same saved film', () => {
  const last = { filmKey: 'first', percent: 62 };
  for (const percent of [null, 40]) {
    const snapshot = { ...progress(), stage:'reconciling', percent, basis:'confirmed-work', timing:'checking', estimate:null };
    const current = { ...input, filmKey:'first', status:'uncertain', progress:snapshot };
    assert.equal(filmProductionProgress(current,last).percent,62);
    assert.equal(filmProductionProgress({...current,filmKey:'second'},last).percent,40);
    assert.equal(filmProductionProgress({...current,progress:undefined},last).percent,62);
  }
  assert.equal(filmProductionProgress({...input,filmKey:'first'}, {...last,percent:100}).percent,90);
  assert.equal(filmProductionProgress({...input,filmKey:'second'},last).percent,0);
});
test('correction review windows and queue check times stay distinct from delivery estimates', () => {
  const held = {...progress(), stage:'attention',basis:'confirmed-work',timing:'paused',estimate:null};
  const html = (timing, now = NOW) => renderToStaticMarkup(React.createElement(FilmProductionProgress,
    {...input,paid:false,studioFunded:true,now,progress:{...held,correctionTiming:timing}}));
  const window = {state:'estimated',phase:'reviewing',earliestAt:time(60),latestAt:time(180)};
  assert.match(html(window),/finish the correction review: 1–3 minutes/);
  assert.match(html({...window,earliestAt:time(8),latestAt:time(32)}),/8–32 seconds/);
  const resumed = html({...window,phase:'replacement'});
  assert.match(resumed,/Estimated time to resume production: 1–3 minutes/); assert.doesNotMatch(resumed,/shot|replacement/i);
  assert.match(html(window,NOW+181_000),/correction is taking longer than estimated/);
  const scheduled = html({state:'scheduled',phase:'editing',nextCheckAt:time(120)});
  assert.match(scheduled,/next production check can start in about 2 minutes/);
  assert.match(html({state:'scheduled',phase:'reviewing'}),/Waiting for the next production check/);
  assert.match(scheduled,/time to resolve the hold is not yet known/);
  assert.doesNotMatch(scheduled,/Delivery window:/);
  assert.match(html({state:'unknown',phase:'studio-review'}),/time to resolve the hold is not yet known/);
  assert.match(html({state:'reviewed',phase:'reviewing'}),/correction passed review/);
  assert.doesNotMatch(html({...window,latestAt:'bad date'}),/finish the correction review:/);
  for (const correctionTiming of [window, {state:'reviewed',phase:'reviewing'}]) {
    const finishing = {...progress(),stage:'finishing',percent:90,correctionTiming,
      estimate:{...progress().estimate,source:'initial',sampleCount:0}};
    const published = renderToStaticMarkup(React.createElement(FilmProductionProgress,{...input,studioFunded:true,paid:false,progress:finishing}));
    assert.match(published,/90% · Finishing and checking your video/);
    assert.match(published,/correction/); assert.match(published,/About 10–15 minutes remaining/);
    assert.match(published,/Delivery window:/);
    assert.ok(published.indexOf('film-progress-correction') < published.indexOf('film-progress-stages'));
  }
});
test('invalid timing and percentages fail closed to stage-based progress', () => {
  for (const patch of [{ percent: 101 }, { percent: -1 }, { percent: NaN }, { stage: 'secret' }, { observedAt: 'bad' },
    { estimate: { ...progress().estimate, sampleCount: 1 } }, { estimate: { ...progress().estimate, latestAt: 'bad' } },
    { estimate: null }, { totalScenes: 1 }]) assert.equal(normalizeFilmProgress({ ...progress(), ...patch }), null);
  const safe = normalizeFilmProgress({ ...progress(), providerKey: 'PRIVATE', taskId: 'PRIVATE' });
  assert.doesNotMatch(JSON.stringify(safe), /PRIVATE/);
});
test('confirmed scene completions advance progress without timing history', () => {
  assert.equal(filmProductionProgress({ ...input, status: 'processing', completedShots: 5, shotCount: 10 }).percent, 47);
  assert.equal(filmProductionProgress({ ...input, status: 'processing', completedShots: 10, shotCount: 10 }).percent, 85);
});

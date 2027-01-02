import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
const compile = async path => ts.transpileModule(await readFile(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const url = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const contract = url((await compile('../src/studio/checkout-contract.ts')).replaceAll('"./hosted-invoice-url.mjs"', JSON.stringify(new URL('../src/studio/hosted-invoice-url.mjs', import.meta.url).href)));
const library = url(await compile('../src/studio/film-library.ts'));
const progress = url(await compile('../src/studio/film-production-progress.ts'));
const { initialWorkspaceView } = await import(library);
const { readPaymentConfirmation, readPaymentFilm, watchPaymentConfirmation, paymentProductionSummary, paidFilmPlaybackLink, paymentViewReentered } = await import(url((await compile('../src/studio/payment-confirmation.ts')).replaceAll('"./checkout-contract"', JSON.stringify(contract)).replaceAll('"./film-library"', JSON.stringify(library)).replaceAll('"./film-production-progress"', JSON.stringify(progress))));
const { reservePaymentWindow, paymentReturnLink, paymentReturnOrder, rememberPaymentWindow, paymentWindowJustClosed, completePaymentWindow, releasePaymentWindows } = await import(url((await compile('../src/studio/payment-window.ts')).replaceAll('"./checkout-contract"', JSON.stringify(contract))));
const id = 'b'.repeat(64), stamp = '2026-10-08T12:00:00Z';
const invoiceUrl = 'https://connect.intuit.com/portal/app/CommerceNetwork/view/scs-v1-fixture';
const order = (status = 'captured') => ({ id, quoteId:'a'.repeat(64), preparedId:'00000000-0000-4000-8000-000000000001', filmId:'00000000-0000-4000-8000-000000000002', filmTitle:'SAMPLE ONLY', status, currency:'USD', amountCents:378, refundedCents:0,
  charged:status === 'captured', requiresReview:false, receiptAvailable:status === 'captured', createdAt:stamp, updatedAt:stamp, sandbox:false,
  checkoutMethod:'quickbooks-hosted-invoice', invoiceUrl, invoiceNumber:'SAMPLE', ...(status==='captured'?{confirmationSource:'quickbooks-accounting'}:{}) });
const film = () => ({kind:'plan', id:order().preparedId, filmId:order().filmId, title:'SAMPLE ONLY', durationSeconds:30,createdAt:stamp,updatedAt:stamp,libraryState:'active',revision:1,manifestHash:'c'.repeat(64),
  production:{status:'prepared',completedShots:0,shotCount:4,mediaReady:false,needsAttention:false},payments:[order()]});
const settle = async () => { for(let i=0;i<12;i++) await Promise.resolve(); };

test('the payment link for a retired test keeps receipt access without promising a film', async () => {
  const saved = film();
  saved.production.status = 'retired';
  const entry = await readPaymentFilm(async () => ({ entry: saved }), order());
  assert.match(paymentProductionSummary(order(), entry), /retired.*receipt/);
  assert.equal(paidFilmPlaybackLink(order(), entry), null);
});

test('confirmed payment explains automatic reconciliation only with valid checking progress and no review flag', () => {
  const saved = film(), checking = { ...saved, production: { ...saved.production, status: 'uncertain',
    progress: { version: 1, stage: 'reconciling', timing: 'checking', percent: null, basis: 'confirmed-work',
      asOf: stamp, observedAt: stamp, completedScenes: 0, totalScenes: 4, estimate: null } } };
  assert.match(paymentProductionSummary(order(), checking), /existing production request automatically/);
  assert.match(paymentProductionSummary(order(), { ...checking, production: { ...checking.production,
    progress: { ...checking.production.progress, percent: 10 } } }), /existing production request automatically/);
  assert.doesNotMatch(paymentProductionSummary(order(), checking), /resolve a production issue|in production|minutes/);
  for (const patch of [{ needsAttention: true }, { status: 'failed' }, { progress: undefined },
    { progress: { ...checking.production.progress, percent: 100 } }])
    assert.match(paymentProductionSummary(order(), { ...checking, production: { ...checking.production, ...patch } }), /resolve a production issue/);
  assert.match(paymentProductionSummary(order('awaiting-payment'), checking), /waiting for confirmed payment/);
});

test('payment return routes never interpret a URL as proof of payment', async()=>{
  assert.equal(paymentReturnOrder(paymentReturnLink(id)),id);
  assert.equal(initialWorkspaceView(paymentReturnLink(id),'member'),'payment');
  for(const hash of ['#paid-film?paid=true',paymentReturnLink(id)+'&paid=true','#paid-film?order=../admin']) assert.equal(paymentReturnOrder(hash),null);
  let requests=0;
  await assert.rejects(readPaymentConfirmation(async()=>{requests++;},'invalid'));
  assert.equal(requests,0);
});
test('return reconciles only the saved invoice and rejects changed payment bindings', async()=>{
  const calls=[];
  assert.equal((await readPaymentConfirmation(async(path,body)=>{calls.push({path,body}); return order(body?'captured':'awaiting-payment');},id)).status,'captured');
  assert.deepEqual(calls.map(x=>x.body).filter(Boolean),[{action:'checkPayment',orderId:id}]);
  for(const change of [{id:'d'.repeat(64)},{amountCents:379},{preparedId:'00000000-0000-4000-8000-000000000003'},{sandbox:true}]) {
    await assert.rejects(readPaymentConfirmation(async(_path,body)=>body?{...order(),...change}:order('awaiting-payment'),id));
  }
});
test('confirmed film must belong to the order before progress or media is shown',async()=>{
  assert.equal((await readPaymentFilm(async()=>({entry:film()}),order())).id,order().preparedId);
  for(const change of [{filmId:'00000000-0000-4000-8000-000000000003'},{payments:[]},{payments:[{...order(),amountCents:379}]},
    ...[{status:'refunded',refundedCents:378},{requiresReview:true},{receiptAvailable:false},{sandbox:true}]
      .map(payment=>({payments:[{...order(),...payment}]}))])
    await assert.rejects(readPaymentFilm(async()=>({entry:{...film(),...change}}),order()));
  assert.match(paymentProductionSummary(order(),film(),false),/production is currently unavailable.*has not started/);
  assert.doesNotMatch(paymentProductionSummary(order(),film(),false),/in production|minutes/);
});

test('automatic playback handoff requires the exact paid film and verified private video',()=>{
  const saved=film(),finished={...saved,production:{...saved.production,status:'completed',mediaReady:true},
    mediaUrl:`/api/studio?action=productionMedia&id=${saved.id}`,downloadUrl:`/api/studio?action=productionMedia&id=${saved.id}&download=1`};
  assert.equal(paidFilmPlaybackLink(order(),finished),`#library?film=${saved.id}`);
  for(const entry of [null,saved,{...finished,filmId:'different'},{...finished,payments:[]},
    {...finished,production:{...finished.production,mediaReady:false}},
    {...finished,mediaUrl:'https://example.invalid/unfinished.mp4'},
    {...finished,payments:[{...order(),requiresReview:true}]}])
    assert.equal(paidFilmPlaybackLink(order(),entry),null);
  for(const change of [{status:'awaiting-payment'},{refundedCents:1},{requiresReview:true},{receiptAvailable:false}])
    assert.equal(paidFilmPlaybackLink({...order(),...change},finished),null);
});
test('background payment checks outlast two minutes and notify once only after verified payment', async()=>{
  let clock=0, callback, checks=0, paid=0, captured=false, current;
  const watcher=watchPaymentConfirmation({id,request:async(_path,body)=>{if(body) checks++;return order(captured?'captured':'awaiting-payment');},
    now:()=>clock,setTimer:fn=>(callback=fn,1),clearTimer:()=>{},isVisible:()=>false,onPaid:()=>paid++,onOrder:o=>current=o,onError:assert.fail});
  await settle();
  for(let i=0;i<6;i++){clock+=30000;callback();await settle();}
  assert.equal(checks,7);assert.equal(paid,0);assert.equal(current.status,'awaiting-payment');
  captured=true;clock+=30000;callback();await settle();assert.equal(paid,1);
  clock+=30000;callback();await settle();assert.equal(paid,1);watcher.stop();
});
test('a recoverable issued invoice keeps checking in the background and unlocks only after a verified capture',async()=>{
  const pending={...order('uncertain'),charged:null,requiresReview:true,retryAllowed:false,invoiceUrl:null,confirmationPending:true};
  let clock=0, callback, reconciled=pending, latest, paid=0;
  const actions=[];
  const watcher=watchPaymentConfirmation({id,request:async(_path,body)=>{if(body)actions.push(body);return body?reconciled:pending;},
    now:()=>clock,setTimer:fn=>(callback=fn,1),clearTimer:()=>{},isVisible:()=>false,onPaid:()=>paid++,onOrder:value=>latest=value,onError:assert.fail});
  await settle();assert.equal(actions.length,1);assert.equal(paid,0);assert.equal(latest.invoiceUrl,null);
  assert.equal(paidFilmPlaybackLink(latest,film()),null);
  clock=5000;reconciled=order();callback();await settle();assert.equal(paid,1);assert.equal(latest.status,'captured');
  assert.deepEqual(actions,Array.from({length:2},()=>({action:'checkPayment',orderId:id})));watcher.stop();
  for(const record of [{...pending,confirmationPending:undefined},{...order('awaiting-payment'),requiresReview:true}]){
    const checks=[];await readPaymentConfirmation(async(_path,body)=>{if(body)checks.push(body);return record;},id);
    assert.equal(checks.length,0);
  }
});
test('payment view restarts its binding only on explicit same-order re-entry',()=>{
  const blocked={...order('uncertain'),charged:null,requiresReview:true,receiptAvailable:false,invoiceUrl:null,invoiceNumber:null,
    retryAllowed:false,checkoutBlock:'production-funding',checkoutRestartAllowed:true};
  assert.equal(paymentViewReentered({orderId:id,visible:false},{orderId:id,visible:true},blocked),true);
  for(const [previous,current] of [
    [{orderId:id,visible:true},{orderId:id,visible:true}],
    [{orderId:id,visible:true},{orderId:id,visible:false}],
    [{orderId:id,visible:false},{orderId:id,visible:false}],
    [{orderId:id,visible:false},{orderId:'d'.repeat(64),visible:true}],
    [{orderId:null,visible:false},{orderId:null,visible:true}],
  ]) assert.equal(paymentViewReentered(previous,current,blocked),false);
  for(const saved of [null,order(),order('awaiting-payment'),{...blocked,id:'d'.repeat(64)}])
    assert.equal(paymentViewReentered({orderId:id,visible:false},{orderId:id,visible:true},saved),false);
});
test('re-entering reads a renewed paid cycle while active-view polling rejects changed bindings',async()=>{
  let clock=0,callback,visible=true,paid=0,errors=0,latest,readback;
  const blocked={...order('uncertain'),charged:null,requiresReview:true,receiptAvailable:false,invoiceUrl:null,invoiceNumber:null,
    retryAllowed:false,checkoutBlock:'production-funding',checkoutRestartAllowed:true};
  readback=blocked;
  const start=()=>watchPaymentConfirmation({id,request:async()=>readback,now:()=>clock,setTimer:fn=>(callback=fn,1),clearTimer:()=>{},
    isVisible:()=>visible,onPaid:()=>paid++,onOrder:value=>latest=value,onError:()=>errors++});
  let watcher=start();await settle();
  const renewed={...order(),quoteId:'e'.repeat(64),amountCents:400,retryAllowed:false};
  readback=renewed;clock+=30000;callback();await settle();
  assert.equal(errors,1);assert.equal(paid,0);assert.deepEqual(latest,blocked);
  visible=false;clock+=30000;callback();await settle();
  const previous={orderId:id,visible};visible=true;
  assert.equal(paymentViewReentered(previous,{orderId:id,visible},latest),true);
  watcher.stop();watcher=start();await settle();
  assert.equal(paid,1);assert.deepEqual(latest,renewed);
  const saved=film(),finished={...saved,payments:[renewed],production:{...saved.production,status:'completed',mediaReady:true},
    mediaUrl:`/api/studio?action=productionMedia&id=${saved.id}`,downloadUrl:`/api/studio?action=productionMedia&id=${saved.id}&download=1`};
  assert.equal(paidFilmPlaybackLink(latest,await readPaymentFilm(async()=>({entry:finished}),latest)),`#library?film=${saved.id}`);
  clock+=30000;callback();await settle();assert.equal(paid,1);watcher.stop();
});
test('logout cancels late responses and session failures stop polling', async()=>{
  let resolve, paid=0, notifications=0;
  const watcher=watchPaymentConfirmation({id,request:()=>new Promise(r=>resolve=r),onPaid:()=>paid++,onOrder:()=>notifications++,onError:assert.fail});
  watcher.stop();resolve(order());await settle();assert.equal(paid,0);assert.equal(notifications,0);
  let scheduled=0,message='';
  watchPaymentConfirmation({id,request:async()=>{throw {status:401};},setTimer:()=>{scheduled++;return 1;},onPaid:assert.fail,onOrder:assert.fail,onError:m=>message=m});
  await settle();assert.equal(scheduled,0);assert.match(message,/Sign in/);
});
test('arrival reconciles immediately, return signals coalesce, and early polling slows as the wait grows',async()=>{
  let clock=0, callback, delay, checks=0, unblock;
  const watcher=watchPaymentConfirmation({id,
    request:async(_path,body)=>{if(body){checks++;if(checks===1)await new Promise(resolve=>unblock=resolve);}return order('awaiting-payment');},
    now:()=>clock,setTimer:(fn,ms)=>(callback=fn,delay=ms,1),clearTimer:()=>{},onPaid:assert.fail,onOrder:()=>{},onError:assert.fail});
  await settle();assert.equal(checks,1);
  void watcher.refresh();void watcher.refresh();unblock();await settle();
  assert.equal(checks,1);assert.equal(delay,2000);
  clock=2000;callback();await settle();assert.equal(checks,2);assert.equal(delay,5000);
  clock=4500;await watcher.refresh();assert.equal(checks,3);
  void watcher.refresh();void watcher.refresh();await settle();assert.equal(checks,3);assert.equal(delay,2000);
  clock=30_000;callback();await settle();assert.equal(delay,10_000);
  clock=120_000;callback();await settle();assert.equal(delay,30_000);
  watcher.stop();
});
test('rate-limited requests back off even on refocus and a recovered payment notifies only once',async()=>{
  let clock=0, callback, delay, reads=0, paid=0, errors=0;
  const watcher=watchPaymentConfirmation({id,request:async()=>{if(++reads===1)throw {status:429};return order();},
    now:()=>clock,setTimer:(fn,ms)=>(callback=fn,delay=ms,1),clearTimer:()=>{},onPaid:()=>paid++,onOrder:()=>{},onError:()=>errors++});
  await settle();assert.equal(errors,1);assert.equal(delay,60_000);
  clock=5000;await watcher.refresh();assert.equal(reads,1);assert.equal(delay,55_000);
  clock=60_000;callback();await settle();assert.equal(paid,1);assert.equal(delay,5000);
  clock+=5000;callback();await settle();assert.equal(paid,1);watcher.stop();
});
test('long-open pending sessions continue stored checks, detect cron capture and bound active invoice lookups',async()=>{
  let clock=0, callback, posts=0, reads=0, paid=0, captured=false;
  const watcher=watchPaymentConfirmation({id,request:async(_path,body)=>{if(body)posts++;else reads++;return order(captured?'captured':'awaiting-payment');},
    now:()=>clock,setTimer:fn=>(callback=fn,1),clearTimer:()=>{},onPaid:()=>paid++,onOrder:()=>{},onError:assert.fail});
  await settle();clock=24*60000;callback();await settle();assert.equal(posts,1);assert.equal(reads,2);
  // Multiple real browser wakeups must not exhaust the server's hourly allowance.
  for(let i=0;i<54;i++){clock+=2100;await watcher.refresh();}
  assert.equal(posts,48);assert.equal(reads,56);assert.equal(paid,0);
  clock+=30_000;captured=true;callback();await settle();assert.equal(posts,48);assert.equal(paid,1);watcher.stop();
});
test('payment windows return only once to the current app and survive checkout unmount',()=>{
  globalThis.window={location:{origin:'https://lineagetheater.com'}};
  try {
    const navigations=[];let closed=0;
    const tab={opener:{},document:{body:{}},closed:false,location:{replace:value=>navigations.push(value)},close:()=>closed++};
    const handle=reservePaymentWindow(()=>tab);
    assert.equal(handle.complete(id),false);assert.equal(handle.open(invoiceUrl),true);handle.close();assert.equal(closed,0);
    rememberPaymentWindow(id,handle);assert.equal(completePaymentWindow(id),true);assert.equal(completePaymentWindow(id),false);
    assert.deepEqual(navigations,[invoiceUrl,'https://lineagetheater.com/'+paymentReturnLink(id)]);assert.equal(closed,0);assert.ok(tab.opener);
    rememberPaymentWindow(id,reservePaymentWindow(()=>tab));releasePaymentWindows();assert.equal(completePaymentWindow(id),false);
  }finally{delete globalThis.window;}
});
test('browser isolation and closed windows safely retain the confirmation page fallback',()=>{
  globalThis.window={location:{origin:'https://lineagetheater.com'}};
  try {
    const tab={opener:{},document:{body:{}},closed:false,location:{replace:()=>{}},close:()=>{}};
    const handle=reservePaymentWindow(()=>tab);handle.open(invoiceUrl);
    tab.location.replace=()=>{throw new Error('isolated window');};assert.equal(handle.complete(id),false);
    const next=reservePaymentWindow(()=>tab);tab.location.replace=()=>{};next.open(invoiceUrl);rememberPaymentWindow(id,next);
    assert.equal(paymentWindowJustClosed(id),false);tab.closed=true;
    assert.equal(paymentWindowJustClosed('e'.repeat(64)),false);assert.equal(paymentWindowJustClosed(id),true);
    assert.equal(paymentWindowJustClosed(id),false);assert.equal(completePaymentWindow(id),false);
    assert.equal(next.complete(id),false);
  }finally{delete globalThis.window;}
});

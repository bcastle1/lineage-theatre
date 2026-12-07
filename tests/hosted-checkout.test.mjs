import test from "node:test";
import assert from "node:assert/strict";
import {createHostedCheckoutService,HostedCheckoutError,HOSTED_CHECKOUT_SETTINGS_PATH} from "../api/_lib/hosted-checkout.mjs";
import {digest,userPath} from "../api/_lib/auth.mjs";
import {OWNER_EMAIL} from "../api/_lib/access.mjs";
import {createFalFunding} from "../api/_lib/fal-funding.mjs";
import {legacyHostedOrder} from "./fixtures/legacy-hosted-order.mjs";

const OWNER={email:OWNER_EMAIL,role:"owner"};
const CUSTOMER={email:"customer@example.invalid",role:"customer",status:"active",approvedAt:"2026-09-01T00:00:00Z",approvedBy:OWNER_EMAIL};
const OTHER={...CUSTOMER,email:"other@example.invalid"};
const NOW=Date.parse("2026-09-23T18:00:00Z"),BINDING={environment:"production",grantId:"a".repeat(64),realmId:"1234"};
const MANIFEST=digest("fictional-film"),PREPARED="12345678-1234-5678-9876-123456789012",KEY="fictional-price-request-123",CHECKOUT="fictional-checkout-request-123";
const TERMS={deliveryTerms:"Your finished film will be delivered within 24 hours after payment.",refundTerms:"You may request a full refund within 10 calendar days after payment by contacting admin@brocotech.ai with your order reference."};
const FINISHED_TERMS="Your film is finished. As soon as QuickBooks confirms your payment, you can watch or download it immediately from your Lineage Theatre Film library.";
const settings={revision:1,enabled:true,serviceItemId:"2",serviceItemName:"Film production",taxCode:"NON",...TERMS,merchantConfirmed:true,pciAcknowledged:true,automaticInvoiceEmailDisabled:true,merchantBinding:BINDING};
const json=data=>new Response(JSON.stringify(data),{status:200});
function fixture(options={}) {
  let serial=0,time=NOW,binding=structuredClone(BINDING),dispatch=options.dispatch,manifest=MANIFEST;
  const records=new Map(),requests=[],bindings=[],quotes=[],productionQuotes=[];
  const seed=(path,value)=>records.set(path,{value:structuredClone(value),etag:`etag-${++serial}`});
  for(const actor of [OWNER,CUSTOMER,OTHER])seed(userPath(actor.email),actor);
  if(options.configured!==false)seed(HOSTED_CHECKOUT_SETTINGS_PATH,settings);
  const read=async path=>structuredClone(records.get(path)||null);
  const write=async(path,value,etag)=>{
    await options.beforeWrite?.(path,value);
    const previous=records.get(path);if(previous?previous.etag!==etag:Boolean(etag))throw Error("CAS conflict");
    seed(path,value);await options.afterWrite?.(path,value);return read(path);
  };
  let invoice=null,customer=null,invoiceCount=0;
  const transport={binding:async input=>{bindings.push(input);await options.beforeBinding?.(input);return structuredClone(binding);},request:async(expected,operation)=>{
    assert.deepEqual(expected,binding);requests.push(structuredClone(operation));
    if(dispatch){const overridden=await dispatch(operation,expected);if(overridden!==undefined)return overridden;}
    if(operation.path==="/query")return json({QueryResponse:operation.query.entity==="Item"?{Item:[{Id:"2",Name:"Film production",Active:true,Type:"Service",Taxable:false}]}:{Customer:customer?[customer]:[]}});
    if(operation.path==="/item/2")return json({Item:{Id:"2",Name:"Film production",Type:"Service",Active:true,Taxable:false}});
    if(operation.path==="/customer") {customer={Id:"20",Active:true,...operation.body};return json({Customer:customer});}
    if(operation.path==="/customer/20")return json({Customer:customer});
    if(operation.path==="/invoice") {
      invoice={...structuredClone(operation.body),Id:String(30+invoiceCount++),DocNumber:"1001",TotalAmt:15,Balance:15,InvoiceLink:"https://connect.intuit.com/portal/app/example",LinkedTxn:[],...options.invoiceOverrides};return json({Invoice:invoice});
    }
    if(operation.path==="/invoice/30")return json({Invoice:invoice});
    if(operation.path==="/payment/40")return json({Payment:{Id:"40",CustomerRef:{value:"20"},CurrencyRef:{value:"USD"},TotalAmt:15,TxnDate:"2026-09-23",Line:[{Amount:15,LinkedTxn:[{TxnId:"30",TxnType:"Invoice"}]}]}});
    assert.fail(`Unexpected operation ${operation.method} ${operation.path}`);
  }};
  const dependencies={read,write,transport,receiptDelivery:options.receiptDelivery||{deliver:async()=>{}},now:()=>time,env:{QUICKBOOKS_ENVIRONMENT:"production",LINEAGE_PAYMENT_ACCESS:"owner",...options.env},
    reserveFunding:options.reserveFunding||(async()=>({recheck:async()=>true})),
    ...(options.productionAutomation?{productionAutomation:options.productionAutomation}:{}),
    ...(options.preRenderService?{preRenderService:options.preRenderService}:{}),
    productionQuote:async input=>{
      productionQuotes.push(structuredClone(input));
      if(options.productionQuote)return options.productionQuote(input);
      return {preparedId:input.preparedId,manifestHash:input.manifestHash,environment:input.environment,currency:"USD",
        providerCostCents:1000,maximumCostCents:1000,quoteReference:"fictional-production-preflight",expiresAt:new Date(time+300_000).toISOString(),
        apiVerified:true,qualityVerified:true,commercialTermsVerified:true,...options.productionQuoteOverrides};
    },
    pricingSettings:options.pricingSettings||(async()=>({revision:0,markupBasisPoints:5000})),quoteProvider:async(project,actor,request)=>{
      quotes.push({project,actor,request});return {preparedId:PREPARED,manifestHash:manifest,filmId:"fictional-film",filmTitle:"Private fictional story",currency:"USD",providerCostCents:1000,
        pricingBasis:"planning-rate",pricingRevision:0,quoteReference:"fictional-reference",environment:binding.environment,expiresAt:new Date(time+300_000).toISOString(),...options.quoteOverrides};}};
  function historicalService() {
    const service=createHostedCheckoutService(dependencies), checkout=service.checkout;
    service.checkout=async(actor,body)=>{
      const q=(await read(`payments/hosted-quotes/${digest(actor.email)}/${body.quoteId}.json`))?.value;
      if(options.legacy!==false&&q&&!q.deliveryFlow) {
        const old=legacyHostedOrder(q,body.idempotencyKey,time),path=`payments/orders/${old.id}.json`;
        if(!records.has(path))seed(path,old);
      }
      return checkout(actor,body);
    };
    return service;
  }
  const service=historicalService(),makeQuote=(actor=OWNER,key=KEY)=>service.quote(actor,{project:{title:"Private source material"},preparedId:PREPARED,idempotencyKey:key});
  const checkout=async(actor=OWNER)=>{const q=await makeQuote(actor);return service.checkout(actor,{quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});};
  return {service,records,requests,bindings,quotes,productionQuotes,read,write,seed,makeQuote,checkout,peer:historicalService,advance:n=>time+=n,setBinding:b=>binding=b,setDispatch:d=>dispatch=d,
    invoice:()=>invoice,editInvoice:changes=>invoice={...invoice,...changes},setManifest:value=>manifest=value,editCustomer:changes=>customer={...customer,...changes}};
}
const error=(promise,code)=>assert.rejects(promise,e=>e instanceof HostedCheckoutError&&(!code||e.code===code));
const mutationRequests=h=>h.requests.filter(r=>r.method==="POST");

function readyFilmOffer() {
  return {preparedId:PREPARED,manifestHash:MANIFEST,filmId:"fictional-film",filmTitle:"Private fictional story",currency:"USD",
    providerCostCents:1000,markupCents:500,amountCents:1500,pricingRevision:2,pricingBasis:"provider-quote",quoteReference:"locked-pre-render-price",
    environment:"production",expiresAt:new Date(NOW+300_000).toISOString(),apiVerified:true,qualityVerified:true,commercialTermsVerified:true,
    deliveryFlow:"render-before-payment-v1",preRenderGrantId:digest("fictional-pre-render-grant"),artifactSha256:digest("existing-fictional-film")};
}
test("verified pre-rendered film checkout keeps its saved price and does not reserve or render again after payment",async()=>{
  let ready=true,verificationCalls=0,schedules=0,receiptDeliveries=0;
  const saved=readyFilmOffer(),{preRenderGrantId:grantId,artifactSha256}=saved;
  const preRenderService={purchaseQuote:async()=>{if(!ready)throw new HostedCheckoutError("Film not ready",409,"FILM_NOT_READY_FOR_PAYMENT");return saved;},
    verifyPurchase:async q=>{verificationCalls++;assert.equal(q.artifactSha256,artifactSha256);assert.equal(q.preRenderGrantId,grantId);if(!ready)throw Error("Artifact unavailable");}};
  const h=fixture({legacy:false,preRenderService,pricingSettings:async()=>({revision:7,markupBasisPoints:9000}),
    reserveFunding:async()=>assert.fail("A completed pre-render cannot reserve a second provider budget"),
    receiptDelivery:{deliver:async()=>{receiptDeliveries++;}},
    productionAutomation:{schedule:async()=>{schedules++;}}});
  h.seed(`production/prerenders/${digest(OWNER.email)}/${PREPARED}.json`,{id:grantId});
  const quote=await h.service.quote(OWNER,{preparedId:PREPARED,idempotencyKey:KEY});
  assert.equal(quote.amountCents,1500);assert.equal(quote.deliveryFlow,"render-before-payment-v1");assert.equal(h.quotes.length,0);
  const config=await h.service.configuration(OWNER);
  assert.equal(config.readyFilmDeliveryTerms,FINISHED_TERMS);assert.equal(config.deliveryTerms,TERMS.deliveryTerms);
  assert.equal(quote.deliveryTerms,config.readyFilmDeliveryTerms);assert.equal(quote.refundTerms,config.refundTerms);
  const order=await h.service.checkout(OWNER,{quoteId:quote.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});
  assert.equal(order.status,"awaiting-payment");assert.equal(h.productionQuotes.length,0);assert.ok(verificationCalls>=2);
  const pinned=(await h.read(`payments/orders/${order.id}.json`)).value.checkoutSettings;
  assert.equal(pinned.deliveryTerms,FINISHED_TERMS);assert.equal(pinned.refundTerms,TERMS.refundTerms);
  assert.deepEqual((await h.read(HOSTED_CHECKOUT_SETTINGS_PATH)).value,settings);
  h.editInvoice({Balance:0,LinkedTxn:[{TxnId:"40",TxnType:"Payment"}]});
  const paid=await h.service.check(OWNER,{orderId:order.id});
  assert.equal(paid.status,"captured");assert.equal(schedules,0);assert.equal(h.productionQuotes.length,0);
  assert.equal(receiptDeliveries,0);assert.equal((await h.service.receipt(OWNER,order.id)).amountCents,1500);
  assert.deepEqual(h.bindings.filter(options=>options.waitForExistingRefresh),[
    {allowRefresh:true,waitForExistingRefresh:true},{allowRefresh:false,waitForExistingRefresh:true}]);
  ready=false;assert.equal((await h.service.order(OWNER,order.id)).status,"captured","Existing payment records remain readable");
});

test("an unaccepted old finished-film quote must refresh before invoicing; an issued invoice retains its agreement",async()=>{
  const offer=readyFilmOffer(),h=fixture({legacy:false,env:{LINEAGE_PAYMENT_ACCESS:"approved"},
    preRenderService:{purchaseQuote:async()=>offer,verifyPurchase:async()=>{}}});
  h.seed(`production/prerenders/${digest(CUSTOMER.email)}/${PREPARED}.json`,{id:offer.preRenderGrantId});
  const original=await h.makeQuote(CUSTOMER);
  const quotePath=id=>`payments/hosted-quotes/${digest(CUSTOMER.email)}/${id}.json`;
  const pay=(q,key=CHECKOUT)=>h.service.checkout(CUSTOMER,{quoteId:q.id,idempotencyKey:key,consent:true,productionConsent:true});
  const obsolete=structuredClone((await h.read(quotePath(original.id))).value);
  obsolete.checkoutSettings.deliveryTerms=TERMS.deliveryTerms;
  h.seed(quotePath(original.id),obsolete);
  await error(h.makeQuote(CUSTOMER),"QUOTE_EXPIRED");
  await error(pay(original),"QUOTE_EXPIRED");
  assert.equal(await h.read(`payments/orders/${original.orderId}.json`),null);
  assert.deepEqual((await h.read(quotePath(original.id))).value,obsolete);
  assert.equal(mutationRequests(h).length,0);

  const fresh=await h.makeQuote(CUSTOMER,"fresh-finished-price-request");
  assert.equal(fresh.orderId,original.orderId);assert.notEqual(fresh.id,original.id);
  assert.equal(fresh.deliveryTerms,FINISHED_TERMS);assert.equal(fresh.refundTerms,TERMS.refundTerms);
  const issued=await pay(fresh),orderPath=`payments/orders/${issued.id}.json`;
  // Reconstruct the accepted quote/order pair written by the previous release.
  for(const path of [quotePath(fresh.id),orderPath]) {
    const stored=(await h.read(path)).value;stored.checkoutSettings.deliveryTerms=TERMS.deliveryTerms;h.seed(path,stored);
  }
  assert.equal((await pay(fresh)).invoiceUrl,issued.invoiceUrl);
  assert.equal((await h.service.order(CUSTOMER,issued.id)).id,issued.id);
  assert.equal((await h.read(orderPath)).value.checkoutSettings.deliveryTerms,TERMS.deliveryTerms);
  assert.equal(mutationRequests(h).filter(request=>request.path==="/invoice").length,1);
});

test("pre-render invoices require readiness at quote and final invoice claim; an older price cannot bypass rendering",async()=>{
  let ready=false;
  const saved={preparedId:PREPARED,manifestHash:MANIFEST,filmId:"fictional-film",filmTitle:"Private fictional story",currency:"USD",
    providerCostCents:1000,markupCents:500,amountCents:1500,pricingRevision:0,pricingBasis:"provider-quote",quoteReference:"locked",
    environment:"production",expiresAt:new Date(NOW+300_000).toISOString(),apiVerified:true,qualityVerified:true,commercialTermsVerified:true,
    deliveryFlow:"render-before-payment-v1",preRenderGrantId:digest("grant"),artifactSha256:digest("film")};
  const h=fixture({legacy:false,preRenderService:{purchaseQuote:async()=>{if(!ready)throw Error("Not ready");return saved;},
    verifyPurchase:async()=>{if(!ready)throw Error("Not ready");}},
    dispatch:async operation=>{if(operation.path==="/item/2")ready=false;},
    reserveFunding:async()=>assert.fail("No additional provider reservation")});
  const legacy=await h.makeQuote();
  h.seed(`production/prerenders/${digest(OWNER.email)}/${PREPARED}.json`,{id:digest("grant")});
  await assert.rejects(h.service.checkout(OWNER,{quoteId:legacy.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true}),e=>e.code==="FILM_NOT_READY_FOR_PAYMENT");
  assert.equal(mutationRequests(h).length,0);
  await assert.rejects(h.service.quote(OWNER,{preparedId:PREPARED,idempotencyKey:"ready-quote-request-002"}));assert.equal(mutationRequests(h).length,0);
  ready=true;const quote=await h.service.quote(OWNER,{preparedId:PREPARED,idempotencyKey:"ready-quote-request-002"});
  const order=await h.service.checkout(OWNER,{quoteId:quote.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});
  assert.equal(order.status,"uncertain");assert.equal(h.requests.filter(r=>r.method==="POST"&&r.path==="/invoice").length,0);
});

test("hosted settings default disabled; read-only configuration does not refresh and draft saves require explicit fields",async()=>{
  const h=fixture({configured:false});const initial=await h.service.settings(OWNER);assert.equal(initial.enabled,false);assert.equal(initial.configured,false);assert.equal(initial.serviceItemId,"");
  assert.deepEqual(await h.service.configuration(OWNER),{available:false});assert.equal(h.bindings.length,0);
  const draft=await h.service.saveSettings(OWNER,{expectedRevision:0,enabled:false,serviceItemId:"",taxCode:"NON",deliveryTerms:"",refundTerms:TERMS.refundTerms,merchantConfirmed:false,pciAcknowledged:false,automaticInvoiceEmailDisabled:false});
  assert.equal(draft.revision,1);assert.equal(draft.configured,false);assert.equal(h.requests.length,0);
  await error(h.service.saveSettings(OWNER,{expectedRevision:1,enabled:true,serviceItemId:"",taxCode:"NON",deliveryTerms:"",refundTerms:TERMS.refundTerms,merchantConfirmed:false,pciAcknowledged:false,automaticInvoiceEmailDisabled:false}));
  const configured=fixture();assert.equal((await configured.service.configuration(OWNER)).available,true);assert.deepEqual(configured.bindings,[{allowRefresh:false}]);assert.equal(configured.requests.length,0);
});

test("hosted owner settings validate actual active service item, explicit NON/terms/attestations and CAS",async()=>{
  const h=fixture({configured:false}),body={expectedRevision:0,enabled:true,serviceItemId:"2",taxCode:"NON",...TERMS,merchantConfirmed:true,pciAcknowledged:true,automaticInvoiceEmailDisabled:true};
  const result=await h.service.saveSettings(OWNER,body);assert.equal(result.configured,true);assert.equal(result.serviceItemName,"Film production");assert.equal(mutationRequests(h).length,0);
  assert.deepEqual(h.records.get(HOSTED_CHECKOUT_SETTINGS_PATH).value.merchantBinding,BINDING);
  await error(h.service.saveSettings(OWNER,body),"PAYMENT_CONFLICT");
  for(const change of [{taxCode:"TAX"},{merchantConfirmed:false},{pciAcknowledged:false},{automaticInvoiceEmailDisabled:false},{deliveryTerms:""},{refundTerms:""}])await error(fixture({configured:false}).service.saveSettings(OWNER,{...body,...change}));
  for(const item of [{Id:"2",Name:"Wrong",Active:false,Type:"Service"},{Id:"2",Name:"Wrong",Active:true,Type:"Inventory"},{Id:"9",Name:"Wrong",Active:true,Type:"Service"}]) {
    const bad=fixture({configured:false,dispatch:op=>op.path==="/item/2"?json({Item:item}):undefined});await error(bad.service.saveSettings(OWNER,body));assert.equal(bad.records.has(HOSTED_CHECKOUT_SETTINGS_PATH),false);
  }
});

test("hosted current owner gate runs before any refresh, denies suspended/stale roles and invalid access mode",async()=>{
  for(const actor of [CUSTOMER,OTHER]) {const h=fixture();assert.deepEqual(await h.service.configuration(actor,{allowRefresh:true}),{available:false});assert.equal(h.bindings.length,0);await error(h.makeQuote(actor));await error(h.service.catalog(actor));assert.equal(h.requests.length,0);}
  for(const value of [{...OWNER,status:"suspended"},{...OWNER,role:"customer"},{...OWNER,mustChangePassword:true}]) {
    const h=fixture();h.seed(userPath(OWNER.email),value);assert.deepEqual(await h.service.configuration(OWNER,{allowRefresh:true}),{available:false});assert.equal(h.bindings.length,0);await error(h.service.settings(OWNER));
  }
  const bad=fixture({env:{LINEAGE_PAYMENT_ACCESS:"everyone"}});assert.deepEqual(await bad.service.configuration(OWNER,{allowRefresh:true}),{available:false});assert.equal(bad.bindings.length,0);
  const approved=fixture({env:{LINEAGE_PAYMENT_ACCESS:"approved"}});assert.equal((await approved.service.configuration(CUSTOMER)).available,true);
});

test("catalog returns only active Service projections and does not mutate accounting",async()=>{
  const h=fixture({dispatch:op=>op.path==="/query"?json({QueryResponse:{Item:[{Id:"2",Name:"Good",Active:true,Type:"Service",Taxable:false,Secret:"discard"},{Id:"3",Name:"Inactive",Active:false,Type:"Service"},{Id:"4",Name:"Stock",Active:true,Type:"Inventory"}]}}):undefined});
  assert.deepEqual(await h.service.catalog(OWNER),{environment:"production",items:[{id:"2",name:"Good",active:true,type:"Service",taxable:false}],truncated:false});assert.equal(mutationRequests(h).length,0);assert.deepEqual(h.bindings,[{allowRefresh:true}]);
});

test("fixed hosted quotes retain exact retail math, terms snapshot and do not expose private costs",async()=>{
  const h=fixture(),q=await h.makeQuote();assert.equal(q.amountCents,1500);assert.equal(q.orderId,digest(`${OWNER.email}:production:${MANIFEST}`));assert.equal(q.method,"quickbooks-hosted-invoice");assert.equal(q.deliveryTerms,TERMS.deliveryTerms);assert.deepEqual(await h.makeQuote(),q);
  assert.doesNotMatch(JSON.stringify(q),/providerCost|grantId|markupCents/);assert.equal(h.requests.length,0);assert.equal(h.quotes[0].request.environment,"production");
  for(const change of [{providerCostCents:-1},{currency:"EUR"},{pricingRevision:2},{expiresAt:"bad"},{preparedId:"mismatch"},{environment:"sandbox"},{pricingBasis:"provider-quote",apiVerified:false}])await error(fixture({quoteOverrides:change}).makeQuote());
  h.advance(300_001);await error(h.makeQuote(),"QUOTE_EXPIRED");
});

test("reusing a quote key cannot silently reuse a changed provider cost or retail price",async()=>{
  for(const change of ["cost","markup","revision","basis"]) {
    const quoteOverrides={},pricing={revision:0,markupBasisPoints:5000};
    const h=fixture({quoteOverrides,pricingSettings:async()=>pricing}),first=await h.makeQuote();
    if(change==="cost")quoteOverrides.providerCostCents=1100;
    if(change==="markup")pricing.markupBasisPoints=6000;
    if(change==="revision"){pricing.revision=1;quoteOverrides.pricingRevision=1;}
    if(change==="basis")Object.assign(quoteOverrides,{pricingBasis:"provider-quote",apiVerified:true,qualityVerified:true,commercialTermsVerified:true});
    await error(h.makeQuote(),"QUOTE_EXPIRED");
    assert.equal(h.records.get(`payments/hosted-quotes/${digest(OWNER.email)}/${first.id}.json`).value.amountCents,1500);
    assert.equal(mutationRequests(h).length,0);
  }
});

test("a concurrent saved quote with different pricing cannot win idempotent quote recovery",async()=>{
  let h,changed=false;
  h=fixture({beforeWrite:(path,value)=>{
    if(path.startsWith("payments/hosted-quotes/")&&!changed) {
      changed=true;h.seed(path,{...value,changeId:"another-writer",providerCostCents:1100,markupCents:550,amountCents:1650});
    }
  }});
  await error(h.makeQuote(),"QUOTE_EXPIRED");assert.equal(mutationRequests(h).length,0);
});

test("new live invoices require a fresh exact production quote within the accepted provider budget",async()=>{
  const h=fixture(),order=await h.checkout();
  assert.deepEqual(h.productionQuotes,[{email:OWNER.email,preparedId:PREPARED,manifestHash:MANIFEST,environment:"production",budgetCents:1000}]);
  assert.equal(order.amountCents,1500);
  await h.checkout();assert.equal(h.productionQuotes.length,1);
  assert.equal(mutationRequests(h).filter(operation=>operation.path==="/invoice").length,1);
});

test("live funding is bound to the saved film and rechecked before the single invoice request",async()=>{
  const calls=[];
  const h=fixture({reserveFunding:async input=>{
    calls.push(structuredClone(input));
    assert.equal(mutationRequests(h).length,0);
    return {recheck:async()=>{calls.push("recheck");assert.equal(mutationRequests(h).filter(op=>op.path==="/invoice").length,0);return true;}};
  }});
  const order=await h.checkout();
  assert.deepEqual(calls,[{orderId:order.id,customerEmail:OWNER.email,preparedId:PREPARED,manifestHash:MANIFEST,quoteId:order.quoteId,maximumCostCents:1000},"recheck"]);
  await h.checkout();
  assert.equal(calls.length,2);
  assert.equal(mutationRequests(h).filter(op=>op.path==="/invoice").length,1);
});

test("funding failure leaves quotes readable and blocks all accounting writes without leaking wallet details",async()=>{
  const h=fixture({reserveFunding:async()=>{throw Error("PRIVATE_WALLET_TOTAL_AND_KEY");}});
  const quote=await h.makeQuote();
  assert.equal(quote.amountCents,1500);
  await assert.rejects(h.checkout(),cause=>cause instanceof HostedCheckoutError&&cause.code==="PRODUCTION_FUNDING_UNAVAILABLE"
    &&cause.status===503&&!cause.message.includes("PRIVATE_WALLET"));
  assert.equal(mutationRequests(h).length,0);
  const saved=await h.service.order(OWNER,quote.orderId);
  assert.equal(saved.retryAllowed,true);
  assert.equal(saved.checkoutBlock,"production-funding");
  assert.equal(saved.checkoutRestartAllowed,false);
  assert.deepEqual(await h.makeQuote(),quote);
  const malformed=fixture({reserveFunding:async()=>({})});
  await error(malformed.checkout(),"PRODUCTION_FUNDING_UNAVAILABLE");
  assert.equal(mutationRequests(malformed).length,0);
});

test("a failed final funding check cannot attempt an invoice and retries reuse the exact order and customer",async()=>{
  let available=false;
  const h=fixture({reserveFunding:async()=>({recheck:async()=>{if(!available)throw Error("balance changed");return true;}})});
  await error(h.checkout(),"PRODUCTION_FUNDING_UNAVAILABLE");
  const path=[...h.records.keys()].find(path=>path.startsWith("payments/orders/")),saved=h.records.get(path).value;
  assert.equal(saved.status,"uncertain");
  assert.equal(saved.invoiceAttemptedAt,undefined);
  assert.equal((await h.service.order(OWNER,saved.id)).retryAllowed,true);
  assert.equal(mutationRequests(h).filter(op=>op.path==="/invoice").length,0);
  available=true;
  const order=await h.checkout();
  assert.equal(order.id,saved.id);
  assert.equal(order.status,"awaiting-payment");
  assert.equal(mutationRequests(h).filter(op=>op.path==="/customer").length,1);
  assert.equal(mutationRequests(h).filter(op=>op.path==="/invoice").length,1);
});

test("existing invoices and paid reconciliation do not depend on later funding availability",async()=>{
  let available=true,calls=0;
  const h=fixture({reserveFunding:async()=>{calls++;if(!available)throw Error("unavailable");return {recheck:async()=>true};}});
  const order=await h.checkout();available=false;
  assert.equal((await h.checkout()).id,order.id);
  h.editInvoice({Balance:0,LinkedTxn:[{TxnType:"Payment",TxnId:"40"}]});
  assert.equal((await h.service.check(OWNER,{orderId:order.id})).status,"captured");
  assert.equal((await h.service.receipt(OWNER,order.id)).status,"captured");
  assert.equal(calls,1);
});

test("expired funding failure can obtain one fresh price and invoice only after a durable no-invoice fence",async()=>{
  let available=false;
  const quoteOverrides={},invoiceOverrides={};
  const h=fixture({quoteOverrides,invoiceOverrides,reserveFunding:async()=>{if(!available)throw Error("unavailable");return {recheck:async()=>true};}});
  const oldQuote=await h.makeQuote();
  await error(h.checkout(),"PRODUCTION_FUNDING_UNAVAILABLE");
  h.advance(300_001);
  const expiredOrder=await h.service.order(OWNER,oldQuote.orderId);
  assert.equal(expiredOrder.retryAllowed,false);
  assert.equal(expiredOrder.checkoutRestartAllowed,false);
  await error(h.makeQuote(OWNER,"new-price-before-fence-123"),"ORDER_ALREADY_EXISTS");
  const fenced=await h.service.check(OWNER,{orderId:oldQuote.orderId,expectedQuoteId:oldQuote.id});
  assert.equal(fenced.checkoutRestartAllowed,true);
  assert.equal(fenced.invoiceUrl,null);assert.equal(fenced.invoiceNumber,null);assert.equal(fenced.receiptAvailable,false);
  assert.equal(mutationRequests(h).length,0);
  quoteOverrides.providerCostCents=1100;
  const freshQuote=await h.makeQuote(OWNER,"fresh-funded-price-request");
  assert.equal(freshQuote.orderId,oldQuote.orderId);
  assert.notEqual(freshQuote.id,oldQuote.id);
  assert.equal(freshQuote.amountCents,1650);
  await error(h.service.check(OWNER,{orderId:oldQuote.orderId,expectedQuoteId:oldQuote.id}),"PAYMENT_CONFLICT");
  await error(h.service.checkout(OWNER,{quoteId:oldQuote.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true}),"ORDER_ALREADY_EXISTS");
  available=true;Object.assign(invoiceOverrides,{TotalAmt:16.5,Balance:16.5});
  const result=await h.service.checkout(OWNER,{quoteId:freshQuote.id,idempotencyKey:"fresh-funded-checkout-request",consent:true,productionConsent:true});
  assert.equal(result.id,oldQuote.orderId);assert.equal(result.quoteId,freshQuote.id);assert.equal(result.status,"awaiting-payment");
  assert.equal(mutationRequests(h).filter(op=>op.path==="/invoice").length,1);
});

test("concurrent fresh prices after funding expiry have one shared-order winner",async()=>{
  const h=fixture({reserveFunding:async()=>{throw Error("unavailable");}});
  const original=await h.makeQuote();await error(h.checkout(),"PRODUCTION_FUNDING_UNAVAILABLE");h.advance(300_001);
  await h.service.check(OWNER,{orderId:original.orderId,expectedQuoteId:original.id});
  const outcomes=await Promise.allSettled([h.makeQuote(OWNER,"first-fresh-price-request"),h.makeQuote(OWNER,"second-fresh-price-request")]);
  assert.equal(outcomes.filter(value=>value.status==="fulfilled").length,1);
  const winner=outcomes.find(value=>value.status==="fulfilled").value;
  assert.equal((await h.service.order(OWNER,original.orderId)).quoteId,winner.id);
  assert.equal(mutationRequests(h).length,0);
});

test("an unused rollover quote survives a lost response or reload and safely refreshes after its own expiry",async()=>{
  const h=fixture({reserveFunding:async()=>{throw Error("unavailable");}});
  const original=await h.makeQuote();await error(h.checkout(),"PRODUCTION_FUNDING_UNAVAILABLE");h.advance(300_001);
  await h.service.check(OWNER,{orderId:original.orderId,expectedQuoteId:original.id});
  const refreshed=await h.makeQuote(OWNER,"lost-response-price-request");
  const recovered=await h.makeQuote(OWNER,"reload-new-price-request");
  assert.deepEqual(recovered,refreshed);
  assert.equal((await h.service.order(OWNER,original.orderId)).quoteId,refreshed.id);
  h.advance(300_001);
  const newer=await h.makeQuote(OWNER,"expired-unused-price-request");
  assert.notEqual(newer.id,refreshed.id);assert.equal(newer.orderId,original.orderId);
  await error(h.service.checkout(OWNER,{quoteId:refreshed.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true}),"ORDER_ALREADY_EXISTS");
  assert.equal(mutationRequests(h).length,0);
});

test("a stalled invoice claimant cannot resume after an expired unattempted order has been fenced",async()=>{
  let announce,unblock;
  const ready=new Promise(resolve=>announce=resolve),wait=new Promise(resolve=>unblock=resolve);
  const h=fixture({reserveFunding:async()=>{announce();await wait;return {recheck:async()=>true};}});
  const quote=await h.makeQuote(),pending=h.service.checkout(OWNER,{quoteId:quote.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});
  await ready;h.advance(300_001);
  const funding=createFalFunding({read:h.read,write:h.write,now:()=>NOW+300_001});
  await funding.releaseExpiredOrder(quote.orderId,quote.id);
  const fenced=await h.service.order(OWNER,quote.orderId);
  assert.equal(fenced.checkoutBlock,"production-funding");assert.equal(fenced.checkoutRestartAllowed,true);
  unblock();await error(pending,"PAYMENT_CONFLICT");
  assert.equal(mutationRequests(h).length,0);
});

test("expired funding restart cannot fence an attempted invoice or a different quote cycle",async()=>{
  const h=fixture(),original=await h.makeQuote(),order=await h.checkout(),path=`payments/orders/${order.id}.json`;
  h.advance(300_001);
  h.seed(path,{...h.records.get(path).value,status:"uncertain",checkoutBlock:"production-funding",invoiceUrl:null});
  await error(h.service.check(OWNER,{orderId:order.id,expectedQuoteId:digest("other-cycle")}),"PAYMENT_CONFLICT");
  await h.service.check(OWNER,{orderId:order.id,expectedQuoteId:original.id});
  assert.equal(h.records.get(path).value.fundingRelease,undefined);
  assert.equal((await h.service.order(OWNER,order.id)).checkoutRestartAllowed,undefined);
  assert.equal(mutationRequests(h).filter(op=>op.path==="/invoice").length,1);
});

test("unavailable, over-budget or unverified production blocks checkout before accounting writes",async()=>{
  for(const productionQuoteOverrides of [{preparedId:"different"}, {manifestHash:digest("different")}, {environment:"sandbox"},
    {currency:"EUR"}, {providerCostCents:1001}, {providerCostCents:-1}, {maximumCostCents:1001}, {maximumCostCents:999},
    {apiVerified:false}, {qualityVerified:false}, {commercialTermsVerified:false}, {quoteReference:""},
    {expiresAt:"invalid"}, {expiresAt:new Date(NOW).toISOString()}]) {
    const h=fixture({productionQuoteOverrides});await error(h.checkout(),"PRODUCTION_UNAVAILABLE");
    assert.equal(h.requests.length,0);assert.equal([...h.records.values()].filter(record=>record.value.checkoutMethod==="quickbooks-hosted-invoice").every(record=>!record.value.invoiceAttemptedAt),true);
  }
  const h=fixture({productionQuote:async()=>{throw Error("PRIVATE_PROVIDER_DIAGNOSTIC");}});
  await assert.rejects(h.checkout(),cause=>cause.code==="PRODUCTION_UNAVAILABLE"&&!cause.message.includes("PRIVATE_PROVIDER_DIAGNOSTIC"));
  assert.equal(h.requests.length,0);
});

test("live checkout consent and quote changes fail before a production-backed invoice",async()=>{
  const h=fixture(),quote=await h.makeQuote();
  for(const productionConsent of [undefined,false])await error(h.service.checkout(OWNER,{quoteId:quote.id,idempotencyKey:CHECKOUT,consent:true,productionConsent}),"PRODUCTION_CONSENT_REQUIRED");
  assert.equal(h.productionQuotes.length,0);assert.equal(h.requests.length,0);
  let changed;
  changed=fixture({productionQuote:async input=>{
    const path=[...changed.records.keys()].find(value=>value.startsWith("payments/hosted-quotes/"));
    changed.seed(path,{...changed.records.get(path).value,providerCostCents:1100});
    return {...input,currency:"USD",providerCostCents:1000,maximumCostCents:1000,quoteReference:"fresh",
      expiresAt:new Date(NOW+300_000).toISOString(),apiVerified:true,qualityVerified:true,commercialTermsVerified:true};
  }});
  await error(changed.checkout(),"QUOTE_EXPIRED");assert.equal(changed.requests.length,0);
});

test("safe retries recheck production and sandbox invoices retain their separate behavior",async()=>{
  const productionQuoteOverrides={},h=fixture({productionQuoteOverrides});let fail=true;
  h.setDispatch(operation=>{if(operation.path==="/item/2"&&fail){fail=false;throw Error("synthetic read failure");}});
  const quote=await h.makeQuote(),body={quoteId:quote.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true};
  const pending=await h.service.checkout(OWNER,body);assert.equal(pending.retryAllowed,true);
  productionQuoteOverrides.maximumCostCents=1001;
  await error(h.service.checkout(OWNER,body),"PRODUCTION_UNAVAILABLE");
  assert.equal(h.productionQuotes.length,2);assert.equal(mutationRequests(h).filter(operation=>operation.path==="/invoice").length,0);
  const sandboxBinding={...BINDING,environment:"sandbox"};
  const sandbox=fixture({env:{QUICKBOOKS_ENVIRONMENT:"sandbox"},productionQuote:async()=>assert.fail("Sandbox checkout must not require live production")});
  sandbox.setBinding(sandboxBinding);sandbox.seed(HOSTED_CHECKOUT_SETTINGS_PATH,{...settings,merchantBinding:sandboxBinding});
  const sandboxQuote=await sandbox.makeQuote();
  assert.equal(sandboxQuote.deliveryTerms,TERMS.deliveryTerms);
  assert.equal((await sandbox.service.configuration(OWNER)).readyFilmDeliveryTerms,undefined);
  assert.equal((await sandbox.service.checkout(OWNER,{quoteId:sandboxQuote.id,idempotencyKey:CHECKOUT,consent:true})).status,"awaiting-payment");
  assert.equal(sandbox.productionQuotes.length,0);
});

test("production or retail expiry during customer preparation prevents the invoice POST",async()=>{
  for(const stage of ["customer","claim"]) {
    let h;
    h=fixture({afterWrite:(path,value)=>{if(stage==="claim"&&path.startsWith("payments/orders/")&&value.invoiceAttemptedAt&&value.status==="submitting")h.advance(300_001);}});
    h.setDispatch(operation=>{if(stage==="customer"&&operation.path==="/item/2")h.advance(300_001);});
    const pending=await h.checkout();assert.equal(pending.status,"uncertain");
    assert.equal(mutationRequests(h).filter(operation=>operation.path==="/invoice").length,0);
  }
});

test("hosted checkout creates exactly one minimal customer and fixed invoice with no send or private film data",async()=>{
  const h=fixture(),order=await h.checkout();assert.equal(order.status,"awaiting-payment");assert.equal(order.charged,false);assert.equal(order.requiresReview,false);assert.equal(order.receiptAvailable,false);
  assert.equal(order.invoiceUrl,"https://connect.intuit.com/portal/app/example");assert.equal(order.invoiceNumber,"1001");assert.equal(Object.hasOwn(order,"confirmationSource"),false);
  const posts=mutationRequests(h);assert.equal(posts.length,2);assert.deepEqual(posts.map(x=>x.path),["/customer","/invoice"]);
  assert.deepEqual(Object.keys(posts[0].body).sort(),["DisplayName","PrimaryEmailAddr"]);assert.equal(posts[0].body.PrimaryEmailAddr.Address,OWNER.email);
  assert.equal(posts[1].body.Line[0].Amount,15);assert.equal(posts[1].body.Line[0].Description,"Film production");assert.equal(posts[1].body.EmailStatus,"NotSet");assert.equal(posts[1].body.Line[0].SalesItemLineDetail.TaxCodeRef.value,"NON");
  assert.doesNotMatch(JSON.stringify(h.requests),/Private fictional story|Private source material|\/send|cvc|cardNumber|paymentToken/);
  assert.ok(posts.every(p=>/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/.test(p.requestId)));
  assert.deepEqual(await h.checkout(),order);assert.equal(mutationRequests(h).length,2);assert.equal(await h.service.ownsOrder(order.id),true);
  await error(h.service.authorizeProduction({orderId:order.id}));
});

test("concurrent hosted checkouts across service instances produce one invoice and customer",async()=>{
  const h=fixture(),q=await h.makeQuote(),body={quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true};
  const outcomes=await Promise.allSettled([h.service.checkout(OWNER,body),h.peer().checkout(OWNER,body),h.service.checkout(OWNER,{...body,idempotencyKey:"another-checkout-key-123"})]);
  assert.ok(outcomes.some(r=>r.status==="fulfilled"&&r.value.status==="awaiting-payment"));assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);assert.equal(mutationRequests(h).filter(r=>r.path==="/customer").length,1);
});

test("invoice creation without a link reads the same invoice to obtain its secure payment page",async()=>{
  const link="https://connect.intuit.com/portal/app/CommerceNetwork/view/scs-v1-fixture";
  let h;h=fixture({invoiceOverrides:{InvoiceLink:undefined},dispatch:op=>op.path==="/invoice/30"?json({Invoice:{...h.invoice(),InvoiceLink:link}}):undefined});
  const order=await h.checkout();
  assert.equal(order.status,"awaiting-payment");assert.equal(order.requiresReview,false);assert.equal(order.charged,false);assert.equal(order.invoiceUrl,link);
  assert.equal(h.requests.filter(r=>r.method==="GET"&&r.path==="/invoice/30").length,1);
  assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);
});

test("canonical Intuit short invoice links are payable and recover an existing rejected invoice without another POST",async()=>{
  const cases=[["",""],["?locale=en_US","?locale=en_US"],["?locale=EN_us","?locale=EN_us"],
    ["?locale=en_US&cta=PRIVATE_QUERY_VALUE","?locale=en_US"],["?cta=PRIVATE_QUERY_VALUE&locale=en_US","?locale=en_US"],
    ["?redirect=https%3A%2F%2Fevil.example%2FPRIVATE_QUERY_VALUE", ""],["?redirect=https://evil.example&locale=en_US","?locale=en_US"],
    ["?cta=PRIVATE_QUERY_VALUE&cta=PRIVATE_QUERY_VALUE",""],["?cta=PRIVATE_QUERY_VALUE%26locale=en_US",""],
    ["?locale=en%5fUS","?locale=en_US"],["?%6cocale=en_US","?locale=en_US"],["?Locale=PRIVATE_QUERY_VALUE", ""],["?",""]];
  for(const [suffix,expectedSuffix] of cases) {
    const base=`https://connect.intuit.com/t/scs-v1-${"aB09".repeat(24)}`,link=`${base}${suffix}`,destination=`${base}${expectedSuffix}`;
    const h=fixture({invoiceOverrides:{InvoiceLink:link}}),order=await h.checkout();
    assert.equal(order.status,"awaiting-payment");assert.equal(order.invoiceUrl,destination);assert.equal(order.charged,false);assert.equal(order.requiresReview,false);
    const path=`payments/orders/${order.id}.json`,saved=h.records.get(path).value,before=mutationRequests(h).length;
    h.seed(path,{...saved,status:"uncertain",invoiceUrl:null,invoiceLinkStatus:"invalid"});
    assert.equal((await h.service.order(OWNER,order.id)).invoiceUrl,null);
    const recovered=await h.service.check(OWNER,{orderId:order.id});
    assert.equal(recovered.id,order.id);assert.equal(recovered.status,"awaiting-payment");assert.equal(recovered.invoiceUrl,destination);
    assert.equal(recovered.requiresReview,false);assert.equal(recovered.receiptAvailable,false);assert.equal(h.records.get(path).value.invoiceId,saved.invoiceId);
    assert.equal((await h.checkout()).invoiceUrl,destination);assert.equal(mutationRequests(h).length,before);
    assert.equal(JSON.stringify([...h.records.values()]).includes("PRIVATE_QUERY_VALUE"),false);
    assert.equal(h.requests.filter(r=>r.method==="GET"&&r.path==="/invoice/30").length,1);
  }
});

test("short invoice links reject malformed identity, alternate origins and invalid or duplicated locale",async()=>{
  const token="a".repeat(96),base=`https://connect.intuit.com/t/scs-v1-${token}`;
  const invalid=[base.replace(token,""),base.replace(token,"g".repeat(2049)),base.replace("scs-v1-","scs-v2-"),base.replace("/t/","/other/"),
    `${base}/`,`${base}/next`,`${base}#payment`,`${base}#`,`${base}?locale=en-US`,`${base}?locale=en`,`${base}?locale=`,`${base}?locale=en_US&locale=fr_CA`,
    `${base}?locale=en_US&%6cocale=en_US`,`${base}?locale=en_US%26redirect=https://evil.example`,`${base}?locale=%00en_US`,`${base}?locale=%20en_US`,
    base.replace("https:","http:"),base.replace("connect.intuit.com","connect.intuit.com.evil.example"),base.replace("connect.intuit.com","user@connect.intuit.com"),
    base.replace("connect.intuit.com","connect.intuit.com:443"),base.replace("/t/","/portal/../t/"),base.replace("/t/","/t/%2E%2E/t/"),
    `${base}%2Fnext`,`${base}%2fnext`,`${base}%5Cnext`,`${base}%5cnext`,`${base}%252Fnext`,`${base}/../other`,
    `${base}%`,`${base}+`,`${base}=`,`${base};`,
    base.replace(token,`%61${token.slice(1)}`),`${base}\\other`,` ${base}`,`${base}\n`];
  for(const link of invalid) {
    const h=fixture({invoiceOverrides:{InvoiceLink:link}}),order=await h.checkout();
    assert.equal(order.status,"uncertain",link);assert.equal(order.invoiceUrl,null);assert.equal(order.requiresReview,true);assert.equal(order.receiptAvailable,false);
    const checked=await h.service.check(OWNER,{orderId:order.id});
    assert.equal(checked.status,"uncertain",link);assert.equal(checked.invoiceUrl,null);
    assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);
  }
});

test("opaque provider tokens produce payable invoices and recover previously rejected links without another invoice",async()=>{
  const tokens=["aB09".repeat(24)+"-1","Base64url_Invoice-Token_09","a","x".repeat(95),"x".repeat(97),"x".repeat(2048),"opaque.token~with_unreserved-09"];
  for(const token of tokens) {
    const destination=`https://connect.intuit.com/t/scs-v1-${token}?locale=en_US`,link=`${destination}&cta=PRIVATE_QUERY_VALUE`;
    const h=fixture({invoiceOverrides:{InvoiceLink:link}}),created=await h.checkout();
    assert.equal(created.status,"awaiting-payment");assert.equal(created.requiresReview,false);assert.equal(created.charged,false);
    assert.equal(created.invoiceUrl,destination);assert.equal(created.receiptAvailable,false);
    const path=`payments/orders/${created.id}.json`,saved=h.records.get(path).value,posted=mutationRequests(h).length;
    h.seed(path,{...saved,status:"uncertain",invoiceUrl:null,invoiceLinkStatus:"invalid",lastCheckStage:"complete",lastCheckFailureReason:"INVOICE_LINK_INVALID"});
    assert.equal((await h.service.order(OWNER,created.id)).invoiceUrl,null);
    const recovered=await h.service.check(OWNER,{orderId:created.id});
    assert.equal(recovered.id,created.id);assert.equal(recovered.status,"awaiting-payment");assert.equal(recovered.invoiceUrl,destination);
    assert.equal(recovered.requiresReview,false);assert.equal(recovered.charged,false);assert.equal(recovered.receiptAvailable,false);
    assert.equal(h.records.get(path).value.invoiceId,saved.invoiceId);
    assert.equal((await h.service.adminDiagnostics(OWNER,created.id)).lastCheckFailureReason,null);
    assert.equal((await h.checkout()).invoiceUrl,destination);
    assert.equal(mutationRequests(h).length,posted);assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);
    assert.equal(h.requests.filter(r=>r.method==="GET"&&r.path==="/invoice/30").length,1);
    assert.equal(JSON.stringify([...h.records.values()]).includes("PRIVATE_QUERY_VALUE"),false);
  }
});

test("an unpaid invoice waiting for its link recovers through status reads without another invoice",async()=>{
  for(const missing of [undefined,null]) {
    const h=fixture({invoiceOverrides:{InvoiceLink:missing}}),order=await h.checkout();
    assert.equal(order.status,"awaiting-payment");assert.equal(order.requiresReview,false);assert.equal(order.charged,false);assert.equal(order.receiptAvailable,false);
    assert.equal(order.invoiceUrl,null);assert.equal(order.retryAllowed,false);
    const saved=h.records.get(`payments/orders/${order.id}.json`).value;
    assert.equal(saved.invoiceId,"30");assert.equal(saved.invoiceLinkStatus,"pending");
    assert.equal(Object.hasOwn(order,"invoiceLinkStatus"),false);
    await error(h.service.receipt(OWNER,order.id));
    // Recover an order saved by the previous release as well as newly created orders.
    if(missing===undefined)h.seed(`payments/orders/${order.id}.json`,{...saved,status:"uncertain",invoiceLinkStatus:undefined});
    const before=mutationRequests(h).length;
    const pending=await h.service.check(OWNER,{orderId:order.id});
    assert.equal(pending.status,"awaiting-payment");assert.equal(pending.invoiceUrl,null);assert.equal(pending.charged,false);
    const link="https://connect.intuit.com/portal/app/CommerceNetwork/view/scs-v1-delayed";h.editInvoice({InvoiceLink:link});
    const ready=await h.service.check(OWNER,{orderId:order.id});
    assert.equal(ready.id,order.id);assert.equal(ready.status,"awaiting-payment");assert.equal(ready.invoiceUrl,link);assert.equal(ready.requiresReview,false);
    assert.equal(h.records.get(`payments/orders/${order.id}.json`).value.invoiceId,"30");
    assert.equal((await h.checkout()).id,order.id);assert.equal(mutationRequests(h).length,before);
    assert.equal(h.requests.filter(r=>r.method==="GET"&&r.path==="/invoice/30").length,3);
  }
});

test("a missing invoice link never masks changed financial details or an unsafe returned URL",async()=>{
  const h=fixture({invoiceOverrides:{InvoiceLink:undefined}}),order=await h.checkout();
  for(const change of [{TotalAmt:14},{Balance:14},{CustomerRef:{value:"99"}},{CurrencyRef:{value:"EUR"}},{BillEmail:{Address:OTHER.email}},{AllowOnlineCreditCardPayment:false},
    {InvoiceLink:""},{InvoiceLink:"https://evil.example/portal/pay"},{InvoiceLink:"https://connect.intuit.com/portal/pay#unexpected"}]) {
    const original=structuredClone(h.invoice());h.editInvoice(change);
    const checked=await h.service.check(OWNER,{orderId:order.id});
    assert.equal(checked.status,"uncertain",JSON.stringify(change));assert.equal(checked.requiresReview,true);assert.equal(checked.invoiceUrl,null);assert.equal(checked.receiptAvailable,false);
    h.editInvoice(original);
  }
  assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);
});

test("private invoice diagnostics identify exact validation failures without changing payment outcomes",async()=>{
  const cases=[
    [{Id:"999"},"INVOICE_ID_MISMATCH"],[{CustomerRef:{value:"999"}},"INVOICE_CUSTOMER_MISMATCH"],[{CurrencyRef:{value:"EUR"}},"INVOICE_CURRENCY_MISMATCH"],
    [{BillEmail:{Address:"private-customer@example.invalid"}},"INVOICE_EMAIL_MISMATCH"],[{TotalAmt:14},"INVOICE_TOTAL_MISMATCH"],[{Balance:16},"INVOICE_BALANCE_INVALID"],
    [{Line:[]},"INVOICE_SALES_LINE_COUNT"],[{TxnTaxDetail:{TotalTax:1}},"INVOICE_TAX_AMOUNT_MISMATCH"],[{AllowOnlineCreditCardPayment:false},"INVOICE_CARD_DISABLED"],
    [{AllowOnlineACHPayment:false},"INVOICE_ACH_DISABLED"],[{EmailStatus:"EmailSent"},"INVOICE_EMAIL_STATUS_CHANGED"],[{Voided:true},"INVOICE_VOIDED"],
    [{LinkedTxn:[{TxnId:"1",TxnType:"CreditMemo"}]},"INVOICE_LINKED_TRANSACTION_UNSUPPORTED"]];
  for(const [change,reason] of cases) {
    const h=fixture(),order=await h.checkout();h.editInvoice(change);h.advance(1000);
    const checked=await h.service.check(OWNER,{orderId:order.id}),diagnostics=await h.service.adminDiagnostics(OWNER,order.id);
    assert.equal(checked.status,"uncertain");assert.equal(checked.invoiceUrl,null);assert.equal(diagnostics.lastCheckFailureReason,reason);
    assert.equal(diagnostics.lastCheckStage,"invoice-validation");assert.equal(diagnostics.lastCheckAttemptedAt,new Date(NOW+1000).toISOString());
    for(const field of ["lastCheckFailureReason","lastCheckStage","lastCheckAttemptedAt","lastCheckUrlDiagnostics"])assert.equal(Object.hasOwn(checked,field),false);
    assert.doesNotMatch(JSON.stringify(diagnostics),/private-customer|EmailSent|CreditMemo/);
    assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);
  }
});

test("invalid link diagnostics contain bounded shape data only and clear after read-only recovery",async()=>{
  const secret="SYNTHETIC_PRIVATE_LINK_TOKEN",cases=[
    ["",{kind:"string",length:0,blank:true,whitespace:false,parsed:false}],
    ["  ",{kind:"string",length:2,blank:true,whitespace:true,parsed:false}],
    [{privateToken:secret},{kind:"object",length:0,blank:false,whitespace:false,parsed:false}],
    [`https://connect.intuit.com/t/scs-v1-${secret}%2F?locale=en_US&redirect=private`,{kind:"string",blank:false,parsed:true,hostKind:"connect.intuit.com",pathKind:"short",shortTokenLength:secret.length+3,shortTokenHex:false,queryKind:"other",queryCount:2}],
    [`https://private.example/${secret}`,{kind:"string",parsed:true,hostKind:"other",pathKind:"other"}],
  ];
  for(const [link,expected] of cases) {
    const h=fixture(),order=await h.checkout();h.editInvoice({InvoiceLink:link});
    const checked=await h.service.check(OWNER,{orderId:order.id}),diagnostics=await h.service.adminDiagnostics(OWNER,order.id);
    assert.equal(checked.status,"uncertain");assert.equal(diagnostics.lastCheckFailureReason,"INVOICE_LINK_INVALID");assert.equal(diagnostics.lastCheckStage,"complete");
    for(const [key,value] of Object.entries(expected))assert.equal(diagnostics.invoiceLinkDiagnostics[key],value,key);
    assert.doesNotMatch(JSON.stringify(diagnostics),/SYNTHETIC_PRIVATE_LINK_TOKEN|redirect|private\.example|locale=en_US/);
    assert.equal(JSON.stringify([...h.records.values()]).includes(secret),false);
    h.editInvoice({InvoiceLink:"https://connect.intuit.com/portal/app/example"});h.advance(1000);
    assert.equal((await h.service.check(OWNER,{orderId:order.id})).status,"awaiting-payment");
    const recovered=await h.service.adminDiagnostics(OWNER,order.id);
    assert.equal(recovered.lastCheckFailureReason,null);assert.equal(recovered.invoiceLinkDiagnostics,null);
    assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);
  }
});

test("private check stages distinguish provider reads, payment validation and connection races without raw errors",async()=>{
  const h=fixture(),order=await h.checkout(),privateError="PRIVATE_PROVIDER_TOKEN_AND_ERROR";
  h.setDispatch(op=>{if(op.path==="/invoice/30")throw Error(privateError);});
  await h.service.check(OWNER,{orderId:order.id});let diagnostics=await h.service.adminDiagnostics(OWNER,order.id);
  assert.equal(diagnostics.lastCheckFailureReason,"INVOICE_READ_FAILED");assert.equal(diagnostics.lastCheckStage,"invoice-read");
  h.editInvoice({Balance:0,LinkedTxn:[{TxnId:"40",TxnType:"Payment"}]});
  h.setDispatch(op=>{if(op.path==="/payment/40")throw Error(privateError);});
  await h.service.check(OWNER,{orderId:order.id});diagnostics=await h.service.adminDiagnostics(OWNER,order.id);
  assert.equal(diagnostics.lastCheckFailureReason,"PAYMENT_READ_FAILED");
  h.setDispatch(op=>op.path==="/payment/40"?json({Payment:{Id:"wrong-private-id"}}):undefined);
  await h.service.check(OWNER,{orderId:order.id});diagnostics=await h.service.adminDiagnostics(OWNER,order.id);
  assert.equal(diagnostics.lastCheckFailureReason,"PAYMENT_VALIDATION_FAILED");
  h.editInvoice({Balance:15,LinkedTxn:[]});h.setDispatch(op=>{if(op.path==="/invoice/30")h.setBinding({...BINDING,grantId:"b".repeat(64)});});
  await h.service.check(OWNER,{orderId:order.id});diagnostics=await h.service.adminDiagnostics(OWNER,order.id);
  assert.equal(diagnostics.lastCheckFailureReason,"BINDING_RECHECK_FAILED");
  h.setDispatch(undefined);h.setBinding({...BINDING,realmId:"5678"});
  await error(h.service.check(OWNER,{orderId:order.id}));diagnostics=await h.service.adminDiagnostics(OWNER,order.id);
  assert.equal(diagnostics.lastCheckFailureReason,"CONNECTION_BINDING_FAILED");assert.equal(diagnostics.lastCheckStage,"binding");
  assert.equal(JSON.stringify([...h.records.values()]).includes(privateError),false);
  assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);
});

test("support diagnostics require a current administrator and project stored fields through fixed allowlists",async()=>{
  const h=fixture({env:{LINEAGE_PAYMENT_ACCESS:"approved"}}),order=await h.checkout(CUSTOMER);
  await error(h.service.adminDiagnostics(CUSTOMER,order.id));
  const path=`payments/orders/${order.id}.json`,saved=h.records.get(path).value;
  h.seed(path,{...saved,lastCheckAttemptedAt:"private-date",lastCheckFailureReason:"PRIVATE_ERROR",lastCheckStage:"PRIVATE_STAGE",
    lastCheckUrlDiagnostics:{rawUrl:"PRIVATE_URL",kind:"PRIVATE_KIND",hostKind:"PRIVATE_HOST",shortTokenLength:1e9,queryCount:2,parsed:true}});
  const diagnostics=await h.service.adminDiagnostics(OWNER,order.id);
  assert.equal(diagnostics.lastCheckAttemptedAt,null);assert.equal(diagnostics.lastCheckFailureReason,null);assert.equal(diagnostics.lastCheckStage,null);
  assert.deepEqual(diagnostics.invoiceLinkDiagnostics,{parsed:true,queryCount:2});assert.doesNotMatch(JSON.stringify(diagnostics),/PRIVATE_/);
  h.seed(userPath(OWNER.email),{...OWNER,status:"suspended"});await error(h.service.adminDiagnostics(OWNER,order.id));
});

test("ambiguous customer and invoice create results never replay POST or issue a second order",async()=>{
  for(const failingPath of ["/customer","/invoice"]) {
    const h=fixture({dispatch:op=>{if(op.method==="POST"&&op.path===failingPath)throw Error("synthetic timeout containing no real secrets");}}),first=await h.checkout();assert.equal(first.status,"uncertain");assert.equal(first.charged,null);assert.equal(first.invoiceUrl,null);
    const before=mutationRequests(h).length;const again=await h.checkout();assert.equal(again.id,first.id);assert.equal(again.status,"uncertain");assert.equal(mutationRequests(h).length,before);assert.equal(mutationRequests(h).filter(p=>p.path===failingPath).length,1);
    assert.doesNotMatch(JSON.stringify([...h.records.values()]),/synthetic timeout/);
  }
});

test("durable claim failure occurs before any customer/invoice mutation",async()=>{
  const h=fixture({beforeWrite:path=>{if(path.startsWith("payments/orders/"))throw Error("storage failed");}});
  const unchanged=await h.checkout();assert.equal(unchanged.status,"uncertain");assert.equal(mutationRequests(h).length,0);
});

test("a direct new production checkout cannot bypass rendering even with a valid planning quote",async()=>{
  const h=fixture({legacy:false}),q=await h.makeQuote();
  await error(h.service.checkout(OWNER,{quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true}),"FILM_NOT_READY_FOR_PAYMENT");
  assert.equal(mutationRequests(h).length,0);assert.equal(h.productionQuotes.length,0);
  assert.equal([...h.records.keys()].some(path=>path.startsWith("payments/orders/")),false);
});

test("stale grant, terms, legacy production identity and direct-card collision prevent new invoices",async()=>{
  const h=fixture(),q=await h.makeQuote();h.setBinding({...BINDING,grantId:"b".repeat(64)});await error(h.service.checkout(OWNER,{quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true}));assert.equal(h.requests.length,0);
  const terms=fixture(),tq=await terms.makeQuote();terms.seed(HOSTED_CHECKOUT_SETTINGS_PATH,{...settings,revision:2,deliveryTerms:"Different terms"});await error(terms.service.checkout(OWNER,{quoteId:tq.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true}),"QUOTE_EXPIRED");assert.equal(terms.requests.length,0);
  for(const legacy of [true,false]) {const collision=fixture();collision.seed(`payments/orders/${legacy?digest(`${OWNER.email}:${MANIFEST}`):digest(`${OWNER.email}:production:${MANIFEST}`)}.json`,{customerEmail:OWNER.email,manifestHash:MANIFEST,merchantBinding:BINDING,status:"captured"});await error(collision.makeQuote(),"PAYMENT_CONFLICT");assert.equal(collision.requests.length,0);}
});

test("invalid invoice amount/customer/item/tax and unsafe links never expose a payable link",async()=>{
  for(const change of [{TotalAmt:14},{CustomerRef:{value:"99"}},{BillEmail:{Address:OTHER.email}},{CurrencyRef:{value:"EUR"}},{TxnTaxDetail:{TotalTax:1}},{EmailStatus:"EmailSent"},
    ...["https://evil.example/portal/pay","https://connect.intuit.com.evil.example/portal/pay","https://connect.intuit.com:443/portal/pay","https://user@connect.intuit.com/portal/pay","https://connect.intuit.com/portal/pay#secret","https://connect.intuit.com/portal/../evil","https://connect.intuit.com/portal/"," https://connect.intuit.com/portal/pay"].map(InvoiceLink=>({InvoiceLink}))]) {
    const h=fixture({dispatch:op=>op.path==="/invoice"?json({Invoice:{...op.body,Id:"30",DocNumber:"1001",TotalAmt:15,Balance:15,InvoiceLink:"https://connect.intuit.com/portal/app/example",LinkedTxn:[],...change}}):undefined});
    const o=await h.checkout();assert.equal(o.status,"uncertain",JSON.stringify(change));assert.equal(o.invoiceUrl,null);assert.equal(o.receiptAvailable,false);
  }
});

test("storage-only order reads enforce tenant ownership and remain usable when production access is restricted",async()=>{
  const h=fixture({env:{LINEAGE_PAYMENT_ACCESS:"approved"}}),o=await h.checkout(CUSTOMER),before=h.requests.length;
  assert.deepEqual(await h.service.order(CUSTOMER,o.id),o);await error(h.service.order(OTHER,o.id));assert.equal((await h.service.order(OWNER,o.id)).id,o.id);assert.equal(h.requests.length,before);
  h.seed(HOSTED_CHECKOUT_SETTINGS_PATH,{...settings,enabled:false});assert.equal((await h.service.order(CUSTOMER,o.id)).id,o.id);assert.equal(h.requests.length,before);
});

test("zero balance is not paid until matching linked Accounting Payment allocations are verified",async()=>{
  const h=fixture(),o=await h.checkout();h.editInvoice({Balance:0});let checked=await h.service.check(OWNER,{orderId:o.id});assert.equal(checked.status,"uncertain");await error(h.service.receipt(OWNER,o.id));
  assert.equal(checked.confirmationPending,true);
  const path=`payments/orders/${o.id}.json`,legacy={...h.records.get(path).value};delete legacy.confirmationPending;
  h.seed(path,legacy);assert.equal((await h.service.order(OWNER,o.id)).confirmationPending,true);
  h.editInvoice({LinkedTxn:[{TxnType:"Payment",TxnId:"40"}]});checked=await h.service.check(OWNER,{orderId:o.id});assert.equal(checked.status,"captured");assert.equal(checked.charged,true);assert.equal(checked.confirmationSource,"quickbooks-accounting");assert.equal(checked.invoiceUrl,null);
  assert.equal(checked.confirmationPending,undefined);
  const receipt=await h.service.receipt(OWNER,o.id);assert.equal(receipt.confirmationSource,"quickbooks-accounting");assert.equal(receipt.checkoutMethod,"quickbooks-hosted-invoice");assert.equal(receipt.transactionId,"40");assert.match(receipt.notice,/recorded by QuickBooks/);assert.match(receipt.notice,/settlement are not verified/);
  const saved=h.records.get(`payments/orders/${o.id}.json`).value;assert.equal(saved.providerChargeId,null);assert.equal(saved.settlementVerified,false);assert.equal(saved.accountingPayments[0].allocatedCents,1500);await error(h.service.authorizeProduction({orderId:o.id}));
});

test("partial/mismatched/manual-credit/void allocations remain unconfirmed and never map to Payments refund",async()=>{
  const invalids=[{CustomerRef:{value:"99"}},{CurrencyRef:{value:"EUR"}},{TotalAmt:1},{Voided:true},{Line:[{Amount:14,LinkedTxn:[{TxnId:"30",TxnType:"Invoice"}]}]},
    {Line:[{Amount:15,LinkedTxn:[{TxnId:"31",TxnType:"Invoice"}]}]},{Line:[{Amount:15,LinkedTxn:[{TxnId:"30",TxnType:"Invoice"},{TxnId:"90",TxnType:"CreditMemo"}]}]}];
  for(const change of invalids) {
    const h=fixture(),o=await h.checkout();h.editInvoice({Balance:0,LinkedTxn:[{TxnType:"Payment",TxnId:"40"}]});h.setDispatch(op=>op.path==="/payment/40"?json({Payment:{Id:"40",CustomerRef:{value:"20"},CurrencyRef:{value:"USD"},TotalAmt:15,Line:[{Amount:15,LinkedTxn:[{TxnId:"30",TxnType:"Invoice"}]}],...change}}):undefined);
    const checked=await h.service.check(OWNER,{orderId:o.id});assert.equal(checked.status,"uncertain");assert.equal(checked.charged,null);assert.equal(checked.confirmationPending,undefined);await error(h.service.receipt(OWNER,o.id));assert.equal(mutationRequests(h).length,2);
  }
  const credit=fixture(),order=await credit.checkout();credit.editInvoice({Balance:0,LinkedTxn:[{TxnType:"CreditMemo",TxnId:"40"}]});assert.equal((await credit.service.check(OWNER,{orderId:order.id})).status,"uncertain");
});

test("recoverable reads of an issued invoice continue confirmation without another invoice or premature unlock",async()=>{
  for(const [stage,code,pending] of [["invoice",503,true],["invoice",429,true],["invoice",404,false],["invoice",403,false],
    ["payment",404,true],["payment",502,true],["payment",401,false]]) {
    const h=fixture(),order=await h.checkout(),count=mutationRequests(h).length;
    h.editInvoice({Balance:0,LinkedTxn:[{TxnId:"40",TxnType:"Payment"}]});
    h.setDispatch(op=>op.path===(stage==="invoice"?"/invoice/30":"/payment/40")?new Response(null,{status:code}):undefined);
    const check=()=>h.service.check(OWNER,{orderId:order.id}),result=await check();
    assert.equal(result.status,"uncertain");assert.equal(result.confirmationPending,pending?true:undefined);
    assert.equal((await h.service.order(OWNER,order.id)).confirmationPending,result.confirmationPending);
    assert.equal(result.charged,null);assert.equal(result.invoiceUrl,null);assert.equal(result.receiptAvailable,false);
    h.setDispatch(undefined);assert.equal((await check()).status,"captured");assert.equal(mutationRequests(h).length,count);
  }
  let waiting=false;
  const h=fixture({beforeBinding(input){if(waiting&&input.waitForExistingRefresh&&!input.allowRefresh)
    throw Object.assign(Error("Synthetic exchanging grant"),{pendingRefreshBinding:BINDING});}}),order=await h.checkout();
  waiting=true;assert.equal((await h.service.check(OWNER,{orderId:order.id})).confirmationPending,true);
  waiting=false;h.setDispatch(op=>{if(op.path==="/invoice/30")h.setBinding({...BINDING,grantId:"b".repeat(64)});});
  assert.equal((await h.service.check(OWNER,{orderId:order.id})).confirmationPending,undefined);
  h.setDispatch(op=>op.path==="/invoice/30"?new Response(null,{status:503}):undefined);
  assert.equal((await h.service.check(OWNER,{orderId:order.id})).confirmationPending,undefined);
  const ambiguous=fixture({dispatch:op=>{if(op.path==="/invoice")throw Error("Synthetic unknown create outcome");}});
  assert.equal((await ambiguous.checkout()).confirmationPending,undefined);
});

test("an older overlapping status response cannot overwrite a newer confirmed accounting payment",async()=>{
  const h=fixture(),o=await h.checkout();let release,started;const waiting=new Promise(resolve=>started=resolve),blocked=new Promise(resolve=>release=resolve);let first=true;
  h.setDispatch(async op=>{if(op.path==="/invoice/30"&&first){first=false;const stale=structuredClone(h.invoice());started();await blocked;return json({Invoice:stale});}});
  const old=h.service.check(OWNER,{orderId:o.id});await waiting;h.editInvoice({Balance:0,LinkedTxn:[{TxnType:"Payment",TxnId:"40"}]});const newer=await h.peer().check(OWNER,{orderId:o.id});assert.equal(newer.status,"captured");release();await error(old,"PAYMENT_CONFLICT");assert.equal((await h.service.order(OWNER,o.id)).status,"captured");
});

test("oversized/malformed provider replies are not persisted and cause no repeat mutations",async()=>{
  for(const reply of [()=>new Response("x".repeat(262145)),()=>new Response("not JSON"),()=>new Response("private error",{status:500})]) {
    const h=fixture({dispatch:op=>op.path==="/invoice"?reply():undefined});const o=await h.checkout();assert.equal(o.status,"uncertain");await h.checkout();assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,1);assert.doesNotMatch(JSON.stringify([...h.records.values()]),/private error|not JSON/);
  }
});

test("different quote or checkout identity for the same saved film cannot persist a mismatched order reference",async()=>{
  const h=fixture(),q=await h.makeQuote(),o=await h.checkout();await error(h.makeQuote(OWNER,"another-quote-request-123"),"ORDER_ALREADY_EXISTS");
  await error(h.service.checkout(OWNER,{quoteId:q.id,idempotencyKey:"another-checkout-key-123",consent:true,productionConsent:true}),"ORDER_ALREADY_EXISTS");
  assert.equal(mutationRequests(h).length,2);assert.equal(h.records.get(`payments/orders/${o.id}.json`).value.version,1);assert.equal(h.records.get(`payments/orders/${o.id}.json`).value.provider,"quickbooks");
});

test("same-company reconnect revalidates cached customer and safely reuses it for a different film",async()=>{
  const h=fixture();await h.checkout();const fresh={...BINDING,grantId:"b".repeat(64)};h.setBinding(fresh);h.seed(HOSTED_CHECKOUT_SETTINGS_PATH,{...settings,revision:2,merchantBinding:fresh});
  h.setManifest(digest("another-film"));const q=await h.makeQuote(OWNER,"another-quote-request-123");const order=await h.service.checkout(OWNER,{quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});
  assert.equal(order.status,"awaiting-payment");assert.equal(mutationRequests(h).filter(r=>r.path==="/customer").length,1);assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,2);assert.ok(h.requests.some(r=>r.path==="/customer/20"));
  const map=[...h.records.entries()].find(([path])=>path.startsWith("payments/hosted-customers/"))[1].value;assert.equal(map.merchantBinding.grantId,fresh.grantId);
});

test("changed or deactivated cached customer blocks the next invoice without creating a duplicate customer",async()=>{
  for(const changed of [{Active:false},{PrimaryEmailAddr:{Address:OTHER.email}},{DisplayName:"Another customer"}]) {
    const h=fixture();await h.checkout();h.editCustomer(changed);h.setManifest(digest("another-film"));const q=await h.makeQuote(OWNER,"another-quote-request-123");
    const order=await h.service.checkout(OWNER,{quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});assert.equal(order.status,"uncertain");assert.equal(order.retryAllowed,true);assert.equal(mutationRequests(h).length,2);
  }
});

test("two films racing the first customer creation can resume only the order without an invoice attempt",async()=>{
  const h=fixture(),q1=await h.makeQuote();h.setManifest(digest("second-film"));const q2=await h.makeQuote(OWNER,"second-quote-request-123");let release,started;
  const waiting=new Promise(resolve=>started=resolve),blocked=new Promise(resolve=>release=resolve);let first=true;
  h.setDispatch(async op=>{if(op.path==="/customer"&&first){first=false;started();await blocked;}});
  const a=h.service.checkout(OWNER,{quoteId:q1.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});await waiting;
  const b=await h.peer().checkout(OWNER,{quoteId:q2.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});assert.equal(b.status,"uncertain");assert.equal(b.retryAllowed,true);release();assert.equal((await a).status,"awaiting-payment");
  const retried=await h.service.checkout(OWNER,{quoteId:q2.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});assert.equal(retried.status,"awaiting-payment");assert.equal(retried.retryAllowed,false);assert.equal(retried.id,b.id);
  assert.equal(mutationRequests(h).filter(r=>r.path==="/customer").length,1);assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,2);
});

test("safe pre-invoice retry keeps original expiry, settings, grant and consent requirements",async()=>{
  for(const change of ["expired","settings","grant","consent"]) {
    const h=fixture();let fail=true;h.setDispatch(op=>{if(op.path==="/item/2"&&fail){fail=false;throw Error("temporary read failure");}});
    const q=await h.makeQuote(),first=await h.service.checkout(OWNER,{quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});assert.equal(first.retryAllowed,true);
    if(change==="expired")h.advance(300_001);if(change==="settings")h.seed(HOSTED_CHECKOUT_SETTINGS_PATH,{...settings,revision:2});if(change==="grant")h.setBinding({...BINDING,grantId:"b".repeat(64)});
    if(["expired","settings"].includes(change))assert.equal((await h.service.order(OWNER,first.id)).retryAllowed,false);
    await error(h.service.checkout(OWNER,{quoteId:q.id,idempotencyKey:CHECKOUT,consent:change!=="consent",productionConsent:true}));assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,0);
  }
});

test("disabling checkout or revoking the account during final claim prevents the invoice POST",async()=>{
  for(const disable of [true,false]) {
    let h;h=fixture({afterWrite:async(path,value)=>{if(path.startsWith("payments/orders/")&&value.invoiceAttemptedAt&&value.status==="submitting") {
      if(disable)h.seed(HOSTED_CHECKOUT_SETTINGS_PATH,{...settings,enabled:false,revision:2});else h.seed(userPath(OWNER.email),{...OWNER,status:"suspended"});
    }}});
    const order=await h.checkout();assert.equal(order.status,"uncertain");assert.equal(order.retryAllowed,false);assert.equal(mutationRequests(h).filter(r=>r.path==="/invoice").length,0);
  }
});

test("existing invoice checks survive pause and same-company reconnect without changing original creation binding",async()=>{
  const h=fixture(),o=await h.checkout(),fresh={...BINDING,grantId:"b".repeat(64)};h.setBinding(fresh);h.seed(HOSTED_CHECKOUT_SETTINGS_PATH,{...settings,enabled:false});h.editInvoice({Balance:0,LinkedTxn:[{TxnType:"Payment",TxnId:"40"}]});
  assert.equal((await h.service.check(OWNER,{orderId:o.id})).status,"captured");const saved=h.records.get(`payments/orders/${o.id}.json`).value;assert.deepEqual(saved.merchantBinding,BINDING);assert.deepEqual(saved.lastCheckedBinding,fresh);assert.equal(mutationRequests(h).length,2);
  h.setBinding({...fresh,realmId:"9999"});const count=h.requests.length;await error(h.service.check(OWNER,{orderId:o.id}),"PAYMENT_CONFLICT");assert.equal(h.requests.length,count);
});

test("merchant terms reject unsupported markup characters and normalize line endings",async()=>{
  const body={expectedRevision:0,enabled:true,serviceItemId:"2",taxCode:"NON",...TERMS,merchantConfirmed:true,pciAcknowledged:true,automaticInvoiceEmailDisabled:true};
  await error(fixture({configured:false}).service.saveSettings(OWNER,{...body,deliveryTerms:"Delivery < 24 hours"}));
  const saved=await fixture({configured:false}).service.saveSettings(OWNER,{...body,deliveryTerms:"Delivery\r\nwithin 24 hours"});assert.equal(saved.deliveryTerms,"Delivery\nwithin 24 hours");
});

test("confirmed payment persists before receipt delivery and mail failure preserves payment",async()=>{
  let h,attempts=0;
  h=fixture({receiptDelivery:{deliver:async order=>{
    attempts++;
    assert.equal((await h.read(`payments/orders/${order.id}.json`)).value.status,"captured");
    assert.equal(order.accountingPayments[0].allocatedCents,order.amountCents);
    throw new Error("Synthetic mail unavailable");
  }}});
  const order=await h.checkout();
  await h.service.check(OWNER,{orderId:order.id});
  assert.equal(attempts,0);
  h.editInvoice({Balance:0,LinkedTxn:[{TxnId:"40",TxnType:"Payment"}]});
  const paid=await h.service.check(OWNER,{orderId:order.id});
  assert.equal(paid.status,"captured");
  assert.equal(paid.receiptAvailable,true);
  assert.equal(attempts,1);
});

test("automatic production requires recorded checkout consent and confirmed payment",async()=>{
  const scheduled=[];
  const h=fixture({env:{LINEAGE_PAYMENT_ACCESS:"approved"},productionAutomation:{schedule:async input=>{
    const saved=(await h.read(`payments/orders/${input.id}.json`)).value;
    assert.equal(saved.status,"captured");assert.equal(saved.productionConsent,true);scheduled.push(input);
  }}});
  const q=await h.makeQuote(CUSTOMER),body={quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true};
  const order=await h.service.checkout(CUSTOMER,body);
  assert.equal((await h.read(`payments/orders/${order.id}.json`)).value.productionConsentAt,new Date(NOW).toISOString());
  await h.service.check(CUSTOMER,{orderId:order.id});assert.equal(scheduled.length,0);
  h.editInvoice({Balance:0,LinkedTxn:[{TxnId:"40",TxnType:"Payment"}]});
  assert.equal((await h.service.check(CUSTOMER,{orderId:order.id})).status,"captured");
  assert.deepEqual(scheduled,[{id:order.id}]);assert.equal(mutationRequests(h).length,2);
  const legacy=fixture({productionAutomation:{schedule:async()=>assert.fail("Legacy consent must not be expanded")}});
  const old=await legacy.checkout(),oldPath=`payments/orders/${old.id}.json`,oldRecord=(await legacy.read(oldPath)).value;
  // This saved order predates required automatic-production consent.
  delete oldRecord.productionConsent;delete oldRecord.productionConsentAt;legacy.seed(oldPath,oldRecord);
  legacy.editInvoice({Balance:0,LinkedTxn:[{TxnId:"40",TxnType:"Payment"}]});
  assert.equal((await legacy.service.check(OWNER,{orderId:old.id})).status,"captured");
});

test("production scheduling failure cannot erase a confirmed payment",async()=>{
  const h=fixture({productionAutomation:{schedule:async()=>{throw Error("synthetic outbox unavailable");}}});
  const q=await h.makeQuote(),order=await h.service.checkout(OWNER,{quoteId:q.id,idempotencyKey:CHECKOUT,consent:true,productionConsent:true});
  h.editInvoice({Balance:0,LinkedTxn:[{TxnId:"40",TxnType:"Payment"}]});
  assert.equal((await h.service.check(OWNER,{orderId:order.id})).status,"captured");
});

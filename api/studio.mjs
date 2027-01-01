import { json, readBody, sameOrigin, getSession, digest, readRecord, limitAction } from "./_lib/auth.mjs";
import { CinematicFilmRequired, generateStory, requireCinematicProject, revisionLimitMessage, screenplayTimingMessage, STORY_MODEL } from "./_lib/story.mjs";
import { productionReadiness } from "./_lib/production.mjs";
import { readPricingSettings } from "./_lib/admin.mjs";
import { filmProduction, FilmProductionError } from "./_lib/film-production.mjs";
import { FalProductionPlanError } from "./_lib/fal-production.mjs";
import { createFilmPricingService } from "./_lib/film-pricing.mjs";
import { payments, PaymentError } from "./_lib/payments.mjs";
import { hostedCheckout } from "./_lib/hosted-checkout.mjs";
import { captcha, CaptchaError } from "./_lib/captcha.mjs";
import { createProductionQueue } from "./_lib/production-queue.mjs";
import { streamProductionMedia } from "./_lib/production-media.mjs";
import { streamSoundtrackRepairPreview } from "./_lib/soundtrack-repair-preview.mjs";
import { isOwner } from "./_lib/access.mjs";
import { paidFilmGeneration, PaidFilmGenerationError } from "./_lib/paid-film-generation.mjs";
import { paidFilmGenerationReview, PaidFilmReviewError } from "./_lib/paid-film-generation-review.mjs";
import { localVideoHandler, aiVideoHandler } from "./_lib/local-video-handler.mjs";
import { productionAuthorizationDiagnostic } from "./_lib/production-authorization-diagnostics.mjs";
import { createFilmPreRenderService } from "./_lib/film-prerender.mjs";

export async function connections({fetchImpl=fetch,key=process.env.OPENAI_API_KEY,pricingSettings,checkoutConfiguration,filmService=filmProduction}={}) {
  let story={available:false,reason:"Connect the existing OpenAI project to enable GPT-6.2 Astra story development."};
  if(key) {
    try {
      const response=await fetchImpl(`https://api.openai.com/v1/models/${STORY_MODEL}`,{headers:{Authorization:`Bearer ${key}`},signal:AbortSignal.timeout(10_000)});
      story={available:response.ok,reason:response.ok?"GPT-6.2 Astra is connected. Generation remains subject to the project's quota.":"The connected OpenAI project cannot access GPT-6.2 Astra. Check model access and the server credential."};
    } catch {story={available:false,reason:"The Astra connection could not be checked. Your materials remain saved."};}
  }
  const production=productionReadiness({pricingSettings,filmService});
  if(checkoutConfiguration) {
    const available=checkoutConfiguration.available===true;
    production.billing=available;
    const status=["renewal-due","needs-attention"].includes(checkoutConfiguration.connectionStatus)?checkoutConfiguration.connectionStatus:available?"configured":"setup-required";
    production.payment={provider:"quickbooks",label:"QuickBooks",status,available};
    production.connections.billing={available,status,reason:checkoutConfiguration.reason||(available
      ?"QuickBooks-hosted checkout is configured for this account. Payment recording, bank settlement, and film delivery are tracked separately."
      :"QuickBooks-hosted checkout needs completed owner settings and an active company connection. Existing saved payment records remain available.")};
  }
  return {story:story.available,storyModel:STORY_MODEL,...production,connections:{story,...production.connections}};
}

const productionUnavailable="Film production is not available yet. You can continue writing and saving your screenplay. No payment has been taken.";
const storyUnavailable="Story development is temporarily unavailable. Your sources and previous draft are saved. Try again later.";
// Only known source and screenplay validation feedback may cross the customer boundary.
const customerValidationMessages=new Set([
  "Add your family materials before developing the film.",
  "Add readable source text about a family event or reattach the original photos or PDF pages in My sources. A name alone cannot support a screenplay.",
  "The screenplay could not be matched to its sources and dialogue. Your previous draft is saved.",
  "The story ideas could not be matched to your source material. Your previous draft is saved.",
  "This draft supports 200 sources. Split this archive into related films; no sources were sent or silently omitted.",
  "Add valid source details before developing the film.",
  "Each family source needs a unique reference. Reimport duplicated or invalid sources.",
  "Use up to three selected themes for one film.",
  "Add the ancestor or family at the heart of the film.",
  "This draft exceeds one million characters. Divide the archive into chapters or remove unrelated sources. Nothing was truncated or sent.",
  "Use up to 40 earlier titles of at most 500 characters each. No family material was sent.",
  "This draft has unusually long source descriptions or film details. Shorten these descriptions; no family material was truncated or sent.",
  "Use up to 12 reference photos per story request. Add context notes for other photos.",
  "A photo reference does not match this film's sources.",
  "A reference photo is too large or unreadable. Resize it before retrying.",
  "The cast's evidence references could not be verified. Please develop the screenplay again.",
  "The screenplay has invalid scene references. Please develop it again.",
  "The dramatization ledger is incomplete. Please develop the screenplay again.",
  "The documentary draft included an invented or inferred character. Please retry; it has not replaced your saved draft.",
  "The screenplay must explain its invented or inferred characters before review.",
  "The screenplay must label scenes with reconstructed characters or missing evidence as dramatization before review.",
]);

function customerCapabilities(ready) {
  return {
    story:ready.story===true,
    production:ready.magiclight===true,
    productionProvider:ready.productionProvider === "seedance" ? "seedance" : null,
    billing:ready.billing===true,
    pricing:{currency:"USD",estimate:{status:"unavailable",amountCents:null,reason:"Your film's price will be confirmed before you approve a payment."},chargeReady:false},
    quality:{label:ready.quality?.verified===true?"1080p video with verified playback and native audio":"Video playback, audio duration and visual review are checked before delivery",verified:ready.quality?.verified===true},
  };
}

function customerStory(result,action) {
  const fields=action==="themes"?["themes"]:["logline","selectedThemes","characters","assumptions","scenes"];
  const coverageFields=["totalSources","readSources","textCharacters","photoSources","photosRead","notesOnlySources","warnings"];
  return {
    ...Object.fromEntries(fields.map(key=>[key,result[key]])),
    sourceCoverage:Object.fromEntries(coverageFields.map(key=>[key,result.sourceCoverage?.[key]])),
    ...(action==="plan" && result.speechRevised===true ? {speechRevised:true} : {}),
    generatedBy:"Lineage Theatre",
    generatedAt:result.generatedAt,
  };
}

export function createStudioHandler(overrides={}) {
 const humanCheck=overrides.captcha||captcha;
 // Production customer checkout uses Intuit-hosted invoices. Explicit legacy
 // service injection is retained for isolated tests, never an HTTP option.
 const hosted=overrides.hostedCheckout||(overrides.payments?null:hostedCheckout);
 const generation=overrides.paidFilmGeneration||paidFilmGeneration;
 const generationReview=overrides.paidFilmGenerationReview||paidFilmGenerationReview;
 const dependencies={getSession,readRecord,limitAction,connections,readPricingSettings,generateStory,filmProduction,payments,...overrides};
 const filmPricing=overrides.filmPricing||createFilmPricingService({filmProduction:dependencies.filmProduction,pricingSettings:dependencies.readPricingSettings});
 const queue=overrides.productionQueue||createProductionQueue({film:dependencies.filmProduction,paymentService:dependencies.payments,
   read:dependencies.readRecord,...(overrides.writeRecord?{write:overrides.writeRecord}:{})});
 const preRender=overrides.filmPreRender||createFilmPreRenderService({film:dependencies.filmProduction,read:dependencies.readRecord,
   pricingSettings:dependencies.readPricingSettings,...(overrides.writeRecord?{write:overrides.writeRecord}:{})});
 return async function handler(req,res) {
  if(new URL(req.url,`https://${req.headers.host}`).searchParams.get("local")==="1") return (overrides.localVideoHandler||localVideoHandler)(req,res);
  if(new URL(req.url,`https://${req.headers.host}`).searchParams.get("local")==="ltx") return (overrides.aiVideoHandler||aiVideoHandler)(req,res);
  const {getSession,readRecord,limitAction,connections,readPricingSettings,generateStory,filmProduction,payments}=dependencies;
  let storyRequest=false,productionStartRequest=false;
  try {
    const session=await getSession(req);
    if(!session||session.user.mustChangePassword) return json(res,401,{message:"Sign in and set your password to use the studio."});
    const email=session.user.email;
    const url=new URL(req.url,`https://${req.headers.host}`);
    if(["GET","HEAD"].includes(req.method)&&["generationReview","reviewVideo"].includes(url.searchParams.get("action"))) {
      if(!isOwner(session.user)) return json(res,403,{message:"Only the owner can review this generation result."});
      const preparedId=url.searchParams.get("id"),preview=url.searchParams.get("action")==="reviewVideo",artifactSha256=url.searchParams.get("artifact");
      if([...url.searchParams.keys()].some(key=>!(preview?["action","id","artifact"]:["action","id"]).includes(key))
        ||url.searchParams.getAll("action").length!==1||url.searchParams.getAll("id").length!==1
        ||preview&&(url.searchParams.getAll("artifact").length!==1||typeof artifactSha256!=="string"||!/^[a-f0-9]{64}$/.test(artifactSha256))
        ||typeof preparedId!=="string"||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(preparedId))
        return json(res,400,{message:"Choose the saved film before reviewing its video."});
      if(preview) return generationReview.stream({actor:session.user,preparedId,artifactSha256,req,res});
      if(req.method!=="GET") return json(res,405,{message:"Method not allowed."});
      if(!(await limitAction(`film-generation-review:${email}`,240,3600_000)))
        return json(res,429,{message:"Please wait before refreshing this video review again."});
      return json(res,200,await generationReview.review(session.user,{preparedId}));
    }
    if(["GET","HEAD"].includes(req.method)&&url.searchParams.get("action")==="productionMedia")
      return streamProductionMedia({req,res,email,id:url.searchParams.get("id"),filmProduction,actor:session.user,read:readRecord,
        ...(overrides.getBlob?{getBlob:overrides.getBlob}:{}),download:url.searchParams.get("download")==="1"});
    if(["GET","HEAD"].includes(req.method)&&url.searchParams.get("action")==="productionRepairPreview") {
      if(!isOwner(session.user)) return json(res,403,{message:"Only the owner can review this soundtrack repair."});
      if([...url.searchParams.keys()].some(key=>!["action","id","artifact"].includes(key))
        ||["action","id","artifact"].some(key=>url.searchParams.getAll(key).length!==1))
        return json(res,400,{message:"Choose the exact saved soundtrack preview."});
      return streamSoundtrackRepairPreview({req,res,email,id:url.searchParams.get("id"),artifactSha256:url.searchParams.get("artifact"),
        filmProduction,actor:session.user,read:readRecord,...(overrides.getBlob?{getBlob:overrides.getBlob}:{})});
    }
    if(req.method==="GET") {
      const action=url.searchParams.get("action");
      if(action==="capabilities") return json(res,200,{...customerCapabilities(await connections({pricingSettings:await readPricingSettings(),filmService:filmProduction,
        ...(hosted?{checkoutConfiguration:await hosted.configuration(session.user)}:{})})),
        ...{}});
      if(action==="generationAttempt") {
        if(!isOwner(session.user)) return json(res,403,{message:"Only the owner can use this generation attempt."});
        const preparedId=url.searchParams.get("id");
        if([...url.searchParams.keys()].some(key=>!["action","id"].includes(key))
          ||url.searchParams.getAll("action").length!==1||url.searchParams.getAll("id").length!==1
          ||typeof preparedId!=="string"||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(preparedId))
          return json(res,400,{message:"Choose the saved film plan before checking its generation attempt."});
        if(!(await limitAction(`film-generation-status:${email}`,240,3600_000)))
          return json(res,429,{message:"Please wait before reading this generation attempt again."});
        return json(res,200,await generation.status(session.user,{preparedId}));
      }
      if(action==="checkoutConfiguration") return json(res,200,hosted?await hosted.configuration(session.user):await payments.checkoutConfiguration(session.user));
      if(action==="productionStatus") return json(res,200,await queue.status({email,id:url.searchParams.get("id"),orderId:url.searchParams.get("orderId")}));
      if(action==="manifest") return json(res,200,await filmProduction.manifest({email,id:url.searchParams.get("id")}));
      if(["order","receipt"].includes(action)) {
        const id=url.searchParams.get("id");
        return json(res,200,await (hosted&&await hosted.ownsOrder(id)?hosted:payments)[action](session.user,id));
      }
      if(!["status","media"].includes(action)) return json(res,400,{message:"Unknown studio request."});
      const id=url.searchParams.get("id");
      if(!/^[a-z0-9-]{20,80}$/i.test(id??"")) return json(res,400,{message:"Invalid production reference."});
      const record=await readRecord(`jobs/${digest(email)}/${id}.json`);
      if(!record) return json(res,404,{message:"This production does not belong to your account."});
      return json(res,409,{message:"This is a previous studio production. Downloaded films remain in your library."});
    }
    if(req.method!=="POST") return json(res,405,{message:"Method not allowed."});
    if(!sameOrigin(req)) return json(res,403,{message:"Begin this action inside Lineage Theatre."});
    const body=await readBody(req);
    if (["requestFilmGeneration","replaceFilmGeneration"].includes(body?.action))
      return json(res,410,{message:"This creation method has retired. Paid films now use automatic realistic production."});
    if(body?.action==="approveGeneration") {
      if(!isOwner(session.user)) return json(res,403,{message:"Only the owner can approve this generation result."});
      if(Object.keys(body).some(key=>!["action","preparedId","artifactSha256","consent"].includes(key))
        ||typeof body.preparedId!=="string"||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.preparedId)
        ||typeof body.artifactSha256!=="string"||!/^[a-f0-9]{64}$/.test(body.artifactSha256)||body.consent!==true)
        return json(res,400,{message:"Choose the saved film and confirm the exact video you reviewed."});
      if(!(await limitAction(`film-generation-approve:${email}`,12,3600_000)))
        return json(res,429,{message:"Please wait before requesting another video approval."});
      return json(res,200,await generationReview.approve(session.user,{preparedId:body.preparedId,artifactSha256:body.artifactSha256,consent:true}));
    }
    if(body?.action==="checkFilmGeneration") {
      if(!isOwner(session.user)) return json(res,403,{message:"Only the owner can check this generation attempt."});
      if(Object.keys(body).some(key=>!["action","preparedId"].includes(key))
        ||typeof body.preparedId!=="string"||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.preparedId))
        return json(res,400,{message:"Choose the saved film plan before checking its generation attempt."});
      if(!(await limitAction(`film-generation-check:${email}`,60,3600_000)))
        return json(res,429,{message:"Please wait before checking this generation attempt again."});
      return json(res,200,await generation.check(session.user,{preparedId:body.preparedId}));
    }
    if(body?.action==="price") {
      if(!(await limitAction(`price:${email}`,20,3600_000)))
        return json(res,429,{message:"Please wait before requesting another film price."});
      const {action,...input}=body;
      return json(res,200,await filmPricing.price(session.user,input));
    }
    if(body?.action==="prepareCheckout") {
      if(Object.keys(body).some(key=>key!=="action"))
        return json(res,400,{message:"The payment preparation request is invalid."});
      if(!(await limitAction(`checkout-prepare:${email}`,20,3600_000)))
        return json(res,429,{message:"Please wait before preparing another payment."});
      return json(res,200,hosted?await hosted.configuration(session.user,{allowRefresh:true}):await payments.prepareCheckout(session.user));
    }
    if(body?.action==="checkoutCheck") {
      if(Object.keys(body).some(key=>!["action","quoteId","captchaToken"].includes(key)))
        return json(res,400,{message:"The payment security request is invalid."});
      if(!(await limitAction(`captcha-checkout:${email}`,20,3600_000)))
        return json(res,429,{message:"Please wait before making another payment security request."});
      if(!(hosted?await hosted.configuration(session.user,{allowRefresh:true}):await payments.prepareCheckout(session.user)).available)
        return json(res,503,{message:productionUnavailable,charged:false});
      return json(res,200,await humanCheck.prepareCheckout(email,body.quoteId,body.captchaToken));
    }
    if(body?.action==="checkPayment") {
      if(Object.keys(body).some(key=>!["action","orderId","expectedQuoteId"].includes(key))
        ||typeof body.orderId!=="string"||!/^[a-f0-9]{64}$/.test(body.orderId)
        ||body.expectedQuoteId!==undefined&&(typeof body.expectedQuoteId!=="string"||!/^[a-f0-9]{64}$/.test(body.expectedQuoteId)))
        return json(res,400,{message:"Choose the saved payment before checking its status."});
      if(!(await limitAction(`payment-status:${email}`,60,3600_000)))
        return json(res,429,{message:"Please wait before checking payment status again."});
      return json(res,200,hosted&&await hosted.ownsOrder(body.orderId)
        ?await hosted.check(session.user,{orderId:body.orderId,...(body.expectedQuoteId!==undefined?{expectedQuoteId:body.expectedQuoteId}:{})}):await payments.order(session.user,body.orderId));
    }
    if(body?.action==="prepare") {
      if(body.preparationConsent!==true) return json(res,400,{message:"Allow your screenplay, cast, and production plan to be saved privately before preparing your film."});
      if(!(await limitAction(`prepare:${email}`,30,3600_000))) return json(res,429,{message:"Please wait before preparing another production plan."});
      return json(res,201,await filmProduction.prepare({email,project:body.project,idempotencyKey:body.idempotencyKey,
        preparationConsent:true,engineRoutingVersion:body.engineRoutingVersion,visualReferenceVersion:body.visualReferenceVersion,
        performanceContinuityVersion:body.performanceContinuityVersion}));
    }
    if(body?.action==="startPreRender") {
      productionStartRequest=true;
      if(Object.keys(body).some(key=>!["action","preparedId","productionConsent","acceptedPriceCents"].includes(key)))
        return json(res,400,{message:"Choose the saved film and displayed price before creating it."});
      if(!(await limitAction(`prerender-start:${email}`,20,3600_000)))
        return json(res,429,{message:"Please wait before requesting film creation again."});
      const saved=await preRender.start(session.user,body);
      return json(res,202,{...await queue.status({email,id:body.preparedId}),...saved});
    }
    if(body?.action==="startProduction") {
      productionStartRequest=true;
      if(Object.keys(body).some(key=>!["action","preparedId","orderId","productionConsent"].includes(key))
        ||typeof body.preparedId!=="string"||!/^[A-Za-z0-9_-]{16,100}$/.test(body.preparedId)
        ||typeof body.orderId!=="string"||!/^[a-f0-9]{64}$/.test(body.orderId))
        return json(res,400,{message:"Choose the saved film plan and its payment before starting production."});
      if(body.productionConsent!==true) return json(res,400,{message:"Confirm that you want to produce this saved film plan."});
      if(!(await limitAction(`production-start:${email}`,20,3600_000)))
        return json(res,429,{message:"Please wait before requesting production again. Check the current film status."});
      // A browser order reference grants nothing: the film service validates its
      // saved manifest and trusted payment authorization before any provider work.
      return json(res,202,await queue.enqueue({id:body.preparedId,orderId:body.orderId,actor:session.user}));
    }
    if(["quote","checkout"].includes(body?.action)) {
      if(!(await limitAction(`payment:${email}`,20,3600_000))) return json(res,429,{message:"Please wait before making another payment request. Check an existing order before trying to pay again.",charged:null});
      const {action,checkoutProof,...input}=body;
      if(action==="checkout") await humanCheck.consumeCheckout(email,input.quoteId,checkoutProof);
      return json(res,200,await (hosted||payments)[action](session.user,input));
    }
    if(["themes","plan"].includes(body.action)) {
      storyRequest=true;
      if(body.storyConsent!==true) return json(res,400,{message:"Confirm that Lineage Theatre may use your family materials for AI-assisted story development."});
      requireCinematicProject(body.project);
      if(!(await limitAction(`story:${email}`,20,3600_000))) return json(res,429,{message:"Your hourly story-development limit is reached. Your current draft is saved."});
      return json(res,200,customerStory(await generateStory(body,{claimStoryRevision:()=>limitAction(`story:${email}`,20,3600_000)}),body.action));
    }
    if(body.action==="generate") {
      // Never accept payment or invent a provider job before integration.
      return json(res,503,{code:"PRODUCTION_UNAVAILABLE",message:productionUnavailable,charged:false});
    }
    return json(res,400,{message:"Unknown studio action."});
  } catch(e) {
    if (e instanceof CinematicFilmRequired) return json(res, e.status, {code:e.code,message:e.message});
    if (storyRequest && e?.message===screenplayTimingMessage) return json(res,422,{code:"FILM_SPEECH_TOO_LONG",message:screenplayTimingMessage});
    if (storyRequest && e?.message===revisionLimitMessage) return json(res,429,{message:revisionLimitMessage});
    if(productionStartRequest)console.warn("PRODUCTION_START_UNAVAILABLE",productionAuthorizationDiagnostic(e));
    // A rejected proof says nothing about an earlier request for this order.
    if(e instanceof CaptchaError) return json(res,e.status,{code:e.code,message:e.message,charged:null});
    if(e instanceof FilmProductionError) return json(res,e.status,{code:e.code,message:e.message});
    if(e instanceof FalProductionPlanError) return json(res,e.status,{code:e.code,message:e.message});
    if(e instanceof PaidFilmGenerationError || e instanceof PaidFilmReviewError) return json(res,e.status,{code:e.code,message:e.message});
    if(e instanceof PaymentError) return json(res,e.status,{code:e.code,message:e.message,charged:e.charged});
    return json(res,503,{message:e instanceof Error&&customerValidationMessages.has(e.message)?e.message:storyRequest?storyUnavailable:"The studio could not complete this action. Your saved film is unchanged."});
  }
 };
}

export default createStudioHandler();

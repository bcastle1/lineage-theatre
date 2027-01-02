import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const modelUrl = moduleUrl(compile(await readFile(new URL("../src/studio/model.ts", import.meta.url), "utf8")));
const helperUrl = moduleUrl(compile(await readFile(new URL("../src/studio/film-library.ts", import.meta.url), "utf8")));
const refreshUrl = moduleUrl(compile(await readFile(new URL("../src/studio/library-refresh.ts", import.meta.url), "utf8")));
const contractUrl = moduleUrl(compile(await readFile(new URL("../src/studio/checkout-contract.ts", import.meta.url), "utf8"))
  .replaceAll('"./hosted-invoice-url.mjs"', JSON.stringify(new URL("../src/studio/hosted-invoice-url.mjs", import.meta.url).href)));
const receiptUrl = moduleUrl(compile(await readFile(new URL("../src/studio/payment-receipt.ts", import.meta.url), "utf8"))
  .replaceAll('from "./checkout-contract"', `from "${contractUrl}"`));
const originalReceiptHelperUrl = moduleUrl(compile(await readFile(new URL("../src/studio/original-payment-receipt.ts", import.meta.url), "utf8"))
  .replaceAll('from "./checkout-contract"', `from "${contractUrl}"`));
let originalReceiptSource = compile(await readFile(new URL("../src/studio/OriginalPaymentReceipt.tsx", import.meta.url), "utf8"))
  .replaceAll('from "./model"', `from "${modelUrl}"`)
  .replaceAll('from "./original-payment-receipt"', `from "${originalReceiptHelperUrl}"`)
  .replaceAll('from "./payment-receipt"', `from "${receiptUrl}"`);
for (const name of ["react", "react/jsx-runtime", "lucide-react"]) originalReceiptSource = originalReceiptSource.replaceAll(`from "${name}"`, `from "${pathToFileURL(require.resolve(name)).href}"`);
const originalReceiptUrl = moduleUrl(originalReceiptSource);
const { verifiedOriginalPaymentReceipt } = await import(originalReceiptHelperUrl);
const correctionUrl = moduleUrl(compile(await readFile(new URL("../src/admin/production-correction.ts", import.meta.url), "utf8")));
const { productionCorrectionRequest, verifyProductionCorrection } = await import(correctionUrl);
const generationStatusUrl = moduleUrl("export default function FilmGenerationStatus() { return null; }");
const ltxLibraryUrl = moduleUrl("export default function LtxFilmLibrary() { return null; }");
async function checkoutModule(path, dependencies = {}) {
  let source = compile(await readFile(new URL(`../src/${path}`, import.meta.url), "utf8"));
  for (const [name, url] of Object.entries(dependencies)) {
    for (const quote of ['"', "'"]) source = source.replaceAll(`from ${quote}${name}${quote}`, `from ${JSON.stringify(url)}`);
  }
  return moduleUrl(source);
}
const reactImports = Object.fromEntries(["react", "react/jsx-runtime"].map(name => [name, pathToFileURL(require.resolve(name)).href]));
const preRenderUrl = await checkoutModule("studio/film-prerender.ts");
const savedPurchaseUrl = await checkoutModule("studio/SavedFilmPurchase.tsx", {
  ...reactImports, "./model": modelUrl, "./film-prerender": preRenderUrl,
  "./checkout-payment": await checkoutModule("studio/checkout-payment.ts", { "./checkout-contract": contractUrl }),
  "./payment-window": await checkoutModule("studio/payment-window.ts", { "./checkout-contract": contractUrl }),
  "./saved-film-purchase": await checkoutModule("studio/saved-film-purchase.ts", {
    "./checkout-contract": contractUrl, "./film-prerender": preRenderUrl, "./film-library": helperUrl }),
  "../lib/captcha": await checkoutModule("lib/captcha.ts", { "../studio/model": modelUrl }),
  "../CaptchaNotice": await checkoutModule("CaptchaNotice.tsx", reactImports),
});
const progressHelperUrl = moduleUrl(compile(await readFile(new URL("../src/studio/film-production-progress.ts", import.meta.url), "utf8")));
const fulfillmentUrl = moduleUrl(compile(await readFile(new URL("../src/studio/film-fulfillment.ts", import.meta.url), "utf8"))
  .replaceAll('from "./film-production-progress"', `from "${progressHelperUrl}"`));
const progressSource = compile(await readFile(new URL("../src/studio/FilmProductionProgress.tsx", import.meta.url), "utf8"))
  .replace(/import "\.\/film-production-progress\.css";\s*/g, "")
  .replaceAll('from "./film-production-progress"', `from "${progressHelperUrl}"`)
  .replaceAll('from "react"', `from "${pathToFileURL(require.resolve("react")).href}"`)
  .replaceAll('from "react/jsx-runtime"', `from "${pathToFileURL(require.resolve("react/jsx-runtime")).href}"`);
const progressComponentUrl = moduleUrl(progressSource);
const helpers = await import(helperUrl);
const { newFilm, normalizeFilm } = await import(modelUrl);
const manifest = { filmId: "browser-draft-1", title: "The orchard", targetDurationSeconds: 120,
  screenplay: { scenes: [{ title: "A shared harvest", narration: "A family gathers.", visual: "An orchard at dusk.", dialogue: "Welcome home." }] } };
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function entry(patch = {}) {
  return { kind: "plan", id: "11111111-1111-4111-8111-111111111111", filmId: manifest.filmId, title: manifest.title, durationSeconds: 120,
    createdAt: "2026-09-24T06:00:00.000Z", updatedAt: "2026-09-24T06:00:00.000Z", libraryState: "active", revision: 0,
    production: { status: "prepared", completedShots: 0, shotCount: 12, mediaReady: false, needsAttention: false },
    payments: [{ id: "a".repeat(64), status: "captured", amountCents: 330, refundedCents: 0, currency: "USD", sandbox: false, requiresReview: false, receiptAvailable: true }],
    manifestHash: hash(manifest), ...patch };
}
test("saved versions sharing a browser film stay separate and pagination replaces only the exact version", () => {
  const first = helpers.normalizeLibraryEntry(entry());
  const second = helpers.normalizeLibraryEntry(entry({ id: "22222222-2222-4222-8222-222222222222", manifestHash: "b".repeat(64) }));
  const upload = helpers.normalizeLibraryEntry(entry({ kind: "upload", manifestHash: undefined, payments: [] }));
  assert.equal(helpers.mergeLibraryPages([first], [second, upload]).length, 3);
  assert.equal(helpers.mergeLibraryPages([first, second], [{ ...first, revision: 1 }]).length, 2);
  assert.equal(helpers.mergeLibraryPages([first], [{ ...first, revision: 1 }])[0].revision, 1);
});
test("paid and queued films stay distinct from watchable media", () => {
  const paid = helpers.normalizeLibraryEntry(entry());
  assert.equal(helpers.paymentLabel(paid.payments[0]), "Paid");
  assert.equal(helpers.productionLabel(paid), "Not started");
  assert.equal(paid.mediaUrl, undefined);
  assert.equal(helpers.productionLabel({ ...paid, production: { ...paid.production, status: "queued" } }), "Queued");
  assert.equal(helpers.productionLabel({ ...paid, production: { ...paid.production, status: "completed" } }), "Delivery pending");
  assert.equal(helpers.paymentLabel({ ...paid.payments[0], status: "awaiting-payment", receiptAvailable: false }), "Payment pending");
  assert.equal(helpers.paymentLabel({ ...paid.payments[0], requiresReview: true }), "Payment needs review");
});
test("retired tests keep the paid amount and receipt without progress, resumption or a playback promise", async () => {
  const { LibraryFilmStatus } = await libraryComponents();
  const saved = entry({ libraryState: "trash", production: { ...entry().production, status: "retired" } });
  const value = helpers.normalizeLibraryEntry(saved);
  assert.equal(helpers.libraryGenerationOrder(value), null);
  assert.equal(helpers.libraryRefreshDelay([value]), 60_000);
  assert.equal(helpers.libraryCanWatch(value), false);
  const html = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: value, productionAvailable: true, generationAttemptAllowed: true }));
  assert.match(html, /Test order retired/);
  assert.match(html, /Paid.*3\.30/);
  assert.match(html, /Download original payment receipt/);
  assert.doesNotMatch(html, /see progress|start|resume|production needs|attempt|watch|retry|progressbar/i);
  assert.throws(() => helpers.normalizeLibraryEntry({ ...saved, kind: "upload" }));
  assert.throws(() => helpers.normalizeLibraryEntry({ ...saved, production: { ...saved.production, needsAttention: true } }));
});

test("watch and download require exact same-origin paths bound to the ready version", () => {
  const ready = entry({ production: { status: "completed", completedShots: 12, shotCount: 12, mediaReady: true, needsAttention: false } });
  ready.mediaUrl = helpers.libraryMediaUrl(ready); ready.downloadUrl = helpers.libraryMediaUrl(ready, true);
  assert.equal(helpers.productionLabel(helpers.normalizeLibraryEntry(ready)), "Ready to watch");
  for (const patch of [{ mediaUrl: "https://cdn.example/film.mp4" }, { mediaUrl: ready.mediaUrl + "&owner=other@example.test" },
    { downloadUrl: ready.mediaUrl }, { mediaUrl: ready.mediaUrl.replace(ready.id, "22222222-2222-4222-8222-222222222222") },
    { production: { ...ready.production, status: "queued" } }, { production: { ...ready.production, mediaReady: false } }]) {
    assert.throws(() => helpers.normalizeLibraryEntry({ ...ready, ...patch }));
  }
  const upload = entry({ kind: "upload", payments: [], manifestHash: undefined, production: { status: "prepared", completedShots: 0, shotCount: 0, mediaReady: false, needsAttention: false } });
  assert.equal(helpers.normalizeLibraryEntry(upload).production.mediaReady, false);
});
function lockedFilm() {
  const value = entry({ payments: [] });
  value.production = { status: 'completed', completedShots: 12, shotCount: 12, mediaReady: false, needsAttention: false,
    deliveryFlow: 'render-before-payment-v1', artifactReady: true, paymentLocked: true, purchaseReady: true,
    price: { amountCents: 330, currency: 'USD', preparedId: value.id, manifestHash: value.manifestHash } };
  return value;
}
test('a finished unpaid film stays locked with an exact frozen price and no playback URLs', () => {
  const value = lockedFilm(), saved = helpers.normalizeLibraryEntry(value);
  assert.equal(helpers.productionLabel(saved), 'Ready to purchase');
  assert.equal(helpers.libraryCanWatch(saved), false);
  assert.equal(saved.mediaUrl, undefined); assert.equal(saved.downloadUrl, undefined);
  assert.deepEqual(saved.production.price, value.production.price);
  for (const mutate of [v => { v.mediaUrl = helpers.libraryMediaUrl(v); }, v => { v.downloadUrl = helpers.libraryMediaUrl(v, true); },
    v => { v.production.mediaReady = true; }, v => { v.production.artifactReady = false; }, v => { v.production.needsAttention = true; },
    v => { v.production.price.preparedId = 'another-film'; }, v => { v.production.price.manifestHash = 'b'.repeat(64); },
    v => { v.production.price.amountCents = 0; }, v => { v.production.price.currency = 'CAD'; }]) {
    const changed = lockedFilm(); mutate(changed); assert.throws(() => helpers.normalizeLibraryEntry(changed));
  }
});
test('verified payment unlocks the same finished film without changing its identity or price', () => {
  const before = lockedFilm(), after = structuredClone(before);
  after.payments = entry().payments;
  Object.assign(after.production, { paymentLocked: false, purchaseReady: false, mediaReady: true });
  after.mediaUrl = helpers.libraryMediaUrl(after); after.downloadUrl = helpers.libraryMediaUrl(after, true);
  const saved = helpers.normalizeLibraryEntry(after);
  assert.equal(helpers.libraryCanWatch(saved), true);
  assert.equal(saved.id, before.id); assert.equal(saved.manifestHash, before.manifestHash);
  assert.deepEqual(saved.production.price, before.production.price);
  assert.equal(helpers.productionLabel(saved), 'Ready to watch');
  assert.throws(() => helpers.normalizeLibraryEntry({ ...after, production: { ...after.production, artifactReady: false } }));
});
test("filtered pages retain their cursor and reject mixed states or duplicate identities", () => {
  assert.deepEqual(helpers.normalizeLibraryPage({ entries: [], cursor: "continue-to-uploads" }, "active"), { entries: [], cursor: "continue-to-uploads" });
  assert.throws(() => helpers.normalizeLibraryPage({ entries: [entry({ libraryState: "trash" })] }, "active"));
  assert.throws(() => helpers.normalizeLibraryPage({ entries: [entry(), entry()] }, "active"));
});
test("saved plan review verifies immutable version and content before showing screenplay", async () => {
  const expected = helpers.normalizeLibraryEntry(entry());
  const response = { entry: entry(), manifest: { id: expected.id, manifestHash: expected.manifestHash, manifest } };
  const result = await helpers.verifyLibraryDetail(response, expected);
  assert.equal(result.scenes[0].narration, manifest.screenplay.scenes[0].narration);
  await assert.rejects(() => helpers.verifyLibraryDetail({ ...response, entry: entry({ id: "22222222-2222-4222-8222-222222222222" }) }, expected));
  await assert.rejects(() => helpers.verifyLibraryDetail({ ...response, manifest: { ...response.manifest, manifest: { ...manifest, title: "Changed after payment" } } }, expected));
  await assert.rejects(() => helpers.verifyLibraryDetail({ ...response, manifest: { ...response.manifest, id: "another-version" } }, expected));
});

test("film status links identify one immutable plan with no query or URL ambiguity", () => {
  const id = entry().id, link = helpers.libraryFilmLink(id);
  assert.equal(link, `#library?film=${id}`);
  assert.deepEqual(helpers.parseLibraryFilmLink(link), { kind: "plan", id });
  assert.throws(() => helpers.libraryFilmLink("browser-draft-1"));
  for (const invalid of ["#library", `#library?film=${id}&film=${id}`, `#library?film=${id}&kind=upload`,
    `#library?film=${id}%20`, `#library?film=${id}#other`, `https://example.test/${link}`, "#library?film=../../private", `#library?film=${id}\n`]) {
    assert.equal(helpers.parseLibraryFilmLink(invalid), null, invalid);
  }
});

test("a linked paid film loads directly even when it is not on the first library page", async () => {
  const expected = helpers.normalizeLibraryEntry(entry()), requests = [];
  const response = { entry: entry(), manifest: { id: expected.id, manifestHash: expected.manifestHash, manifest } };
  const detail = await helpers.loadLibraryLinkedFilm(helpers.libraryFilmLink(expected.id), async path => { requests.push(path); return response; });
  assert.deepEqual(requests, [`/api/library?action=detail&kind=plan&id=${expected.id}`]);
  assert.equal(detail.entry.id, expected.id);
  assert.equal(detail.scenes[0].narration, manifest.screenplay.scenes[0].narration);
  assert.equal(detail.entry.payments[0].status, "captured");
  assert.equal(helpers.libraryCanWatch(detail.entry), false, "A paid saved plan is not a produced video.");
});

test("invalid, denied, missing or mismatched film links never open a substitute film", async () => {
  const expected = entry(), other = "22222222-2222-4222-8222-222222222222", requests = [];
  await assert.rejects(() => helpers.loadLibraryLinkedFilm("#library?film=invalid", async path => { requests.push(path); }));
  assert.deepEqual(requests, []);
  for (const response of [null, { entry: entry({ id: other }) }, { entry: entry({ kind: "upload", manifestHash: undefined }) },
    { entry: expected, manifest: { id: expected.id, manifestHash: expected.manifestHash, manifest: { ...manifest, title: "Substituted story" } } }]) {
    await assert.rejects(() => helpers.loadLibraryLinkedFilm(helpers.libraryFilmLink(expected.id), async path => { requests.push(path); return response; }));
  }
  let deniedRequests = 0;
  await assert.rejects(() => helpers.loadLibraryLinkedFilm(helpers.libraryFilmLink(expected.id), async () => { deniedRequests++; throw new Error("Not found or access denied"); }), /Not found or access denied/);
  assert.equal(deniedRequests, 1, "Denied links must not fall back to a list or another film.");
  assert.ok(requests.every(path => path === `/api/library?action=detail&kind=plan&id=${expected.id}`));
});
test("organization requests contain only version identity and revision, with verified readback", () => {
  const previous = helpers.normalizeLibraryEntry(entry());
  assert.deepEqual(helpers.libraryActionRequest(previous, "trash"), { action: "trash", kind: "plan", id: previous.id, expectedRevision: 0 });
  const changed = { entry: entry({ libraryState: "trash", revision: 1 }) };
  assert.equal(helpers.normalizeLibraryAction(changed, previous, "trash").libraryState, "trash");
  assert.throws(() => helpers.normalizeLibraryAction({ entry: entry({ libraryState: "trash" }) }, previous, "trash"));
  assert.throws(() => helpers.normalizeLibraryAction(changed, previous, "archive"));
  assert.throws(() => helpers.libraryActionRequest(previous, "delete"));
});
test("local trash and restore preserve source, payment, output, and draft identity", () => {
  const original = { ...newFilm(), title: "Local version", script: "Unsaved draft text", sources: [{ id: "source-1", name: "Letter", type: "text/plain", size: 20 }], outputId: "existing-video" };
  const trashed = { ...original, ...helpers.localLibraryPatch("trash") };
  assert.equal(helpers.localLibraryState(trashed), "trash");
  assert.equal(trashed.id, original.id); assert.equal(trashed.script, original.script); assert.deepEqual(trashed.sources, original.sources);
  const restored = normalizeFilm({ ...trashed, ...helpers.localLibraryPatch("restore") });
  assert.equal(helpers.localLibraryState(restored), "active"); assert.equal(restored.outputId, original.outputId);
});
test("signed-in landing is the library while administration deep links retain role checks", () => {
  for (const role of ["customer", "admin", "owner"]) assert.equal(helpers.initialWorkspaceView("", role), "library");
  assert.equal(helpers.initialWorkspaceView("#admin/payments", "owner"), "admin");
  assert.equal(helpers.initialWorkspaceView("#admin/payments", "customer"), "library");
  assert.equal(helpers.initialWorkspaceView("#create", "customer"), "create");
});
async function libraryComponents() {
  let source = compile(await readFile(new URL("../src/studio/FilmLibrary.tsx", import.meta.url), "utf8"));
  source = source.replace(/import "\.\/film-library\.css";\s*/g, "");
  for (const name of ["react", "react/jsx-runtime", "lucide-react"]) source = source.replaceAll(`from "${name}"`, `from "${pathToFileURL(require.resolve(name)).href}"`);
  source = source.replaceAll('from "./model"', `from "${modelUrl}"`).replaceAll('from "./film-library"', `from "${helperUrl}"`);
  source = source.replaceAll('from "./film-fulfillment"', `from "${fulfillmentUrl}"`).replaceAll('from "./FilmGenerationStatus"', `from "${generationStatusUrl}"`);
  source = source.replaceAll('from "./FilmProductionProgress"', `from "${progressComponentUrl}"`);
  source = source.replaceAll('from "./LtxFilmLibrary"', `from "${ltxLibraryUrl}"`);
  source = source.replaceAll('from "./OriginalPaymentReceipt"', `from "${originalReceiptUrl}"`);
  source = source.replaceAll('from "./SavedFilmPurchase"', `from "${savedPurchaseUrl}"`);
  source = source.replaceAll('from "./library-refresh"', `from "${refreshUrl}"`);
  return import(moduleUrl(source));
}

test("library renders accessible navigation, a primary creation action and honest browser draft scope", async () => {
  const { default: FilmLibrary } = await libraryComponents();
  const html = renderToStaticMarkup(React.createElement(FilmLibrary, { projects: [{ ...newFilm(), title: "A browser-only draft" }], disabled: false,
    onCreate() {}, onOpenDraft() {}, onLocalAction() {}, onBusyChange() {}, async onCreateVersion() {} }));
  assert.match(html, /<h1>Your film library<\/h1>/);
  assert.match(html, /aria-label="Film library views"/);
  assert.match(html, /aria-current="page"/);
  assert.match(html, /Create film<\/button>/);
  assert.match(html, /A browser-only draft/); assert.match(html, /Saved in this browser/);
  assert.doesNotMatch(html, /MagicLight|QuickBooks|Vercel|api key/i);
  assert.doesNotMatch(html, />Watch film<|>Download film</);
  assert.doesNotMatch(html, /Create new version/);
});

test("paid saved plan status confirms payment without claiming a completed video", async () => {
  const { LibraryFilmStatus } = await libraryComponents();
  const html = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: helpers.normalizeLibraryEntry(entry()), productionAvailable: false }));
  assert.match(html, /Paid · \$3\.30/);
  assert.match(html, /Production has not started/);
  assert.match(html, /Payment is confirmed/);
  assert.match(html, /Your paid version is saved/);
  assert.match(html, /Get help with your film/);
  assert.match(html, /Delivery estimate unavailable/);
  assert.match(html, /Production progress/);
  assert.match(html, /<span>0%<\/span>/);
  assert.match(html, /production is currently unavailable/);
  assert.doesNotMatch(html, /Production complete|video is complete|>Watch film<|>Download film<|MagicLight|QuickBooks/i);
  const unknown = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: helpers.normalizeLibraryEntry(entry()) }));
  assert.doesNotMatch(unknown, /Film creation is currently unavailable/);
});
test('finished locked library status offers purchase without claiming payment or playback', async () => {
  const { LibraryFilmStatus } = await libraryComponents();
  const value = helpers.normalizeLibraryEntry(lockedFilm());
  const html = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: value, productionAvailable: true }));
  assert.match(html, /Ready to purchase/); assert.match(html, /Payment unlocks this film/);
  assert.match(html, /finished video is verified and saved privately/);
  const production = { ...value.production, status: 'processing', artifactReady: false, purchaseReady: false };
  assert.equal(helpers.libraryRefreshDelay([{ ...value, production }]), 3000);
  const asOf = new Date().toISOString();
  const activeFilm = { ...value, production: { ...production, needsAttention: false, progress: { version: 1, stage: 'creating',
    percent: 61, basis: 'confirmed-work', timing: 'learning', asOf, observedAt: asOf, completedScenes: 3, totalScenes: 4, estimate: null } } };
  const duringRecovery = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: activeFilm, productionAvailable: true }));
  assert.match(duringRecovery, /61%/);
  assert.doesNotMatch(duringRecovery, /Paused|Needs attention|replacement|shots complete/i);
  const hold = { ...activeFilm, production: { ...activeFilm.production, needsAttention: true,
    progress: { ...activeFilm.production.progress, stage: 'attention', timing: 'paused', percent: 90 } } };
  const held = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: hold, productionAvailable: true }));
  assert.match(held, /90%/);
  assert.match(held, /Awaiting studio review/);
  assert.doesNotMatch(held, />Paused<|Ready to watch|>100%<|shots complete/i);
  assert.doesNotMatch(html, /Ready to watch|Payment is confirmed|Your payment covers|>Watch film<|>Download film<|<video/);
  const review = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: { ...value, payments: entry().payments } }));
  assert.match(review, /Ready to purchase/);
  assert.doesNotMatch(review, /Ready to watch|Your payment covers/);
});

test('the ready account card presents the exact pay button above progress; the attached detail points to the same checkout', async () => {
  const { LibraryFilmStatus } = await libraryComponents();
  const film = lockedFilm(); film.production.price.amountCents = 5760;
  const value = helpers.normalizeLibraryEntry(film), checkoutId = `library-checkout-${value.id}`;
  const card = React.createElement(LibraryFilmStatus, { entry: value });
  const attached = React.createElement(LibraryFilmStatus, { entry: value, checkoutOnCard: true });
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, card, attached));
  assert.equal(html.split("Pay $57.60 to unlock film").length - 1, 1);
  assert.equal(html.split('aria-label="Unlock this finished film"').length - 1, 1);
  assert.equal(html.split(`id="${checkoutId}"`).length - 1, 1);
  assert.match(html, new RegExp(`aria-controls="${checkoutId}"[^>]*>Go to payment</button>`));
  const button = html.indexOf("Pay $57.60 to unlock film"), progress = html.indexOf("<progress");
  assert.ok(progress > button);
  assert.doesNotMatch(html, /Open secure payment page|I accept these terms|quickbooks\.intuit\.com|<video/i);
});

test('paid and unfinished cards have no new checkout, while an existing order opens only its own payment', async () => {
  const { LibraryFilmStatus } = await libraryComponents();
  const render = value => renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: helpers.normalizeLibraryEntry(value) }));
  const paid = lockedFilm();
  paid.payments = entry().payments;
  Object.assign(paid.production, { paymentLocked: false, purchaseReady: false, mediaReady: true });
  paid.mediaUrl = helpers.libraryMediaUrl(paid); paid.downloadUrl = helpers.libraryMediaUrl(paid, true);
  const unfinished = lockedFilm();
  Object.assign(unfinished.production, { status: 'processing', purchaseReady: false, artifactReady: false, completedShots: 2 });
  for (const value of [paid, unfinished]) assert.doesNotMatch(render(value), /Pay \$|Unlock this finished film|View existing payment|Open secure payment page/);
  const existing = lockedFilm();
  existing.payments = [{ ...entry().payments[0], status: "awaiting-payment", receiptAvailable: false }];
  const saved = render(existing);
  assert.equal(helpers.libraryRefreshDelay([helpers.normalizeLibraryEntry(existing)]), 3000);
  assert.match(saved, /100%/);
  assert.match(saved, /As soon as payment is confirmed/);
  assert.doesNotMatch(saved, /Ready to purchase|Complete payment to unlock|Ready to watch/);
  assert.match(saved, new RegExp(`href="#paid-film\\?order=${existing.payments[0].id}">View existing payment</a>`));
  assert.doesNotMatch(saved, /Pay \$|Open secure payment page/);
  existing.payments.push({ ...existing.payments[0], id: "b".repeat(64) });
  const ambiguous = render(existing);
  assert.match(ambiguous, /multiple payment records/); assert.doesNotMatch(ambiguous, /Pay \$|View existing payment/);
});

const coverage = () => ({ kind: "original-payment", correctionId: "c".repeat(64), orderId: "a".repeat(64),
  originalPreparedId: "22222222-2222-4222-8222-222222222222", amountCents: 330, currency: "USD", receiptAvailable: true, customerChargeCents: 0 });
test("correction coverage preserves original payment identity without creating a new paid order", async () => {
  const { LibraryFilmStatus } = await libraryComponents();
  const value = helpers.normalizeLibraryEntry(entry({ payments: [], coverage: coverage(),
    production: { status: "processing", completedShots: 2, shotCount: 12, mediaReady: false, needsAttention: false } }));
  assert.deepEqual(value.payments, []);
  assert.deepEqual(value.coverage, coverage());
  assert.equal(helpers.libraryGenerationOrder(value), null);
  assert.equal(helpers.libraryCanWatch(value), false);
  const html = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: value, productionAvailable: true }));
  assert.match(html, /Covered by original payment/);
  assert.match(html, /no additional charge/);
  assert.match(html, /Download original payment receipt/);
  assert.match(html, new RegExp(`href="#library\\?film=${coverage().originalPreparedId}"`));
  assert.match(html, /2 of 12 shots complete/);
  assert.match(html, /<span>22%<\/span>/);
  assert.doesNotMatch(html, /No payment recorded|Paid ·|Production complete|video is complete/);
});
test("malformed or unrelated correction coverage is not shown as authorized payment coverage", () => {
  for (const change of [{ kind: "free" }, { correctionId: "bad" }, { orderId: "bad" }, { originalPreparedId: entry().id },
    { originalPreparedId: "not-a-plan" }, { amountCents: 0 }, { amountCents: 100_000_001 }, { currency: "CAD" },
    { receiptAvailable: false }, { customerChargeCents: 1 }])
    assert.throws(() => helpers.normalizeLibraryEntry(entry({ payments: [], coverage: { ...coverage(), ...change } })));
  assert.throws(() => helpers.normalizeLibraryEntry(entry({ kind: "upload", payments: [], manifestHash: undefined, coverage: coverage() })));
});
test("only the exact corrected browser draft is redirected from editing to its covered film status", () => {
  const saved = helpers.normalizeLibraryEntry(entry({ payments: [], coverage: coverage() }));
  const draft = { ...newFilm(), id: saved.filmId, productionPreparation: { id: saved.id, manifestHash: saved.manifestHash } };
  assert.equal(helpers.libraryCoveredDraft([saved], draft), saved);
  assert.equal(helpers.libraryFilmLink(helpers.libraryCoveredDraft([saved], draft).id), `#library?film=${saved.id}`);
  for (const changed of [{ ...draft, id: "another-draft" }, { ...draft, productionPreparation: undefined },
    { ...draft, productionPreparation: { ...draft.productionPreparation, id: coverage().originalPreparedId } },
    { ...draft, productionPreparation: { ...draft.productionPreparation, manifestHash: "d".repeat(64) } }])
    assert.equal(helpers.libraryCoveredDraft([saved], changed), null);
  assert.equal(helpers.libraryCoveredDraft([{ ...saved, coverage: undefined }], draft), null);
});
test("a correction downloads only the original production payment receipt and preserves its recorded amount", () => {
  const receipt = { receiptId: coverage().orderId, filmTitle: "The original paid version", currency: "USD", amountCents: 330,
    refundedCents: 0, capturedAt: "2026-10-20T12:00:00Z", status: "captured", sandbox: false,
    transactionId: "original-payment-1", confirmationSource: "quickbooks-accounting" };
  assert.equal(verifiedOriginalPaymentReceipt(receipt, coverage()).amountCents, 330);
  assert.equal(verifiedOriginalPaymentReceipt(receipt, coverage()).filmTitle, "The original paid version");
  for (const change of [{ receiptId: coverage().correctionId }, { amountCents: 1980 }, { sandbox: true }, { currency: "CAD" }])
    assert.throws(() => verifiedOriginalPaymentReceipt({ ...receipt, ...change }, coverage()));
});
test("owner correction request requires exact references, explicit approval and the approved production budget", () => {
  const input = { originalOrderId: "a".repeat(64), preparedId: entry().id, manifestHash: entry().manifestHash,
    budget: "19.80", reason: "Correct the original film using Kling.", confirmed: true };
  const request = productionCorrectionRequest(input);
  assert.deepEqual(request, { action: "createProductionCorrection", originalOrderId: input.originalOrderId,
    preparedId: input.preparedId, manifestHash: input.manifestHash, maximumCostCents: 1980, reason: input.reason, confirmed: true });
  for (const change of [{ originalOrderId: "short" }, { preparedId: "draft" }, { manifestHash: "bad" }, { budget: "19.81" },
    { budget: "0" }, { budget: "-1" }, { budget: "1e1" }, { budget: "1.999" }, { reason: "short" }, { reason: "a".repeat(501) }, { confirmed: false }])
    assert.throws(() => productionCorrectionRequest({ ...input, ...change }));
  const correction = { correctionId: "c".repeat(64), originalOrderId: input.originalOrderId, preparedId: input.preparedId,
    manifestHash: input.manifestHash, maximumCostCents: 1980, status: "authorized", customerChargeCents: 0 };
  assert.deepEqual(verifyProductionCorrection({ correction }, request), correction);
  for (const change of [{ originalOrderId: "b".repeat(64) }, { preparedId: coverage().originalPreparedId }, { manifestHash: "b".repeat(64) },
    { maximumCostCents: 1981 }, { status: "pending" }, { customerChargeCents: 1 }, { correctionId: "bad" }])
    assert.throws(() => verifyProductionCorrection({ correction: { ...correction, ...change } }, request));
});
test("owner correction form exposes exact references and budget with approval initially unchecked", async () => {
  let source = compile(await readFile(new URL("../src/admin/ProductionCorrection.tsx", import.meta.url), "utf8"))
    .replaceAll('from "../studio/model"', `from "${modelUrl}"`)
    .replaceAll('from "../studio/film-library"', `from "${helperUrl}"`)
    .replaceAll('from "./production-correction"', `from "${correctionUrl}"`);
  for (const name of ["react", "react/jsx-runtime"]) source = source.replaceAll(`from "${name}"`, `from "${pathToFileURL(require.resolve(name)).href}"`);
  const { default: Panel } = await import(moduleUrl(source));
  const html = renderToStaticMarkup(React.createElement(Panel, { disabled: false, actionLock: { current: false }, onBusyChange() {} }));
  for (const label of ["Produce corrected version using original payment", "Original order reference", "Corrected saved plan ID",
    "Corrected plan manifest hash", "Maximum production cost", "No new customer invoice", "Authorize corrected film"]) assert.ok(html.includes(label));
  assert.match(html, /max="19\.80"/);
  assert.match(html, /<button[^>]*disabled=""/);
  assert.doesNotMatch(html, /checked=""/);
  const adminSource = await readFile(new URL("../src/admin/Admin.tsx", import.meta.url), "utf8");
  assert.match(adminSource, /\{isOwner && <ProductionCorrectionPanel/);
});

test("customer library keeps operator controls private even for the signed-in owner", async () => {
  const { LibraryFilmStatus } = await libraryComponents();
  const value = helpers.normalizeLibraryEntry(entry());
  assert.equal(helpers.libraryGenerationOrder(value).id, value.payments[0].id);
  for (const patch of [{ sandbox: true }, { requiresReview: true }, { refundedCents: 1 }, { receiptAvailable: false },
    { status: "awaiting-payment" }, { status: "uncertain" }, { status: "refunded" }]) {
    assert.equal(helpers.libraryGenerationOrder({ ...value, payments: [{ ...value.payments[0], ...patch }] }), null);
  }
  assert.equal(helpers.libraryGenerationOrder({ ...value, kind: "upload" }), null);
  assert.equal(helpers.libraryGenerationOrder({ ...value, payments: [value.payments[0], { ...value.payments[0], id: "b".repeat(64) }] }), null);
  const html = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: value, productionAvailable: false, generationAttemptAllowed: true }));
  assert.match(html, /Estimated delivery/);
  assert.doesNotMatch(html, /MagicLight|provider|credits|replacement|Start film generation/i);
});

test("only verified playable delivery receives a ready-to-watch status", async () => {
  const { LibraryFilmStatus } = await libraryComponents();
  const value = entry({ production: { status: "completed", completedShots: 12, shotCount: 12, mediaReady: true, needsAttention: false } });
  value.mediaUrl = helpers.libraryMediaUrl(value); value.downloadUrl = helpers.libraryMediaUrl(value, true);
  const ready = helpers.normalizeLibraryEntry(value);
  assert.equal(helpers.libraryCanWatch(ready), true);
  const html = renderToStaticMarkup(React.createElement(LibraryFilmStatus, { entry: ready, productionAvailable: false }));
  assert.match(html, /Ready to watch/);
  assert.match(html, /Your video is complete and ready to watch or download/);
  assert.doesNotMatch(html, /Film creation is currently unavailable|has not been created/);
  for (const patch of [{ downloadUrl: undefined }, { mediaUrl: "https://example.test/wrong.mp4" },
    { production: { ...ready.production, status: "prepared" } }, { production: { ...ready.production, mediaReady: false } }]) {
    assert.equal(helpers.libraryCanWatch({ ...ready, ...patch }), false);
  }
});

test("new-version action is limited to a saved plan with its verified manifest", async () => {
  const { SavedPlanVersionAction } = await libraryComponents();
  let calls = 0;
  const onCreateVersion = async () => { calls++; };
  for (const detail of [{ entry: entry() }, { entry: entry({ kind: "upload" }), manifest }]) {
    assert.equal(renderToStaticMarkup(React.createElement(SavedPlanVersionAction, { detail, disabled: false, onCreateVersion })), "");
  }
  const detail = { entry: entry(), manifest, sourceNames: ["A family letter.doc", "<img src=x onerror=alert(1)>.jpg"] };
  const html = renderToStaticMarkup(React.createElement(SavedPlanVersionAction, { detail, disabled: false, onCreateVersion }));
  assert.match(html, /Create new version<\/button>/);
  assert.match(html, /saved screenplay as its source/);
  assert.match(html, /Original uploads are not copied/);
  assert.match(html, /original payment stays with this saved plan/);
  assert.match(html, /choose its running time/);
  assert.match(html, /Original source filenames \(2\)/);
  assert.match(html, /A family letter.doc/);
  assert.match(html, /Add the original files separately/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;\.jpg/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.equal(calls, 0, "Displaying the action must not create a draft or accept any consent.");
  const corrected = renderToStaticMarkup(React.createElement(SavedPlanVersionAction, { detail: { ...detail, entry: { ...detail.entry, coverage: coverage() } }, disabled: false, onCreateVersion }));
  assert.match(corrected, /original payment remains with the original paid film/);
  assert.match(corrected, /coverage does not transfer to a new draft/);
});

test("new-version action respects the shared busy state and dispatches only the selected immutable entry", async () => {
  const { SavedPlanVersionAction } = await libraryComponents();
  const detail = { entry: entry(), manifest }, before = structuredClone(detail), calls = [];
  const onCreateVersion = async value => { calls.push(value); };
  const disabled = renderToStaticMarkup(React.createElement(SavedPlanVersionAction, { detail, disabled: true, onCreateVersion }));
  assert.match(disabled, /<button[^>]*type="button"[^>]*disabled=""/);
  const element = SavedPlanVersionAction({ detail, disabled: false, onCreateVersion });
  const button = React.Children.toArray(element.props.children).find(child => child.type === "button");
  button.props.onClick();
  assert.deepEqual(calls, [detail.entry]);
  assert.deepEqual(detail, before);
});

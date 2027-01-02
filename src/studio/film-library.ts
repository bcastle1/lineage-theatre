import type { Film, User } from "./model";

export type LibraryView = "active" | "archived" | "trash";
export type LibraryAction = "archive" | "trash" | "restore";
export type LibraryPayment = {
  id: string; status: string; amountCents: number; currency: "USD"; refundedCents: number;
  sandbox: boolean; requiresReview: boolean; receiptAvailable: boolean;
};
export type LibraryCoverage = {
  kind: "original-payment"; correctionId: string; orderId: string; originalPreparedId: string;
  amountCents: number; currency: "USD"; receiptAvailable: true; customerChargeCents: 0;
};
export type LibraryEntry = {
  kind: "plan" | "upload"; id: string; filmId: string; title: string; durationSeconds: number;
  createdAt: string; updatedAt: string; libraryState: LibraryView; revision: number;
  production: { status: string; completedShots: number; shotCount: number; mediaReady: boolean; needsAttention: boolean; workerReady?: boolean; message?: string; progress?: unknown;
    deliveryFlow?: 'render-before-payment-v1'; artifactReady?: boolean; paymentLocked?: boolean; purchaseReady?: boolean;
    price?: {amountCents:number;currency:'USD';preparedId:string;manifestHash:string} };
  payments: LibraryPayment[]; coverage?: LibraryCoverage; manifestHash?: string; mediaUrl?: string; downloadUrl?: string; origin?: "studio-delivery";
};
export type LibraryPage = { entries: LibraryEntry[]; cursor?: string };
export type LibraryScene = { title: string; narration: string; visual: string; dialogue: string };
export type LibraryDetail = { entry: LibraryEntry; scenes?: LibraryScene[]; sourceNames?: string[]; manifest?: Record<string, unknown> };
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = (value: unknown, max = 500): value is string => typeof value === "string" && value.length <= max;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const date = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const states: LibraryView[] = ["active", "archived", "trash"];
const productionStates = ["prepared", "queued", "submitting", "processing", "uncertain", "failed", "completed", "uploaded", "retired"];
const paymentStates = ["submitting", "awaiting-payment", "captured", "declined", "uncertain", "refund-pending", "partially-refunded", "refunded"];
const invalid = () => new Error("Your saved film information could not be verified. Refresh the library before continuing.");
export const libraryKey = (entry: Pick<LibraryEntry, "kind" | "id">) => `${entry.kind}:${entry.id}`;
export function libraryFilmLink(preparedId: string): string {
  if (!uuid(preparedId)) throw invalid();
  return `#library?film=${preparedId}`;
}
export function parseLibraryFilmLink(hash: string): { kind: "plan"; id: string } | null {
  const match = /^#library\?film=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(hash);
  return match ? { kind: "plan", id: match[1] } : null;
}
export function libraryMediaUrl(entry: Pick<LibraryEntry, "kind" | "id">, download = false): string {
  return `/api/${entry.kind === "plan" ? "studio?action=productionMedia" : "archive?action=media"}&id=${encodeURIComponent(entry.id)}${download ? "&download=1" : ""}`;
}
export function libraryCanWatch(entry: LibraryEntry): boolean {
  return !entry.production.paymentLocked && entry.production.mediaReady && ["completed", "uploaded"].includes(entry.production.status)
    && entry.mediaUrl === libraryMediaUrl(entry) && entry.downloadUrl === libraryMediaUrl(entry, true);
}
export function libraryGenerationOrder(entry: LibraryEntry): LibraryPayment | null {
  if (entry.kind !== "plan" || !entry.manifestHash || entry.production.status === "retired" || libraryCanWatch(entry)) return null;
  const paid = entry.payments.filter(payment => payment.status === "captured" && !payment.sandbox && !payment.requiresReview
    && payment.refundedCents === 0 && payment.receiptAvailable);
  return paid.length === 1 ? paid[0] : null;
}
export function libraryCoveredDraft(entries: LibraryEntry[], film: Film): LibraryEntry | null {
  const prepared = film.productionPreparation;
  if (!prepared) return null;
  return entries.find(entry => entry.kind === "plan" && entry.coverage && entry.filmId === film.id
    && entry.id === prepared.id && entry.manifestHash === prepared.manifestHash) || null;
}
export function normalizeLibraryEntry(value: unknown): LibraryEntry {
  if (!object(value) || !["plan", "upload"].includes(String(value.kind)) || !uuid(value.id)
    || !text(value.filmId, 100) || !value.filmId || !text(value.title, 300)
    || !Number.isFinite(value.durationSeconds) || Number(value.durationSeconds) < 0 || Number(value.durationSeconds) > 14400
    || !date(value.createdAt) || !date(value.updatedAt) || !states.includes(value.libraryState as LibraryView) || !count(value.revision)
    || !object(value.production) || !productionStates.includes(String(value.production.status))
    || value.production.status === "retired" && (value.kind !== "plan" || value.production.mediaReady || value.production.needsAttention
      || value.production.completedShots !== 0 || value.production.deliveryFlow !== undefined || value.coverage !== undefined)
    || !count(value.production.completedShots) || !count(value.production.shotCount)
    || value.production.completedShots > value.production.shotCount
    || typeof value.production.mediaReady !== "boolean" || typeof value.production.needsAttention !== "boolean"
    || value.production.workerReady !== undefined && typeof value.production.workerReady !== "boolean"
    || value.production.message !== undefined && !text(value.production.message, 500)
    || !Array.isArray(value.payments) || value.payments.length > 100
    || (value.kind === "plan" && !digest(value.manifestHash))) throw invalid();
  const payments = value.payments.map(payment => {
    if (!object(payment) || !digest(payment.id) || !paymentStates.includes(String(payment.status))
      || !count(payment.amountCents) || payment.amountCents < 1 || payment.currency !== "USD"
      || !count(payment.refundedCents) || payment.refundedCents > payment.amountCents
      || typeof payment.sandbox !== "boolean" || typeof payment.requiresReview !== "boolean" || typeof payment.receiptAvailable !== "boolean") throw invalid();
    return { id: payment.id, status: String(payment.status), amountCents: payment.amountCents, currency: "USD" as const,
      refundedCents: payment.refundedCents, sandbox: payment.sandbox, requiresReview: payment.requiresReview, receiptAvailable: payment.receiptAvailable };
  });
  const entry: LibraryEntry = { kind: value.kind as LibraryEntry["kind"], id: value.id, filmId: value.filmId, title: value.title,
    durationSeconds: Number(value.durationSeconds), createdAt: value.createdAt, updatedAt: value.updatedAt,
    libraryState: value.libraryState as LibraryView, revision: value.revision,
    production: { status: String(value.production.status), completedShots: value.production.completedShots,
      shotCount: value.production.shotCount, mediaReady: value.production.mediaReady, needsAttention: value.production.needsAttention,
      ...(value.production.workerReady !== undefined ? { workerReady: value.production.workerReady } : {}),
      ...(value.production.message !== undefined ? { message: value.production.message as string } : {}),
      ...(value.production.progress !== undefined ? { progress: value.production.progress } : {}) }, payments,
    ...(value.kind === "plan" ? { manifestHash: value.manifestHash as string } : ["studio-delivery", "magiclight-delivery"].includes(String(value.origin)) ? { origin: "studio-delivery" as const } : {}) };
  if (value.production.deliveryFlow !== undefined) {
    const p = value.production, price = p.price;
    if (entry.kind !== 'plan' || p.deliveryFlow !== 'render-before-payment-v1'
      || typeof p.artifactReady !== 'boolean' || typeof p.paymentLocked !== 'boolean' || typeof p.purchaseReady !== 'boolean'
      || !object(price) || !count(price.amountCents) || price.amountCents < 1 || price.amountCents > 100_000_000
      || price.currency !== 'USD' || price.preparedId !== entry.id || price.manifestHash !== entry.manifestHash
      || p.artifactReady && (p.status !== 'completed' || p.needsAttention)
      || p.purchaseReady && (!p.artifactReady || !p.paymentLocked)
      || p.mediaReady && !p.artifactReady
      || p.paymentLocked && (p.mediaReady || value.mediaUrl !== undefined || value.downloadUrl !== undefined)) throw invalid();
    Object.assign(entry.production, { deliveryFlow: p.deliveryFlow, artifactReady: p.artifactReady,
      paymentLocked: p.paymentLocked, purchaseReady: p.purchaseReady,
      price: { amountCents: price.amountCents, currency: 'USD', preparedId: entry.id, manifestHash: entry.manifestHash } });
  }
  if (value.coverage !== undefined) {
    const coverage = value.coverage;
    if (entry.kind !== "plan" || !object(coverage) || coverage.kind !== "original-payment" || !digest(coverage.correctionId)
      || !digest(coverage.orderId) || !uuid(coverage.originalPreparedId) || coverage.originalPreparedId === entry.id
      || !count(coverage.amountCents) || coverage.amountCents < 1 || coverage.amountCents > 100_000_000
      || coverage.currency !== "USD" || coverage.receiptAvailable !== true || coverage.customerChargeCents !== 0) throw invalid();
    entry.coverage = { kind: "original-payment", correctionId: coverage.correctionId, orderId: coverage.orderId,
      originalPreparedId: coverage.originalPreparedId, amountCents: coverage.amountCents, currency: "USD",
      receiptAvailable: true, customerChargeCents: 0 };
  }
  if (value.mediaUrl !== undefined || value.downloadUrl !== undefined || entry.production.mediaReady) {
    if (!entry.production.mediaReady || !["completed", "uploaded"].includes(entry.production.status)
      || value.mediaUrl !== libraryMediaUrl(entry) || value.downloadUrl !== libraryMediaUrl(entry, true)) throw invalid();
    entry.mediaUrl = value.mediaUrl as string; entry.downloadUrl = value.downloadUrl as string;
  }
  return entry;
}
export function normalizeLibraryPage(value: unknown, view: LibraryView): LibraryPage {
  if (!object(value) || !Array.isArray(value.entries) || value.entries.length > 200
    || (value.cursor !== undefined && (!text(value.cursor, 8192) || !value.cursor))) throw invalid();
  const entries = value.entries.map(normalizeLibraryEntry);
  if (entries.some(entry => entry.libraryState !== view) || new Set(entries.map(libraryKey)).size !== entries.length) throw invalid();
  return { entries, ...(value.cursor ? { cursor: value.cursor as string } : {}) };
}
export function mergeLibraryPages(current: LibraryEntry[], incoming: LibraryEntry[]): LibraryEntry[] {
  const next = new Map(current.map(entry => [libraryKey(entry), entry]));
  for (const entry of incoming) next.set(libraryKey(entry), entry);
  return [...next.values()];
}
export async function loadLibraryWindow(view: LibraryView, request: (path: string) => Promise<unknown>, minimumPages = 1) {
  const cursors = new Set<string>();
  let entries: LibraryEntry[] = [], cursor: string | undefined, pageCount = 0;
  do {
    const page = normalizeLibraryPage(await request(`/api/library?view=${view}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`), view);
    entries = mergeLibraryPages(entries, page.entries);
    pageCount++;
    cursor = page.cursor;
    if (!cursor || pageCount >= minimumPages && (entries.length > 0 || pageCount >= 21)) break;
    if (cursors.has(cursor)) throw new Error("The library page repeated. Refresh to continue.");
    cursors.add(cursor);
  } while (cursor);
  return { entries, cursor, pageCount, cursors };
}
function libraryProgressStage(entry: LibraryEntry): unknown {
  const progress = entry.production.progress;
  return object(progress) && progress.version === 1 ? progress.stage : null;
}
export function libraryProductionActive(entry: LibraryEntry): boolean {
  if (entry.kind !== "plan" || libraryCanWatch(entry) || entry.production.needsAttention
    || entry.production.status === "failed" || libraryProgressStage(entry) === "attention") return false;
  if (["queued", "submitting", "processing", "uncertain", "completed", "uploaded"].includes(entry.production.status)) return true;
  return entry.production.status === "prepared" && Boolean(entry.coverage || libraryGenerationOrder(entry));
}
export function libraryPaymentPending(entry: LibraryEntry): boolean {
  const payment = entry.payments.length === 1 ? entry.payments[0] : null;
  return entry.production.deliveryFlow === 'render-before-payment-v1' && entry.production.artifactReady === true
    && entry.production.paymentLocked === true && Boolean(payment && !payment.sandbox && !payment.requiresReview
      && ['submitting', 'awaiting-payment'].includes(payment.status));
}
export function libraryRefreshDelay(entries: LibraryEntry[], idleDelay = 60_000): number {
  if (entries.some(entry => {
    if (libraryPaymentPending(entry)) return true;
    const production = entry.production, studioFunded = production.deliveryFlow === 'render-before-payment-v1';
    if (entry.kind !== "plan" || production.artifactReady || libraryCanWatch(entry)) return false;
    const stage = libraryProgressStage(entry);
    const interrupted = production.needsAttention || ["uncertain", "failed"].includes(production.status)
      || stage === "attention" || stage === "reconciling";
    if (interrupted) return Boolean(studioFunded || entry.coverage || libraryGenerationOrder(entry));
    return studioFunded && (['queued', 'submitting', 'processing'].includes(production.status) || stage === "finishing");
  })) return 3_000;
  return entries.some(libraryProductionActive) ? 10_000 : idleDelay;
}
export function libraryActionRequest(entry: LibraryEntry, action: LibraryAction) {
  if (!(["archive", "trash", "restore"] as string[]).includes(action)
    || action === "archive" && entry.libraryState !== "active"
    || action === "trash" && entry.libraryState === "trash"
    || action === "restore" && entry.libraryState === "active") throw invalid();
  return { action, kind: entry.kind, id: entry.id, expectedRevision: entry.revision };
}
export function normalizeLibraryAction(value: unknown, previous: LibraryEntry, action: LibraryAction): LibraryEntry {
  if (!object(value)) throw invalid();
  const entry = normalizeLibraryEntry(value.entry);
  const expectedState = action === "restore" ? "active" : action === "archive" ? "archived" : "trash";
  if (libraryKey(entry) !== libraryKey(previous) || entry.filmId !== previous.filmId || entry.manifestHash !== previous.manifestHash
    || entry.libraryState !== expectedState || entry.revision <= previous.revision) throw invalid();
  return entry;
}
export async function verifyLibraryDetail(value: unknown, expected: LibraryEntry): Promise<LibraryDetail> {
  if (!object(value)) throw invalid();
  const entry = normalizeLibraryEntry(value.entry);
  if (libraryKey(entry) !== libraryKey(expected) || entry.filmId !== expected.filmId || entry.manifestHash !== expected.manifestHash) throw invalid();
  if (entry.kind === "upload") return { entry };
  const wrapper = value.manifest;
  if (!object(wrapper) || wrapper.id !== entry.id || wrapper.manifestHash !== entry.manifestHash || !object(wrapper.manifest)
    || wrapper.manifest.filmId !== entry.filmId || !object(wrapper.manifest.screenplay) || !Array.isArray(wrapper.manifest.screenplay.scenes)
    || wrapper.manifest.screenplay.scenes.length > 30) throw invalid();
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(wrapper.manifest))));
  if (Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("") !== entry.manifestHash) throw invalid();
  // The server bounds the screenplay, not the full manifest (shots repeat it).
  if (new TextEncoder().encode(JSON.stringify(wrapper.manifest.screenplay)).byteLength > 1_500_000) throw invalid();
  const scenes = wrapper.manifest.screenplay.scenes.map(scene => {
    if (!object(scene) || ![scene.title, scene.narration, scene.visual, scene.dialogue].every(field => text(field, 1_500_000))) throw invalid();
    return { title: scene.title as string, narration: scene.narration as string, visual: scene.visual as string, dialogue: scene.dialogue as string };
  });
  let sourceNames: string[] | undefined;
  if (wrapper.manifest.sources !== undefined) {
    if (!Array.isArray(wrapper.manifest.sources) || wrapper.manifest.sources.length > 200) throw invalid();
    sourceNames = wrapper.manifest.sources.map(source => {
      if (!object(source) || !text(source.name, 100_000)) throw invalid();
      return source.name;
    });
  }
  return { entry, scenes, ...(sourceNames ? { sourceNames } : {}), manifest: wrapper.manifest };
}
// A link identifies the immutable saved plan, never a browser draft or the first
// result in a page. The authenticated detail endpoint remains the access check.
export async function verifyLibraryLinkedDetail(value: unknown, preparedId: string): Promise<LibraryDetail> {
  if (!uuid(preparedId) || !object(value)) throw invalid();
  const entry = normalizeLibraryEntry(value.entry);
  if (entry.kind !== "plan" || entry.id !== preparedId) throw invalid();
  return verifyLibraryDetail(value, entry);
}
export async function loadLibraryLinkedFilm(hash: string, request: (path: string) => Promise<unknown>): Promise<LibraryDetail> {
  const target = parseLibraryFilmLink(hash);
  if (!target) throw invalid();
  return verifyLibraryLinkedDetail(await request(`/api/library?action=detail&kind=plan&id=${encodeURIComponent(target.id)}`), target.id);
}
export function paymentLabel(payment: LibraryPayment): string {
  if (payment.requiresReview) return "Payment needs review";
  const labels: Record<string, string> = { captured: "Paid", "awaiting-payment": "Payment pending", submitting: "Payment pending",
    uncertain: "Payment unconfirmed", declined: "Payment declined", "refund-pending": "Refund pending", "partially-refunded": "Partly refunded", refunded: "Refunded" };
  return labels[payment.status] || "Payment status unavailable";
}
export function productionLabel(entry: LibraryEntry): string {
  if (entry.production.status === "retired") return "Test order retired";
  if (libraryCanWatch(entry)) return "Ready to watch";
  if (libraryPaymentPending(entry)) return "Film finished";
  const stage = libraryProgressStage(entry);
  if (entry.production.needsAttention || stage === "attention") return entry.production.deliveryFlow === "render-before-payment-v1" ? "Studio review" : "Needs attention";
  if (entry.production.artifactReady && entry.production.paymentLocked) return "Ready to purchase";
  if (entry.production.status === "failed") return "Failed";
  if (stage === "reconciling") return "Checking status";
  if (stage === "finishing") return "Finishing checks";
  const labels: Record<string, string> = { prepared: "Not started", queued: "Queued", submitting: "Starting", processing: "Rendering",
    uncertain: "Status needs review", failed: "Failed", completed: "Delivery pending", uploaded: "Delivery pending" };
  return labels[entry.production.status] || "Status unavailable";
}
export const localLibraryState = (film: Film): LibraryView => film.trashedAt ? "trash" : film.archivedAt ? "archived" : "active";
export function localLibraryPatch(action: LibraryAction): Partial<Film> {
  const at = new Date().toISOString();
  return action === "restore" ? { archivedAt: null, trashedAt: null }
    : action === "archive" ? { archivedAt: at, trashedAt: null } : { trashedAt: at };
}
export function initialWorkspaceView(hash: string, role: User["role"]): "admin" | "create" | "library" | "media" | "payment" {
  if (hash.startsWith("#paid-film")) return "payment";
  if ((role === "owner" || role === "admin") && hash.startsWith("#admin")) return "admin";
  if (hash === "#media") return "media";
  return hash === "#create" ? "create" : "library";
}

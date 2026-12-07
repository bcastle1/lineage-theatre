import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Aperture,
  Video,
  Library,
  Plus,
  LogOut,
  Check,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Film as FilmIcon,
  X,
  CloudOff,
  ShieldCheck,
  Clapperboard,
  Images,
  UserRound,
} from "lucide-react";
import {
  api,
  customerProjectBackup,
  createCheckoutDraft,
  editorialPlan,
  editorialThemes,
  newFilm,
  normalizeFilm,
  migrateEditableTreatment,
  normalizePaymentReference,
  productionBrief,
  productionPreparationInput,
  productionStatusMessage,
  steps,
  type Film,
  type FilmPaymentReference,
  type Scene,
  type Shot,
  type Source,
  type Theme,
  type User,
} from "./model";
import { getSourceObjectUrl } from "../lib/storage";
import { importSource, storyImages } from "./sources";

import { ArchiveStep, DirectionStep, CuttingStep, CreateStep } from "./steps";
import CloudArchivePanel from "./CloudArchivePanel";
import FilmLibrary from "./FilmLibrary";
import { useQuietAfterPressedChange } from "./press-guard";
import MediaLibrary from "./MediaLibrary";
import { downloadMediaFile, type MediaItem } from "./media-library";
import LibraryArtwork from "./LibraryArtwork";
import { initialWorkspaceView, localLibraryPatch, localLibraryState, verifyLibraryDetail, type LibraryAction, type LibraryEntry } from "./film-library";
import PaymentConfirmation from "./PaymentConfirmation";
import { paymentReturnOrder, paymentReturnLink, releasePaymentWindows } from "./payment-window";
import { createDerivedFilmDraft, persistCreatedDraft } from "./derived-film";
import { editableScreenplayDraft, importScreenplay, maximumScreenplayFileBytes } from "./screenplay-import";
import { orderForReference } from "./checkout-payment";
import type { FilmOrder } from "./checkout-contract";
const Admin = lazy(() => import("../admin/Admin"));
const AccountSecurity = lazy(() => import("../AccountSecurity"));

export type Notice = { tone: "success" | "error" | "info"; text: string };
export type Capabilities = {
  story: boolean;
  production: boolean;
  productionProvider?: "seedance" | null;
  generationAttempt?: boolean;
  billing: boolean;
  pricing?: {
    currency: "USD";
    estimate: {
      status: "unavailable";
      amountCents: null;
      reason: string;
    };
    chargeReady: false;
  };
  quality?: { label: string; verified: boolean };
};
export type StepProps = {
  film: Film;
  update: (patch: Partial<Film>) => void;
  notify: (text: string, tone?: Notice["tone"]) => void;
  busy: string;
  navigate: (step: number) => void;
};
export function saveDownload(data: Blob, name: string) {
  const url = URL.createObjectURL(data);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
const cleanName = (name: string) =>
  name.replace(/[^a-z0-9 -]/gi, "").trim() || "family-film";

export default function Workspace({
  user,
  onLogout,
  onUserChange,
  welcome,
}: {
  user: User;
  onLogout: () => Promise<void>;
  onUserChange: (user: User) => void;
  welcome: string;
}) {
  const storageKey = `lineage-studio-v3:${user.email}`;
  const [projects, setProjects] = useState<Film[]>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(storageKey) || "[]");
      const stored = Array.isArray(parsed) && parsed.length ? parsed.map(normalizeFilm) : [];
      return stored.some(project => localLibraryState(project) === "active") ? stored : [newFilm(), ...stored];
    } catch {
      return [newFilm()];
    }
  });
  const [activeId, setActiveId] = useState(
    projects.find((p) => localLibraryState(p) === "active")?.id || projects[0].id,
  );
  const [view, setView] = useState<"create" | "library" | "admin" | "media" | "payment">(() =>
    initialWorkspaceView(window.location.hash, user.role),
  );
  const [paymentOrderId, setPaymentOrderId] = useState(() => paymentReturnOrder(window.location.hash));
  useEffect(() => () => releasePaymentWindows(), []);
  useEffect(() => {
    const openPayments = () => {
      if (window.location.hash.startsWith("#paid-film")) setPaymentOrderId(paymentReturnOrder(window.location.hash));
      if (window.location.hash !== "#studio") setView(initialWorkspaceView(window.location.hash, user.role));
    };
    window.addEventListener("hashchange", openPayments);
    return () => window.removeEventListener("hashchange", openPayments);
  }, [user.role]);
  const [step, setStep] = useState(0);
  // A press that opens another step, view or film starts a short quiet period (see press-guard.ts).
  useQuietAfterPressedChange(`${view}:${step}:${activeId}`);
  const [saved, setSaved] = useState("Saved in this browser");
  const [notice, setNotice] = useState<Notice | null>(
    welcome ? { tone: "success", text: welcome } : null,
  );
  const [busy, setBusy] = useState("");
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [themePage, setThemePage] = useState(0);
  const [themeOrigin, setThemeOrigin] = useState("");
  const [resultUrl, setResultUrl] = useState("");
  const [consentedFilmId, setConsentedFilmId] = useState<string | null>(null);
  const aiConsent = consentedFilmId === activeId;
  const setAiConsent = (accepted:boolean) => setConsentedFilmId(accepted ? activeId : null);
  const [localLegacy, setLocalLegacy] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [libraryActionBusy, setLibraryActionBusy] = useState(false);
  const [archiveUploadBusy, setArchiveUploadBusy] = useState(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const libraryBusy = libraryActionBusy || archiveUploadBusy || mediaBusy;

  const workLock = useRef(false);
  const workspaceMounted = useRef(false);
  const versionRequest = useRef(0);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const accountIdentity = `${storageKey}:${user.role}:${user.accessStatus}:${user.mustChangePassword}`;
  const draftContext = useRef({ accountIdentity, storageKey, projects, activeId });
  useLayoutEffect(() => {
    if (draftContext.current.accountIdentity !== accountIdentity) versionRequest.current += 1;
    draftContext.current = { accountIdentity, storageKey, projects, activeId };
  }, [accountIdentity, storageKey, projects, activeId]);
  useLayoutEffect(() => {
    workspaceMounted.current = true;
    return () => { workspaceMounted.current = false; versionRequest.current += 1; };
  }, []);

  const film = projects.find((p) => p.id === activeId) || projects[0];
  const notify = useCallback(
    (text: string, tone: Notice["tone"] = "success") => setNotice({ text, tone }),
    [],
  );
  const update = useCallback(
    (patch: Partial<Film>, id = activeId) =>
      setProjects((current) =>
        current.map((p) =>
          p.id === id ? { ...p, ...patch, updatedAt: new Date().toISOString() } : p,
        ),
      ),
    [activeId],
  );
  function persistPaymentReference(reference: FilmPaymentReference) {
    const safe = normalizePaymentReference(reference);
    if (!safe) throw new Error("The payment recovery reference is invalid. No payment request was sent.");
    const next = projects.map(project => project.id === film.id ? { ...project, paymentReference: safe, updatedAt: new Date().toISOString() } : project);
    const serialized = JSON.stringify(next);
    try {
      localStorage.setItem(storageKey, serialized);
      if (localStorage.getItem(storageKey) !== serialized) throw new Error();
    } catch {
      throw new Error("Your payment recovery reference could not be saved. Make space in browser storage before paying. No payment request was sent.");
    }
    setProjects(next);
    setSaved("Saved in this browser");
  }
  function clearExpiredPaymentReference(reference: FilmPaymentReference, verified: FilmOrder) {
    const order = orderForReference(verified, reference);
    const sameReference = (value: unknown) => {
      const saved = normalizePaymentReference(value);
      return saved && (Object.keys(reference) as (keyof FilmPaymentReference)[]).every(key => saved[key] === reference[key]);
    };
    if (order.checkoutRestartAllowed !== true || order.checkoutBlock !== "production-funding" || order.filmId !== film.id
      || !sameReference(film.paymentReference)) throw new Error("The saved payment request changed. Refresh its status before continuing.");
    const stored = JSON.parse(localStorage.getItem(storageKey) || "null") as unknown;
    if (!Array.isArray(stored) || !sameReference(stored.find(project => project?.id === film.id)?.paymentReference))
      throw new Error("The browser's saved payment request changed. Reload before continuing.");
    const next = projects.map(project => {
      if (project.id !== film.id) return project;
      const { paymentReference: _closedReference, ...draft } = project;
      return { ...draft, updatedAt: new Date().toISOString() };
    });
    const serialized = JSON.stringify(next);
    try {
      localStorage.setItem(storageKey, serialized);
      if (localStorage.getItem(storageKey) !== serialized) throw new Error();
    } catch { throw new Error("The closed payment request could not be updated in this browser. Reload before continuing."); }
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    setProjects(next); setSaved("Saved in this browser");
  }
  const changeScene = (id: string, patch: Partial<Scene>) =>
    setProjects((current) =>
      current.map((p) =>
        p.id === activeId
          ? {
              ...p,
              scenes: p.scenes.map((s) => (s.id === id ? { ...s, ...patch } : s)),
            }
          : p,
      ),
    );
  useEffect(() => {
    setSaved("Saving…");
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(projects));
        setSaved("Saved in this browser");
      } catch {
        setSaved("Could not save — export a backup");
        notify(
          "Browser storage is full. Export your project backup before leaving.",
          "error",
        );
      }
    }, 350);
    autosaveTimer.current = timer;
    return () => clearTimeout(timer);
  }, [projects, storageKey, notify]);
  useEffect(() => {
    void api<Capabilities>("/api/studio?action=capabilities")
      .then(setCaps)
      .catch(() =>
        notify(
          "Film creation availability could not be checked. You can keep editing your story.",
          "error",
        ),
      );
    try {
      setLocalLegacy(
        user.email === "erik@brocotech.ai" &&
          Boolean(localStorage.getItem("lineage-theater-projects-v2")),
      );
    } catch {}
  }, [notify, user.email]);
  useEffect(() => {
    let disposed = false;
    let url = "";
    setResultUrl("");
    if (film.outputId)
      void getSourceObjectUrl(film.outputId)
        .then((value) => {
          url = value || "";
          if (!disposed) setResultUrl(url);
          else if (url) URL.revokeObjectURL(url);
        })
        .catch(() =>
          notify("The saved film could not be opened in this browser.", "error"),
        );
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [film.outputId, notify]);
  useEffect(() => {
    if (!busy && !libraryBusy && saved === "Saved in this browser") return;
    const prevent = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [busy, libraryBusy, saved]);
  const jobSignature = projects
    .filter(
      (p) =>
        p.job?.provider === "magiclight" &&
        ["queued", "processing"].includes(p.job.status),
    )
    .map((p) => `${p.id}:${p.job!.id}`)
    .join("|");
  useEffect(() => {
    if (!jobSignature) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      for (const item of jobSignature.split("|")) {
        const [projectId, id] = item.split(":");
        try {
          const job = await api<Shot>(
            `/api/studio?action=status&id=${encodeURIComponent(id)}`,
          );
          if (stopped) return;
          setProjects((current) =>
            current.map((p) => (p.id === projectId ? { ...p, job } : p)),
          );
          if (job.status === "completed")
            notify("Your film is ready to watch in Lineage Theatre.");
          if (job.status === "failed")
            notify(productionStatusMessage(job.status), "error");
        } catch {
          if (!stopped)
            notify(
              "Film status is temporarily unavailable. Your existing production request is preserved.",
              "info",
            );
        }
      }
      if (!stopped) timer = setTimeout(poll, 15000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [jobSignature, notify]);
  async function task(label: string, fn: () => Promise<void>) {
    if (workLock.current) return;
    workLock.current = true;
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      notify(
        e instanceof Error ? e.message : "The action could not be completed.",
        "error",
      );
    } finally {
      setBusy("");
      workLock.current = false;
    }
  }
  function navigate(next: number) {
    if (busy) return;
    setStep(next);
    setView("create");
    notify(`${steps[next]} opened.`, "info");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function create() {
    if (busy || libraryBusy) return;
    try {
      openNewDraft(newFilm(), 0);
      notify("A new family film is ready to develop.");
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "The new film could not be saved.", "error");
    }
  }
  function openNewDraft(draft: Film, nextStep: number) {
    const context = draftContext.current;
    const next = persistCreatedDraft(localStorage, context.storageKey, context.projects, draft);
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    draftContext.current = { ...context, projects: next };
    setProjects(next); setSaved("Saved in this browser"); setActiveId(draft.id);
    setAiConsent(false); setThemePage(0); setThemeOrigin(""); setResultUrl("");
    setStep(nextStep); setView("create");
    window.history.replaceState(null, "", "#create");
  }
  function priceCurrentDraftAsNewFilm() {
    if (busy || libraryBusy || workLock.current) return;
    try {
      openNewDraft(createCheckoutDraft(film), 3);
      notify("Your current story is saved as a separate film. Prepare its pricing below. The earlier film and payment remain in your library.");
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : "The separate film could not be saved.", "error");
    }
  }
  function openLibraryDraft(id: string) {
    if (busy || libraryBusy) return;
    const draft = projects.find(project => project.id === id && localLibraryState(project) === "active");
    if (!draft) return;
    setActiveId(id); setView("create"); setStep(draft.paymentReference || draft.outputId ? 3 : draft.scenes.length ? 2 : 0);
    notify("Browser draft opened. Saved account versions remain unchanged.", "info");
  }
  async function createLibraryVersion(entry: LibraryEntry) {
    if (workLock.current || busy || archiveUploadBusy || accountBusy) throw new Error("Finish the current action before creating a new version.");
    if (entry.kind !== "plan") throw new Error("Open a saved film plan before creating a new version.");
    const account = accountIdentity, request = ++versionRequest.current;
    const requireCurrentAccount = () => {
      if (!workspaceMounted.current || request !== versionRequest.current || draftContext.current.accountIdentity !== account) {
        throw new Error("The account changed before this draft could be saved. Open the saved plan again.");
      }
    };
    workLock.current = true;
    setBusy("Creating a separate draft…");
    try {
      const response = await api<unknown>(`/api/library?action=detail&kind=plan&id=${encodeURIComponent(entry.id)}`);
      requireCurrentAccount();
      const detail = await verifyLibraryDetail(response, entry);
      requireCurrentAccount();
      const draft = await createDerivedFilmDraft(detail);
      requireCurrentAccount();
      // Read the latest committed drafts after asynchronous verification. Save
      // and read back before opening, so no pending edit or draft is replaced.
      const context = draftContext.current;
      const next = persistCreatedDraft(localStorage, context.storageKey, context.projects, draft);
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
      draftContext.current = { ...context, projects: next };
      setProjects(next); setSaved("Saved in this browser"); setActiveId(draft.id);
      setAiConsent(false); setThemePage(0); setThemeOrigin(""); setResultUrl("");
      setStep(0); setView("create");
      notify("New version saved in this browser. Review its source and choose its running time. The original plan and payment are unchanged.");
    } finally {
      workLock.current = false;
      if (workspaceMounted.current) setBusy("");
    }
  }
  function organizeLocalDraft(id: string, action: LibraryAction) {
    let treatmentChanged = false;
    const next = projects.map(project => {
      if (project.id !== id) return project;
      const changed = { ...project, ...localLibraryPatch(action), updatedAt: new Date().toISOString() };
      if (action !== "restore") return changed;
      const restored = migrateEditableTreatment(changed);
      treatmentChanged = restored !== changed;
      return restored;
    });
    const serialized = JSON.stringify(next);
    try {
      localStorage.setItem(storageKey, serialized);
      if (localStorage.getItem(storageKey) !== serialized) throw new Error();
    } catch { throw new Error("This browser could not save the change. Your draft is unchanged. Make space or export a backup before trying again."); }
    setProjects(next); setSaved("Saved in this browser");
    if (treatmentChanged && consentedFilmId === id) setAiConsent(false);
    if (activeId === id && action !== "restore") {
      const nextActive = next.find(project => localLibraryState(project) === "active");
      if (nextActive) setActiveId(nextActive.id);
    }
  }
  async function upload(files: FileList | File[]) {
    const id = film.id;
    await task("Reading your sources…", async () => {
      const added: Source[] = [];
      const failures: string[] = [];
      for (const file of Array.from(files)) {
        try {
          added.push(await importSource(file, id, { projectTitle: film.title }));
        } catch (e) {
          failures.push(e instanceof Error ? e.message : `Could not add ${file.name}`);
        }
      }
      setProjects((current) =>
        current.map((p) =>
          p.id === id
            ? {
                ...p,
                sources: [...p.sources, ...added],
                updatedAt: new Date().toISOString(),
              }
            : p,
        ),
      );
      notify(
        `${added.length} source${added.length === 1 ? "" : "s"} added and saved to your media library.${failures.length ? " " + failures.join(" ") : " Readable document text is now available to the story studio."}`,
        failures.length ? "error" : "success",
      );
    });
  }
  function enoughStory() {
    if (!film.title.trim() || !film.ancestor.trim()) {
      notify(
        "Add a film title and the person or family at the heart of the story.",
        "error",
      );
      setStep(0);
      return false;
    }
    if (
      !film.script.trim() && !film.sources.some(s=>s.text?.trim() || s.note?.trim() || s.type.startsWith("image/") || s.type==="application/pdf")
    ) {
      notify(
        "Add a family memory, source document, or photo before developing the story.",
        "error",
      );
      setStep(0);
      return false;
    }
    return true;
  }
  function allowStory() {
    if (!enoughStory()) return false;
    if (!caps?.story) {
      notify(
        "Story development is temporarily unavailable. You can keep editing your archive or start a manual outline.",
        "info",
      );
      return false;
    }
    if (!aiConsent) {
      notify(
        "Allow Lineage Theatre's AI tools to read your family material before developing the film.",
        "error",
      );
      return false;
    }
    return true;
  }
  function storyProject() {
    const {title,ancestor,era,script,duration,factuality,sources,selectedThemes}=film;
    return {title,ancestor,era,script,duration,factuality,sources,selectedThemes};
  }
  async function suggest() {
    if (!allowStory()) return;
    await task("Finding story directions for your film…", async () => {
      const result = await api<{ themes: Omit<Theme, "id">[]; generatedBy: string; sourceCoverage: Film["sourceCoverage"] }>(
        "/api/studio",
        {
          action: "themes",
          project: storyProject(),
          storyConsent: true,
          imageReferences: await storyImages(film.sources,film.id,user.email),
          exclude: film.themes.map((t) => t.title),
        },
      );
      update({
        themes: result.themes.map((t) => ({ ...t, id: crypto.randomUUID() })),
        ...(!film.scenes.length ? {generatedBy:result.generatedBy,sourceCoverage:result.sourceCoverage} : {}),
      });
      setThemeOrigin("AI story ideas · grounded in the material read");
      notify(result.sourceCoverage?.warnings?.length ? `Story ideas are ready. ${result.sourceCoverage.warnings.join(" ")}` :
        "Your story ideas are ready. Choose a favorite, or let the film develop automatically.");
    });
  }
  async function plan() {
    if (!allowStory()) return;
    await task(
      "Developing your script, cast, and scenes…",
      async () => {
        const selectedThemes = film.selectedThemes;
        const r = await api<
          Pick<Film, "characters" | "assumptions" | "logline" | "sourceCoverage"> & {
            scenes: Omit<Scene, "id">[];
            generatedBy: string;
            speechRevised?: true;
            selectedThemes?: Omit<Theme, "id">[];
          }
        >("/api/studio", {
          action: "plan",
          project: storyProject(),
          storyConsent: true,
          imageReferences: await storyImages(film.sources,film.id,user.email),
        });
        const isKnownSource = (id: string) =>
          (id === "@family-narrative" && !!film.script.trim()) ||
          film.sources.some((s) => s.id === id);
        const characters = (r.characters || []).map((c) => ({
          ...c,
          id: c.id || crypto.randomUUID(),
          sourceIds: (c.sourceIds || []).filter(isKnownSource),
        }));
        const resolvedThemes = selectedThemes.length
          ? selectedThemes
          : (r.selectedThemes || []).map((t) => ({ ...t, id: crypto.randomUUID() }));
        update({
          scenes: r.scenes.map((s) => ({
            ...s,
            id: crypto.randomUUID(),
            dialogue: s.dialogue || "",
            dramatization: s.dramatization || "",
            characterIds: (s.characterIds || []).filter((id) =>
              characters.some((c) => c.id === id),
            ),
            sourceIds: (s.sourceIds || []).filter(isKnownSource),
          })),
          characters,
          assumptions: (r.assumptions || []).map((a) => ({
            ...a,
            id: a.id || crypto.randomUUID(),
          })),
          selectedThemes: resolvedThemes,
          themes: film.themes.length ? film.themes : resolvedThemes,
          logline: r.logline,
          generatedBy: r.generatedBy,
          sourceCoverage: r.sourceCoverage,
        });
        setStep(2);
        notify(
          r.speechRevised ? "Your film draft is ready. Spoken lines were shortened to fit your running time. Review the script and its assumptions." :
            "Your film draft is ready. Review the script, supporting cast, and clearly labeled assumptions.",
        );
      },
    );
  }
  function selectTheme(theme: Theme) {
    const selected = film.selectedThemes.some((t) => t.id === theme.id);
    if (!selected && film.selectedThemes.length >= 3) {
      notify("Choose up to three themes. Deselect one to add another.", "error");
      return;
    }
    update({
      selectedThemes: selected
        ? film.selectedThemes.filter((t) => t.id !== theme.id)
        : [...film.selectedThemes, theme],
    });
    notify(
      selected
        ? `${theme.title} removed.`
        : `${theme.title} selected. Its plot and climax will guide your film.`,
    );
  }
  async function checkFilm() {
    if (!film.job) return;
    await task("Checking film production…", async () => {
      const job = await api<Shot>(
        `/api/studio?action=status&id=${encodeURIComponent(film.job!.id)}`,
      );
      update({ job });
      notify(
        productionStatusMessage(job.status),
        job.status === "failed" ? "error" : "info",
      );
    });
  }
  function brief() {
    saveDownload(
      new Blob([productionBrief(film)], { type: "text/plain" }),
      `${cleanName(film.title)}-production-brief.txt`,
    );
    notify("Your production brief download has started.");
  }
  function backup() {
    saveDownload(
      new Blob([JSON.stringify(customerProjectBackup(film), null, 2)], { type: "application/json" }),
      `${cleanName(film.title)}-project.json`,
    );
    notify("Project backup downloaded. Original media files are stored separately.");
  }

  function importProjectScreenplay(file: File) {
    void task("Reading the screenplay…", async () => {
      if (file.size > maximumScreenplayFileBytes) throw new Error("Choose a Lineage project JSON smaller than 4 MB.");
      const raw = await file.text();
      const context = draftContext.current;
      if (!workspaceMounted.current || context.accountIdentity !== accountIdentity || context.activeId !== film.id
        || context.projects.find(project => project.id === film.id) !== film)
        throw new Error("The current draft changed. Open the screenplay file again.");
      const stored: unknown = JSON.parse(localStorage.getItem(context.storageKey) || "[]");
      if (!Array.isArray(stored)) throw new Error("Reload your film library before importing.");
      const savedDraft = stored.find(project => project?.id === film.id);
      if (savedDraft && !editableScreenplayDraft(savedDraft))
        throw new Error("Open a separate editable draft before importing a screenplay.");
      const imported = importScreenplay(film, raw);
      const next = context.projects.map(project => project.id === film.id ? imported : project);
      const serialized = JSON.stringify(next);
      try {
        localStorage.setItem(context.storageKey, serialized);
        if (localStorage.getItem(context.storageKey) !== serialized) throw new Error();
      } catch { throw new Error("The screenplay could not be saved. Make space in browser storage and try again."); }
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
      draftContext.current = { ...context, projects: next };
      if (aiConsent && JSON.stringify(productionPreparationInput(film)) !== JSON.stringify(productionPreparationInput(imported))) setAiConsent(false);
      setProjects(next); setSaved("Saved in this browser");
      notify(`Imported ${imported.scenes.length} scenes into this draft.`);
    });
  }

  async function useLibraryMedia(item: MediaItem) {
    if (localLibraryState(film) !== "active") throw new Error("Open or create an active film before adding media.");
    if (!film.sources.some(source => source.id === item.id)) {
      const source = await importSource(await downloadMediaFile(item), film.id, { id: item.id, fromLibrary: true });
      update({ sources: [...film.sources, source] });
    }
    setView("create"); setStep(0); window.history.replaceState(null, "", "#create");
    notify(`${item.name} is available in your current film.`);
  }
  function openMediaLibrary() { setView("media"); window.history.replaceState(null, "", "#media"); }
  const nav = [
    { id: "library" as const, label: "Film library", icon: Clapperboard },
    { id: "media" as const, label: "Media library", icon: Images },
    { id: "create" as const, label: "Create a film", icon: Video },
    ...(user.role === "owner" || user.role === "admin"
      ? [{ id: "admin" as const, label: "Administration", icon: ShieldCheck }]
      : []),
  ];
  const props: StepProps = { film, update, notify, busy, navigate };
  return (
    <div className="studio-shell">
      <aside className="sidebar">
        <a className="brand" href="/" aria-label="Lineage Theatre home">
          <Aperture size={44} strokeWidth={1.1} />
          <span>
            Lineage{" "}
            <br />
            Theatre
          </span>
        </a>
        <nav aria-label="Main navigation">
          {nav.map((n) => (
            <button
              key={n.id}
              className={view === n.id ? "nav-item selected" : "nav-item"}
              aria-current={view === n.id ? "page" : undefined}
              disabled={!!busy || libraryBusy}
              onClick={() => {
                if (n.id === "create") { create(); return; }
                setView(n.id);
                window.history.replaceState(null, "", n.id === "admin" ? "#admin" : `#${n.id}`);
                notify(`${n.label} opened.`, "info");
              }}
            >
              <n.icon size={18} strokeWidth={1.5} />
              {n.label}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <p>
            Real people.
            <br />
            Extraordinary stories.
          </p>
          <span>
            Lives remembered.
            <br />
            Stories kept.
          </span>
        </div>
      </aside>
      <div className="studio-main">
        <header className="topbar">
          {view === "library" || view === "media" || view === "payment" ? <div className="project-switch"><Library size={17} aria-hidden="true" /><span>{view === "media" ? "Media library" : view === "payment" ? "Your paid film" : "Film library"}</span></div> :
          <div className="project-switch">
            <FilmIcon size={17} />
            <select
              aria-label="Current film"
              value={film.id}
              disabled={!!busy || libraryBusy}
              onChange={(e) => {
                setActiveId(e.target.value);
                notify("Film opened.");
              }}
            >
              {projects
                .filter((p) => localLibraryState(p) === "active")
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title || "Untitled family film"}
                  </option>
                ))}
            </select>
          </div>}
          <span
            className={`save-state ${saved.startsWith("Could") ? "error-text" : ""}`}
            role="status"
          >
            <CloudOff size={14} />
            {saved}
          </span>
          <div className="user-menu">
            <button className="text-button" aria-label="Account security" disabled={!!busy || libraryBusy || accountBusy} onClick={() => setAccountOpen(true)}><UserRound size={17} aria-hidden="true" /><span>{user.name}</span></button>
            <button
              className="icon-button"
              aria-label="Sign out"
              disabled={!!busy || libraryBusy || accountBusy}
              onClick={() => {
                if (saved !== "Saved in this browser" && !window.confirm("Some draft changes have not been saved in this browser. Sign out anyway?")) return;
                void onLogout().catch(() =>
                  notify("Sign-out failed. Please try again.", "error"),
                );
              }}
            >
              <LogOut size={17} />
            </button>
          </div>
        </header>
        <main className={`workspace${view === "library" && !accountOpen ? " workspace-library" : ""}`}>
          <PaymentConfirmation orderId={paymentOrderId} visible={view === "payment" && !accountOpen} productionAvailable={caps?.production}
            onPaid={id => { setAccountOpen(false); setView("payment"); window.history.replaceState(null, "", paymentReturnLink(id)); }} />
          {accountOpen ? <Suspense fallback={<div className="panel" role="status">Opening account settings…</div>}>
            <AccountSecurity user={user} onUserChange={onUserChange} onClose={() => setAccountOpen(false)} onBusyChange={setAccountBusy} />
          </Suspense> : <>
          {view === "admin" && (user.role === "owner" || user.role === "admin") && (
            <Suspense
              fallback={
                <div className="panel" role="status">
                  <Loader2 className="spin" size={20} /> Opening administration…
                </div>
              }
            >
              <Admin
                user={user}
                onMediaBusyChange={setMediaBusy}
                notify={notify}
                onPricingChanged={async () => {
                  const current = await api<Capabilities>(
                    "/api/studio?action=capabilities",
                  );
                  setCaps(current);
                }}
              />
            </Suspense>
          )}
          {view === "media" && <MediaLibrary projects={projects} onUse={useLibraryMedia} onBusyChange={setMediaBusy} />}
          {view === "create" && (
            <>
              <div className="page-heading">
                <div>
                  <h1>Your family. A lasting film.</h1>
                  <p>
                    Turn the people, places, and moments that matter into a beautiful
                    film.
                  </p>
                </div>
                <button
                  className="button small secondary"
                  aria-label="New film"
                  disabled={!!busy}
                  onClick={create}
                >
                  <Plus size={16} aria-hidden="true" />
                  <span>New film</span>
                </button>
              </div>
              <nav className="stepper" aria-label="Film creation steps">
                {steps.map((label, i) => (
                  <button
                    key={label}
                    aria-current={step === i ? "step" : undefined}
                    disabled={!!busy}
                    onClick={() => navigate(i)}
                    className={step === i ? "step active" : "step"}
                  >
                    <span>{i + 1}</span>
                    <span>{label}</span>
                  </button>
                ))}
              </nav>
              <div className={`creation-layout ${step > 0 ? "wide" : ""}`}>
                <div className="editor-area">
                  {step === 0 && (
                    <ArchiveStep
                      {...props}
                      upload={upload}
                      openMediaLibrary={openMediaLibrary}
                      next={() => {
                        if (enoughStory()) navigate(1);
                      }}
                    />
                  )}
                  {step === 1 && (
                    <DirectionStep
                      {...props}
                      caps={caps}
                      aiConsent={aiConsent}
                      setAiConsent={setAiConsent}
                      themeOrigin={themeOrigin}
                      suggest={suggest}
                      selectTheme={selectTheme}
                      plan={plan}
                      editorial={() => {
                        update({ themes: editorialThemes(film, themePage) });
                        setThemePage((p) => p + 1);
                        setThemeOrigin(
                          "Editorial suggestions · review against your sources",
                        );
                        notify("Ten editorial directions are ready.");
                      }}
                      archivePlan={() => {
                        if (enoughStory()) {
                          const scenes = editorialPlan(film);
                          if (!scenes.length) {
                            notify("A manual outline needs an event or memory in writing. Add the text in My sources, or use Develop my film to read your uploaded images.", "info");
                            return;
                          }
                          update({
                            scenes,
                            generatedBy: "Manual outline from source text",
                            characters: [],
                            assumptions: [],
                            sourceCoverage: undefined,
                          });
                          navigate(2);
                          notify(
                            "Your source passages are linked to the outline. Write each scene’s action and add its cast or dialogue before production.",
                          );
                        }
                      }}
                    />
                  )}
                  {step === 2 && <CuttingStep {...props} changeScene={changeScene} importProjectScreenplay={importProjectScreenplay} />}
                  {step === 3 && (
                    <CreateStep
                      {...props}
                      caps={caps}
                      checkFilm={checkFilm}
                      resultUrl={resultUrl}
                      persistPaymentReference={persistPaymentReference}
                      clearExpiredPaymentReference={clearExpiredPaymentReference}
                      onNewFilmCheckout={priceCurrentDraftAsNewFilm}
                      onCheckoutBusy={setBusy}
                      brief={brief}
                      backup={backup}
                    />
                  )}
                </div>
                <aside className="inspiration">
                  <img
                    src="/assets/family-archive.webp"
                    alt="Illustrative family portrait and handwritten letters on an oak table"
                  />
                  <div>
                    <p>
                      Every great film begins{" "}
                      <br />
                      with something real.
                    </p>
                    <span>
                      Preserve the evidence.
                      <br />
                      Find the human story.
                    </span>
                  </div>
                </aside>
              </div>
            </>
          )}
          {view === "library" && (
            <div className="library-layout">
              <LibraryArtwork side="left" />
              <div className="library-workspace">
              <div className="library-media-link"><p>Looking for your photos, documents, recordings, and original film sources?</p><button className="button secondary small" disabled={libraryBusy} onClick={openMediaLibrary}>Open media library</button></div>
              <FilmLibrary projects={projects} disabled={!!busy || archiveUploadBusy} productionAvailable={caps?.production} generationAttemptAllowed={caps?.generationAttempt === true} onCreate={create} onOpenDraft={openLibraryDraft}
                onLocalAction={organizeLocalDraft} onBusyChange={setLibraryActionBusy} onCreateVersion={createLibraryVersion} />
              {localLegacy && (
                <div className="legacy-box">
                  <p>Your earlier Lineage Theatre projects are still in this browser.</p>
                  <button
                    className="button secondary"
                    onClick={() => {
                      try {
                        const old = JSON.parse(
                          localStorage.getItem("lineage-theater-projects-v2") || "[]",
                        );
                        const imported = old
                          .map(normalizeFilm)
                          .filter((p: Film) => !projects.some((x) => x.id === p.id));
                        setProjects((p) => [...p, ...imported]);
                        setLocalLegacy(false);
                        notify(
                          `${imported.length} earlier projects imported. Originals were preserved.`,
                        );
                      } catch {
                        notify(
                          "Earlier projects could not be read. Their original data is preserved.",
                          "error",
                        );
                      }
                    }}
                  >
                    Import earlier projects
                  </button>
                </div>
              )}
                <details className="film-library-upload"><summary>Save or upload a completed film</summary>
                  <CloudArchivePanel projects={projects.filter(project => localLibraryState(project) === "active")} onBusyChange={setArchiveUploadBusy} showFilms={false} />
                </details>
              </div>
              <LibraryArtwork side="right" />
            </div>
          )}
          </>}
        </main>
        <footer className="workspace-footer">
          <span>Lineage Theatre · Lives remembered. Stories kept.</span>
          <a
            href="/assets/the-journey-of-thomas-wilson.mp4"
            target="_blank"
            rel="noreferrer"
          >
            Sample trailer
          </a>
          <a href="/privacy.html">Privacy</a>
          <a href="mailto:admin@brocotech.ai">Help</a>
          <span className="build-id">{__BUILD_COMMIT__.slice(0, 7)}</span>
        </footer>
      </div>
      {notice && (
        <div
          className={`toast ${notice.tone}`}
          role={notice.tone === "error" ? "alert" : "status"}
        >
          {notice.tone === "error" ? (
            <AlertCircle size={19} />
          ) : notice.tone === "success" ? (
            <CheckCircle2 size={19} />
          ) : (
            <Check size={19} />
          )}
          <p>{notice.text}</p>
          <button
            className="icon-button"
            aria-label="Dismiss notification"
            onClick={() => setNotice(null)}
          >
            <X size={17} />
          </button>
        </div>
      )}
      {busy && (
        <div className="busy-strip" role="status">
          <Loader2 size={16} className="spin" />
          {busy}
        </div>
      )}
    </div>
  );
}

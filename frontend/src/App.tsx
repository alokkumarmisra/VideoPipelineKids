import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listScenarios, getScenario, getDashboard, listOutputs, saveScenario, deleteScenario, deleteBeatMedia, renameScenario, setFavorite, comfyStatus, getHealth, outScenario, folderOf, slugFolder, me, logout, fmtDateTime, listRuns, directorBoards, directorDisplayId, getTheme, saveTheme, DEFAULT_PRESET_ID, type DirectorBoardMeta, type Engine, type AuthUser, type ImageMode, type RegenSpec, type RunRequest, type VideoFormat, type VideoType } from "./api";
import type { Beat, Scenario, ScenarioInfo, ComfyStatus, AssetKind, DashboardProject, HealthResponse, Run } from "./types";
import ScenarioEditor from "./components/ScenarioEditor";
import GenerateReference from "./components/GenerateReference";
import DirectorProjectAssets from "./components/DirectorProjectAssets";
import ReferenceImagesPage from "./components/ReferenceImagesPage";
import ShotList, { summarizeBoard, type BoardSummary } from "./components/ShotList";
import RunPanel from "./components/RunPanel";
import GenerationProgressBar, { emptyProgress, loadPace, loadSongPace, formatDuration, type GenerationProgress } from "./components/GenerationProgressBar";
import OutputGallery from "./components/OutputGallery";
import InstagramCut from "./components/InstagramCut";
import VideoMetaPanel from "./components/VideoMetaPanel";
import CraftPanel from "./components/CraftPanel";
import SceneTools from "./components/SceneTools";
import HomePage from "./components/HomePage";
import ResourcePage from "./components/ResourcePage";
import DirectorPage from "./components/DirectorPage";
import CreateSongPage from "./components/CreateSongPage";
import DocumentaryPage from "./components/DocumentaryPage";
import MoviePage from "./components/MoviePage";
import DatabasePage from "./components/DatabasePage";
import ComponentsPage from "./components/ComponentsPage";
import PromptSettingsPage from "./components/PromptSettingsPage";
import ViewBoundary from "./components/ViewBoundary";
import Login from "./components/Login";
import { DialogProvider, useDialog } from "./components/Dialog";
import { installGlobalDialogDrag } from "./components/draggableDialogs";
import { IconCheck, IconChevronDown, IconBlocks, IconClapper, IconClipboard, IconDatabase, IconFilm, IconFolder, IconImage, IconLogOut, IconMic, IconMoon, IconMusic, IconPanel, IconRefresh, IconSearch, IconSparkles, IconStar, IconSun, IconTrash, IconUser, Spinner } from "./components/Icons";

export type Theme = "dark" | "light";

const THEME_DARK_KEY = "ss-theme-dark-color";
const THEME_LIGHT_KEY = "ss-theme-light-color";
const THEME_DARK_BG_KEY = "ss-theme-dark-bg";
const THEME_LIGHT_BG_KEY = "ss-theme-light-bg";
// Factory default: dark theme with red buttons. Empty per-mode color/bg =
// defaults (red buttons from the CSS tokens, default backgrounds).
const DEFAULT_BG_DARK = "#030712";
const DEFAULT_BG_LIGHT = "#f2efe9";
// Default button colors per mode (match the CSS --accent tokens).
const DEFAULT_BTN_DARK = "#ef4444";
const DEFAULT_BTN_LIGHT = "#dc2626";

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(full, 16);
  if (!Number.isFinite(n)) return hex;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Mix two hex colors: t = 0 → a, t = 1 → b. Used to derive a full
// background palette (page, cards, inputs, topbar) from one picked base.
function mixHex(a: string, b: string, t: number): string {
  const pa = (c: string): [number, number, number] => {
    const h = c.replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map((x) => x + x).join("") : h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const [r1, g1, b1] = pa(a);
  const [r2, g2, b2] = pa(b);
  const m = (x: number, y: number) => Math.round(x + (y - x) * t);
  const to = (n: number) => n.toString(16).padStart(2, "0");
  return `#${to(m(r1, r2))}${to(m(g1, g2))}${to(m(b1, b2))}`;
}

// Background palette derived from one base color per mode. Dark mode lifts
// surfaces toward white; light mode lifts most surfaces toward white and
// shades one (surface-2) down so cards keep depth on any picked base.
function bgPalette(mode: Theme, base: string): Record<string, string> {
  if (mode === "dark") {
    const surface = mixHex(base, "#ffffff", 0.07);
    return {
      "--bg": base,
      "--bg-raise": mixHex(base, "#ffffff", 0.02),
      "--surface": surface,
      "--surface-2": mixHex(base, "#ffffff", 0.13),
      "--inset": mixHex(base, "#ffffff", 0.04),
      "--topbar-bg": base,
      "--log-bg": mixHex(base, "#ffffff", 0.015),
      "--card-glass": hexToRgba(surface, 0.78),
    };
  }
  const surface = mixHex(base, "#ffffff", 0.55);
  return {
    "--bg": base,
    "--bg-raise": mixHex(base, "#ffffff", 0.45),
    "--surface": surface,
    "--surface-2": mixHex(base, "#000000", 0.05),
    "--inset": mixHex(base, "#ffffff", 0.65),
    "--topbar-bg": mixHex(base, "#ffffff", 0.75),
    // The run log stays a dark console in light mode by design.
    "--log-bg": "#111827",
    "--card-glass": hexToRgba(surface, 0.82),
  };
}
const BG_VARS = ["--bg", "--bg-raise", "--surface", "--surface-2", "--inset", "--topbar-bg", "--log-bg", "--card-glass"];

// Queue dedupe: same stitch flag, same regen target, same cut format (ref
// count matters — batch sizes differ; keyframe/clip always run once).
function sameRequest(a: RunRequest, b: RunRequest): boolean {
  return (
    !!a.stitch === !!b.stitch &&
    (a.mode ?? null) === (b.mode ?? null) &&
    (a.regen?.kind ?? null) === (b.regen?.kind ?? null) &&
    (a.regen?.index ?? null) === (b.regen?.index ?? null) &&
    (a.format ?? "landscape") === (b.format ?? "landscape") &&
    (a.regen?.kind === "ref" ? (a.count ?? 1) : 0) === (b.regen?.kind === "ref" ? (b.count ?? 1) : 0)
  );
}
const AVATAR_TONES = 8;
// Deterministic per-project avatar tone: hash the name into one of 8
// `.scenario-avatar.av-N` palettes so each project keeps its own color.
function avatarTone(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h % AVATAR_TONES;
}

export default function App() {
  // All popups draggable by their title bars (one global installer covers
  // every .dlg-box / .dialog / .db-modal, present and future).
  useEffect(() => installGlobalDialogDrag(), []);
  const [auth, setAuth] = useState<AuthUser | null>(null);
  const [checking, setChecking] = useState(true);
  const [theme, setTheme] = useState<Theme>(() =>
    localStorage.getItem("ss-theme") === "light" ? "light" : "dark"
  );
  // Per-mode button colors: the Dark and Light pickers in the topbar each
  // own one. Empty = factory-default red. localStorage is an instant cache;
  // data/theme.json on the server is the source of truth (loaded on boot,
  // written on every change). Legacy `ss-theme-color` (single picker) is
  // honored once as a migration source when neither per-mode key exists.
  const [darkColor, setDarkColor] = useState<string>(() => {
    const d = localStorage.getItem(THEME_DARK_KEY);
    if (d != null) return d;
    return localStorage.getItem("ss-theme-color") ?? "";
  });
  const [lightColor, setLightColor] = useState<string>(() => {
    const l = localStorage.getItem(THEME_LIGHT_KEY);
    if (l != null) return l;
    return localStorage.getItem("ss-theme-color") ?? "";
  });
  // Per-mode background base colors, owned by the Dark / Light pickers.
  // Empty = default background (from the CSS tokens); any picked hex
  // repaints the page + cards + topbar via bgPalette() below.
  const [darkBg, setDarkBg] = useState<string>(() =>
    localStorage.getItem(THEME_DARK_BG_KEY) ?? ""
  );
  const [lightBg, setLightBg] = useState<string>(() =>
    localStorage.getItem(THEME_LIGHT_BG_KEY) ?? ""
  );
  // Staged picker values for the single theme box: background + buttons for
  // the CURRENT mode. The color inputs edit these drafts ONLY — nothing on
  // screen changes until Apply promotes them to the active values above.
  // Switching modes reloads the drafts from that mode's applied colors.
  const readCache = (key: string, legacyKey?: string): string => {
    const v = localStorage.getItem(key);
    if (v != null) return v;
    if (legacyKey) return localStorage.getItem(legacyKey) ?? "";
    return "";
  };
  const [draftBg, setDraftBg] = useState<string>(() =>
    readCache(theme === "dark" ? THEME_DARK_BG_KEY : THEME_LIGHT_BG_KEY));
  const [draftBtn, setDraftBtn] = useState<string>(() =>
    readCache(theme === "dark" ? THEME_DARK_KEY : THEME_LIGHT_KEY, "ss-theme-color"));
  // Reload drafts whenever the active mode changes so the two pickers always
  // show the current mode's colors.
  useEffect(() => {
    if (theme === "dark") {
      setDraftBg(darkBg);
      setDraftBtn(darkColor);
    } else {
      setDraftBg(lightBg);
      setDraftBtn(lightColor);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);
  // True once the file-backed theme has been loaded — gates the write-back
  // below so the initial mount never overwrites the file with cached values.
  const [themeReady, setThemeReady] = useState(false);

  // Load the saved file theme once (public GET — works before login too).
  useEffect(() => {
    getTheme()
      .then((t) => {
        if (t.mode === "light" || t.mode === "dark") setTheme(t.mode);
        // Prefer per-mode colors; fall back to the legacy single color for
        // files saved before the Dark/Light pickers existed.
        const legacy = typeof t.color === "string" ? t.color : "";
        setDarkColor(typeof t.darkColor === "string" ? t.darkColor : legacy);
        setLightColor(typeof t.lightColor === "string" ? t.lightColor : legacy);
        setDarkBg(typeof t.darkBg === "string" ? t.darkBg : "");
        setLightBg(typeof t.lightBg === "string" ? t.lightBg : "");
        // Drafts open on the applied values (file is the source of truth).
        const fileMode = t.mode === "light" ? "light" : "dark";
        const fileDarkBg = typeof t.darkBg === "string" ? t.darkBg : "";
        const fileLightBg = typeof t.lightBg === "string" ? t.lightBg : "";
        const fileDarkBtn = typeof t.darkColor === "string" ? t.darkColor : legacy;
        const fileLightBtn = typeof t.lightColor === "string" ? t.lightColor : legacy;
        setDraftBg(fileMode === "dark" ? fileDarkBg : fileLightBg);
        setDraftBtn(fileMode === "dark" ? fileDarkBtn : fileLightBtn);
      })
      .catch(() => {})
      .finally(() => setThemeReady(true));
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("ss-theme", theme);
  }, [theme]);

  // The active button color follows the active mode's picker.
  const themeColor = theme === "dark" ? darkColor : lightColor;
  // The active background follows the active mode's background picker.
  const themeBg = theme === "dark" ? darkBg : lightBg;

  useEffect(() => {
    const root = document.documentElement;
    if (!themeColor) {
      for (const k of ["--accent", "--accent-2", "--accent-soft", "--accent-line", "--glow-1", "--glow-2", "--glow-3"])
        root.style.removeProperty(k);
    } else {
      root.style.setProperty("--accent", themeColor);
      root.style.setProperty("--accent-2", themeColor);
      root.style.setProperty("--accent-soft", hexToRgba(themeColor, 0.10));
      root.style.setProperty("--accent-line", hexToRgba(themeColor, 0.35));
      root.style.setProperty("--glow-1", hexToRgba(themeColor, 0.14));
      root.style.setProperty("--glow-2", hexToRgba(themeColor, 0.08));
      root.style.setProperty("--glow-3", hexToRgba(themeColor, 0.05));
    }
    // Persist every change to data/theme.json only after the saved theme has
    // loaded and the user session is authenticated.
    if (themeReady && auth) {
      try {
        localStorage.setItem(THEME_DARK_KEY, darkColor);
        localStorage.setItem(THEME_LIGHT_KEY, lightColor);
        localStorage.setItem(THEME_DARK_BG_KEY, darkBg);
        localStorage.setItem(THEME_LIGHT_BG_KEY, lightBg);
        localStorage.removeItem("ss-theme-color");
      } catch { /* ignore */ }
      saveTheme({ mode: theme, color: themeColor, darkColor, lightColor, darkBg, lightBg }).catch(() => {});
    }
  }, [theme, themeColor, darkColor, lightColor, darkBg, lightBg, themeReady, auth]);

  // Active-mode background: repaint the page + cards + topbar from the
  // picked base, or remove the overrides so the CSS defaults show.
  useEffect(() => {
    const root = document.documentElement;
    if (!themeBg) {
      for (const k of BG_VARS) root.style.removeProperty(k);
    } else {
      const pal = bgPalette(theme, themeBg);
      for (const [k, v] of Object.entries(pal)) root.style.setProperty(k, v);
    }
  }, [theme, themeBg]);

  useEffect(() => {
    me()
      .then((r) => setAuth(r))
      .catch(() => setAuth(null))
      .finally(() => setChecking(false));
  }, []);

  const toggleTheme = () => setTheme((t) => (t === "dark" ? "light" : "dark"));

  // Factory reset (the box's Reset button): default dark theme with red
  // buttons and default backgrounds, applied immediately — drafts fall back
  // to the defaults too so the inputs show what's on screen.
  const resetThemeFactory = () => {
    setTheme("dark");
    setDarkColor("");
    setLightColor("");
    setDarkBg("");
    setLightBg("");
    setDraftBg("");
    setDraftBtn("");
  };

  // Apply: promote the staged drafts to the CURRENT mode's live values
  // (which repaint the app + persist to the server via the effects above).
  const applyThemeBox = () => {
    if (theme === "dark") {
      setDarkBg(draftBg);
      setDarkColor(draftBtn);
    } else {
      setLightBg(draftBg);
      setLightColor(draftBtn);
    }
  };
  // Apply is only enabled while there are unapplied changes. Fallbacks match
  // the swatch fallbacks below (dark red / light red buttons).
  const activeBtn = theme === "dark" ? darkColor : lightColor;
  const activeBgForBox = theme === "dark" ? darkBg : lightBg;
  const canApplyThemeBox = draftBg !== activeBgForBox || draftBtn !== activeBtn;

  const handleLogout = () => {
    logout().catch(() => {});
    setAuth(null);
  };

  if (checking) {
    return (
      <div className="login-screen">
        <div className="login-bg" aria-hidden="true" />
        <div className="login-checking"><Spinner size={18} /></div>
      </div>
    );
  }

  if (!auth) return <Login onAuthed={setAuth} />;

  return (
    <DialogProvider>
      <Studio
        user={auth.user}
        onLogout={handleLogout}
        theme={theme}
        onToggleTheme={toggleTheme}
        draftBg={draftBg}
        draftBtn={draftBtn}
        onDraftBg={setDraftBg}
        onDraftBtn={setDraftBtn}
        onApplyThemeBox={applyThemeBox}
        canApplyThemeBox={canApplyThemeBox}
        onResetTheme={resetThemeFactory}
      />
    </DialogProvider>
  );
}

function Studio({ user, onLogout, theme, onToggleTheme, draftBg, draftBtn, onDraftBg, onDraftBtn, onApplyThemeBox, canApplyThemeBox, onResetTheme }: {
  user?: string;
  onLogout: () => void;
  theme: Theme;
  onToggleTheme: () => void;
  draftBg: string;
  draftBtn: string;
  onDraftBg: (c: string) => void;
  onDraftBtn: (c: string) => void;
  onApplyThemeBox: () => void;
  canApplyThemeBox: boolean;
  onResetTheme: () => void;
}) {
  // Swatch fallbacks for the single theme box (current mode's defaults).
  const boxBgFallback = theme === "dark" ? DEFAULT_BG_DARK : DEFAULT_BG_LIGHT;
  const boxBtnFallback = theme === "dark" ? DEFAULT_BTN_DARK : DEFAULT_BTN_LIGHT;
  const [scenarios, setScenarios] = useState<ScenarioInfo[]>([]);
  const [directorHoverOpen, setDirectorHoverOpen] = useState(false);
  const [directorHoverBoards, setDirectorHoverBoards] = useState<DirectorBoardMeta[]>([]);
  const [directorProjectProgress, setDirectorProjectProgress] = useState<Record<string, { directorId: string; scenesGenerated: number; scenesTotal: number; shotsGenerated: number; shotsTotal: number; assetsGenerated: number; assetsTotal: number; images: number; videos: number }>>({});
  const [directorBoardRequest, setDirectorBoardRequest] = useState<{ id: string; nonce: number } | null>(null);
  const [directorSelectedBoardId, setDirectorSelectedBoardId] = useState<string | null>(null);
  const [view, setView] = useState<"home" | "workspace" | "resource" | "director" | "movie" | "song" | "documentary" | "reference" | "database" | "components" | "settings">("home");
  const [name, setName] = useState("");
  const [cfg, setCfg] = useState<Scenario | null>(null);
  const [cfgLoading, setCfgLoading] = useState(false);
  // Last fully loaded project (name + config updated together). The sidebar
  // highlights `name` immediately, but all workspace content renders from
  // `shown` — so clicking another project never blanks/flashes the page: the
  // old project stays mounted until the new config has arrived.
  const [shownName, setShownName] = useState("");
  const [projectLastUsedAt, setProjectLastUsedAt] = useState<number | null>(null);
  // Last project that FAILED to load ({ name, message }). Rendered as an
  // error banner with Retry — loading used to fail silently (the old content
  // just stayed on screen with no explanation).
  const [loadError, setLoadError] = useState<{ name: string; message: string } | null>(null);
  // Mirror of shownName for the load effect's failure path (reverting `name`
  // must read the current value, not a stale closure).
  const shownRef = useRef("");
  shownRef.current = shownName;
  // True while the newly selected project's config is loading. The old
  // content stays mounted (dimmed) until it lands — no blank flash.
  const [draft, setDraft] = useState<{ name: string; config: Scenario; project_id?: number | null } | null>(null);
  const [engine, setEngine] = useState<Engine>("ltx");
  // Image workflow for project keyframes (and the server-side Kids library
  // stills). Picked in the header dropdown and remembered across reloads —
  // the choice travels to every run (--image-mode). Default is the FAST
  // Flux 2 Klein graph; the slower Flux.1-dev reference workflow is still one
  // dropdown click away for library work.
  const [imageMode, setImageMode] = useState<ImageMode>(() => {
    try {
      const saved = window.localStorage.getItem("cvp.imageMode");
      if (saved === "flux" || saved === "flux_text_image" || saved === "flux_reference_image") return saved;
    } catch { /* private mode / no storage */ }
    return "flux";
  });
  useEffect(() => {
    try { window.localStorage.setItem("cvp.imageMode", imageMode); } catch { /* no storage */ }
  }, [imageMode]);
  const [comfy, setComfy] = useState<ComfyStatus | null>(null);
  // Combined DB/LLM/ComfyUI health for the topbar status pills (same
  // /api/health payload the Home hero used to show — now always visible).
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [runActive, setRunActive] = useState(false);
  const [runScenario, setRunScenario] = useState<string | null>(null);
  // Cut the active run generates ("landscape" = main video, "vertical" =
  // 9:16 Instagram Reel). Reported by RunPanel from the run that actually
  // started — gates every "generating" indicator to the matching cut.
  const [runFormat, setRunFormat] = useState<VideoFormat>("landscape");
  // Video facing the Rendered Clip section: YOUTUBE (landscape main cut) or
  // INSTAGRAM (9:16 Reel cut) — same vocabulary as the project_assets
  // video_type column. Persisted per project folder; the header dropdown
  // switches the idle view and the next header run (a live run owns the
  // panel regardless).
  const [videoType, setVideoType] = useState<VideoType>("YOUTUBE");
  const changeVideoType = (v: VideoType) => {
    setVideoType(v);
    try { localStorage.setItem(`ss-video-type:${contentFolder}`, v); } catch { /* ignore */ }
  };
  const [regenTarget, setRegenTarget] = useState<{ kind: AssetKind; index?: number } | null>(null);
  // Unsaved brief-field edits from the AI Craft + Generate Reference cards,
  // keyed by Scenario field (absent key = no edit). Merged into the save
  // payload by the Scenario Editor; cleared on save / project switch /
  // version switch. `null` drops a key.
  const [overrides, setOverrides] = useState<Partial<Scenario>>({});
  const patchOverrides = (p: {
    description?: string | null;
    duration?: number | null;
    presetId?: string | null;
    presetRules?: string | null;
    referencePrompt?: string | null;
  }) => setOverrides((o) => {
    const next = { ...o };
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined || v === null) delete next[k as keyof Scenario];
      else (next as Record<string, unknown>)[k] = v;
    }
    return next;
  });
  // Staged project rename from AI Craft (null = unchanged) — applied on the
  // next explicit Save via the rename API.
  const [nameOv, setNameOv] = useState<string | null>(null);
  // Bumps whenever overrides are cleared externally (save / switch / version
  // change) so AI Craft refills its boxes from the saved snapshot.
  const [craftEpoch, setCraftEpoch] = useState(0);
  const dropEdits = useCallback(() => {
    setOverrides({});
    setNameOv(null);
    setCraftEpoch((e) => e + 1);
  }, []);
  const [pendingRun, setPendingRun] = useState<{ nonce: number; stitch?: boolean; regen?: RegenSpec | null; count?: number; engine?: Engine; format?: VideoFormat; mode?: "dialogue" | "song"; beats?: string; noStitch?: boolean; skipTts?: boolean; skipLipsync?: boolean; noDialogue?: boolean; chain?: boolean; lipsync?: string; songModel?: string; imageMode?: ImageMode } | null>(null);
  // Reattach target for RunPanel: a run that was already active on the server
  // when this page loaded (refresh mid-generation). Restored here — not in
  // RunPanel — so the header bar, sidebar spinners and every generating
  // button flip to generating immediately, before the SSE tail replays.
  const [attachRun, setAttachRun] = useState<{ id: string; scenario: string; folder?: string; stitch?: boolean; regen?: RegenSpec | null; count?: number; startedAt?: number; format?: VideoFormat } | null>(null);
  // Serial run queue: Regen clicks that land while a run is active wait here
  // (the server rejects concurrent runs) and fire one-by-one as each run
  // ends. Only the actively targeted button is disabled — the rest stay
  // clickable so shots can be queued up.
  const [runQueue, setRunQueue] = useState<RunRequest[]>([]);
  const [genProgress, setGenProgress] = useState<GenerationProgress>(emptyProgress);
  // AI Story Director planning progress (analyze + scene batches), lifted from
  // DirectorPage. Feeds ONLY the menu's Progress Status — never the workspace
  // tiles (those keep the generation-only topProgress below, unchanged).
  const [directorProgress, setDirectorProgress] = useState<GenerationProgress>(emptyProgress);
  // Server-side fallback: a run started in another tab (or before a page
  // refresh) leaves this tab's RunPanel idle while the backend — and the
  // Home → Recent Projects card — still report generating. Poll the same
  // dashboard payload so the menu bar shows the same thing.
  const [remoteGen, setRemoteGen] = useState<GenerationProgress | null>(null);
  // Ticking clock so the menu bar's Elapsed/Remaining stay live between the
  // 15s dashboard polls (1s cadence = a real-time countdown).
  const [now, setNow] = useState(() => Date.now());
  // Per-project asset coverage for the Projects sidebar (images/videos/assets
  // in small type on the right of each row). Same dashboard payload as the
  // topbar progress — no extra endpoint.
  const [dashMap, setDashMap] = useState<Map<string, DashboardProject>>(new Map());
  // Global alert/confirm popups (replaces the native window.alert/confirm).
  const dialog = useDialog();

  // Progress Status popup in the top menu bar — the Images / Videos /
  // Overall bars live inside this toggleable window, not inline in the bar.
  const [progressOpen, setProgressOpen] = useState(false);
  useEffect(() => {
    if (!progressOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProgressOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [progressOpen]);

  // Live countdown from a linear pace estimate: estimated total duration
  // minus elapsed time. The old formula (elapsed/done*remaining) froze
  // between polls — and even grew while % was stale; subtracting elapsed
  // makes Remaining tick down every second instead.
  const liveEta = (elapsedMs: number, done: number, total: number): number | null => {
    if (!(elapsedMs > 0) || !(done > 0) || !(total > done)) return null;
    return Math.max(0, Math.round((elapsedMs / done) * total - elapsedMs));
  };
  // Split a total remaining estimate across the Images / Videos rows in
  // proportion to each row's unfinished work (no per-asset timings exist
  // remotely), so both row countdowns tick down live and sum to the total.
  const splitEta = (totalRem: number | null, remA: number, remB: number): [number | null, number | null] => {
    if (totalRem == null || remA + remB <= 0) return [null, null];
    return [
      Math.max(0, Math.round((totalRem * remA) / (remA + remB))),
      Math.max(0, Math.round((totalRem * remB) / (remA + remB))),
    ];
  };
  // Remote Time Remaining for a generating project: live linear pace from
  // real asset counts while assets are landing; historical pace (previous
  // runs) seeds the countdown before the first asset lands so it still
  // ticks in real time instead of sitting at zero.
  const remoteEta = (
    elapsedMs: number,
    imgDone: number, imgTotal: number,
    vidDone: number, vidTotal: number,
  ): { etaMs: number | null; imagesEtaMs: number | null; videosEtaMs: number | null } => {
    const remI = Math.max(0, imgTotal - imgDone);
    const remV = Math.max(0, vidTotal - vidDone);
    let eta = liveEta(elapsedMs, imgDone + vidDone, imgTotal + vidTotal);
    if (eta == null && elapsedMs > 0 && remI + remV > 0) {
      const pace = loadPace();
      if (pace.img != null || pace.vid != null) {
        const est = remI * (pace.img ?? 0) + remV * (pace.vid ?? 0);
        if (est > 0) eta = Math.max(0, Math.round(est - elapsedMs));
      }
    }
    const [imagesEtaMs, videosEtaMs] = splitEta(eta, remI, remV);
    return { etaMs: eta, imagesEtaMs, videosEtaMs };
  };
  // Song-take remaining time for AUDIO (lyrics-to-song) runs: a single take
  // has no per-asset completions to measure, so the countdown is the
  // historical song pace minus elapsed. Null until one take has finished
  // (menu shows dashes — truthful "estimating", never a fake zero).
  const songEta = (elapsedMs: number): number | null => {
    if (!(elapsedMs > 0)) return null;
    const pace = loadSongPace();
    if (pace == null) return null;
    return Math.max(0, Math.round(pace - elapsedMs));
  };
  useEffect(() => {
    if (!remoteGen || genProgress.status === "running") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [remoteGen, genProgress.status]);

  // The run the SERVER reports as active (full shape from GET /api/runs) —
  // independent of this tab's local run state. Powers the "server busy"
  // banner in the Run window and lets any tab attach to a run started
  // elsewhere, so opening the generating project shows full live status
  // (exact regen target, working Stop) instead of a coarse fallback.
  const [serverRun, setServerRun] = useState<Run | null>(null);

  // Dashboard + active-run sync, extracted so project opens (Continue) and
  // run start/finish can trigger it immediately instead of waiting out the
  // poll interval. A failed poll keeps the previous live state — it must
  // never wipe a Generating header back to Ready on a transient error.
  const refreshRemote = useCallback(async () => {
    try {
      const [d, rs] = await Promise.all([
        getDashboard(),
        listRuns().catch(() => [] as Run[]),
      ]);
      setDashMap(new Map((d.projects || []).map((p) => [p.name, p])));
      // Identity-preserving update — a fresh object every poll must not
      // retrigger the interval effect (serverRun.id is a dep there).
      const active = [...rs].reverse().find((r) => r.status === "running") ?? null;
      setServerRun((prev) => {
        if (!active) return prev === null ? prev : null;
        return prev && prev.id === active.id && prev.scenario === active.scenario &&
          prev.startedAt === active.startedAt && (prev.status ?? "running") === active.status
          ? prev
          : active;
      });
      const g = (d.projects || []).find((p) => p.generating);
      if (!g) {
        setRemoteGen(null);
        return;
      }
      const startedAt = g.startedAt ?? null;
      const at = Date.now();
      const elapsedMs = startedAt != null ? Math.max(0, at - startedAt) : 0;
      // AUDIO (song) runs render one take, not scenes: no per-asset pace
      // exists, so the menu countdown runs off the historical song pace.
      // Video path below is untouched.
      if ((g.project_type ?? "VIDEO") === "AUDIO") {
        setRemoteGen({
          ...emptyProgress,
          status: "running",
          audio: true,
          pct: g.progress,
          completed: g.hasSong ? 1 : 0,
          total: 1,
          scene: null,
          totalScenes: null,
          imagesDone: 0,
          imagesTotal: 0,
          videosDone: 0,
          videosTotal: 0,
          etaMs: songEta(elapsedMs),
          imagesEtaMs: null,
          videosEtaMs: null,
          elapsedMs,
          startedAt,
          scenario: g.name,
        });
        return;
      }
      // Linear fallback ETA from real asset counts (no per-asset timings
      // available remotely) — estimated total minus elapsed, split across
      // the Images / Videos rows.
      const imagesDone = (g.refDone ? 1 : 0) + g.imageCount;
      const imagesTotal = 1 + g.sceneCount;
      const videosDone = g.videoCount;
      const videosTotal = g.sceneCount;
      const { etaMs, imagesEtaMs, videosEtaMs } = remoteEta(
        elapsedMs, imagesDone, imagesTotal, videosDone, videosTotal);
      setRemoteGen({
        ...emptyProgress,
        status: "running",
        pct: g.progress,
        scene: null,
        totalScenes: g.sceneCount || null,
        imagesDone,
        imagesTotal,
        videosDone,
        videosTotal,
        etaMs,
        imagesEtaMs,
        videosEtaMs,
        elapsedMs,
        startedAt,
        scenario: g.name,
      });
    } catch {
      // Transient failure (backend hiccup, proxy blip): keep the previous
      // live state. Wiping to null here is what flashed a Generating header
      // back to Ready for no reason.
    }
  }, []);

  // Refresh recovery: if a run is still active on the server (started before
  // this page loaded — refresh, or a run from another tab), restore the run
  // state immediately so the header progress bar and all generating buttons
  // reflect reality, and hand RunPanel the reattach target so it reopens the
  // live SSE tail. The server is serial (one active run max); the latest
  // running record wins. Runs predating the shape fields reattach as a full
  // run — progress still rebuilds from the replayed asset stream.
  useEffect(() => {
    let cancelled = false;
    listRuns()
      .then((rs) => {
        if (cancelled) return;
        const active = [...rs].reverse().find((r) => r.status === "running");
        if (!active) return;
        const regen = active.regen ?? null;
        setRunActive(true);
        setRunScenario(active.scenario);
        setRunFormat(active.format === "vertical" ? "vertical" : "landscape");
        setRegenTarget(regen ? { kind: regen.kind, index: regen.index } : null);
        setAttachRun({
          id: active.id,
          scenario: active.scenario,
          stitch: !!active.stitch,
          regen: regen ? { kind: regen.kind, index: regen.index } : null,
          count: active.count ?? 1,
          startedAt: active.startedAt,
          format: active.format === "vertical" ? "vertical" : "landscape",
        });
        if (active.engine === "wan" || active.engine === "ltx") setEngine(active.engine);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Poll remote state: 5s while anything is active locally or server-side
  // (live header, fast busy-banner clearing), 15s otherwise. Re-running on
  // runActive/serverRun.id also syncs immediately on run start/finish
  // instead of waiting out the interval.
  useEffect(() => {
    refreshRemote();
    const t = setInterval(refreshRemote, runActive || serverRun ? 5000 : 15000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runActive, serverRun?.id, refreshRemote]);

  // Live local run wins; otherwise mirror whatever the server reports as
  // generating (same source as the Home card); otherwise keep local
  // done/error/idle state.
  // Remote fallback is re-derived every tick so Elapsed/Remaining count up
  // live from the server-reported start time between dashboard polls.
  const liveRemoteGen = remoteGen && genProgress.status !== "running"
    ? (() => {
        if (remoteGen.startedAt == null) return remoteGen;
        const elapsedMs = Math.max(0, now - remoteGen.startedAt);
        // Song runs tick off the song pace; video runs keep the exact
        // existing asset-count path.
        if (remoteGen.audio) {
          return { ...remoteGen, elapsedMs, etaMs: songEta(elapsedMs) };
        }
        const { etaMs, imagesEtaMs, videosEtaMs } = remoteEta(
          elapsedMs,
          remoteGen.imagesDone, remoteGen.imagesTotal,
          remoteGen.videosDone, remoteGen.videosTotal);
        return { ...remoteGen, elapsedMs, etaMs, imagesEtaMs, videosEtaMs };
      })()
    : remoteGen;
  const topProgress =
    genProgress.status === "running" ? genProgress : (liveRemoteGen ?? genProgress);
  // Menu-only progress: live local generation first, then whatever the server
  // reports, then Director planning — then the sticky done/error/idle state.
  // Generation priority is exactly as before; director planning only shows
  // when no generation is running anywhere, so Projects behavior is unchanged.
  // The workspace tiles below keep receiving topProgress (generation-only).
  const menuProgress =
    genProgress.status === "running" ? genProgress
    : liveRemoteGen && liveRemoteGen.status === "running" ? liveRemoteGen
    : directorProgress.status === "running" ? directorProgress
    : (liveRemoteGen ?? genProgress);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => localStorage.getItem("ss-sidebar") !== "closed");
  const toggleSidebar = () =>
    setSidebarOpen((o) => {
      localStorage.setItem("ss-sidebar", o ? "closed" : "open");
      return !o;
    });
  const openSidebar = () => {
    setSidebarOpen(true);
    localStorage.setItem("ss-sidebar", "open");
  };
  const openDirectorBoards = () => {
    setDirectorHoverOpen(true);
    void directorBoards().then(setDirectorHoverBoards).catch(() => setDirectorHoverBoards([]));
  };
  // Main vertical menu: icon rail by default, full labels on hover. Pinning
  // keeps it expanded; the choice persists like the other panel toggles.
  const [navPinned, setNavPinned] = useState<boolean>(() => {
    try { return localStorage.getItem("ss-sidenav") === "pinned"; } catch { return false; }
  });
  const toggleNavPinned = () =>
    setNavPinned((p) => {
      try { localStorage.setItem("ss-sidenav", p ? "collapsed" : "pinned"); } catch { /* ignore */ }
      return !p;
    });
  // Right-column panels (AI Craft + Scenario Editor) collapse like the
  // Projects panel, but dock to the RIGHT side. State lives here so the
  // workspace grid can shrink the right column and let the middle expand.
  // Same storage keys the panels used before ("closed" = hidden).
  const [craftOpen, setCraftOpen] = useState<boolean>(() => localStorage.getItem("ss-sec-craft") !== "closed");
  const toggleCraft = () =>
    setCraftOpen((o) => {
      localStorage.setItem("ss-sec-craft", o ? "closed" : "open");
      return !o;
    });
  const [editorOpen, setEditorOpen] = useState<boolean>(() => localStorage.getItem("ss-sec-editor") !== "closed");
  const toggleEditor = () =>
    setEditorOpen((o) => {
      localStorage.setItem("ss-sec-editor", o ? "closed" : "open");
      return !o;
    });
  // Scene Tools fixed dock (find / replace / add-text across all scenes) —
  // mirrors the left Main menu rail: collapsed icon rail, open panel.
  const [toolsOpen, setToolsOpen] = useState<boolean>(() => localStorage.getItem("ss-sec-tools") === "open");
  const toggleTools = () =>
    setToolsOpen((o) => {
      localStorage.setItem("ss-sec-tools", o ? "closed" : "open");
      return !o;
    });
  const rightCollapsed = !craftOpen && !editorOpen;

  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  // Fire now when idle; queue behind the active run otherwise (identical
  // requests already queued are ignored). The engine + format are captured
  // per request so a queued regen still runs under the cut it was asked for.
  const requestRun = (spec: RunRequest) => {
    const item: RunRequest = {
      stitch: !!spec.stitch,
      regen: spec.regen ?? null,
      count: spec.count ?? 1,
      engine: spec.engine ?? engine,
      format: spec.format ?? "landscape",
      mode: spec.mode,
      beats: spec.beats,
      skipTts: !!spec.skipTts,
      skipLipsync: !!spec.skipLipsync,
      noStitch: !!spec.noStitch,
      imageMode: spec.imageMode,
      lipsync: spec.lipsync,
      noDialogue: !!spec.noDialogue,
      chain: !!spec.chain,
      songModel: spec.songModel,
    };
    if (runActive) {
      setRunQueue((q) => (q.some((x) => sameRequest(x, item)) ? q : [...q, item]));
    } else {
      setPendingRun({ nonce: Date.now(), ...item });
    }
  };

  // Drain the queue serially: each run end fires the next request (StrictMode
  // safe — the shift happens in the effect body, not a state updater).
  const runActivePrev = useRef(false);
  useEffect(() => {
    if (runActivePrev.current && !runActive && runQueue.length > 0) {
      const [next, ...rest] = runQueue;
      setRunQueue(rest);
      setPendingRun({ nonce: Date.now(), ...next });
    }
    runActivePrev.current = runActive;
  }, [runActive, runQueue]);

  // `format` pins the regen to a cut (the Reel browser passes "vertical" so
  // a vertical regen renders into the _vertical dir; default = main cut).
  const handleRegen = (kind: AssetKind, index: number | null, format?: VideoFormat) =>
    requestRun({ regen: { kind, index: index ?? undefined }, ...(format ? { format } : {}) });

  // Bulk regenerate checked Keyframes → clips scenes: one queued run per
  // asset (serial drain, old versions kept). "both" queues keyframe + clip
  // per scene in story order so each clip rebuilds from its fresh keyframe.
  const handleBulkRegen = (kind: "keyframe" | "clip" | "both", indices: number[], format?: VideoFormat) => {
    const scenes = [...new Set(indices.filter((n) => Number.isFinite(n) && (n as number) > 0))].sort((a, b) => a - b);
    if (scenes.length === 0) return;
    const items: RunRequest[] = [];
    for (const n of scenes) {
      if (kind === "both") {
        items.push({ regen: { kind: "keyframe", index: n }, ...(format ? { format } : {}) });
        items.push({ regen: { kind: "clip", index: n }, ...(format ? { format } : {}) });
      } else {
        items.push({ regen: { kind, index: n }, ...(format ? { format } : {}) });
      }
    }
    if (runActive) {
      setRunQueue((q) => {
        const next = [...q];
        for (const item of items) {
          if (!next.some((x) => sameRequest(x, item))) next.push(item);
        }
        return next;
      });
    } else {
      const [first, ...rest] = items;
      setRunQueue((q) => {
        const next = [...q];
        for (const item of rest) {
          if (!next.some((x) => sameRequest(x, item))) next.push(item);
        }
        return next;
      });
      setPendingRun({ nonce: Date.now(), ...first });
    }
  };

  const handleBulkDeleteMedia = async (scenario: string, indices: number[]) => {
    if (!scenario || indices.length === 0) return;
    const unique = [...new Set(indices)].sort((a, b) => a - b);
    const ok = await dialog.confirm(
      `This permanently deletes every generated keyframe image and clip video version for ${unique.length} selected beat${unique.length === 1 ? "" : "s"}. Image prompts, video prompts, reference images, and final cuts are kept.`,
      { title: `Delete generated media for ${unique.length} beat${unique.length === 1 ? "" : "s"}?`, tone: "error", okText: "Delete media", cancelText: "Keep media" }
    );
    if (!ok) return;
    try {
      await deleteBeatMedia(scenario, unique);
      refresh();
    } catch (e) {
      await dialog.alert(e instanceof Error ? e.message : String(e), { title: "Could not delete generated media", tone: "error" });
      throw e;
    }
  };

  // Cross-navigation between Keyframes → clips and the Scenario Editor:
  // scrolls to the matching scene container and flashes it once so it is
  // easy to spot. Opening the editor first when it is collapsed (its beats
  // are unmounted while hidden, so the scroll waits a tick for them).
  const gotoScene = useCallback((target: "editor" | "clip", n: number) => {
    const flash = (el: HTMLElement | null) => {
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.remove("flash");
      void el.offsetWidth;
      el.classList.add("flash");
      window.setTimeout(() => el.classList.remove("flash"), 1700);
    };
    if (target === "editor") {
      if (!editorOpen) toggleEditor();
      window.setTimeout(() => flash(document.getElementById(`beat-${n}`)), 120);
    } else {
      flash(document.getElementById(`shot-${n}`));
    }
  }, [editorOpen, toggleEditor]);

  // "Apply to All Scene" popup (AI merge): the popup already ran the per-scene
  // LLM merge and hands back the merged sequence + the edited master text.
  // Persist exactly that (keyframe prompts only — motion untouched upstream).
  // Drafts update locally and persist on the next explicit Save; saved
  // projects persist immediately as a new version, like Story Board edits.
  // The edited master also becomes the stored referencePrompt so the next
  // added scene starts with the new text.
  const applyAiSequence = async (next: Beat[], newMaster: string): Promise<{ applied: number; saved: boolean }> => {
    if (!editor) return { applied: 0, saved: false };
    const m = String(newMaster ?? "").trim();
    const base: Scenario = draft ? draft.config : { ...editor.config, ...overrides };
    const before = Array.isArray(base.sequence) ? base.sequence : [];
    if (before.length === 0 || next.length === 0) return { applied: 0, saved: false };
    let applied = 0;
    next.forEach((b, i) => {
      if (JSON.stringify(b ?? null) !== JSON.stringify(before[i] ?? null)) applied++;
    });
    const withMaster: Scenario = m && m !== String(base.referencePrompt ?? "").trim()
      ? { ...base, referencePrompt: m, sequence: next }
      : { ...base, sequence: next };
    if (applied === 0) {
      // No scene changed, but the master text itself may be new — still store
      // it so the box + next scenes carry the addition.
      if (m && m !== String(base.referencePrompt ?? "").trim()) {
        if (draft) {
          setDraft({ ...draft, config: withMaster });
          return { applied: 0, saved: false };
        }
        await saveScenario(editor.name, withMaster);
        dropEdits();
        const sc = await getScenario(editor.name);
        setCfg(sc.config);
        refreshScenarios().catch(() => {});
        refresh();
      }
      return { applied: 0, saved: false };
    }
    if (draft) {
      setDraft({ ...draft, config: withMaster });
      return { applied, saved: false };
    }
    await saveScenario(editor.name, withMaster);
    // The save folded the card overrides in — drop them so the cards fall
    // back to the freshly saved config.
    dropEdits();
    const sc = await getScenario(editor.name);
    setCfg(sc.config);
    refreshScenarios().catch(() => {});
    refresh();
    return { applied, saved: true };
  };

  // Legacy plain append behind the old direct button (kept for compat —
  // the popup flow above persists the AI-merged sequence instead).
  const applyMasterToScenes = async (master: string): Promise<{ applied: number; saved: boolean }> => {
    if (!editor) return { applied: 0, saved: false };
    const m = String(master ?? "").trim();
    if (!m) return { applied: 0, saved: false };
    // Fold unsaved card edits (reference prompt, description, ...) into the
    // base config first — otherwise this save would persist a stale
    // referencePrompt and wipe the user's Generate Reference edit in the DB.
    const base: Scenario = draft ? draft.config : { ...editor.config, ...overrides };
    const before = Array.isArray(base.sequence) ? base.sequence : [];
    if (before.length === 0) return { applied: 0, saved: false };
    const r = await fetch("/api/apply-master", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: base, master: m }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || "apply failed");
    const next: Beat[] = Array.isArray(d.sequence) ? d.sequence : [];
    let applied = 0;
    next.forEach((b, i) => {
      if (JSON.stringify(b ?? null) !== JSON.stringify(before[i] ?? null)) applied++;
    });
    if (applied === 0) return { applied: 0, saved: false };
    if (draft) {
      setDraft({ ...draft, config: { ...base, sequence: next } });
      return { applied, saved: false };
    }
    await saveScenario(editor.name, { ...base, sequence: next });
    // The save folded the card overrides in — drop them so the cards fall
    // back to the freshly saved config.
    dropEdits();
    const sc = await getScenario(editor.name);
    setCfg(sc.config);
    refreshScenarios().catch(() => {});
    refresh();
    return { applied, saved: true };
  };

  // Scene Tools bulk text edit: persist an edited sequence (built by the
  // pure sceneText helpers). Same versioning as Apply to All Scene — drafts
  // update locally and persist on the next explicit Save, saved projects
  // persist immediately as a new version.
  const applySceneSequenceEdit = async (next: Beat[]): Promise<{ applied: number; saved: boolean }> => {
    if (!editor) return { applied: 0, saved: false };
    const base: Scenario = draft ? draft.config : { ...editor.config, ...overrides };
    const before = Array.isArray(base.sequence) ? base.sequence : [];
    let applied = 0;
    next.forEach((b, i) => {
      if (JSON.stringify(b ?? null) !== JSON.stringify(before[i] ?? null)) applied++;
    });
    if (applied === 0) return { applied: 0, saved: false };
    if (draft) {
      setDraft({ ...draft, config: { ...base, sequence: next } });
      return { applied, saved: false };
    }
    await saveScenario(editor.name, { ...base, sequence: next });
    dropEdits();
    const sc = await getScenario(editor.name);
    setCfg(sc.config);
    refreshScenarios().catch(() => {});
    refresh();
    return { applied, saved: true };
  };

  // Generate Reference save-first: the reference-prompt box lives in
  // `overrides` until explicit Save, but generation reads the SAVED prompt
  // (prompts/<name>.json + scenarios/config + projects.master_prompt). Persist
  // the merged config before queueing the ref run so the edited text is what
  // gets generated AND what lands in the database. Without this the DB column
  // kept the old prompt even though the UI showed the new text.
  const handleGenerateRef = async (count: number) => {
    if (draft) return;
    // Reference regens render into the viewed cut (vertical dir on INSTAGRAM).
    const refFormat = cutFormat === "vertical" ? { format: "vertical" as VideoFormat } : {};
    const target = shownName || name;
    if (!target || !cfg) {
      requestRun({ regen: { kind: "ref" }, count, ...refFormat, imageMode });
      return;
    }
    // Never persist a half-switched state.
    if (shownName && shownName !== target) {
      requestRun({ regen: { kind: "ref" }, count, ...refFormat, imageMode });
      return;
    }
    const merged: Scenario = { ...cfg, ...overrides };
    try {
      await saveScenario(target, merged);
      dropEdits();
      setCfg(merged);
      refreshScenarios().catch(() => {});
    } catch (e) {
      await dialog.alert(e instanceof Error ? e.message : String(e), { title: "Could not save reference prompt", tone: "error" });
      return;
    }
    // Server treats an identical config as a no-op (no duplicate version),
    // so saving every time is safe even with no edits.
    requestRun({ regen: { kind: "ref" }, count, ...refFormat });
  };

  // Home -> workspace navigation. The workspace itself is unchanged —
  // opening a project just selects it and switches the view. The nonce
  // forces a refetch even when re-clicking the already-selected project.
  // AUDIO (Create Song) projects open in the song view instead, carrying
  // the project name so the song form + takes load immediately.
  const [songProject, setSongProject] = useState<{ name: string; nonce: number } | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);

  // Delete confirmation popup for the Project bar (styled like the global
  // dialog alerts, with its own flow so the Delete button spins while the
  // deletion runs). `confirmDelete` is the pending project name, if any.
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const requestDelete = (s: string) => {
    if (!deleting) setConfirmDelete(s);
  };

  const doDelete = async () => {
    const s = confirmDelete;
    if (!s || deleting) return;
    setDeleting(true);
    try {
      await deleteScenario(s);
      if (draft && draft.name === s) setDraft(null);
      if (name === s) {
        setName("");
        setShownName("");
        setCfg(null);
        setView("home");
      } else if (shownName === s) {
        setShownName("");
        setCfg(null);
      }
      await refreshScenarios();
      refresh();
    } catch (e) {
      await dialog.alert(e instanceof Error ? e.message : String(e), { title: "Delete failed", tone: "error" });
    } finally {
      setDeleting(false);
      setConfirmDelete(null);
    }
  };

  // The delete popup closes only via its Keep / Delete buttons (no
  // backdrop-click or Escape dismiss — same rule as every other popup).
  useEffect(() => {
    if (!confirmDelete) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [confirmDelete]);
  // Project bar order: create-date descending (newest project first);
  // createdAt when the server knows it, else integer project_id descending
  // (SERIAL creation order), else latest edit. Rows without either sink below.
  const byProjectIdDesc = (a: ScenarioInfo, b: ScenarioInfo) =>
    (b.createdAt ?? -1) - (a.createdAt ?? -1)
    || (b.project_id ?? -1) - (a.project_id ?? -1) || b.mtimeMs - a.mtimeMs;
  // Only positive witnesses link a board to a project: the durable saved-config
  // id (both DB modes) or a matching integer project id. A stale board
  // `scenarioName` is never enough — an independent project that happens to
  // reuse the name must not show up as a Director project.
  const boardLinkedToProject = (board: DirectorBoardMeta, project: ScenarioInfo) =>
    (project.project_id != null && board.project_id === project.project_id)
    || (project.director_board_id != null && String(project.director_board_id) === String(board.id));
  const directorBoardProjectLabel = (board: DirectorBoardMeta) => {
    const linked = scenarios.find((project) => boardLinkedToProject(board, project));
    const name = board.scenarioName || linked?.name || null;
    return name
      ? `${directorDisplayId(board.id)} → ${linked?.display_name || name}`
      : "Project not linked";
  };
  const refreshDirectorProjectProgress = useCallback(async () => {
    try {
      const [projects, boards, dashboard] = await Promise.all([
        listScenarios(), directorBoards(), getDashboard().catch(() => null),
      ]);
      // Dashboard coverage unions every output-folder generation of a project,
      // so it still sees media left in an older folder by a partial migration.
      const dashByName = new Map((dashboard?.projects ?? []).map((p) => [p.name, p]));
      setDirectorHoverBoards(boards);
      const linked = new Map<string, DirectorBoardMeta>();
      for (const project of projects) {
        const matches = boards.filter((board) => boardLinkedToProject(board, project))
          .sort((a, b) => Date.parse(String(b.updatedAt || "")) - Date.parse(String(a.updatedAt || "")));
        if (matches[0]) linked.set(project.name, matches[0]);
      }
      const progressRows = await Promise.all([...linked].map(async ([projectName, board]) => {
        const project = projects.find((candidate) => candidate.name === projectName)!;
        const d = dashByName.get(projectName);
        try {
          const [scenario, outputs] = await Promise.all([
            getScenario(projectName),
            Promise.all((["ltx", "wan"] as const).flatMap((engine) => (["landscape", "vertical"] as const).map((format) =>
              listOutputs(outScenario(folderOf(project, projectName), engine, format))))),
          ]);
          const sequence: Beat[] = Array.isArray(scenario.config.sequence) ? scenario.config.sequence : [];
          const media = sequence.map(() => ({ image: false, video: false }));
          let hasReference = false;
          for (const output of outputs) {
            hasReference ||= Boolean(output.versions?.ref?.length);
            sequence.forEach((_, i) => {
              const beat = output.versions?.beats?.[String(i + 1)];
              if (beat?.keyframe?.length) media[i].image = true;
              if (beat?.clip?.length) media[i].video = true;
            });
          }
          const sceneShots = new Map<string, number[]>();
          sequence.forEach((beat, i) => {
            const n = Number(beat.scene_number);
            const key = Number.isFinite(n) && n > 0 ? String(n) : String(i + 1);
            sceneShots.set(key, [...(sceneShots.get(key) ?? []), i]);
          });
          const mediaSeen = media.some((shot) => shot.image || shot.video);
          let images = media.filter((shot) => shot.image).length;
          let videos = media.filter((shot) => shot.video).length;
          if (d && !mediaSeen) {
            // Frozen folder points at a fresh (empty) folder after re-migrate;
            // the real files live in a sibling generation folder. Dashboard
            // already counted them from disk across the whole family.
            images = d.imageCount ?? 0;
            videos = d.videoCount ?? 0;
            hasReference ||= !!d.refDone;
          }
          const shotsGenerated = mediaSeen
            ? media.filter((shot) => shot.image && shot.video).length
            : Math.min(images, videos);
          const total = sequence.length || board.shots || board.scenes || 0;
          return [projectName, {
            directorId: directorDisplayId(board.id),
            scenesGenerated: mediaSeen
              ? [...sceneShots.values()].filter((indices) => indices.every((i) => media[i].image && media[i].video)).length
              : Math.min(sceneShots.size || board.scenes || total, shotsGenerated),
            scenesTotal: sceneShots.size || board.scenes || 0,
            shotsGenerated,
            shotsTotal: total,
            assetsGenerated: images + videos + (hasReference ? 1 : 0),
            assetsTotal: total * 2 + 1,
            images,
            videos,
          }] as const;
        } catch { return [projectName, null] as const; }
      }));
      const next: typeof directorProjectProgress = {};
      for (const [projectName, row] of progressRows) if (row) next[projectName] = row;
      setDirectorProjectProgress(next);
    } catch { /* project sidebar remains usable if progress data is unavailable */ }
  }, []);
  useEffect(() => {
    void refreshDirectorProjectProgress();
    const timer = window.setInterval(() => void refreshDirectorProjectProgress(), 15000);
    return () => window.clearInterval(timer);
  }, [refreshDirectorProjectProgress]);
  const refreshScenarios = useCallback(async () => {
    const all = await listScenarios();
    const seq = all.filter((s) => s.isSequence).sort(byProjectIdDesc);
    setScenarios(seq);
    void refreshDirectorProjectProgress();
    // Best-effort asset counts for the sidebar (never blocks the list).
    getDashboard()
      .then((d) => setDashMap(new Map((d.projects || []).map((p) => [p.name, p]))))
      .catch(() => {});
    return seq;
  }, [refreshDirectorProjectProgress]);

  // Home -> workspace navigation. The workspace itself is unchanged —
  // opening a project just selects it and switches the view. The nonce
  // forces a refetch even when re-clicking the already-selected project.
  // AUDIO (Create Song) projects open in the song view instead, carrying
  // the project name so the song form + takes load immediately.
  // A background refresh runs on every open so folder/type resolution never
  // uses a stale list (a slug fallback could otherwise point at another
  // project's output dir and show its images/videos on a fresh project).
  const openProject = useCallback((n: string) => {
    const usedAt = Date.now();
    setProjectLastUsedAt(usedAt);
    try { localStorage.setItem(`ss-project-last-used:${n}`, String(usedAt)); } catch { /* storage is optional */ }
    const t = scenarios.find((s) => s.name === n)?.project_type;
    if (t === "AUDIO") {
      setSongProject({ name: n, nonce: Date.now() });
      setView("song");
    } else {
      setDraft(null);
      setLoadError(null);
      setLoadNonce((x) => x + 1);
      setName(n);
      setView("workspace");
    }
    refreshScenarios().catch(() => {});
  }, [scenarios, refreshScenarios]);

  const handleFavorite = async (s: ScenarioInfo) => {    const on = !s.favorite;
    // Optimistic toggle; the star flips in place — row order always stays
    // create-date descending.
    setScenarios((prev) =>
      prev
        .map((x) => (x.name === s.name ? { ...x, favorite: on } : x))
        .sort(byProjectIdDesc)
    );
    try {
      await setFavorite(s.name, on);
    } catch (e) {
      await dialog.alert(e instanceof Error ? e.message : String(e), { title: "Favorite update failed", tone: "error" });
      refreshScenarios();
    }
  };

  useEffect(() => {
    refreshScenarios().catch(() => {});
  }, [refreshScenarios]);

  useEffect(() => {
    if (!name) {
      setCfg(null);
      setShownName("");
      setCfgLoading(false);
      return;
    }
    let cancelled = false;
    // Keep the previous project's content mounted while the new config
    // loads (blanking it here is what made the page flick on every click).
    // `shownName`/`cfg` only flip together once the fetch lands.
    setCfgLoading(true);
    setLoadError(null);
    const req = name;
    getScenario(req)
      .then((r) => {
        if (!cancelled) {
          setCfg(r.config);
          setShownName(req);
          setCfgLoading(false);
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setCfgLoading(false);
        const message = e instanceof Error ? e.message : String(e);
        setLoadError({ name: req, message });
        // Unwedge: fall back to the project still on screen so the sidebar
        // stops spinning on a project that never arrived. (Re-setting the
        // same value is a no-op — e.g. the very first load failing.)
        setName((cur) => (cur === req ? shownRef.current : cur));
      });
    return () => {
      cancelled = true;
    };
  }, [name, loadNonce]);

  useEffect(() => {
    comfyStatus().then(setComfy).catch(() => {});
    getHealth().then(setHealth).catch(() => setHealth(null));
    const t = setInterval(() => {
      comfyStatus().then(setComfy).catch(() => {});
      getHealth().then(setHealth).catch(() => {});
    }, 15000);
    return () => clearInterval(t);
  }, []);

  const handleSave = async (c: Scenario) => {
    const target = draft ? draft.name : (shownName || name);
    // Staged rename: move the whole project first (history travels with it),
    // then save the new content as the next version under the new name.
    const newName = !draft && nameOv && nameOv.trim() !== target ? nameOv.trim() : null;
    if (newName) {
      if (runActive && runScenario === target)
        throw new Error("Stop the active run before renaming.");
      await renameScenario(target, newName);
      await saveScenario(newName, c);
      dropEdits();
      await refreshScenarios();
      const r = await getScenario(newName);
      setCfg(r.config);
      setShownName(newName);
      setName(newName);
      refresh();
      return;
    }
    await saveScenario(target, c);
    // The save already folded the card overrides in — drop them so the cards
    // fall back to the freshly saved config.
    dropEdits();
    if (draft) {
      await refreshScenarios();
      setName(target);
      setShownName(target);
      setCfg(c);
      setDraft(null);
    }
  };

  // Save-first for "Craft scenario": persist the open saved project's
  // current AI Craft edits (description, duration, preset/rules, master
  // prompt + staged rename) as a new version BEFORE the LLM crafts, so
  // crafting always builds on stored project data. Drafts skip this — the
  // craft itself creates their project. Resolves the display name to craft
  // against (null = draft). Throwing aborts the craft with the error shown.
  const persistOpenProject = useCallback(async (): Promise<string | null> => {
    if (draft) return null;
    const target = name || null;
    if (!target) return null;
    // Never persist a half-switched state: the loaded config must belong to
    // the target project, otherwise just craft (server backfills from DB).
    if (!cfg || shownName !== target) return target;
    const merged: Scenario = { ...cfg, ...overrides };
    const newName = nameOv && nameOv.trim() !== target ? nameOv.trim() : null;
    if (newName) {
      if (runActive && runScenario === target)
        throw new Error("Stop the active run before renaming.");
      await renameScenario(target, newName);
      await saveScenario(newName, merged);
      dropEdits();
      await refreshScenarios();
      const r = await getScenario(newName);
      setCfg(r.config);
      setShownName(newName);
      setName(newName);
      refresh();
      return newName;
    }
    await saveScenario(target, merged);
    // The save folded the card overrides in — drop them so the cards fall
    // back to the freshly saved config (PUT is a no-op version-wise when
    // nothing actually changed).
    dropEdits();
    return target;
  }, [draft, name, shownName, cfg, overrides, nameOv, runActive, runScenario, dropEdits, refreshScenarios, refresh]);

  // Craft renders below as an unsaved draft.
  // The project row is already saved in the DB at craft time (with its
  // project_id); explicit "Save scenario" persists everything as v1 with
  // project_assets rows linked by that same project_id.
  const handleCrafted = (n: string, c: Scenario, project_id?: number | null) => {
    const full: Scenario = { ...c };
    // Targeted craft (craftTarget = the open saved scenario): keep the SAME
    // name so explicit Save stores a new *version* of that project (delta
    // rows for changed scenes only) instead of minting a new project.
    const shownForCraft = draft ? draft.name : (shownName || name);
    const inPlace = !draft && !!shownForCraft && n === shownForCraft;
    let target = n;
    if (!inPlace) {
      for (let i = 2; scenarios.some((s) => s.name === target); i++) target = `${n}_${i}`;
    }
    // Server already saved the project under `n` (unique there); if the
    // sidebar needed a _2 suffix, the Save below creates that project row —
    // either way project_assets always carry the right project_id.
    // The fresh draft is a new baseline: drop pending card edits (the draft
    // already carries the brief just crafted) and refill from it.
    dropEdits();
    setDraft({ name: target, config: full, project_id: target === n ? project_id ?? null : null });
    setView("workspace");
  };

  // Workspace content renders from the last fully loaded project (`shown`),
  // never from the just-clicked `name` — name/config flip together when the
  // fetch lands, so the page never shows a half-switched state.
  const editor = draft
    ? { name: draft.name, config: draft.config }
    : cfg && shownName ? { name: shownName, config: cfg } : null;
  // Board summary (Shots / Cinematic / Lip-sync / min total) for the
  // Keyframes → clips card header — the Story Board no longer shows it.
  // Same fallback duration the Story Board uses (unsaved edit wins, else
  // the project default), so the totals always agree.
  const boardSummary: BoardSummary | null = useMemo(() => {
    if (!editor || !Array.isArray(editor.config.sequence)) return null;
    const fb = Number(overrides?.duration ?? editor.config.duration);
    return summarizeBoard(editor.config.sequence, Number.isFinite(fb) && fb > 0 ? fb : 0);
  }, [editor, overrides]);
  // True while the requested project differs from what's on screen (its
  // config is still flying in). Sidebar shows a spinner; content stays put.
  const switching = !draft && (!!cfgLoading || (!!name && name !== shownName));
  // Blank-the-cards gate for the workspace below: true only while the NEWLY
  // selected project differs from what's on screen. Same-project refetches
  // (cfgLoading alone — e.g. re-clicking the open project) keep content.
  const switchingProject = !draft && !!name && name !== shownName;
  // Project whose content is actually on screen right now.
  const contentName = draft ? draft.name : shownName;
  // Immutable storage folder for the on-screen project (outputs/<folder>/).
  // Display names may contain spaces — dirs never do. The server's
  // folder_name wins; the slug fallback applies only while the project list
  // is still loading (empty) — never guess a slug for a name the loaded
  // list doesn't know, since a colliding slug would render ANOTHER
  // project's images/videos on a fresh project. Unknown => "" (empty
  // listing) until the open-triggered refresh lands with the real folder.
  const folderForName = (n: string | null): string => {
    if (!n) return "";
    const hit = scenarios.find((s) => s.name === n);
    if (hit) return folderOf(hit, n);
    return scenarios.length === 0 ? slugFolder(n) : "";
  };
  const contentFolder = draft ? slugFolder(draft.name) : folderForName(shownName);
  // Workspace cut from the Video dropdown: YOUTUBE = landscape main cut,
  // INSTAGRAM = vertical Reel cut. Every project section below follows it;
  // single-cut sections (Reel manager card) unmount instead of showing stale
  // content. Drafts resolve to an empty listing like before.
  const cutFormat: VideoFormat = videoType === "INSTAGRAM" ? "vertical" : "landscape";
  const cutDir = contentFolder ? outScenario(contentFolder, engine, cutFormat) : "";
  const cutFormatParam = cutFormat === "vertical" ? { format: "vertical" as VideoFormat } : {};
  // Storage folder of the active run (dirs the galleries compare against).
  // runScenario stays the display name for display-vs-display checks.
  const activeRun = runActive || !!attachRun || !!serverRun;
  const activeRunScenario = runActive ? runScenario : attachRun?.scenario ?? serverRun?.scenario ?? null;
  const runFolderBase = activeRunScenario ? (runActive ? null : attachRun?.folder ?? serverRun?.folder) ?? folderForName(activeRunScenario) : null;
  const activeRunFormat = runActive ? runFormat : attachRun?.format ?? (serverRun?.format === "vertical" ? "vertical" : "landscape");
  // Unsaved card edits belong to the project on screen — drop them on
  // switch so the next project's saved values show (nothing is lost: the
  // editor only enables Save while its own content is on screen).
  useEffect(() => {
    dropEdits();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentName]);
  // Restore the per-project video facing (Rendered Clip dropdown) when the
  // on-screen project changes — defaulting to the YouTube main cut.
  useEffect(() => {
    try {
      setVideoType(localStorage.getItem(`ss-video-type:${contentFolder}`) === "INSTAGRAM" ? "INSTAGRAM" : "YOUTUBE");
    } catch { setVideoType("YOUTUBE"); }
  }, [contentFolder]);

  // Opening a project (Continue) syncs remote state immediately — the
  // workspace header shows server truth within ~a second even when the last
  // background poll is stale.
  useEffect(() => {
    if (view === "workspace") refreshRemote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, contentName]);

  // Attach to whatever the server reports as running — not just once at page
  // load. A run started after this tab loaded (another tab, a phone, the CLI
  // era) still gives this tab full live status: exact regen target, working
  // Stop, live log. Skipped while a local run owns the panel; a stale target
  // clears once the server no longer reports it (so a later run can attach).
  useEffect(() => {
    if (runActive || !serverRun) return;
    setAttachRun((prev) => {
      if (prev?.id === serverRun.id) return prev;
      const regen = serverRun.regen ?? null;
      return {
        id: serverRun.id,
        scenario: serverRun.scenario,
        folder: serverRun.folder,
        stitch: !!serverRun.stitch,
        regen: regen ? { kind: regen.kind, index: regen.index } : null,
        count: serverRun.count ?? 1,
        startedAt: serverRun.startedAt,
        format: serverRun.format === "vertical" ? "vertical" : "landscape",
      };
    });
  }, [runActive, serverRun]);
  useEffect(() => {
    if (runActive || !attachRun) return;
    if (!serverRun || serverRun.id !== attachRun.id) setAttachRun(null);
  }, [runActive, attachRun, serverRun]);

  const comfyQueue = comfy?.queue
    ? (comfy.queue.queue_running?.length ?? 0) + (comfy.queue.queue_pending?.length ?? 0)
    : 0;

  // Projects panel lists VIDEO projects only — AUDIO (Create Song) projects
  // are opened from Home or the song view's Project picker (openProject
  // routes them to the song view). The full `scenarios` list is kept for
  // lookups (folder resolution, open routing).
  const videoScenarios = scenarios.filter((s) => s.project_type !== "AUDIO");
  const audioScenarios = scenarios.filter((s) => s.project_type === "AUDIO");
  // The sidebar (Projects tab) follows the open view: the Create Song page
  // lists AUDIO projects, every other view lists VIDEO projects — so a
  // Home video card lands on Projects showing videos, and a Home audio
  // card lands on Create Song showing songs.
  const sideScenarios = view === "song" ? audioScenarios : videoScenarios;

  // True only while a reference-only regen run for the shown scenario is
  // active — the Generate Reference button spins on exactly this, not on
  // every unrelated run (full Generate, stitch, beat regen, …).
  const refGenerating =
    runActive && regenTarget?.kind === "ref" && !!contentName && !draft && runScenario === contentName;

  // Icon-only service pills (PostgreSQL / LM Studio / ComfyUI) — the full
  // status text lives in the tooltip + aria-label, not in the pill.
  const dbTip = !health ? "PostgreSQL · checking…" : health.db.up ? "PostgreSQL · connected" : "PostgreSQL · offline";
  const llmTip = !health
    ? "LM Studio · checking…"
    : health.llm.up
      ? "LM Studio · connected"
      : `LM Studio · offline${health.llm.error ? ` — ${health.llm.error}` : ""}`;
  const comfyTip = !comfy
    ? "ComfyUI · checking…"
    : comfy.up
      ? `ComfyUI · online${comfyQueue > 0 ? ` · ${comfyQueue} queued` : ""}${comfy.error ? ` — ${comfy.error}` : ""}`
      : `ComfyUI · offline${comfy.error ? ` — ${comfy.error}` : ""}`;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">
            <IconClapper size={17} />
          </span>
          <span className="brand-name">Sanskriti AI</span>
        </div>
        {/* Primary navigation lives in the left vertical menu (see .sidenav below). */}
        {/* Global generation status — a toggleable "Progress Status" window
            centered in the main menu bar (Sanskriti AI · Home · Projects).
            The Images / Videos / Overall bars live inside the popup, not
            inline in the bar; toggling shows the current progress. */}
        {/* Breadcrumb trail (Home › Current › …) — flows in the free space
            between the brand and the right controls and truncates there; it
            never displaces the Progress Status, which is pinned to the exact
            topbar center (see .topbar-center). Home / parents are clickable. */}
        <div className="topbar-nav">
          {(() => {
            const goHome = () => setView("home");
            const goWorkspace = () => { if (draft || name) setView("workspace"); else setView("home"); };
            const goSong = () => setView("song");
            type Crumb = { key: string; label: string; title?: string; onGo?: () => void; icon?: import("react").ReactNode; tone?: string; current?: boolean; name?: boolean };
            const homeIcon = <IconFolder size={13} aria-hidden="true" />;
            let crumbs: Crumb[];
            if (view === "home") {
              crumbs = [{ key: "home", label: "Home", icon: homeIcon, tone: "ci-home", current: true }];
            } else if (view === "workspace") {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                contentName
                  ? { key: "proj", label: "Projects", title: "Go to Projects workspace", onGo: goWorkspace, icon: <IconClapper size={13} aria-hidden="true" />, tone: "ci-projects" }
                  : { key: "proj", label: "Projects", icon: <IconClapper size={13} aria-hidden="true" />, tone: "ci-projects", current: true },
              ];
              if (contentName) crumbs.push({ key: "name", label: contentName, title: contentName, current: true, name: true });
            } else if (view === "resource") {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                { key: "cur", label: "Resource", icon: <IconDatabase size={13} aria-hidden="true" />, tone: "ci-resource", current: true },
              ];
            } else if (view === "director") {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                { key: "cur", label: "Director", icon: <IconFilm size={13} aria-hidden="true" />, tone: "ci-director", current: true },
              ];
            } else if (view === "movie") {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                { key: "cur", label: "Movie", icon: <IconClapper size={13} aria-hidden="true" />, tone: "ci-director", current: true },
              ];
            } else if (view === "song") {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                songProject?.name
                  ? { key: "song", label: "Create Song", title: "Go to Create Song", onGo: goSong, icon: <IconMusic size={13} aria-hidden="true" />, tone: "ci-song" }
                  : { key: "song", label: "Create Song", icon: <IconMusic size={13} aria-hidden="true" />, tone: "ci-song", current: true },
              ];
              if (songProject?.name) crumbs.push({ key: "name", label: songProject.name, title: songProject.name, current: true, name: true });
            } else if (view === "documentary") {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                { key: "cur", label: "Documentary", icon: <IconClipboard size={13} aria-hidden="true" />, tone: "ci-documentary", current: true },
              ];
            } else if (view === "settings") {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                { key: "cur", label: "Prompt Settings", icon: <IconBlocks size={13} aria-hidden="true" />, tone: "ci-components", current: true },
              ];
            } else if (view === "database") {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                { key: "cur", label: "Database", icon: <IconDatabase size={13} aria-hidden="true" />, tone: "ci-database", current: true },
              ];
            } else {
              crumbs = [
                { key: "home", label: "Home", title: "Go to Home", onGo: goHome, icon: homeIcon, tone: "ci-home" },
                { key: "cur", label: "Components", icon: <IconBlocks size={13} aria-hidden="true" />, tone: "ci-components", current: true },
              ];
            }
            return (
              <nav className="crumbs" aria-label="Breadcrumb">
                {crumbs.map((c, i) => (
                  <span key={c.key} className="crumb-seg">
                    {i > 0 && <span className="crumb-sep" aria-hidden="true">›</span>}
                    {c.onGo && !c.current ? (
                      <button type="button" className="crumb crumb-link" onClick={c.onGo} title={c.title ?? c.label}>
                        {c.icon && <span className={`crumb-ico ${c.tone ?? ""}`} aria-hidden="true">{c.icon}</span>}
                        <span className={c.name ? "crumb-name" : undefined}>{c.label}</span>
                      </button>
                    ) : (
                      <span className={`crumb crumb-current${c.current ? " is-current" : ""}`} aria-current={c.current ? "page" : undefined} title={c.title ?? c.label}>
                        {c.icon && <span className={`crumb-ico ${c.tone ?? ""}`} aria-hidden="true">{c.icon}</span>}
                        <span className={c.name ? "crumb-name" : undefined}>{c.label}</span>
                      </span>
                    )}
                  </span>
                ))}
              </nav>
            );
          })()}
        </div>
        {/* Progress Status — pinned to the exact horizontal center of the
            topbar (absolute centering in CSS); the breadcrumb above only
            uses leftover space and can never move it. Minimize (expand /
            collapse) behavior is unchanged. */}
        <div className="topbar-center">
          <button
            className={`topnav-btn progress-toggle ${progressOpen ? "on" : ""}${menuProgress.status === "running" ? " is-running" : ""}`}
            onClick={() => setProgressOpen((o) => !o)}
            aria-expanded={progressOpen}
            aria-haspopup="dialog"
            title={menuProgress.status === "running"
              ? `Generating ${menuProgress.scenario || "scenes"} — ${Math.round(menuProgress.pct)}% — Remaining ${formatDuration(menuProgress.etaMs)} — click to ${progressOpen ? "hide" : "show"} progress`
              : `Progress Status — click to ${progressOpen ? "hide" : "show"} progress`}
          >
            <span
              className={`dot progress-toggle-dot status-${menuProgress.status}${menuProgress.status === "running" ? " pulse" : ""}`}
              aria-hidden="true"
            />
            <span>Progress Status</span>
            {menuProgress.status === "running" && (
              <>
                <span className="progress-toggle-pct">{Math.round(menuProgress.pct)}%</span>
                {menuProgress.total > 0 && (
                  <span
                    className="progress-toggle-files"
                    title={`${menuProgress.completed} of ${menuProgress.total} ${menuProgress.unit ?? "files"} processed, ${Math.max(0, menuProgress.total - menuProgress.completed)} remaining`}
                  >
                    {menuProgress.completed}/{menuProgress.total} {menuProgress.unit ?? "files"} · {Math.max(0, menuProgress.total - menuProgress.completed)} left
                  </span>
                )}
                <span
                  className="progress-toggle-eta"
                  title={`Remaining ${formatDuration(menuProgress.etaMs)}`}
                >
                  ⏳ {formatDuration(menuProgress.etaMs)}
                </span>
              </>
            )}
            <span className={`progress-toggle-caret${progressOpen ? " open" : ""}`} aria-hidden="true"><IconChevronDown size={12} /></span>
            {menuProgress.status !== "idle" && (
              <span className="progress-toggle-track" aria-hidden="true">
                <span
                  className={`progress-toggle-fill status-${menuProgress.status}${menuProgress.status === "running" ? " sweep" : ""}`}
                  style={{ width: `${Math.min(100, Math.max(0, menuProgress.pct))}%` }}
                />
              </span>
            )}
          </button>
          {progressOpen && (
            <>
              <div
                className="progress-window-overlay"
                onClick={() => setProgressOpen(false)}
                aria-hidden="true"
              />
              <div
                className="progress-window"
                role="dialog"
                aria-modal="false"
                aria-label="Progress Status"
              >
                <div className="progress-window-head">
                  <span className="progress-window-title">Progress Status</span>
                  <span className="spacer" />
                  <button
                    className="icon-btn progress-window-close"
                    onClick={() => setProgressOpen(false)}
                    title="Close progress status"
                    aria-label="Close progress status"
                  >
                    ✕
                  </button>
                </div>
                <div className="progress-window-body">
                  <GenerationProgressBar progress={menuProgress} compact />
                </div>
              </div>
            </>
          )}
        </div>
        <div className="topbar-center-image-mode">
          <select
            className="topbar-select"
            value={imageMode}
            onChange={(e) => setImageMode(e.target.value as ImageMode)}
            aria-label="Image mode"
            title="Image workflow — every generated image (project keyframes + the Kids library's reference stills) is rendered with the selected workflow"
          >
            <option value="flux">Flux t2i</option>
            <option value="flux_text_image">Flux Text to Image</option>
            <option value="flux_reference_image">Flux Reference Image</option>
          </select>
        </div>
        <div className="topbar-right">
          <div className="topbar-health" role="status" aria-label="Service status">
            <span className={`pill svc svc-db ${health ? (health.db.up ? "ok" : "err") : ""}`} title={dbTip} aria-label={dbTip}>
              <IconDatabase size={14} />
              <span className="svc-code" aria-hidden="true">PG</span>
              <span className={`dot st-${!health ? "wait" : health.db.up ? "ok" : "err"}${health?.db.up ? " pulse" : ""}`} aria-hidden="true" />
            </span>
            <span className={`pill svc svc-llm ${health ? (health.llm.up ? "ok" : "err") : ""}`} title={llmTip} aria-label={llmTip}>
              <IconSparkles size={14} />
              <span className="svc-code" aria-hidden="true">LM</span>
              <span className={`dot st-${!health ? "wait" : health.llm.up ? "ok" : "err"}${health?.llm.up ? " pulse" : ""}`} aria-hidden="true" />
            </span>
            <span className={`pill svc svc-comfy ${comfy ? (comfy.up ? "ok" : "err") : ""}`} title={comfyTip} aria-label={comfyTip}>
              <IconClapper size={14} />
              <span className="svc-code" aria-hidden="true">CF</span>
              <span className={`dot st-${!comfy ? "wait" : comfy.up ? "ok" : "err"}${comfy?.up ? " pulse" : ""}`} aria-hidden="true" />
              {comfyQueue > 0 && <span className="svc-count" aria-hidden="true">{comfyQueue}</span>}
            </span>
          </div>
          <button
            className="icon-btn theme-toggle"
            onClick={onToggleTheme}
            title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          >
            {theme === "dark" ? <IconSun size={15} /> : <IconMoon size={15} />}
          </button>
          {/* Single theme box: 1st picker = theme background color, 2nd =
              button colors (both for the current mode — switching modes
              reloads them). Picking only stages — the ✓ icon implements the
              staged colors, the ⟳ icon resets to dark theme + red buttons. */}
          <div className="theme-box" role="group" aria-label="Theme colors">
            <label className="theme-color pick-only" title={`Theme background (staged) ${draftBg || boxBgFallback} — Apply to implement`}>
              <span
                className="theme-color-swatch"
                aria-hidden="true"
                style={{ background: draftBg || boxBgFallback }}
              />
              <input
                type="color"
                value={draftBg || boxBgFallback}
                onChange={(e) => onDraftBg(e.target.value)}
                aria-label="Stage the theme background color (Apply to implement)"
              />
            </label>
            <label className="theme-color pick-only" title={`Button color (staged) ${draftBtn || boxBtnFallback} — Apply to implement`}>
              <span
                className="theme-color-swatch as-btn"
                aria-hidden="true"
                style={{ background: draftBtn || boxBtnFallback }}
              />
              <input
                type="color"
                value={draftBtn || boxBtnFallback}
                onChange={(e) => onDraftBtn(e.target.value)}
                aria-label="Stage the button color (Apply to implement)"
              />
            </label>
            <button
              className="theme-apply"
              onClick={onApplyThemeBox}
              disabled={!canApplyThemeBox}
              title={canApplyThemeBox ? "Apply the staged theme colors" : "No unapplied theme changes"}
              aria-label="Apply the staged theme colors"
              type="button"
            >
              <IconCheck size={13} aria-hidden="true" />
            </button>
            <button
              className="theme-reset"
              onClick={onResetTheme}
              title="Reset to default — dark theme with red buttons"
              aria-label="Reset to default dark theme with red buttons"
              type="button"
            >
              <IconRefresh size={13} aria-hidden="true" />
            </button>
          </div>
          <div className="user-chip" title={`Signed in as ${user ?? "Guest"}`}>
            <span className="user-avatar">{(user ?? "Guest").slice(0, 1).toUpperCase()}</span>
            <span className="user-name">{user ?? "Guest"}</span>
            <button className="icon-btn" onClick={onLogout} title="Sign out" aria-label="Sign out">
              <IconLogOut size={14} />
            </button>
          </div>
        </div>
      </header>

      {/* App body: left vertical menu + content shell. The sidenav owns the
          primary navigation (Home → Database); the topbar keeps brand,
          Progress Status and service/user controls only. */}
      <div className={`app-body${navPinned ? " nav-pinned" : ""}`}>
        <nav className={`sidenav${navPinned ? " pinned" : ""}`} aria-label="Primary">
          <div className="sidenav-group">
            <span className="sidenav-caption">Menu</span>
            <button
              className={`sidenav-btn nav-home ${view === "home" ? "on" : ""}`}
              onClick={() => setView("home")}
              aria-current={view === "home" ? "page" : undefined}
              title="Home"
            >
              <span className="sidenav-icon"><IconFolder size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Home</span>
            </button>
            <button
              className={`sidenav-btn nav-projects ${view === "workspace" ? "on" : ""}`}
              onMouseEnter={openSidebar}
              onClick={() => {
                draft || name ? setView("workspace") : setView("home");
                openSidebar();
              }}
              aria-current={view === "workspace" ? "page" : undefined}
              title={draft ? `Workspace: ${draft.name} (unsaved)` : name ? `Workspace: ${name}` : "Open a project from Home first"}
            >
              <span className="sidenav-icon"><IconClapper size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Projects</span>
            </button>
            <button
              className={`sidenav-btn nav-resource ${view === "resource" ? "on" : ""}`}
              onClick={() => setView("resource")}
              aria-current={view === "resource" ? "page" : undefined}
              title="Open the Resource page"
            >
              <span className="sidenav-icon"><IconDatabase size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Resource</span>
            </button>
            <button
              className={`sidenav-btn nav-director ${view === "director" ? "on" : ""}`}
              onMouseEnter={openDirectorBoards}
              onClick={() => setView("director")}
              aria-current={view === "director" ? "page" : undefined}
              title="Open the Director view"
            >
              <span className="sidenav-icon"><IconFilm size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Director</span>
            </button>
            <button
              className={`sidenav-btn nav-movie ${view === "movie" ? "on" : ""}`}
              onClick={() => setView("movie")}
              aria-current={view === "movie" ? "page" : undefined}
              title="Open the blank Movie page"
            >
              <span className="sidenav-icon"><IconClapper size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Movie</span>
            </button>
            <button
              className={`sidenav-btn nav-song ${view === "song" ? "on" : ""}`}
              onClick={() => setView("song")}
              aria-current={view === "song" ? "page" : undefined}
              title="Open the Create Song view"
            >
              <span className="sidenav-icon"><IconMusic size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Create Song</span>
            </button>
            <button
              className={`sidenav-btn nav-documentary ${view === "documentary" ? "on" : ""}`}
              onClick={() => setView("documentary")}
              aria-current={view === "documentary" ? "page" : undefined}
              title="Open the Documentary view"
            >
              <span className="sidenav-icon"><IconClipboard size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Documentary</span>
            </button>
            <button
              className={`sidenav-btn nav-reference ${view === "reference" ? "on" : ""}`}
              onClick={() => setView("reference")}
              aria-current={view === "reference" ? "page" : undefined}
              title="Open the Reference Images test page"
            >
              <span className="sidenav-icon"><IconImage size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Reference Images</span>
            </button>
            <button
              className={`sidenav-btn nav-components ${view === "components" ? "on" : ""}`}
              onClick={() => setView("components")}
              aria-current={view === "components" ? "page" : undefined}
              title="Open the Components view"
            >
              <span className="sidenav-icon"><IconBlocks size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Components</span>
            </button>
            <button
              className={`sidenav-btn nav-database ${view === "database" ? "on" : ""}`}
              onClick={() => setView("database")}
              aria-current={view === "database" ? "page" : undefined}
              title="Open the Database view"
            >
              <span className="sidenav-icon"><IconDatabase size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Database</span>
            </button>
            <button
              className={`sidenav-btn nav-settings ${view === "settings" ? "on" : ""}`}
              onClick={() => setView("settings")}
              aria-current={view === "settings" ? "page" : undefined}
              title="Configure reusable Director prompt instructions"
            >
              <span className="sidenav-icon"><IconBlocks size={16} aria-hidden="true" /></span>
              <span className="sidenav-label">Prompt Settings</span>
            </button>
          </div>
          <button
            className="sidenav-pin"
            onClick={toggleNavPinned}
            title={navPinned ? "Collapse menu to icons" : "Pin menu open"}
            aria-label={navPinned ? "Collapse menu to icons" : "Pin menu open"}
            aria-expanded={navPinned}
          >
            <span className={`sidenav-pin-chevron${navPinned ? " pinned" : ""}`} aria-hidden="true">
              <IconChevronDown size={14} />
            </span>
            <span className="sidenav-label">{navPinned ? "Collapse" : "Pin"}</span>
          </button>
        </nav>
        {directorHoverOpen && (
          <aside
            className={`director-hover-panel${navPinned ? " pinned" : ""}`}
            aria-label="Saved Director storyboards"
            onMouseEnter={() => setDirectorHoverOpen(true)}
            onMouseLeave={() => setDirectorHoverOpen(false)}
          >
            <div className="director-hover-head">
              <div><strong>Saved Storyboards</strong><small>Director boards and linked projects</small></div>
              <span>{directorHoverBoards.length}</span>
            </div>
            {directorHoverBoards.length === 0 ? (
              <div className="director-hover-empty">No saved storyboards found</div>
            ) : directorHoverBoards.map((board) => (
              <button
                className="director-hover-item"
                data-selected={directorSelectedBoardId === board.id ? "true" : undefined}
                key={board.id}
                type="button"
                title={`Open ${directorDisplayId(board.id)} · ${board.title} in Director`}
                aria-pressed={directorSelectedBoardId === board.id}
                onClick={() => {
                  setView("director");
                  setDirectorSelectedBoardId(board.id);
                  setDirectorBoardRequest({ id: board.id, nonce: Date.now() });
                  setDirectorHoverOpen(false);
                }}
              >
                <span className="director-hover-item-title"><strong><span className="director-hover-id">{directorDisplayId(board.id)}</span> {board.title}</strong><span className={`director-hover-status ${board.status === "approved" ? "approved" : ""}`}>{board.status}</span></span>
                <span className="director-hover-project">{directorBoardProjectLabel(board)}</span>
                <span className="director-hover-detail">{board.scenes}/{board.sceneCount} scenes</span>
                {board.updatedAt && <time className="director-hover-time">Updated {fmtDateTime(Date.parse(board.updatedAt))}</time>}
              </button>
            ))}
          </aside>
        )}
      {/* Both views stay mounted — the inactive one is hidden, not unmounted —
          so a running generation keeps its live log, progress bar and SSE tail
          (and Craft keeps its spinner) when flipping between Home and the
          workspace. Workspace content renders from the last loaded project,
          so switching projects never unmounts/remounts the page. */}
        <div className={`shell${rightCollapsed ? " no-right" : ""}${view === "resource" ? " is-resource" : ""}${view === "director" ? " is-director" : ""}${view === "movie" ? " is-movie" : ""}${view === "song" ? " is-song" : ""}${view === "documentary" ? " is-documentary" : ""}${view === "database" ? " is-database" : ""}${view === "components" ? " is-components" : ""}`}>
        <div className="home-wrap" style={view !== "home" ? { display: "none" } : undefined}>
          <HomePage
            active={view === "home"}
            onOpen={openProject}
            onProjectsChanged={() => {
              refreshScenarios();
              refresh();
            }}
          />
        </div>
        {/* Resource library — same Projects panel on the left as the
            workspace, library in the middle column. Stays mounted like
            Home/workspace so the top menu (and any running generation) is
            never disturbed; only the visible view swaps. */}
        <div className="col" style={view !== "resource" ? { display: "none" } : undefined}>
          <ViewBoundary name="Resource">
            <ResourcePage onOpenProject={openProject} />
          </ViewBoundary>
        </div>
        <div className="col" style={view !== "director" ? { display: "none" } : undefined}>
          <ViewBoundary name="Director">
            <DirectorPage
              requestedBoard={directorBoardRequest}
              onSelectedBoardChange={setDirectorSelectedBoardId}
              onOpenProject={openProject}
              onProjectsChanged={() => {
                refreshScenarios();
                refresh();
              }}
              onPlanningProgress={setDirectorProgress}
              imageMode={imageMode}
              onImageMode={setImageMode}
            />
          </ViewBoundary>
        </div>
        <div className="col" style={view !== "movie" ? { display: "none" } : undefined} aria-label="Movie">
          <ViewBoundary name="Movie"><MoviePage /></ViewBoundary>
        </div>
        <div className="col" style={view !== "song" ? { display: "none" } : undefined}>
          <ViewBoundary name="Create Song">
            <CreateSongPage
              onOpenProject={openProject}
              focusProject={songProject}
              onProjectsChanged={() => {
                refreshScenarios();
                refresh();
              }}
            />
          </ViewBoundary>
        </div>
        <div className="col" style={view !== "documentary" ? { display: "none" } : undefined}>
          <ViewBoundary name="Documentary">
            <DocumentaryPage
              onOpenProject={openProject}
              onProjectsChanged={() => {
                refreshScenarios();
                refresh();
              }}
            />
          </ViewBoundary>
        </div>
        <div className="col" style={view !== "reference" ? { display: "none" } : undefined}>
          <ViewBoundary name="Reference">
            <ReferenceImagesPage />
          </ViewBoundary>
        </div>
        <div className="col" style={view !== "components" ? { display: "none" } : undefined}>
          <ViewBoundary name="Components">
            <ComponentsPage />
          </ViewBoundary>
        </div>
        <div className="col" style={view !== "settings" ? { display: "none" } : undefined}>
          <ViewBoundary name="Prompt Settings">
            <PromptSettingsPage />
          </ViewBoundary>
        </div>
        <div className="col" style={view !== "database" ? { display: "none" } : undefined}>
          <ViewBoundary name="Database">
            <DatabasePage />
          </ViewBoundary>
        </div>
        {sidebarOpen && view !== "settings" && (
        <aside
          className="sidebar"
          onMouseLeave={() => {
            setSidebarOpen(false);
            localStorage.setItem("ss-sidebar", "closed");
          }}
        >
          <div className="sidebar-head">
            <span>Projects</span>
            <span className="muted sidebar-count">
              {sideScenarios.length}
            </span>
            <span className="spacer" />
            <button
              className="icon-btn sidebar-collapse"
              onClick={toggleSidebar}
              title="Hide projects panel"
              aria-label="Hide projects panel"
            >
              <IconPanel size={15} />
            </button>
          </div>
          <div className="sidebar-list">
            {sideScenarios.length === 0 && (
              <div className="sidebar-empty">
                {view === "song"
                  ? "No songs yet — create one from Create Song."
                  : "No scenarios yet — craft one with the LLM."}
              </div>
            )}
            {sideScenarios.map((s) => {
              const d = dashMap.get(s.name);
              const linkedDirector = directorHoverBoards.find((board) => boardLinkedToProject(board, s));
              const directorId = linkedDirector ? directorDisplayId(linkedDirector.id) : null;
              const linkedProgress = directorProjectProgress[s.name];
              const isAudioRow = s.project_type === "AUDIO";
              const selected = view === "song"
                ? songProject?.name === s.name
                : !draft && name === s.name;
              const loadingThis = switching && name === s.name;
              const assets = d ? (d.refDone ? 1 : 0) + d.imageCount + d.videoCount : null;
              // Fully rendered = every scene's video clip exists (and at
              // least one scene). Live runs show a spinner instead of a tick.
              // Audio rows complete on songs instead of scenes.
              const scenes = d?.sceneCount ?? 0;
              const vids = d?.videoCount ?? 0;
              const songs = d?.songCount ?? 0;
              const running = !!d?.generating;
              const complete = isAudioRow
                ? !!d && !running && songs > 0
                : !!d && !running && scenes > 0 && vids >= scenes;
              const tickTitle = running
                ? "Generating…"
                : !d
                  ? "Render status unavailable"
                  : isAudioRow
                    ? songs > 0
                      ? `${songs} song${songs === 1 ? "" : "s"} rendered`
                      : "No songs yet"
                    : complete
                      ? `Fully rendered — all ${scenes} video${scenes === 1 ? "" : "s"} done`
                      : scenes > 0
                        ? `${vids}/${scenes} videos rendered`
                        : "No scenes yet";
              return (
              <div className={`scenario-row${selected ? " selected" : ""}${loadingThis ? " loading" : ""}${running ? " generating" : ""}`} key={s.name}>
                <button
                  className={`scenario-item ${selected ? "on" : ""}`}
                  onClick={() => openProject(s.name)}
                  title={s.project_id != null ? `#${s.project_id} · ${s.display_name || s.name}` : (s.display_name || s.name)}
                  aria-current={selected ? "page" : undefined}
                >
                  <span className={`scenario-avatar av-${avatarTone(s.name)}`} aria-hidden="true">
                    {loadingThis ? <Spinner size={13} /> : (s.display_name || s.name).slice(0, 1).toUpperCase()}
                  </span>
                  <span className="scenario-main">
                    <span className="scenario-name">
                      {s.project_id != null && (
                        <span className="scenario-id" title={`Project #${s.project_id}`}>#{s.project_id}</span>
                      )}
                      {directorId && (
                        <span className="scenario-id director-id" title={`Linked Director ${linkedDirector?.id}`}>{directorId}</span>
                      )}
                      <span className="scenario-name-text">{s.display_name || s.name}</span>
                    </span>
                    <span className="scenario-date" title={fmtDateTime(s.mtimeMs)}>{fmtDateTime(s.mtimeMs)}</span>
                  </span>
                  <span className="scenario-stats" title={linkedProgress
                    ? `${linkedProgress.directorId} · ${linkedProgress.scenesGenerated}/${linkedProgress.scenesTotal} scenes · ${linkedProgress.shotsGenerated}/${linkedProgress.shotsTotal} shots · ${linkedProgress.assetsGenerated}/${linkedProgress.assetsTotal} assets (${linkedProgress.images} images, ${linkedProgress.videos} videos)`
                    : d
                      ? isAudioRow
                        ? `${songs} song${songs === 1 ? "" : "s"} rendered`
                        : `${assets} assets · ${d.imageCount} images · ${d.videoCount} videos · ${d.sceneCount} scenes`
                      : "Asset counts unavailable"
                  }>
                    {d || linkedProgress ? (
                      isAudioRow ? (
                        <>
                          <span className="stat-line">Songs: <b>{songs}</b></span>
                          <span className="stat-line dim">🎵 AUDIO</span>
                        </>
                      ) : (
                      <>
                        {linkedProgress ? (
                          <>
                            <span className="stat-line">Assets <b>{linkedProgress.assetsGenerated}/{linkedProgress.assetsTotal}</b></span>
                            <span className="stat-line dim">Scenes <b>{linkedProgress.scenesGenerated}/{linkedProgress.scenesTotal}</b></span>
                            <span className="stat-line dim">Shots <b>{linkedProgress.shotsGenerated}/{linkedProgress.shotsTotal}</b></span>
                          </>
                        ) : (
                          <>
                            <span className="stat-line">Assets: <b>{assets ?? 0}</b></span>
                            <span className="stat-line dim">Images: <b>{d?.imageCount ?? 0}</b></span>
                            <span className="stat-line dim">Videos: <b>{d?.videoCount ?? 0}</b></span>
                          </>
                        )}
                      </>
                      )
                    ) : (
                      <span className="stat-line dim">—</span>
                    )}
                  </span>
                  {running ? (
                    <span className="scenario-tick running" title={tickTitle} aria-label={tickTitle}>
                      <Spinner size={11} />
                    </span>
                  ) : d ? (
                    complete ? (
                      <span className="scenario-tick done" title={tickTitle} aria-label={tickTitle}>
                        <IconCheck size={12} />
                      </span>
                    ) : (
                      <span className="scenario-tick pending" title={tickTitle} aria-label={tickTitle} aria-hidden="true">
                        <span className="tick-dot" />
                      </span>
                    )
                  ) : null}
                </button>
                {/* Vertical action stack, last in the row: favorite on top,
                    delete just below. Always visible (never hover-only). */}
                <div className="scenario-actions">
                  <button
                    className={`icon-btn scenario-fav ${s.favorite ? "on" : ""}`}
                    title={s.favorite ? `Unfavorite ${s.name}` : `Favorite ${s.name}`}
                    aria-label={s.favorite ? `Unfavorite ${s.name}` : `Favorite ${s.name}`}
                    onClick={() => handleFavorite(s)}
                  >
                    <IconStar size={13} filled={!!s.favorite} />
                  </button>
                  <button
                    className="icon-btn scenario-del"
                    title={`Delete ${s.name}`}
                    aria-label={`Delete scenario ${s.name}`}
                    onClick={() => requestDelete(s.name)}
                  >
                    <IconTrash size={13} />
                  </button>
                </div>
              </div>
              );
            })}
          </div>
        </aside>
        )}

        <div className="col" style={view !== "workspace" ? { display: "none" } : undefined}>
          {/* Switching projects blanks the project-specific cards (loading
              skeleton) instead of showing the previous project's editor and
              gallery in between — a project with no data shows blank, never
              another project's resources. The error banner and the Rendered
              Clip run console below stay mounted regardless, so a live
              generation (log, assets, progress) survives the switch and is
              still there when you come back to the generating project. */}
          {loadError && (
            <section className="card" role="alert" aria-label="Project load error">
              <div className="card-head">
                <h2>Couldn't load project</h2>
                <span className="spacer" />
                <button
                  className="ghost"
                  onClick={() => setLoadError(null)}
                  title="Dismiss"
                  aria-label="Dismiss load error"
                >
                  Dismiss
                </button>
                <button
                  className="primary"
                  onClick={() => {
                    const retry = loadError.name;
                    setLoadError(null);
                    setName(retry);
                    setLoadNonce((x) => x + 1);
                  }}
                  title={`Retry loading ${loadError.name}`}
                >
                  Retry
                </button>
              </div>
              <p className="err-text">
                "{loadError.name}": {loadError.message}
                {loadError.message === "unauthorized" && " — your session expired, refresh the page and sign in again."}
              </p>
            </section>
          )}
          <RunPanel
            scenario={draft ? "" : contentName}
            folder={draft ? "" : contentFolder}
            projectDisplayName={draft ? draft.name : (scenarios.find((s) => s.name === contentName)?.display_name || contentName)}
            projectLastUsedAt={projectLastUsedAt ?? (scenarios.find((s) => s.name === contentName)?.mtimeMs ?? null)}
            engine={engine}
            onEngine={setEngine}
            imageMode={imageMode}
            onImageMode={setImageMode}
            videoType={videoType}
            onVideoType={changeVideoType}
            onDone={refresh}
            onStatus={(s, sc, regen, format) => {
              setRunActive(s === "running");
              setRunScenario(s === "running" ? sc : null);
              setRunFormat(s === "running" ? (format ?? "landscape") : "landscape");
              // The regen target comes from the run that actually started
              // (reported by RunPanel) — never from a stale pendingRun, so a
              // full Generate run is never mislabelled as a ref/beat regen.
              setRegenTarget(s === "running" ? regen : null);
            }}
            pendingRun={pendingRun}
            attachRun={attachRun}
            serverRun={serverRun}
            onProgress={setGenProgress}
            comfyQueue={comfyQueue}
            runQueue={runQueue}
          />
          {switchingProject ? (
            <section className="card ws-loading" aria-label="Loading project">
              <Spinner size={16} /> Loading {name}…
            </section>
          ) : (
          <>
          {/* Project cards below the run console: Generate Reference, then
              Keyframes → clips, then the Shot List. Each card hides/shows on
              its own toggle. */}
          <GenerateReference
            referencePrompt={overrides.referencePrompt ?? (draft ? draft.config : cfg)?.referencePrompt ?? ""}
            onReferencePromptChange={(v) => patchOverrides({ referencePrompt: v })}
            onGenerateRef={(count) => void handleGenerateRef(count)}
            refBusy={runActive}
            refGenerating={refGenerating}
            isDraft={!!draft}
            isVertical={cutFormat === "vertical"}
            referenceSlot={!draft && contentName ? (
              <OutputGallery
                key={`ref:${cutDir}`}
                // Always the selected project's own cut (cutDir) — never the
                // live run's dir. Following the run here is what kept showing
                // the previous project's references after switching projects
                // (and sent uploads to the wrong project). Live progress
                // still lights up via generatingScenario/generatingFormat
                // below, like the Keyframes card. Dirs are folder-based
                // (immutable storage), never display names.
                scenario={cutDir}
                refreshKey={refreshKey}
                section="reference"
                generatingScenario={runFolderBase}
                generatingFormat={activeRunFormat}
                regenTarget={runActive ? regenTarget : attachRun?.regen ?? serverRun?.regen ?? null}
                runQueue={runQueue}
                onRegen={(kind, index) => handleRegen(kind, index, cutFormat === "vertical" ? "vertical" : undefined)}
                onUploaded={refresh}
              />
            ) : null}
          />
          {!draft && cfg?.director_board_id && <DirectorProjectAssets boardId={cfg.director_board_id} />}
          {/* Keyframes → clips: its own separate section directly below
              Generate Reference (was below the Shot List), with the same
              persisted hide/show toggle as every other card (ss-sec-beats).
              Follows the Video dropdown cut like the rest of the workspace. */}
          <OutputGallery
            key={`beats:${cutDir}`}
            scenario={cutDir}
            refreshKey={refreshKey}
            section="beats"
            generatingScenario={runFolderBase}
            generatingFormat={activeRunFormat}
            regenTarget={runActive ? regenTarget : attachRun?.regen ?? serverRun?.regen ?? null}
            runQueue={runQueue}
            onRegen={(kind, index) => handleRegen(kind, index, cutFormat === "vertical" ? "vertical" : undefined)}
            onBulkRegen={(kind, indices) => handleBulkRegen(kind, indices, cutFormat === "vertical" ? "vertical" : undefined)}
            onBulkDelete={(indices) => handleBulkDeleteMedia(cutDir, indices)}
            onUploaded={refresh}
            totalScenes={editor && Array.isArray(editor.config.sequence) ? editor.config.sequence.length : null}
            beats={editor && Array.isArray(editor.config.sequence) ? editor.config.sequence : null}
            onPromptChange={async (beatIndex, kind, prompt) => {
              if (!editor) throw new Error("No project is open");
              const base: Scenario = draft ? draft.config : { ...editor.config, ...overrides };
              const sequence = Array.isArray(base.sequence) ? [...base.sequence] : [];
              const beat = sequence[beatIndex - 1];
              if (!beat) throw new Error(`Beat ${beatIndex} was not found`);
              sequence[beatIndex - 1] = { ...beat, [kind === "image" ? "image" : "motion"]: prompt };
              const result = await applySceneSequenceEdit(sequence);
              if (!result.applied) throw new Error("Prompt was not changed");
            }}
            progress={topProgress}
            onGotoEditorScene={(n) => gotoScene("editor", n)}
            summary={boardSummary}
            projectName={contentName}
            displayName={cfg?.display_name || contentName}
            dialogueEngine={engine}
            dialogueFormat={cutFormat}
            onDialogueSaved={() => {
              // Dialogue edits write a new scenario version server-side —
              // reload the config so the board summary + Story Board agree,
              // then re-list outputs.
              const t = contentName;
              if (t && !draft) {
                getScenario(t).then((r) => setCfg(r.config)).catch(() => {});
                refreshScenarios().catch(() => {});
              }
              refresh();
            }}
          />
          {editor && (
            <ShotList
              name={editor.name}
              folder={contentFolder}
              engine={engine}
              format={cutFormat}
              videoType={videoType}
              config={editor.config}
              overrides={overrides}
              isDraft={!!draft}
              onDraftChange={(next) => setDraft((d) => (d ? { ...d, config: next } : d))}
              onChanged={(next) => {
                setCfg(next);
                refreshScenarios().catch(() => {});
                refresh();
              }}
              refreshKey={refreshKey}
              generatingScenario={runFolderBase}
              generatingFormat={runActive ? runFormat : null}
              regenTarget={runActive ? regenTarget : null}
              progress={topProgress}
              comfyQueue={comfyQueue}
              onRegen={(kind, index) => handleRegen(kind, index, cutFormat === "vertical" ? "vertical" : undefined)}
              onStitch={() => requestRun({ stitch: true, ...cutFormatParam })}
              onDialogue={(index) => requestRun({ mode: "dialogue", beats: String(index), noStitch: true, ...cutFormatParam })}
              runBusy={runActive || !!serverRun}
              runQueue={runQueue}
            />
          )}
          {/* Reel manager card: only on the INSTAGRAM cut — the scenes
              themselves browse in the sections above (they follow the cut).
              YouTube hides this card entirely (not rendered). */}
          {!draft && contentName && videoType === "INSTAGRAM" && (
            <InstagramCut
              scenario={contentFolder}
              engine={engine}
              refreshKey={refreshKey}
              totalScenes={editor && Array.isArray(editor.config.sequence) ? editor.config.sequence.length : null}
              runBusy={runActive || !!serverRun}
              verticalGenerating={runActive && runFormat === "vertical" && runScenario === contentName}
              onCreate={() => requestRun({ format: "vertical" })}
            />
          )}
          {/* Publishing copy (title / description / hashtags) drafted by the
              local LLM from the open project's story — works for drafts too. */}
          {editor && (
            <VideoMetaPanel
              name={editor.name}
              config={editor.config}
            />
          )}
          </>
          )}
        </div>

        {/* AI Craft + Scenario Editor in the right column. Either panel can
            collapse to a slim rail docked at the RIGHT edge (mirroring the
            Projects rail on the left); when both are hidden the right column
            shrinks to rail width and the middle section expands. */}
        <div className={`col right-col${rightCollapsed ? " rails-only" : ""}`} style={view !== "workspace" ? { display: "none" } : undefined}>
          <CraftPanel
            open={craftOpen}
            onToggle={toggleCraft}
            onCrafted={handleCrafted}
            craftTarget={!draft && name ? name : null}
            source={contentName ? {
              name: contentName,
              description: (draft ? draft.config : cfg)?.description ?? "",
              duration: (draft ? draft.config : cfg)?.duration ?? null,
              presetId: (draft ? draft.config : cfg)?.presetId ?? DEFAULT_PRESET_ID,
              presetRules: overrides.presetRules ?? (draft ? draft.config : cfg)?.presetRules ?? "",
              masterPrompt: (draft ? draft.config : cfg)?.referencePrompt ?? "",
            } : {
              name: "",
              description: "",
              duration: null,
              presetId: DEFAULT_PRESET_ID,
              presetRules: "",
              masterPrompt: "",
            }}
            isDraft={!!draft}
            syncEpoch={craftEpoch}
            onPatch={patchOverrides}
            onNameChange={setNameOv}
            onBeforeCraft={persistOpenProject}
            sceneCount={editor && Array.isArray(editor.config.sequence) ? editor.config.sequence.length : 0}
            beats={editor && Array.isArray(editor.config.sequence) ? editor.config.sequence : []}
            onApplyAiSequence={applyAiSequence}
            onApplyMaster={applyMasterToScenes}
          />
          {/* Same blank-while-switching rule as the middle column: the editor
              shows the newly selected project's beats only, never the
              previous project's. (CraftPanel above stays mounted so an
              in-flight craft keeps its spinner and results.) */}
          {switchingProject ? (
            <section className="card ws-loading" aria-label="Loading scenario editor">
              <Spinner size={16} /> Loading {name}…
            </section>
          ) : (!editorOpen || switching) && !editor ? (
            !editorOpen ? null : (
            <section className="card ws-loading" aria-label="Loading scenario editor">
              <Spinner size={16} /> Loading {name}…
            </section>
            )
          ) : editor ? (
            // No key={editor.name}: remounting the whole editor on every
            // project click is what flushed inputs/scroll. It resyncs from
            // the new name/config props on its own.
            <ScenarioEditor
              open={editorOpen}
              onToggle={toggleEditor}
              name={editor.name}
              config={editor.config}
              isDraft={!!draft}
              onSave={handleSave}
              overrides={overrides}
              onOverridesClear={dropEdits}
              onGotoClipScene={(n) => gotoScene("clip", n)}
            />
          ) : (
            <section className="card">
              <div className="empty">
                <span className="empty-icon">
                  <IconFolder size={20} />
                </span>
                <span className="empty-title">No scenario selected</span>
                <span className="empty-sub">
                  Pick a scenario from the list, or craft a new one with the AI Craft panel above.
                </span>
              </div>
            </section>
          )}
        </div>
      </div>
      {/* Scene Tools fixed dock on the RIGHT edge — mirrors the left Main
          menu rail. The rail tab is always visible; clicking it slides only
          the container out to the left (over content, nothing shrinks) and
          clicking it again collapses it back. Workspace-only: the tools
          operate on the open project's beats. Hidden while switching
          projects so stale beats never show. */}
      {view === "workspace" && editor && !switchingProject && (
        <aside className={`toolsnav${toolsOpen ? " open" : ""}`} aria-label="Scene Tools">
          <div className="toolsnav-panel" aria-hidden={!toolsOpen}>
            <SceneTools
              open={true}
              onToggle={toggleTools}
              hideToggle
              beats={Array.isArray(editor.config.sequence) ? editor.config.sequence : []}
              onApplySequence={applySceneSequenceEdit}
              onGotoScene={(n) => gotoScene("editor", n)}
            />
          </div>
          <button
            className="toolsnav-tab"
            onClick={toggleTools}
            aria-expanded={toolsOpen}
            title={toolsOpen ? "Collapse Scene Tools" : "Open Scene Tools"}
            aria-label={toolsOpen ? "Collapse Scene Tools" : "Open Scene Tools"}
          >
            <IconSearch size={16} aria-hidden="true" />
            <span className="toolsnav-tab-label" aria-hidden="true">Tools</span>
          </button>
        </aside>
      )}
      </div>{/* /.app-body */}

      {/* Delete confirmation popup for the Project bar — same beautiful
          dialog look as the global alerts (keeps its own flow so the Yes
          button can spin while the deletion runs). */}
      {confirmDelete && (
        <div
          className="dlg-overlay"
          role="alertdialog"
          aria-modal="true"
          aria-label={`Delete project ${confirmDelete}`}
        >
          <div className="dlg-box" data-tone="error" onClick={(e) => e.stopPropagation()}>
            <div className="dlg-icon" data-tone="error" aria-hidden="true">
              <IconTrash size={20} />
            </div>
            <h3 className="dlg-title">Delete "{confirmDelete}"?</h3>
            <p className="dlg-message">
              Its generated outputs will be removed too. This cannot be undone.
            </p>
            <div className="dlg-actions">
              <button
                className="ghost"
                onClick={() => setConfirmDelete(null)}
                disabled={deleting}
                autoFocus
              >
                Keep
              </button>
              <button
                className="danger"
                onClick={() => void doDelete()}
                disabled={deleting}
              >
                {deleting ? <Spinner size={12} /> : <IconTrash size={12} />}
                {deleting ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

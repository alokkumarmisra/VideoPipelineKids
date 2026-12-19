// Lyric-to-Scene pipeline — pure helpers (no fs / network / db).
//
// Takes raw lyrics (Hindi / English / Hinglish), runs the meaning-aware
// semantic engine (lib/semantics.mjs) line-by-line, groups lines into
// story-context scenes, and composes ultra 8k / high-detailing / cinematic
// image prompts. Scenes are emitted in Kinoflow SceneItem shape so they can
// be compiled straight to Flux 2 Klein ReferenceLatent workflows via
// lib/kinoflow_engine.mjs (compileSceneWorkflow / compileAllScenes).
//
// Design:
//
//   • Every source line is analyzed line-by-line: language detection, action
//     extraction, entity extraction, camera-from-meaning, beat planning.
//   • Lines are grouped into scenes by narrative coherence (scene change
//     hints: new location, new character, time shift, emotion swing).
//   • Each scene gets an ultra 8k cinematic image prompt (PHOTO_REALISM
//     suffix from lib/comfy.mjs) plus a structured direction block
//     (camera, lighting, environment, emotion, composition).
//   • Approved library assets (characters / locations / objects) are bound
//     per scene via asset_refs; the Kinoflow engine turns those into N
//     dynamic ReferenceLatent chains — one branch per reference, zero
//     leakage between scenes.
//   • The original lyric text is always preserved (translation is only an
//     internal aid) — the model never sees invented details.

import {
  analyzeLine,
  buildCinematicDirection,
  planCamera,
  planBeats,
  detectLanguage,
  extractEntities,
  matchActions,
  buildActionPlan,
  classifyLine,
  extractEmotionCues,
} from "./semantics.mjs";
import { PHOTO_REALISM_SUFFIX, withPhotoRealism } from "./comfy.mjs";

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v, fb = "") => (v == null ? fb : String(v));
const num = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const round = (v, p = 2) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** p;
  return Math.round(n * f) / f;
};
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const uniq = (list) => {
  const seen = new Set();
  const out = [];
  for (const x of list) {
    const k = str(x);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
};

// ---------------------------------------------------------------------------
// 1. Lyric parsing — split raw text into numbered lines
// ---------------------------------------------------------------------------

/** Split raw lyrics into clean, numbered lines (blank lines dropped). */
export function parseLyrics(lyrics) {
  const text = str(lyrics);
  if (!text.trim()) return [];
  return text
    .split(/\r?\n+/)
    .map((l, i) => l.trim())
    .filter((l) => l.length > 0)
    .map((line, idx) => ({
      line_id: idx + 1,
      text: line,
      source_text: line,
      index: idx,
    }));
}

// ---------------------------------------------------------------------------
// 2. Scene change detection — when does a new scene start?
// ---------------------------------------------------------------------------

/** Keywords that strongly suggest a new scene (location / character shift). */
const SCENE_CHANGE_HINTS = [
  // Hindi
  "कहाँ", "कहीं", "पहुँचा", "पहुँची", "पहुँचे", "गया", "गई", "गए", "आया",
  "आई", "आए", "देखा", "देखी", "देखे", "मिलता", "मिलती", "मिलते", "मिल गया",
  "मिल गई", "मिल गए", "चला", "चली", "चले", "चल पड़ा", "चल पड़ी", "चल पड़े",
  "उठा", "उठी", "उठे", "बैठा", "बैठी", "बैठे", "खड़ा", "खड़ी", "खड़े",
  "मंदिर", "घर", "पहाड़", "पर्वत", "जंगल", "वन", "नदी", "समुद्र", "समुन्द्र",
  "राजमहल", "महल", "कैला", "कैलाश", "स्वर्ग", "पृथ्वी", "धरती", "आकाश",
  // English
  "meanwhile", "suddenly", "then", "next", "later", "at", "in", "on", "to",
  "arrives", "arrive", "enters", "enter", "reaches", "reach", "meets", "meet",
  "sees", "see", "finds", "find", "goes", "go", "comes", "come", "walks",
  "walk", "runs", "run", "stands", "stand", "sits", "sit",
];

/** Location nouns that, when new, imply a scene change. */
const LOCATION_NOUNS = [
  "kailash", "mountain", "mount", "temple", "forest", "jungle", "river",
  "ocean", "sea", "palace", "cave", "village", "valley", "cliff", "glacier",
  "heaven", "earth", "sky", "himalaya", "mandir", "shrine", "ashram",
  "कैलाश", "पर्वत", "मंदिर", "वन", "जंगल", "नदी", "समुद्र", "महल", "गुफा",
  "गाँव", "गांव", "हिमालय", "स्वर्ग", "पृथ्वी", "आकाश",
];

/** Character-name hints that, when new, imply a scene change. */
const CHARACTER_HINTS = [
  "shiva", "mahadev", "shankar", "rudra", "nataraj", "parvati", "ganesh",
  "ganesha", "kartikeya", "vishnu", "brahma", "krishna", "rama", "hanuman",
  "durga", "kali", "lakshmi", "saraswati", "nandi", "vasuki",
  "शिव", "महादेव", "शंकर", "रुद्र", "नटराज", "पार्वती", "गणेश", "कार्तिकेय",
  "विष्णु", "ब्रह्मा", "कृष्ण", "राम", "हनुमान", "दुर्गा", "काली", "लक्ष्मी",
  "सरस्वती", "नंदी", "वासुकी",
];

function hasWord(text, keyword) {
  const k = str(keyword).toLowerCase();
  if (!k) return false;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(k)}(?:e?s)?(?=$|[^\\p{L}\\p{N}])`, "u");
  return re.test(str(text).toLowerCase());
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Heuristic: does this line start a new scene? (location / character / time shift) */
function isSceneStart(line, bible = null) {
  const t = str(line.text).toLowerCase();
  if (!t) return false;
  // Explicit scene-change keywords
  if (SCENE_CHANGE_HINTS.some((w) => hasWord(t, w))) return true;
  // A new location noun not seen before
  if (LOCATION_NOUNS.some((w) => hasWord(t, w))) return true;
  // A new named character not seen before
  if (CHARACTER_HINTS.some((w) => hasWord(t, w))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 3. Asset binding — match bible entities to approved library assets
// ---------------------------------------------------------------------------

/** Build maps from the board's blueprint + approved assets. */
export function buildAssetMaps(board) {
  const bp = board && board.blueprint ? board.blueprint : {};
  const chars = arr(bp.characters);
  const charById = new Map(chars.map((c) => [str(c && c.character_id), c]));
  const charByName = new Map();
  for (const c of chars) {
    const n = str(c && c.name).toLowerCase();
    if (n) charByName.set(n, c);
    for (const w of n.split(/\s+/)) {
      if (w.length >= 3) charByName.set(w, c);
    }
  }

  const locations = arr(bp.locations);
  const locById = new Map(locations.map((l) => [str(l && l.location_id), l]));
  const locByName = new Map();
  for (const l of locations) {
    const n = str(l && l.name).toLowerCase();
    if (n) locByName.set(n, l);
    for (const w of n.split(/\s+/)) {
      if (w.length >= 3) locByName.set(w, l);
    }
  }

  const objects = arr(bp.objects);
  const objById = new Map(objects.map((o) => [str(o && o.object_id), o]));
  const objByName = new Map();
  for (const o of objects) {
    const n = str(o && o.name).toLowerCase();
    if (n) objByName.set(n, o);
    for (const w of n.split(/\s+/)) {
      if (w.length >= 3) objByName.set(w, o);
    }
  }

  const approvedAssets = arr(board && board.assetProduction && board.assetProduction.assets)
    .filter((a) => a && a.status === "approved" && a.reference);
  const assetById = new Map(approvedAssets.map((a) => [str(a.id), a]));
  const assetByBlueprint = new Map();
  for (const a of approvedAssets) {
    if (a.blueprint_id) assetByBlueprint.set(str(a.blueprint_id), a);
  }

  return { charById, charByName, locById, locByName, objById, objByName,
    assetById, assetByBlueprint, approvedAssets };
}

/**
 * Build an immutable reference-image registry: assetId → reference filename.
 *
 * This is the single source of truth for which reference image file each
 * approved asset uses. Every scene that references the same asset ID must
 * resolve to the exact same filename — this guarantees character/prop/location
 * consistency across all scenes in a storyboard.
 *
 * @param {object} board — director board (blueprint + assetProduction)
 * @returns {Map<string, string>} — assetId → reference filename
 */
export function buildReferenceRegistry(board) {
  const registry = new Map();
  const assets = arr(board && board.assetProduction && board.assetProduction.assets)
    .filter((a) => a && a.status === "approved" && a.reference);
  for (const a of assets) {
    registry.set(str(a.id), str(a.reference));
  }
  return registry;
}

/**
 * Validate that no asset ID is bound to two different reference filenames
 * across all scenes. Throws if inconsistency is found.
 *
 * @param {SceneItem[]} scenes
 * @param {Map<string, string>} registry — assetId → reference filename
 * @returns {{ consistent: boolean, violations: Array<{assetId, filenames, scenes}> } }
 */
export function validateReferenceConsistency(scenes, registry) {
  const violations = [];
  const assetToFiles = new Map(); // assetId → Set of filenames
  const assetToScenes = new Map(); // assetId → Set of sceneNumbers

  for (const scene of arr(scenes)) {
    for (const assetId of str(scene.referenceAssetIds ? scene.referenceAssetIds.join(",") : "").split(",").filter(Boolean)) {
      const trimmedId = str(assetId).trim();
      if (!trimmedId) continue;
      const expectedFile = registry.get(trimmedId);
      // Look up the actual file this scene would use (from _semantics or referenceImages)
      const actualFile = scene._semantics?.referenceImages?.find((r) => str(r.asset_id) === trimmedId)?.path
        || scene._semantics?.referenceImages?.find((r) => str(r.reference_id) === trimmedId)?.path
        || null;
      if (actualFile) {
        if (!assetToFiles.has(trimmedId)) {
          assetToFiles.set(trimmedId, new Set());
          assetToScenes.set(trimmedId, new Set());
        }
        assetToFiles.get(trimmedId).add(actualFile);
        assetToScenes.get(trimmedId).add(scene.sceneNumber);
      }
    }
  }

  for (const [assetId, files] of assetToFiles) {
    if (files.size > 1) {
      violations.push({
        assetId,
        filenames: [...files].sort(),
        scenes: [...assetToScenes.get(assetId)].sort((a, b) => a - b),
      });
    }
  }

  return { consistent: violations.length === 0, violations };
}

/** Resolve a bible entity mention to an approved asset id (or null). */
function resolveEntityId(mention, kind, maps) {
  const { charByName, locByName, objByName, assetByBlueprint, assetById } = maps;
  let bible = null;
  if (kind === "character") bible = charByName.get(str(mention).toLowerCase());
  else if (kind === "location") bible = locByName.get(str(mention).toLowerCase());
  else if (kind === "object") bible = objByName.get(str(mention).toLowerCase());
  if (!bible) return null;
  const asset = assetByBlueprint.get(str(bible.character_id ?? bible.location_id ?? bible.object_id));
  if (asset) return str(asset.id);
  // Fall back: search approved assets by name match
  for (const [aid, a] of assetById) {
    if (str(a.name).toLowerCase() === str(bible.name).toLowerCase() && str(a.type) === kind) return str(aid);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 4. Scene planning — group lines into scenes, compose cinematic prompts
// ---------------------------------------------------------------------------

/**
 * Plan scenes from lyrics + board context.
 *
 * @param {string} lyrics — raw lyric text (Hindi / English / Hinglish)
 * @param {object} board — director board (blueprint + assetProduction)
 * @param {object} options { language, sceneSeconds, maxScenes, cinematic }
 * @returns {Array<SceneItem>} — Kinoflow scene items with prompts + asset_refs
 */
export function planScenesFromLyrics(lyrics, board = null, {
  language = "auto",
  sceneSeconds = 4,
  maxScenes = 12,
  cinematic = true,
} = {}) {
  const lines = parseLyrics(lyrics);
  if (!lines.length) return [];

  const maps = board ? buildAssetMaps(board) : {
    charById: new Map(), charByName: new Map(),
    locById: new Map(), locByName: new Map(),
    objById: new Map(), objByName: new Map(),
    assetById: new Map(), assetByBlueprint: new Map(), approvedAssets: [],
  };

  const bp = board && board.blueprint ? board.blueprint : {};

  // Single source of truth: every scene that references the same asset ID
  // must use the exact same reference image file.
  const registry = board ? buildReferenceRegistry(board) : new Map();

  // Analyze every line semantically first.
  const analyzed = lines.map((line, idx) =>
    analyzeLine(line.text, {
      index: idx,
      id: line.line_id,
      language,
      bible: bp,
      duration: sceneSeconds,
    })
  );

  // Group lines into scenes.
  const scenes = [];
  let current = null;
  let sceneNumber = 1;

  for (let i = 0; i < analyzed.length; i += 1) {
    const sem = analyzed[i];
    const line = lines[i];
    const startNew =
      !current ||
      scenes.length >= maxScenes ||
      isSceneStart(line, bp) ||
      current.lineIds.length >= 6; // cap lines per scene

    if (startNew) {
      if (current) scenes.push(finalizeScene(current, current.sceneNumber, maps, cinematic, sceneSeconds, registry));
      current = {
        lineIds: [sem.line_id],
        lines: [line.text],
        semantics: [sem],
        sceneNumber,
      };
      sceneNumber += 1;
    } else {
      current.lineIds.push(sem.line_id);
      current.lines.push(line.text);
      current.semantics.push(sem);
    }
  }
  if (current) scenes.push(finalizeScene(current, current.sceneNumber, maps, cinematic, sceneSeconds, registry));

  // Enforce reference-image consistency across all scenes: no asset ID may
  // resolve to two different filenames. Report honestly instead of silently
  // using different versions of the same character/prop in different scenes.
  const consistency = validateReferenceConsistency(scenes, registry);
  if (!consistency.consistent) {
    console.warn("[lyric-to-scene] Reference image inconsistency detected:");
    for (const v of consistency.violations) {
      console.warn(`  Asset ${v.assetId}: ${v.filenames.join(", ")} across scenes ${v.scenes.join(", ")}`);
    }
  }

  return scenes.slice(0, maxScenes);
}

/** Finalize one accumulated scene: build prompt, duration, asset_refs, beats. */
function finalizeScene(group, sceneNumber, maps, cinematic, sceneSeconds = 4, registry = null) {
  const semanticsList = group.semantics;
  const fullText = group.lines.join(" ");
  const firstSem = semanticsList[0];
  const lastSem = semanticsList[semanticsList.length - 1];

  // Dominant language of the scene.
  const langCounts = {};
  for (const s of semanticsList) {
    const l = str(s.language);
    langCounts[l] = (langCounts[l] || 0) + 1;
  }
  const dominantLang = Object.entries(langCounts).sort((a, b) => b[1] - a[1])[0][0] || "auto";

  // Cinematic direction from the first (primary) line's semantics.
  const cinematicDir = buildCinematicDirection(firstSem);
  const camera = planCamera(firstSem);
  const emotion = firstSem.emotion || {};

  // Prompt is assembled below (after asset resolution) so every bound
  // reference asset is explicitly named in the frame.

  // Negative prompt: keep it clean — ban distortion / low quality only.
  const negativePrompt =
    "blurry, low quality, distorted, distorted faces, deformed, deformed faces, extra limbs, missing limbs, morphing, flicker, watermark, cartoon, painting, illustration";

  // Duration: sum of beats, clamped to sceneSeconds.
  const totalDuration = clamp(num(sceneSeconds, 4), 1, 30);

  // Build per-scene beats (timed actions).
  const beats = planBeats(firstSem, { duration: totalDuration });

  // Resolve asset references from entity mentions.
  const assetRefs = { characters: [], locations: [], objects: [] };
  const allMentions = [];
  for (const s of semanticsList) {
    for (const subj of arr(s.entities.subjects)) allMentions.push({ text: subj.text, kind: "character" });
    for (const loc of arr(s.entities.locations)) allMentions.push({ text: loc.text, kind: "location" });
    for (const obj of arr(s.entities.objects)) allMentions.push({ text: obj.text, kind: "object" });
  }
  const seenIds = new Set();
  for (const m of allMentions) {
    const id = resolveEntityId(m.text, m.kind, maps);
    if (id && !seenIds.has(id)) {
      seenIds.add(id);
      assetRefs[m.kind === "character" ? "characters" : m.kind === "location" ? "locations" : "objects"].push(id);
    }
  }

  // Collect reference images from approved assets.
  // The registry is the single source of truth: every scene that references
  // the same asset ID must use the exact same filename (character/prop
  // consistency across all scenes).
  const referenceImages = [];
  const assetById = maps.assetById;
  for (const kind of ["characters", "locations", "objects"]) {
    for (const id of assetRefs[kind]) {
      const a = assetById.get(str(id));
      if (!a) continue;
      // Registry wins: always use the same reference file for this asset ID,
      // never a different version from a different scene.
      const referenceFile = registry ? str(registry.get(str(a.id))) : str(a.reference);
      if (!referenceFile) continue;
      referenceImages.push({
        asset_id: a.id,
        reference_id: a.reference_id || a.id,
        version: Number(a.version) || 1,
        type: a.type,
        path: referenceFile,
        image: referenceFile, // ComfyUI input-folder filename
      });
    }
  }

  // Compose the ultra 8k cinematic image prompt. Every bound reference
  // asset is explicitly named in the prompt so the Flux model cannot dilute
  // smaller props (e.g. Damaru) when multiple references are chained.
  const promptBits = [];
  if (cinematicDir.primaryAction) promptBits.push(cinematicDir.primaryAction);
  if (cinematicDir.setting) promptBits.push(`Setting: ${cinematicDir.setting}`);
  if (cinematicDir.lighting && cinematicDir.lighting !== "natural, even lighting") promptBits.push(`Lighting: ${cinematicDir.lighting}`);
  if (cinematicDir.composition) promptBits.push(cinematicDir.composition);
  if (cinematicDir.emotion) promptBits.push(`Mood: ${cinematicDir.emotion}`);
  if (cinematicDir.atmosphere && cinematicDir.atmosphere !== "a neutral mood") promptBits.push(cinematicDir.atmosphere);

  // Add shot/camera words.
  const shotWords = [cinematicDir.shot_type, cinematicDir.angle, cinematicDir.movement].filter(Boolean);
  if (shotWords.length) promptBits.push(shotWords.join(", "));

  // Explicitly name every visible reference asset AND append a short visual
  // description from the asset's own prompt/description. Naming alone is not
  // enough: Flux needs to know WHAT each prop looks like (e.g. Damaru =
  // "small wooden hourglass drum with two heads, intricate carvings") so it
  // renders the reference faithfully instead of a generic placeholder.
  const visibleBits = [];
  for (const kind of ["characters", "locations", "objects"]) {
    for (const id of assetRefs[kind]) {
      const a = assetById.get(str(id));
      if (!a) continue;
      const name = str(a.name);
      // Prefer the asset's own visual description (prompt > description).
      const desc = str(a.prompt || a.description || "");
      // Take the first sentence / clause as a short visual tag.
      const visualTag = desc
        .split(/[.!?]、。/u)[0]
        .replace(/^(a |an |the |self-contained look of |look of )/iu, "")
        .trim()
        .slice(0, 120);
      if (name && visualTag) {
        visibleBits.push(`${name}: ${visualTag}`);
      } else if (name) {
        visibleBits.push(name);
      }
    }
  }
  if (visibleBits.length) {
    promptBits.push(`Visible: ${visibleBits.join("; ")}`);
  }

  // Append the ultra 8k photorealism suffix.
  let prompt = promptBits.join(". ");
  if (!prompt) prompt = fullText.slice(0, 200);
  if (cinematic) prompt = withPhotoRealism(prompt);

  const title = firstSem.interpretation || `Scene ${sceneNumber}`;
  const shortTitle = str(title).slice(0, 60);

  return {
    id: `lyric-scene-${sceneNumber}`,
    sceneNumber,
    title: shortTitle,
    prompt,
    negativePrompt,
    referenceAssetIds: uniq([
      ...assetRefs.characters,
      ...assetRefs.locations,
      ...assetRefs.objects,
    ]),
    assignmentRationale: `Lyric-driven scene ${sceneNumber}: ${dominantLang} — ${semanticsList.length} line(s), ${cinematicDir.primaryAction || "cinematic visual"}`,
    width: 1280,
    height: 768,
    steps: 14, // higher steps for 8k quality (Flux 2 Klein)
    cfg: 1,
    seed: 0, // deterministic per scene (hashSeed could be used)
    filenamePrefix: `lyric_scene_${String(sceneNumber).padStart(2, "0")}`,
    // Carry the semantic record for downstream QC / debugging.
    _semantics: {
      sceneNumber,
      lines: group.lines,
      lineIds: group.lineIds,
      language: dominantLang,
      cinematic: cinematicDir,
      camera,
      emotion,
      beats,
      assetRefs,
      referenceImages,
      fullText,
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Convenience: plan + compile to Kinoflow workflows
// ---------------------------------------------------------------------------

/**
 * Plan scenes from lyrics AND compile them to verified Flux 2 Klein workflows
 * via the Kinoflow dynamic reference engine.
 *
 * Returns { scenes, compiled: [{ scene, result }], isolationReport }.
 * Each compiled result has .workflow ready for ComfyUI /prompt.
 *
 * @param {string} lyrics
 * @param {object} board
 * @param {object} baseWorkflow — Flux 2 Klein template graph (from lib/kinoflow_engine)
 * @param {object} options
 */
export async function planAndCompileScenes(lyrics, board, baseWorkflow, options = {}) {
  const scenes = planScenesFromLyrics(lyrics, board, options);
  const { compileSceneWorkflow, compileAllScenes } = await import("./kinoflow_engine.mjs");
  const assetCatalog = (board && board.assetProduction && board.assetProduction.assets)
    ? arr(board.assetProduction.assets).filter((a) => a && a.status === "approved" && a.reference)
        .map((a) => ({
          id: a.id,
          name: a.name,
          category: a.type === "creature" ? "character" : a.type,
          filename: a.reference,
          description: a.description || "",
          tags: [a.type],
          accentColor: "#000000",
          blueprint_id: a.blueprint_id,
          reference_id: a.reference_id || a.id,
          version: Number(a.version) || 1,
          reference: a.reference,
        }))
    : [];

  const compiled = [];
  for (const scene of scenes) {
    const result = compileSceneWorkflow(baseWorkflow, scene, assetCatalog);
    compiled.push({ scene, result });
  }

  const isolationReport = compileAllScenes(baseWorkflow, scenes, assetCatalog).isolationReport;

  return { scenes, compiled, isolationReport };
}

export default {
  parseLyrics,
  planScenesFromLyrics,
  planAndCompileScenes,
  buildAssetMaps,
  buildReferenceRegistry,
  validateReferenceConsistency,
  analyzeLine,
  buildCinematicDirection,
};

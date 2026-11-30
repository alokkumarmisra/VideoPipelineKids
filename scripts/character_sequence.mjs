// CHARACTER SEQUENCE: 1 reference visual -> N keyframe story beats (same subject,
// each keyframe Flux img2img-anchored on the reference image)
// -> each keyframe uploaded + fed to LTX i2v -> stitched final.
// Generic: any prompts/<scenario>.json with the anime_sequence shape.
//
// Prompt JSON shape:
//   { "duration": 3, "referencePrompt": "...",
//     "sequence": [ { "title", "image", "motion" }, ... ] }
//
// Versioning: regenerating an asset writes a new _vN file (previous versions
// are kept). The stitched final always uses the version selected as "main"
// (outputs/<scenario>/state.json; default = latest).
//
// Usage:
//   node scripts/character_sequence.mjs [scenario]           # default: anime_sequence
//   node scripts/character_sequence.mjs [scenario] --stitch  # only re-stitch (from selected mains)
//   node scripts/character_sequence.mjs [scenario] --regen ref
//   node scripts/character_sequence.mjs [scenario] --regen keyframe <beat>
//   node scripts/character_sequence.mjs [scenario] --regen clip <beat>
//   node scripts/character_sequence.mjs [scenario] --vertical  # 9:16 Instagram Reel cut
//     (combines with --stitch / --regen; writes outputs/<scenario>_vertical/)
//   node scripts/character_sequence.mjs [scenario] --no-dialogue  # silent clips only
//     (skips the automatic voice + lip-sync pass even when beats carry dialogue)
//   node scripts/character_sequence.mjs [scenario] --chain  # connected movie:
//     beats N>1 carry seamless-continuation wording so scenes play
//     continuously (devotional Shiv/Ram/Krishna docs). Pixels always stay
//     per-scene (every clip animates its own keyframe).
//     Also auto-enabled by cfg.chainContinuity (devotional boards set it).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildLtxGraph, buildImageGraph,
} from "../lib/comfy.mjs";
import {
  VERTICAL, VERTICAL_FLUX_WIDTH, VERTICAL_FLUX_HEIGHT, VERTICAL_LTX_RATIO, VERTICAL_LTX_MEGAPIXELS,
  normalizeFormat, outDirName, prefixForDir, fileSlug, verticalImagePrompt, verticalMotionPrompt,
} from "../lib/variant.mjs";
import { runSequence, stitchSequence } from "../lib/sequence.mjs";
import { beatTargetDuration } from "../lib/tts.mjs";
import { resolvePromptsJson } from "../lib/config_load.mjs";
import { configSlug } from "../lib/variant.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const scenario = args.find((a) => !a.startsWith("--")) || "anime_sequence";
// --config-name <displayName>: the positional arg is the STORAGE folder
// (outputs/<folder>/, space-free, immutable) while the prompt config lives
// under the display name (prompts/<displayName>.json). The server passes
// both when they differ; CLI use omits the flag (config == storage arg).
const cfgNameIdx = args.indexOf("--config-name");
// --image-mode <value>: image mode ("flux" = fast Flux 2 Klein t2i/img2img,
// "flux_text_image" / "flux_reference_image" = slower Flux.1-dev t2i).
const imageModeIdx = args.indexOf("--image-mode");
const imageMode = imageModeIdx >= 0 && args[imageModeIdx + 1] ? args[imageModeIdx + 1] : "flux";
const cfgName = cfgNameIdx >= 0 && args[cfgNameIdx + 1] ? args[cfgNameIdx + 1] : scenario;
// --vertical: regenerate every asset at 9:16 into outputs/<scenario>_vertical/
// (Instagram Reel cut). Never touches the landscape outputs.
const format = normalizeFormat(args.includes("--vertical") ? VERTICAL : "landscape");
const vertical = format === VERTICAL;
const regenIdx = args.indexOf("--regen");
const regen = regenIdx >= 0
  ? { kind: args[regenIdx + 1], index: Number(args[regenIdx + 2]) || 0 }
  : null;

// Storage identity is SPACE-FREE: the positional arg may be a display name
// in CLI use — the slug is applied idempotently (server-passed folders are
// already slugified, so this is a no-op for server runs).
const storageName = configSlug(scenario);
const cfgPath = resolvePromptsJson(path.join(here, "../prompts"), cfgName);
if (!fs.existsSync(cfgPath)) {
  console.error(`[char] no prompts/${cfgName}.json — available:`);
  console.error("  " + fs.readdirSync(path.join(here, "../prompts")).filter((f) => f.endsWith(".json")).join("\n  "));
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
// Music beds are an extra ComfyUI job per project. Opt in explicitly with
// --music-bed (or cfg.musicBed=true); --no-music-bed / cfg.skipMusicBed win.
if (args.includes("--music-bed")) { cfg.musicBed = true; cfg.skipMusicBed = false; }
if (args.includes("--no-music-bed")) { cfg.musicBed = false; cfg.skipMusicBed = true; }
const outDir = path.resolve(here, `../outputs/${outDirName(storageName, "ltx", format)}`);
const prefix = prefixForDir(outDirName(storageName, "ltx", format));
fs.mkdirSync(outDir, { recursive: true });

const fluxSize = vertical ? { width: VERTICAL_FLUX_WIDTH, height: VERTICAL_FLUX_HEIGHT } : {};
const frame = (prompt) => (vertical ? verticalImagePrompt(prompt) : prompt);
const move = (motion) => (vertical ? verticalMotionPrompt(motion) : motion);
// Flux quality: scenario may request higher steps for photoreal detail
// (documentary devotional boards set fluxSteps=8; default 4 stays fast for
// cartoon/kids). CLI override: --flux-steps N.
const fluxStepsIdx = args.indexOf("--flux-steps");
const fluxSteps = fluxStepsIdx >= 0 && Number(args[fluxStepsIdx + 1])
  ? Math.min(20, Math.max(1, Math.round(Number(args[fluxStepsIdx + 1]))))
  : (Number.isFinite(Number(cfg.fluxSteps)) ? Math.min(20, Math.max(1, Math.round(Number(cfg.fluxSteps)))) : 4);
// Flux.1-dev (flux_text_image) renders properly at its shipped 20 steps;
// explicit --flux-steps / cfg.fluxSteps still win.
const fluxTextSteps = fluxStepsIdx >= 0 && Number(args[fluxStepsIdx + 1])
  ? fluxSteps
  : (Number.isFinite(Number(cfg.fluxSteps)) ? fluxSteps : 20);
const fluxTextSize = vertical ? fluxSize : {};
// The image workflow (the header dropdown's choice) drives the graph, the
// resolution and the step count:
//   "flux"                 -> Flux 2 Klein (1280x768, 4 steps; the only mode
//                             that can anchor on the picked reference image)
//   "flux_text_image"      -> Flux.1-dev GGUF (960x544, 20 steps)
//   "flux_reference_image" -> Flux.1-dev reference-image graph, used EXACTLY
//                             as authored: its own 1920x1024 latent and its
//                             own 20 steps (the project's fluxSteps /
//                             --flux-steps never touch it)
// The vertical (9:16) cut keeps its own size for every mode.
const isRefImage = imageMode === "flux_reference_image";
const imgSize = isRefImage
  ? (vertical ? fluxSize : {})          // {} = the workflow's own 1920x1024
  : imageMode === "flux" ? fluxSize : fluxTextSize;
const imgSteps = isRefImage
  ? undefined                          // the workflow's own 20 steps
  : imageMode === "flux" ? fluxSteps : fluxTextSteps;

const opts = {
  scenario,
  outDir,
  prefix,
  tag: `[char:${scenario}${vertical ? "/vertical" : ""}]`,
  cfg,
  imageMode,
  buildRef: (prompt) =>
    buildImageGraph(imageMode, { prompt: frame(prompt), ...imgSize, prefix: `${storageName}/ref`, steps: imgSteps }),
  buildKeyframe: (prompt, i, refImage) =>
    buildImageGraph(imageMode, { prompt: frame(prompt), ...imgSize, prefix: `${storageName}/seq${i + 1}`, steps: imgSteps, image: refImage }),
  buildClip: (motion, image, i) => buildLtxGraph({
    prompt: move(motion),
    image,
    // LTX native audio must be sized from the storyboard dialogue exactly
    // like the Wan/dialogue runner. The legacy static duration made long
    // lines cut off and short lines leave native audio running past the clip.
    // buildLtxGraph feeds a PrimitiveInt, so round the dialogue estimate UP
    // to whole seconds (the final cutter trims to the approved window).
    duration: Math.max(1, Math.ceil(beatTargetDuration({
      outDir, prefix, n: i + 1, beat: cfg.sequence[i], fallback: cfg.duration ?? 3,
    }))),
    fps: Number.isFinite(Number(cfg.fps)) ? Math.min(24, Math.max(8, Math.round(Number(cfg.fps)))) : 16,
    ratio: vertical ? VERTICAL_LTX_RATIO : "16:9 (Widescreen)",
    megapixels: vertical ? VERTICAL_LTX_MEGAPIXELS
      : (Number.isFinite(Number(cfg.megapixels)) ? Math.min(1, Math.max(0.1, Number(cfg.megapixels))) : 0.25),
    // Opt-in speed: cfg.fastVideo / --fast-video drops the second LTX sampler.
    fast: cfg.fastVideo === true || args.includes("--fast-video"),
    sigmas: cfg.ltxSigmas,
    negative: cfg.negative, // explicit override; undefined -> cartoon-aware auto default in buildLtxGraph
    prefix: `${storageName}/clip${i + 1}_${fileSlug(cfg.sequence[i].title)}`,
  }),
  videoNode: "75",
  nativeAudio: true,
};

if (process.argv.includes("--stitch")) {
  try { await stitchSequence(opts); }
  catch (e) { console.error(`[char] ${e.message}`); process.exit(1); }
  process.exit(0);
}

try {
  await runSequence({ ...opts, regen, nativeAudio: true, noDialogue: process.argv.includes("--no-dialogue"), chain: process.argv.includes("--chain") });
} catch (e) {
  console.error(`[char] ${e.message}`);
  process.exit(1);
}

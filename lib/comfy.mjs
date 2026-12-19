// Shared ComfyUI client + workflow graph builders.
// All scripts in ../scripts import from here.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync } from "./sequence_state.mjs";
import { resolveImageWorkflow } from "./image_workflows.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- env
// Minimal .env loader (no deps): reads the project root .env, never overrides
// variables already set in the environment.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    let [, key, val] = m;
    val = val.replace(/^["'](.*)["']$/, "$1");
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv(path.resolve(__dirname, "../.env"));

export const BASE = (process.env.COMFY_BASE || "").replace(/\/+$/, "");
if (!BASE) {
  console.error("COMFY_BASE is not set. Copy .env.example to .env and set COMFY_BASE there.");
  process.exit(1);
}

// Base workflow JSONs live in <root>/workflows (override with WORKFLOWS_DIR)
const WF_DIR = process.env.WORKFLOWS_DIR || path.resolve(__dirname, "../workflows");
const fluxBase = JSON.parse(fs.readFileSync(path.join(WF_DIR, "TextToImage/flux-t2i.json"), "utf8"));
const ltxBase = JSON.parse(fs.readFileSync(path.join(WF_DIR, "ltx2_5_i2v.json"), "utf8"));
const wanBase = JSON.parse(fs.readFileSync(path.join(WF_DIR, "image_to_video_wan.json"), "utf8"));

// ---------------------------------------------------------------- HTTP core

// Maximum timeout for ALL ComfyUI requests: 30 min.
export const REQUEST_TIMEOUT_MS = 30 * 60 * 1000;

// The reverse-proxy tunnel intermittently returns HTML error pages — retry until JSON.
export async function fetchJson(url, opts, tries = 8) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, signal: opts?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      const ct = r.headers.get("content-type") || "";
      if (!ct.includes("application/json")) {
        console.log(`  (proxy returned ${r.status}, retrying...)`);
        await sleep(5000 * (i + 1));
        continue;
      }
      const d = await r.json();
      if (!r.ok) throw new Error(`HTTP ${r.status}: ` + JSON.stringify(d));
      return d;
    } catch (e) {
      if (e.message.startsWith("HTTP")) throw e;
      console.log(`  (fetch failed: ${e.message}, retrying...)`);
      await sleep(5000 * (i + 1));
    }
  }
  // Tagged so the UI can pop a "ComfyUI API offline" alert window: every
  // URL here is COMFY_BASE, and 8 consecutive transport/HTML failures mean
  // the box or the tunnel is down (Comfy JSON errors throw HTTP above).
  throw new Error(`ComfyUI API offline: fetchJson gave up: ${url}`);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const randSeed = () => Math.floor(Math.random() * 1e15);
// Deterministic seed from a label (FNV-1a, uint32): same inputs always give
// the same seed (reproducible generations), different labels differ. Used for
// keyframe seeds so faces vary less run-to-run; the asset version is part of
// the label so a regen still takes a fresh take.
export const hashSeed = (label) => {
  let h = 0x811c9dc5;
  for (const s of String(label ?? "")) {
    h ^= s.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};

/** Queue a graph, return { number, prompt_id }. */
export async function queue(prompt) {
  return fetchJson(`${BASE}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
}

/** Poll /history/<id> until the item completes. Returns the history entry. */
export async function wait(promptId, label = "", timeoutMs = REQUEST_TIMEOUT_MS) {
  const t0 = Date.now();
  while (true) {
    const h = await fetchJson(`${BASE}/history/${promptId}`);
    const e = h[promptId];
    if (e) {
      if (e.status?.messages?.some((m) => m[0] === "execution_error"))
        throw new Error(`EXEC ERROR ${label}: ` + JSON.stringify(e.status));
      if (label) console.log(`  ${label} done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      return e;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`Timeout waiting for ${label}`);
    // Poll fast: the tunnel round-trip dominates, and a 5 s sleep used to
    // burn ~2-5 s of dead wall time on EVERY asset (2 ComfyUI jobs per beat).
    await sleep(1000);
  }
}

/** Run a graph end-to-end: queue + wait. */
export async function run(prompt, label = "") {
  const { prompt_id } = await queue(prompt);
  console.log(`  queued ${label || ""} (${prompt_id})`);
  return wait(prompt_id, label);
}

/** Download a /view asset (retries on proxy HTML). */
export async function download(url, dest) {
  for (let i = 0; i < 8; i++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const ct = r.headers.get("content-type") || "";
    if (r.ok && !ct.includes("html")) {
      const buf = Buffer.from(await r.arrayBuffer());
      // Atomic: a Stop (SIGTERM) mid-download must never leave a partial
      // file at the final path — resume would count it as a finished version
      // and skip a corrupt asset forever.
      atomicWriteFileSync(dest, buf);
      return dest;
    }
    console.log(`  (download got ${r.status}/${ct}, retrying...)`);
    await sleep(5000 * (i + 1));
  }
  throw new Error(`ComfyUI API offline: download failed: ${url}`);
}

/** Upload a local file into ComfyUI's input folder. Returns the input filename. */
export async function uploadToInput(file, namePrefix = "upload") {
  const buf = fs.readFileSync(file);
  const uniqueFilename = `${namePrefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}.png`;
  const fd = new FormData();
  fd.append("image", new Blob([buf]), uniqueFilename);
  fd.append("overwrite", "false");
  for (let i = 0; i < 8; i++) {
    try {
      const r = await fetch(`${BASE}/upload/image`, { method: "POST", body: fd, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      const ct = r.headers.get("content-type") || "";
      if (ct.includes("application/json")) {
        const d = await r.json();
        if (!r.ok) throw new Error("UPLOAD ERROR: " + JSON.stringify(d));
        return d.name || uniqueFilename;
      }
      console.log(`  (upload got ${r.status}/${ct}, retrying...)`);
    } catch (e) {
      if (e.message.startsWith("UPLOAD ERROR")) throw e;
      console.log(`  (upload failed: ${e.message}, retrying...)`);
    }
    await sleep(5000 * (i + 1));
  }
  throw new Error("ComfyUI API offline: upload gave up");
}

/** First image URL from a SaveImage node output in a history entry. */
export function firstImageUrl(entry, nodeId = "9") {
  const o = entry.outputs?.[nodeId] || {};
  const imgs = o.images || [];
  if (!imgs.length) throw new Error("no image output");
  const v = imgs[0];
  return viewUrl(v);
}

/** First video URL from a SaveVideo node output in a history entry. */
export function firstVideoUrl(entry, nodeId = "75") {
  const o = entry.outputs?.[nodeId] || {};
  const vids = o.videos || o.images || [];
  if (!vids.length) throw new Error("no video output");
  return viewUrl(vids[0]);
}

/** First audio URL from a SaveAudioAdvanced node output in a history entry. */
export function firstAudioUrl(entry, nodeId = "save") {
  const o = entry.outputs?.[nodeId] || {};
  const aud = o.audio || o.files || o.images || [];
  if (!aud.length) throw new Error("no audio output");
  return viewUrl(aud[0]);
}

/**
 * ACE-Step 1.5 XL Turbo lyrics-to-song graph (API format).
 * Mirrors workflows/Audio/audio_ace_step1_5_xl_turbo.json (UI format — never queued
 * directly; this builder is the queueable equivalent):
 *   UNETLoader (acestep_v1.5_xl_turbo_bf16) -> ModelSamplingAuraFlow (shift)
 *   DualCLIPLoader (qwen 0.6b + 4b, type ace) -> TextEncodeAceStepAudio1.5
 *     (tags/style + lyrics + bpm/duration/key/language) -> KSampler (+ zeroed
 *     negative) -> VAEDecodeAudio -> SaveAudioAdvanced (mp3).
 * @param {object} o { tags, lyrics, duration=120, bpm=95, seed=0, steps=8,
 *   cfg=1, sampler="euler", scheduler="simple", shift=3, timesignature="4",
 *   language="en", keyscale="E minor", cfgScale=2, temperature=0.85,
 *   topP=0.9, topK=0, minP=0, generateAudioCodes=true, prefix }
 */
export function buildAceSongGraph({
  tags, lyrics, duration = 120, bpm = 95, seed = 0, steps = 8, cfg = 1,
  sampler = "euler", scheduler = "simple", shift = 3, timesignature = "4",
  language = "en", keyscale = "E minor", cfgScale = 2, temperature = 0.85,
  topP = 0.9, topK = 0, minP = 0, generateAudioCodes = true,
  prefix = "out/song",
}) {
  const s = seed ?? randSeed();
  return {
    unet: {
      class_type: "UNETLoader",
      inputs: { unet_name: "acestep_v1.5_xl_turbo_bf16.safetensors", weight_dtype: "default" },
    },
    vae: {
      class_type: "VAELoader",
      inputs: { vae_name: "ace_1.5_vae.safetensors" },
    },
    clip: {
      class_type: "DualCLIPLoader",
      inputs: {
        clip_name1: "qwen_0.6b_ace15.safetensors",
        clip_name2: "qwen_4b_ace15.safetensors",
        type: "ace",
        device: "default",
      },
    },
    encode: {
      class_type: "TextEncodeAceStepAudio1.5",
      inputs: {
        clip: ["clip", 0],
        tags: tags || "",
        lyrics: lyrics || "",
        seed: s,
        bpm, duration,
        timesignature, language, keyscale,
        generate_audio_codes: !!generateAudioCodes,
        cfg_scale: cfgScale,
        temperature, top_p: topP, top_k: topK, min_p: minP,
      },
    },
    latent: {
      class_type: "EmptyAceStep1.5LatentAudio",
      inputs: { seconds: duration, batch_size: 1 },
    },
    neg: {
      class_type: "ConditioningZeroOut",
      inputs: { conditioning: ["encode", 0] },
    },
    model_shift: {
      class_type: "ModelSamplingAuraFlow",
      inputs: { model: ["unet", 0], shift },
    },
    sampler: {
      class_type: "KSampler",
      inputs: {
        model: ["model_shift", 0],
        positive: ["encode", 0],
        negative: ["neg", 0],
        latent_image: ["latent", 0],
        seed: s,
        steps, cfg,
        sampler_name: sampler,
        scheduler,
        denoise: 1,
      },
    },
    decode: {
      class_type: "VAEDecodeAudio",
      inputs: { samples: ["sampler", 0], vae: ["vae", 0] },
    },
    save: {
      class_type: "SaveAudioAdvanced",
      // NOTE: the mp3 sub-widget serializes under the dotted key
      // "format.quality" (probed against /prompt validation) — plain
      // "quality" is rejected as missing.
      inputs: { audio: ["decode", 0], filename_prefix: prefix, format: "mp3", "format.quality": "V0" },
    },
  };
}

function viewUrl(v) {
  return `${BASE}/view?filename=${encodeURIComponent(v.filename)}&subfolder=${encodeURIComponent(v.subfolder || "")}&type=${v.type || "output"}`;
}

/**
 * Audio song-model ids (Create Song tab dropdown). "ace-step" = ACE-Step 1.5
 * XL Turbo, "minimax" = MiniMax Music 3. Unknown values normalize to ace-step.
 */
export const SONG_MODEL_IDS = ["ace-step", "minimax"];
export function normalizeSongModel(v) {
  return v === "minimax" ? "minimax" : "ace-step";
}

/**
 * MiniMax Music 3 lyrics-to-song graph (API format).
 * Mirrors workflows/Audio/audio_minimax_music_3.json (UI format — never queued
 * directly; this builder is the queueable equivalent):
 *   UNETLoader (minimax_music3_dit_fp16) + CLIPLoader (minimax text encoder,
 *   type minimax) + VAELoader (minimax_music3_dav) -> MiniMaxMusic3TextEncode
 *     (caption/style + lyrics + seed + max_duration) -> KSampler (+ zeroed
 *     negative, EmptyMiniMaxMusic3LatentAudio) -> VAEDecodeAudio (or the tiled
 *     variant via ComfySwitchNode) -> SaveAudioAdvanced (mp3).
 * @param {object} o { caption, lyrics, duration=120, seed=0, steps=30, cfg=1.7,
 *   sampler="euler", scheduler="simple", cfgScale=1.7, topK=50, tiled=false,
 *   prefix }
 */
export function buildMinimaxSongGraph({
  caption, lyrics, duration = 120, seed = 0, steps = 30, cfg = 1.7,
  sampler = "euler", scheduler = "simple", cfgScale = 1.7, topK = 50,
  tiled = false, prefix = "out/song",
}) {
  const s = seed ?? randSeed();
  const dur = Math.min(360, Math.max(1, Number(duration) || 120));
  return {
    unet: {
      class_type: "UNETLoader",
      inputs: { unet_name: "minimax_music3_dit_fp16.safetensors", weight_dtype: "default" },
    },
    vae: {
      class_type: "VAELoader",
      inputs: { vae_name: "minimax_music3_dav.safetensors" },
    },
    clip: {
      class_type: "CLIPLoader",
      inputs: {
        clip_name: "minimax_music3_text_encoder_pruned_int8_convrot.safetensors",
        type: "minimax",
        device: "default",
      },
    },
    encode: {
      class_type: "MiniMaxMusic3TextEncode",
      inputs: {
        clip: ["clip", 0],
        caption: caption || "",
        lyrics: lyrics || "",
        seed: s,
        max_duration: dur,
        cfg_scale: cfgScale,
        top_k: topK,
      },
    },
    latent: {
      class_type: "EmptyMiniMaxMusic3LatentAudio",
      inputs: { seconds: dur, batch_size: 1 },
    },
    neg: {
      class_type: "ConditioningZeroOut",
      inputs: { conditioning: ["encode", 0] },
    },
    sampler: {
      class_type: "KSampler",
      inputs: {
        model: ["unet", 0],
        positive: ["encode", 0],
        negative: ["neg", 0],
        latent_image: ["latent", 0],
        seed: s,
        steps, cfg,
        sampler_name: sampler,
        scheduler,
        denoise: 1,
      },
    },
    decode: {
      class_type: "VAEDecodeAudio",
      inputs: { samples: ["sampler", 0], vae: ["vae", 0] },
    },
    decode_tiled: {
      class_type: "VAEDecodeAudioTiled",
      inputs: { samples: ["sampler", 0], vae: ["vae", 0], tile_size: 1536, overlap: 64 },
    },
    pick: {
      class_type: "ComfySwitchNode",
      inputs: { on_false: ["decode", 0], on_true: ["decode_tiled", 0], switch: !!tiled },
    },
    save: {
      class_type: "SaveAudioAdvanced",
      // NOTE: the mp3 sub-widget serializes under the dotted key
      // "format.quality" (probed against /prompt validation) — plain
      // "quality" is rejected as missing.
      inputs: { audio: ["pick", 0], filename_prefix: prefix, format: "mp3", "format.quality": "V0" },
    },
  };
}

// ---------------------------------------------------------------- Graph builders

/**
 * Opt-in quality lock for generated images (no longer auto-applied).
 * Reference/keyframe prompts are sent verbatim — what the user typed is
 * what Flux receives. Call withQualityImage(prompt) explicitly if a
 * specific path wants the 8k / no-distortion tokens back.
 */
export const QUALITY_IMAGE_SUFFIX =
  "ultra-detailed 8k uhd, highly clear, sharp focus, intricate details, professional cinematic lighting, no distortion, no distorted faces, no deformed faces, no extra limbs, no missing limbs, no blurry, no low quality, no watermark";

/** Append the quality lock only when explicitly requested (verbatim by default). */
export function withQualityImage(prompt) {
  const t = String(prompt || "").trim();
  if (!t) return QUALITY_IMAGE_SUFFIX;
  return /8k uhd|ultra-detailed 8k|highly clear/i.test(t) && /no distortion|no distorted/i.test(t)
    ? t
    : `${t}, ${QUALITY_IMAGE_SUFFIX}`;
}

/**
 * Universal quality lock for EVERY generated video (i2v motion prompts).
 * The clip must animate its own keyframe at high clarity with stable
 * geometry — never distort, morph, flicker or redesign the character.
 */
export const QUALITY_MOTION_SUFFIX =
  "highly clear 8k uhd quality, smooth natural motion, stable character and background, no distortion, no distorted faces, no deformed faces, no morphing, no flicker, no extra limbs, no blurry, no low quality";

/** Append the motion quality lock unless already present. */
export function withQualityMotion(motion) {
  const t = String(motion || "").trim();
  if (!t) return QUALITY_MOTION_SUFFIX;
  return /8k uhd quality|highly clear 8k/i.test(t) && /no distortion|no morphing/i.test(t)
    ? t
    : `${t}, ${QUALITY_MOTION_SUFFIX}`;
}

/**
 * Photorealism suffix for devotional / mythological image prompts. Flux-2
 * Klein renders what the text asks for — without these tokens it drifts
 * soft/painterly. Appended server-side (see lib/documentary.mjs) so every
 * devotional keyframe carries it even when the LLM forgets it.
 */
export const PHOTO_REALISM_SUFFIX =
  "ultra photorealistic, highly detailed 8k uhd cinematic film still, sharp focus, intricate details, natural skin texture, detailed expressive eyes, lifelike divine glow, volumetric lighting, rich colors, professional devotional cinematography, no cartoon, no painting, no illustration, no distortion, no distorted faces, no deformed faces, no extra limbs, no blur, no watermark";

/** Append the photorealism suffix unless the prompt already carries it. */
export function withPhotoRealism(prompt) {
  const t = String(prompt || "").trim();
  if (!t) return PHOTO_REALISM_SUFFIX;
  return /ultra photorealistic|8k uhd|photorealistic/i.test(t)
    ? t
    : `${t}, ${PHOTO_REALISM_SUFFIX}`;
}

// ---------------------------------------------------------------- graph pruning
//
// The shipped graphs carry two pieces of dead weight that were paid for on
// EVERY render. Both are removed at build time (the workflow JSONs stay
// untouched — see AGENTS.md ground rule 1).

/**
 * LTX's "Enable Prompt Enhance" switch ships FALSE, but ComfyUI executes every
 * declared input of a ComfySwitchNode (and PreviewAny is itself an output
 * node). The graph therefore loaded gemma4_e2b and ran a 600-token
 * TextGenerateLTX2Prompt on every clip only to discard the result. Rewire the
 * CLIP encode straight to the caller's prompt and delete the whole branch.
 */
export function pruneLtxPromptEnhance(g) {
  if (!g || !g["398:364"]) return g;
  g["398:364"].inputs.text = ["398:376", 0];
  for (const id of ["398:380", "398:381", "398:382", "398:383", "398:393"]) delete g[id];
  return g;
}

/** Pure Flux t2i must not VAE-encode a stale reference.png from ComfyUI's input folder. */
export function pruneFluxReferenceBranch(g) {
  if (!g || !g["75:63"]) return g;
  g["75:63"].inputs.positive = ["75:74", 0];
  for (const id of ["75:75", "75:76", "75:77", "75:78"]) delete g[id];
  return g;
}

/**
 * Opt-in maximum speed for LTX: drop the second sampler + 2x latent upsampler.
 * The decoders read the first pass's A/V latent directly, so the output keeps
 * the first pass resolution (half of the requested canvas). Use `fast: true`
 * on buildLtxGraph/buildMergedGraph or set `fastVideo: true` in a scenario.
 */
export function pruneLtxRefinePass(g) {
  if (!g || !g["398:344"]) return g;
  for (const id of ["398:338", "398:340", "398:341", "398:348", "398:349",
    "398:368", "398:369", "398:371", "398:391", "398:396"]) delete g[id];
  g["398:374"].inputs.samples = ["398:367", 0];
  g["398:358"].inputs.samples = ["398:367", 1];
  return g;
}

// LTX 2.5 is distilled: 9 + 4 shipped sigmas are more denoise steps than the
// model needs. 5 + 3 keeps the two-pass upscaled quality while removing ~40%
// of the sampling work per clip. Override with the `sigmas` option if needed.
export const LTX_BASE_SIGMAS = "1.0, 0.909375, 0.725, 0.421875, 0.0";
export const LTX_REFINE_SIGMAS = "0.85, 0.4219, 0.0";

/**
 * Flux 2 Klein text-to-image graph.
 * @param {object} o { prompt, width=1280, height=768, prefix, save=true, steps=4,
 *                     negative (optional — user-authored negative text) }
 *   save=false drops the SaveImage node (used when bridging in-process).
 *   steps — Flux2Scheduler steps (default 4, fast draft; base workflow ships
 *   20). Devotional realism passes 14-16 via cfg.fluxSteps (see
 *   scripts/character_sequence*.mjs) — higher steps = finer skin/fabric/
 *   ornament detail at ~2-3x time cost.
 *   negative — verbatim text for the CFG negative node (75:67). Omitted =
 *   the base workflow's empty negative (unchanged behaviour).
 */
export function buildFluxGraph({ prompt, width = 1280, height = 768, prefix = "out/flux", save = true, steps = 4, negative }) {
  const g = structuredClone(fluxBase);
  g["75:68"].inputs.value = width;
  g["75:69"].inputs.value = height;
  g["75:62"].inputs.steps = steps;
  g["75:73"].inputs.noise_seed = randSeed();
  // Verbatim: the reference/textarea prompt is sent exactly as written —
  // no quality tokens are appended (opt back in via withQualityImage).
  g["75:74"].inputs.text = String(prompt ?? "");
  // Pure text-to-image must not try to load the optional ComfyUI reference.
  pruneFluxReferenceBranch(g);
  if (negative !== undefined && negative !== null) g["75:67"].inputs.text = String(negative ?? "");
  if (save) g["9"].inputs.filename_prefix = prefix;
  else delete g["9"];
  return g;
}

/**
 * Flux.1-dev text-to-image graph (API format) — the shared body of the two
 * Flux.1-dev workflows (both are the same graph; they differ in their shipped
 * resolution and their sample prompt):
 *   UnetLoaderGGUF (flux1-dev-Q8_0) -> KSampler (cfg 1, euler/simple) with
 *   DualCLIPLoader (clip_l + t5xxl, type flux) -> CLIPTextEncode (prompt)
 *   -> FluxGuidance (3.5); flux_vae VAEDecode -> SaveImage.
 * The graph is used EXACTLY as authored: node "33" (the negative) stays
 * EMPTY, the KSampler keeps its own steps/seed, the latent keeps the size
 * the caller asks for. ONLY the prompt node ("6") is filled in — Flux.1-dev
 * has no negative prompt at cfg 1 (the workflow's own Note says so), so
 * there is nothing to send there.
 * @param {object} o { prompt, width, height, prefix, steps, guidance=3.5 }
 */
function buildFluxDevGraph({ prompt, width, height, prefix, steps, guidance = 3.5 }) {
  return {
    "39": { class_type: "DualCLIPLoader", inputs: { clip_name1: "clip_l.safetensors", clip_name2: "t5xxl_fp8_e4m3fn.safetensors", type: "flux", device: "default" } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: String(prompt ?? ""), clip: ["39", 0] } },
    "33": { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["39", 0] } },
    "35": { class_type: "FluxGuidance", inputs: { conditioning: ["6", 0], guidance } },
    "38": { class_type: "UnetLoaderGGUF", inputs: { unet_name: "flux1-dev-Q8_0.gguf" } },
    "27": { class_type: "EmptySD3LatentImage", inputs: { width, height, batch_size: 1 } },
    "31": {
      class_type: "KSampler",
      inputs: {
        model: ["38", 0], positive: ["35", 0], negative: ["33", 0], latent_image: ["27", 0],
        seed: randSeed(), steps, cfg: 1, sampler_name: "euler", scheduler: "simple", denoise: 1,
      },
    },
    "40": { class_type: "VAELoader", inputs: { vae_name: "flux_vae.safetensors" } },
    "8": { class_type: "VAEDecode", inputs: { samples: ["31", 0], vae: ["40", 0] } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: prefix, images: ["8", 0] } },
  };
}

/**
 * Full Flux.1 dev text-to-image graph (API format), mirroring
 * workflows/TextToImage/Flux_Text_to_image.json.
 * @param {object} o { prompt, width=960, height=544, prefix, steps=20, guidance=3.5 }
 */
export function buildFluxTextImageGraph({ prompt, width = 960, height = 544, prefix = "out/flux", steps = 20, guidance = 3.5 }) {
  return buildFluxDevGraph({ prompt, width, height, prefix, steps, guidance });
}

/**
 * Flux.1 dev REFERENCE IMAGE graph (API format), mirroring
 * workflows/TextToImage/Flux_REFERENCE_IMAGE.json — the devotional
 * reference-image workflow (same Flux.1-dev graph, 16:9 reference stills).
 * Used EXACTLY as authored: 1920x1024 latent, 20 steps, guidance 3.5,
 * cfg 1, empty negative node, random seed — only the prompt text changes.
 * Pure text-to-image: that workflow has NO image input, so it never anchors
 * on a reference picture.
 * @param {object} o { prompt, width=1920, height=1024, prefix, steps=20, guidance=3.5 }
 */
export function buildFluxReferenceImageGraph({ prompt, width = 1920, height = 1024, prefix = "out/flux_ref", steps = 20, guidance = 3.5 }) {
  return buildFluxDevGraph({ prompt, width, height, prefix, steps, guidance });
}

/**
 * Build the image graph for a workflow id — the header dropdown value.
 *   "flux"               -> Flux 2 Klein; anchors on `image` (img2img) when one
 *                           is given, pure text-to-image otherwise.
 *   "flux_text_image"    -> Flux.1-dev (pure text-to-image).
 *   "flux_reference_image"-> Flux.1-dev reference-image graph (pure text-to-image).
 * Unknown ids fall back to "flux" (the historical default).
 * @param {string} mode workflow id (see lib/image_workflows.mjs)
 * @param {object} o { prompt, width, height, prefix, steps, image }
 */
export function buildImageGraph(mode, { prompt, width, height, prefix, steps, image = null, negative, sceneId = "scene", referenceImages = null } = {}) {
  const spec = resolveImageWorkflow(mode, "flux");
  const w = width ?? spec.width;
  const h = height ?? spec.height;
  const s = steps ?? spec.steps;
  if (spec.id === "flux_text_image") {
    return buildFluxTextImageGraph({ prompt, width: w, height: h, prefix, steps: s });
  }
  if (spec.id === "flux_reference_image") {
    return buildFluxReferenceImageGraph({ prompt, width: w, height: h, prefix, steps: s });
  }
  const refsIn = referenceImages != null ? referenceImages : image;
  const refs = normalizeFluxReferenceImages(Array.isArray(refsIn) ? refsIn : (refsIn ? [refsIn] : []), { sceneId });
  if (!refs.length) return buildFluxGraph({ prompt, width: w, height: h, prefix, steps: s, negative });
  const graph = buildFluxImg2ImgGraph({ prompt, image: refs[0], width: w, height: h, prefix, steps: s, sceneId, negative });
  return addFluxReferenceImages(graph, refs.slice(1), { sceneId });
}

/**
 * Flux 2 Klein reference-conditioned graph anchored on an existing image
 * (the generated reference visual). ReferenceLatent conditions the prompt
 * with the VAE-encoded reference while the sampler keeps an empty scene
 * latent, allowing the prompt to change pose/location without losing identity.
 * No extra models needed (flux2-vae + LoadImage/VaeEncode ship with ComfyUI).
 * @param {object} o { prompt, image (ComfyUI input-folder filename),
 *                     width=1280, height=768, prefix, save=true, steps=4 }
 */
export function buildFluxImg2ImgGraph({ prompt, image, width = 1280, height = 768, prefix = "out/flux", save = true, steps = 4, sceneId = "scene", negative } = {}) {
  const ref = normalizeFluxReference(image, 0, sceneId);
  const g = structuredClone(fluxBase);
  g["75:68"].inputs.value = width;
  g["75:69"].inputs.value = height;
  g["75:62"].inputs.steps = steps;
  g["75:73"].inputs.noise_seed = randSeed();
  // Verbatim like pure t2i — anchored keyframes use the prompt exactly as written.
  g["75:74"].inputs.text = String(prompt ?? "");
  if (negative !== undefined && negative !== null) g["75:67"].inputs.text = String(negative ?? "");
  // Flux 2 reference conditioning preserves identity while retaining an
  // empty scene latent, allowing new poses and environments per keyframe.
  g["75:75"].inputs.image = ref.image;
  g["75:76"].inputs.megapixels = Math.max(0.25, Math.min(2, (width * height) / 1_000_000));
  // ComfyUI's current ImageScaleToTotalPixels schema requires this input.
  // Keep the sampler resolution policy unchanged while making reference
  // conditioned Flux 2 graphs validate on newer ComfyUI builds.
  g["75:76"].inputs.resolution_steps = 1;
  g["75:78"].inputs.conditioning = ["75:74", 0];
  let out = ["75:78", 0];
  if (ref.strength < 1) {
    g["75:78_strength"] = {
      class_type: "ConditioningAverage",
      inputs: { conditioning_to: ["75:78", 0], conditioning_from: ["75:74", 0], conditioning_to_strength: ref.strength },
    };
    out = ["75:78_strength", 0];
  }
  g["75:63"].inputs.positive = out;
  if (save) g["9"].inputs.filename_prefix = prefix;
  else delete g["9"];
  const plan = describeSceneReferencePlan({ sceneId, prompt, negative: negative ?? "", width, height, references: [ref], mode: "flux2-klein-img2img" });
  logSceneReferencePlan(plan, { phase: "build" });
  assertFluxReferencesConnected(g, [{ ref, nodes: { load: "75:75", scale: "75:76", encode: "75:77", anchor: "75:78", ...(ref.strength < 1 ? { blend: "75:78_strength" } : {}) }, output: out }], { sceneId, positiveNode: "75:63" });
  return g;
}


function asPositiveNumber(value, fallback = 1) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampStrength(value, fallback = 1) {
  const n = asPositiveNumber(value, fallback);
  if (n < 0 || n > 1) throw new Error(`reference strength must be between 0 and 1, got: ${value}`);
  return n;
}

function refInputName(ref) {
  if (typeof ref === "string") return ref.trim();
  if (!ref || typeof ref !== "object") return "";
  for (const k of ["image", "filename", "name", "file", "path"]) {
    const v = ref[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function normalizeFluxReference(ref, index, sceneId = "scene") {
  const image = refInputName(ref);
  if (!image) {
    throw new Error(`[flux-ref] missing reference image for ${sceneId} ref #${index + 1}: every approved reference must resolve to a loadable image`);
  }
  const src = (ref && typeof ref === "object") ? ref : {};
  return {
    image,
    path: typeof src.path === "string" ? src.path : image,
    id: String(src.reference_id || src.asset_id || src.id || `ref_${index + 1}`),
    asset_id: src.asset_id ? String(src.asset_id) : null,
    category: String(src.category || src.type || "reference"),
    type: String(src.type || src.category || "reference"),
    strength: clampStrength(src.strength ?? src.reference_strength ?? 1, 1),
    index: index + 1,
  };
}

export function normalizeFluxReferenceImages(referenceImages = [], { sceneId = "scene" } = {}) {
  const list = Array.isArray(referenceImages) ? referenceImages : (referenceImages ? [referenceImages] : []);
  return list.map((ref, index) => normalizeFluxReference(ref, index, sceneId));
}

export function validateFluxReferenceImages(referenceImages = [], { sceneId = "scene", requireExistingPaths = false } = {}) {
  const refs = normalizeFluxReferenceImages(referenceImages, { sceneId });
  for (const ref of refs) {
    if (requireExistingPaths && ref.path && path.isAbsolute(ref.path) && !fs.existsSync(ref.path)) {
      throw new Error(`[flux-ref] missing reference file for ${sceneId} ${ref.id} (${ref.category}): ${ref.path}`);
    }
  }
  return refs;
}

export function describeSceneReferencePlan({ sceneId = "scene", prompt = "", negative = "", width, height, references = [], mode = "flux" } = {}) {
  return {
    scene_id: String(sceneId),
    mode,
    width,
    height,
    prompt_chars: String(prompt || "").length,
    negative_chars: String(negative || "").length,
    reference_count: references.length,
    references: references.map((r) => ({
      index: r.index,
      id: r.id,
      asset_id: r.asset_id,
      category: r.category,
      type: r.type,
      strength: r.strength,
      image: r.image,
    })),
  };
}

function logSceneReferencePlan(plan, { phase = "plan" } = {}) {
  const ids = plan.references.map((r) => `${r.id}:${r.category}@${r.strength}`).join(", ") || "(none)";
  console.log(`[flux-ref] ${phase} scene=${plan.scene_id} refs=${plan.reference_count} size=${plan.width}x${plan.height} ids=[${ids}]`);
  for (const ref of plan.references) {
    console.log(`[flux-ref]   ref#${ref.index} id=${ref.id} category=${ref.category} strength=${ref.strength} image=${ref.image}`);
  }
}

/**
 * Apply one Flux 2 Klein reference latent to a conditioning chain.
 * Uses the stock ComfyUI Flux 2 nodes only:
 *   LoadImage -> ImageScaleToTotalPixels (aspect-preserving megapixel cap)
 *            -> VAEEncode -> ReferenceLatent
 * Optional strength (< 1) is applied with core ConditioningAverage, blending
 * the reference-conditioned output against the prior conditioning. strength=1
 * keeps the exact existing ReferenceLatent-only structure.
 */
function addFluxReferenceConditioning(g, { prior, ref, base, vaeNode = "75:72" }) {
  const load = `${base}_load`, scale = `${base}_scale`, encode = `${base}_encode`, anchor = `${base}_anchor`;
  g[load] = { class_type: "LoadImage", inputs: { image: ref.image } };
  g[scale] = {
    class_type: "ImageScaleToTotalPixels",
    inputs: { image: [load, 0], upscale_method: "lanczos", megapixels: 1, resolution_steps: 1 },
  };
  g[encode] = { class_type: "VAEEncode", inputs: { pixels: [scale, 0], vae: [vaeNode, 0] } };
  g[anchor] = { class_type: "ReferenceLatent", inputs: { conditioning: prior, latent: [encode, 0] } };
  let out = [anchor, 0];
  const strength = clampStrength(ref.strength ?? 1, 1);
  if (strength < 1) {
    // Core node: result = conditioning_to * conditioning_to_strength + conditioning_from * (1 - conditioning_to_strength)
    // We want result = prior * (1-strength) + anchor * strength.
    const blend = `${base}_strength`;
    g[blend] = {
      class_type: "ConditioningAverage",
      inputs: { conditioning_to: [anchor, 0], conditioning_from: prior, conditioning_to_strength: strength },
    };
    out = [blend, 0];
  }
  return { out, nodes: { load, scale, encode, anchor, ...(strength < 1 ? { blend: `${base}_strength` } : {}) } };
}

function connectFluxReferenceChain(g, referenceImages = [], { sceneId = "scene", prefix = "scene_ref", startPrior = ["75:78", 0], vaeNode = "75:72", positiveNode = "75:63" } = {}) {
  const refs = validateFluxReferenceImages(referenceImages, { sceneId });
  let prior = startPrior;
  const connections = [];
  for (let idx = 0; idx < refs.length; idx += 1) {
    const ref = refs[idx];
    const base = `${prefix}_${idx + 1}`;
    const { out, nodes } = addFluxReferenceConditioning(g, { prior, ref, base, vaeNode });
    connections.push({ ref, nodes, output: out });
    prior = out;
  }
  if (refs.length > 0) {
    g[positiveNode].inputs.positive = prior;
  }
  return { refs, connections, finalPositive: prior };
}

function assertFluxReferencesConnected(g, connections = [], { sceneId = "scene", positiveNode = "75:63" } = {}) {
  const positive = g?.[positiveNode]?.inputs?.positive;
  const positiveKey = JSON.stringify(positive);
  for (const c of connections) {
    const load = g[c.nodes.load];
    const scale = g[c.nodes.scale];
    const encode = g[c.nodes.encode];
    const anchor = g[c.nodes.anchor];
    if (!load || load.class_type !== "LoadImage") throw new Error(`[flux-ref] ${sceneId} ${c.ref.id}: LoadImage node missing`);
    if (load.inputs?.image !== c.ref.image) throw new Error(`[flux-ref] ${sceneId} ${c.ref.id}: LoadImage not bound to assigned image`);
    if (!scale || scale.class_type !== "ImageScaleToTotalPixels") throw new Error(`[flux-ref] ${sceneId} ${c.ref.id}: scale node missing`);
    if (!encode || encode.class_type !== "VAEEncode") throw new Error(`[flux-ref] ${sceneId} ${c.ref.id}: VAEEncode node missing`);
    if (!anchor || anchor.class_type !== "ReferenceLatent") throw new Error(`[flux-ref] ${sceneId} ${c.ref.id}: ReferenceLatent node missing`);
    if (JSON.stringify(anchor.inputs?.latent) !== JSON.stringify([c.nodes.encode, 0])) {
      throw new Error(`[flux-ref] ${sceneId} ${c.ref.id}: ReferenceLatent latent is not connected to its VAEEncode`);
    }
  }
  if (connections.length > 0) {
    const last = connections[connections.length - 1];
    const expected = JSON.stringify(last.output);
    if (positiveKey !== expected) {
      throw new Error(`[flux-ref] ${sceneId}: final positive conditioning is not connected to the last reference output`);
    }
  }
  return true;
}

/** Add additional approved references to Flux 2 Klein conditioning. */
export function addFluxReferenceImages(graph, images = [], { sceneId = "director_ref" } = {}) {
  const refs = normalizeFluxReferenceImages(images, { sceneId });
  if (!refs.length) return graph;
  const g = structuredClone(graph);
  // Continue from the existing single-ref anchor when present, else from prompt.
  let prior = g?.["75:78"] ? ["75:78", 0] : ["75:74", 0];
  const connections = [];
  for (let index = 0; index < refs.length; index += 1) {
    const ref = refs[index];
    const base = `director_ref_${index + 2}`;
    const { out, nodes } = addFluxReferenceConditioning(g, { prior, ref, base, vaeNode: "75:72" });
    connections.push({ ref, nodes, output: out });
    prior = out;
  }
  g["75:63"].inputs.positive = prior;
  assertFluxReferencesConnected(g, connections, { sceneId, positiveNode: "75:63" });
  const plan = describeSceneReferencePlan({ sceneId, references: refs, mode: "flux" });
  logSceneReferencePlan(plan, { phase: "graph" });
  return g;
}

/**
 * Build a Flux 2 Klein T2I graph with per-scene reference conditioning.
 * Each scene gets completely independent ReferenceLatent nodes - no leakage
 * between scenes. Supports zero, single, or multiple references per scene.
 * The prompt text is sent verbatim (no quality suffix) unless you pass
 * negativePrompt.
 */
export function buildSceneFluxGraph({
  prompt,
  referenceImages = [],
  references = null,
  sceneId = "scene",
  negativePrompt = undefined,
  negative = undefined,
  width = 1280,
  height = 768,
  steps = 4,
  prefix = "out/flux",
  save = true,
} = {}) {
  // Start with the base Flux 2 Klein graph
  const g = structuredClone(fluxBase);
  g["75:68"].inputs.value = width;
  g["75:69"].inputs.value = height;
  g["75:62"].inputs.steps = steps;
  g["75:73"].inputs.noise_seed = randSeed();
  // Verbatim: the reference/textarea prompt is sent exactly as written -
  // no quality tokens are appended (opt back in via withQualityImage).
  g["75:74"].inputs.text = String(prompt ?? "");
  const neg = negativePrompt !== undefined ? negativePrompt : negative;
  if (neg !== undefined && neg !== null) g["75:67"].inputs.text = String(neg ?? "");

  const refsInput = Array.isArray(references) && references.length ? references : referenceImages;
  const refs = normalizeFluxReferenceImages(refsInput, { sceneId });
  const plan = describeSceneReferencePlan({ sceneId, prompt, negative: neg ?? "", width, height, references: refs, mode: "flux2-klein-scene" });
  logSceneReferencePlan(plan, { phase: "build" });

  if (refs.length > 0) {
    // Remove the shipped placeholder reference branch (75:75-78) so no
    // hardcoded/stale reference is ever loaded. Build a fresh per-scene chain
    // from the prompt conditioning; every approved ref becomes its own nodes.
    delete g["75:75"];
    delete g["75:76"];
    delete g["75:77"];
    delete g["75:78"];
    const { connections } = connectFluxReferenceChain(g, refs, {
      sceneId,
      prefix: "scene_ref",
      startPrior: ["75:74", 0],
      vaeNode: "75:72",
      positiveNode: "75:63",
    });
    // Prompt remains verbatim; references only modulate conditioning.
    assertFluxReferencesConnected(g, connections, { sceneId, positiveNode: "75:63" });
  } else {
    // Pure text-to-image: remove ReferenceLatent branch that the base graph
    // may carry when no references are requested. Keep only the prompt-
    // driven positive conditioning so the sampler uses the empty latent.
    delete g["75:75"];
    delete g["75:76"];
    delete g["75:77"];
    delete g["75:78"];
    g["75:63"].inputs.positive = ["75:74", 0];
  }

  if (save) g["9"].inputs.filename_prefix = prefix;
  else delete g["9"];
  return g;
}

/**
 * LTX-2.5 image-to-video graph (loads the first frame from ComfyUI's input folder).
 * @param {object} o { prompt, image (input-folder filename), duration=3, fps=24,
 *                     ratio="16:9 (Widescreen)", megapixels=0.5, prefix,
 *                     negative (optional override), verbatim (optional) }
 *
 * Negative-prompt rule: the base workflow ships
 * "pc game, console game, video game, cartoon, childish, ugly" — the same
 * default for every cut (no genre sniffing). An explicit caller negative
 * wins entire; pass exactly what you want the clip to avoid.
 *
 * verbatim=true — the Devotional Studio mode: the model receives EXACTLY
 * the text it was given. No motion prefix, no quality-motion suffix, no
 * quality negative, no default negative list. The positive text node is the
 * caller's string byte-for-byte and the negative node carries only the
 * caller's own negative (empty when none was given). Every other caller
 * keeps the quality-locked defaults.
 */
export const LTX_DEFAULT_NEGATIVE = "pc game, console game, video game, cartoon, childish, ugly, blurry, low quality, distorted, distorted faces, deformed, deformed faces, extra limbs, missing limbs, morphing, flicker, watermark";
/** Ensure a custom negative still bans distortion (explicit overrides keep their text). */
export function withQualityNegative(negative, fallback) {
  const t = String(negative ?? fallback ?? "").trim();
  if (!t) return String(fallback ?? "");
  return /distort/i.test(t) ? t : `${t}, distorted, deformed, blurry, low quality`;
}
export function buildLtxGraph({ prompt, image, duration = 3, fps = 16, ratio = "16:9 (Widescreen)", megapixels = 0.25, prefix = "out/ltx", t2v = false, size = null, negative, verbatim = false, fast = false, sigmas = null }) {
  const g = structuredClone(ltxBase);
  g["395"].inputs.image = image; // LoadImage always runs; for t2v pass any small placeholder
  if (t2v) g["398:363"].inputs.value = true; // bypass both LTXVImgToVideoInplace -> text-to-video
  if (verbatim) {
    // Exactly what the user typed — nothing added, nothing appended.
    g["398:376"].inputs.value = String(prompt ?? "");
    g["398:373"].inputs.text = String(negative ?? "");
  } else {
    // The clip animates THIS scene's keyframe image — the motion text only adds
    // movement + the 8k/no-distortion quality lock, never a redesign.
    g["398:376"].inputs.value = withQualityMotion(prompt);
    g["398:373"].inputs.text = withQualityNegative(negative, LTX_DEFAULT_NEGATIVE);
  }
  if (size) {
    // Exact WxH: override the PrimitiveInt width/height nodes with literals,
    // bypassing ResolutionSelector (lets us go below its 0.1MP floor, e.g. 64x64).
    g["398:372"].inputs.value = size[0];
    g["398:360"].inputs.value = size[1];
  } else {
    g["403"].inputs.aspect_ratio = ratio;
    g["403"].inputs.megapixels = megapixels;
  }
  g["398:362"].inputs.value = duration;
  g["398:361"].inputs.value = fps;
  g["398:339"].inputs.noise_seed = randSeed();
  g["398:338"].inputs.noise_seed = randSeed();
  const baseSigmas = typeof sigmas === "string" ? sigmas : (sigmas?.base ?? LTX_BASE_SIGMAS);
  const refineSigmas = typeof sigmas === "string" ? LTX_REFINE_SIGMAS : (sigmas?.refine ?? LTX_REFINE_SIGMAS);
  g["398:397"].inputs.sigmas = baseSigmas;
  g["398:396"].inputs.sigmas = refineSigmas;
  pruneLtxPromptEnhance(g);
  if (fast) pruneLtxRefinePass(g);
  g["75"].inputs.filename_prefix = prefix;
  return g;
}

/**
 * Wan 2.1 i2v graph (image-to-video, video-only — no generated audio).
 * Base workflow: workflows/image_to_video_wan.json (wan2.1-i2v-14b GGUF + AccVid LoRA,
 * umt5_xxl CLIP, wan_2.1_vae, CLIPVision first-frame conditioning).
 * @param {object} o { prompt, image (input-folder filename), width=512, height=512,
 *                     length=33 (frames), steps=8, prefix, negative }
 */
export function buildWanGraph({ prompt, image, width = 512, height = 512, length = 33, steps = 8, prefix = "out/wan", negative }) {
  const g = structuredClone(wanBase);
  g["52"].inputs.image = image;
  g["6"].inputs.text = withQualityMotion(prompt);
  g["7"].inputs.text = withQualityNegative(negative, g["7"].inputs.text);
  g["50"].inputs.width = width;
  g["50"].inputs.height = height;
  g["50"].inputs.length = length;
  g["3"].inputs.steps = steps;
  g["3"].inputs.seed = randSeed();
  g["56"].inputs.filename_prefix = prefix;
  return g;
}

/**
 * Single merged pipeline: Flux t2i -> (pixel bridge) -> LTX i2v -> SaveVideo.
 * No image touches disk: Flux VAEDecode feeds LTX's ResizeImageMaskNode directly.
 * @param {object} o { fluxPrompt, ltxPrompt, duration=3, fps=16, ratio, megapixels=0.25, prefix, fluxSteps=4, fast=false, sigmas=null }
 */
export function buildMergedGraph({ fluxPrompt, ltxPrompt, duration = 3, fps = 16, ratio = "16:9 (Widescreen)", megapixels = 0.25, prefix = "out/merged", fluxSteps = 4, fast = false, sigmas = null }) {
  const g = structuredClone({ ...ltxBase, ...fluxBase });
  // Bridge: Flux VAEDecode (75:65, IMAGE) -> LTX ResizeImageMaskNode (was LoadImage 395)
  g["398:351"].inputs.input = ["75:65", 0];
  delete g["395"]; // LoadImage
  delete g["9"];   // Flux SaveImage
  // Pure t2i: never VAE-encode a stale reference.png (buildFluxGraph already did).
  pruneFluxReferenceBranch(g);
  // Flux side (verbatim — no quality tokens appended)
  g["75:68"].inputs.value = 1280;
  g["75:69"].inputs.value = 768;
  g["75:62"].inputs.steps = fluxSteps;
  g["75:73"].inputs.noise_seed = randSeed();
  g["75:74"].inputs.text = String(fluxPrompt ?? "");
  // LTX side (animates the Flux frame of THIS scene — same-scene linkage)
  g["398:376"].inputs.value = withQualityMotion(ltxPrompt);
  g["403"].inputs.aspect_ratio = ratio;
  g["403"].inputs.megapixels = megapixels;
  g["398:362"].inputs.value = duration;
  g["398:361"].inputs.value = fps;
  g["398:339"].inputs.noise_seed = randSeed();
  g["398:338"].inputs.noise_seed = randSeed();
  const baseSigmas = typeof sigmas === "string" ? sigmas : (sigmas?.base ?? LTX_BASE_SIGMAS);
  const refineSigmas = typeof sigmas === "string" ? LTX_REFINE_SIGMAS : (sigmas?.refine ?? LTX_REFINE_SIGMAS);
  g["398:397"].inputs.sigmas = baseSigmas;
  g["398:396"].inputs.sigmas = refineSigmas;
  pruneLtxPromptEnhance(g);
  if (fast) pruneLtxRefinePass(g);
  g["75"].inputs.filename_prefix = prefix;
  return g;
}

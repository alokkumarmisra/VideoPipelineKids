// ============================================================================
// KVP-based Prompt Architecture — Sanskriti AI Studio
//
// Separates Image Generation KVP from Video Generation KVP, converts each
// KVP into optimized natural-language prompts, detects/prevents conflicts
// between image and video instructions, and maintains character identity,
// appearance, costumes, props and scene continuity across generations.
//
// Pure functions — no network, no fs, no db. Reuses existing identity/quality
// locks from lib/director.mjs (withQualityLock, withAnatomyLock,
// MOTION_FIDELITY_LOCK, motionKeyFor) so the same ComfyUI builders
// (lib/comfy.mjs) and the existing Director pipeline consume the output
// unchanged. Backward compatible — legacy string image_prompt/video_prompt
// fields keep working byte-identically.
// ============================================================================

import {
  withQualityLock, withAnatomyLock, MOTION_FIDELITY_LOCK, motionKeyFor,
} from "./director.mjs";

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v, n = 0) => {
  const t = String(v ?? "").trim();
  return n ? t.slice(0, n) : t;
};
const num = (v, fb = null) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const round1 = (v) => Math.round(Number(v) * 10) / 10;
const dedup = (bits) => [...new Set(bits.filter(Boolean).map((b) => str(b)).filter(Boolean))];

// ---------------------------------------------------------------------------
// KVP type definitions (image generation)
// ---------------------------------------------------------------------------

/**
 * Image Generation KVP — 7 keys describing the keyframe (static image).
 * Each key holds a short phrase, never a full sentence.
 */
export const IMAGE_KVP_KEYS = [
  "action", "emotion", "expression", "bodyLanguage", "setting", "lighting", "camera",
];

/**
 * Video Generation KVP — 6 keys describing motion over time (i2v clip).
 * Motion-only: never restates looks, clothing, style (the keyframe owns those).
 */
export const VIDEO_KVP_KEYS = [
  "characterMotion", "environmentMotion", "lightingAnimation", "facialAnimation", "bodyMotion", "cameraMotion",
];

export const IMAGE_KVP_LABELS = {
  action: "Action",
  emotion: "Emotion",
  expression: "Expression",
  bodyLanguage: "Body Language",
  setting: "Setting",
  lighting: "Lighting",
  camera: "Camera",
};

export const VIDEO_KVP_LABELS = {
  characterMotion: "Character Motion",
  environmentMotion: "Environment Motion",
  lightingAnimation: "Lighting Animation",
  facialAnimation: "Facial Animation",
  bodyMotion: "Body Motion",
  cameraMotion: "Camera Motion",
};

/**
 * Empty image KVP with all 7 keys.
 */
export function emptyImageKVP() {
  return { action: "", emotion: "", expression: "", bodyLanguage: "", setting: "", lighting: "", camera: "" };
}

/**
 * Empty video KVP with all 6 keys.
 */
export function emptyVideoKVP() {
  return { characterMotion: "", environmentMotion: "", lightingAnimation: "", facialAnimation: "", bodyMotion: "", cameraMotion: "" };
}

/**
 * Image KVP entry — key + value + confidence + source.
 */
export class ImageKVPEntry {
  constructor({ key = "", value = "", confidence = 1, source = "user" } = {}) {
    this.key = key;
    this.value = str(value);
    this.confidence = num(confidence, 1);
    this.source = source;
  }
  isEmpty() { return !this.value.trim(); }
  toJSON() { return { key: this.key, value: this.value, confidence: this.confidence, source: this.source }; }
}

/**
 * Video KVP entry — same shape.
 */
export class VideoKVPEntry {
  constructor({ key = "", value = "", confidence = 1, source = "user" } = {}) {
    this.key = key;
    this.value = str(value);
    this.confidence = num(confidence, 1);
    this.source = source;
  }
  isEmpty() { return !this.value.trim(); }
  toJSON() { return { key: this.key, value: this.value, confidence: this.confidence, source: this.source }; }
}

// ---------------------------------------------------------------------------
// Parse an existing natural-language prompt into KVP entries
// ---------------------------------------------------------------------------

const SPLIT_RE = /,\s*|\band\b\s*/i;

export function parsePromptToImageKVP(prompt, { blueprint = {} } = {}) {
  const t = str(prompt);
  if (!t) return emptyImageKVP();
  const out = emptyImageKVP();
  const bits = t.split(SPLIT_RE).map((b) => str(b)).filter(Boolean);
  for (const bit of bits) {
    const l = bit.toLowerCase();
    let assigned = false;
    if (/shot|close.?up|wide|aerial|establishing|pov|angle|eye level|low angle|high angle|top down|static|pan|tilt|dolly|track|orbit|crane|push|pull|zoom/i.test(l)) {
      out.camera = out.camera ? `${out.camera}, ${bit}` : bit; assigned = true;
    }
    if (/light|sun|moon|candle|lamp|neon|soft|harsh|dim|bright|golden|backlight|rim|fill|key light|ambient|natural light|studio light/i.test(l) && !assigned) {
      out.lighting = out.lighting ? `${out.lighting}, ${bit}` : bit; assigned = true;
    }
    if (/temple|forest|mountain|river|palace|village|city|cave|sky|cloud|snow|rain|fire|smoke|mist|fog|hall|courtyard|garden|street|market|ashram|kailash|himalaya/i.test(l) && !assigned) {
      out.setting = out.setting ? `${out.setting}, ${bit}` : bit; assigned = true;
    }
    if (/stand|sit|kneel|lie|bow|fold|raise|lift|hold|carry|dance|walk|run|turn|gesture|hand|arm|leg|posture|stance/i.test(l) && !assigned) {
      out.bodyLanguage = out.bodyLanguage ? `${out.bodyLanguage}, ${bit}` : bit; assigned = true;
    }
    if (/smile|frown|cry|laugh|shout|whisper|gaze|stare|look|peaceful|angry|joyful|sorrow|serene|fierce|calm|devout|reverent/i.test(l) && !assigned) {
      out.expression = out.expression ? `${out.expression}, ${bit}` : bit; assigned = true;
    }
    if (/love|anger|fear|joy|sorrow|devotion|compassion|rage|grief|bliss|awe|reverence|peace|wrath|mercy/i.test(l) && !assigned) {
      out.emotion = out.emotion ? `${out.emotion}, ${bit}` : bit; assigned = true;
    }
    if (/walk|run|dance|fly|swim|play|cook|pray|bless|strike|raise|offer|give|take|speak|sing|chant|meditate|destroy|create|protect|emerge|appear|vanish|transform/i.test(l) && !assigned) {
      out.action = out.action ? `${out.action}, ${bit}` : bit; assigned = true;
    }
    if (!assigned) {
      out.action = out.action ? `${out.action}, ${bit}` : bit;
    }
  }
  return out;
}

export function parsePromptToVideoKVP(prompt, { blueprint = {} } = {}) {
  const t = str(prompt);
  if (!t) return emptyVideoKVP();
  const out = emptyVideoKVP();
  const bits = t.split(SPLIT_RE).map((b) => str(b)).filter(Boolean);
  for (const bit of bits) {
    const l = bit.toLowerCase();
    let assigned = false;
    if (/camera|pan|tilt|dolly|track|orbit|crane|push|pull|zoom|static|locked/i.test(l) && !assigned) {
      out.cameraMotion = out.cameraMotion ? `${out.cameraMotion}, ${bit}` : bit; assigned = true;
    }
    if (/light|glow|fade|brighten|dim|flash|flicker|sunrise|sunset|shadow|highlight/i.test(l) && !assigned) {
      out.lightingAnimation = out.lightingAnimation ? `${out.lightingAnimation}, ${bit}` : bit; assigned = true;
    }
    if (/smile|frown|blink|wink|gaze|stare|look|expression|mouth|eye|eyebrow/i.test(l) && !assigned) {
      out.facialAnimation = out.facialAnimation ? `${out.facialAnimation}, ${bit}` : bit; assigned = true;
    }
    if (/walk|run|dance|fly|swim|jump|turn|gesture|reach|lift|carry|bow|kneel|stand|sit/i.test(l) && !assigned) {
      out.bodyMotion = out.bodyMotion ? `${out.bodyMotion}, ${bit}` : bit; assigned = true;
    }
    if (/wind|rain|snow|cloud|water|fire|smoke|mist|fog|leaf|tree|flower|grass|wave|ripple|glow|pulse/i.test(l) && !assigned) {
      out.environmentMotion = out.environmentMotion ? `${out.environmentMotion}, ${bit}` : bit; assigned = true;
    }
    if (/character|subject|hero|figure|person|deity|god|goddess|demon|animal|creature/i.test(l) && !assigned) {
      out.characterMotion = out.characterMotion ? `${out.characterMotion}, ${bit}` : bit; assigned = true;
    }
    if (!assigned) {
      out.characterMotion = out.characterMotion ? `${out.characterMotion}, ${bit}` : bit;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Convert KVP -> optimized natural-language prompts
// ---------------------------------------------------------------------------

export function imageKVPToPrompt(kvp, { identity = "", characters = [], quality = true } = {}) {
  const k = kvp || emptyImageKVP();
  const bits = [];
  if (str(identity)) bits.push(str(identity));
  if (k.action) bits.push(`Action: ${k.action}`);
  if (k.emotion) bits.push(`Emotion: ${k.emotion}`);
  if (k.expression) bits.push(`Expression: ${k.expression}`);
  if (k.bodyLanguage) bits.push(`Body language: ${k.bodyLanguage}`);
  if (k.setting) bits.push(`Setting: ${k.setting}`);
  if (k.lighting) bits.push(`Lighting: ${k.lighting}`);
  if (k.camera) bits.push(`Camera: ${k.camera}`);
  let t = dedup(bits).join(", ");
  if (quality) t = withQualityLock(t);
  if (characters && characters.length) t = withAnatomyLock(t, characters);
  return t;
}

export function videoKVPToPrompt(kvp, { quality = true } = {}) {
  const k = kvp || emptyVideoKVP();
  const bits = [];
  if (k.characterMotion) bits.push(`Character motion: ${k.characterMotion}`);
  if (k.bodyMotion) bits.push(`Body motion: ${k.bodyMotion}`);
  if (k.facialAnimation) bits.push(`Facial animation: ${k.facialAnimation}`);
  if (k.environmentMotion) bits.push(`Environment motion: ${k.environmentMotion}`);
  if (k.lightingAnimation) bits.push(`Lighting animation: ${k.lightingAnimation}`);
  if (k.cameraMotion) bits.push(`Camera motion: ${k.cameraMotion}`);
  let t = dedup(bits).join(", ");
  if (!t) return MOTION_FIDELITY_LOCK;
  const mk = motionKeyFor().toLowerCase();
  if (!t.toLowerCase().includes(mk)) t = `${t}, ${MOTION_FIDELITY_LOCK}`;
  return t;
}

export function shotToKVP(sh, { blueprint = {} } = {}) {
  const o = sh && typeof sh === "object" ? sh : {};
  const storedImg = o.image_kvp && typeof o.image_kvp === "object" ? o.image_kvp : null;
  const storedVid = o.video_kvp && typeof o.video_kvp === "object" ? o.video_kvp : null;

  const imageKVP = storedImg ? { ...emptyImageKVP(), ...storedImg }
    : parsePromptToImageKVP(str(o.image_prompt), { blueprint });
  const videoKVP = storedVid ? { ...emptyVideoKVP(), ...storedVid }
    : parsePromptToVideoKVP(str(o.video_prompt), { blueprint });

  if (!imageKVP.action && o.action) imageKVP.action = str(o.action);
  if (!imageKVP.emotion && o.emotion) imageKVP.emotion = str(o.emotion);
  if (!imageKVP.expression && o.expression) imageKVP.expression = str(o.expression);
  if (!imageKVP.bodyLanguage && o.body_language) imageKVP.bodyLanguage = str(o.body_language);
  if (!imageKVP.setting && o.location) imageKVP.setting = str(o.location);
  if (!imageKVP.lighting && o.lighting) imageKVP.lighting = str(o.lighting);
  if (!imageKVP.camera && o.camera && typeof o.camera === "object") {
    const cam = o.camera;
    const parts = [cam.shot_type, cam.angle, cam.movement].filter(Boolean).join(", ");
    if (parts) imageKVP.camera = parts;
  }

  if (!videoKVP.characterMotion && o.action) videoKVP.characterMotion = str(o.action);
  if (!videoKVP.bodyMotion && o.motion) videoKVP.bodyMotion = str(o.motion);
  if (!videoKVP.facialAnimation && o.expression) videoKVP.facialAnimation = str(o.expression);
  if (!videoKVP.cameraMotion && o.camera && typeof o.camera === "object" && o.camera.movement) {
    videoKVP.cameraMotion = str(o.camera.movement);
  }

  return { imageKVP, videoKVP };
}

export function kvpToShotFields({ imageKVP, videoKVP, identity = "", characters = [] } = {}) {
  const imagePrompt = imageKVPToPrompt(imageKVP, { identity, characters, quality: false });
  const videoPrompt = videoKVPToPrompt(videoKVP, { quality: false });
  return { imagePrompt, videoPrompt, imageKVP, videoKVP };
}

// ---------------------------------------------------------------------------
// Image/Video conflict detection & resolution
// ---------------------------------------------------------------------------

export function detectImageVideoConflict(imageKVP, videoKVP) {
  const i = imageKVP || emptyImageKVP();
  const v = videoKVP || emptyVideoKVP();
  const conflicts = [];

  if (/static|locked/i.test(str(i.camera)) && /track|dolly|orbit|crane/i.test(str(v.cameraMotion))) {
    conflicts.push("Image camera is static/locked but video requests tracking camera motion");
  }
  if (/track|dolly|orbit|crane/i.test(str(i.camera)) && /^(static|locked)$/i.test(str(v.cameraMotion))) {
    conflicts.push("Image camera requests tracking move but video is static/locked");
  }
  if (/calm|still|peaceful|serene|quiet/i.test(str(i.setting)) && /storm|chaos|violent|raging|turbulent/i.test(str(v.environmentMotion))) {
    conflicts.push("Image setting is calm/peaceful but video environment motion is violent");
  }
  if (/dim|dark|night|dimly/i.test(str(i.lighting)) && /bright|flare|flash|blinding/i.test(str(v.lightingAnimation))) {
    conflicts.push("Image lighting is dim/dark but video lighting animation is bright/flash");
  }
  if (/kneel|sit|lie|bow|still|motionless/i.test(str(i.bodyLanguage)) && /dance|run|jump|fly|leap|spin/i.test(str(v.bodyMotion))) {
    conflicts.push("Image body language is kneeling/sitting/still but video body motion is dynamic");
  }

  const severity = conflicts.some((c) => /camera/i.test(c)) ? "high"
    : conflicts.length > 0 ? "medium" : "low";
  return { conflicts, severity };
}

export function resolveImageVideoConflict(imageKVP, videoKVP) {
  const i = { ...(imageKVP || emptyImageKVP()) };
  const v = { ...(videoKVP || emptyVideoKVP()) };
  const resolved = [];

  const conf = detectImageVideoConflict(i, v);
  for (const c of conf.conflicts) {
    if (/camera.*static|static.*camera/i.test(c)) {
      if (/track|dolly|orbit|crane/i.test(str(v.cameraMotion))) {
        i.camera = str(v.cameraMotion).replace(/camera move$/i, "").trim() || "slow push-in";
        resolved.push("Aligned image camera to video tracking motion");
      }
    }
    if (/setting.*calm|calm.*setting/i.test(c)) {
      i.setting = str(i.setting).replace(/\b(calm|peaceful|serene|quiet)\b/gi, "atmospheric").trim();
      resolved.push("Softened image setting to allow environment motion");
    }
    if (/lighting.*dim|dim.*lighting/i.test(c)) {
      i.lighting = str(i.lighting).replace(/\b(dim|dark|night)\b/gi, "dramatic").trim();
      resolved.push("Adjusted image lighting to allow lighting animation");
    }
    if (/body language.*kneel|kneel.*body language|still|motionless/i.test(c)) {
      i.bodyLanguage = str(i.bodyLanguage).replace(/\b(kneel|sit|lie|bow|still|motionless)\b/gi, "poised").trim();
      resolved.push("Relaxed image body language to allow body motion");
    }
  }
  return { imageKVP: i, videoKVP: v, resolved };
}

export function injectCharacterIdentity(imageKVP, character) {
  const i = { ...(imageKVP || emptyImageKVP()) };
  const c = character && typeof character === "object" ? character : {};
  const ident = str(c.visual_identity_prompt || c.name || c.character_id);
  if (!ident) return i;
  if (!i.setting && str(c.appearance?.environment || c.appearance?.setting)) i.setting = str(c.appearance.environment || c.appearance.setting);
  if (!i.bodyLanguage && str(c.appearance?.posture || c.appearance?.body_language)) i.bodyLanguage = str(c.appearance.posture || c.appearance.body_language);
  if (!i.expression && str(c.appearance?.expression || c.default_expression)) i.expression = str(c.appearance.expression || c.default_expression);
  return i;
}

export function maintainSceneContinuity(imageKVP, videoKVP, { prevImageKVP = {}, prevVideoKVP = {}, carryForward = ["setting", "lighting", "camera", "bodyMotion"] } = {}) {
  const i = { ...(imageKVP || emptyImageKVP()) };
  const v = { ...(videoKVP || emptyVideoKVP()) };
  const p = prevImageKVP || emptyImageKVP();
  const pv = prevVideoKVP || emptyVideoKVP();
  for (const key of carryForward) {
    if (IMAGE_KVP_KEYS.includes(key) && !i[key] && p[key]) i[key] = p[key];
    if (VIDEO_KVP_KEYS.includes(key) && !v[key] && pv[key]) v[key] = pv[key];
  }
  return { imageKVP: i, videoKVP: v };
}

export function validateImageKVP(kvp) {
  const i = kvp || emptyImageKVP();
  const issues = [];
  if (!i.action.trim()) issues.push("Image KVP: action is required to stage the keyframe");
  if (!i.setting.trim()) issues.push("Image KVP: setting is required to ground the scene");
  return { valid: issues.length === 0, issues };
}

export function validateVideoKVP(kvp) {
  const v = kvp || emptyVideoKVP();
  const issues = [];
  const hasMotion = VIDEO_KVP_KEYS.some((k) => str(v[k]).trim());
  if (!hasMotion) issues.push("Video KVP: at least one motion key is required");
  return { valid: issues.length === 0, issues };
}

export function serializeKVP(imageKVP, videoKVP) {
  return {
    image_kvp: imageKVP || emptyImageKVP(),
    video_kvp: videoKVP || emptyVideoKVP(),
    image_kvp_version: 1,
    video_kvp_version: 1,
    kvp_updated_at: Date.now(),
  };
}

export function deserializeKVP(stored = {}) {
  return {
    imageKVP: stored.image_kvp && typeof stored.image_kvp === "object" ? { ...emptyImageKVP(), ...stored.image_kvp } : emptyImageKVP(),
    videoKVP: stored.video_kvp && typeof stored.video_kvp === "object" ? { ...emptyVideoKVP(), ...stored.video_kvp } : emptyVideoKVP(),
  };
}

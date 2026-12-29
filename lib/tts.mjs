// Character dialogue TTS via Edge-TTS (free, local CLI, no API key).
// Hindi voices: hi-IN-SwaraNeural (female — default for small characters
// like Chiku the rabbit), hi-IN-MadhurNeural (male — e.g. Shera the lion).
// English fallback: en-IN-NeerjaNeural / en-IN-PrabhatNeural.
//
// Config shape (scenario JSON, optional):
//   { "tts": { "defaultVoice": "hi-IN-SwaraNeural",
//              "voices": { "chiku": "hi-IN-SwaraNeural", "sheraj": "hi-IN-MadhurNeural" } },
//     "sequence": [ { "title", "image", "motion", "duration?",
//                     "dialogue": [ { "speaker": "chiku", "line": "..." } ] } ] }
//
// One beat -> one wav (lines concatenated with a short pause), cached on
// disk (resumable: existing wav is kept). Emits [asset] JSON lines so the
// frontend run log surfaces voice generation like every other asset.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileSlug } from "./variant.mjs";
import { FFMPEG, FFPROBE } from "./ffmpeg.mjs";

export const HINDI_FEMALE = "hi-IN-SwaraNeural";
export const HINDI_MALE = "hi-IN-MadhurNeural";
export const ENGLISH_FEMALE = "en-IN-NeerjaNeural";
export const ENGLISH_MALE = "en-IN-PrabhatNeural";
export const DEFAULT_VOICE = HINDI_FEMALE;

// Default voice casting by character id when the scenario has no explicit
// tts.voices map: the rabbit Chiku reads young/female, the lion deep/male.
// Unknown ids fall back to the default voice (never crash on new casts).
const CAST_DEFAULTS = [
  [/chiku|rabbit|bunny|minku|mouse|bird|girl|princess|mother|rani|sita/i, "female"],
  [/sher|lion|raja|king|father|hanuman|ram|elephant|hathi/i, "male"],
];

export function voiceFor(speaker, ttsCfg) {
  const tts = ttsCfg && typeof ttsCfg === "object" ? ttsCfg : {};
  const voices = voicesOf(tts);
  const key = String(speaker || "").toLowerCase();
  if (voices[key]) return voices[key];
  const english = /^(en|english)(?:[-_]|$)/i.test(String(tts.language || ""));
  const female = english ? ENGLISH_FEMALE : HINDI_FEMALE;
  const male = english ? ENGLISH_MALE : HINDI_MALE;
  for (const [re, voice] of CAST_DEFAULTS) {
    if (re.test(key)) return voice === "male" ? male : female;
  }
  return tts.defaultVoice || (english ? ENGLISH_FEMALE : DEFAULT_VOICE);
}

function voicesOf(tts) {
  const out = {};
  const v = tts && typeof tts.voices === "object" ? tts.voices : {};
  for (const [k, val] of Object.entries(v)) out[String(k).toLowerCase()] = String(val);
  return out;
}

/** ffprobe duration in seconds (0 when unreadable). */
export function audioDuration(file) {
  try {
    const out = execFileSync(FFPROBE,
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
      { encoding: "utf8" }).trim();
    const d = Number(out);
    return Number.isFinite(d) && d > 0 ? d : 0;
  } catch { return 0; }
}

function runEdgeTts(voice, text, mp3Path, { rate, pitch } = {}) {
  const args = ["--voice", voice, "--text", text, "--write-media", mp3Path];
  if (rate) args.push("--rate", rate);
  if (pitch) args.push("--pitch", pitch);
  const r = spawnSync("edge-tts", args, { encoding: "utf8" });
  if (r.status !== 0 || !fs.existsSync(mp3Path)) {
    throw new Error(`edge-tts failed for voice ${voice}: ${(r.stderr || r.error?.message || "").slice(0, 300)}`);
  }
}

// Is the edge-tts CLI actually installed? The rest of the pipeline assumes it
// is; Phase 5 asks first so an absent provider is REPORTED instead of
// surfacing as a cryptic spawn error. Cached briefly — a spawn probe is not
// free, but a provider installed mid-session should be picked up again.
let ttsProbe = { at: 0, ok: false, detail: "not probed yet" };
export function edgeTtsAvailable({ ttlMs = 60000 } = {}) {
  const now = Date.now();
  if (now - ttsProbe.at < ttlMs) return { ok: ttsProbe.ok, detail: ttsProbe.detail };
  const probe = spawnSync("edge-tts", ["--version"], { encoding: "utf8" });
  const missing = probe.error && probe.error.code === "ENOENT";
  const ok = !missing && (probe.status === 0 || probe.status === null);
  ttsProbe = {
    at: now,
    ok,
    detail: missing
      ? "edge-tts is not installed (the `edge-tts` CLI is not on PATH). Install it with `pip install edge-tts` to enable narration and dialogue."
      : ok ? String(probe.stdout || "edge-tts available").trim().slice(0, 120)
        : `edge-tts exited with code ${probe.status}: ${(probe.stderr || probe.error?.message || "").slice(0, 200)}`,
  };
  return { ok: ttsProbe.ok, detail: ttsProbe.detail };
}

/**
 * Synthesize one line to `outFile` (mp3 when the name ends in .mp3, else wav).
 * Phase 5's narration/dialogue jobs call this so Movie audio rides the exact
 * same provider path as every other voice in the studio.
 * @returns {{file:string, voice:string, bytes:number}}
 */
export function synthesizeSpeech({ voice = DEFAULT_VOICE, text, outFile, rate, pitch }) {
  const line = String(text || "").trim();
  if (!line) throw new Error("Nothing to speak: the text is empty");
  if (!outFile) throw new Error("outFile is required");
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  const availability = edgeTtsAvailable();
  if (!availability.ok) throw new Error(availability.detail);
  if (/\.wav$/i.test(outFile)) {
    const mp3 = outFile.replace(/\.wav$/i, ".tmp.mp3");
    runEdgeTts(voice, line, mp3, { rate, pitch });
    toWav(mp3, outFile);
    try { fs.unlinkSync(mp3); } catch { /* best-effort */ }
  } else {
    runEdgeTts(voice, line, outFile, { rate, pitch });
  }
  return { file: outFile, voice, bytes: fs.existsSync(outFile) ? fs.statSync(outFile).size : 0 };
}

// ---------------------------------------------------------------------------
// Dialogue-aware clip-length analysis (the "system sets the clip length"
// rule): estimate how long the spoken dialogue needs from the TEXT plus the
// per-line delivery (expression / emotion / pitch) — before any audio exists.
// After TTS, beatTargetDuration measures the real wav and wins; this estimate
// is what sizes the ComfyUI clip request and the UI plan when no wav exists
// yet, so long lines automatically get long clips and short lines stay short.
//
// Model: neutral speech ≈ 2.5 words/s (≈150 wpm); Devanagari reads a touch
// slower (≈2.2 words/s). Delivery factors stretch/shrink that base:
// sad/whisper/low-pitch speak slowly, excited/angry/high-pitch speak fast.
// Plus a 0.35s pause between lines (matches DIALOGUE_SEGMENT_PAUSE) and a
// 0.5s breathing tail. Never shrinks below `base`.
const NEUTRAL_WPS = 2.5;
const DEVANAGARI_WPS = 2.2;
const hasDevanagari = (t) => /[\u0900-\u097F]/.test(String(t || ""));

function deliveryFactor({ expression, emotion, pitch } = {}) {
  const t = `${expression || ""} ${emotion || ""}`.toLowerCase();
  let f = 1;
  if (/sad|sorrow|cry|crying|tearful|mourn|grief|whisper|soft|gentle|calm|slow/i.test(t)) f *= 1.25;
  if (/shout|yell|scream|loud|roar/i.test(t)) f *= 1.15;
  if (/angry|furious|rage|stern/i.test(t)) f *= 1.1;
  if (/scared|fear|trembl|nervous|anxious/i.test(t)) f *= 1.05;
  if (/happy|joy|laugh|excit|energetic|cheer|playful|brisk|fast/i.test(t)) f *= 0.95;
  if (String(pitch || "").toLowerCase() === "low") f *= 1.1;
  else if (String(pitch || "").toLowerCase() === "high") f *= 0.95;
  return f;
}

/** Per-line expressive TTS prosody for edge-tts (--rate/--pitch). Explicit
 *  per-line pitch wins; otherwise emotion/expression imply delivery. Returns
 *  { rate, pitch } — rate as "+10%"/"-15%", pitch as "+10Hz"/"-8Hz" (null =
 *  neutral, flag omitted). NOTE: edge-tts validates pitch against
 *  ^[+-]\d+Hz$ — a "%" pitch is rejected with ValueError, so pitch MUST be
 *  formatted in Hz, never percent. */
export function prosodyFor(line = {}, beatEmotion = "") {
  const explicit = String(line.pitch || "").toLowerCase();
  const t = `${line.expression || ""} ${line.emotion || ""} ${beatEmotion || ""}`.toLowerCase();
  let rate = 0;
  if (/sad|sorrow|cry|crying|tearful|mourn|grief|whisper|soft|gentle|calm|slow/i.test(t)) rate -= 15;
  else if (/angry|furious|rage|stern|shout|yell|scream|loud/i.test(t)) rate += 10;
  else if (/happy|joy|laugh|excit|energetic|cheer|playful/i.test(t)) rate += 5;
  else if (/scared|fear|trembl|nervous/i.test(t)) rate += 5;
  let pitch = 0;
  if (explicit === "low") pitch = -10;
  else if (explicit === "high") pitch = 10;
  else if (/scared|fear|excit|happy|joy|young|child|surpris/i.test(t)) pitch = 8;
  else if (/angry|sad|older|deep|stern|villain|serious/i.test(t)) pitch = -8;
  const fmtRate = (v) => (v === 0 ? null : `${v > 0 ? "+" : ""}${v}%`);
  const fmtPitch = (v) => (v === 0 ? null : `${v > 0 ? "+" : ""}${v}Hz`);
  return { rate: fmtRate(rate), pitch: fmtPitch(pitch) };
}

/** Estimated spoken seconds for a beat's dialogue (text + delivery aware).
 *  Pure (no fs) so planners and tests can use it without audio. */
export function estimateDialogueDuration(dialogue, { base = 0, pause = 0.35, tail = 0.5 } = {}) {
  const lines = Array.isArray(dialogue) ? dialogue.filter((d) => d && String(d.line || "").trim()) : [];
  if (!lines.length) return Number(base) || 0;
  const gap = Number.isFinite(Number(pause)) && Number(pause) >= 0 ? Number(pause) : 0;
  let total = 0;
  lines.forEach((d, i) => {
    const text = String(d.line || "").trim();
    const words = text.split(/\s+/).filter(Boolean).length;
    // No whitespace (rare) — fall back to a char rate so we never estimate 0.
    const wps = hasDevanagari(text) ? DEVANAGARI_WPS : NEUTRAL_WPS;
    const raw = words ? words / wps : text.length / (wps * 5);
    const dur = Math.max(1, raw * deliveryFactor(d));
    total += dur + (i < lines.length - 1 ? gap : 0);
  });
  total += Number.isFinite(Number(tail)) && Number(tail) > 0 ? Number(tail) : 0;
  const floor = Number(base) || 0;
  return Math.round(Math.max(floor, total) * 10) / 10;
}

function toWav(mp3Path, wavPath) {
  // Wav2Lip-friendly: 16kHz mono PCM.
  execFileSync(FFMPEG, ["-y", "-v", "error", "-i", mp3Path,
    "-ac", "1", "-ar", "16000", "-acodec", "pcm_s16le", wavPath],
    { stdio: "inherit" });
}

/** dialogue wav filename for beat n (shared by runners + lip-sync). */
export function dialogueWavFile(prefix, n, title) {
  return `${prefix}_dlg${n}_${fileSlug(title)}.wav`;
}

/**
 * Clip length for a beat: the configured duration, grown to fit the spoken
 * dialogue. When the voice wav already exists its REAL length wins (+0.5s
 * breathing room); otherwise the text+delivery estimate sizes the request so
 * long lines automatically get long clips and short lines stay short. This
 * is what makes the video length depend on the dialogue length.
 */
export function beatTargetDuration({ outDir, prefix, n, beat, fallback = 3 }) {
  const d = Number(beat?.duration);
  const base = Number.isFinite(d) && d > 0 ? d : fallback;
  try {
    const wav = path.join(outDir, dialogueWavFile(prefix, n, beat?.title));
    if (fs.existsSync(wav)) {
      const ad = audioDuration(wav);
      if (ad > 0) return Math.max(base, Math.ceil((ad + 0.5) * 10) / 10);
    }
  } catch { /* fall back to estimate */ }
  try {
    const est = estimateDialogueDuration(beat?.dialogue, { base });
    if (est > 0) return Math.max(base, est);
  } catch { /* fall back to configured */ }
  return base;
}

/**
 * Synthesize one beat's dialogue to `<prefix>_dlg<n>_<slug>.wav`.
 * Resumable: an existing wav is kept (delete it to re-voice).
 * @returns {{ file: string|null, duration: number }} (null when no dialogue)
 */
export function genBeatAudio({ outDir, prefix, n, title, dialogue, ttsCfg, tag = "[tts]", beat = null }) {
  const lines = Array.isArray(dialogue) ? dialogue.filter((d) => d && String(d.line || "").trim()) : [];
  if (!lines.length) return { file: null, duration: 0 };
  const beatEmotion = beat && typeof beat === "object"
    ? String(beat.emotion || beat.expression || "")
    : "";
  const slug = fileSlug(title);
  const wavBase = dialogueWavFile(prefix, n, title);
  const wavPath = path.join(outDir, wavBase);
  if (fs.existsSync(wavPath)) {
    const d = audioDuration(wavPath);
    console.log(`${tag} beat ${n} dialogue audio — exists, skipping (${d.toFixed(1)}s)`);
    console.log(`[asset] ${JSON.stringify({ kind: "audio", file: wavBase, stage: "dialogue", index: n })}`);
    return { file: wavBase, duration: d };
  }
  console.log(`${tag} beat ${n} dialogue (${lines.length} line${lines.length === 1 ? "" : "s"})...`);
  const tmpParts = [];
  try {
    lines.forEach((d, i) => {
      const voice = voiceFor(d.speaker, ttsCfg);
      const part = path.join(outDir, `${prefix}_dlg${n}_${slug}_p${i}.mp3`);
      const prosody = prosodyFor(d, beatEmotion);
      const bits = [prosody.rate ? `rate ${prosody.rate}` : null, prosody.pitch ? `pitch ${prosody.pitch}` : null]
        .filter(Boolean).join(" ");
      console.log(`${tag}   ${d.speaker || "voice"} (${voice}${bits ? `, ${bits}` : ""}): ${String(d.line).slice(0, 80)}`);
      runEdgeTts(voice, String(d.line), part, prosody);
      tmpParts.push(part);
    });
    // Stitch parts with a 0.35s pause between speakers (silence file).
    const silence = path.join(outDir, `${prefix}_dlg${n}_${slug}_sil.mp3`);
    execFileSync(FFMPEG, ["-y", "-v", "error", "-f", "lavfi",
      "-i", "anullsrc=r=24000:cl=mono", "-t", "0.35", "-acodec", "libmp3lame", silence]);
    const list = path.join(outDir, `${prefix}_dlg${n}_${slug}_list.txt`);
    const entries = [];
    tmpParts.forEach((p, i) => {
      entries.push(`file '${path.basename(p)}'`);
      if (i < tmpParts.length - 1) entries.push(`file '${path.basename(silence)}'`);
    });
    fs.writeFileSync(list, entries.join("\n") + "\n");
    const mixed = path.join(outDir, `${prefix}_dlg${n}_${slug}_mix.mp3`);
    execFileSync(FFMPEG, ["-y", "-v", "error", "-f", "concat", "-safe", "0",
      "-i", list, "-c", "copy", mixed]);
    toWav(mixed, wavPath);
    for (const f of [...tmpParts, silence, list, mixed]) {
      try { fs.unlinkSync(f); } catch { /* best-effort */ }
    }
  } catch (e) {
    for (const f of tmpParts) { try { fs.unlinkSync(f); } catch { /* keep going */ } }
    throw e;
  }
  const d = audioDuration(wavPath);
  console.log(`${tag} beat ${n} dialogue audio -> ${wavBase} (${d.toFixed(1)}s)`);
  console.log(`[asset] ${JSON.stringify({ kind: "audio", file: wavBase, stage: "dialogue", index: n })}`);
  return { file: wavBase, duration: d };
}

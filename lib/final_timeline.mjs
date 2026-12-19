// Absolute-timeline final assembly.
//
// The historical final cut was a sequential ffmpeg concat of clip files. That
// is lossless and correct for plain character sequences, but it cannot honor
// a Director-approved master timeline: `start_time` / `end_time` /
// `song_start_time` / `song_end_time` were metadata only. This module is the
// render-time seam: when EVERY beat carries a usable absolute window, the
// final is composited onto a black canvas at those exact offsets and the
// uploaded master audio is mapped as the soundtrack. Plain start/end are
// trusted only for imported storyboards (or an explicit `absoluteTiming`
// opt-in); Director shots carry SCENE-RELATIVE start/end and must anchor on
// song_* fields. Legacy configs keep the sequential concat path (see
// lib/sequence.mjs).
//
// Pure helpers are exported for tests; only assembleTimelineFinal touches
// ffmpeg, and it uses the shared binary resolver in lib/ffmpeg.mjs.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { probeClipSpec } from "./lipsync.mjs";
import { FFMPEG, FFPROBE } from "./ffmpeg.mjs";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Director uploads are copied here by /api/director/boards/:id/audio-upload. */
export const DIRECTOR_AUDIO_DIR = path.join(ROOT, "director");

const round3 = (n) => Math.round(Number(n) * 1000) / 1000;
const even = (n) => {
  const v = Math.max(2, Math.round(Number(n) || 0));
  return v % 2 === 0 ? v : v + 1;
};

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function probeAudioDuration(file) {
  try {
    const out = execFileSync(FFPROBE,
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
      { encoding: "utf8" }).trim();
    const d = Number(out);
    return Number.isFinite(d) && d > 0 ? d : 0;
  } catch { return 0; }
}

/**
 * Absolute render window for one beat. `song_*` wins: for multi-shot Director
 * beats, the plain start/end are scene-relative and the song fields are the
 * absolute audio-clock offsets. Plain start/end are accepted for storyboard
 * imports whose windows are already absolute.
 */
export function absoluteBeatWindow(beat, fallbackDuration = 0) {
  const b = beat && typeof beat === "object" ? beat : {};
  const songStart = num(b.song_start_time);
  const songEnd = num(b.song_end_time);
  const relStart = num(b.start_time);
  const relEnd = num(b.end_time);
  const duration = num(b.duration) || num(fallbackDuration) || 0;
  let start;
  if (songStart !== null) start = songStart;
  else if (songEnd !== null && duration > 0) start = round3(songEnd - duration);
  else start = relStart;
  const end = songEnd !== null ? songEnd : relEnd;
  if (start !== null && start >= 0 && end !== null && end > start) {
    return { start: round3(start), end: round3(end) };
  }
  if (start !== null && start >= 0 && duration > 0) {
    return { start: round3(start), end: round3(start + duration) };
  }
  if (end !== null && end > 0 && duration > 0 && end - duration >= 0) {
    return { start: round3(end - duration), end: round3(end) };
  }
  return null;
}

/**
 * True when a beat carries an explicit audio-clock anchor. Scene-relative
 * `start_time`/`end_time` alone are NOT absolute: multi-shot story boards use
 * them as offsets inside their scene, and treating those as master-clock
 * positions would silently rearrange a board that has no song at all.
 */
export function hasAbsoluteAnchor(beat) {
  const b = beat && typeof beat === "object" ? beat : {};
  return num(b.song_start_time) !== null || num(b.song_end_time) !== null;
}

/**
 * Decide whether absolute render placement is possible.
 * All beats must carry a window, and — unless the config explicitly carries
 * master-clock plain windows (import/opt-in) — a song-clock anchor. A partial
 * plan would silently sequentialize the unknown beats beside precisely-placed
 * ones, which is worse than the honest legacy concat path.
 */
export function buildTimelineAssemblyPlan({ sequence = [], masterDuration = 0, fallbackDuration = 0, requireSongAbsolute = true } = {}) {
  const beats = Array.isArray(sequence) ? sequence : [];
  if (!beats.length) return { enabled: false, reason: "no beats", windows: [], duration: 0, gaps: [], overlaps: [] };
  if (requireSongAbsolute && beats.some((b) => !hasAbsoluteAnchor(b))) {
    return { enabled: false, reason: "some beats have no song-clock anchor", windows: [], duration: 0, gaps: [], overlaps: [] };
  }
  const windows = beats.map((b) => absoluteBeatWindow(b, fallbackDuration));
  if (windows.some((w) => !w)) {
    return { enabled: false, reason: "some beats have no absolute window", windows: [], duration: 0, gaps: [], overlaps: [] };
  }
  const master = Math.max(0, num(masterDuration) || 0);
  const lastEnd = Math.max(...windows.map((w) => w.end));
  const duration = round3(Math.max(master, lastEnd));
  const gaps = [];
  const overlaps = [];
  for (let i = 1; i < windows.length; i++) {
    const prev = windows[i - 1];
    const cur = windows[i];
    if (cur.start > prev.end + 0.005) gaps.push({ from: round3(prev.end), to: cur.start });
    if (cur.start < prev.end - 0.005) overlaps.push({ from: cur.start, to: round3(prev.end) });
  }
  return {
    enabled: true,
    windows,
    duration,
    gaps,
    overlaps,
    reason: gaps.length || overlaps.length
      ? `${gaps.length} gap(s), ${overlaps.length} overlap(s) preserved as authored`
      : "gapless absolute windows",
  };
}

/**
 * True when a config's plain beat start/end are MASTER-CLOCK windows rather
 * than scene-relative shot offsets. Imported storyboards (storyboardToScenario)
 * always write absolute clocks; hand-authored configs can opt in explicitly.
 * Director boards NEVER opt in here: their shots reuse relative start/end.
 */
export function usePlainAbsoluteWindows(cfg) {
  if (!cfg || typeof cfg !== "object") return false;
  if (cfg.absoluteTiming === true || cfg.timelineAbsolute === true) return true;
  const meta = cfg.importMeta;
  return !!meta && typeof meta === "object" && String(meta.source || "") === "json-import";
}

/**
 * Pick the config field that drives the master clock. `song` wins over
 * `sourceAudio`: that is the same priority audio_timeline.mjs / the Director
 * planner use to derive targetSeconds. An analysis-only object with no `file`
 * is skipped rather than blocking a usable soundtrack behind it.
 */
export function selectMasterAudioMeta(cfg) {
  if (!cfg || typeof cfg !== "object") return null;
  for (const source of ["song", "sourceAudio"]) {
    const a = cfg[source];
    if (a && typeof a === "object" && a.file) return { ...a, source };
  }
  return null;
}

/** Resolve the uploaded master soundtrack from a scenario config. */
export function resolveMasterAudio(cfg) {
  const audio = selectMasterAudioMeta(cfg);
  if (!audio) return null;
  const file = String(audio.file);
  if (path.basename(file) !== file || !/\.(mp3|wav|m4a|aac|flac)$/i.test(file)) {
    throw new Error("invalid master audio filename");
  }
  const audioPath = path.join(DIRECTOR_AUDIO_DIR, file);
  if (!fs.existsSync(audioPath)) throw new Error(`master audio is missing: ${file}`);
  let duration = num(audio.durationSeconds) || 0;
  if (!(duration > 0)) duration = probeAudioDuration(audioPath);
  if (!(duration > 0)) throw new Error("could not determine master audio duration");
  return { file, path: audioPath, durationSeconds: round3(duration), source: audio.source, meta: audio };
}

/**
 * Build the ffmpeg argv for a timeline composite. Pure apart from ffprobe
 * spec probing (which degrades to a safe 640x360/24 fallback when unavailable)
 * so tests can assert the exact placement expressions without running a job.
 */
export function buildTimelineFfmpegArgs({ outDir, picks, windows, duration, masterAudioPath = null, finalPath }) {
  const files = picks.map((f) => (path.isAbsolute(f) ? f : path.join(outDir, f)));
  if (!files.length) throw new Error("timeline assembly needs at least one clip");
  if (!windows || windows.length !== files.length) throw new Error("timeline windows/clips count mismatch");
  if (!(duration > 0)) throw new Error("timeline duration must be positive");

  // Missing files are fine while asserting argv in tests (and degrade to the
  // safe default canvas here) — don't let ffprobe spew ENOENT on a pure call.
  const specs = files.map((f) => (fs.existsSync(f) ? probeClipSpec(f) : null));
  const base = specs.find((s) => s && s.width && s.height) || {};
  const width = even(base.width || 640);
  const height = even(base.height || 360);
  const fps = Math.min(60, Math.max(1, Number(base.fps) > 0 ? Number(base.fps) : 24));

  const args = ["-y", "-v", "error"];
  args.push("-f", "lavfi", "-i", `color=c=black:s=${width}x${height}:r=${fps}:d=${duration.toFixed(3)}`);
  for (const file of files) args.push("-i", file);
  const masterIndex = files.length + 1;
  if (masterAudioPath) args.push("-i", masterAudioPath);
  const silenceIndex = masterAudioPath ? masterIndex + 1 : masterIndex;
  args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");

  const filters = [];
  let canvas = "bg";
  for (let i = 0; i < files.length; i++) {
    const start = round3(windows[i].start);
    const span = round3(windows[i].end - start);
    // Trim to the APPROVED window before offsetting: a clip that ran a few
    // frames long must not bleed into the next beat. Shorter clips simply end
    // early and leave the authored gap black/silent.
    filters.push(
      `[${i + 1}:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps},setsar=1,` +
      `trim=duration=${span.toFixed(3)},setpts=PTS-STARTPTS+${start.toFixed(3)}/TB[v${i}]`
    );
    const next = i === files.length - 1 ? "vout" : `mix${i}`;
    filters.push(`[${canvas}][v${i}]overlay=x=0:y=0:eof_action=pass:repeatlast=0[${next}]`);
    canvas = next;
  }

  if (masterAudioPath) {
    // The uploaded original is the clock AND the soundtrack. Never mix the
    // generated clip audio over it — that used to double every dialogue line.
    filters.push(`[${masterIndex}:a:0]aresample=48000,apad[aout]`);
  } else {
    const mixed = [];
    for (let i = 0; i < files.length; i++) {
      if (!specs[i] || !specs[i].hasAudio) continue;
      const start = round3(windows[i].start);
      const span = round3(windows[i].end - start);
      filters.push(`[${i + 1}:a:0]aresample=48000,atrim=duration=${span.toFixed(3)},` +
        `asetpts=PTS-STARTPTS+${start.toFixed(3)}/TB[ac${i}]`);
      mixed.push(`[ac${i}]`);
    }
    if (!mixed.length) {
      filters.push(`[${silenceIndex}:a:0]anull[aout]`);
    } else {
      mixed.push(`[${silenceIndex}:a:0]`);
      filters.push(`${mixed.join("")}amix=inputs=${mixed.length}:duration=longest:normalize=0,apad[aout]`);
    }
  }

  args.push("-filter_complex", filters.join(";"));
  args.push("-map", "[vout]", "-map", "[aout]");
  args.push("-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-r", String(fps));
  args.push("-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2");
  args.push("-t", duration.toFixed(3), "-movflags", "+faststart", finalPath);
  return args;
}

/** Composite clips at their absolute audio-clock offsets. */
export function assembleTimelineFinal({ outDir, picks, windows, duration, masterAudioPath = null, finalPath, tag = "" }) {
  const args = buildTimelineFfmpegArgs({ outDir, picks, windows, duration, masterAudioPath, finalPath });
  if (tag) {
    console.log(`${tag} timeline final assembly: ${picks.length} clip(s), ${duration.toFixed(2)}s, ${masterAudioPath ? "master soundtrack" : "clip audio"}`);
  }
  execFileSync(FFMPEG, args, { stdio: "inherit" });
  return finalPath;
}

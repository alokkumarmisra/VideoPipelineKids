// P0 synchronization proof: approved absolute windows reach the FINAL render.
// Run: node --test tests/final_timeline_sync.test.mjs (from the repo root)
//
// What is pinned here:
//   * song_* absolute windows outrank scene-relative start/end,
//   * a plan only enables when EVERY beat has a window (no silent partial
//     placement beside legacy beats),
//   * gaps/overlaps are preserved as authored instead of being concatenated
//     away,
//   * the ffmpeg argv places clip 2 at its master-clock offset and maps the
//     uploaded master audio as the only soundtrack,
//   * both Generate and Stitch-only finish through the same final cutter,
//   * LTX sizes native-audio clips from dialogue like Wan already did,
//   * a timing-only project save refreshes shot columns without regenerating.
//
// The last test is a REAL ffmpeg composite when ffmpeg is installed; it skips
// honestly (never fakes a pass) when the binary is unavailable.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
  absoluteBeatWindow,
  buildTimelineAssemblyPlan,
  buildTimelineFfmpegArgs,
  assembleTimelineFinal,
  usePlainAbsoluteWindows,
  selectMasterAudioMeta,
} from "../lib/final_timeline.mjs";
import { FFMPEG, FFPROBE } from "../lib/ffmpeg.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("song-absolute timing wins over scene-relative fields", () => {
  assert.deepEqual(
    absoluteBeatWindow({
      start_time: 1, end_time: 2, song_start_time: 5.25, song_end_time: 7.75, duration: 3,
    }),
    { start: 5.25, end: 7.75 });
  assert.deepEqual(
    absoluteBeatWindow({ start_time: 3, duration: 2 }),
    { start: 3, end: 5 });
  assert.deepEqual(
    absoluteBeatWindow({ start_time: 1.5, song_end_time: 5, duration: 2 }),
    { start: 3, end: 5 });
  assert.equal(absoluteBeatWindow({ title: "legacy" }), null);
});

test("plan enables only for complete absolute windows and keeps gaps/overlaps", () => {
  const enabled = buildTimelineAssemblyPlan({
    sequence: [
      { title: "a", song_start_time: 0, song_end_time: 2, duration: 2 },
      { title: "b", song_start_time: 3, song_end_time: 5, duration: 2 },
      { title: "c", song_start_time: 4.5, song_end_time: 6, duration: 1.5 },
    ],
    masterDuration: 6.5,
  });
  assert.equal(enabled.enabled, true);
  assert.deepEqual(enabled.windows, [
    { start: 0, end: 2 }, { start: 3, end: 5 }, { start: 4.5, end: 6 },
  ]);
  assert.equal(enabled.duration, 6.5);
  assert.deepEqual(enabled.gaps, [{ from: 2, to: 3 }]);
  assert.deepEqual(enabled.overlaps, [{ from: 4.5, to: 5 }]);

  const partial = buildTimelineAssemblyPlan({
    sequence: [
      { title: "a", song_start_time: 0, song_end_time: 2 },
      { title: "b", song_start_time: 3 },
    ],
    masterDuration: 4,
  });
  assert.equal(partial.enabled, false);
  assert.match(partial.reason, /no absolute window/);

  const unanchored = buildTimelineAssemblyPlan({
    sequence: [
      { title: "a", start_time: 0, end_time: 2, duration: 2 },
      { title: "b", start_time: 2, end_time: 4, duration: 2 },
    ],
    masterDuration: 4,
  });
  assert.equal(unanchored.enabled, false);
  assert.match(unanchored.reason, /no song-clock anchor/);
});

test("scene-relative shot times stay sequential; imported clocks opt in", () => {
  const relative = [
    { title: "a", start_time: 0, end_time: 2, duration: 2 },
    { title: "b", start_time: 0, end_time: 1, duration: 1, scene_number: 2 },
  ];
  assert.equal(buildTimelineAssemblyPlan({ sequence: relative, masterDuration: 3 }).enabled, false);

  const imported = buildTimelineAssemblyPlan({
    sequence: relative,
    masterDuration: 3,
    requireSongAbsolute: false,
  });
  assert.equal(imported.enabled, true);
  assert.deepEqual(imported.windows, [{ start: 0, end: 2 }, { start: 0, end: 1 }]);

  assert.equal(usePlainAbsoluteWindows({ sequence: relative }), false);
  assert.equal(usePlainAbsoluteWindows({ importMeta: { source: "json-import" } }), true);
  assert.equal(usePlainAbsoluteWindows({ absoluteTiming: true }), true);
});

test("master clock prefers the saved song over analysis narration", () => {
  const both = selectMasterAudioMeta({
    song: { file: "song.mp3", durationSeconds: 42 },
    sourceAudio: { file: "voice.wav", durationSeconds: 42 },
  });
  assert.equal(both.source, "song");
  assert.equal(both.file, "song.mp3");

  const analysisOnly = selectMasterAudioMeta({
    song: { durationSeconds: 42 },
    sourceAudio: { file: "voice.wav", durationSeconds: 42 },
  });
  assert.equal(analysisOnly.source, "sourceAudio");
  assert.equal(selectMasterAudioMeta({}), null);
});

test("ffmpeg argv places clips at master offsets and maps master audio once", () => {
  const args = buildTimelineFfmpegArgs({
    outDir: path.join(ROOT, "outputs", "demo"),
    picks: ["clip1.mp4", "clip2.mp4"],
    windows: [{ start: 0, end: 2 }, { start: 3, end: 5 }],
    duration: 6.5,
    masterAudioPath: path.join(ROOT, "director", "song.wav"),
    finalPath: "final.mp4",
  });
  const joined = args.join(" ");
  assert.match(joined, /color=c=black/);
  assert.match(joined, /setpts=PTS-STARTPTS\+0\.000\/TB/);
  assert.match(joined, /setpts=PTS-STARTPTS\+3\.000\/TB/);
  assert.match(joined, /trim=duration=2\.000,setpts=PTS-STARTPTS/);
  assert.match(joined, /\[3:a:0\]aresample=48000,apad\[aout\]/);
  assert.match(joined, /-map \[vout\] -map \[aout\]/);
  assert.match(joined, /-t 6\.500 -movflags \+faststart final\.mp4/);
});

test("clip audio is window-trimmed and the sequential master is padded", () => {
  const tl = readSrc("lib/final_timeline.mjs");
  assert.match(tl, /atrim=duration=\$\{span\.toFixed\(3\)\}/,
    "clip audio must not bleed past its approved window");
  assert.match(tl, /amix=inputs=\$\{mixed\.length\}:duration=longest:normalize=0,apad\[aout\]/);
  const seq = readSrc("lib/sequence.mjs");
  assert.match(seq, /"-af", "apad", "-c:a", "aac"/,
    "sequential master mux must pad metadata-only tails");
  assert.match(seq, /const targetDuration = Math\.max\(master\.durationSeconds, videoDuration \|\| 0\)/,
    "a short master file must not truncate dialogue-sized clips");
});

test("Generate and Stitch-only share the timeline-aware final cutter", () => {
  const seq = readSrc("lib/sequence.mjs");
  assert.ok(seq.includes("buildTimelineAssemblyPlan"), "final cutter must consult the absolute plan");
  assert.ok(seq.includes("assembleTimelineFinal"), "final cutter must composite at absolute offsets");
  assert.ok(seq.includes("attachMasterAudio"), "sequential fallback must still attach the master");
  assert.match(seq, /requireSongAbsolute: !usePlainAbsoluteWindows\(cfg\)/,
    "scene-relative Director shots must not be placed on the master clock");
  const finalizeUses = seq.match(/finalizeFinalCut\(/g) || [];
  assert.ok(finalizeUses.length >= 3, `expected definition + 2 call sites, saw ${finalizeUses.length}`);
  // The old Generate path must not own a second, masterless inline mux.
  assert.ok(!seq.includes("const masterAudio = cfg.sourceAudio || cfg.song;"),
    "duplicate inline mux removed — one canonical master path");
});

test("LTX native-audio clips are sized from dialogue", () => {
  const src = readSrc("scripts/character_sequence.mjs");
  assert.ok(src.includes("beatTargetDuration"), "LTX runner must use dialogue-aware sizing");
  assert.match(src, /duration: Math\.max\(1, Math\.ceil\(beatTargetDuration\(/);
  // LTX `398:362` is a PrimitiveInt — a fractional dialogue estimate would
  // be rejected or silently truncated by ComfyUI.
  const dlg = readSrc("scripts/dialogue_lipsync.mjs");
  assert.match(dlg, /duration: Math\.max\(1, Math\.ceil\(beatTargetDuration\(/);
  assert.ok(!/duration: cfg\.sequence\[i\]\.duration \?\? cfg\.duration/.test(src),
    "static beat duration must not bypass dialogue sizing");
});

test("timing-only saves refresh shot metadata without regenerating", () => {
  const lib = readSrc("lib/project_versioning.mjs");
  assert.ok(lib.includes("export function timingDelta"), "timing delta must exist");
  assert.ok(lib.includes('"song_start_time"'), "absolute song fields must be compared");
  const srv = readSrc("frontend/server.mjs");
  assert.ok(srv.includes("timingDelta"), "server must apply the timing delta");
  assert.match(srv, /UPDATE project_assets SET scene_number=\$3/);
  assert.match(srv, /video_type IN \('YOUTUBE','INSTAGRAM'\)/);
  assert.ok(!/status = 'PENDING', file_path = NULL[\s\S]{0,300}timingDelta/.test(srv),
    "timing refresh must never reset completed assets");
});

function run(bin, args, label) {
  const r = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  assert.equal(r.status, 0, `${label} failed: ${r.stderr || r.stdout}`);
  return r;
}

function ffmpegAvailable() {
  try { return spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status === 0; }
  catch { return false; }
}

function pixelAt(file, seconds) {
  const r = spawnSync(FFMPEG, [
    "-v", "error", "-ss", String(seconds), "-i", file,
    "-vf", "crop=1:1:32:32,format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-",
  ], { maxBuffer: 1024 * 1024 });
  assert.equal(r.status, 0, `pixel probe failed at ${seconds}s: ${String(r.stderr)}`);
  assert.ok(r.stdout.length >= 3, `no frame decoded at ${seconds}s`);
  return Array.from(r.stdout.slice(0, 3));
}

test("RUNTIME: clips render at approved offsets with gaps and master audio", (t) => {
  if (!ffmpegAvailable()) {
    t.skip("ffmpeg is not installed — real composite not run (no fake pass)");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "final-timeline-sync-"));
  try {
    const red = path.join(dir, "red.mp4");
    const blue = path.join(dir, "blue.mp4");
    const master = path.join(dir, "master.wav");
    const final = path.join(dir, "final.mp4");
    run(FFMPEG, ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:r=10:d=2",
      "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
      "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", red], "red clip");
    run(FFMPEG, ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=10:d=2",
      "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
      "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", blue], "blue clip");
    run(FFMPEG, ["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
      "-t", "6.5", "-c:a", "pcm_s16le", master], "master audio");

    const plan = buildTimelineAssemblyPlan({
      sequence: [
        { title: "a", song_start_time: 0, song_end_time: 2, duration: 2 },
        { title: "b", song_start_time: 3, song_end_time: 5, duration: 2 },
      ],
      masterDuration: 6.5,
    });
    assert.equal(plan.enabled, true);
    assembleTimelineFinal({
      outDir: dir, picks: [red, blue], windows: plan.windows, duration: plan.duration,
      masterAudioPath: master, finalPath: final, tag: "[sync-test]",
    });

    const probe = run(FFPROBE, ["-v", "error", "-show_entries", "format=duration",
      "-of", "csv=p=0", final], "final probe");
    assert.ok(Math.abs(Number(probe.stdout.trim()) - 6.5) < 0.2, `unexpected duration: ${probe.stdout}`);

    const redPx = pixelAt(final, 0.5);
    const gapPx = pixelAt(final, 2.5);
    const bluePx = pixelAt(final, 3.5);
    const tailPx = pixelAt(final, 5.5);
    assert.ok(redPx[0] > 180 && redPx[1] < 80 && redPx[2] < 80, `expected red at 0.5s, got ${redPx}`);
    assert.ok(gapPx.every((v) => v < 30), `expected authored gap at 2.5s, got ${gapPx}`);
    assert.ok(bluePx[2] > 180 && bluePx[0] < 80, `expected blue at 3.5s, got ${bluePx}`);
    assert.ok(tailPx.every((v) => v < 30), `expected master-length tail at 5.5s, got ${tailPx}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

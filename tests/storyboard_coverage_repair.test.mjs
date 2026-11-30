// Strict clock coverage + automatic coverage repair (pure module tests).
// Run: node --test tests/storyboard_planner.test.mjs tests/storyboard_coverage_repair.test.mjs
import assert from "node:assert/strict";
import { test, describe } from "node:test";

import {
  auditStoryboardCoverage,
  validateStoryboardForApproval,
  repairStoryboardCoverage,
} from "../lib/storyboard_planner.mjs";

const approved = "2026-11-30T10:00:00.000Z";

function master({ approvedAt = approved, duration = 12 } = {}) {
  return {
    schema_version: 2,
    duration_seconds: duration,
    source: "test-fixture",
    approved: approvedAt,
    language: "hi",
    segments: [
      {
        segment_id: "intro", type: "instrumental", start_seconds: 0, end_seconds: 3,
        lyric_line_id: null, lyric_text: "", words: [], timing_source: "instrumental",
        action: "the camera drifts over an empty courtyard", location: "courtyard", notes: ["intro"],
      },
      {
        segment_id: "lyric-1", type: "singing", start_seconds: 3, end_seconds: 6,
        lyric_line_id: 1, lyric_text: "हाथ हिलाओ", words: [], timing_source: "whisperx",
        character_id: "dog", speaker: "dog", action: "the dog wags its tail", location: "courtyard", notes: [],
      },
      {
        segment_id: "lyric-2", type: "singing", start_seconds: 6, end_seconds: 9,
        lyric_line_id: 2, lyric_text: "अब बोलो", words: [], timing_source: "whisperx",
        character_id: "dog", speaker: "dog", action: "the dog turns to the camera", location: "courtyard", notes: [],
      },
      {
        segment_id: "outro", type: "instrumental", start_seconds: 9, end_seconds: 12,
        lyric_line_id: null, lyric_text: "", words: [], timing_source: "instrumental",
        action: "the dog trots into the sunset", location: "courtyard", notes: ["outro"],
      },
    ],
  };
}

function scene(n, start, end, { lyric = null, title = null, timingSource = null } = {}) {
  const shot = {
    shot_id: `${n}-A`, shot_number: 1, parent_scene_id: `S${n}`,
    start_time: 0, end_time: end - start, duration_seconds: end - start,
    action: "a visible action", characters: ["dog"], location: "courtyard", objects: [],
    camera: { shot_type: "Medium Shot", angle: "Eye Level", movement: "Static" },
    dialogue: [], image_prompt: "identities + action", video_prompt: "motion only",
  };
  if (lyric) {
    shot.lyric_line_id = lyric;
    shot.parent_line_id = lyric;
    shot.song_start_time = start;
    shot.song_end_time = end;
  }
  return {
    scene_number: n, scene_id: `S${n}`, title: title || `Scene ${n}`,
    song_start_time: start, song_end_time: end, duration_seconds: end - start,
    ...(lyric ? { lyric_line_id: lyric, parent_line_id: lyric } : {}),
    line_from: lyric || 0, line_to: lyric || 0,
    ...(timingSource ? { timing_source: timingSource } : {}),
    characters: ["dog"], location: "courtyard", objects: [],
    action: "a visible action", emotion: "warm", expression: "calm",
    camera: { shot_type: "Medium Shot", angle: "Eye Level", movement: "Static" },
    lighting: "soft daylight", environment: "courtyard",
    continuity_from_previous_scene: n === 1 ? "" : "continues from the previous scene",
    transition_to_next_scene: "", dialogue: [],
    image_prompt: "identities + action", video_prompt: "motion only",
    shots: [shot],
  };
}

function board({ m = master(), scenes = null } = {}) {
  const list = scenes || [
    scene(1, 0, 3, { title: "Intro" }),
    scene(2, 3, 6, { lyric: 1, title: "Wag" }),
    scene(3, 6, 9, { lyric: 2, title: "Speak" }),
    scene(4, 9, 12, { title: "Outro" }),
  ];
  return {
    id: "board-coverage", status: "ready",
    input: { title: "Dog", targetSeconds: 12, song: { durationSeconds: 12, hasLyrics: true } },
    blueprint: {
      logline: "A dog visits the courtyard",
      characters: [{ character_id: "dog", name: "Dog", species: "dog", visual_identity_prompt: "brown dog" }],
      locations: [{ location_id: "courtyard", name: "Courtyard", visual_identity_prompt: "stone courtyard" }],
      objects: [], beats: [], lyric_lines: [],
    },
    scenes: list,
    lyric_timeline: { master: m, lines: [], version: 1 },
  };
}

const codes = (gate) => gate.errors.map((e) => e.code);
const gapCodes = (gate) => gate.errors.filter((e) => e.code === "UNPLANNED_GAP");

describe("strict storyboard clock coverage", () => {
  test("full board is exact: first 0.000, last at duration, no gaps/overlaps", () => {
    const b = board();
    const audit = auditStoryboardCoverage({ board: b });
    assert.equal(audit.firstStart, 0);
    assert.equal(audit.lastEnd, 12);
    assert.equal(audit.unplannedDuration, 0);
    assert.equal(audit.exactCoverage, true);
    assert.equal(audit.complete, true);
    const gate = validateStoryboardForApproval({ board: b, audit });
    assert.equal(gate.canApprove, true);
    assert.equal(gate.checks.firstSceneAtZero, true);
    assert.equal(gate.checks.lastSceneAtDuration, true);
    assert.equal(gate.checks.noGaps, true);
    assert.equal(gate.checks.noOverlaps, true);
    assert.equal(gate.checks.fullAudioCoverage, true);
  });

  test("union is clipped to the audio clock: out-of-clock spans cannot hide gaps", () => {
    const b = board({ scenes: [
      { ...scene(1, -3, 1), title: "Early" },
      { ...scene(2, 11, 15), title: "Late" },
    ] });
    const audit = auditStoryboardCoverage({ board: b });
    assert.equal(audit.firstStart, -3);
    assert.equal(audit.lastEnd, 15);
    assert.equal(audit.plannedDuration, 2, "only [0,1] and [11,12] are inside the clock");
    assert.equal(audit.unplannedDuration, 10, "not duration minus a naive sum");
    assert.equal(audit.exactCoverage, false);
    assert.equal(audit.complete, false);
  });

  test("overlap is an error, and covering seconds are counted only once", () => {
    const b = board({ scenes: [
      scene(1, 0, 3), scene(2, 2, 6, { lyric: 1 }), scene(3, 6, 9, { lyric: 2 }), scene(4, 9, 12),
    ] });
    const audit = auditStoryboardCoverage({ board: b });
    assert.equal(audit.plannedDuration, 12);
    assert.equal(audit.unplannedDuration, 0);
    assert.equal(audit.exactCoverage, false, "overlap is never exact coverage");
    const gate = validateStoryboardForApproval({ board: b });
    assert.ok(codes(gate).includes("SCENE_OVERLAP"));
    assert.equal(gate.checks.noOverlaps, false);
    assert.equal(gate.warnings.some((w) => w.code === "SCENE_OVERLAP"), false, "error severity, not a warning");
  });

  test("leading / interior / trailing gaps and first/last drift are hard errors", () => {
    const b = board({ scenes: [
      scene(1, 1, 3, { title: "Intentional pause" }),
      scene(2, 4, 6, { lyric: 1 }),
      scene(3, 6, 9, { lyric: 2 }),
    ] });
    const audit = auditStoryboardCoverage({ board: b });
    assert.deepEqual(audit.gaps.map((g) => [g.from, g.to]), [[0, 1], [3, 4], [9, 12]]);
    assert.equal(audit.complete, false);
    const gate = validateStoryboardForApproval({ board: b, audit });
    const got = codes(gate);
    assert.ok(got.includes("FIRST_SCENE_NOT_AT_ZERO"));
    assert.ok(got.includes("LAST_SCENE_NOT_AT_DURATION"));
    assert.ok(got.includes("UNPLANNED_GAP"));
    assert.ok(got.includes("INCOMPLETE_AUDIO_COVERAGE"));
    assert.equal(gate.checks.firstSceneAtZero, false);
    assert.equal(gate.checks.lastSceneAtDuration, false);
    assert.equal(gate.checks.noGaps, false);
    assert.equal(gate.checks.fullAudioCoverage, false);
    assert.equal(gate.canApprove, false);
  });

  test("an 'intentional' titled pause still needs a covering scene", () => {
    const b = board({ scenes: [
      scene(1, 0, 3), scene(2, 3, 5, { lyric: 1, title: "Intentional pause" }),
      scene(3, 6, 9, { lyric: 2 }), scene(4, 9, 12),
    ] });
    // L1 is approved at 3–6s: the 5–6s remainder is still unplanned.
    const gate = validateStoryboardForApproval({ board: b });
    assert.equal(gapCodes(gate).length > 0, true);
    assert.equal(gate.canApprove, false);
  });

  test("no approved timeline: strict clock errors stay off, advisory fallback remains", () => {
    const m = master({ approvedAt: null });
    const b = board({ m, scenes: [scene(1, 1, 3), scene(2, 3, 5), scene(3, 5, 9)] });
    const gate = validateStoryboardForApproval({ board: b });
    const got = codes(gate);
    for (const code of ["FIRST_SCENE_NOT_AT_ZERO", "LAST_SCENE_NOT_AT_DURATION", "UNPLANNED_GAP", "SCENE_OVERLAP", "OUTSIDE_AUDIO_CLOCK", "INCOMPLETE_AUDIO_COVERAGE"]) {
      assert.equal(got.includes(code), false, `${code} must not be a hard error without an approved clock`);
    }
    assert.ok(gate.warnings.some((w) => w.code === "NO_APPROVED_TIMELINE"));
    assert.equal(gate.checks.firstSceneAtZero, true);
    assert.equal(gate.checks.noGaps, true);
    assert.equal(gate.checks.fullAudioCoverage, true);
  });
});

describe("automatic coverage repair", () => {
  test("no authority: honest no-op, nothing mutated", () => {
    const b = board({ m: master({ approvedAt: null }), scenes: [scene(1, 0, 3)] });
    const before = JSON.stringify(b);
    const result = repairStoryboardCoverage({ board: b });
    assert.equal(JSON.stringify(b), before);
    assert.equal(result.repaired, false);
    assert.deepEqual(result.repairs, []);
    assert.equal(result.board.scenes.length, 1);
    assert.match(result.remaining.join(" "), /NO_APPROVED_TIMELINE/);
  });

  test("leading and trailing gaps are filled with instrumental coverage, end-to-end", () => {
    const b = board({ scenes: [scene(1, 2, 3), scene(2, 3, 6, { lyric: 1 }), scene(3, 6, 9, { lyric: 2 })] });
    const before = JSON.stringify(b);
    const result = repairStoryboardCoverage({ board: b });
    assert.equal(JSON.stringify(b), before, "repair never mutates its input");
    assert.deepEqual(result.remaining, []);
    assert.equal(result.repaired, true);
    assert.ok(result.repairs.some((r) => /0s–2s/.test(r)));
    assert.ok(result.repairs.some((r) => /9s–12s/.test(r)));
    const first = result.board.scenes[0];
    const last = result.board.scenes.at(-1);
    assert.equal(first.audio_type, "INSTRUMENTAL");
    assert.equal(first.is_instrumental, true);
    assert.equal(first.segment_ids[0], "intro");
    assert.equal(first.lyric_text, undefined);
    assert.deepEqual(first.dialogue, []);
    assert.equal(last.audio_type, "INSTRUMENTAL");
    assert.equal(last.is_instrumental, true);
    assert.equal(last.lyric_line_id, undefined);
    assert.equal(last.song_start_time, 9);
    assert.equal(last.song_end_time, 12);
    assert.deepEqual(last.characters, ["dog"], "visual template follows the nearest real scene");
    const audit = auditStoryboardCoverage({ board: result.board, timeline: { tracks: normalizeTracks(), durationSec: 12, available: true, approved: true, source: "test" } });
    assert.equal(audit.exactCoverage, true);
    assert.equal(audit.complete, true);
    const gate = validateStoryboardForApproval({ board: result.board });
    assert.equal(gate.canApprove, true);
    const ids = result.board.scenes.map((s) => s.scene_id);
    assert.deepEqual(ids, ["SCN-001", "SCN-002", "SCN-003", "SCN-004", "SCN-005"]);
    assert.equal(result.board.scenes[0].next_scene_id, "SCN-002");
    assert.equal(result.board.scenes.at(-1).next_scene_id, null);
  });
});

// A tiny standalone timeline view (same shape normalizeStoryboardTimeline returns)
// used to assert the repaired board against an explicit authority.
function normalizeTracks() {
  const tracks = Object.fromEntries([
    "lyrics", "narrative_events", "music_structure", "original_audio", "speaker_events",
    "subtitles", "word_timings", "character_appearances", "character_actions", "choreography",
    "emotions", "dialogue_performance", "lip_sync", "camera_direction", "transitions",
    "sound_effects", "video_assets", "scene_timeline", "shot_timeline",
  ].map((t) => [t, []]));
  tracks.lyrics.push(
    { id: "l1", lineId: 1, start: 3, end: 6, label: "हाथ हिलाओ", segmentId: "lyric-1" },
    { id: "l2", lineId: 2, start: 6, end: 9, label: "अब बोलो", segmentId: "lyric-2" },
  );
  tracks.music_structure.push(
    { id: "m1", start: 0, end: 3, label: "instrumental", segmentId: "intro" },
    { id: "m2", start: 9, end: 12, label: "instrumental", segmentId: "outro" },
  );
  tracks.original_audio.push({ id: "audio", start: 0, end: 12, label: "original audio" });
  return tracks;
}

describe("automatic coverage repair — approved windows and overlaps", () => {
  test("approved lyric timestamps are restored exactly; drifted neighbor never wins", () => {
    const b = board({ scenes: [
      scene(1, 0, 3),
      scene(2, 3.5, 6.5, { lyric: 1, title: "Drift" }),
    ] });
    const result = repairStoryboardCoverage({ board: b });
    assert.deepEqual(result.remaining, []);
    assert.equal(result.repaired, true);
    const lyricScenes = result.board.scenes.filter((s) => s.lyric_line_id === 1);
    assert.equal(lyricScenes.length, 1);
    const kept = lyricScenes[0];
    assert.equal(kept.song_start_time, 3);
    assert.equal(kept.song_end_time, 6);
    assert.equal(kept.lyric_start_time, 3);
    assert.equal(kept.lyric_end_time, 6);
    assert.equal(kept.timing_source, "approved-master-timeline");
    const gate = validateStoryboardForApproval({ board: result.board });
    assert.equal(gate.canApprove, true);
    assert.ok(!codes(gate).includes("APPROVED_TIMING_CHANGED"));
  });

  test("overlap is trimmed deterministically and gapless coverage is restored", () => {
    const b = board({ scenes: [
      scene(1, 0, 3),
      scene(2, 2.5, 6, { lyric: 1 }),
      scene(3, 6, 9, { lyric: 2 }),
      scene(4, 9, 12),
    ] });
    const result = repairStoryboardCoverage({ board: b });
    assert.equal(result.repaired, true, JSON.stringify(result.remaining));
    const windows = result.board.scenes.map((s) => [s.song_start_time, s.song_end_time]);
    assert.deepEqual(windows[0], [0, 3]);
    for (let i = 1; i < windows.length; i++) assert.equal(windows[i][0], windows[i - 1][1]);
    assert.deepEqual(windows.at(-1), [9, 12]);
    assert.ok(result.repairs.some((r) => /overlap/i.test(r)));
  });

  test("an instrumental insertion never invents lyrics or speech", () => {
    const b = board({ scenes: [
      scene(1, 0, 3), scene(2, 3, 6, { lyric: 1 }), scene(3, 6, 9, { lyric: 2 }),
    ] });
    const result = repairStoryboardCoverage({ board: b });
    const outro = result.board.scenes.at(-1);
    assert.equal(outro.audio_type, "INSTRUMENTAL");
    assert.equal(outro.is_instrumental, true);
    assert.equal(outro.segment_ids[0], "outro");
    assert.equal(outro.lyric_line_id, undefined);
    assert.equal(outro.lyric_text, undefined);
    assert.equal(outro.lyric_start_time, undefined);
    assert.deepEqual(outro.dialogue, []);
    assert.equal(outro.shots[0].lip_sync_required, false);
    assert.equal(outro.duration_seconds, 3);
    assert.equal(outro.shots[0].duration_seconds, 3);
    const gate = validateStoryboardForApproval({ board: result.board });
    assert.equal(gate.canApprove, true);
    assert.ok(!codes(gate).includes("SINGING_IN_INSTRUMENTAL"));
  });

  test("an explicit approved timeline is an authority even when the board master is unapproved", () => {
    const b = board({
      m: master({ approvedAt: null }),
      scenes: [scene(1, 3, 6, { lyric: 1 }), scene(2, 6, 9, { lyric: 2 })],
    });
    const timeline = {
      tracks: normalizeTracks(), durationSec: 12, available: true,
      approved: true, source: "unified-19-track",
    };
    const result = repairStoryboardCoverage({ board: b, timeline });
    assert.equal(result.repaired, true, JSON.stringify(result.remaining));
    assert.equal(result.board.scenes[0].song_start_time, 0);
    assert.equal(result.board.scenes.at(-1).song_end_time, 12);
    assert.equal(result.board.scenes[0].audio_type, "INSTRUMENTAL");
  });

  test("explicit authoritative timeline also drives repair; long boards stay fast", () => {
    const n = 300;
    const many = Array.from({ length: n }, (_, i) => scene(i + 1, i, i + 1, { title: `Beat ${i + 1}` }));
    const m = master({ duration: n });
    m.segments = Array.from({ length: n }, (_, i) => ({
      segment_id: `seg-${i + 1}`, type: "instrumental",
      start_seconds: i, end_seconds: i + 1, lyric_line_id: null, lyric_text: "",
      words: [], timing_source: "instrumental", notes: [],
    }));
    const b = board({ m, scenes: many });
    const started = Date.now();
    const result = repairStoryboardCoverage({ board: b });
    assert.ok(Date.now() - started < 3000, "repair must stay O(n log n)");
    assert.equal(result.repaired, true, JSON.stringify(result.remaining.slice(0, 3)));
    assert.equal(result.board.scenes[0].song_start_time, 0);
    assert.equal(result.board.scenes.at(-1).song_end_time, n);
  });
});

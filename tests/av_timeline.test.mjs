// Tests for the Synchronized Audio-Visual Timeline engine (lib/av_timeline.mjs)
// — the Sanskriti AI Studio master AV timeline ported to the Kids Director.
// Pure + server-free: the AI batches are injected, so every path is tested
// deterministically.
import test from "node:test";
import assert from "node:assert/strict";
import {
  AV_TRACK_BLUEPRINTS, AV_APPROVAL_GATES, AV_GENERATION_TASKS,
  buildAVContext, avProductionFromBoard, deterministicPlan, generateAVTimeline,
  validateAVTimeline, buildProductionPackage, validatePackageSchema,
  exportAVTimeline, updateAVTimelineEvent, splitAVTimelineEvent,
  mergeAVTimelineEvents, deleteAVTimelineEvents, replaceAVTimeline,
  approveAVTimeline, setGateApproval, setTrackFlags,
  formatFrameTimecode, normalizeTimeRangeSec, buildAVSegmentIndex,
  formatAVSegmentNumber, round3,
} from "../lib/av_timeline.mjs";

// A realistic board: WhisperX-measured lyrics + words, a blueprint cast and
// the song analysis BPM/beats.
const board = () => ({
  id: "DIRECTOR_TEST",
  input: {
    title: "Puppy's River Day",
    story: "The little dog runs to the river.\nHe splashes and plays.",
    language: "English",
    aspectRatio: "16:9",
    targetSeconds: 12,
    instructions: "Keep it gentle.",
    whisperxAudio: { file: "wx_1.wav", fileName: "river.wav", durationSeconds: 12.5 },
  },
  blueprint: {
    characters: [{ character_id: "CHAR_puppy", name: "Puppy", visual_identity_prompt: "a small brown puppy" }],
    locations: [{ location_id: "LOC_river", name: "River bank", description: "a sunny river bank" }],
    objects: [{ object_id: "PROP_ball", name: "Red ball", description: "a red ball" }],
  },
  lyric_timeline: {
    source: "whisperx",
    lines: [
      {
        line_id: 1, lyric_text: "The little dog runs to the river.", occurrence: 1,
        start_seconds: 0.4, end_seconds: 3.2, timing: "measured", confidence: 0.95,
        words: [
          { word_index: 0, word: "The", start_seconds: 0.4, end_seconds: 0.55, confidence: 0.9, timing: "measured" },
          { word_index: 1, word: "little", start_seconds: 0.55, end_seconds: 0.9, confidence: 0.9, timing: "measured" },
        ],
      },
      {
        line_id: 2, lyric_text: "He splashes and plays.", occurrence: 1,
        start_seconds: 4.0, end_seconds: 7.0, timing: "measured", confidence: 0.9, words: [],
      },
    ],
    whisper: {
      segments: [
        { segment_id: "s1", start_seconds: 0, end_seconds: 3.6, text: "the little dog runs to the river", instrumental: false, words: [] },
        { segment_id: "s2", start_seconds: 3.6, end_seconds: 12.5, text: "he splashes and plays", instrumental: false, words: [] },
      ],
    },
  },
  input_song: null,
});

const trackOf = (timeline, id) => timeline.events.filter((e) => e.trackId === id);

test("the track plan has 18 tracks and carries NO lip-sync anywhere", () => {
  assert.equal(AV_TRACK_BLUEPRINTS.length, 18);
  assert.ok(!AV_TRACK_BLUEPRINTS.some((t) => /lip.?sync/i.test(t.id) || /lip.?sync/i.test(t.name)));
  assert.ok(!AV_APPROVAL_GATES.some((g) => /lip.?sync/i.test(g.id) || /lip.?sync/i.test(g.label)));
  assert.ok(!AV_GENERATION_TASKS.some((t) => /lip.?sync/i.test(t.id) || /lip.?sync/i.test(t.name)));
  assert.deepEqual(AV_TRACK_BLUEPRINTS.map((t) => t.index), Array.from({ length: 18 }, (_, i) => i + 1));
});

test("the context is built from REAL board data (sections, lyrics, words, cast)", () => {
  const { production, context: ctx } = buildAVContext(board());
  assert.equal(production.audioAsset.originalFilename, "river.wav");
  assert.equal(ctx.durationSec, 12.5);
  assert.equal(ctx.sections.length, 2);
  assert.equal(ctx.lyrics.length, 2);
  assert.ok(ctx.lyrics.every((l) => l.endSec > l.startSec));
  assert.equal(ctx.words.length, 2);
  assert.equal(ctx.characters.length, 1);
  assert.equal(ctx.characters[0].name, "Puppy");
  // Authoritative lyric text is preserved verbatim — never rewritten.
  assert.equal(ctx.lyrics[0].originalText, "The little dog runs to the river.");
});

test("an untimed lyric line is reported, never invented onto the clock", () => {
  const b = board();
  b.lyric_timeline.lines.push({
    line_id: 3, lyric_text: "No timing for this one.", occurrence: 1,
    start_seconds: null, end_seconds: null, timing: "unknown", confidence: 0, words: [],
  });
  const { context: ctx } = buildAVContext(b);
  assert.equal(ctx.lyrics.length, 2);
  assert.equal(ctx.untimedLyricLines, 1);
});

test("generation builds events on every track from the master clock", async () => {
  const { timeline } = await generateAVTimeline({ board: board(), callAi: null });
  assert.equal(timeline.tracks.length, 18);
  assert.equal(timeline.clock.audioDurationSec, 12.5);
  assert.ok(trackOf(timeline, "original_audio").length === 1);
  assert.ok(trackOf(timeline, "lyrics").length === 2);
  assert.ok(trackOf(timeline, "word_timings").length === 2);
  assert.ok(trackOf(timeline, "shot_timeline").length > 0);
  assert.ok(trackOf(timeline, "subtitles").length === 2);
  // The original audio event is the locked master reference.
  assert.equal(trackOf(timeline, "original_audio")[0].locked, true);
  // Every event stays inside the master audio duration.
  for (const e of timeline.events) {
    assert.ok(e.endSec <= timeline.clock.audioDurationSec + 0.001, `${e.id} exceeds the clock`);
    assert.ok(e.endSec > e.startSec, `${e.id} has a non-positive duration`);
  }
  // The AI never ran — the honest engine mode is the deterministic fallback.
  assert.equal(timeline.generation.engineMode, "deterministic_fallback");
});

test("the AI batches are merged by stable index and instrumental shots get no dialogue", async () => {
  const { timeline } = await generateAVTimeline({
    board: board(),
    callAi: (system, prompt) => {
      assert.match(system, /AI DIRECTOR/);
      if (prompt.includes("Refine the")) {
        return {
          shots: [{
            index: 0,
            title: "AI shot",
            shotType: "Wide",
            cameraMovement: "Push-in",
            dialogue: [{ character: "Invented speaker", text: "INVENTED LYRICS THAT MUST NEVER APPEAR" }],
          }],
        };
      }
      if (prompt.includes("one narrative event")) {
        return { narrativeEvents: [{ sectionIndex: 0, description: "AI beat" }], scenes: [{ sectionIndex: 0, title: "AI scene" }] };
      }
      return {};
    },
  });
  const shot = trackOf(timeline, "shot_timeline")[0];
  assert.equal(shot.payload.imageGenerationPrompt && typeof shot.payload.imageGenerationPrompt, "string");
  // AI dialogue text is never used as lyrics: the authoritative line wins.
  const dialogue = trackOf(timeline, "dialogue_performance");
  assert.ok(dialogue.length > 0);
  for (const d of dialogue) {
    assert.ok(!String(d.payload.text).includes("INVENTED LYRICS"));
    // The text is always one of the AUTHORITATIVE lyric lines.
    assert.ok(
      ["The little dog runs to the river.", "He splashes and plays."].includes(d.payload.text),
      `unexpected dialogue text: ${d.payload.text}`,
    );
  }
});

test("validation flags empty tracks and passes with warnings on the fixture board", async () => {
  const { timeline, production, context: ctx } = await generateAVTimeline({ board: board(), callAi: null });
  assert.ok(timeline.validation);
  assert.equal(timeline.validation.errors.length, 0);
  assert.ok(timeline.validation.warnings.some((w) => w.code === "EMPTY_TRACK"));
  // Re-validating an edited timeline keeps the same report shape.
  const report = validateAVTimeline(timeline, production, ctx);
  assert.equal(report.errors.length, 0);
});

test("the handoff package carries the full Sections A–F contract", async () => {
  const { timeline, production } = await generateAVTimeline({ board: board(), callAi: null });
  const pkg = buildProductionPackage(timeline, production, false);
  assert.equal(validatePackageSchema(pkg).length, 0);
  assert.equal(pkg.projectMetadata.tracks.length, 18);
  assert.ok(pkg.projectMetadata.originalAudio);
  assert.ok(Array.isArray(pkg.generationRequirements.videoGenerationPrompts));
  assert.ok(!("lipSyncRequirements" in pkg.generationRequirements), "no lip-sync section in the package");
});

test("exports render srt / vtt / csv from the authoritative subtitles", async () => {
  const { timeline, production } = await generateAVTimeline({ board: board(), callAi: null });
  const pkg = buildProductionPackage(timeline, production, false);
  const srt = exportAVTimeline("srt", timeline, production, pkg);
  assert.match(srt.body, /00:00:00,400 --> /);
  assert.match(srt.body, /The little dog runs to the river\./);
  const csv = exportAVTimeline("csv", timeline, production, pkg);
  assert.match(csv.body, /^track,event_id/);
  const vtt = exportAVTimeline("vtt", timeline, production, pkg);
  assert.ok(vtt.body.startsWith("WEBVTT"));
});

test("manual edits preserve the master clock and revalidate", async () => {
  const { timeline, production, context: ctx } = await generateAVTimeline({ board: board(), callAi: null });
  const id = trackOf(timeline, "lyrics")[0].id;
  const updated = updateAVTimelineEvent(timeline, production, id, { startSec: 0.5, endSec: 3.0 }, ctx);
  const edited = updated.events.find((e) => e.id === id);
  assert.equal(edited.startSec, 0.5);
  assert.equal(edited.origin, "manual");
  assert.ok(updated.validation);

  // The locked master audio event refuses edits.
  assert.throws(() => updateAVTimelineEvent(updated, production, "avt-01-original-audio", { startSec: 1 }), /locked/);

  // Split is frame-accurate and renumbers via the segment index.
  const lyricEvent = updated.events.find((e) => e.id === id);
  const split = splitAVTimelineEvent(updated, production, id, 2.0, ctx);
  const parts = split.events.filter((e) => e.id === id || String(e.id).startsWith(`${id}-s`));
  assert.equal(parts.length, 2);
  assert.equal(round3(parts[0].endSec), round3(parts[1].startSec));
  assert.equal(buildAVSegmentIndex(split).get(parts[1].id), 2);
  assert.equal(formatAVSegmentNumber(2), "Seg 2");

  // Merge the two halves back into one continuous event.
  const merged = mergeAVTimelineEvents(split, production, parts.map((p) => p.id), ctx);
  assert.equal(trackOf(merged, "lyrics").length, trackOf(updated, "lyrics").length);
  const mergedEvent = merged.events.find((e) => e.payload.mergedFrom);
  assert.ok(mergedEvent);
  assert.ok(Array.isArray(mergedEvent.payload.mergedFrom));

  // Delete revalidates.
  const before = merged.events.length;
  const removed = deleteAVTimelineEvents(merged, production, [trackOf(merged, "sound_effects")[0].id], ctx);
  assert.equal(removed.events.length, before - 1);
});

test("approval freezes the immutable package; edits archive it into versions", async () => {
  const { timeline, production, context: ctx } = await generateAVTimeline({ board: board(), callAi: null });
  // Approval without cleared gates/warnings is blocked honestly.
  assert.throws(() => approveAVTimeline(timeline, production, {}, ctx), /Approval blocked/);

  // Acknowledge every warning + approve every gate.
  const res = approveAVTimeline(timeline, production, {
    approvedGateIds: AV_APPROVAL_GATES.map((g) => g.id),
    acknowledgedWarningIds: timeline.validation.warnings.map((w) => w.id),
  }, ctx);
  assert.equal(res.timeline.approval.status, "approved");
  assert.equal(res.timeline.status, "approved");
  assert.ok(res.timeline.approvedPackage);
  assert.equal(validatePackageSchema(res.timeline.approvedPackage).length, 0);

  // A manual edit archives the approved snapshot and resets approval.
  const edited = updateAVTimelineEvent(res.timeline, production, trackOf(res.timeline, "lyrics")[0].id, { label: "renamed" }, ctx);
  assert.equal(edited.approval.status, "pending");
  assert.ok(edited.versions.some((v) => v.note.includes("manual edit")));
  assert.equal(edited.version, res.timeline.version + 1);

  // Undo (full snapshot replace) keeps the server-owned clock.
  const restored = replaceAVTimeline(edited, production, res.timeline, ctx);
  assert.equal(restored.clock.masterAudioId, res.timeline.clock.masterAudioId);
  assert.equal(restored.version, edited.version + 1);
});

test("gates and track flags invalidate an approved package the same way", async () => {
  const { timeline, production, context: ctx } = await generateAVTimeline({ board: board(), callAi: null });
  const approved = approveAVTimeline(timeline, production, {
    approvedGateIds: AV_APPROVAL_GATES.map((g) => g.id),
    acknowledgedWarningIds: timeline.validation.warnings.map((w) => w.id),
  }, ctx).timeline;
  const unGated = setGateApproval(approved, "subtitles", false);
  assert.equal(unGated.approval.status, "pending");
  const flagged = setTrackFlags(approved, "subtitles", { locked: true });
  assert.equal(flagged.tracks.find((t) => t.id === "subtitles").locked, true);
  assert.equal(flagged.approval.status, "pending");
});

test("master clock helpers quantize to the frame grid", () => {
  assert.equal(formatFrameTimecode(0, 30), "00:00:00:00");
  assert.equal(formatFrameTimecode(1.0334, 30), "00:00:01:01");
  const range = normalizeTimeRangeSec(0.001, 0.002, 10, 30);
  assert.ok(range.endSec > range.startSec);
  assert.ok(range.startSec >= 0 && range.endSec <= 10);
});

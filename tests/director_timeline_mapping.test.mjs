// Durable scene -> audio mapping fields on normalized Director scenes/shots,
// the pure master-timeline linker, and the boardToScenario passthrough.
// Run: node --test tests/director_timeline_mapping.test.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeScene,
  normalizeShot,
  linkSceneTimelineRefs,
  fillSceneHandoffs,
  boardToScenario,
} from "../lib/director.mjs";

const input = { title: "Mapping", visualStyle: "Anime", sceneSeconds: 3 };
const blueprint = { characters: [], locations: [] };

describe("normalizeScene / normalizeShot audio mapping fields", () => {
  it("keeps explicit scene mapping fields and canonicalizes instrumental types", () => {
    const s = normalizeScene({
      scene_number: 7,
      duration_seconds: 2,
      scene_id: "SCN-CUSTOM",
      segment_ids: ["seg-b", "seg-a", "seg-b"],
      lyric_line_id: 12,
      lyric_start_time: 1.23456,
      lyric_end_time: 2.98765,
      song_start_time: 0.5,
      song_end_time: 3.25,
      narrative_event_id: "evt-9",
      audio_type: "instrumental",
      is_instrumental: false,
      timing_source: "manual",
      previous_scene_id: "SCN-006",
      next_scene_id: "SCN-008",
    }, 7, 2);
    assert.equal(s.scene_id, "SCN-CUSTOM");
    assert.deepEqual(s.segment_ids, ["seg-b", "seg-a"]);
    assert.deepEqual(s.audio_timeline_segment_ids, ["seg-b", "seg-a"]);
    assert.equal(s.lyric_start_time, 1.235);
    assert.equal(s.lyric_end_time, 2.988);
    assert.equal(s.narrative_event_id, "evt-9");
    assert.equal(s.audio_type, "INSTRUMENTAL");
    assert.equal(s.is_instrumental, true); // regex wins over an explicit false
    assert.equal(s.timing_source, "manual");
    assert.equal(s.previous_scene_id, "SCN-006");
    assert.equal(s.next_scene_id, "SCN-008");
    // Existing fields stay untouched.
    assert.equal(s.scene_number, 7);
    assert.equal(s.lyric_line_id, 12);
    assert.equal(s.song_start_time, 0.5);
    assert.equal(s.song_end_time, 3.3); // legacy song fields keep their 1-decimal rounding
  });

  it("falls back to the song window only when a lyric is linked, rounded to 3 decimals", () => {
    const linked = normalizeScene({
      lyric_line_id: 3, song_start_time: 4.12345, song_end_time: 6.98765, duration_seconds: 2,
    }, 3, 2);
    assert.equal(linked.lyric_start_time, 4.123);
    assert.equal(linked.lyric_end_time, 6.988);
    const noLyric = normalizeScene({ song_start_time: 1, song_end_time: 2, duration_seconds: 2 }, 4, 2);
    assert.equal(noLyric.lyric_start_time, null);
    assert.equal(noLyric.lyric_end_time, null);
  });

  it("shots inherit a scene id and use their relative window only with a lyric", () => {
    const shot = normalizeShot({
      start_time: 1.2345, end_time: 2.3456, lyric_line_id: 5,
      segment_ids: ["seg-1"], audio_type: "Instrumental",
    }, 7, 0);
    assert.equal(shot.scene_id, "SCN-007");
    assert.equal(shot.shot_id, "7-A"); // legacy shot id unchanged
    assert.deepEqual(shot.segment_ids, ["seg-1"]);
    assert.deepEqual(shot.audio_timeline_segment_ids, ["seg-1"]);
    assert.equal(shot.lyric_start_time, 1.235);
    assert.equal(shot.lyric_end_time, 2.346);
    assert.equal(shot.audio_type, "INSTRUMENTAL");
    assert.equal(shot.is_instrumental, true);

    const quiet = normalizeShot({ start_time: 1, end_time: 2, scene_id: "SCN-X" }, 7, 1);
    assert.equal(quiet.scene_id, "SCN-X");
    assert.equal(quiet.lyric_start_time, null);
    assert.equal(quiet.lyric_end_time, null);
    assert.equal(quiet.is_instrumental, false);
  });

  it("legacy scenes normalize with null/empty mapping fields and unchanged legacy values", () => {
    const s = normalizeScene({}, 2, 3);
    assert.equal(s.scene_id, "SCN-002");
    assert.deepEqual(s.segment_ids, []);
    assert.deepEqual(s.audio_timeline_segment_ids, []);
    assert.equal(s.lyric_start_time, null);
    assert.equal(s.lyric_end_time, null);
    assert.equal(s.narrative_event_id, "");
    assert.equal(s.audio_type, "");
    assert.equal(s.is_instrumental, false);
    assert.equal(s.timing_source, "");
    assert.equal(s.previous_scene_id, null);
    assert.equal(s.next_scene_id, null);
    assert.equal(s.title, "Scene 2");
    assert.equal(s.duration_seconds, 3);
    assert.equal(s.semantic_meaning, "");
    assert.equal(s.song_start_time, null);
    assert.equal(s.line_from, null);
    assert.deepEqual(s.shots, []);
  });
});

const master = {
  approved: true,
  segments: [
    {
      segment_id: "seg-1", lyric_line_id: 4, start_seconds: 1.1234, end_seconds: 3.4567,
      type: "singing", action: "waves", narrative_event_id: "evt-1",
    },
    {
      segment_id: "seg-2", lyric_line_id: 5, start_seconds: 4.001, end_seconds: 6.002,
      type: "instrumental", action: "claps",
    },
  ],
};

describe("linkSceneTimelineRefs", () => {
  it("sets neighbour ids and pulls segment ids/times/metadata from an approved master", () => {
    const scenes = [
      { scene_number: 1, title: "A", lyric_line_id: 4, song_start_time: 1, song_end_time: 3.5 },
      {
        scene_number: 2, title: "B", lyric_line_id: 5, song_start_time: 4, song_end_time: 6,
        shots: [{ shot_id: "2-A", start_time: 0, end_time: 2 }],
      },
    ];
    const linked = linkSceneTimelineRefs(scenes, { master });
    assert.notEqual(linked, scenes);
    assert.equal(linked[0].scene_id, "SCN-001");
    assert.equal(linked[0].previous_scene_id, null);
    assert.equal(linked[0].next_scene_id, "SCN-002");
    assert.deepEqual(linked[0].segment_ids, ["seg-1"]);
    assert.deepEqual(linked[0].audio_timeline_segment_ids, ["seg-1"]);
    assert.equal(linked[0].lyric_start_time, 1.123);
    assert.equal(linked[0].lyric_end_time, 3.457);
    assert.equal(linked[0].narrative_event_id, "evt-1");
    assert.equal(linked[0].audio_type, "singing");
    assert.equal(linked[0].is_instrumental, false);
    assert.equal(linked[0].timing_source, "approved-master-timeline");

    assert.equal(linked[1].previous_scene_id, "SCN-001");
    assert.equal(linked[1].next_scene_id, null);
    assert.deepEqual(linked[1].segment_ids, ["seg-2"]);
    assert.equal(linked[1].lyric_start_time, 4.001);
    assert.equal(linked[1].lyric_end_time, 6.002);
    assert.equal(linked[1].narrative_event_id, "narrative-seg-2"); // action, no explicit id
    assert.equal(linked[1].audio_type, "INSTRUMENTAL");
    assert.equal(linked[1].is_instrumental, true);
    assert.equal(linked[1].shots[0].scene_id, "SCN-002");
    assert.deepEqual(linked[1].shots[0].segment_ids, ["seg-2"]);
    assert.equal(linked[1].shots[0].narrative_event_id, "narrative-seg-2");

    // Input array and its rows are untouched.
    assert.equal(scenes[0].segment_ids, undefined);
    assert.equal(scenes[0].previous_scene_id, undefined);
    assert.equal(scenes[1].shots[0].scene_id, undefined);
  });

  it("never overwrites an approved lyric window, explicit timing source or song window", () => {
    const linked = linkSceneTimelineRefs([{
      scene_number: 3, lyric_line_id: 4,
      song_start_time: 1, song_end_time: 3.5,
      lyric_start_time: 0.75, lyric_end_time: 2.5,
      timing_source: "manual",
    }], { master })[0];
    assert.deepEqual(linked.segment_ids, ["seg-1"]);
    assert.equal(linked.lyric_start_time, 0.75);
    assert.equal(linked.lyric_end_time, 2.5);
    assert.equal(linked.song_start_time, 1);
    assert.equal(linked.song_end_time, 3.5);
    assert.equal(linked.timing_source, "manual");
  });

  it("attaches by window overlap when no lyric line id is present", () => {
    const linked = linkSceneTimelineRefs([{
      scene_number: 5, song_start_time: 4.5, song_end_time: 5.5,
    }], { master })[0];
    assert.deepEqual(linked.segment_ids, ["seg-2"]);
    assert.equal(linked.lyric_start_time, 4.001);
  });

  it("ignores a non-approved master but still fills neighbour ids", () => {
    // Even segment-level "approved" review statuses must not stamp provenance
    // when the master itself is only an analysis draft.
    const draft = {
      approved: false,
      segments: master.segments.map((seg) => ({ ...seg, review_status: "approved" })),
    };
    const linked = linkSceneTimelineRefs([{ scene_number: 1 }, { scene_number: 2 }], { master: draft });
    assert.equal(linked[0].next_scene_id, "SCN-002");
    assert.equal(linked[0].segment_ids, undefined);
    assert.equal(linked[0].timing_source, undefined);
  });
});

describe("boardToScenario lyricMeta passthrough", () => {
  it("carries the durable mapping fields into scenario beats", () => {
    const scene = normalizeScene({
      title: "Burn", image_prompt: "fire, anime", video_prompt: "flames rise",
      lyric_line_id: 8, scene_id: "SCN-008", segment_ids: ["seg-8"],
      lyric_start_time: 1.125, lyric_end_time: 2.5, narrative_event_id: "evt-8",
      audio_type: "instrumental", timing_source: "approved-master-timeline",
      previous_scene_id: "SCN-007", next_scene_id: "SCN-009",
    }, 8, 3);
    const cfg = boardToScenario({ input, blueprint, scenes: [scene] });
    const beat = cfg.sequence[0];
    assert.equal(beat.scene_id, "SCN-008");
    assert.deepEqual(beat.segment_ids, ["seg-8"]);
    assert.deepEqual(beat.audio_timeline_segment_ids, ["seg-8"]);
    assert.equal(beat.lyric_start_time, 1.125);
    assert.equal(beat.lyric_end_time, 2.5);
    assert.equal(beat.narrative_event_id, "evt-8");
    assert.equal(beat.audio_type, "INSTRUMENTAL");
    assert.equal(beat.is_instrumental, true);
    assert.equal(beat.timing_source, "approved-master-timeline");
    assert.equal(beat.previous_scene_id, "SCN-007");
    assert.equal(beat.next_scene_id, "SCN-009");
    assert.ok(beat.image.includes("fire"));
  });

  it("passes only non-empty values; legacy configs stay byte-clean", () => {
    const plain = boardToScenario({
      input, blueprint,
      scenes: [{ title: "S", image_prompt: "x, anime", video_prompt: "waves" }],
    });
    for (const k of ["scene_id", "segment_ids", "audio_timeline_segment_ids", "lyric_start_time",
      "lyric_end_time", "narrative_event_id", "audio_type", "is_instrumental", "timing_source",
      "previous_scene_id", "next_scene_id"]) {
      assert.ok(!(k in plain.sequence[0]), `${k} leaked into a legacy beat`);
    }
    const normalized = boardToScenario({
      input, blueprint,
      scenes: [normalizeScene({ title: "P", image_prompt: "x, anime", video_prompt: "waves" }, 1, 3)],
    });
    assert.equal(normalized.sequence[0].scene_id, "SCN-001"); // derived id is non-empty
    assert.ok(!("segment_ids" in normalized.sequence[0]));
    assert.ok(!("is_instrumental" in normalized.sequence[0])); // false is "empty"
  });
});

describe("deterministic story handoff", () => {
  it("fills previous/next handoffs on connected boards without overwriting explicit text", () => {
    const scenes = [
      { scene_number: 1, title: "Courtyard", action: "the dog enters", emotion: "curious" },
      { scene_number: 2, title: "Wag", action: "the dog wags its tail", emotion: "happy", continuity_from_previous_scene: "kept" },
      { scene_number: 3, title: "Sunset", action: "the dog leaves" },
    ];
    const out = fillSceneHandoffs(scenes);
    assert.equal(out[0].transition_to_next_scene.includes("Wag"), true);
    assert.equal(out[1].continuity_from_previous_scene, "kept");
    assert.equal(out[1].transition_to_next_scene.includes("Sunset"), true);
    assert.equal(out[2].continuity_from_previous_scene.includes("Wag"), true);
    assert.equal(out[2].transition_to_next_scene, undefined);
    assert.equal(scenes[0].transition_to_next_scene, undefined, "input is not mutated");
  });
});

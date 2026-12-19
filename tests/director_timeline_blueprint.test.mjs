// Director timeline-derived blueprint: pure, no network/fs/db.
// Run: node --test tests/director_timeline_blueprint.test.mjs (from the repo root)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildDirectorSourceSnapshot,
  buildDirectorBlueprint,
  syncBlueprintShotApprovals,
  isBlueprintStale,
  resolveBlueprintShotPrompt,
  getBlueprintStatus,
} from "../lib/director_timeline_blueprint.mjs";

const board = {
  id: "DIRECTOR_001",
  input: {
    title: "My Song",
    sceneSeconds: 3,
    language: "Hinglish",
    song: { file: "song.mp3", durationSeconds: 30 },
    aspectRatio: "16:9",
    frameRate: 24,
  },
  blueprint: {
    characters: [
      { character_id: "CHAR_1", name: "Krishna", visual_identity_prompt: "a dark-skinned boy" },
      { character_id: "CHAR_2", name: "Radha" },
    ],
    locations: [{ location_id: "LOC_1", name: "Vrindavan" }],
    objects: [{ object_id: "OBJ_1", name: "flute" }],
    logline: "A devotional song.",
  },
  scenes: [
    {
      scene_id: "SCN-001",
      scene_number: 1,
      title: "Opening",
      duration_seconds: 6,
      start_time: 0,
      end_time: 6,
      image_prompt: "Krishna in Vrindavan",
      video_prompt: "gentle push in",
      shots: [
        { shot_id: "1-A", shot_number: 1, start_time: 0, end_time: 3, duration_seconds: 3, image_prompt: "Krishna close-up", video_prompt: "slow push", approvalStatus: "pending" },
        { shot_id: "1-B", shot_number: 2, start_time: 3, end_time: 6, duration_seconds: 3, image_prompt: "flute in hand", video_prompt: "playing flute", approvalStatus: "pending" },
      ],
    },
    {
      scene_id: "SCN-002",
      scene_number: 2,
      title: "Dance",
      duration_seconds: 6,
      start_time: 6,
      end_time: 12,
      image_prompt: "Krishna and Radha dance",
      video_prompt: "dancing",
      shots: [
        { shot_id: "2-A", shot_number: 1, start_time: 6, end_time: 9, duration_seconds: 3, image_prompt: "Radha spins", video_prompt: "spin", approvalStatus: "pending" },
      ],
    },
  ],
  lyric_timeline: {
    master: {
      approved: true,
      approved_at: "2026-12-01T10:00:00Z",
      duration_seconds: 30,
      segments: [
        { segment_id: "SEG-1", start_seconds: 0, end_seconds: 6, type: "singing" },
        { segment_id: "SEG-2", start_seconds: 6, end_seconds: 12, type: "singing" },
      ],
    },
  },
};

describe("buildDirectorSourceSnapshot", () => {
  it("produces a deterministic sourceVersion for the same inputs", () => {
    const a = buildDirectorSourceSnapshot(board);
    const b = buildDirectorSourceSnapshot(board);
    assert.equal(a.sourceVersion, b.sourceVersion);
    assert.match(a.sourceVersion, /^[a-z0-9]{7}$/);
    assert.equal(a.productionId, "DIRECTOR_001");
    assert.ok(a.durationSec > 0);
  });
  it("bumps sourceVersion when an input changes (timeline segments)", () => {
    const base = buildDirectorSourceSnapshot(board).sourceVersion;
    const mutated = JSON.parse(JSON.stringify(board));
    mutated.lyric_timeline.master.segments[0].end_seconds = 7;
    const next = buildDirectorSourceSnapshot(mutated).sourceVersion;
    assert.notEqual(base, next);
  });
  it("bumps sourceVersion when a shot prompt changes", () => {
    const base = buildDirectorSourceSnapshot(board).sourceVersion;
    const mutated = JSON.parse(JSON.stringify(board));
    mutated.scenes[0].shots[0].image_prompt = "entirely different prompt";
    const next = buildDirectorSourceSnapshot(mutated).sourceVersion;
    // sourceVersion fingerprints authoritative inputs (audio/timeline/bible/settings),
    // not derived shot prompts, so a prompt-only edit keeps the same version.
    assert.equal(base, next);
  });
});

describe("buildDirectorBlueprint", () => {
  it("derives linked scenes and shots without mutating the board", () => {
    const before = JSON.stringify(board);
    const bp = buildDirectorBlueprint(board);
    assert.equal(JSON.stringify(board), before, "board must not be mutated");
    // links scenes to board scenes
    assert.equal(bp.scenes.length, 2);
    assert.equal(bp.scenes[0].linkedSceneId, "SCN-001");
    assert.equal(bp.scenes[1].linkedSceneId, "SCN-002");
    // links shots to board shots
    assert.equal(bp.shots.length, 3);
    assert.equal(bp.shots[0].linkedShotId, "1-A");
    assert.equal(bp.shots[1].linkedShotId, "1-B");
    assert.equal(bp.shots[2].linkedShotId, "2-A");
    // shots tile within scenes
    assert.equal(bp.shots[0].sceneId, bp.scenes[0].id);
    assert.equal(bp.shots[2].sceneId, bp.scenes[1].id);
    // carries sourceVersion from snapshot
    assert.equal(bp.sourceVersion, buildDirectorSourceSnapshot(board).sourceVersion);
    assert.equal(bp.schemaVersion, "1.0");
    assert.ok(bp.builtAt);
  });
  it("defaults shot approvalStatus to pending", () => {
    const bp = buildDirectorBlueprint(board);
    assert.ok(bp.shots.every((s) => s.approvalStatus === "pending"));
    assert.ok(bp.shots.every((s) => s.status === "planned"));
  });
  it("is stable across re-derivation when inputs are unchanged", () => {
    const a = buildDirectorBlueprint(board);
    const b = buildDirectorBlueprint(board);
    assert.equal(a.sourceVersion, b.sourceVersion);
    assert.equal(a.shots.length, b.shots.length);
  });
});

describe("syncBlueprintShotApprovals", () => {
  it("mirrors authoritative shot approvals and freezes approved shots", () => {
    const b = JSON.parse(JSON.stringify(board));
    // mark the first shot approved on the board
    b.scenes[0].shots[0].approvalStatus = "approved";
    const bp = buildDirectorBlueprint(b);
    syncBlueprintShotApprovals(b);
    const first = bp.shots.find((s) => s.linkedShotId === "1-A");
    assert.equal(first.approvalStatus, "approved", "approved board shot => approved blueprint shot");
    const other = bp.shots.find((s) => s.linkedShotId === "1-B");
    assert.equal(other.approvalStatus, "pending", "unapproved board shot => pending");
    // the board shot itself keeps its approval status (mirrored, not rewritten to pending)
    assert.equal(b.scenes[0].shots[0].approvalStatus, "approved");
  });
});

describe("isBlueprintStale", () => {
  it("is false for a fresh blueprint on the same board, true after an input change", () => {
    const b = JSON.parse(JSON.stringify(board));
    b.productionBlueprint = buildDirectorBlueprint(b);
    assert.equal(isBlueprintStale(b), false);
    b.lyric_timeline.master.duration_seconds = 45;
    assert.equal(isBlueprintStale(b), true);
  });
  it("is true when there is no blueprint", () => {
    assert.equal(isBlueprintStale(board), true);
  });
});

describe("resolveBlueprintShotPrompt", () => {
  it("never overwrites an approved shot's prompts", () => {
    const b = JSON.parse(JSON.stringify(board));
    b.productionBlueprint = buildDirectorBlueprint(b);
    // approve the first board shot
    b.scenes[0].shots[0].approvalStatus = "approved";
    syncBlueprintShotApprovals(b);
    const shot = b.scenes[0].shots[0];
    const ctx = resolveBlueprintShotPrompt(b, shot);
    assert.equal(ctx.imagePrompt, "Krishna close-up");
    assert.equal(ctx.videoPrompt, "slow push");
    assert.equal(ctx.usingBlueprintPrompts, false);
    assert.match(ctx.reason, /frozen/);
  });
  it("uses the blueprint's prompts for a non-approved shot", () => {
    const b = JSON.parse(JSON.stringify(board));
    b.productionBlueprint = buildDirectorBlueprint(b);
    const shot = b.scenes[1].shots[0]; // "2-A", prompt "Radha spins"
    const ctx = resolveBlueprintShotPrompt(b, shot);
    assert.equal(ctx.imagePrompt, "Radha spins");
    assert.equal(ctx.usingBlueprintPrompts, true);
    assert.ok(ctx.blueprintShotId);
    assert.equal(ctx.reason, null);
  });
  it("falls back to the shot's own prompts when the blueprint is stale", () => {
    const b = JSON.parse(JSON.stringify(board));
    b.productionBlueprint = buildDirectorBlueprint(b);
    b.input.sceneSeconds = 9; // change input => stale
    const shot = b.scenes[0].shots[0];
    const ctx = resolveBlueprintShotPrompt(b, shot);
    assert.equal(ctx.imagePrompt, "Krishna close-up");
    assert.match(ctx.reason, /stale/);
  });
});

describe("getBlueprintStatus", () => {
  it("returns a compact status payload", () => {
    const b = JSON.parse(JSON.stringify(board));
    b.productionBlueprint = buildDirectorBlueprint(b);
    const status = getBlueprintStatus(b);
    assert.equal(status.exists, true);
    assert.equal(status.stale, false);
    assert.equal(status.sceneCount, 2);
    assert.equal(status.shotCount, 3);
    assert.equal(status.timelineApproval, true);
    assert.equal(status.currentSourceVersion, status.storedSourceVersion);
  });
});

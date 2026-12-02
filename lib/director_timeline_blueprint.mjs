// Sanskriti AI Studio - Director: timeline-derived blueprint.
//
// A ProductionBlueprint is DERIVED from a Director board's authoritative
// sources (master audio timeline, scenes/shots, bible, settings) and only
// LINKS to them (linkedSceneId / linkedShotId). It never rewrites
// board.scenes / board.shots, and approved shots are never overwritten.
//
// Pure: no network, no fs, no db. The server persists via writeDirectorBoard.

import { createHash } from "node:crypto";
import { boardLyricLines } from "./director.mjs";

const SCHEMA = "1.0";
const PENDING = "pending";
const APPROVED = "approved";
const PLANNED = "planned";
const DEFAULT_BATCH_SIZE = 6;
const EPS_SEC = 0.25;
const GAP_TOL_SEC = 0.35;

// ---------- local helpers ----------

const str = (v, fb = "") => (v == null ? fb : String(v));
const idStr = (v) => (typeof v === "string" || typeof v === "number" ? str(v).trim() : "");
const arr = (v) => (Array.isArray(v) ? v : []);
const round3 = (v) => {
  if (v === null || v === undefined || (typeof v === "string" && !v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) / 1000 : null;
};

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const input = value;
  const keys = Object.keys(input).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(input[k])).join(",") + "}";
}
function stableHash(value) {
  const source = stableStringify(value);
  let hash = 2166136261;
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).padStart(7, "0");
}
function stableId(prefix, ...parts) {
  return prefix + "-" + stableHash(parts);
}
function overlaps(a0, a1, b0, b1) {
  return a0 < b1 && a1 > b0;
}
function segmentIdsOfLocal(v) {
  const ids = arr(v).map((x) => idStr(x && typeof x === "object" ? (x.segment_id || x.id) : x)).filter(Boolean);
  return [...new Set(ids)];
}

// ---------- source snapshot (the fingerprint that versions the blueprint) ----------

/**
 * Captures the authoritative inputs a timeline-driven blueprint is derived
 * from and returns a content-addressed sourceVersion. Changing any input
 * (audio, timeline segments, bible, settings) produces a new version, which
 * makes the stored blueprint stale until it is re-derived.
 */
export function buildDirectorSourceSnapshot(board) {
  const b = board && typeof board === "object" ? board : {};
  const input = b.input && typeof b.input === "object" ? b.input : {};
  const bp = b.blueprint && typeof b.blueprint === "object" ? b.blueprint : {};
  const lt = b.lyric_timeline && typeof b.lyric_timeline === "object" ? b.lyric_timeline : {};
  const master = lt.master && typeof lt.master === "object" ? lt.master : null;
  const segments = arr(master && master.segments)
    .map((seg) => ({
      id: idStr(seg.segment_id || seg.id),
      startSec: round3(seg.start_seconds),
      endSec: round3(seg.end_seconds),
      type: str(seg.type || ""),
    }))
    .filter((s) => s.id);

  const scenes = arr(b.scenes);
  const sceneDuration = round3(scenes.reduce((acc, s) => {
    const o = s && typeof s === "object" ? s : {};
    return acc + (Number(o.duration_seconds) || 0);
  }, 0));

  const durationSec = round3(
    Number(master && master.duration_seconds) ??
      Number(input.song && input.song.durationSeconds) ??
      Number(input.targetSeconds) ??
      sceneDuration ?? 0
  );

  const fingerprint = {
    productionId: idStr(b.id),
    title: str(input.title),
    sceneSeconds: round3(input.sceneSeconds),
    language: str(input.language),
    song: input.song
      ? { file: str(input.song.file), durationSeconds: round3(input.song.durationSeconds) }
      : null,
    sourceAudio: input.sourceAudio
      ? { file: str(input.sourceAudio.file), durationSeconds: round3(input.sourceAudio.durationSeconds) }
      : null,
    timeline: {
      id: idStr(lt.id || (master && master.id)),
      version: Number(lt.version || (master && master.version)) || null,
      approved: Boolean(master && master.approved),
      approvedAt: str(master && master.approved_at),
      durationSeconds: round3(master && master.duration_seconds),
      segments,
    },
    bible: {
      characters: arr(bp.characters).map((c) => ({ id: idStr(c.character_id || c.id), name: str(c.name) })),
      locations: arr(bp.locations).map((l) => ({ id: idStr(l.location_id || l.id), name: str(l.name) })),
      objects: arr(bp.objects).map((o) => ({ id: idStr(o.object_id || o.id), name: str(o.name) })),
    },
    lyrics: {
      lineCount: boardLyricLines(b).length,
    },
    settings: {
      aspectRatio: str(input.aspectRatio || ""),
      resolution: str(input.resolution || ""),
      frameRate: Number(input.frameRate) || 24,
      visualStyle: str(input.visualStyle || ""),
      directorMode: str(input.directorMode || ""),
    },
  };

  return {
    schemaVersion: SCHEMA,
    productionId: fingerprint.productionId,
    sourceVersion: stableHash(fingerprint),
    durationSec: durationSec ?? 0,
    fingerprint,
  };
}

// ---------- blueprint construction ----------

function newBlueprint(snapshot) {
  return {
    schemaVersion: SCHEMA,
    productionId: snapshot.productionId,
    sourceVersion: snapshot.sourceVersion,
    builtAt: new Date().toISOString(),
    snapshot,
    validation: {
      valid: true, timelineDrivenReady: false, errors: [], warnings: [], info: [], checkedCount: 0,
      validatedAt: new Date().toISOString(),
    },
    scenes: [],
    shots: [],
    batches: {
      requestedBatchSize: "auto",
      batchSize: DEFAULT_BATCH_SIZE,
      retryBatchSize: 4,
      reason: "auto batches",
      batches: [],
    },
    conflicts: [],
    executiveDecision: null,
    generationLedger: {},
  };
}

/**
 * Derives a timeline-linked blueprint from the board.
 * PURE: the input board is never mutated; board.scenes / board.shots are
 * only read. Each blueprint scene/shot carries linkedSceneId / linkedShotId
 * back to the authoritative source.
 */
export function buildDirectorBlueprint(board, { preserveExistingCollaboration = true } = {}) {
  const b = board && typeof board === "object" ? board : {};
  const snapshot = buildDirectorSourceSnapshot(b);
  const blueprint = newBlueprint(snapshot);
  const previous = b.productionBlueprint;
  const canPreserve = preserveExistingCollaboration !== false
    && Boolean(previous && previous.sourceVersion === snapshot.sourceVersion);
  if (canPreserve && previous && previous.generationLedger) {
    blueprint.generationLedger = { ...previous.generationLedger };
  }

  const scenes = [];
  const boardScenes = arr(b.scenes);
  for (let i = 0; i < boardScenes.length; i += 1) {
    const s = boardScenes[i] && typeof boardScenes[i] === "object" ? boardScenes[i] : {};
    const startSec = round3(s.start_time) ?? 0;
    const endSec = round3(s.end_time) ?? 0;
    scenes.push({
      id: stableId("bpsc", snapshot.productionId, snapshot.sourceVersion, str(s.scene_id || s.scene_number || i + 1)),
      sceneNumber: Number(s.scene_number) || i + 1,
      title: str(s.title) || "Scene " + String(i + 1).padStart(2, "0"),
      startSec,
      endSec,
      durationSec: round3(Math.max(0, endSec - startSec) || 0),
      linkedSceneId: str(s.scene_id) || null,
      lyricLineIds: [],
      sourceRefs: segmentIdsOfLocal(s.segment_ids || s.audio_timeline_segment_ids || s.timeline_segment_ids),
      linkedShotCount: arr(s.shots).length,
    });
  }
  blueprint.scenes = scenes;

  const shots = [];
  for (const s of boardScenes) {
    const o = s && typeof s === "object" ? s : {};
    const scene = scenes.find((sc) => sc.linkedSceneId === str(o.scene_id)) || scenes[0] || null;
    const sceneNumber = scene ? scene.sceneNumber : Number(o.scene_number) || 0;
    let shotCounter = 0;
    for (const sh of arr(o.shots)) {
      const x = sh && typeof sh === "object" ? sh : {};
      shotCounter += 1;
      const linkedShotId = idStr(x.shot_id) || sceneNumber + "-" + String.fromCharCode(64 + shotCounter);
      const startSec = round3(x.start_time) ?? 0;
      const endSec = round3(x.end_time) ?? 0;
      shots.push({
        id: stableId("bpsh", snapshot.productionId, snapshot.sourceVersion, linkedShotId),
        sceneId: scene ? scene.id : stableId("bpsc", snapshot.productionId, snapshot.sourceVersion, "unknown"),
        sceneNumber,
        shotNumber: Number(x.shot_number) || shotCounter,
        title: str(x.title) || "Shot " + sceneNumber + "." + shotCounter,
        startSec,
        endSec,
        durationSec: round3(Math.max(0, endSec - startSec) || Number(x.duration_seconds) || 0),
        linkedShotId,
        lyricLineIds: [],
        imagePrompt: str(x.image_prompt),
        videoPrompt: str(x.video_prompt),
        image: str(x.image),
        motion: str(x.motion),
        camera: {
          shot_type: str(x.camera && x.camera.shot_type),
          angle: str(x.camera && x.camera.angle),
          movement: str(x.camera && x.camera.movement),
        },
        action: str(x.action),
        emotion: str(x.emotion),
        expression: str(x.expression),
        location: str(x.location),
        // Approval mirrors the authoritative shot. An approved shot is frozen.
        approvalStatus: x.approvalStatus === APPROVED ? APPROVED : PENDING,
        status: PLANNED,
        agentContributions: {},
      });
    }
  }
  blueprint.shots = shots;
  blueprint.validation = validateBlueprint(scenes, shots, blueprint.validation);
  blueprint.batches = planBlueprintBatches(shots);
  blueprint.executiveDecision = buildExecutiveDecision(blueprint);

  if (canPreserve && previous) {
    const previousByLinkedShot = new Map();
    for (const ps of arr(previous.shots)) {
      if (ps.linkedShotId) previousByLinkedShot.set(idStr(ps.linkedShotId), ps);
    }
    for (const shot of blueprint.shots) {
      const previousShot = shot.linkedShotId ? previousByLinkedShot.get(shot.linkedShotId) : undefined;
      if (!previousShot) continue;
      let specialistsComplete = true;
      const contribs = previousShot.agentContributions;
      if (contribs && typeof contribs === "object") {
        for (const entry of Object.entries(contribs)) {
          const key = entry[0];
          const contribution = entry[1];
          if (contribution && contribution.status === "completed") {
            shot.agentContributions = shot.agentContributions || {};
            shot.agentContributions[key] = { ...contribution };
          } else if (key !== "executive_director") {
            specialistsComplete = false;
          }
        }
      }
      if (!specialistsComplete) {
        shot.agentContributions = shot.agentContributions || {};
        shot.agentContributions.executive_director = {
          agentId: "executive_director",
          status: "pending",
          summary: "Awaiting complete specialist collaboration before executive consolidation.",
          output: null,
          completedAt: null,
          approvedByExecutive: false,
          approvedAt: null,
          rejectionReason: null,
        };
      }
    }
    blueprint.conflicts = arr(previous.conflicts).filter((c) => !c.shotId || blueprint.shots.some((s) => s.id === c.shotId));
    blueprint.batches = previous.batches || blueprint.batches;
    const allComplete = blueprint.shots.every((shot) => {
      const contribs = shot.agentContributions;
      if (!contribs) return false;
      return Object.values(contribs).every((c) => c && c.status === "completed");
    });
    if (allComplete && previous.executiveDecision) {
      blueprint.executiveDecision = { ...previous.executiveDecision };
    }
  }

  return blueprint;
}

// ---------- validation + batches + executive decision ----------

export function validateBlueprint(scenes, shots, sourceValidation = {}) {
  const errors = [...arr(sourceValidation.errors)];
  const warnings = [...arr(sourceValidation.warnings)];
  const info = [...arr(sourceValidation.info)];
  const sorted = [...scenes].sort((a, b) => a.startSec - b.startSec);
  for (let i = 0; i < sorted.length; i += 1) {
    const scene = sorted[i];
    if (scene.endSec <= scene.startSec) {
      errors.push({ id: "INVALID_SCENE_RANGE_" + scene.id, severity: "error", code: "INVALID_SCENE_RANGE", message: "Scene " + scene.sceneNumber + " has a non-positive duration.", sceneId: scene.id });
    }
    const next = sorted[i + 1];
    if (next && next.startSec - scene.endSec > GAP_TOL_SEC) {
      errors.push({ id: "SCENE_GAP_" + scene.id, severity: "error", code: "UNEXPLAINED_SCENE_GAP", message: "Gap of " + round3(next.startSec - scene.endSec) + "s between scenes " + scene.sceneNumber + " and " + next.sceneNumber + ".", sceneId: scene.id });
    }
    if (next && next.startSec < scene.endSec - EPS_SEC) {
      errors.push({ id: "SCENE_OVERLAP_" + scene.id, severity: "error", code: "SCENE_OVERLAP", message: "Scenes " + scene.sceneNumber + " and " + (scene.sceneNumber + 1) + " overlap.", sceneId: scene.id });
    }
  }
  const sceneIds = new Set(scenes.map((s) => s.id));
  const seenShotIds = new Set();
  for (const shot of shots) {
    if (seenShotIds.has(shot.id)) {
      errors.push({ id: "DUPLICATE_SHOT_" + shot.id, severity: "error", code: "DUPLICATE_SHOT_ID", message: "Duplicate blueprint shot id " + shot.id + ".", shotId: shot.id });
    }
    seenShotIds.add(shot.id);
    if (!sceneIds.has(shot.sceneId)) {
      errors.push({ id: "SHOT_SCENE_MISSING_" + shot.id, severity: "error", code: "SHOT_SCENE_MISSING", message: "Shot " + shot.title + " references missing scene " + shot.sceneId + ".", shotId: shot.id });
    }
    if (shot.endSec <= shot.startSec) {
      errors.push({ id: "INVALID_SHOT_RANGE_" + shot.id, severity: "error", code: "INVALID_SHOT_RANGE", message: "Shot " + shot.title + " has a non-positive duration.", shotId: shot.id });
    }
    if (!shot.imagePrompt.trim() || !shot.videoPrompt.trim()) {
      warnings.push({ id: "SHOT_PROMPTS_PENDING_" + shot.id, severity: "warning", code: "SHOT_PROMPTS_PENDING", message: "Shot " + shot.title + " still needs validated image and video prompts.", shotId: shot.id });
    }
  }
  return {
    valid: errors.length === 0,
    timelineDrivenReady: sourceValidation.timelineDrivenReady === true && errors.length === 0,
    errors, warnings, info,
    checkedCount: errors.length + warnings.length + info.length,
    validatedAt: new Date().toISOString(),
  };
}

export function planBlueprintBatches(shots, { batchSize = DEFAULT_BATCH_SIZE } = {}) {
  const size = Math.max(1, Math.min(8, Math.floor(Number(batchSize) || DEFAULT_BATCH_SIZE)));
  const batches = [];
  for (let i = 0; i < shots.length; i += size) {
    const itemIds = shots.slice(i, i + size).map((s) => s.id);
    batches.push({
      id: "bpbatch-" + String(Math.floor(i / size) + 1).padStart(3, "0"),
      index: batches.length + 1,
      shotIds: itemIds,
      size: itemIds.length,
      continuityFromShotId: i > 0 ? shots[i - 1].id : null,
      continuityToShotId: shots[i + size] ? shots[i + size].id : null,
      status: "pending",
      attempts: 0,
    });
  }
  return {
    requestedBatchSize: String(size),
    batchSize: size,
    retryBatchSize: size === 8 ? 6 : 4,
    reason: "Auto " + size + "-shot batches.",
    batches,
  };
}

export function buildExecutiveDecision(blueprint) {
  const errorCount = blueprint.validation.errors.length;
  const warningCount = blueprint.validation.warnings.length;
  const incomplete = blueprint.shots.reduce((count, shot) => count + arr(Object.values(shot.agentContributions)).filter((c) => c && c.status !== "completed").length, 0);
  const status = incomplete > 0 ? "NEEDS REVISION" : errorCount > 0 ? "BLOCKED" : warningCount > 0 ? "APPROVED WITH WARNINGS" : "APPROVED";
  const warnings = [
    ...blueprint.validation.errors.map((e) => "[" + e.code + "] " + e.message),
    ...blueprint.validation.warnings.map((e) => "[" + e.code + "] " + e.message),
  ];
  if (incomplete > 0) warnings.push("[INCOMPLETE_COLLABORATION] " + incomplete + " agent contribution(s) are not complete.");
  return {
    status,
    decidedAt: new Date().toISOString(),
    rationale: "Source-derived consolidation from version " + blueprint.sourceVersion + ": " + blueprint.scenes.length + " scene(s), " + blueprint.shots.length + " shot(s), " + errorCount + " error(s), " + warningCount + " warning(s), " + incomplete + " incomplete contribution(s). This creative consolidation does not authorize downstream generation; existing approval gates remain authoritative.",
    conflictIds: [],
    warnings,
    approvedBy: "Executive Film Director",
  };
}

// ---------- approval sync: approved shots are frozen ----------

/**
 * Keeps derived blueprint shot approvals aligned with the authoritative
 * board shots. A shot whose approvalStatus is approved is frozen: it is
 * never overwritten by blueprint re-derivation or refresh.
 */
export function syncBlueprintShotApprovals(board) {
  const blueprint = board && board.productionBlueprint;
  if (!blueprint) return;
  const byId = new Map();
  for (const scene of arr(board.scenes)) {
    const o = scene && typeof scene === "object" ? scene : {};
    for (const sh of arr(o.shots)) {
      if (sh && typeof sh === "object" && idStr(sh.shot_id)) byId.set(idStr(sh.shot_id), sh);
    }
  }
  for (const shot of blueprint.shots) {
    const linked = shot.linkedShotId ? byId.get(shot.linkedShotId) : undefined;
    shot.approvalStatus = (linked && linked.approvalStatus === APPROVED) ? APPROVED : PENDING;
  }
}

// ---------- staleness ----------

/** Returns true when the stored blueprint was derived from older sources. */
export function isBlueprintStale(board) {
  if (!board || !board.productionBlueprint) return true;
  return board.productionBlueprint.sourceVersion !== buildDirectorSourceSnapshot(board).sourceVersion;
}

// ---------- prompt resolution: never overwrites an approved shot ----------

function shotStart(shot) { return round3(shot && shot.start_time) ?? 0; }
function shotEnd(shot) { return round3(shot && shot.end_time) ?? 0; }

function findBlueprintShot(board, shot) {
  const blueprint = board && board.productionBlueprint;
  if (!blueprint || !shot) return null;
  const shotId = idStr(shot.shot_id);
  return blueprint.shots.find((c) => c.linkedShotId === shotId)
    || blueprint.shots.find((c) => c.startSec < shotEnd(shot) && c.endSec > shotStart(shot))
    || null;
}

/**
 * Resolves additive, timeline-derived prompts for generation without
 * rewriting the authoritative ShotPlan.
 *
 * Guarantee: an approved shot always returns its own image/video prompts
 * (frozen). The blueprint's derived prompts only fill EMPTY fields on a
 * non-approved shot. A stale or unlinked blueprint never overrides the
 * existing shot prompts.
 */
export function resolveBlueprintShotPrompt(board, shot) {
  const fallback = {
    imagePrompt: str(shot && shot.image_prompt),
    videoPrompt: str(shot && shot.video_prompt),
    blueprintShotId: null,
    sourceVersion: null,
    usingBlueprintPrompts: false,
    reason: null,
  };
  if (!shot) return fallback;
  const blueprint = board && board.productionBlueprint;
  if (!blueprint) {
    return { ...fallback, reason: "No derived blueprint; using the shot's own prompts." };
  }
  if (isBlueprintStale(board)) {
    return { ...fallback, reason: "Blueprint is stale; using the shot's own prompts until it is re-derived." };
  }
  // APPROVED shots are frozen - never overwrite their prompts or timing.
  if (shot.approvalStatus === APPROVED) {
    return { ...fallback, reason: "Approved shot - prompts are frozen and never overwritten by the blueprint." };
  }
  const blueprintShot = findBlueprintShot(board, shot);
  if (!blueprintShot) {
    return { ...fallback, reason: "Shot is not linked to the derived blueprint; using the shot's own prompts." };
  }
  const hasPrompt = Boolean(blueprintShot.imagePrompt.trim() || blueprintShot.videoPrompt.trim());
  if (!hasPrompt) {
    return {
      ...fallback,
      blueprintShotId: blueprintShot.id,
      sourceVersion: blueprint.sourceVersion,
      reason: "Blueprint shot has no derived prompts yet; using the shot's own prompts.",
    };
  }
  return {
    imagePrompt: blueprintShot.imagePrompt.trim() || fallback.imagePrompt,
    videoPrompt: blueprintShot.videoPrompt.trim() || fallback.videoPrompt,
    blueprintShotId: blueprintShot.id,
    sourceVersion: blueprint.sourceVersion,
    usingBlueprintPrompts: true,
    reason: null,
  };
}

// ---------- compact status payload ----------

/** Compact readiness payload for UI and API consumers. */
export function getBlueprintStatus(board) {
  const blueprint = board && board.productionBlueprint;
  const snapshot = buildDirectorSourceSnapshot(board);
  const batches = blueprint ? arr(blueprint.batches.batches) : [];
  return {
    exists: Boolean(blueprint),
    stale: isBlueprintStale(board),
    storedSourceVersion: blueprint ? blueprint.sourceVersion : null,
    currentSourceVersion: snapshot.sourceVersion,
    timelineApproval: Boolean(snapshot.fingerprint.timeline.approved),
    validation: blueprint ? blueprint.validation : null,
    executiveStatus: blueprint ? blueprint.executiveDecision && blueprint.executiveDecision.status : null,
    sceneCount: blueprint ? blueprint.scenes.length : 0,
    shotCount: blueprint ? blueprint.shots.length : 0,
    conflictCount: blueprint ? arr(blueprint.conflicts).length : 0,
    batchProgress: {
      total: batches.length,
      completed: batches.filter((b) => b.status === "completed").length,
      failed: batches.filter((b) => b.status === "failed").length,
      pending: batches.filter((b) => b.status !== "completed" && b.status !== "failed").length,
    },
  };
}

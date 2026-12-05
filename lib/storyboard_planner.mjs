// ---------------------------------------------------------------------------
// Intelligent cinematic storyboard planner (Storyboard Planner 2.0).
// ---------------------------------------------------------------------------
// PURE adapter / audit layer. It NEVER builds, rewrites or approves a timeline:
// the approved 19-track timeline (or the Director's approved master segment
// timeline) stays the read-only timing authority. The existing duration-driven
// scene engine in lib/director.mjs remains the one and only planning engine —
// this module only turns the approved timeline into (a) a compact per-batch
// context for that engine, (b) an honest coverage audit and (c) a pre-approval
// report + AI Director handoff description.
//
// No fs / network / db / LLM here. Every timestamp is copied from the input;
// nothing is invented, snapped, moved or fabricated.

import { ALL_TIMELINE_TRACKS } from "./studio_engines.mjs";
import {
  validateBibleAnatomy,
  boardLyricLines as directorBoardLyricLines,
} from "./director.mjs";

export const STORYBOARD_TRACKS = [...ALL_TIMELINE_TRACKS];

export const STORYBOARD_PHASES = Object.freeze([
  "Preparing Story Context",
  "Reading Approved Audio Timeline",
  "Analyzing Narrative Events",
  "Planning Scenes",
  "Generating Shot Breakdown",
  "Validating Character Continuity",
  "Saving Batch",
  "Preparing Next Batch",
  "Generation Complete",
]);

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v, n = 0) => {
  const t = String(v ?? "").trim();
  return n ? t.slice(0, n) : t;
};
const num = (v, fb = null) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const round = (v) => Math.round(Number(v) * 1000) / 1000;
const msToSec = (ms) => round(num(ms, 0) / 1000);
const eventStartSec = (e) => {
  const ms = num(e?.startMs, null);
  if (ms != null) return msToSec(ms);
  const sec = num(e?.start_seconds, null);
  if (sec != null) return round(sec);
  return round(num(e?.start, 0));
};
const eventEndSec = (e) => {
  const ms = num(e?.endMs, null);
  if (ms != null) return msToSec(ms);
  const sec = num(e?.end_seconds, null);
  if (sec != null) return round(sec);
  return round(num(e?.end, 0));
};
const overlaps = (a, b, t) => Number(a.start) < Number(b.end) - (t || 0) && Number(a.end) > Number(b.start) + (t || 0);
const overlapSec = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
const isInstrumentalLabel = (label) => /instrumental|intro|outro|break|interlude|silence|pause/i.test(str(label));
const isDanceLabel = (label) => /danc|choreograph|spin|leap|twirl|step|move/i.test(str(label));

// Floating-point dust in a WhisperX/FFmpeg clock is at most a few frames.
// Anything above this is a real gap/overlap, not a rounding artefact.
const COVERAGE_TOL = 0.05;
const withinTol = (a, b, tol = COVERAGE_TOL) => Math.abs(Number(a) - Number(b)) <= tol;

function sceneWindow(s) {
  const a = num(s && (s.song_start_time ?? s.start_seconds ?? s.start));
  const b = num(s && (s.song_end_time ?? s.end_seconds ?? s.end));
  if (a == null || b == null || b <= a) {
    // Derive a valid window from scene_number and duration_seconds so that
    // scenes stored without explicit timing still pass the approval gate.
    // Shots (which carry shot_id) are excluded — their relative windows are
    // resolved by shotWindow against the parent scene, not by this fallback.
    if (str(s?.shot_id)) return null;
    const n = num(s && s.scene_number, 0);
    const dur = num(s && s.duration_seconds, 0);
    if (n > 0 && dur > 0) {
      const start = round((n - 1) * dur);
      const end = round(start + dur);
      return { start, end };
    }
    return null;
  }
  return { start: round(a), end: round(b) };
}

/** Absolute shot window: own clock fields first, then scene-relative start/end. */
function shotWindow(sh, parent) {
  const own = sceneWindow(sh);
  if (own) return own;
  const a = num(sh?.start_time, null);
  const b = num(sh?.end_time, null);
  if (a == null || b == null || b <= a) return null;
  const base = num(parent?.start, 0);
  return { start: round(base + a), end: round(base + b) };
}

/**
 * Approved lyric windows grouped by line id. A repeated lyric keeps ONE entry
 * PER occurrence — master events carry `occurrence` + `segmentId` — so a scene
 * or shot is always compared with every approved window for that line.
 */
function lyricWindowsByLine(tl) {
  const byLine = new Map();
  for (const e of arr(tl?.tracks?.lyrics)) {
    const lineId = num(e?.lineId, null);
    const rawStart = num(e?.start, null);
    const rawEnd = num(e?.end, null);
    if (lineId == null || !(lineId > 0) || rawStart == null || rawEnd == null || !(rawEnd > rawStart)) continue;
    const w = {
      lineId, start: round(rawStart), end: round(rawEnd), id: str(e.id),
      occurrence: num(e.occurrence, null), segmentId: str(e.segmentId) || null,
    };
    if (!byLine.has(lineId)) byLine.set(lineId, []);
    byLine.get(lineId).push(w);
  }
  return byLine;
}

/**
 * Match a declared lyric reference by its EXACT window first. When two
 * occurrences share that window (or several exact matches exist), use the
 * node's own occurrence/segment id when present; otherwise accept the match —
 * an ambiguous duplicate is never a reason to flag an approved window as moved.
 */
function approvedLyricMatch(byLine, lineId, w, node = null) {
  const id = num(lineId, null);
  const rawStart = num(w?.start, null);
  const rawEnd = num(w?.end, null);
  if (id == null || !(id > 0) || rawStart == null || rawEnd == null) return null;
  const win = { start: round(rawStart), end: round(rawEnd) };
  const hits = arr(byLine?.get?.(id)).filter((a) => withinTol(win.start, a.start) && withinTol(win.end, a.end));
  if (!hits.length) return null;
  if (hits.length === 1) return hits[0];
  const occurrence = num(node?.occurrence, null);
  const segmentId = str(node?.segment_id ?? node?.segmentId);
  const byOccurrence = occurrence != null
    ? hits.filter((a) => a.occurrence != null && a.occurrence === occurrence) : [];
  const bySegment = segmentId ? hits.filter((a) => a.segmentId === segmentId) : [];
  if (byOccurrence.length === 1) return byOccurrence[0];
  if (bySegment.length === 1) return bySegment[0];
  const both = byOccurrence.filter((a) => bySegment.includes(a));
  if (both.length === 1) return both[0];
  return hits[0];
}

/**
 * EXACT union of scene windows intersected with the audio clock [0, duration].
 * Adjacent spans within COVERAGE_TOL are merged (frame dust), but no interval
 * outside the clock ever contributes to covered seconds, and overlapping spans
 * are counted once. Also returns the leading/interior/trailing uncovered
 * intervals and real overlaps — the strict audit and the repair share this.
 */
function clockCoverage(scenes, duration, extra = {}) {
  const spans = arr(scenes).map((s, i) => ({
    n: num(s && s.scene_number, i + 1),
    title: str(s && s.title),
    ...(sceneWindow(s) || {}),
  })).filter((s) => s.start != null);
  const clipped = spans.map((s) => ({
    ...s,
    start: round(Math.max(0, s.start)),
    end: round(Math.min(duration, s.end)),
  })).filter((s) => s.end > s.start).sort((a, b) => a.start - b.start || a.end - b.end || a.n - b.n);
  const merged = [];
  for (const s of clipped) {
    const prev = merged.at(-1);
    if (prev && s.start <= prev.end + COVERAGE_TOL) prev.end = Math.max(prev.end, s.end);
    else merged.push({ start: s.start, end: s.end });
  }
  const coveredSeconds = round(merged.reduce((sum, w) => sum + (w.end - w.start), 0));
  const gaps = [];
  const addGap = (from, to) => {
    const a = round(from);
    const b = round(to);
    const seconds = round(b - a);
    if (!(seconds > COVERAGE_TOL)) return;
    const intentional = arr(extra.instrumentals).some((e) => overlapSec(e, { start: a, end: b }) >= seconds - COVERAGE_TOL)
      || spans.some((s) => /intentional|visual pause|silence/i.test(s.title)
        && overlapSec(s, { start: a, end: b }) > COVERAGE_TOL);
    gaps.push({ from: a, to: b, seconds, intentional });
  };
  if (duration > 0) {
    let cursor = 0;
    for (const w of merged) {
      addGap(cursor, w.start);
      cursor = Math.max(cursor, w.end);
    }
    addGap(cursor, duration);
  }
  const overlapsFound = [];
  const byStart = [...clipped].sort((a, b) => a.start - b.start || a.end - b.end || a.n - b.n);
  for (let i = 1; i < byStart.length; i++) {
    if (byStart[i].start < byStart[i - 1].end - COVERAGE_TOL) {
      overlapsFound.push({
        scene: byStart[i].n,
        start: byStart[i].start,
        end: round(Math.min(byStart[i].end, byStart[i - 1].end)),
      });
    }
  }
  let firstStart = 0;
  let lastEnd = 0;
  for (const [i, s] of spans.entries()) {
    if (i === 0 || s.start < firstStart) firstStart = s.start;
    if (i === 0 || s.end > lastEnd) lastEnd = s.end;
  }
  return { spans, clipped, merged, coveredSeconds, gaps, overlaps: overlapsFound, firstStart, lastEnd };
}

function sceneIdsForLine(s) {
  // A set, not a list: a line repeated on the scene and each of its shots is
  // still ONE source line. Duplicates would bloat every prompt/context block.
  const out = new Set();
  for (const key of ["lyric_line_id", "line_from", "line_to", "parent_line_id"]) {
    const n = num(s && s[key]);
    if (n != null && n > 0) out.add(n);
  }
  for (const sh of arr(s && s.shots)) {
    // Shot windows inherit their parent scene's line range when no own id.
    for (const key of ["lyric_line_id", "parent_line_id"]) {
      const n = num(sh && sh[key]);
      if (n != null && n > 0) out.add(n);
    }
  }
  return [...out];
}

function eventOf(trackId, id, start, end, label, extra = {}) {
  return {
    id: str(id) || `${trackId}-${round(start)}-${round(end)}-${str(label, 24)}`,
    trackId,
    start: round(start),
    end: round(end),
    label: str(label),
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Timeline adapter — read-only view of the approved authority
// ---------------------------------------------------------------------------

/** Map the Director master-segment timeline onto the 19-track vocabulary. */
function tracksFromMaster(master, durationSec) {
  const tracks = Object.fromEntries(STORYBOARD_TRACKS.map((t) => [t, []]));
  const segments = arr(master && master.segments).filter((s) => num(s && s.end_seconds) > num(s && s.start_seconds));
  const clips = arr(master && master.clips);
  for (const s of segments) {
    const a = round(num(s.start_seconds, 0));
    const b = round(num(s.end_seconds, a));
    const sid = str(s.segment_id) || `segment-${a}`;
    const lineId = num(s.lyric_line_id);
    const lineRef = lineId > 0 ? lineId : null;
    const lyric = str(s.lyric_text);
    if (lineRef && lyric) {
      tracks.lyrics.push(eventOf("lyrics", `lyric-${lineRef}-o${num(s.occurrence, 1)}`, a, b, lyric, {
        lineId, occurrence: num(s.occurrence, 1), segmentId: sid, repeatGroup: s.repeat_group || null,
        timingSource: str(s.timing_source) || "unknown", lowConfidence: s.low_confidence === true,
      }));
      tracks.subtitles.push(eventOf("subtitles", `subtitle-${lineRef}-o${num(s.occurrence, 1)}`, a, b, lyric, {
        lineId, segmentId: sid,
      }));
    }
    for (const [i, w] of arr(s.words).entries()) {
      const wa = num(w && w.start_seconds);
      const wb = num(w && w.end_seconds);
      if (wa == null || wb == null || wb <= wa) continue;
      tracks.word_timings.push(eventOf("word_timings", `${sid}-w${i + 1}`, wa, wb, str(w.word), {
        lineId, segmentId: sid, timing: str(w.timing) || "estimated",
      }));
    }
    if (s.type === "instrumental") {
      tracks.music_structure.push(eventOf("music_structure", `music-${sid}`, a, b, "instrumental", {
        segmentId: sid, section: "instrumental",
      }));
    }
    if (str(s.speaker) || str(s.character_id)) {
      const kind = str(s.type) === "dialogue" ? "dialogue" : "singing";
      tracks.speaker_events.push(eventOf("speaker_events", `speaker-${sid}`, a, b, str(s.speaker) || str(s.character_id), {
        characterId: str(s.character_id), kind, segmentId: sid, derived: true,
      }));
    }
    if (str(s.action) && lineRef) {
      tracks.narrative_events.push(eventOf("narrative_events", `narrative-${sid}`, a, b, str(s.action), {
        sourceLine: lineRef, segmentId: sid, derived: true,
      }));
    }
    if (str(s.character_id)) {
      tracks.character_appearances.push(eventOf("character_appearances", `appear-${sid}`, a, b, str(s.character_id), {
        characterId: str(s.character_id), segmentId: sid, derived: true,
      }));
    }
    if (str(s.action) && str(s.character_id)) {
      tracks.character_actions.push(eventOf("character_actions", `action-${sid}`, a, b, str(s.action), {
        characterId: str(s.character_id), segmentId: sid, derived: true,
        grounded: s.grounded !== false,
      }));
    }
    if (isDanceLabel(s.action)) {
      tracks.choreography.push(eventOf("choreography", `choreo-${sid}`, a, b, str(s.action), {
        segmentId: sid, derived: true,
      }));
    }
    if (str(s.expression)) {
      tracks.emotions.push(eventOf("emotions", `emotion-${sid}`, a, b, str(s.expression), {
        segmentId: sid, derived: true,
      }));
    }
    if (str(s.type) === "dialogue" && lyric) {
      tracks.dialogue_performance.push(eventOf("dialogue_performance", `perf-${sid}`, a, b, lyric, {
        characterId: str(s.character_id), segmentId: sid, derived: true,
        lipSyncRequired: str(s.character_id) ? true : false,
      }));
      if (str(s.character_id)) {
        tracks.lip_sync.push(eventOf("lip_sync", `lip-${sid}`, a, b, str(s.character_id), {
          characterId: str(s.character_id), segmentId: sid, derived: true,
        }));
      }
    }
    if (s.camera && typeof s.camera === "object") {
      const c = s.camera;
      const label = [str(c.shot_type || c.shotType), str(c.angle), str(c.movement || c.cameraMovement)]
        .filter(Boolean).join(" · ");
      tracks.camera_direction.push(eventOf("camera_direction", `camera-${sid}`, a, b, label || "Camera", {
        shotType: str(c.shot_type || c.shotType), angle: str(c.angle),
        movement: str(c.movement || c.cameraMovement), segmentId: sid, derived: true,
      }));
    }
    for (const [i, note] of arr(s.notes).entries()) {
      if (isInstrumentalLabel(note)) {
        tracks.transitions.push(eventOf("transitions", `transition-${sid}-${i + 1}`, a, b, str(note), {
          segmentId: sid, derived: true,
        }));
      }
    }
  }
  for (const [i, c] of clips.entries()) {
    const a = round(num(c.start_seconds, 0));
    const b = round(num(c.end_seconds, a));
    if (b <= a) continue;
    const kind = str(c.kind) || "unknown";
    const target = kind === "scene" || kind === "singing" || kind === "dialogue" || kind === "mixed"
      ? "scene_timeline" : "shot_timeline";
    tracks[target].push(eventOf(target, str(c.clip_id) || `clip-${i + 1}`, a, b, str(c.lyric_text) || kind, {
      clipId: str(c.clip_id) || `clip-${i + 1}`, kind, segmentIds: arr(c.segment_ids), derived: true,
    }));
  }
  // The original audio lane is the WAV clock itself — never a new clock.
  if (durationSec > 0) {
    tracks.original_audio.push(eventOf("original_audio", "original_audio-1", 0, round(durationSec), "original audio", {
      authoritative: true,
    }));
  }
  return tracks;
}

/**
 * Build a READ-ONLY storyboard view of the approved timeline.
 * Source priority: approved 19-track Kids timeline → approved Director master
 * timeline → no timeline (existing story-only fallback, nothing fabricated).
 */
export function normalizeStoryboardTimeline({ board = {}, unifiedTimeline = null } = {}) {
  const tracks = Object.fromEntries(STORYBOARD_TRACKS.map((t) => [t, []]));
  const master = board && board.lyric_timeline && board.lyric_timeline.master;
  const unifiedApproved = unifiedTimeline && typeof unifiedTimeline === "object" && (
    unifiedTimeline.status === "approved" || unifiedTimeline.approval?.status === "approved"
    || unifiedTimeline.approved === true
  ) ? unifiedTimeline : null;
  let source = "none";
  let available = false;
  let approved = false;
  let durationSec = 0;
  let id = null;
  let version = null;
  let approvedAt = null;
  let trackCounts = {};
  if (unifiedApproved?.tracks) {
    source = "unified-19-track";
    available = true;
    approved = true;
    durationSec = round(num(unifiedApproved.masterDurationSec, msToSec(unifiedApproved.masterDurationMs), 0) || 0);
    id = str(unifiedApproved.timelineId) || str(unifiedApproved.id) || null;
    version = num(unifiedApproved.version, null);
    approvedAt = str(unifiedApproved.approval?.approved_at || unifiedApproved.approved_at || master?.approved) || null;
    for (const t of STORYBOARD_TRACKS) {
      for (const e of arr(unifiedApproved.tracks[t])) {
        const a = eventStartSec(e);
        const b = eventEndSec(e);
        if (!(b > a)) continue;
        const { startMs, endMs, startFrame, endFrame, startSample, endSample, ...rest } = e || {};
        tracks[t].push({ ...rest, id: str(e.id) || `${t}-${tracks[t].length + 1}`, trackId: t, start: a, end: b, startMs, endMs });
      }
      trackCounts[t] = tracks[t].length;
    }
  } else if (master && master.approved && Array.isArray(master.segments)) {
    source = "director-master-timeline";
    available = true;
    approved = true;
    durationSec = round(num(master.duration_seconds, 0) || 0);
    id = str(master.timeline_id || board.lyric_timeline?.timeline_id) || null;
    version = num(board.lyric_timeline?.version, null);
    approvedAt = str(master.approved) || null;
    const mapped = tracksFromMaster(master, durationSec);
    for (const t of STORYBOARD_TRACKS) {
      tracks[t] = mapped[t];
      trackCounts[t] = tracks[t].length;
    }
  } else {
    // Honest fallback: the old planner's behaviour stays exactly as it was.
    durationSec = round(num(board?.input?.song?.durationSeconds, board?.input?.targetSeconds, 0) || 0);
    for (const t of STORYBOARD_TRACKS) trackCounts[t] = 0;
  }
  if (!(durationSec > 0)) {
    const latestEnd = Math.max(0, ...STORYBOARD_TRACKS.flatMap((t) => tracks[t].map((e) => e.end)));
    if (latestEnd > durationSec) durationSec = round(latestEnd);
  }
  for (const t of STORYBOARD_TRACKS) tracks[t].sort((a, b) => a.start - b.start || a.end - b.end);
  return {
    available, approved, source, id, version, approvedAt, durationSec,
    trackCounts, tracks,
    readOnly: true,
    note: available
      ? "Approved timeline is a read-only reference — original timestamps are never modified."
      : "No approved timeline — the existing story-only planner fallback remains in force.",
  };
}

/** Slice the read-only timeline to a batch window, preserving every source id. */
export function storyboardBatchContext({ board = {}, timeline = null, from = 0, to = 0 } = {}) {
  const tl = timeline && timeline.tracks ? timeline : normalizeStoryboardTimeline({ board });
  const duration = tl.durationSec || 0;
  const a = round(Math.max(0, Math.min(num(from, 0), duration || Infinity)));
  const b = round(Math.max(a, Math.min(num(to, duration || a), duration || Infinity)));
  // Half-open [a, b): an event starting exactly at the window end belongs to
  // the NEXT batch, otherwise adjacent lyrics leak into every prompt slice.
  const inWindow = (e) => Number(e.end) > a + 0.0001 && Number(e.start) < b - 0.0001;
  const slice = (track) => arr(tl.tracks?.[track]).filter(inWindow)
    .map((e) => ({ ...e, start: round(e.start), end: round(e.end) }));
  const music = slice("music_structure");
  const lyrics = slice("lyrics");
  const instrumentals = music.filter((e) => isInstrumentalLabel(e.label))
    .map((e) => ({
      ...e,
      lyricOverlap: lyrics.some((l) => overlaps(l, e, 0.05)),
      visualShotsAdvisory: Math.max(1, Math.min(3, Math.ceil((e.end - e.start) / 4))),
    }));
  const sceneCoveredIds = new Set(arr(board?.scenes).flatMap(sceneIdsForLine));
  const uncoveredLyrics = lyrics.filter((l) => !sceneCoveredIds.has(num(l.lineId)))
    .map((l) => ({ id: l.id, lineId: l.lineId, start: l.start, end: l.end, label: l.label }));
  const narrative = slice("narrative_events");
  const uncoveredNarrative = narrative.filter((e) => !arr(board?.scenes).some((s) => {
    const line = num(e.sourceLine);
    return (line > 0 && sceneIdsForLine(s).includes(line))
      || (str(e.label) && str(s.action).toLowerCase().includes(str(e.label).toLowerCase().slice(0, 30)));
  })).map((e) => ({ id: e.id, start: e.start, end: e.end, label: e.label }));
  const prev = arr(board?.scenes).length ? arr(board.scenes).at(-1) : null;
  const prevWin = prev ? sceneWindow(prev) : null;
  return {
    available: tl.available && tl.approved,
    source: tl.source,
    version: tl.version,
    approvedAt: tl.approvedAt,
    from: a, to: b,
    durationSec: tl.durationSec,
    tracks: Object.fromEntries(STORYBOARD_TRACKS.map((t) => [t, slice(t)])),
    instrumentals,
    uncoveredLyrics,
    uncoveredNarrative,
    continuity: prev ? {
      sceneNumber: num(prev.scene_number, arr(board.scenes).length),
      title: str(prev.title),
      action: str(prev.action),
      characters: arr(prev.characters).map((c) => str(typeof c === "string" ? c : (c.character_id || c.name))).filter(Boolean),
      location: str(prev.location && typeof prev.location === "object" ? prev.location.location_id : prev.location),
      end: prevWin ? prevWin.end : null,
      lastLine: arr(prev.dialogue).length ? str(arr(prev.dialogue).at(-1)?.line) : "",
      handoff: str(prev.continuity_from_previous_scene || prev.transition_to_next_scene),
    } : null,
  };
}

// Keep batch context bounded: a 19-track board can otherwise send hundreds of
// advisory rows to every batch. The source ids stay on the board, so rows
// beyond the visible slice are only reported as a count, never repeated.
const listLines = (title, rows, fmt, limit = 4) => {
  if (!rows.length) return null;
  const out = [`- ${title}:`];
  for (const e of rows.slice(0, limit)) out.push(`  · ${e.start}–${e.end}s | ${fmt(e)}`);
  if (rows.length > limit) out.push(`  · …and ${rows.length - limit} more (source ids preserved on the board)`);
  return out.join("\n");
};

/** Render the compact hard/advisory prompt block for a batch. */
export function buildStoryboardPromptBlock(ctx) {
  if (!ctx || !ctx.available) return null;
  const t = ctx.tracks || {};
  const hard = [
    `CINEMATIC STORYBOARD CONTEXT — APPROVED 19-TRACK MASTER TIMELINE (${str(ctx.source)}${ctx.version != null ? ` v${ctx.version}` : ""}; read-only; window ${ctx.from}s–${ctx.to}s).`,
    "HARD TIMING CONSTRAINTS (never violate — the approved source timeline is never edited):",
    `- AUDIO CLOCK: 0–${ctx.durationSec}s. Every scene/shot window stays inside it; never change the original audio duration.`,
    listLines("APPROVED MUSIC STRUCTURE", t.music_structure, (e) => `${str(e.label)} [${e.section || str(e.label)}]`, 5),
    listLines("APPROVED LYRIC WINDOWS — exact, never moved", t.lyrics,
      (e) => `${e.lineId ? `L${e.lineId}${e.occurrence > 1 ? ` occ${e.occurrence}` : ""}: ` : ""}"${str(e.label, 80)}"${e.timingSource ? ` (${e.timingSource})` : ""}`, 8),
    listLines("WORD-LEVEL TIMINGS — lip-sync authority", t.word_timings,
      (e) => `"${str(e.label, 24)}"${e.lineId ? ` (L${e.lineId})` : ""}`, 6),
    listLines("APPROVED SPEAKER EVENTS — keep the speaker", t.speaker_events,
      (e) => `${str(e.label)}${e.characterId ? ` (${e.characterId})` : ""} · ${str(e.kind)}`, 4),
    listLines("APPROVED LIP-SYNC WINDOWS", t.lip_sync,
      (e) => `${str(e.characterId || e.label)}`, 4),
    listLines("APPROVED SUBTITLES — exact text/time", t.subtitles, (e) => `"${str(e.label, 80)}"`, 4),
    `- Instrumental windows: ${ctx.instrumentals.length
      ? ctx.instrumentals.map((e) => `${e.start}–${e.end}s`).join(", ")
      : "(none in this window)"} — stage pure visuals ONLY. No vocals, speech, lyric-driven gesture or lip-sync there.`,
    `- Uncovered approved lyric lines in this window: ${ctx.uncoveredLyrics.length
      ? ctx.uncoveredLyrics.map((l) => `L${l.lineId || l.id} @ ${l.start}s`).join(", ") : "(none)"}. Cover them in this batch without moving their windows.`,
  ].filter(Boolean).join("\n");
  const advisory = [
    "CREATIVE VISUAL GUIDANCE (advisory — never changes a timestamp above):",
    listLines("NARRATIVE EVENTS — cause and effect", t.narrative_events, (e) => str(e.label, 120), 6),
    listLines("CHARACTER APPEARANCES (bible ids only)", t.character_appearances, (e) => str(e.characterId || e.label), 6),
    listLines("CHARACTER ACTIONS — make them visible", t.character_actions,
      (e) => `${str(e.characterId)}: ${str(e.label, 120)}${e.grounded === false ? " (unverified — do not invent details)" : ""}`, 6),
    listLines("EMOTIONS — face / body / atmosphere", t.emotions, (e) => str(e.label), 6),
    listLines("DIALOGUE PERFORMANCE intent", t.dialogue_performance,
      (e) => `${str(e.characterId || "speaker")}: ${str(e.label, 90)}${e.lipSyncRequired ? " (lip-sync)" : ""}`, 6),
    listLines("CHOREOGRAPHY — only when the source has movement", t.choreography, (e) => str(e.label, 100), 4),
    listLines("EXISTING CAMERA INTENT — develop, do not contradict", t.camera_direction,
      (e) => str(e.label || [e.shotType, e.angle, e.movement].filter(Boolean).join(" · ")), 6),
    listLines("SOUND EFFECTS (source events)", t.sound_effects, (e) => str(e.label), 4),
    listLines("LINKED VIDEO ASSETS — reuse, never invent", t.video_assets, (e) => str(e.generationRef || e.label || e.id), 4),
    listLines("TRANSITIONS", t.transitions, (e) => str(e.label), 4),
    ...ctx.instrumentals.map((e) => `- ${e.start}–${e.end}s instrumental: plan ~${e.visualShotsAdvisory} pure visual shot(s) (performance, scenery, camera move). Advisory shot count only.`),
    ctx.uncoveredNarrative.length
      ? `- Uncovered narrative events in this window: ${ctx.uncoveredNarrative.map((e) => str(e.label, 60)).join("; ")}` : null,
    ctx.continuity ? `- CONTINUITY FROM SCENE ${ctx.continuity.sceneNumber} "${str(ctx.continuity.title, 60)}": ${str(ctx.continuity.action, 160) || "(no action)"}${ctx.continuity.characters.length ? ` | chars ${ctx.continuity.characters.join(", ")}` : ""}${ctx.continuity.location ? ` | location ${ctx.continuity.location}` : ""}${ctx.continuity.lastLine ? ` | last line "${str(ctx.continuity.lastLine, 100)}"` : ""}. Start the next scene from this end state — no teleports, wardrobe changes or dropped props.` : null,
  ].filter(Boolean).join("\n");
  return `${hard}\n${advisory}`;
}

// ---------------------------------------------------------------------------
// Honest timeline coverage audit
// ---------------------------------------------------------------------------

/**
 * Report what the plan actually covers. No 100% claim while any required
 * lyric, narrative event, instrumental section or the ending is unplanned.
 */
export function auditStoryboardCoverage({ board = {}, timeline = null } = {}) {
  const tl = timeline && timeline.tracks ? timeline : normalizeStoryboardTimeline({ board });
  const scenes = arr(board?.scenes);
  const duration = tl.durationSec || round(num(board?.input?.song?.durationSeconds, board?.input?.targetSeconds, 0) || 0);
  const sceneIds = new Set(scenes.flatMap(sceneIdsForLine));
  const lyricEvents = tl.available
    ? arr(tl.tracks.lyrics)
    : directorBoardLyricLines(board).map((l) => ({
      id: `lyric-${num(l.lyric_line_id)}`, lineId: num(l.lyric_line_id),
      start: round(num(l.song_start_time, 0)), end: round(num(l.song_end_time, 0)), label: str(l.lyric_text),
    }));
  const lyricCovered = [];
  const lyricUncovered = [];
  for (const e of lyricEvents) {
    const covered = (e.lineId != null && sceneIds.has(num(e.lineId)))
      || scenes.some((s) => {
        const w = sceneWindow(s);
        return w && overlapSec(w, e) >= Math.min(0.6, (e.end - e.start) * 0.5);
      });
    (covered ? lyricCovered : lyricUncovered).push({
      id: e.id, lineId: e.lineId ?? null, start: e.start, end: e.end, label: str(e.label),
    });
  }
  const narrativeEvents = arr(tl.tracks?.narrative_events);
  const narrativeCovered = [];
  const narrativeUncovered = [];
  for (const e of narrativeEvents) {
    const line = num(e.sourceLine);
    const covered = (line > 0 && sceneIds.has(line)) || scenes.some((s) => {
      const w = sceneWindow(s);
      return w && overlapSec(w, e) >= Math.min(0.6, (e.end - e.start) * 0.5);
    });
    (covered ? narrativeCovered : narrativeUncovered).push({ id: e.id, start: e.start, end: e.end, label: str(e.label) });
  }
  const instrumentals = arr(tl.tracks?.music_structure).filter((e) => isInstrumentalLabel(e.label));
  const instrumentalCovered = [];
  const instrumentalUncovered = [];
  for (const e of instrumentals) {
    const hit = scenes.some((s) => {
      const w = sceneWindow(s);
      return w && overlapSec(w, e) >= 0.5;
    });
    (hit ? instrumentalCovered : instrumentalUncovered).push({ id: e.id, start: e.start, end: e.end, label: str(e.label) });
  }
  // EXACT clock coverage: union of windows clipped to [0, duration]. A gap is
  // a gap even when an instrumental or a title calls it "intentional" — that
  // flag is reporting only, never a reason to count unplanned seconds.
  const clock = clockCoverage(scenes, duration, { instrumentals });
  const { firstStart, lastEnd, coveredSeconds: plannedDuration, overlaps: overlapsFound, gaps } = clock;
  const unplannedDuration = round(Math.max(0, duration - plannedDuration));
  const exactCoverage = duration > 0 && withinTol(firstStart, 0) && withinTol(lastEnd, duration)
    && unplannedDuration <= COVERAGE_TOL && overlapsFound.length === 0;
  const bibleIds = {
    characters: new Set(arr(board?.blueprint?.characters).map((c) => str(c.character_id))),
    locations: new Set(arr(board?.blueprint?.locations).map((l) => str(l.location_id))),
    objects: new Set(arr(board?.blueprint?.objects).map((o) => str(o.object_id))),
    creatures: new Set(arr(board?.blueprint?.creatures).map((c) => str(c.creature_id))),
  };
  const continuityWarnings = [];
  if (board?.input?.chainContinuity === true) {
    for (const s of scenes) {
      if (!str(s.continuity_from_previous_scene) && num(s.scene_number, 0) > 1) {
        continuityWarnings.push(`scene ${num(s.scene_number)}: connected board has no continuity_from_previous_scene`);
      }
    }
  }
  for (const s of scenes) {
    for (const c of arr(s.characters)) {
      const id = str(typeof c === "string" ? c : (c.character_id || c.name));
      if (id && !bibleIds.characters.has(id)) continuityWarnings.push(`scene ${num(s.scene_number)}: character "${id}" is not in the Story Bible`);
    }
    const loc = str(s.location && typeof s.location === "object" ? s.location.location_id : s.location);
    if (loc && !bibleIds.locations.has(loc)) continuityWarnings.push(`scene ${num(s.scene_number)}: location "${loc}" is not in the Story Bible`);
    for (const sh of arr(s.shots)) for (const c of arr(sh.characters)) {
      const id = str(typeof c === "string" ? c : (c.character_id || c.name));
      if (id && !bibleIds.characters.has(id)) continuityWarnings.push(`shot ${str(sh.shot_id)}: character "${id}" is not in the Story Bible`);
    }
  }
  const speakerEvents = arr(tl.tracks?.speaker_events);
  const speakersNeedingVisual = speakerEvents.filter((e) => scenes.some((s) => {
    const w = sceneWindow(s);
    return w && overlaps(w, e, 0.05);
  })).map((e) => ({ id: e.id, start: e.start, end: e.end, label: str(e.label), characterId: str(e.characterId) }));
  const endingSegment = lyricEvents.at(-1) || arr(tl.tracks?.original_audio).at(-1) || null;
  const endingTarget = duration || num(endingSegment?.end, 0);
  const endingCovered = endingTarget > 0 ? lastEnd >= endingTarget - Math.max(COVERAGE_TOL, endingTarget * 0.01) : scenes.length > 0;
  const requiredUnits = lyricEvents.length + narrativeEvents.length + instrumentals.length + (endingTarget > 0 ? 1 : 0);
  const coveredUnits = lyricCovered.length + narrativeCovered.length + instrumentalCovered.length + (endingCovered ? 1 : 0);
  const coveragePercent = requiredUnits > 0 ? Math.round((coveredUnits / requiredUnits) * 100) : 0;
  return {
    timingAuthority: tl.source,
    approved: tl.approved,
    available: tl.available,
    totalAudioDuration: round(duration),
    plannedDuration,
    unplannedDuration,
    durationCoveragePercent: duration > 0 ? Math.round((plannedDuration / duration) * 100) : 0,
    coveragePercent,
    firstStart,
    lastEnd,
    exactCoverage,
    complete: exactCoverage && coveragePercent === 100 && !lyricUncovered.length
      && !narrativeUncovered.length && !instrumentalUncovered.length && endingCovered,
    coveredLyricEvents: lyricCovered,
    uncoveredLyricEvents: lyricUncovered,
    coveredNarrativeEvents: narrativeCovered,
    uncoveredNarrativeEvents: narrativeUncovered,
    instrumentalCoverage: {
      total: instrumentals.length, covered: instrumentalCovered.length,
      coveredWindows: instrumentalCovered, uncoveredWindows: instrumentalUncovered,
    },
    speakerEventsNeedingVisual: speakersNeedingVisual,
    sceneCount: scenes.length,
    shotCount: scenes.reduce((n, s) => n + arr(s.shots).length, 0),
    overlaps: overlapsFound,
    gaps,
    intentionalGaps: gaps.filter((g) => g.intentional),
    continuityWarnings: [...new Set(continuityWarnings)],
    endingCovered,
    note: tl.available
      ? "Audit uses the approved 19-track timeline as the timing authority; source timestamps are never modified."
      : "No approved timeline — audited against the board's own story/lyric lines (existing fallback).",
  };
}

// ---------------------------------------------------------------------------
// Pre-approval validation — critical errors vs advisory warnings
// ---------------------------------------------------------------------------

export function validateStoryboardForApproval({ board = {}, timeline = null, audit = null } = {}) {
  const tl = timeline && timeline.tracks ? timeline : normalizeStoryboardTimeline({ board });
  const report = audit || auditStoryboardCoverage({ board, timeline: tl });
  const scenes = arr(board?.scenes);
  const errors = [];
  const warnings = [];
  const pushError = (code, message) => errors.push({ code, message });
  const pushWarning = (code, message) => warnings.push({ code, message });
  const hasError = (code) => errors.some((e) => e.code === code);
  if (!scenes.length) pushError("NO_SCENES", "Nothing to approve — generate scenes first.");
  // Strict clock checks are ONLY meaningful when an approved timeline (a
  // measured audio clock) exists. Story-only boards keep the advisory fallback.
  const instrumentals = arr(tl.tracks?.music_structure).filter((e) => isInstrumentalLabel(e.label));
  const clock = (report.firstStart == null || report.lastEnd == null || !report.gaps || !report.overlaps)
    ? clockCoverage(scenes, tl.durationSec, { instrumentals }) : null;
  const firstSceneStart = num(report.firstStart, clock ? clock.firstStart : 0);
  const lastSceneEnd = num(report.lastEnd, clock ? clock.lastEnd : 0);
  const clockGaps = report.gaps || (clock ? clock.gaps : []);
  const clockOverlaps = report.overlaps || (clock ? clock.overlaps : []);
  if (tl.available) {
    if (!withinTol(firstSceneStart, 0)) {
      pushError("FIRST_SCENE_NOT_AT_ZERO", `First scene starts at ${firstSceneStart}s instead of 0.000s.`);
    }
    if (!withinTol(lastSceneEnd, tl.durationSec)) {
      pushError("LAST_SCENE_NOT_AT_DURATION", `Last scene ends at ${lastSceneEnd}s instead of the approved ${tl.durationSec}s audio clock.`);
    }
    if (!report.endingCovered) pushError("ENDING_UNCOVERED", "The final scene does not reach the intended ending of the audio.");
    if (report.unplannedDuration > COVERAGE_TOL) {
      pushError("INCOMPLETE_AUDIO_COVERAGE", `${report.unplannedDuration}s of the approved audio duration is unplanned.`);
    }
    for (const gap of clockGaps) {
      pushError("UNPLANNED_GAP", `${gap.seconds}s uncovered interval ${gap.from}s–${gap.to}s is not represented by any scene${gap.intentional ? " (flagged intentional, still unplanned)" : ""}.`);
      if (gap.intentional) pushWarning("INTENTIONAL_GAP", `${gap.seconds}s visual gap ${gap.from}s–${gap.to}s is marked intentional — review that this is desired.`);
    }
    for (const overlap of clockOverlaps) {
      pushError("SCENE_OVERLAP", `scene ${overlap.scene} overlaps an earlier scene near ${overlap.start}s.`);
    }
    for (const e of report.uncoveredLyricEvents) {
      pushError("LYRIC_UNCOVERED", `${e.lineId ? `Lyric L${e.lineId}` : `Lyric ${e.id}`} has no scene/shot covering "${str(e.label, 60)}".`);
    }
    for (const e of report.uncoveredNarrativeEvents) {
      pushError("NARRATIVE_UNCOVERED", `Narrative event "${str(e.label, 60)}" is not represented.`);
    }
    for (const e of report.instrumentalCoverage.uncoveredWindows) {
      pushError("INSTRUMENTAL_UNPLANNED", `Instrumental section ${e.start}s–${e.end}s has no visual plan.`);
    }
    // Approved windows must be preserved exactly wherever a scene/shot declares
    // one. A repeated lyric has several approved windows: matching ANY of them
    // is valid, and only exact window + occurrence/segment disambiguation counts.
    const lyricByLine = lyricWindowsByLine(tl);
    for (const s of scenes) {
      const nodes = [s, ...arr(s.shots)];
      for (const node of nodes) {
        const id = num(node?.lyric_line_id ?? node?.parent_line_id, null);
        if (id == null || !(id > 0) || !arr(lyricByLine.get(id)).length) continue;
        const w = shotWindow(node, sceneWindow(s));
        if (!w || approvedLyricMatch(lyricByLine, id, w, node)) continue;
        const first = lyricByLine.get(id)[0];
        pushError("APPROVED_TIMING_CHANGED", `${str(node.shot_id) || `scene ${num(s.scene_number)}`} uses ${w.start}s–${w.end}s but lyric L${id} is approved at ${first.start}s–${first.end}s.`);
      }
    }
    for (const s of scenes) {
      const w = sceneWindow(s);
      const singingHere = instrumentals.some((e) => w && overlaps(w, e, 0.05));
      const spokenInInstrumental = singingHere && [s, ...arr(s.shots)].some((node) => arr(node?.dialogue).some((d) => str(d?.line)));
      const lipInInstrumental = singingHere && arr(s.shots).some((sh) => sh.lip_sync_required === true);
      if (spokenInInstrumental || lipInInstrumental) {
        pushError("SINGING_IN_INSTRUMENTAL", `scene ${num(s.scene_number)} places speech/lip-sync inside an instrumental window.`);
      }
    }
    const speakers = arr(tl.tracks.speaker_events);
    for (const s of scenes) {
      const w = sceneWindow(s);
      const allowed = new Set(speakers.filter((e) => w && overlaps(w, e, 0.05)).map((e) => str(e.characterId || e.label)).filter(Boolean));
      for (const d of [s, ...arr(s.shots)].flatMap((node) => arr(node?.dialogue))) {
        const speaker = str(d?.speaker);
        if (!speaker) continue;
        if (allowed.size && !allowed.has(speaker)) {
          pushError("SPEAKER_MISMATCH", `scene ${num(s.scene_number)} assigns "${speaker}" outside their approved speaker event.`);
        }
        if (!allowed.size) pushWarning("SPEAKER_UNVERIFIED", `scene ${num(s.scene_number)} speaker "${speaker}" has no approved speaker event in this window.`);
      }
    }
  } else {
    pushWarning("NO_APPROVED_TIMELINE", "No approved timeline — timing checks are advisory only; the existing story-only fallback applies.");
  }
  const bible = {
    characters: new Set(arr(board?.blueprint?.characters).map((c) => str(c.character_id))),
    locations: new Set(arr(board?.blueprint?.locations).map((l) => str(l.location_id))),
    objects: new Set(arr(board?.blueprint?.objects).map((o) => str(o.object_id))),
    creatures: new Set(arr(board?.blueprint?.creatures).map((c) => str(c.creature_id))),
  };
  const keyOf = (s) => `${str(s.title).toLowerCase()}|${str(s.action).toLowerCase()}`;
  const seen = new Set();
  const sceneNums = new Set();
  for (const [i, s] of scenes.entries()) {
    const n = num(s.scene_number, i + 1);
    if (sceneNums.has(n)) pushError("DUPLICATE_SCENE_NUMBER", `scene number ${n} appears more than once.`);
    sceneNums.add(n);
    const key = keyOf(s);
    if (seen.has(key)) pushError("DUPLICATE_SCENE", `scene ${n} repeats the title and action of an earlier scene.`);
    seen.add(key);
    const w = sceneWindow(s);
    if (!w) pushError("BAD_SCENE_TIMING", `scene ${n} has no valid start/end window.`);
    else if (tl.available && (w.start < -0.01 || w.end > tl.durationSec + 0.05)) {
      pushError("OUTSIDE_AUDIO_CLOCK", `scene ${n} window is outside the approved audio clock.`);
    }
    for (const c of arr(s.characters)) {
      const id = str(typeof c === "string" ? c : (c.character_id || c.name));
      if (id && !bible.characters.has(id)) pushError("UNRESOLVED_CHARACTER", `scene ${n} character "${id}" does not resolve to a Story Bible id.`);
    }
    const loc = str(s.location && typeof s.location === "object" ? s.location.location_id : s.location);
    if (loc && !bible.locations.has(loc)) pushError("UNRESOLVED_LOCATION", `scene ${n} location "${loc}" does not resolve to a Story Bible id.`);
    for (const o of arr(s.objects)) {
      const id = str(typeof o === "string" ? o : (o.object_id || o.name));
      if (id && !bible.objects.has(id)) pushWarning("UNRESOLVED_OBJECT", `scene ${n} object "${id}" does not resolve to a Story Bible id.`);
    }
    for (const cr of arr(s.creatures)) {
      const id = str(typeof cr === "string" ? cr : (cr.creature_id || cr.name));
      if (id && !bible.creatures.has(id)) pushWarning("UNRESOLVED_CREATURE", `scene ${n} creature "${id}" does not resolve to a Story Bible id.`);
    }
    const shotTotal = arr(s.shots).reduce((sum, sh) => sum + Math.max(0, num(sh.duration_seconds, 0)), 0);
    if (arr(s.shots).length && w && Math.abs(shotTotal - (w.end - w.start)) > 0.25) {
      pushError("SHOT_TIMING_MISMATCH", `scene ${n} shots total ${round(shotTotal)}s, scene is ${round(w.end - w.start)}s.`);
    }
    for (const sh of arr(s.shots)) {
      const parent = str(sh.parent_scene_id || sh.scene_id);
      if (parent && num(parent.replace(/[^\d]/g, "")) !== n && parent !== str(s.scene_id)) {
        pushError("ORPHAN_SHOT", `shot ${str(sh.shot_id)} does not belong to scene ${n}.`);
      }
      const sw = shotWindow(sh, w);
      if (!(num(sh.duration_seconds, 0) > 0) || !sw || (w && (sw.start < w.start - COVERAGE_TOL || sw.end > w.end + COVERAGE_TOL))) {
        pushError("SHOT_TIMING_INVALID", `shot ${str(sh.shot_id)} has a non-positive duration or a window outside scene ${n}.`);
      }
      for (const c of arr(sh.characters)) {
        const id = str(typeof c === "string" ? c : (c.character_id || c.name));
        if (id && !bible.characters.has(id)) pushError("UNRESOLVED_CHARACTER", `shot ${str(sh.shot_id)} character "${id}" does not resolve to a Story Bible id.`);
      }
      for (const cr of arr(sh.creatures)) {
        const id = str(typeof cr === "string" ? cr : (cr.creature_id || cr.name));
        if (id && !bible.creatures.has(id)) pushWarning("UNRESOLVED_CREATURE", `shot ${str(sh.shot_id)} creature "${id}" does not resolve to a Story Bible id.`);
      }
    }
  }
  for (const msg of validateBibleAnatomy(board?.blueprint)) pushError("BROKEN_BODY_PLAN", msg);
  for (const warning of report.continuityWarnings) pushWarning("CONTINUITY", warning);
  if (!tl.available) {
    // Advisory-only story fallback: no approved clock, so gaps/overlaps can
    // never be hard errors here (see NO_APPROVED_TIMELINE above).
    for (const overlap of clockOverlaps) {
      pushWarning("SCENE_OVERLAP", `scene ${overlap.scene} overlaps an earlier scene near ${overlap.start}s.`);
    }
    for (const gap of clockGaps) {
      if (gap.intentional) pushWarning("INTENTIONAL_GAP", `${gap.seconds}s visual gap ${gap.from}s–${gap.to}s is marked intentional — review that this is desired.`);
      else pushWarning("UNPLANNED_GAP", `${gap.seconds}s gap ${gap.from}s–${gap.to}s is not represented by any scene.`);
    }
  }
  const strictCoverageErrors = [
    "FIRST_SCENE_NOT_AT_ZERO", "LAST_SCENE_NOT_AT_DURATION", "UNPLANNED_GAP", "SCENE_OVERLAP",
    "INCOMPLETE_AUDIO_COVERAGE", "ENDING_UNCOVERED", "OUTSIDE_AUDIO_CLOCK",
  ];
  const checks = {
    durationCovered: !tl.available || (report.unplannedDuration <= COVERAGE_TOL && !hasError("INCOMPLETE_AUDIO_COVERAGE")),
    lyricsRepresented: !tl.available || report.uncoveredLyricEvents.length === 0,
    approvedTimestampsPreserved: !hasError("APPROVED_TIMING_CHANGED"),
    instrumentalsHandled: !tl.available || report.instrumentalCoverage.uncoveredWindows.length === 0,
    bibleIdsResolve: !hasError("UNRESOLVED_CHARACTER") && !hasError("UNRESOLVED_LOCATION"),
    bodyPlansValid: !hasError("BROKEN_BODY_PLAN"),
    noDuplicates: !hasError("DUPLICATE_SCENE") && !hasError("DUPLICATE_SCENE_NUMBER"),
    timingsValid: !hasError("BAD_SCENE_TIMING") && !hasError("SHOT_TIMING_MISMATCH")
      && !hasError("SHOT_TIMING_INVALID") && !hasError("OUTSIDE_AUDIO_CLOCK"),
    dialogueAssigned: !hasError("SPEAKER_MISMATCH") && !hasError("SINGING_IN_INSTRUMENTAL"),
    shotsBelongToScenes: !hasError("ORPHAN_SHOT"),
    firstSceneAtZero: !tl.available || !hasError("FIRST_SCENE_NOT_AT_ZERO"),
    lastSceneAtDuration: !tl.available || !hasError("LAST_SCENE_NOT_AT_DURATION"),
    noGaps: !tl.available || !hasError("UNPLANNED_GAP"),
    noOverlaps: !tl.available || !hasError("SCENE_OVERLAP"),
    fullAudioCoverage: !tl.available || (!strictCoverageErrors.some(hasError)
      && !hasError("LYRIC_UNCOVERED") && !hasError("NARRATIVE_UNCOVERED") && !hasError("INSTRUMENTAL_UNPLANNED")),
    endingCovered: !tl.available || report.endingCovered,
  };
  return { canApprove: errors.length === 0, errors, warnings, checks, coverage: report };
}

// ---------------------------------------------------------------------------
// Automatic coverage repair — pure, authority-driven, never mutates its input
// ---------------------------------------------------------------------------

function clonePlain(v) {
  if (v == null) return v;
  if (typeof structuredClone === "function") {
    try { return structuredClone(v); } catch { /* fall through to JSON clone */ }
  }
  return JSON.parse(JSON.stringify(v));
}

const clampClock = (v, duration) => round(Math.max(0, Math.min(duration, num(v, 0))));

/** Priority for merging overlapping authoritative windows (lyrics win). */
const authorityRank = (w) => (w.audio_type === "LYRIC" ? 0 : w.audio_type === "INSTRUMENTAL" ? 1
  : w.audio_type === "NARRATIVE" || w.audio_type === "DIALOGUE" ? 2 : 3);

function unknownSlot(start, end) {
  return {
    start: round(start), end: round(end), audio_type: "unknown", is_instrumental: false,
    segment_id: null, segment_ids: [], lyric_line_id: null, lyric_text: "",
    action: "", label: "", authoritative: false,
  };
}

/**
 * Authoritative windows from an approved Director master, else the caller's
 * timeline tracks. An explicitly supplied timeline is the clock authority for
 * THIS repair, so its windows win over a (possibly different) board master.
 */
function authorityWindows({ board, tl, duration, preferMaster = true }) {
  const master = board?.lyric_timeline?.master;
  const useMaster = preferMaster && master && master.approved && Array.isArray(master.segments);
  const windows = [];
  if (useMaster) {
    for (const s of arr(master.segments)) {
      const rawStart = num(s?.start_seconds, null);
      const rawEnd = num(s?.end_seconds, null);
      if (rawStart == null || rawEnd == null || !(rawEnd > rawStart)) continue;
      const start = clampClock(rawStart, duration);
      const end = clampClock(rawEnd, duration);
      if (!(end > start)) continue;
      const sid = str(s.segment_id) || `segment-${start}`;
      const lineId = num(s.lyric_line_id);
      const lyric = str(s.lyric_text);
      const instrumental = str(s.type) === "instrumental" || isInstrumentalLabel(str(s.type));
      const hasLyric = lineId > 0 && lyric.length > 0;
      const audioType = instrumental ? "INSTRUMENTAL"
        : hasLyric ? "LYRIC"
          : str(s.type) === "dialogue" ? "DIALOGUE"
            : str(s.action) ? "NARRATIVE" : "UNKNOWN";
      windows.push({
        start, end, audio_type: audioType, is_instrumental: instrumental,
        segment_id: sid, segment_ids: [sid],
        lyric_line_id: hasLyric ? lineId : null,
        lyric_text: hasLyric ? lyric : "",
        lyric_start_time: start, lyric_end_time: end,
        occurrence: num(s.occurrence, null), repeat_group: s.repeat_group || null,
        narrative_event_id: str(s.narrative_event_id)
          || (audioType === "NARRATIVE" ? `narrative-${sid}` : null),
        action: str(s.action), label: str(s.action) || lyric || str(s.type),
        speaker: str(s.speaker || s.character_id),
        character_id: str(s.character_id), location: str(s.location), props: clonePlain(arr(s.props)),
        camera: s.camera && typeof s.camera === "object" ? clonePlain(s.camera) : null,
        expression: str(s.expression),
        timing_source: str(s.timing_source) || "approved-master-timeline",
        approved: true,
      });
    }
  } else {
    for (const e of arr(tl.tracks?.lyrics)) {
      const start = clampClock(e.start, duration);
      const end = clampClock(e.end, duration);
      if (!(end > start)) continue;
      windows.push({
        start, end, audio_type: "LYRIC", is_instrumental: false,
        segment_id: str(e.segmentId) || str(e.id) || null,
        segment_ids: [str(e.segmentId || e.id)].filter(Boolean),
        lyric_line_id: num(e.lineId) > 0 ? num(e.lineId) : null,
        lyric_text: str(e.label), lyric_start_time: start, lyric_end_time: end,
        occurrence: num(e.occurrence, null), repeat_group: e.repeatGroup || null,
        narrative_event_id: null, action: "", label: str(e.label),
        timing_source: str(e.timingSource) || "approved-timeline", approved: true,
      });
    }
    for (const e of arr(tl.tracks?.music_structure)) {
      if (!isInstrumentalLabel(e.label)) continue;
      const start = clampClock(e.start, duration);
      const end = clampClock(e.end, duration);
      if (!(end > start)) continue;
      windows.push({
        start, end, audio_type: "INSTRUMENTAL", is_instrumental: true,
        segment_id: str(e.segmentId) || str(e.id) || null,
        segment_ids: [str(e.segmentId || e.id)].filter(Boolean),
        lyric_line_id: null, lyric_text: "", narrative_event_id: null,
        action: "", label: str(e.label) || "instrumental", approved: true,
      });
    }
    for (const e of arr(tl.tracks?.narrative_events)) {
      const start = clampClock(e.start, duration);
      const end = clampClock(e.end, duration);
      if (!(end > start)) continue;
      windows.push({
        start, end, audio_type: "NARRATIVE", is_instrumental: false,
        segment_id: str(e.segmentId) || str(e.id) || null,
        segment_ids: [str(e.segmentId || e.id)].filter(Boolean),
        lyric_line_id: null, lyric_text: "",
        narrative_event_id: str(e.id), action: str(e.label), label: str(e.label), approved: true,
      });
    }
  }
  // Priority-based interval subtraction: merge only same-priority overlaps,
  // then let higher priorities claim clock regions; lower-priority pieces keep
  // their OWN metadata (never an Object.assign that loses the earlier start).
  const byRank = new Map();
  for (const w of windows.filter((w) => w.end > w.start)) {
    const rank = authorityRank(w);
    if (!byRank.has(rank)) byRank.set(rank, []);
    byRank.get(rank).push(w);
  }
  const claimed = [];
  const resolved = [];
  for (const rank of [...byRank.keys()].sort((a, b) => a - b)) {
    const sorted = byRank.get(rank).sort((a, b) => a.start - b.start || a.end - b.end);
    const group = [];
    for (const w of sorted) {
      const prev = group.at(-1);
      // Touching boundaries stay separate: each window keeps its metadata.
      if (prev && w.start < prev.end - COVERAGE_TOL) {
        prev.segment_ids = [...new Set([...arr(prev.segment_ids), ...arr(w.segment_ids)])];
        prev.end = Math.max(prev.end, w.end);
      } else group.push({ ...w, segment_ids: [...new Set(arr(w.segment_ids))] });
    }
    for (const w of group) {
      let pieces = [{ start: w.start, end: w.end }];
      for (const c of claimed) {
        const next = [];
        for (const p of pieces) {
          if (c.end <= p.start + COVERAGE_TOL || c.start >= p.end - COVERAGE_TOL) {
            next.push(p);
            continue;
          }
          if (p.start < c.start - COVERAGE_TOL) next.push({ ...p, end: round(c.start) });
          if (c.end < p.end - COVERAGE_TOL) next.push({ ...p, start: round(c.end) });
        }
        pieces = next;
      }
      for (const p of pieces) if (p.end > p.start) resolved.push({ ...w, start: p.start, end: p.end });
    }
    // Same-rank windows were merged above; only other ranks can subtract them.
    for (const w of group) claimed.push({ start: w.start, end: w.end });
  }
  const merged = resolved.sort((a, b) => a.start - b.start || authorityRank(a) - authorityRank(b) || a.end - b.end);
  const slots = [];
  let cursor = 0;
  for (const w of merged) {
    const start = Math.max(0, round(w.start));
    const end = Math.min(duration, round(w.end));
    if (!(end > start)) continue;
    if (start > cursor + COVERAGE_TOL) slots.push(unknownSlot(cursor, start));
    slots.push({ ...w, start, end });
    cursor = Math.max(cursor, end);
  }
  if (duration > cursor + COVERAGE_TOL) slots.push(unknownSlot(cursor, duration));
  return slots;
}

/** Sorted once so every inserted scene finds its nearest template in O(log n). */
function templateIndex(templates) {
  const existing = templates.filter((p) => p.kind === "existing");
  return {
    prev: existing.slice().sort((a, b) => a.end - b.end),
    next: existing.slice().sort((a, b) => a.start - b.start),
  };
}

function visualTemplate(index, start, end) {
  let lo = 0;
  let hi = index.prev.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (index.prev[mid].end <= start + COVERAGE_TOL) lo = mid + 1;
    else hi = mid;
  }
  const prev = lo > 0 ? index.prev[lo - 1] : null;
  lo = 0;
  hi = index.next.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (index.next[mid].start < end - COVERAGE_TOL) lo = mid + 1;
    else hi = mid;
  }
  const next = lo < index.next.length ? index.next[lo] : null;
  const src = (prev || next)?.scene;
  if (!src) return {};
  const out = {};
  for (const key of [
    "characters", "location", "objects", "style", "visual_style", "art_style", "style_refs",
    "camera", "lighting", "environment", "emotion", "expression", "body_language",
  ]) if (src[key] !== undefined) out[key] = clonePlain(src[key]);
  return out;
}

function retileShots(sceneObj, item, lyricByLine, remaining) {
  const shots = arr(sceneObj.shots);
  if (!shots.length) return;
  const sceneW = sceneWindow(sceneObj) || { start: item.start, end: item.end };
  // An exact approved lyric shot is an anchor — its window is never rewritten,
  // and neither are its siblings' (they belong to the same approved scene).
  const hasApprovedShot = shots.some((sh) => {
    const id = num(sh?.lyric_line_id ?? sh?.parent_line_id, null);
    const sw = shotWindow(sh, sceneW);
    return id != null && id > 0 && sw && Boolean(approvedLyricMatch(lyricByLine, id, sw, sh));
  });
  if (hasApprovedShot) {
    const shotTotal = shots.reduce((sum, sh) => sum + Math.max(0, num(sh.duration_seconds, 0)), 0);
    const span = round(sceneW.end - sceneW.start);
    const windows = shots.map((sh) => shotWindow(sh, sceneW));
    const outside = windows.some((sw) => !sw || !(sw.end > sw.start)
      || sw.start < sceneW.start - COVERAGE_TOL || sw.end > sceneW.end + COVERAGE_TOL);
    const tiled = !outside && windows.length > 0
      && withinTol(windows[0].start, sceneW.start)
      && withinTol(windows.at(-1).end, sceneW.end)
      && windows.slice(1).every((sw, j) => withinTol(sw.start, windows[j].end));
    if (!tiled || Math.abs(shotTotal - span) > 0.25) {
      remaining.push(`SHOT_TIMING_UNRESOLVED: scene ${sceneObj.scene_number} has an approved lyric shot; its shot timing was left unchanged because the existing shots do not tile the scene.`);
    }
    // Keep parent linkage correct after scene renumbering — windows/durations
    // are untouched, but an orphan id would be a false approval blocker.
    for (const sh of shots) {
      sh.parent_scene_id = sceneObj.scene_id;
      sh.scene_number = sceneObj.scene_number;
    }
    sceneObj.shots = shots;
    return;
  }
  const startMs = Math.round(num(item.start, 0) * 1000);
  const endMs = Math.round(num(item.end, 0) * 1000);
  const spanMs = Math.max(0, endMs - startMs);
  const weights = shots.map((sh) => {
    const d = num(sh?.duration_seconds, 0);
    return d > 0 ? d : 1;
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0) || shots.length;
  let cursorMs = startMs;
  for (let i = 0; i < shots.length; i++) {
    const sh = shots[i];
    const later = shots.length - i - 1;
    const availableMs = Math.max(0, endMs - cursorMs);
    // Integer milliseconds only: leave >=1ms for every later shot, so the last
    // shot can never go negative and no shot can pass the scene's end.
    const maxMs = Math.max(0, availableMs - later);
    const idealMs = Math.round((spanMs * weights[i]) / totalWeight);
    const lenMs = later === 0 ? availableMs : Math.min(Math.max(0, idealMs), maxMs);
    const shotEndMs = Math.min(endMs, cursorMs + lenMs);
    sh.duration_seconds = msToSec(shotEndMs - cursorMs);
    sh.start_time = msToSec(cursorMs - startMs);
    sh.end_time = msToSec(shotEndMs - startMs);
    sh.start_seconds = msToSec(cursorMs);
    sh.end_seconds = msToSec(shotEndMs);
    if (sh.song_start_time != null || sh.song_end_time != null || num(sh.lyric_line_id) > 0) {
      sh.song_start_time = msToSec(cursorMs);
      sh.song_end_time = msToSec(shotEndMs);
    }
    sh.parent_scene_id = sceneObj.scene_id;
    sh.scene_number = sceneObj.scene_number;
    if (!item.approved) sh.timing_source = "coverage-repair";
    cursorMs = shotEndMs;
  }
  sceneObj.shots = shots;
}

/**
 * Non-blank generation prompts for a NEW repair scene. They use only the
 * authority's own action/label/segment data plus the nearest real scene's
 * visual template — no invented plot or lyrics. Instrumental/unknown slices
 * get neutral visual-storytelling wording, never sung or spoken content.
 */
function composeCoveragePrompts({ action, label, audioType, lyricText, template = {}, start, end }) {
  const neutral = "quiet visual storytelling carries the story forward";
  const silent = audioType === "INSTRUMENTAL" || audioType === "UNKNOWN";
  const visible = str(action) || (silent ? "" : str(label)) || neutral;
  const nameOf = (v) => str(typeof v === "string" ? v : (v?.character_id || v?.object_id || v?.name));
  const subjects = [
    ...arr(template.characters).map(nameOf),
    ...arr(template.objects).map(nameOf),
    str(template.location),
  ].filter(Boolean);
  const look = [
    str(template.visual_style || template.art_style || template.style),
    str(template.lighting), str(template.environment),
  ].filter(Boolean).join(", ");
  const cam = template.camera && typeof template.camera === "object"
    ? [str(template.camera.shot_type || template.camera.shotType), str(template.camera.angle),
      str(template.camera.movement || template.camera.cameraMovement)].filter(Boolean).join(", ")
    : "";
  const sync = audioType === "LYRIC" && str(lyricText)
    ? ` Source lyric (timing reference only): "${str(lyricText, 160)}".` : "";
  const imagePrompt = [
    subjects.length ? `Subjects: ${subjects.join(", ")}.` : "",
    `Visible action: ${visible}.`,
    look ? `Look: ${look}.` : "",
    `Window ${round(start)}s–${round(end)}s.`,
  ].filter(Boolean).join(" ");
  const videoPrompt = [
    `Animate only the approved action: ${visible}.`,
    cam ? `Camera: ${cam}.` : "",
    audioType === "INSTRUMENTAL" || audioType === "UNKNOWN" ? "Pure visual motion — no vocals, speech or lip-sync." : "",
    `Duration ${round(end - start)}s.`,
    sync,
  ].filter(Boolean).join(" ");
  return { action: visible, imagePrompt, videoPrompt };
}

/**
 * Repair clock coverage WITHOUT touching the approved audio timeline.
 *
 * Authority: an explicit caller `timeline` when supplied, otherwise an
 * approved `board.lyric_timeline.master`, else nothing (no repair attempted).
 * The `audit`
 * argument is accepted for API symmetry but the repair always recomputes from
 * the board + authority so a stale report cannot drive a rewrite.
 *
 * Returns a NEW board, never a mutation of the caller's board.
 */
export function repairStoryboardCoverage({ board = {}, timeline = null, audit = null } = {}) {
  void audit;
  const explicit = timeline && timeline.tracks ? timeline : null;
  const tl = explicit || normalizeStoryboardTimeline({ board });
  const noAuthority = () => ({
    board: clonePlain(board || {}), repairs: [], repaired: false,
    remaining: ["NO_APPROVED_TIMELINE: no authoritative timeline/duration — coverage repair skipped; the story-only fallback stays advisory."],
  });
  const hasAuthority = tl.available === true || (explicit
    && num(explicit.durationSec, 0) > 0
    && (explicit.approved === true || explicit.status === "approved"
      || STORYBOARD_TRACKS.some((t) => arr(explicit.tracks[t]).length > 0)));
  if (!hasAuthority) return noAuthority();
  const master = board?.lyric_timeline?.master;
  // An explicit caller timeline is the authority for BOTH the clock and the
  // windows — never silently replaced by a different board-master duration.
  const duration = round(num(explicit?.durationSec, 0) > 0 ? explicit.durationSec
    : num(master?.duration_seconds, 0) > 0 ? master.duration_seconds
      : num(tl.durationSec, 0));
  if (!(duration > 0)) return noAuthority();

  const repairs = [];
  const remaining = [];
  const slots = authorityWindows({ board, tl, duration, preferMaster: !explicit });
  const lyricByLine = lyricWindowsByLine(tl);

  // Constant-time lyric anchoring: quantize the already-planned scene windows
  // into 20Hz buckets (COVERAGE_TOL = 0.05s) keyed by line id. Neighbouring
  // buckets are checked and the original withinTol test still decides, so no
  // O(n²) rescan of every item for every repeated lyric occurrence.
  const bucket = (v) => Math.round(num(v, 0) * 20);
  const anchorKey = (lineId, sb, eb) => `${lineId}|${sb}|${eb}`;
  const anchorIndex = new Map();
  const addAnchors = (scene) => {
    const win = sceneWindow(scene);
    if (!win) return;
    const sb = bucket(win.start);
    const eb = bucket(win.end);
    for (const id of sceneIdsForLine(scene)) {
      const key = anchorKey(id, sb, eb);
      if (!anchorIndex.has(key)) anchorIndex.set(key, []);
      anchorIndex.get(key).push(scene);
    }
  };
  const isAnchored = (lineId, start, end) => {
    const sb = bucket(start);
    const eb = bucket(end);
    for (let ds = -1; ds <= 1; ds++) for (let de = -1; de <= 1; de++) {
      for (const candidate of arr(anchorIndex.get(anchorKey(lineId, sb + ds, eb + de)))) {
        const win = sceneWindow(candidate);
        if (win && withinTol(win.start, start) && withinTol(win.end, end)) return true;
      }
    }
    return false;
  };

  // Existing windows first; approved anchors outrank unapproved neighbours.
  const items = [];
  const invalidScenes = [];
  for (const [i, s] of arr(board?.scenes).entries()) {
    const w = sceneWindow(s);
    if (!w) { invalidScenes.push({ kind: "invalid", scene: s, index: i }); continue; }
    addAnchors(s);
    const approved = str(s.timing_source) === "approved-master-timeline"
      || sceneIdsForLine(s).some((id) => Boolean(approvedLyricMatch(lyricByLine, id, w, s)));
    items.push({
      kind: "existing", scene: s, index: i, start: w.start, end: w.end,
      priority: approved ? 2 : 1, approved, retimed: false,
    });
  }
  // An approved lyric window with no scene of its own gets an exact new scene
  // rather than moving an existing (unapproved) scene onto it.
  for (const w of slots.filter((s) => s.audio_type === "LYRIC" && num(s.lyric_line_id) > 0)) {
    const lineId = num(w.lyric_line_id);
    if (!isAnchored(lineId, w.start, w.end)) {
      items.push({ kind: "new", meta: w, start: w.start, end: w.end, priority: 2, approved: true, retimed: false });
      repairs.push(`inserted approved lyric window L${lineId} at ${w.start}s–${w.end}s`);
    }
  }

  // Sweep in clock order; trim the later/lower-priority window deterministically.
  items.sort((a, b) => a.start - b.start || b.priority - a.priority
    || (a.index == null ? Number.MAX_SAFE_INTEGER : a.index)
    - (b.index == null ? Number.MAX_SAFE_INTEGER : b.index));
  const placed = [];
  for (const item of items) {
    let { start, end } = item;
    if (start < 0) {
      if (item.approved) remaining.push(`APPROVED_WINDOW_UNRESOLVED: approved scene starts at ${start}s, outside the 0s audio clock.`);
      else { start = 0; item.retimed = true; }
    }
    if (end > duration) {
      if (item.approved) remaining.push(`APPROVED_WINDOW_UNRESOLVED: approved scene ends at ${end}s, beyond the ${duration}s audio clock.`);
      else { end = duration; item.retimed = true; }
    }
    const prev = placed.at(-1);
    if (prev && start < prev.end - COVERAGE_TOL) {
      if (item.priority > prev.priority && !prev.approved) {
        prev.end = round(start);
        prev.retimed = true;
        repairs.push(`trimmed scene ${num(prev.scene?.scene_number, prev.index + 1)} end to ${prev.end}s (approved window wins)`);
      } else if (item.priority < prev.priority || (item.priority === prev.priority && !item.approved)) {
        start = round(prev.end);
        item.retimed = true;
        repairs.push(`trimmed ${item.kind === "new" ? "coverage scene" : `scene ${num(item.scene?.scene_number, item.index + 1)}`} start to ${start}s (overlap)`);
      } else if (item.priority > prev.priority && prev.approved) {
        remaining.push(`APPROVED_OVERLAP_UNRESOLVED: an approved window overlaps another approved window near ${start}s; neither was moved.`);
      } else {
        remaining.push(`APPROVED_OVERLAP_UNRESOLVED: two approved scenes overlap near ${start}s; neither was moved.`);
      }
    }
    item.start = round(start);
    item.end = round(end);
    placed.push(item);
  }

  // Fill every leading/interior/trailing uncovered interval from the slots.
  const orderedValid = placed.filter((p) => p.end > p.start).sort((a, b) => a.start - b.start || a.end - b.end);
  const clockGaps = [];
  let cursor = 0;
  for (const p of orderedValid) {
    if (p.start - cursor > COVERAGE_TOL) clockGaps.push({ from: round(cursor), to: round(p.start) });
    cursor = Math.max(cursor, p.end);
  }
  if (duration - cursor > COVERAGE_TOL) clockGaps.push({ from: round(cursor), to: round(duration) });
  const coverageItems = [];
  let coverageSeq = 0;
  const addCoverage = (start, end, meta) => {
    if (!(end - start > COVERAGE_TOL)) return;
    coverageSeq += 1;
    coverageItems.push({
      kind: "new", meta, start: round(start), end: round(end), priority: 0,
      approved: false, retimed: false, seq: coverageSeq,
    });
    repairs.push(`inserted ${meta.audio_type} coverage scene ${round(start)}s–${round(end)}s${meta.segment_id ? ` (${meta.segment_id})` : ""}`);
  };
  let slotCursor = 0;
  for (const gap of clockGaps) {
    let filled = gap.from;
    while (slotCursor < slots.length && slots[slotCursor].end <= filled + COVERAGE_TOL) slotCursor++;
    // Slots and gaps are both clock-ordered, so one monotonic cursor walks all
    // of them (O(n + m)) instead of rescanning every slot for every gap.
    for (let si = slotCursor; si < slots.length && slots[si].start < gap.to - COVERAGE_TOL; si++) {
      const slot = slots[si];
      const s = Math.max(gap.from, slot.start);
      const e = Math.min(gap.to, slot.end);
      if (e <= filled + COVERAGE_TOL) continue;
      if (s > filled + COVERAGE_TOL) addCoverage(filled, Math.min(s, gap.to), unknownSlot(filled, s));
      const pieceStart = Math.max(filled, s);
      const exactLyric = slot.audio_type === "LYRIC" && withinTol(slot.start, pieceStart) && withinTol(slot.end, e);
      addCoverage(pieceStart, e, exactLyric ? slot : (
        slot.audio_type === "LYRIC" ? { ...unknownSlot(pieceStart, e), action: slot.action, label: slot.label }
          : slot
      ));
      filled = Math.max(filled, e);
    }
    if (gap.to - filled > COVERAGE_TOL) addCoverage(filled, gap.to, unknownSlot(filled, gap.to));
  }
  const finalItems = [...orderedValid, ...coverageItems, ...invalidScenes].sort((a, b) => {
    if (a.kind === "invalid" || b.kind === "invalid") {
      if (a.kind === b.kind) return (a.index || 0) - (b.index || 0);
      return a.kind === "invalid" ? 1 : -1;
    }
    return a.start - b.start || a.end - b.end;
  });
  const templates = templateIndex(orderedValid);
  const total = finalItems.length;
  const scenesOut = finalItems.map((item, i) => {
    const sceneNumber = i + 1;
    const sceneId = `SCN-${String(sceneNumber).padStart(3, "0")}`;
    let out = item.kind === "existing" || item.kind === "invalid" ? clonePlain(item.scene) : null;
    if (item.kind === "invalid") {
      if (!str(out?.scene_id)) out.scene_id = sceneId;
      out.scene_number = sceneNumber;
      out.previous_scene_id = i > 0 ? `SCN-${String(i).padStart(3, "0")}` : null;
      out.next_scene_id = i < total - 1 ? `SCN-${String(i + 2).padStart(3, "0")}` : null;
      for (const sh of arr(out.shots)) sh.parent_scene_id = out.scene_id;
      return out;
    }
    const start = item.start;
    const end = item.end;
    const span = round(end - start);
    const meta = item.meta || null;
    if (out) {
      if (item.retimed && !item.approved) out.timing_source = "coverage-repair";
      // A retimed, unapproved scene can no longer claim an approved lyric
      // line it no longer covers. Clear only that stale AUDIO reference —
      // its own visual content/dialogue is left untouched.
      if (item.retimed && !item.approved) {
        for (const node of [out, ...arr(out.shots)]) {
          const id = num(node?.lyric_line_id ?? node?.parent_line_id, null);
          if (id == null || !(id > 0) || !arr(lyricByLine.get(id)).length) continue;
          const w = node === out ? { start: item.start, end: item.end } : shotWindow(node, { start: item.start, end: item.end });
          if (w && approvedLyricMatch(lyricByLine, id, w, node)) continue;
          delete node.lyric_line_id;
          delete node.parent_line_id;
          if (num(node.line_from) > 0) node.line_from = 0;
          if (num(node.line_to) > 0) node.line_to = 0;
          repairs.push(`cleared stale lyric L${id} reference from retimed scene ${sceneNumber}`);
        }
      }
    } else {
      const template = visualTemplate(templates, start, end);
      const label = str(meta?.label) || str(meta?.action);
      const audioType = str(meta?.audio_type) || "unknown";
      const prompts = composeCoveragePrompts({
        action: meta?.action, label, audioType, lyricText: meta?.lyric_text, template, start, end,
      });
      out = {
        scene_number: sceneNumber, scene_id: sceneId,
        title: `Coverage ${String(sceneNumber).padStart(2, "0")}${label ? ` — ${str(label, 60)}` : ""}`,
        song_start_time: start, song_end_time: end, start_seconds: start, end_seconds: end,
        duration_seconds: span,
        segment_id: meta?.segment_id || null,
        segment_ids: [...arr(meta?.segment_ids)],
        audio_timeline_segment_ids: [...arr(meta?.segment_ids)],
        audio_type: audioType,
        is_instrumental: meta?.is_instrumental === true,
        ...(num(meta?.lyric_line_id) > 0 && audioType === "LYRIC" ? {
          lyric_line_id: num(meta.lyric_line_id), parent_line_id: num(meta.lyric_line_id),
          line_from: num(meta.lyric_line_id), line_to: num(meta.lyric_line_id),
          lyric_text: str(meta.lyric_text),
          lyric_start_time: round(meta.lyric_start_time ?? start),
          lyric_end_time: round(meta.lyric_end_time ?? end),
          ...(num(meta?.occurrence) > 0 ? { occurrence: num(meta.occurrence) } : {}),
        } : { line_from: 0, line_to: 0 }),
        ...(meta?.narrative_event_id ? { narrative_event_id: str(meta.narrative_event_id) } : {}),
        ...template,
        action: prompts.action,
        continuity_from_previous_scene: "", transition_to_next_scene: "",
        dialogue: [], lip_sync_required: false,
        image_prompt: prompts.imagePrompt, video_prompt: prompts.videoPrompt,
        timing_source: item.approved ? "approved-master-timeline" : "coverage-repair",
        shots: [{
          shot_id: `${sceneId}-S01`, shot_number: 1, scene_number: sceneNumber,
          parent_scene_id: sceneId,
          song_start_time: start, song_end_time: end, start_seconds: start, end_seconds: end,
          start_time: 0, end_time: span, duration_seconds: span,
          action: prompts.action,
          image_prompt: prompts.imagePrompt, video_prompt: prompts.videoPrompt,
          characters: clonePlain(arr(template.characters)),
          location: template.location ?? "", objects: clonePlain(arr(template.objects)),
          camera: template.camera ? clonePlain(template.camera) : null,
          dialogue: [], lip_sync_required: false,
          ...(num(meta?.occurrence) > 0 ? { occurrence: num(meta.occurrence) } : {}),
          timing_source: item.approved ? "approved-master-timeline" : "coverage-repair",
        }],
      };
      // Instrumental / unknown intervals never acquire lyric text or vocals.
      if (audioType !== "LYRIC") {
        delete out.lyric_text;
        delete out.lyric_start_time;
        delete out.lyric_end_time;
      }
      if (meta?.speaker) out.speaker = str(meta.speaker);
      if (meta?.expression) out.expression = str(meta.expression);
      if (meta?.camera && !out.camera) out.camera = clonePlain(meta.camera);
    }
    out.scene_number = sceneNumber;
    out.scene_id = sceneId;
    out.previous_scene_id = i > 0 ? `SCN-${String(i).padStart(3, "0")}` : null;
    out.next_scene_id = i < total - 1 ? `SCN-${String(i + 2).padStart(3, "0")}` : null;
    out.song_start_time = start;
    out.song_end_time = end;
    out.start_seconds = start;
    out.end_seconds = end;
    out.duration_seconds = span;
    retileShots(out, item, lyricByLine, remaining);
    return out;
  });
  const repairedBoard = clonePlain(board || {});
  repairedBoard.scenes = scenesOut;
  // An explicitly supplied timeline is treated as the authority for this
  // repair, so validation must audit against the same clock/metadata.
  const validationTimeline = { ...tl, durationSec: duration, available: true, approved: true };
  const finalAudit = auditStoryboardCoverage({ board: repairedBoard, timeline: validationTimeline });
  const gate = validateStoryboardForApproval({ board: repairedBoard, timeline: validationTimeline, audit: finalAudit });
  for (const e of gate.errors) remaining.push(`${e.code}: ${e.message}`);
  return {
    board: repairedBoard,
    repairs,
    repaired: remaining.length === 0,
    remaining,
  };
}

// ---------------------------------------------------------------------------
// AI Director handoff — references + plans, never a copy of the audio/timeline
// ---------------------------------------------------------------------------

/** Read-only workspace snapshot: scene cards + 19-track view + honest audit. */
export function buildStoryboardView({ board = {}, timeline = null, audit = null } = {}) {
  const tl = timeline && timeline.tracks ? timeline : normalizeStoryboardTimeline({ board });
  const report = audit || auditStoryboardCoverage({ board, timeline: tl });
  const handoff = buildDirectorHandoff({ board, timeline: tl, audit: report });
  return {
    schema: "storyboard-view/1",
    board_id: str(board.id),
    status: str(board.status) || "unknown",
    title: str(board.input?.title || board.title),
    sceneCount: arr(board.scenes).length,
    phases: [...STORYBOARD_PHASES],
    timeline: {
      source: tl.source,
      id: tl.id,
      version: tl.version,
      approvedAt: tl.approvedAt,
      durationSec: tl.durationSec,
      approved: tl.approved,
      available: tl.available,
      readOnly: true,
      trackCounts: { ...tl.trackCounts },
      tracks: tl.tracks,
    },
    scenes: handoff.scene_timeline,
    coverage: {
      complete: report.complete,
      coveragePercent: report.coveragePercent,
      durationCoveragePercent: report.durationCoveragePercent,
      totalAudioDuration: report.totalAudioDuration,
      plannedDuration: report.plannedDuration,
      unplannedDuration: report.unplannedDuration,
      firstStart: report.firstStart,
      lastEnd: report.lastEnd,
      exactCoverage: report.exactCoverage,
      sceneCount: report.sceneCount,
      shotCount: report.shotCount,
      uncoveredLyricEvents: report.uncoveredLyricEvents,
      uncoveredNarrativeEvents: report.uncoveredNarrativeEvents,
      instrumentalCoverage: report.instrumentalCoverage,
      gaps: report.gaps,
      overlaps: report.overlaps,
      continuityWarnings: report.continuityWarnings,
      endingCovered: report.endingCovered,
    },
    note: tl.note,
  };
}

export function buildDirectorHandoff({ board = {}, timeline = null, audit = null } = {}) {
  const tl = timeline && timeline.tracks ? timeline : normalizeStoryboardTimeline({ board });
  const report = audit || auditStoryboardCoverage({ board, timeline: tl });
  const scenes = arr(board.scenes);
  return {
    schema: "storyboard-handoff/1",
    source: tl.source,
    timeline_reference: {
      id: tl.id, version: tl.version, approved_at: tl.approvedAt,
      durationSec: tl.durationSec, readOnly: true,
      trackCounts: tl.trackCounts,
    },
    story_bible: {
      logline: str(board.blueprint?.logline),
      characters: arr(board.blueprint?.characters).map((c) => ({ id: str(c.character_id), name: str(c.name), visual_identity_prompt: str(c.visual_identity_prompt) })),
      locations: arr(board.blueprint?.locations).map((l) => ({ id: str(l.location_id), name: str(l.name), visual_identity_prompt: str(l.visual_identity_prompt) })),
      objects: arr(board.blueprint?.objects).map((o) => ({ id: str(o.object_id), name: str(o.name), visual_identity_prompt: str(o.visual_identity_prompt) })),
    },
    scene_timeline: scenes.map((s) => ({
      scene_number: num(s.scene_number), title: str(s.title),
      start: sceneWindow(s)?.start ?? null, end: sceneWindow(s)?.end ?? null,
      duration: num(s.duration_seconds, sceneWindow(s) ? sceneWindow(s).end - sceneWindow(s).start : 0),
      characters: arr(s.characters).map((c) => str(typeof c === "string" ? c : (c.character_id || c.name))),
      location: str(s.location && typeof s.location === "object" ? s.location.location_id : s.location),
      objects: arr(s.objects).map((o) => str(typeof o === "string" ? o : (o.object_id || o.name))),
      action: str(s.action), emotion: str(s.emotion), expression: str(s.expression),
      camera: s.camera && typeof s.camera === "object" ? { ...s.camera } : null,
      lighting: str(s.lighting), environment: str(s.environment),
      source_line_ids: sceneIdsForLine(s),
      audio_timing_references: arr(tl.tracks.lyrics).filter((e) => sceneIdsForLine(s).includes(num(e.lineId)))
        .map((e) => ({ id: e.id, start: e.start, end: e.end })),
      image_prompt: str(s.image_prompt), video_prompt: str(s.video_prompt),
      continuity: {
        from_previous: str(s.continuity_from_previous_scene),
        to_next: str(s.transition_to_next_scene),
        instructions: str(s.visual_continuity_instructions || s.continuity_instructions),
      },
      transition: str(s.transition_to_next_scene),
      timing_source: str(s.timing_source) || null,
      shots: arr(s.shots).map((sh) => ({
        shot_id: str(sh.shot_id), parent_scene: num(s.scene_number),
        start: sceneWindow(sh)?.start ?? null, end: sceneWindow(sh)?.end ?? null,
        shot_type: str(sh.camera?.shot_type), angle: str(sh.camera?.angle), movement: str(sh.camera?.movement),
        characters: arr(sh.characters).map((c) => str(typeof c === "string" ? c : (c.character_id || c.name))),
        action: str(sh.action), expression: str(sh.expression), emotion: str(sh.emotion),
        lighting: str(sh.lighting), environment: str(sh.environment),
        visual_focus: str(sh.visual_focus || sh.visual_focus_character),
        image_prompt: str(sh.image_prompt), video_prompt: str(sh.video_prompt),
        source_line_ids: sceneIdsForLine(sh),
        lip_sync_required: sh.lip_sync_required === true || arr(sh.dialogue).some((d) => str(d?.line)),
        audio_timing_references: arr(tl.tracks.lyrics).filter((e) => sceneIdsForLine(sh).includes(num(e.lineId)))
          .map((e) => ({ id: e.id, start: e.start, end: e.end })),
      })),
    })),
    lip_sync_requirements: arr(tl.tracks.lip_sync).map((e) => ({
      id: e.id, start: e.start, end: e.end, characterId: str(e.characterId || e.label),
    })),
    audio_timing_references: arr(tl.tracks.lyrics).map((e) => ({
      id: e.id, lineId: e.lineId ?? null, start: e.start, end: e.end,
    })),
    coverage_summary: {
      complete: report.complete, coveragePercent: report.coveragePercent,
      totalAudioDuration: report.totalAudioDuration, plannedDuration: report.plannedDuration,
      sceneCount: report.sceneCount, shotCount: report.shotCount,
      continuityWarnings: report.continuityWarnings,
    },
    note: "Additive handoff description only — the existing boardToScenario/AI Director engine is used unchanged; no source timeline data is copied or rewritten.",
  };
}

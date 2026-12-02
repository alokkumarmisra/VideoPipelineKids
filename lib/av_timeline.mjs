// ---------------------------------------------------------------------------
// Synchronized Audio-Visual Timeline engine — Sanskriti KIDS.
//
// Ported from the Sanskriti AI Studio implementation
// (server/services/audio-visual-timeline-service.ts + src/lib/master-clock.ts +
// src/lib/av-segment-numbering.ts). The engine logic is the SAME: the original
// uploaded audio is the ONLY authoritative clock; every event on every track
// stores the same millisecond timestamp, integer sample position and integer
// video frame position derived from that clock; a deterministic plan built from
// REAL audio analysis is optionally enriched by the local LLM (batches, validated
// and merged by stable index); validation, approval gates, the handoff package
// and the export formats behave exactly as authored there.
//
// KIDS adaptation (deliberate, per the module rules):
//  - NO LIP-SYNC ANYWHERE: the Lip-Sync track, the Lip-Sync Planning approval
//    gate, the lip-sync planning task and every lip-sync validation check are
//    removed — the timeline has 18 tracks.
//  - The context is built from a KIDS Director board (`buildAVContext`):
//    WhisperX sections/lyrics/words, the song analysis BPM + beats, the
//    blueprint cast/locations/objects and the board brief.
//  - Pure: no fs / network / db. The LLM calls are INJECTED via `callAi`.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";

/* -------------------------------------------------------------------------- */
/* Track definitions — exact order of the synchronized production plan.        */
/* Track 15 (Lip-Sync) of the reference is intentionally NOT present: the      */
/* Kids studio adds nothing lip-sync related, so the plan has 18 tracks.       */
/* -------------------------------------------------------------------------- */

export const AV_TRACK_BLUEPRINTS = [
  { id: "original_audio", index: 1, name: "Original Audio", color: "#D99B38" },
  { id: "music_structure", index: 2, name: "Music Structure", color: "#8B7BD8" },
  { id: "lyrics", index: 3, name: "Lyrics", color: "#E5AB4D" },
  { id: "word_timings", index: 4, name: "Word Timings", color: "#C9A227" },
  { id: "speaker_events", index: 5, name: "Speaker Events", color: "#5FB8C9" },
  { id: "narrative_events", index: 6, name: "Narrative Events", color: "#7E9BE8" },
  { id: "character_appearances", index: 7, name: "Character Appearances", color: "#4FB286" },
  { id: "character_actions", index: 8, name: "Character Actions", color: "#5FC38C" },
  { id: "emotions", index: 9, name: "Emotions", color: "#E07BA5" },
  { id: "dialogue_performance", index: 10, name: "Dialogue Performance", color: "#63A5E8" },
  { id: "choreography", index: 11, name: "Choreography", color: "#B88BE0" },
  { id: "camera_direction", index: 12, name: "Camera Direction", color: "#A0AEC0" },
  { id: "scene_timeline", index: 13, name: "Scene Timeline", color: "#78C5B0" },
  { id: "shot_timeline", index: 14, name: "Shot Timeline", color: "#6FA8DC" },
  { id: "sound_effects", index: 15, name: "Sound Effects", color: "#9CC47B" },
  { id: "video_assets", index: 16, name: "Video Assets", color: "#8FA3C8" },
  { id: "transitions", index: 17, name: "Transitions", color: "#D8B4E2" },
  { id: "subtitles", index: 18, name: "Subtitles", color: "#B8C4D0" },
];

export const AV_APPROVAL_GATES = [
  { id: "audio_analysis", label: "Audio Analysis" },
  { id: "lyrics_alignment", label: "Lyrics Alignment" },
  { id: "word_timings", label: "Word Timings" },
  { id: "music_structure", label: "Music Structure" },
  { id: "speaker_events", label: "Speaker Events" },
  { id: "narrative_events", label: "Narrative Events" },
  { id: "entities", label: "Characters / Locations / Objects" },
  { id: "actions_emotions", label: "Character Actions and Emotions" },
  { id: "scenes_shots", label: "Scenes and Shots" },
  { id: "camera_direction", label: "Camera Direction" },
  { id: "sound_effects", label: "Sound Effects Planning" },
  { id: "transitions", label: "Transitions" },
  { id: "subtitles", label: "Subtitles" },
  { id: "master_validation", label: "Master Timeline Validation" },
];

export const AV_GENERATION_TASKS = [
  { id: "full_narrative_analysis", name: "Full narrative analysis" },
  { id: "character_extraction", name: "Character extraction" },
  { id: "location_extraction", name: "Location extraction" },
  { id: "object_extraction", name: "Object extraction" },
  { id: "narrative_event_generation", name: "Narrative event generation" },
  { id: "character_action_generation", name: "Character action generation" },
  { id: "emotion_generation", name: "Emotion generation" },
  { id: "scene_generation", name: "Scene generation" },
  { id: "shot_generation", name: "Shot generation" },
  { id: "camera_planning", name: "Camera planning" },
  { id: "sound_effect_planning", name: "Sound effect planning" },
  { id: "transition_planning", name: "Transition planning" },
  { id: "subtitle_generation", name: "Subtitle generation" },
  { id: "timeline_validation", name: "Timeline validation" },
];

/* -------------------------------------------------------------------------- */
/* Master clock (seconds domain) — ported from the reference master-clock.ts   */
/* -------------------------------------------------------------------------- */

export const AV_FRAME_RATE = 30; // KIDS master-clock default frame rate
export const AV_SAMPLE_RATE_HZ = 48000;

export function round3(value) {
  return Number((Number.isFinite(value) ? value : 0).toFixed(3));
}

export function secToFrame(sec, frameRate) {
  const fps = Math.max(1, frameRate || AV_FRAME_RATE);
  return Math.round(sec * fps);
}

export function frameToSec(frame, frameRate) {
  const fps = Math.max(1, frameRate || AV_FRAME_RATE);
  return frame / fps;
}

export function secToSample(sec, sampleRateHz) {
  const rate = Math.max(1, sampleRateHz || AV_SAMPLE_RATE_HZ);
  return Math.round(sec * rate);
}

export function sampleToSec(sample, sampleRateHz) {
  const rate = Math.max(1, sampleRateHz || AV_SAMPLE_RATE_HZ);
  return sample / rate;
}

/** Quantise an arbitrary timestamp to the nearest integer frame boundary. */
export function quantizeSecToFrame(sec, frameRate) {
  return round3(frameToSec(secToFrame(sec, frameRate), frameRate));
}

/** Frame-accurate SMPTE-style timecode HH:MM:SS:FF. */
export function formatFrameTimecode(sec, frameRate) {
  const fps = Math.max(1, Math.round(frameRate || AV_FRAME_RATE));
  const totalFrames = Math.max(0, secToFrame(Math.max(0, sec), fps));
  const frames = totalFrames % fps;
  const totalSeconds = Math.floor(totalFrames / fps);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  return [hours, minutes, seconds, frames].map((v) => String(v).padStart(2, "0")).join(":");
}

export function clockFields(startSec, endSec, clock) {
  return {
    startFrame: secToFrame(startSec, clock.frameRate),
    endFrame: secToFrame(endSec, clock.frameRate),
    startSample: secToSample(startSec, clock.sampleRateHz),
    endSample: secToSample(endSec, clock.sampleRateHz),
  };
}

/**
 * Clamp a time range to the master audio duration and guarantee a positive,
 * frame-quantised duration. Used for every AI-provided timing before persistence.
 */
export function normalizeTimeRangeSec(
  startSec,
  endSec,
  durationSec,
  frameRate,
  minimumSec = 1 / Math.max(1, frameRate || AV_FRAME_RATE)
) {
  const max = Math.max(minimumSec, durationSec);
  const rawStart = Number.isFinite(startSec) ? Math.max(0, startSec) : 0;
  const rawEnd = Number.isFinite(endSec) ? Math.max(rawStart + minimumSec, endSec) : rawStart + minimumSec;
  const start = Math.min(max - minimumSec, quantizeSecToFrame(rawStart, frameRate));
  const end = Math.min(max, quantizeSecToFrame(Math.max(start + minimumSec, rawEnd), frameRate));
  return { startSec: round3(Math.max(0, start)), endSec: round3(Math.max(start + minimumSec, end)) };
}

export function splitRangeEvenly(startSec, endSec, count) {
  const n = Math.max(1, Math.floor(count));
  const spans = [];
  for (let i = 0; i < n; i += 1) {
    spans.push({
      startSec: round3(startSec + ((endSec - startSec) * i) / n),
      endSec: round3(startSec + ((endSec - startSec) * (i + 1)) / n),
    });
  }
  return spans;
}

export function beatsInRange(beatPositionsSec, startSec, endSec) {
  return (beatPositionsSec || []).filter((b) => b >= startSec - 0.001 && b <= endSec + 0.001);
}

/* -------------------------------------------------------------------------- */
/* Human-readable segment numbering (ported from av-segment-numbering.ts)      */
/* -------------------------------------------------------------------------- */

/**
 * Each track is numbered independently: Seg 1, Seg 2 … Seg N from left to
 * right within that row. Numbers stay correct after splits, merges and
 * deletions while never leaking into another track's sequence.
 */
export function buildAVSegmentIndex(timeline) {
  const events = (timeline && timeline.events) || [];
  const byTrack = new Map();
  for (const event of events) {
    const list = byTrack.get(event.trackId) || [];
    list.push(event);
    byTrack.set(event.trackId, list);
  }
  const index = new Map();
  for (const list of byTrack.values()) {
    list.sort((a, b) => (a.startSec !== b.startSec ? a.startSec - b.startSec : String(a.id).localeCompare(String(b.id))));
    list.forEach((event, position) => index.set(event.id, position + 1));
  }
  return index;
}

export function formatAVSegmentNumber(segmentNumber) {
  return segmentNumber && segmentNumber > 0 ? `Seg ${segmentNumber}` : "—";
}

/* -------------------------------------------------------------------------- */
/* Context — builds the reference AnalysisContext from a KIDS Director board   */
/* -------------------------------------------------------------------------- */

const str = (value, fallback = "") => {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
};
const num = (value, fallback = 0) => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const arr = (value) => (Array.isArray(value) ? value : []);
const bool = (value, fallback = false) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true";
  return fallback;
};

function uniqueStableId(prefix, seed) {
  let hash = 2166136261;
  const s = String(seed);
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${prefix}-${(hash >>> 0).toString(36).padStart(7, "0")}`;
}

/** The production adapter the engine reads (ported `Production` shape). */
export function avProductionFromBoard(board) {
  const b = board || {};
  const input = b.input || {};
  const blueprint = b.blueprint || {};
  const songAnalysis = input.songAnalysis || {};
  const measuredSignal = (songAnalysis.measured && songAnalysis.measured.signal) || {};
  const audio =
    (input.whisperxAudio && Object.keys(input.whisperxAudio).length ? input.whisperxAudio : null) ||
    (input.song && Object.keys(input.song).length ? input.song : null) ||
    (input.sourceAudio && Object.keys(input.sourceAudio).length ? input.sourceAudio : null) ||
    null;
  const durationSec = num(audio && audio.durationSeconds, num(input.targetSeconds, 0));
  const aspect = str(input.aspectRatio, "16:9");
  const resolution = aspect === "9:16" ? "720x1280" : aspect === "1:1" ? "960x960" : "1280x720";
  const nameOf = (c) => str(c && (c.name ?? c.character_name ?? c.title), "");
  const cast = arr(blueprint.characters).map((c) => ({
    id: str(c.character_id ?? c.id, uniqueStableId("char", nameOf(c) || JSON.stringify(c).slice(0, 40))),
    name: nameOf(c) || "Unnamed character",
    description: str(c.description ?? c.identity ?? c.visual_identity_prompt ?? c.role, ""),
    referenceImage: str(c.reference_image ?? c.image ?? c.reference ?? "", "") || null,
  }));
  const locations = arr(blueprint.locations).map((l, i) => ({
    id: str(l.location_id ?? l.id, `loc-${i + 1}`),
    name: nameOf(l) || `Location ${i + 1}`,
    description: str(l.description ?? l.environment ?? l.visual_identity_prompt, ""),
    lighting: str(l.lighting, "Cinematic natural light"),
    weather: str(l.weather, "As established by the production brief"),
  }));
  const objects = arr(blueprint.objects).map((o, i) => ({
    id: str(o.object_id ?? o.prop_id ?? o.id, `obj-${i + 1}`),
    name: nameOf(o) || `Object ${i + 1}`,
    description: str(o.description ?? o.visual_identity_prompt, ""),
  }));
  return {
    id: str(b.id, "board"),
    name: str(input.title, "Untitled production"),
    description: str(input.story, ""),
    characters: cast,
    locations,
    objects,
    settings: {
      frameRate: AV_FRAME_RATE,
      sampleRateHz: AV_SAMPLE_RATE_HZ,
      aspectRatio: aspect,
      resolution,
      visualStyle: "Cinematic",
      audioLanguage: str(input.language, "Hindi"),
      subtitleLanguage: "English",
      selectedModels: { videoGeneration: "LTX 2.5 i2v" },
    },
    audioAsset: audio
      ? {
          id: str(audio.file, "audio"),
          originalFilename: str(audio.fileName, str(audio.file, "master audio")),
          durationSec,
          sampleRateHz: AV_SAMPLE_RATE_HZ,
          channels: 2,
          codec: str(audio.file, "").toLowerCase().endsWith(".wav") ? "wav" : "audio",
          integrityValid: true,
          publicUrl: `/api/director/boards/${encodeURIComponent(str(b.id))}/audio-file`,
        }
      : null,
    audioAnalysis: {
      bpm: num(measuredSignal.bpm, 0),
      beatPositionsSec: arr(measuredSignal.beatTimes).map((t) => num(t, 0)).filter((t) => t >= 0),
      emotionArc: [],
      originalLyrics: str(input.story, ""),
      sourceMethod: str((b.lyric_timeline && b.lyric_timeline.source) || songAnalysis.transcript?.status, null) || null,
      transcriptionEngine: str(b.lyric_timeline && b.lyric_timeline.source, "") || null,
    },
    creativeInstructions: str(input.instructions, ""),
    audioVisualTimeline: b.av_timeline || null,
  };
}

/**
 * Builds the engine context (sections / lyrics / words / speakers) from the
 * board's REAL analysis data. Nothing is invented: WhisperX whisper segments
 * carry the real instrumental flags, the lyric timeline lines carry the
 * authoritative lyric text, and their words carry the real word timings.
 */
export function buildAVContext(board) {
  const prod = avProductionFromBoard(board);
  const b = board || {};
  const lt = b.lyric_timeline || null;
  const input = b.input || {};
  const durationSec = num(prod.audioAsset && prod.audioAsset.durationSec, 0);
  const frameRate = AV_FRAME_RATE;
  const sampleRateHz = AV_SAMPLE_RATE_HZ;

  // -- sections: REAL WhisperX segments (real instrumental flags) first, then
  //    the song analysis music segments, then one full-audio section.
  const castName = (id) => {
    const c = prod.characters.find((x) => x.id === id);
    return (c && c.name) || "";
  };
  let sections = [];
  const whisperSegments = arr(lt && lt.whisper && lt.whisper.segments);
  if (whisperSegments.length) {
    sections = whisperSegments
      .map((s, i) => {
        const startSec = num(s.start_seconds, NaN);
        const endSec = num(s.end_seconds, NaN);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return null;
        const isInstrumental = bool(s.instrumental, false);
        const text = str(s.text, "");
        return {
          id: str(s.segment_id, `wx-${i + 1}`),
          type: isInstrumental ? "Instrumental" : "Vocal",
          label: text ? (isInstrumental ? "Instrumental passage" : text.slice(0, 60)) : `Segment ${i + 1}`,
          startSec: round3(startSec),
          endSec: round3(Math.min(endSec, durationSec || endSec)),
          energy: 0.5,
          emotion: "Peaceful",
          isInstrumental,
          vocalStyle: isInstrumental ? "Instrumental" : "Solo singer",
          notes: isInstrumental
            ? "Measured instrumental passage — no vocals, no invented dialogue."
            : "Measured vocal passage.",
        };
      })
      .filter(Boolean);
  } else {
    const songSegments = arr(input.songAnalysis && input.songAnalysis.segments);
    if (songSegments.length) {
      sections = songSegments
        .map((s, i) => {
          const startSec = num(s.start, NaN);
          const endSec = num(s.end, NaN);
          if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return null;
          return {
            id: `song-${i + 1}`,
            type: "Music",
            label: str(s.label, `Section ${i + 1}`),
            startSec: round3(startSec),
            endSec: round3(endSec),
            energy: 0.5,
            emotion: str(s.mood, "Peaceful"),
            isInstrumental: false,
            vocalStyle: "Song section",
            notes: str(s.mood, ""),
          };
        })
        .filter(Boolean);
    }
  }

  // -- lyrics: the lyric timeline lines are the AUTHORITATIVE text. Only lines
  //    with a real measured/estimated window can sit on the master clock.
  const masterSegments = arr(lt && lt.master && lt.master.segments);
  const characterForLine = new Map();
  for (const seg of masterSegments) {
    const lineId = num(seg.lyric_line_id, NaN);
    if (!Number.isFinite(lineId)) continue;
    const key = `${lineId}:${num(seg.occurrence, 0)}`;
    if (!characterForLine.has(key)) characterForLine.set(key, str(seg.character_id, ""));
  }
  const lines = arr(lt && lt.lines);
  const timedLines = [];
  let untimedLines = 0;
  for (const line of lines) {
    const startSec = num(line.start_seconds, NaN);
    const endSec = num(line.end_seconds, NaN);
    const text = str(line.lyric_text, "");
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec || !text) {
      if (text) untimedLines += 1;
      continue;
    }
    const lineId = num(line.line_id, 0);
    const occurrence = num(line.occurrence, 0);
    const characterId = characterForLine.get(`${lineId}:${occurrence}`) || characterForLine.get(`${lineId}:0`) || "";
    timedLines.push({
      id: `line-${lineId}-${occurrence || 1}`,
      originalText: text,
      startSec: round3(startSec),
      endSec: round3(Math.min(endSec, durationSec || endSec)),
      speakerLabel: characterId,
      sectionType: "",
      singingStyle: "Lyric line",
      lineIndex: lineId,
      hasDiscrepancy: false,
      confidence: num(line.confidence, 0.9),
      estimated: str(line.timing, "estimated") === "estimated",
    });
  }

  // -- speakers: derived from the cast the lyric lines are assigned to.
  const speakerIds = [...new Set(timedLines.map((l) => l.speakerLabel).filter(Boolean))];
  const speakers = speakerIds.map((id) => ({
    id,
    label: id,
    characterId: id,
    characterName: castName(id) || id,
    voiceIdentity: "",
    performanceType: "Singing",
    visibleOnScreen: true,
  }));

  // -- words: the real WhisperX word timings, flattened over the timed lines.
  const words = [];
  for (const line of lines) {
    const lineId = num(line.line_id, 0);
    const occurrence = num(line.occurrence, 0);
    const parent = timedLines.find((l) => l.id === `line-${lineId}-${occurrence || 1}`);
    if (!parent) continue;
    arr(line.words).forEach((w, wi) => {
      const ws = num(w.start_seconds, NaN);
      const we = num(w.end_seconds, NaN);
      const text = str(w.word, "");
      if (!Number.isFinite(ws) || !Number.isFinite(we) || we <= ws || !text) return;
      words.push({
        id: `word-${lineId}-${occurrence || 1}-${wi}`,
        word: text,
        startSec: round3(ws),
        endSec: round3(we),
        confidence: num(w.confidence, 0.9),
        estimated: str(w.timing, "measured") !== "measured",
        discrepancy: false,
        speakerLabel: parent.speakerLabel,
      });
    });
  }

  const analysis = prod.audioAnalysis;
  const ctx = {
    durationSec,
    frameRate,
    sampleRateHz,
    channels: 2,
    bpm: num(analysis.bpm, 0),
    beatPositionsSec: arr(analysis.beatPositionsSec),
    sections,
    lyrics: timedLines,
    words,
    speakers,
    untimedLyricLines: untimedLines,
    characters: prod.characters,
    visualStyle: prod.settings.visualStyle,
    aspectRatio: prod.settings.aspectRatio,
    language: prod.settings.audioLanguage,
    subtitleLanguage: prod.settings.subtitleLanguage,
    creativeInstructions: prod.creativeInstructions,
  };
  if (!sections.length && durationSec > 0) {
    ctx.sections = [{
      id: "section-derived-full-audio",
      type: "Instrumental",
      label: "Full Audio",
      startSec: 0,
      endSec: round3(durationSec),
      energy: 0.5,
      emotion: "Peaceful",
      isInstrumental: timedLines.length === 0,
      vocalStyle: timedLines.length ? "Solo singer" : "Instrumental",
      notes: "Single section derived from the analyzed master audio duration.",
    }];
  }
  return { production: prod, context: ctx };
}

function compactContext(ctx) {
  return {
    durationSec: ctx.durationSec,
    frameRate: ctx.frameRate,
    bpm: ctx.bpm,
    beatCount: ctx.beatPositionsSec.length,
    sections: ctx.sections,
    lyrics: ctx.lyrics.slice(0, 240),
    wordCount: ctx.words.length,
    speakers: ctx.speakers,
    characters: ctx.characters.map((c) => ({ id: c.id, name: c.name, description: c.description.slice(0, 300) })),
    visualStyle: ctx.visualStyle,
    aspectRatio: ctx.aspectRatio,
    language: ctx.language,
    creativeInstructions: ctx.creativeInstructions.slice(0, 1200),
  };
}

function lyricsIn(ctx, startSec, endSec) {
  return ctx.lyrics.filter((l) => l.endSec > startSec + 0.001 && l.startSec < endSec - 0.001);
}

function speakerFor(ctx, label) {
  return ctx.speakers.find((s) => s.label === label) || ctx.speakers[0] || null;
}

function characterLabel(ctx, label) {
  const mapped = speakerFor(ctx, label);
  if (mapped) return mapped.characterName || mapped.label;
  const clean = (label || "").replace(/^SPEAKER[_\s]*/i, "").trim();
  if (clean) return clean;
  return (ctx.characters[0] && ctx.characters[0].name) || "On-screen performer";
}

/** Snap a boundary to the closest detected beat when it is close enough. */
function snapToBeat(ctx, value) {
  if (!ctx.beatPositionsSec.length) return round3(value);
  let closest = value;
  let best = Infinity;
  for (const beat of ctx.beatPositionsSec) {
    const delta = Math.abs(beat - value);
    if (delta < best && delta <= 0.4) {
      best = delta;
      closest = beat;
    }
  }
  return round3(closest);
}

function planShotTimes(ctx, section) {
  const duration = section.endSec - section.startSec;
  const target = duration <= 5 ? 1 : Math.max(1, Math.round(duration / 4));
  const spans = splitRangeEvenly(section.startSec, section.endSec, target);
  if (!ctx.beatPositionsSec.length || spans.length < 2) return spans;
  const minimum = 1 / Math.max(1, ctx.frameRate);
  const clampSpan = (span, proposedStart, proposedEnd) => {
    const start = Math.max(span.startSec, Math.min(span.endSec - minimum, proposedStart));
    const end = Math.min(span.endSec, Math.max(start + minimum, proposedEnd));
    return { startSec: round3(start), endSec: round3(end) };
  };
  return spans.map((span, i) => {
    if (i === 0) return clampSpan(span, span.startSec, snapToBeat(ctx, span.endSec));
    if (i === spans.length - 1) return clampSpan(span, snapToBeat(ctx, span.startSec), span.endSec);
    return clampSpan(span, snapToBeat(ctx, span.startSec), snapToBeat(ctx, span.endSec));
  });
}

/* -------------------------------------------------------------------------- */
/* Deterministic derivation from REAL analysis data (no invented timestamps)   */
/* -------------------------------------------------------------------------- */

export function deterministicPlan(ctx, production) {
  const sections = ctx.sections.length
    ? ctx.sections
    : [{
        id: "section-derived-full-audio",
        type: "Instrumental",
        label: "Full Audio",
        startSec: 0,
        endSec: ctx.durationSec,
        energy: 0.5,
        emotion: "Peaceful",
        isInstrumental: ctx.lyrics.length === 0,
        vocalStyle: ctx.lyrics.length ? "Solo singer" : "Instrumental",
        notes: "Single section derived from the analyzed master audio duration.",
      }];

  const location = production.locations[0] || null;
  const locationName =
    (location && location.name) ||
    (production.description || production.name || "story world").slice(0, 90);
  const locationDescription = (location && location.description) || production.description || production.name;
  const lighting = (location && location.lighting) || "Cinematic natural light";
  const weather = (location && location.weather) || "As established by the production brief";
  const objectNames = production.objects.map((o) => o.name).filter(Boolean);

  const characterNames = Array.from(
    new Set([
      ...production.characters.map((c) => c.name),
      ...ctx.speakers.map((s) => s.characterName || s.label),
      ...ctx.lyrics.map((l) => characterLabel(ctx, l.speakerLabel)),
    ])
  ).filter(Boolean);

  const narrativeEvents = sections.map((sec, i) => {
    const localLyrics = lyricsIn(ctx, sec.startSec, sec.endSec);
    const text = localLyrics.map((l) => l.originalText).join(" / ");
    const chars = Array.from(new Set(localLyrics.map((l) => characterLabel(ctx, l.speakerLabel))));
    const visualPurpose = sec.isInstrumental
      ? `Instrumental visual storytelling: ${sec.notes || sec.label} — environmental movement, character reaction and spatial progression carry the narrative without invented dialogue.`
      : `Visualize the story beat expressed by ${text || sec.label}; ${sec.notes || "let performance and blocking communicate the emotion"}.`;
    return {
      sectionIndex: i,
      description: sec.isInstrumental
        ? `Instrumental ${String(sec.type).toLowerCase()} — ${sec.label}`
        : `Narrative beat: ${text || sec.label}`,
      characters: chars.length ? chars : characterNames,
      location: locationName,
      objects: objectNames,
      emotionalContext: sec.emotion,
      visualInstructions: visualPurpose,
      associatedLyricIds: localLyrics.map((l) => l.id),
    };
  });

  const scenes = sections.map((sec, i) => ({
    sectionIndex: i,
    title: `${sec.type} — ${sec.label}`,
    location: locationName,
    characters: Array.from(new Set(lyricsIn(ctx, sec.startSec, sec.endSec).map((l) => characterLabel(ctx, l.speakerLabel)))),
    objects: objectNames,
    environment: locationDescription,
    lighting,
    weather,
    purpose: narrativeEvents[i]?.visualInstructions || sec.notes,
  }));

  const cameraTypes = ["Establishing shot", "Wide", "Medium close-up", "Tracking shot", "Close-up", "Two-shot"];
  const cameraMoves = ["Push-in", "Static", "Tracking", "Pull-out", "Pan"];

  const shots = [];
  sections.forEach((sec, secIdx) => {
    const spans = planShotTimes(ctx, sec);
    spans.forEach((span, spanIdx) => {
      const localLyrics = lyricsIn(ctx, span.startSec, span.endSec);
      const localWords = ctx.words.filter((w) => w.endSec > span.startSec && w.startSec < span.endSec);
      const shotChars = Array.from(new Set(localLyrics.map((l) => characterLabel(ctx, l.speakerLabel))));
      const activeChars = shotChars.length ? shotChars : characterNames;
      const primary = activeChars[0] || "On-screen subject";
      const isInstrumental = sec.isInstrumental && localLyrics.length === 0;
      const cameraType = isInstrumental
        ? secIdx === 0 && spanIdx === 0
          ? "Establishing shot"
          : "Tracking shot"
        : cameraTypes[(secIdx + spanIdx + 2) % cameraTypes.length];
      const cameraMove = isInstrumental
        ? cameraMoves[(secIdx + spanIdx) % cameraMoves.length]
        : cameraMoves[(secIdx + spanIdx + 1) % cameraMoves.length];
      const lyricText = localLyrics.map((l) => l.originalText).join(" / ");
      const visualDescription = isInstrumental
        ? `${sec.notes || sec.label} — environmental motion and ${primary || "character"} reaction advance the story during the instrumental passage.`
        : `${primary} performs the story beat ${lyricText ? `“${lyricText}”` : `of ${sec.label}`} in ${locationName}.`;

      const dialogue = isInstrumental
        ? []
        : localLyrics.map((line) => {
            const spk = speakerFor(ctx, line.speakerLabel);
            const overlapStart = Math.max(span.startSec, line.startSec);
            const overlapEnd = Math.min(span.endSec, line.endSec);
            return {
              speaker: spk?.label || line.speakerLabel,
              character: spk?.characterName || characterLabel(ctx, line.speakerLabel),
              text: line.originalText,
              startSec: round3(overlapStart),
              endSec: round3(Math.max(overlapStart + 0.2, overlapEnd)),
              vocalDelivery: spk?.voiceIdentity || sec.vocalStyle,
              type: spk?.performanceType || sec.vocalStyle,
              pace: localWords.length ? `${localWords.length} timed word anchors` : "Paced to lyric phrasing",
              intensity: sec.energy > 0.7 ? "High" : sec.energy > 0.4 ? "Moderate" : "Subtle",
              expression: sec.emotion,
            };
          });

      const actionVerb = isInstrumental
        ? secIdx === 0
          ? "Observing the environment"
          : "Moving through the space"
        : sec.energy > 0.75
          ? "Reacting with heightened emotion"
          : "Performing the lyric with focused expression";
      const emotion = sec.emotion;

      const shot = {
        sceneIndex: secIdx,
        sectionIndex: secIdx,
        startSec: span.startSec,
        endSec: span.endSec,
        title: `${sec.label} ${spanIdx + 1}`,
        visualDescription,
        shotType: cameraType,
        cameraMovement: cameraMove,
        framing: `Frame ${primary} within ${locationName}, ${ctx.aspectRatio} safe framing`,
        composition: `${primary} placed on the narrative axis with ${locationName} depth layers`,
        focusSubject: primary,
        cameraInstructions: `${cameraType} with ${cameraMove}; ${isInstrumental ? "environment-led motion" : `follow ${primary}'s performance`}`,
        lighting,
        actions: [
          {
            character: primary,
            action: actionVerb,
            bodyMovement: isInstrumental ? "Purposeful spatial movement" : "Gesture synchronized to lyric phrasing",
            facialMovement: `${emotion} expression with natural micro-movement`,
            position: locationName,
            direction: "Screen direction consistent with adjacent shots",
          },
        ],
        emotions: [
          {
            character: primary,
            emotion,
            intensity: Number(Math.min(1, Math.max(0.25, sec.energy)).toFixed(2)),
            facialExpression: `${emotion} facial expression`,
            bodyLanguage: `${emotion} posture and gesture`,
          },
        ],
        choreography: isInstrumental
          ? [{
              character: primary,
              movement: "Environmental movement and reaction beats",
              direction: "Follows the established screen direction",
              speed: sec.energy > 0.7 ? "Measured-brisk" : "Slow",
              bodyPositioning: "Maintains character reference proportions",
              spatialRelationship: `Within ${locationName}`,
              interaction: "Interacts with the environment, not with invented dialogue",
            }]
          : [],
        dialogue,
        imagePrompt: `${cameraType} cinematic frame of ${visualDescription} ${locationDescription}. ${ctx.visualStyle}, ${ctx.aspectRatio}, ${lighting}.`,
        videoPrompt: `${cameraMove} camera in ${locationName}: ${visualDescription}. Synced to ${String(sec.type).toLowerCase()} audio section, ${ctx.frameRate}fps.`,
        negativePrompt: `text overlay, subtitles, watermark, identity drift, ${isInstrumental ? "open mouth, invented speech" : "distorted face"}`,
        transition: spanIdx === 0 && secIdx > 0 ? "Crossfade" : "Cut",
      };
      shots.push(shot);
    });
  });

  const sfx = shots.map((shot, i) => {
    const sec = sections[shot.sectionIndex];
    const env = (locationDescription || "").toLowerCase();
    let effect = "Subtle environmental ambience";
    if (/water|river|sea|rain/.test(env)) effect = "Water ambience";
    else if (/forest|garden|tree|jungle/.test(env)) effect = "Forest ambience with birds and leaves";
    else if (/wind|mountain|sky|field/.test(env)) effect = "Soft wind ambience";
    if (sec?.isInstrumental) effect = `${effect} — instrumental section environmental layer`;
    return {
      shotIndex: i,
      description: effect,
      volume: sec?.energy > 0.7 ? "-22 dB" : "-28 dB",
      fadeInSec: Math.min(0.8, (shot.endSec - shot.startSec) / 4),
      fadeOutSec: Math.min(0.8, (shot.endSec - shot.startSec) / 4),
    };
  });

  const transitions = [];
  for (let i = 0; i < shots.length - 1; i += 1) {
    if (shots[i].sectionIndex !== shots[i + 1].sectionIndex || shots[i + 1].transition !== "Cut") {
      transitions.push({
        sourceShotIndex: i,
        destinationShotIndex: i + 1,
        type: shots[i + 1].transition === "Cut" ? "Crossfade" : shots[i + 1].transition,
        parameters: `Aligned to section boundary at ${formatFrameTimecode(shots[i].endSec, ctx.frameRate)}`,
      });
    }
  }

  const subtitles = ctx.lyrics.map((line) => ({
    lyricId: line.id,
    language: ctx.subtitleLanguage,
    styling: "High-contrast sans-serif, bottom safe area, max 2 lines",
    position: "Bottom center",
  }));

  const orderedSections = sections.map((s, i) => `${s.type}: ${s.label} (${s.startSec.toFixed(2)}–${s.endSec.toFixed(2)}s)`);
  const story = {
    summary:
      production.description?.slice(0, 800) ||
      `${production.name} — a ${String(ctx.visualStyle).toLowerCase()} story built from the analyzed master audio: ${orderedSections.join("; ")}.`,
    progression: sections.map((s) => s.label || s.type).join(" → "),
    beginning: narrativeEvents[0]?.visualInstructions || sections[0]?.notes || "",
    middle: narrativeEvents.slice(1, -1).map((e) => e.description).join(" "),
    climax: narrativeEvents[narrativeEvents.length - 2]?.visualInstructions || "",
    ending: narrativeEvents[narrativeEvents.length - 1]?.visualInstructions || "",
    emotionalArc: "",
    characterRelationships: [],
  };

  return { story, narrativeEvents, scenes, shots, sfx, transitions, subtitles, relationships: [] };
}

/* -------------------------------------------------------------------------- */
/* AI Director tasks — structured JSON, validated and merged by stable index.  */
/* -------------------------------------------------------------------------- */

export const AI_SYSTEM = `You are the AI DIRECTOR of Sanskriti AI Studio — the synchronized audio-visual timeline stage.
You analyze the COMPLETE song/story holistically. Never translate individual words into unrelated images.
You receive only REAL audio analysis data; never invent lyrics, dialogue, BPM, timestamps or audio events.
Instrumental sections MUST have no invented lyrics and no dialogue; give them a purposeful visual storytelling action instead.
Respond with strictly valid JSON only. Keep every string concise and production-useful.`;

function mergeStory(base, raw) {
  if (!raw || typeof raw !== "object") return base;
  const r = raw;
  const relationshipStrings = arr(r.characterRelationships)
    .map((v) => str(typeof v === "object" ? v.description : v))
    .filter(Boolean);
  return {
    summary: str(r.summary) || base.summary,
    progression: str(r.progression) || base.progression,
    beginning: str(r.beginning) || base.beginning,
    middle: str(r.middle) || base.middle,
    climax: str(r.climax) || base.climax,
    ending: str(r.ending) || base.ending,
    emotionalArc: str(r.emotionalArc) || base.emotionalArc,
    characterRelationships: relationshipStrings.length ? relationshipStrings : base.characterRelationships,
  };
}

export function mergeEntitiesFromAi(raw, ctx, production) {
  const existingCharacters = production.characters.map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    source: "existing",
    attributes: { description: c.description },
    referenceRequirement: c.referenceImage ? "Reference available — preserve identity lock" : "Reference image required",
    approved: false,
  }));
  const existingLocations = production.locations.map((l) => ({
    id: l.id,
    name: l.name,
    description: l.description,
    source: "existing",
    attributes: { lighting: l.lighting, weather: l.weather },
    referenceRequirement: "Location reference required",
    approved: false,
  }));
  const existingObjects = production.objects.map((o) => ({
    id: o.id,
    name: o.name,
    description: o.description || "",
    source: "existing",
    attributes: { ...o },
    referenceRequirement: "Object reference when prominent",
    approved: false,
  }));

  const r = raw && typeof raw === "object" ? raw : {};
  const convert = (items, kind, fallback) => {
    const mapped = arr(items)
      .map((item) => {
        const o = item && typeof item === "object" ? item : {};
        const name = str(o.name);
        if (!name) return null;
        const match = fallback.find((e) => e.name.toLowerCase() === name.toLowerCase());
        return {
          id: match?.id ?? uniqueStableId(kind, `${production.id}:${name}`),
          name,
          description: str(o.description) || match?.description || "",
          source: match ? "existing" : "ai_proposed",
          attributes: { ...((o.attributes && typeof o.attributes === "object") ? o.attributes : {}), ...o },
          referenceRequirement:
            str(o.referenceRequirement) ||
            (kind === "char"
              ? "Reference sheet required for identity consistency"
              : kind === "loc"
                ? "Location plate required"
                : "Object reference when prominent"),
          approved: match?.approved ?? false,
        };
      })
      .filter(Boolean);
    // Existing locked/approved entities are never discarded by an AI proposal.
    const preserved = fallback.filter((e) => e.approved && !mapped.some((m) => m.id === e.id));
    return [...mapped, ...preserved];
  };

  const characters = convert(r.characters, "char", existingCharacters);
  const locations = convert(r.locations, "loc", existingLocations);
  const objects = convert(r.objects, "obj", existingObjects);

  // Guarantee every audible speaker has a persistent character entity.
  for (const speaker of ctx.speakers) {
    const name = speaker.characterName || speaker.label;
    if (!characters.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      characters.push({
        id: speaker.characterId || uniqueStableId("char", `${production.id}:${name}`),
        name,
        description: speaker.voiceIdentity || `Vocal identity ${speaker.label}`,
        source: "derived",
        attributes: { speakerId: speaker.id },
        referenceRequirement: "Reference image required — visible vocal performer",
        approved: false,
      });
    }
  }
  return { characters, locations, objects };
}

function mergeNarrative(base, raw, ctx) {
  const items = arr(raw);
  if (!items.length) return;
  items.forEach((item, i) => {
    const o = item && typeof item === "object" ? item : {};
    const sectionIndex = Math.min(base.narrativeEvents.length - 1, Math.max(0, num(o.sectionIndex, i)));
    const target = base.narrativeEvents[sectionIndex];
    if (!target) return;
    target.description = str(o.description) || target.description;
    target.visualInstructions = str(o.visualInstructions || o.visualStorytelling) || target.visualInstructions;
    target.emotionalContext = str(o.emotionalContext || o.emotion) || target.emotionalContext;
    const chars = arr(o.characters).map((v) => str(typeof v === "object" ? v.name : v)).filter(Boolean);
    if (chars.length) target.characters = chars;
    const objs = arr(o.objects).map((v) => str(typeof v === "object" ? v.name : v)).filter(Boolean);
    if (objs.length) target.objects = objs;
    target.location = str(o.location) || target.location;
    const lyricIds = arr(o.associatedLyricIds).map((v) => str(v)).filter(Boolean);
    if (lyricIds.length) target.associatedLyricIds = lyricIds;
    const localLyrics = lyricsIn(ctx, ctx.sections[sectionIndex]?.startSec ?? 0, ctx.sections[sectionIndex]?.endSec ?? 0);
    if (!lyricIds.length && localLyrics.length) target.associatedLyricIds = localLyrics.map((l) => l.id);
  });
}

function mergeScenesAndShots(base, rawScenes, rawShots, ctx, explicitShotIndex) {
  arr(rawScenes).forEach((item, i) => {
    const o = item && typeof item === "object" ? item : {};
    const idx = Math.min(base.scenes.length - 1, Math.max(0, num(o.sectionIndex, i)));
    const target = base.scenes[idx];
    if (!target) return;
    target.title = str(o.title) || target.title;
    target.purpose = str(o.narrativePurpose || o.purpose) || target.purpose;
    target.environment = str(o.environment) || target.environment;
    target.lighting = str(o.lighting) || target.lighting;
    target.weather = str(o.weather) || target.weather;
    target.location = str(o.location) || target.location;
  });

  arr(rawShots).forEach((item, i) => {
    const o = item && typeof item === "object" ? item : {};
    const target = base.shots[explicitShotIndex ?? i];
    if (!target) return;
    target.title = str(o.title) || target.title;
    target.visualDescription = str(o.visualDescription) || target.visualDescription;
    target.shotType = str(o.shotType) || target.shotType;
    target.cameraMovement = str(o.cameraMovement) || target.cameraMovement;
    target.framing = str(o.framing) || target.framing;
    target.composition = str(o.composition) || target.composition;
    target.focusSubject = str(o.focusSubject) || target.focusSubject;
    target.cameraInstructions = str(o.cameraInstructions) || target.cameraInstructions;
    target.imagePrompt = str(o.imagePrompt) || target.imagePrompt;
    target.videoPrompt = str(o.videoPrompt) || target.videoPrompt;
    target.negativePrompt = str(o.negativePrompt) || target.negativePrompt;
    target.transition = str(o.transition) || target.transition;
    // Timing stays bound to the master clock section(s). AI may only clamp
    // inside the shot's section.
    const section = ctx.sections[target.sectionIndex];
    if (section) {
      const proposedStart = num(o.startSec, target.startSec);
      const proposedEnd = num(o.endSec, target.endSec);
      const normalized = normalizeTimeRangeSec(proposedStart, proposedEnd, section.endSec, ctx.frameRate);
      const clampedStart = Math.max(section.startSec, normalized.startSec);
      const clampedEnd = Math.min(section.endSec, normalized.endSec);
      if (clampedEnd - clampedStart >= 1 / ctx.frameRate) {
        target.startSec = round3(clampedStart);
        target.endSec = round3(clampedEnd);
      }
    }
    const actions = arr(o.actions)
      .map((a) => {
        const v = a && typeof a === "object" ? a : {};
        return {
          character: str(v.character) || target.focusSubject,
          action: str(v.action),
          bodyMovement: str(v.bodyMovement),
          facialMovement: str(v.facialMovement),
          position: str(v.position),
          direction: str(v.direction),
        };
      })
      .filter((a) => a.action);
    if (actions.length) target.actions = actions;
    const emotions = arr(o.emotions)
      .map((e) => {
        const v = e && typeof e === "object" ? e : {};
        return {
          character: str(v.character) || target.focusSubject,
          emotion: str(v.emotion) || "Peaceful",
          intensity: Math.min(1, Math.max(0, num(v.intensity, 0.5))),
          facialExpression: str(v.facialExpression),
          bodyLanguage: str(v.bodyLanguage),
        };
      })
      .filter((e) => e.emotion);
    if (emotions.length) target.emotions = emotions;
    const choreo = arr(o.choreography)
      .map((c) => {
        const v = c && typeof c === "object" ? c : {};
        return {
          character: str(v.character) || target.focusSubject,
          movement: str(v.movement),
          direction: str(v.direction),
          speed: str(v.speed),
          bodyPositioning: str(v.bodyPositioning),
          spatialRelationship: str(v.spatialRelationship),
          interaction: str(v.interaction),
        };
      })
      .filter((c) => c.movement);
    if (choreo.length) target.choreography = choreo;
    // Dialogue is ONLY allowed when the real analysis has vocal lyrics in this
    // shot, and the text ALWAYS comes from the authoritative lyric lines.
    const localLyrics = lyricsIn(ctx, target.startSec, target.endSec);
    if (localLyrics.length) {
      const dialogue = arr(o.dialogue).map((d, di) => {
        const v = d && typeof d === "object" ? d : {};
        const lyric = localLyrics[Math.min(di, localLyrics.length - 1)];
        return {
          speaker: str(v.speaker) || lyric.speakerLabel,
          character: str(v.character) || characterLabel(ctx, lyric.speakerLabel),
          text: lyric.originalText, // authoritative text — AI text is never used as lyrics
          startSec: round3(lyric.startSec),
          endSec: round3(lyric.endSec),
          vocalDelivery: str(v.vocalDelivery),
          type: str(v.type) || "Character singing",
          pace: str(v.pace),
          intensity: str(v.intensity),
          expression: str(v.expression),
        };
      });
      if (dialogue.length) target.dialogue = dialogue;
    } else {
      target.dialogue = [];
    }
  });
}

function mergePost(base, raw, ctx) {
  if (!raw || typeof raw !== "object") return;
  const r = raw;
  const sfx = arr(r.soundEffects).map((s, i) => {
    const o = s && typeof s === "object" ? s : {};
    return {
      shotIndex: Math.min(base.shots.length - 1, Math.max(0, num(o.shotIndex, i))),
      description: str(o.description) || base.sfx[i]?.description || "Environmental ambience",
      volume: str(o.volume) || "-28 dB",
      fadeInSec: Math.min(2, num(o.fadeInSec, 0.5)),
      fadeOutSec: Math.min(2, num(o.fadeOutSec, 0.5)),
    };
  });
  if (sfx.length) base.sfx = sfx;
  const tr = arr(r.transitions).map((t, i) => {
    const o = t && typeof t === "object" ? t : {};
    return {
      sourceShotIndex: Math.min(base.shots.length - 1, Math.max(0, num(o.sourceShotIndex, i))),
      destinationShotIndex: Math.min(base.shots.length - 1, Math.max(0, num(o.destinationShotIndex, i + 1))),
      type: str(o.type) || "Cut",
      parameters: str(o.parameters),
    };
  });
  if (tr.length) base.transitions = tr;
  const subs = arr(r.subtitles).map((s) => {
    const o = s && typeof s === "object" ? s : {};
    return {
      lyricId: str(o.lyricId),
      language: str(o.language) || ctx.subtitleLanguage,
      styling: str(o.styling) || "High-contrast sans-serif, bottom safe area",
      position: str(o.position) || "Bottom center",
    };
  });
  const validSubs = subs.filter((s) => ctx.lyrics.some((l) => l.id === s.lyricId));
  if (validSubs.length) base.subtitles = validSubs;
}

export async function aiEnhancedPlan(ctx, base, production, callAi, tasks, onProgress) {
  const plan = base;
  let entities = mergeEntitiesFromAi({}, ctx, production);
  let modelUsed = "deterministic-analysis-engine";
  let aiCalls = 0;

  const runTask = async (taskIds, system, prompt) => {
    for (const id of taskIds) {
      const task = tasks.find((t) => t.id === id);
      if (task) task.status = "running";
    }
    onProgress(Math.round(12 + (aiCalls / 4) * 62), `AI Director: ${tasks.find((t) => taskIds.includes(t.id))?.name ?? "analysis"}...`);
    try {
      const result = callAi ? await callAi(system, prompt) : null;
      if (result && typeof result === "object") {
        aiCalls += 1;
        modelUsed = modelUsed === "deterministic-analysis-engine" ? "local-llm" : modelUsed;
        for (const id of taskIds) {
          const task = tasks.find((t) => t.id === id);
          if (task) {
            task.status = "completed";
            task.modelUsed = modelUsed;
            task.message = "Structured JSON validated and merged.";
          }
        }
        return result;
      }
    } catch (error) {
      for (const id of taskIds) {
        const task = tasks.find((t) => t.id === id);
        if (task) {
          task.status = "failed";
          task.message = error instanceof Error ? error.message : "AI task failed";
        }
      }
    }
    for (const id of taskIds) {
      const task = tasks.find((t) => t.id === id);
      if (task) {
        task.status = "fallback";
        task.message = "Derived from real audio analysis (AI unavailable or invalid response).";
      }
    }
    return null;
  };

  const sharedContext = JSON.stringify(compactContext(ctx));

  // Batch 1 — full narrative + entity extraction (4 logical tasks, one call).
  const intelligence = await runTask(
    ["full_narrative_analysis", "character_extraction", "location_extraction", "object_extraction"],
    AI_SYSTEM,
    `TASK: Analyze the complete story and extract production entities.
${sharedContext}
Return JSON: {
  "summary","progression","beginning","middle","climax","ending","emotionalArc",
  "characterRelationships": [{"description": "..."}],
  "characters": [{"name","description","physicalAppearance","clothing","voiceCharacteristics","referenceRequirement"}],
  "locations": [{"name","environmentDescription","lighting","weather","timeOfDay"}],
  "objects": [{"name","description"}]
}
Use only entities supported by the lyrics/story/audio. Preserve existing entity names when listed.`
  );
  if (intelligence) {
    plan.story = mergeStory(plan.story, intelligence);
    plan.relationships = arr(intelligence.characterRelationships)
      .map((v) => str(typeof v === "object" ? v.description : v))
      .filter(Boolean);
    plan.story.characterRelationships = plan.relationships;
    entities = mergeEntitiesFromAi(intelligence, ctx, production);
  }

  // Batch 2 — narrative events + scenes.
  const narrative = await runTask(
    ["narrative_event_generation", "scene_generation"],
    AI_SYSTEM,
    `TASK: Create one narrative event and one scene per audio section index.
${sharedContext}
Return JSON: {
  "narrativeEvents": [{"sectionIndex":0,"description","characters":["..."],"location","objects":["..."],"emotionalContext","visualInstructions","associatedLyricIds":[]}],
  "scenes": [{"sectionIndex":0,"title","location","characters":[],"objects":[],"environment","lighting","weather","narrativePurpose"}]
}
Instrumental sections need purposeful visual storytelling and NO invented dialogue.`
  );
  if (narrative) {
    mergeNarrative(plan, narrative.narrativeEvents, ctx);
    mergeScenesAndShots(plan, narrative.scenes, [], ctx);
  }

  // Batch 3 — shot plan, actions, emotions, choreography, camera, dialogue.
  const cinematic = await runTask(
    ["shot_generation", "character_action_generation", "emotion_generation", "camera_planning"],
    AI_SYSTEM,
    `TASK: Refine the ${base.shots.length} production shots (index 0..${Math.max(0, base.shots.length - 1)}).
${sharedContext}
Shot timing anchors (master clock): ${JSON.stringify(base.shots.map((s, i) => ({ index: i, startSec: s.startSec, endSec: s.endSec, sectionIndex: s.sectionIndex })))}
Return JSON: {"shots":[{"index":0,"startSec","endSec","title","visualDescription","shotType","cameraMovement","framing","composition","focusSubject","cameraInstructions","imagePrompt","videoPrompt","negativePrompt","transition","actions":[{"character","action","bodyMovement","facialMovement","position","direction"}],"emotions":[{"character","emotion","intensity","facialExpression","bodyLanguage"}],"choreography":[{"character","movement","direction","speed","bodyPositioning","spatialRelationship","interaction"}],"dialogue":[{"speaker","character","vocalDelivery","type","pace","intensity","expression"}]}]}
Never invent lyrics; dialogue text always comes from the authoritative lyric lines. Never invent dialogue on instrumental shots.`
  );
  if (cinematic) {
    arr(cinematic.shots).forEach((s) => {
      const o = s && typeof s === "object" ? s : {};
      const idx = num(o.index, -1);
      if (idx >= 0 && idx < base.shots.length) {
        mergeScenesAndShots(plan, [], [o], ctx, idx);
      }
    });
  }

  // Batch 4 — post-production planning (sound effects, transitions, subtitles).
  const post = await runTask(
    ["sound_effect_planning", "transition_planning", "subtitle_generation"],
    AI_SYSTEM,
    `TASK: Plan sound effects, transitions and subtitle styling.
${sharedContext}
Return JSON: {
  "soundEffects":[{"shotIndex":0,"description","volume","fadeInSec","fadeOutSec"}],
  "transitions":[{"sourceShotIndex":0,"destinationShotIndex":1,"type","parameters"}],
  "subtitles":[{"lyricId":"<from lyrics>","language","styling","position"}]
}`
  );
  if (post) mergePost(plan, post, ctx);

  return { plan, entities, modelUsed, aiCalls };
}

/* -------------------------------------------------------------------------- */
/* Event construction                                                          */
/* -------------------------------------------------------------------------- */

function makeEvent(params) {
  const { startSec, endSec } = normalizeTimeRangeSec(
    params.startSec,
    params.endSec,
    params.clock.audioDurationSec,
    params.clock.frameRate
  );
  const timecodeStart = formatFrameTimecode(startSec, params.clock.frameRate);
  const timecodeEnd = formatFrameTimecode(endSec, params.clock.frameRate);
  return {
    id: params.id,
    productionId: params.production.id,
    trackId: params.trackId,
    startSec,
    endSec,
    ...clockFields(startSec, endSec, params.clock),
    eventType: params.eventType,
    label: params.label,
    description: params.description,
    sourceRef: params.sourceRef ?? null,
    sceneId: params.sceneId ?? null,
    shotId: params.shotId ?? null,
    characterId: params.characterId ?? null,
    speakerId: params.speakerId ?? null,
    confidence: params.confidence ?? 1,
    estimated: params.estimated ?? false,
    origin: params.origin ?? "audio_analysis",
    payload: {
      ...params.payload,
      timecodeIn: timecodeStart,
      timecodeOut: timecodeEnd,
      frameRate: params.clock.frameRate,
      sampleRateHz: params.clock.sampleRateHz,
    },
    approvalStatus: "pending",
    locked: params.locked ?? false,
  };
}

function resolveCharacterId(entities, name) {
  if (!name) return null;
  const found = entities.characters.find((e) => e.name.toLowerCase() === name.toLowerCase());
  return found?.id ?? null;
}

export function buildEvents(production, ctx, clock, plan, entities) {
  const events = [];
  const audio = production.audioAsset;

  // 01 — Original Audio (read-only master reference)
  if (audio) {
    events.push(makeEvent({
      production, clock, trackId: "original_audio", id: "avt-01-original-audio",
      startSec: 0, endSec: clock.audioDurationSec, eventType: "master_audio",
      label: audio.originalFilename,
      description: "Authoritative master clock. The original audio is never modified.",
      payload: {
        filename: audio.originalFilename,
        durationSec: audio.durationSec,
        sampleRateHz: audio.sampleRateHz,
        channels: audio.channels,
        format: audio.codec,
        technicalVerificationStatus: audio.integrityValid ? "VERIFIED" : "INTEGRITY CHECK FAILED",
        publicUrl: audio.publicUrl,
      },
      sourceRef: audio.id, confidence: 1, locked: true,
    }));
  }

  // 02 — Music Structure
  ctx.sections.forEach((sec) => {
    events.push(makeEvent({
      production, clock, trackId: "music_structure", id: `avt-02-${sec.id}`,
      startSec: sec.startSec, endSec: sec.endSec, eventType: String(sec.type).toLowerCase(),
      label: `${sec.type} — ${sec.label}`,
      description: sec.notes,
      payload: {
        sectionName: sec.label,
        characteristics: sec.vocalStyle,
        energyLevel: sec.energy,
        beats: beatsInRange(clock.beatPositionsSec, sec.startSec, sec.endSec),
        narrativeImplications:
          plan.narrativeEvents.find((n) => n.sectionIndex === ctx.sections.indexOf(sec))?.visualInstructions || sec.notes,
        isInstrumental: sec.isInstrumental,
      },
      sourceRef: sec.id, confidence: 0.95, estimated: false,
    }));
  });

  // 03 — Lyrics (authoritative text preserved verbatim)
  ctx.lyrics.forEach((line) => {
    const spk = speakerFor(ctx, line.speakerLabel);
    const narrative = plan.narrativeEvents.find((n) => n.associatedLyricIds.includes(line.id));
    events.push(makeEvent({
      production, clock, trackId: "lyrics", id: `avt-03-${line.id}`,
      startSec: line.startSec, endSec: line.endSec,
      eventType: line.singingStyle, label: line.originalText,
      description: `Authoritative lyric segment ${line.lineIndex}.`,
      payload: {
        segmentId: line.id,
        originalText: line.originalText,
        language: ctx.language,
        speaker: spk?.characterName || line.speakerLabel,
        narrativeEvent: narrative?.description || "",
        alignmentStatus: line.estimated ? "estimated" : "verified",
        hasDiscrepancy: line.hasDiscrepancy,
      },
      sourceRef: line.id, speakerId: spk?.id ?? null,
      characterId: spk?.characterId ?? null,
      confidence: line.confidence, estimated: line.estimated, origin: "lyrics",
    }));
  });

  // 04 — Word Timings (all real alignment words, not a truncated sample)
  ctx.words.forEach((word) => {
    const spk = speakerFor(ctx, word.speakerLabel);
    const lyric = ctx.lyrics.find((l) => l.startSec <= word.startSec && l.endSec >= word.endSec);
    events.push(makeEvent({
      production, clock, trackId: "word_timings", id: `avt-04-${word.id}`,
      startSec: word.startSec, endSec: word.endSec,
      eventType: word.estimated ? "estimated_word" : "measured_word",
      label: word.word,
      description: "Word-level alignment anchor.",
      payload: {
        wordId: word.id,
        text: word.word,
        confidence: word.confidence,
        alignmentStatus: word.estimated ? "estimated" : "verified",
        lyricId: lyric?.id ?? null,
        speakerId: spk?.id ?? null,
        discrepancy: word.discrepancy,
      },
      sourceRef: word.id, speakerId: spk?.id ?? null,
      confidence: word.confidence, estimated: word.estimated, origin: "lyrics",
    }));
  });

  // 05 — Speaker Events & vocal classification
  ctx.sections.forEach((sec) => {
    if (sec.isInstrumental) {
      events.push(makeEvent({
        production, clock, trackId: "speaker_events", id: `avt-05-inst-${sec.id}`,
        startSec: sec.startSec, endSec: sec.endSec, eventType: "instrumental",
        label: "Instrumental — no vocal",
        description: "No speaker and no invented dialogue on the instrumental passage.",
        payload: { vocalType: "Instrumental", classification: "instrumental" },
        sourceRef: sec.id, confidence: 1,
      }));
      return;
    }
    const localLyrics = lyricsIn(ctx, sec.startSec, sec.endSec);
    const labels = Array.from(new Set(localLyrics.map((l) => l.speakerLabel)));
    labels.forEach((label) => {
      const spk = speakerFor(ctx, label);
      const turns = localLyrics.filter((l) => l.speakerLabel === label);
      const startSec = Math.min(...turns.map((t) => t.startSec));
      const endSec = Math.max(...turns.map((t) => t.endSec));
      events.push(makeEvent({
        production, clock, trackId: "speaker_events", id: `avt-05-${sec.id}-${label || "vocal"}`,
        startSec, endSec, eventType: spk?.performanceType || sec.vocalStyle,
        label: `${spk?.characterName || characterLabel(ctx, label)} — ${sec.vocalStyle}`,
        description: `${spk?.voiceIdentity || "Vocal event"} · ${turns.length} lyric segments.`,
        payload: {
          speakerId: spk?.id ?? label,
          speakerLabel: spk?.label ?? label,
          characterId: spk?.characterId ?? null,
          vocalType: sec.vocalStyle,
          classification: spk?.performanceType || "Singing",
          associatedLyrics: turns.map((t) => t.id),
          visibleOnScreen: spk?.visibleOnScreen ?? true,
        },
        sourceRef: sec.id, speakerId: spk?.id ?? null, characterId: spk?.characterId ?? null,
        confidence: 0.92,
      }));
    });
  });

  // 06 — Narrative Events
  plan.narrativeEvents.forEach((narrative, i) => {
    const sec = ctx.sections[narrative.sectionIndex];
    if (!sec) return;
    events.push(makeEvent({
      production, clock, trackId: "narrative_events", id: `avt-06-${i + 1}`,
      startSec: sec.startSec, endSec: sec.endSec, eventType: "narrative_beat",
      label: narrative.description.slice(0, 110), description: narrative.visualInstructions,
      payload: {
        narrativeEventId: `nar-${i + 1}`,
        charactersInvolved: narrative.characters,
        location: narrative.location,
        objects: narrative.objects,
        emotionalContext: narrative.emotionalContext,
        visualStorytellingInstructions: narrative.visualInstructions,
        associatedLyrics: narrative.associatedLyricIds,
        associatedScene: `sc-${narrative.sectionIndex + 1}`,
        isInstrumental: sec.isInstrumental,
      },
      sourceRef: sec.id, confidence: 0.9, estimated: false, origin: "ai_director",
    }));
  });

  // 13 — Scene Timeline
  plan.scenes.forEach((scene, i) => {
    const sec = ctx.sections[scene.sectionIndex];
    if (!sec) return;
    events.push(makeEvent({
      production, clock, trackId: "scene_timeline", id: `avt-13-${i + 1}`,
      startSec: sec.startSec, endSec: sec.endSec, eventType: "scene",
      label: `${String(i + 1).padStart(2, "0")}. ${scene.title}`,
      description: scene.purpose,
      payload: {
        sceneId: `sc-${i + 1}`,
        sceneNumber: i + 1,
        title: scene.title,
        location: scene.location,
        characters: scene.characters,
        objects: scene.objects,
        environment: scene.environment,
        lighting: scene.lighting,
        weather: scene.weather,
        narrativePurpose: scene.purpose,
        associatedShots: plan.shots
          .filter((s) => s.sceneIndex === scene.sectionIndex)
          .map((_, j) => `sh-${i + 1}.${j + 1}`),
      },
      sourceRef: sec.id, confidence: 0.9, origin: "ai_director",
    }));
  });

  // Per-shot tracks 07–12, 14–18
  const shotCodes = plan.shots.map((shot, i) =>
    `sh-${shot.sectionIndex + 1}.${plan.shots.slice(0, i + 1).filter((s) => s.sceneIndex === shot.sectionIndex).length}`
  );
  plan.shots.forEach((shot, i) => {
    const shotId = shotCodes[i];
    const sec = ctx.sections[shot.sectionIndex];
    const isInstrumental = Boolean(sec?.isInstrumental) && shot.dialogue.length === 0;
    const charIds = shot.actions
      .map((a) => resolveCharacterId(entities, a.character))
      .filter(Boolean);

    events.push(makeEvent({
      production, clock, trackId: "shot_timeline", id: `avt-14-${i + 1}`,
      startSec: shot.startSec, endSec: shot.endSec, eventType: shot.shotType,
      label: `${shotId} — ${shot.title}`, description: shot.visualDescription,
      payload: {
        shotId, sceneId: `sc-${shot.sectionIndex + 1}`, shotNumber: i + 1,
        durationSec: round3(shot.endSec - shot.startSec),
        visualDescription: shot.visualDescription,
        characterReferences: shot.actions.map((a) => a.character),
        characterActions: shot.actions.map((a) => a.action),
        emotions: shot.emotions.map((e) => e.emotion),
        location: plan.scenes[shot.sceneIndex]?.location || "",
        cameraInstructions: shot.cameraInstructions,
        lighting: shot.lighting,
        composition: shot.composition,
        imageGenerationPrompt: shot.imagePrompt,
        videoGenerationPrompt: shot.videoPrompt,
        negativePrompt: shot.negativePrompt,
        referenceAssetRequirements: ["Character reference sheets", "Location plate"],
        recommendedGenerationModel: production.settings.selectedModels.videoGeneration,
        generationSpecifications: {
          resolution: production.settings.resolution,
          frameRate: production.settings.frameRate,
          aspectRatio: ctx.aspectRatio,
          durationSec: round3(shot.endSec - shot.startSec),
        },
        isInstrumental,
      },
      sourceRef: sec?.id ?? null, sceneId: `sc-${shot.sectionIndex + 1}`, shotId,
      characterId: charIds[0] ?? null, confidence: 0.9, origin: "ai_director",
    }));

    events.push(makeEvent({
      production, clock, trackId: "camera_direction", id: `avt-12-${i + 1}`,
      startSec: shot.startSec, endSec: shot.endSec, eventType: shot.cameraMovement,
      label: `${shot.shotType} / ${shot.cameraMovement}`,
      description: shot.cameraInstructions,
      payload: {
        shotType: shot.shotType,
        cameraMovement: shot.cameraMovement,
        framing: shot.framing,
        composition: shot.composition,
        focusSubject: shot.focusSubject,
        cameraInstructions: shot.cameraInstructions,
        associatedShotId: shotId,
      },
      sourceRef: sec?.id ?? null, shotId, characterId: charIds[0] ?? null,
      confidence: 0.9, origin: "ai_director",
    }));

    if (!isInstrumental && shot.actions.length) {
      events.push(makeEvent({
        production, clock, trackId: "character_appearances", id: `avt-07-${i + 1}`,
        startSec: shot.startSec, endSec: shot.endSec, eventType: "appearance",
        label: shot.actions.map((a) => a.character).join(", "),
        description: `On-screen presence: ${shot.actions.map((a) => a.character).join(", ")}.`,
        payload: {
          characters: shot.actions.map((a) => ({
            characterId: resolveCharacterId(entities, a.character),
            name: a.character,
            position: a.position,
            referenceImageRequirement: "Reference sheet locked before generation",
          })),
          associatedScenes: [`sc-${shot.sectionIndex + 1}`],
          associatedShotId: shotId,
        },
        sourceRef: sec?.id ?? null, shotId, characterId: charIds[0] ?? null,
        confidence: 0.9, origin: "ai_director",
      }));
    }

    shot.actions.forEach((action, ai) => {
      events.push(makeEvent({
        production, clock, trackId: "character_actions", id: `avt-08-${i + 1}-${ai + 1}`,
        startSec: shot.startSec, endSec: shot.endSec, eventType: "character_action",
        label: `${action.character}: ${action.action}`,
        description: `${action.bodyMovement} · ${action.facialMovement}`,
        payload: {
          characterId: resolveCharacterId(entities, action.character),
          action: action.action,
          bodyMovement: action.bodyMovement,
          facialMovement: action.facialMovement,
          position: action.position,
          direction: action.direction,
          sceneId: `sc-${shot.sectionIndex + 1}`,
          shotId,
        },
        sourceRef: sec?.id ?? null, shotId,
        characterId: resolveCharacterId(entities, action.character),
        confidence: 0.88, origin: "ai_director",
      }));
    });

    shot.emotions.forEach((emotion, ei) => {
      events.push(makeEvent({
        production, clock, trackId: "emotions", id: `avt-09-${i + 1}-${ei + 1}`,
        startSec: shot.startSec, endSec: shot.endSec, eventType: String(emotion.emotion).toLowerCase(),
        label: `${emotion.character}: ${emotion.emotion}`,
        description: `${emotion.facialExpression} · ${emotion.bodyLanguage}`,
        payload: {
          characterId: resolveCharacterId(entities, emotion.character),
          emotion: emotion.emotion,
          intensity: emotion.intensity,
          facialExpression: emotion.facialExpression,
          bodyLanguage: emotion.bodyLanguage,
          shotId,
        },
        sourceRef: sec?.id ?? null, shotId,
        characterId: resolveCharacterId(entities, emotion.character),
        confidence: 0.86, origin: "ai_director",
      }));
    });

    shot.dialogue.forEach((d, di) => {
      const start = Math.max(shot.startSec, d.startSec);
      const end = Math.min(shot.endSec, Math.max(start + 0.2, d.endSec));
      const speaker = speakerFor(ctx, d.speaker);
      events.push(makeEvent({
        production, clock, trackId: "dialogue_performance", id: `avt-10-${i + 1}-${di + 1}`,
        startSec: start, endSec: end, eventType: d.type,
        label: `${d.character}: ${d.text.slice(0, 80)}`,
        description: `${d.vocalDelivery} · ${d.expression}`,
        payload: {
          speaker: d.speaker,
          character: d.character,
          text: d.text,
          vocalDelivery: d.vocalDelivery,
          type: d.type,
          pace: d.pace,
          intensity: d.intensity,
          expression: d.expression,
          shotId,
        },
        sourceRef: sec?.id ?? null, shotId,
        characterId: resolveCharacterId(entities, d.character),
        speakerId: speaker?.id ?? d.speaker,
        confidence: 0.9, origin: "ai_director",
      }));
    });

    shot.choreography.forEach((choreo, ci) => {
      events.push(makeEvent({
        production, clock, trackId: "choreography", id: `avt-11-${i + 1}-${ci + 1}`,
        startSec: shot.startSec, endSec: shot.endSec, eventType: "choreography",
        label: `${choreo.character}: ${choreo.movement}`,
        description: `${choreo.speed} · ${choreo.spatialRelationship}`,
        payload: {
          characterId: resolveCharacterId(entities, choreo.character),
          movement: choreo.movement,
          direction: choreo.direction,
          speed: choreo.speed,
          bodyPositioning: choreo.bodyPositioning,
          spatialRelationship: choreo.spatialRelationship,
          interaction: choreo.interaction,
          associatedShotId: shotId,
        },
        sourceRef: sec?.id ?? null, shotId,
        characterId: resolveCharacterId(entities, choreo.character),
        confidence: 0.84, origin: "ai_director",
      }));
    });

    events.push(makeEvent({
      production, clock, trackId: "video_assets", id: `avt-16-${i + 1}`,
      startSec: shot.startSec, endSec: shot.endSec, eventType: "video_asset_requirement",
      label: `Video requirement — ${shot.title}`,
      description: "Production requirement only. No video is generated in this stage.",
      payload: {
        assetId: `va-${i + 1}`,
        shotId,
        requiredVideoDescription: shot.visualDescription,
        referenceImageRequirements: ["Character references", "Location reference"],
        recommendedModel: production.settings.selectedModels.videoGeneration,
        durationSec: round3(shot.endSec - shot.startSec),
        resolution: production.settings.resolution,
        frameRate: production.settings.frameRate,
        aspectRatio: ctx.aspectRatio,
        generationPrompt: shot.videoPrompt,
        dependencyInformation: { characterReferences: charIds, sceneId: `sc-${shot.sectionIndex + 1}` },
        assetStatus: "Not Generated",
      },
      sourceRef: sec?.id ?? null, shotId, confidence: 1,
    }));

    const sfx = plan.sfx[i];
    if (sfx) {
      events.push(makeEvent({
        production, clock, trackId: "sound_effects", id: `avt-15-${i + 1}`,
        startSec: shot.startSec, endSec: shot.endSec, eventType: "sound_effect_requirement",
        label: sfx.description,
        description: "Sound effect requirement only — the audio is not generated or modified here.",
        payload: {
          effectId: `sfx-${i + 1}`,
          description: sfx.description,
          volumeRecommendation: sfx.volume,
          fadeInSec: sfx.fadeInSec,
          fadeOutSec: sfx.fadeOutSec,
          associatedScene: `sc-${shot.sectionIndex + 1}`,
          associatedNarrativeEvent: `nar-${shot.sectionIndex + 1}`,
          status: "Not Generated",
        },
        sourceRef: sec?.id ?? null, shotId, confidence: 0.86, origin: "ai_director",
      }));
    }
  });

  // 17 — Transitions
  plan.transitions.forEach((transition, i) => {
    const src = plan.shots[transition.sourceShotIndex];
    const dst = plan.shots[transition.destinationShotIndex];
    if (!src || !dst) return;
    const startSec = Math.max(src.startSec, dst.startSec - 0.6);
    events.push(makeEvent({
      production, clock, trackId: "transitions", id: `avt-17-${i + 1}`,
      startSec, endSec: Math.max(startSec + 1 / clock.frameRate, dst.startSec),
      eventType: String(transition.type).toLowerCase().replace(/\s+/g, "_"),
      label: transition.type,
      description: transition.parameters,
      payload: {
        sourceShot: shotCodes[transition.sourceShotIndex],
        destinationShot: shotCodes[transition.destinationShotIndex],
        transitionType: transition.type,
        durationSec: round3(Math.max(1 / clock.frameRate, dst.startSec - startSec)),
        parameters: transition.parameters,
      },
      sourceRef: null, confidence: 0.84, origin: "ai_director",
    }));
  });

  // 18 — Subtitles (authoritative lyric text; SRT/VTT/ASS ready)
  ctx.lyrics.forEach((line) => {
    const sub = plan.subtitles.find((s) => s.lyricId === line.id);
    const spk = speakerFor(ctx, line.speakerLabel);
    events.push(makeEvent({
      production, clock, trackId: "subtitles", id: `avt-18-${line.id}`,
      startSec: line.startSec, endSec: line.endSec, eventType: "subtitle_cue",
      label: line.originalText,
      description: "Subtitle cue derived from the authoritative original lyric — never invented.",
      payload: {
        subtitleId: `sub-${line.id}`,
        text: line.originalText,
        language: sub?.language || ctx.subtitleLanguage,
        associatedSpeaker: spk?.characterName || line.speakerLabel,
        styling: sub?.styling || "High-contrast sans-serif, bottom safe area",
        position: sub?.position || "Bottom center",
        srtIndex: line.lineIndex,
      },
      sourceRef: line.id, speakerId: spk?.id ?? null,
      confidence: line.confidence, estimated: line.estimated, origin: "lyrics",
    }));
  });

  return events;
}

/* -------------------------------------------------------------------------- */
/* Validation engine                                                           */
/* -------------------------------------------------------------------------- */

export function validateAVTimeline(timeline, production, ctx = null) {
  const issues = [];
  const segmentIndex = buildAVSegmentIndex(timeline);
  const add = (severity, code, message, event, suggestion, confidence) => {
    const baseId = `val-${String(code).toLowerCase()}-${event?.id ?? event?.trackId ?? "global"}`;
    let issueId = baseId;
    let suffix = 1;
    while (issues.some((existing) => existing.id === issueId)) {
      issueId = `${baseId}-${(suffix += 1)}`;
    }
    issues.push({
      id: issueId,
      severity,
      code,
      message,
      trackId: event?.trackId,
      eventId: event?.id,
      segmentNumber: event ? segmentIndex.get(event.id) : undefined,
      suggestion,
      confidence,
    });
  };

  const duration = timeline.clock.audioDurationSec;
  if (!production.audioAsset || duration <= 0) {
    add("error", "MISSING_MASTER_AUDIO", "No verified master audio is attached to the production.");
  }

  const ids = new Set();
  for (const event of timeline.events) {
    if (ids.has(event.id)) add("error", "DUPLICATE_EVENT_ID", `Duplicate event id ${event.id}.`, event);
    ids.add(event.id);
    if (!Number.isFinite(event.startSec) || !Number.isFinite(event.endSec)) {
      add("error", "INVALID_TIMESTAMP", `Event ${event.id} has a non-finite timestamp.`, event);
      continue;
    }
    if (event.endSec <= event.startSec) {
      add("error", "NEGATIVE_DURATION", `Event ${event.id} ends before it starts.`, event);
    }
    if (event.startSec < -0.001 || event.endSec > duration + 0.05) {
      add("error", "OUTSIDE_MASTER_DURATION", `Event ${event.id} exceeds the master audio duration.`, event);
    }
    if (event.startFrame >= event.endFrame) {
      add("warning", "FRAME_COLLISION", `Event ${event.id} occupies less than one frame.`, event, "Extend to at least one frame.");
    }
    if (event.characterId && !timeline.entities.characters.some((c) => c.id === event.characterId)) {
      add("error", "MISSING_CHARACTER_REF", `Event ${event.id} references an unknown character.`, event);
    }
    if (event.confidence < 0.7) {
      add("warning", "LOW_CONFIDENCE", `Event ${event.id} has low confidence (${Number(event.confidence).toFixed(2)}).`, event, "Review and confirm manually.", event.confidence);
    }
  }

  const byTrack = (id) => timeline.events.filter((e) => e.trackId === id);
  for (const track of AV_TRACK_BLUEPRINTS) {
    if (byTrack(track.id).length === 0 && track.id !== "transitions") {
      add("warning", "EMPTY_TRACK", `Track ${track.index} (${track.name}) has no events.`, undefined, "Regenerate the timeline or add an event manually.");
    }
  }

  const shots = byTrack("shot_timeline");
  const videoAssets = byTrack("video_assets");
  if (shots.length > 0) {
    const covered = new Set(videoAssets.map((e) => e.shotId));
    for (const shot of shots) {
      if (!covered.has(shot.shotId)) {
        add("error", "MISSING_VIDEO_ASSET_REQUIREMENT", `Shot ${shot.shotId} has no video asset requirement.`, shot);
      }
    }
    for (let i = 1; i < shots.length; i += 1) {
      if (shots[i].startSec < shots[i - 1].endSec - 0.05) {
        add("warning", "SHOT_OVERLAP", `Shots ${shots[i - 1].shotId} and ${shots[i].shotId} overlap.`, shots[i]);
      }
      if (shots[i].startSec > shots[i - 1].endSec + 0.05) {
        add("warning", "SHOT_CONTINUITY_GAP", `Gap between ${shots[i - 1].shotId} and ${shots[i].shotId}.`, shots[i]);
      }
    }
  }

  const validShotIds = new Set(shots.map((shot) => shot.shotId));
  for (const transition of byTrack("transitions")) {
    const sourceShot = String(transition.payload.sourceShot ?? "");
    const destinationShot = String(transition.payload.destinationShot ?? "");
    if (sourceShot === destinationShot || !validShotIds.has(sourceShot) || !validShotIds.has(destinationShot)) {
      add(
        "error",
        "INVALID_TRANSITION_REFERENCE",
        `Transition ${transition.id} references invalid shot(s): ${sourceShot} → ${destinationShot}.`,
        transition,
        "Regenerate transitions from the authoritative shot timeline."
      );
    }
  }

  if (ctx && ctx.lyrics.length) {
    const subs = byTrack("subtitles").map((e) => e.sourceRef);
    for (const line of ctx.lyrics) {
      if (!subs.includes(line.id)) {
        add("error", "MISSING_SUBTITLE", `Lyric ${line.id} has no subtitle cue.`, undefined, "Regenerate subtitles from authoritative lyrics.");
      }
    }
  }
  if (ctx && ctx.untimedLyricLines > 0) {
    add(
      "warning",
      "UNTIMED_LYRIC_LINES",
      `${ctx.untimedLyricLines} lyric line(s) have no measured timing and are not placed on the master clock.`,
      undefined,
      "Re-run the audio analysis so every lyric line gets a measured window."
    );
  }

  const words = (ctx ? ctx.words : []).slice().sort((a, b) => a.startSec - b.startSec);
  let wordGaps = 0;
  for (let i = 1; i < words.length; i += 1) {
    if (words[i].startSec - words[i - 1].endSec > 1.5) wordGaps += 1;
  }
  if (wordGaps > 0) {
    add("warning", "WORD_TIMING_GAP", `${wordGaps} gap(s) larger than 1.5s detected between word timings.`, undefined, "Review the word alignment before approval.");
  }

  if (byTrack("transitions").length === 0 && shots.length > 1) {
    add("warning", "MISSING_TRANSITIONS", "Multiple shots exist but no transitions were planned.");
  }

  const narrativeCoverage = byTrack("narrative_events").reduce((sum, e) => sum + (e.endSec - e.startSec), 0);
  if (duration > 0 && narrativeCoverage < duration * 0.75) {
    add("warning", "NARRATIVE_COVERAGE", `Narrative events cover only ${Math.round((narrativeCoverage / duration) * 100)}% of the master audio.`);
  }

  const instrumentalSections = (ctx ? ctx.sections : []).filter((s) => s.isInstrumental);
  for (const sec of instrumentalSections) {
    const visual = byTrack("shot_timeline").some((e) => e.startSec < sec.endSec && e.endSec > sec.startSec);
    if (!visual) {
      add("error", "INSTRUMENTAL_WITHOUT_VISUAL", `Instrumental section ${sec.id} has no visual storytelling event.`);
    }
  }

  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  const info = issues.filter((i) => i.severity === "info");
  const acknowledged = timeline.validation?.acknowledgedWarningIds ?? [];
  return {
    validatedAt: new Date().toISOString(),
    status: errors.length
      ? "failed"
      : warnings.filter((w) => !acknowledged.includes(w.id)).length
        ? "passed_with_warnings"
        : "passed",
    errors,
    warnings,
    info,
    checkedCount: timeline.events.length,
    acknowledgedWarningIds: acknowledged,
  };
}

/* -------------------------------------------------------------------------- */
/* Handoff package + exports                                                   */
/* -------------------------------------------------------------------------- */

export function validatePackageSchema(pkg) {
  const errors = [];
  if (pkg.schemaVersion !== "1.0") errors.push("Unsupported schemaVersion.");
  if (!pkg.productionId || !pkg.timelineId || !pkg.version) errors.push("Missing production/timeline identity.");
  const sections = ["projectMetadata", "audioAnalysis", "storyIntelligence", "productionDirection", "generationRequirements", "validation"];
  for (const key of sections) {
    if (!pkg[key] || typeof pkg[key] !== "object" || Array.isArray(pkg[key])) errors.push(`Missing or invalid section: ${key}.`);
  }
  if (!Array.isArray(pkg.projectMetadata.tracks) || pkg.projectMetadata.tracks.length !== AV_TRACK_BLUEPRINTS.length) {
    errors.push(`Project metadata must contain exactly ${AV_TRACK_BLUEPRINTS.length} track definitions.`);
  }
  return errors;
}

export function buildProductionPackage(timeline, production, approved) {
  const eventsByTrack = (id) =>
    timeline.events
      .filter((e) => e.trackId === id)
      .map((e) => ({
        id: e.id,
        startSec: e.startSec,
        endSec: e.endSec,
        startFrame: e.startFrame,
        endFrame: e.endFrame,
        startSample: e.startSample,
        endSample: e.endSample,
        sourceRef: e.sourceRef,
        label: e.label,
        eventType: e.eventType,
        confidence: e.confidence,
        estimated: e.estimated,
        payload: e.payload,
      }));

  const pkg = {
    schemaVersion: "1.0",
    packageId: `pkg-${timeline.id}-v${timeline.version}`,
    productionId: production.id,
    timelineId: timeline.id,
    version: timeline.version,
    createdAt: new Date().toISOString(),
    approved,
    projectMetadata: {
      productionId: production.id,
      productionName: production.name,
      timelineId: timeline.id,
      timelineVersion: timeline.version,
      originalAudio: production.audioAsset
        ? {
            id: production.audioAsset.id,
            filename: production.audioAsset.originalFilename,
            publicUrl: production.audioAsset.publicUrl,
            integrityValid: production.audioAsset.integrityValid,
          }
        : null,
      audioDurationSec: timeline.clock.audioDurationSec,
      sampleRateHz: timeline.clock.sampleRateHz,
      channels: timeline.clock.channels,
      frameRate: timeline.clock.frameRate,
      bpm: timeline.clock.bpm,
      totalBeats: timeline.clock.totalBeats,
      tracks: timeline.tracks,
      projectSettings: production.settings,
      totalSynchronizedEvents: timeline.events.length,
    },
    audioAnalysis: {
      musicStructure: eventsByTrack("music_structure"),
      originalLyrics: production.audioAnalysis?.originalLyrics ?? "",
      lyricAlignment: {
        sourceMethod: production.audioAnalysis?.sourceMethod ?? null,
        transcriptionEngine: production.audioAnalysis?.transcriptionEngine ?? null,
        lyricLines: eventsByTrack("lyrics"),
        discrepancyCount: 0,
      },
      wordTimings: eventsByTrack("word_timings"),
      speakerEvents: eventsByTrack("speaker_events"),
      instrumentalEvents: timeline.events.filter((e) => e.trackId === "music_structure" && e.payload.isInstrumental),
      beatInformation: { bpm: timeline.clock.bpm, positionsSec: timeline.clock.beatPositionsSec ?? [] },
      confidence: {
        average: timeline.events.length
          ? Number((timeline.events.reduce((s, e) => s + e.confidence, 0) / timeline.events.length).toFixed(3))
          : 0,
        discrepancies: timeline.events.filter((e) => e.payload.discrepancy).length,
      },
    },
    storyIntelligence: {
      storySummary: timeline.story.summary,
      narrativeProgression: timeline.story.progression,
      beginning: timeline.story.beginning,
      middle: timeline.story.middle,
      climax: timeline.story.climax,
      ending: timeline.story.ending,
      emotionalArc: timeline.story.emotionalArc,
      characters: timeline.entities.characters,
      locations: timeline.entities.locations,
      objects: timeline.entities.objects,
      characterRelationships: timeline.story.characterRelationships,
      narrativeEvents: eventsByTrack("narrative_events"),
    },
    productionDirection: {
      characterAppearances: eventsByTrack("character_appearances"),
      characterActions: eventsByTrack("character_actions"),
      emotions: eventsByTrack("emotions"),
      dialoguePerformance: eventsByTrack("dialogue_performance"),
      choreography: eventsByTrack("choreography"),
      cameraDirection: eventsByTrack("camera_direction"),
      sceneTimeline: eventsByTrack("scene_timeline"),
      shotTimeline: eventsByTrack("shot_timeline"),
    },
    generationRequirements: {
      imageGenerationRequirements: eventsByTrack("shot_timeline").map((e) => ({
        shotId: e.payload.shotId,
        prompt: e.payload.imageGenerationPrompt,
        negativePrompt: e.payload.negativePrompt,
        references: e.payload.referenceAssetRequirements,
      })),
      videoGenerationPrompts: eventsByTrack("shot_timeline").map((e) => ({
        shotId: e.payload.shotId,
        prompt: e.payload.videoGenerationPrompt,
        negativePrompt: e.payload.negativePrompt,
        specifications: e.payload.generationSpecifications,
      })),
      characterReferences: timeline.entities.characters.filter((c) => c.referenceRequirement),
      locationReferences: timeline.entities.locations,
      soundEffectRequirements: eventsByTrack("sound_effects"),
      videoAssetRequirements: eventsByTrack("video_assets"),
      transitionInstructions: eventsByTrack("transitions"),
      subtitleInstructions: eventsByTrack("subtitles"),
    },
    validation: {
      status: timeline.validation?.status ?? "pending",
      errors: timeline.validation?.errors ?? [],
      warnings: timeline.validation?.warnings ?? [],
      unresolvedDecisions:
        timeline.validation?.warnings.filter((w) => !timeline.approval.acknowledgedWarningIds.includes(w.id)) ?? [],
      confidenceScores: timeline.events.map((e) => ({ id: e.id, confidence: e.confidence })),
      approvalStatus: timeline.approval.status,
      approvedAt: timeline.approval.approvedAt,
    },
  };
  return pkg;
}

function srtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(milli).padStart(3, "0")}`;
}

function vttTime(sec) {
  return srtTime(sec).replace(",", ".");
}

export function exportAVTimeline(format, timeline, production, pkg) {
  const slug = String(production.name || "production").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  // Filename follows the stable handoff contract; the numeric timeline version
  // lives inside the package.
  const base = `production_${production.id}_master_av_timeline_v1`;
  if (format === "json") {
    return { filename: `${base}.json`, contentType: "application/json", body: JSON.stringify(pkg, null, 2) };
  }
  if (format === "csv") {
    const rows = [["track", "event_id", "start_sec", "end_sec", "start_frame", "end_frame", "type", "label", "confidence", "estimated", "source_ref"]];
    for (const event of timeline.events) {
      rows.push([
        String(event.trackId), event.id, event.startSec.toFixed(3), event.endSec.toFixed(3),
        String(event.startFrame), String(event.endFrame), event.eventType,
        `"${String(event.label).replace(/"/g, '""')}"`, event.confidence.toFixed(2),
        event.estimated ? "true" : "false", event.sourceRef ?? "",
      ]);
    }
    return { filename: `${base}_events.csv`, contentType: "text/csv; charset=utf-8", body: rows.map((r) => r.join(",")).join("\n") };
  }
  const subs = timeline.events.filter((e) => e.trackId === "subtitles").sort((a, b) => a.startSec - b.startSec);
  if (format === "srt") {
    const body = subs.map((s, i) => `${i + 1}\n${srtTime(s.startSec)} --> ${srtTime(s.endSec)}\n${s.payload.text ?? s.label}\n`).join("\n");
    return { filename: `${slug}.srt`, contentType: "text/plain; charset=utf-8", body };
  }
  if (format === "vtt") {
    const body = `WEBVTT\n\n${subs.map((s) => `${vttTime(s.startSec)} --> ${vttTime(s.endSec)}\n${s.payload.text ?? s.label}\n`).join("\n")}`;
    return { filename: `${slug}.vtt`, contentType: "text/vtt; charset=utf-8", body };
  }
  if (format === "ass") {
    const header = [
      "[Script Info]", "ScriptType: v4.00+", "PlayResX: 1920", "PlayResY: 1080", "",
      "[V4+ Styles]",
      "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
      "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,1,2,2,2,40,40,40,1",
      "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ].join("\n");
    const time = (sec) => {
      const cs = Math.round(sec * 100);
      const h = Math.floor(cs / 360000);
      const m = Math.floor((cs % 360000) / 6000);
      const s = Math.floor((cs % 6000) / 100);
      return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
    };
    const body = `${header}\n${subs.map((s) => `Dialogue: 0,${time(s.startSec)},${time(s.endSec)},Default,,0,0,0,,${String(s.payload.text ?? s.label).replace(/\n/g, "\\N")}`).join("\n")}`;
    return { filename: `${slug}.ass`, contentType: "text/plain; charset=utf-8", body };
  }
  const lines = [
    `PRODUCTION HANDOFF REPORT — ${production.name}`,
    `Timeline ${timeline.id} · version ${timeline.version} · ${timeline.status}`,
    `Master audio: ${production.audioAsset?.originalFilename ?? "none"} (${timeline.clock.audioDurationSec.toFixed(2)}s)`,
    `Frame rate: ${timeline.clock.frameRate}fps · Sample rate: ${timeline.clock.sampleRateHz}Hz · BPM: ${timeline.clock.bpm}`,
    `Tracks: ${timeline.tracks.length} · Events: ${timeline.events.length}`,
    "", "STORY:", timeline.story.summary, "", "VALIDATION:",
    `${timeline.validation?.errors.length ?? 0} errors · ${timeline.validation?.warnings.length ?? 0} warnings · status ${timeline.validation?.status ?? "pending"}`,
    "", "TRACK INVENTORY:",
    ...timeline.tracks.map((t) => `${String(t.index).padStart(2, "0")}. ${t.name} — ${timeline.events.filter((e) => e.trackId === t.id).length} events`),
  ];
  return { filename: `${base}_report.txt`, contentType: "text/plain; charset=utf-8", body: lines.join("\n") };
}

/* -------------------------------------------------------------------------- */
/* Orchestration                                                               */
/* -------------------------------------------------------------------------- */

export async function generateAVTimeline(params) {
  const { board, callAi, useAi = true, onProgress = () => undefined } = params;
  const { production, context: ctx } = buildAVContext(board);
  if (!production.audioAsset || !production.audioAsset.durationSec) {
    throw new Error("Upload and analyze the master audio before generating the synchronized timeline.");
  }

  const now = new Date().toISOString();
  const clock = {
    masterAudioId: production.audioAsset.id,
    masterAudioFilename: production.audioAsset.originalFilename,
    audioDurationSec: production.audioAsset.durationSec,
    sampleRateHz: production.audioAsset.sampleRateHz,
    channels: production.audioAsset.channels,
    frameRate: AV_FRAME_RATE,
    bpm: ctx.bpm,
    totalBeats: ctx.beatPositionsSec.length,
    beatPositionsSec: ctx.beatPositionsSec,
  };

  const tasks = AV_GENERATION_TASKS.map((t) => ({
    id: t.id,
    name: t.name,
    status: "pending",
    modelUsed: null,
    durationMs: null,
    message: "Queued",
  }));

  onProgress(5, "Reading master audio clock and analyzed lyrics...");
  const basePlan = deterministicPlan(ctx, production);
  onProgress(10, "AI Director analyzing the complete story...");
  const enhanced = useAi === false
    ? (() => {
        for (const task of tasks) {
          if (task.id === "timeline_validation") continue;
          task.status = "fallback";
          task.message = "Derived from real audio analysis (AI disabled).";
        }
        return { plan: basePlan, entities: mergeEntitiesFromAi({}, ctx, production), modelUsed: "deterministic-analysis-engine", aiCalls: 0 };
      })()
    : await aiEnhancedPlan(ctx, basePlan, production, callAi, tasks, onProgress);
  onProgress(78, "Building the synchronized tracks from the master clock...");

  const tracks = AV_TRACK_BLUEPRINTS.map((t) => ({
    id: t.id, index: t.index, name: t.name, color: t.color,
    visible: true, locked: t.id === "original_audio", collapsed: false,
  }));

  const events = buildEvents(production, ctx, clock, enhanced.plan, enhanced.entities);
  const previous = production.audioVisualTimeline;
  const priorVersions = structuredClone(previous?.versions ?? []);
  if (previous?.approval.status === "approved" && previous.approvedPackage) {
    priorVersions.push({
      version: previous.version,
      createdAt: previous.updatedAt,
      note: "Approved snapshot preserved before regeneration",
      package: previous.approvedPackage,
    });
  }
  const timeline = {
    id: previous?.id ?? `avt-${crypto.randomUUID().slice(0, 8)}`,
    productionId: production.id,
    version: (previous?.version ?? 0) + 1,
    status: "generated",
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    clock,
    tracks,
    events,
    entities: enhanced.entities,
    story: { ...enhanced.plan.story, characterRelationships: enhanced.plan.story.characterRelationships },
    generation: {
      generatedAt: now,
      updatedAt: now,
      modelUsed: enhanced.modelUsed,
      engineMode: enhanced.aiCalls === AV_GENERATION_TASKS.length ? "ai" : enhanced.aiCalls > 0 ? "mixed" : "deterministic_fallback",
      tasks,
    },
    validation: null,
    approval: {
      status: "pending",
      approvedAt: null,
      gates: AV_APPROVAL_GATES.map((g) => ({ id: g.id, label: g.label, approved: false, approvedAt: null })),
      acknowledgedWarningIds: [],
      downstreamOutdated: previous?.approval.status === "approved",
    },
    approvedPackage: null,
    versions: priorVersions,
    untimedLyricLines: ctx.untimedLyricLines,
  };

  onProgress(88, "Validating timeline integrity...");
  const validationTask = tasks.find((t) => t.id === "timeline_validation");
  if (validationTask) {
    validationTask.status = "running";
    timeline.validation = validateAVTimeline(timeline, production, ctx);
    validationTask.status = timeline.validation.status === "failed" ? "failed" : "completed";
    validationTask.message = `${timeline.validation.errors.length} errors · ${timeline.validation.warnings.length} warnings`;
  }
  timeline.status = timeline.validation?.status === "failed" ? "generated" : "validated";
  onProgress(100, `Timeline ready — ${events.length} events across ${tracks.length} tracks.`);
  return { timeline, production, context: ctx };
}

/* -------------------------------------------------------------------------- */
/* Manual edits, approval and track flags                                      */
/* -------------------------------------------------------------------------- */

function applyEventRange(event, range, clock) {
  event.startSec = round3(range.startSec);
  event.endSec = round3(range.endSec);
  Object.assign(event, clockFields(event.startSec, event.endSec, clock));
  event.payload.timecodeIn = formatFrameTimecode(event.startSec, clock.frameRate);
  event.payload.timecodeOut = formatFrameTimecode(event.endSec, clock.frameRate);
  event.estimated = false;
  event.origin = "manual";
}

/** A post-approval change preserves the immutable approved snapshot in versions. */
function invalidateApproval(timeline, note) {
  if (timeline.approval.status !== "approved") return;
  if (timeline.approvedPackage) {
    timeline.versions.push({
      version: timeline.version,
      createdAt: timeline.updatedAt,
      note,
      package: timeline.approvedPackage,
    });
  }
  timeline.version += 1;
  timeline.approval.status = "pending";
  timeline.approval.approvedAt = null;
  timeline.approval.gates = AV_APPROVAL_GATES.map((g) => ({ ...g, approved: false, approvedAt: null }));
  timeline.approval.acknowledgedWarningIds = [];
  timeline.approval.downstreamOutdated = true;
  timeline.approvedPackage = null;
  timeline.validation = timeline.validation
    ? { ...timeline.validation, acknowledgedWarningIds: [] }
    : null;
}

/** Apply a manual event edit while preserving the single master clock. */
export function updateAVTimelineEvent(timeline, production, eventId, patch, ctx = null) {
  const updated = structuredClone(timeline);
  const event = updated.events.find((e) => e.id === eventId);
  if (!event) throw new Error(`Timeline event "${eventId}" not found.`);
  if (event.locked) throw new Error("This event belongs to the locked master audio track.");
  if (updated.tracks.find((t) => t.id === event.trackId)?.locked) {
    throw new Error("This track is locked. Unlock it before editing its events.");
  }

  if (typeof patch.label === "string") event.label = patch.label;
  if (typeof patch.description === "string") event.description = patch.description;
  if (typeof patch.eventType === "string") event.eventType = patch.eventType;
  if (patch.payload && typeof patch.payload === "object") event.payload = { ...event.payload, ...patch.payload };
  const start = patch.startSec !== undefined ? num(patch.startSec, event.startSec) : event.startSec;
  const end = patch.endSec !== undefined ? num(patch.endSec, event.endSec) : event.endSec;
  const range = normalizeTimeRangeSec(start, end, updated.clock.audioDurationSec, updated.clock.frameRate);
  event.startSec = range.startSec;
  event.endSec = range.endSec;
  Object.assign(event, clockFields(range.startSec, range.endSec, updated.clock));
  event.payload.timecodeIn = formatFrameTimecode(range.startSec, updated.clock.frameRate);
  event.payload.timecodeOut = formatFrameTimecode(range.endSec, updated.clock.frameRate);
  event.estimated = false;
  event.origin = "manual";

  invalidateApproval(updated, "Approved snapshot preserved before manual edit");
  updated.updatedAt = new Date().toISOString();
  updated.validation = validateAVTimeline(updated, production, ctx);
  updated.status = updated.validation.status === "failed" ? "generated" : "validated";
  return updated;
}

/** Split one event into two frame-accurate adjacent events. */
export function splitAVTimelineEvent(timeline, production, eventId, splitSec, ctx = null) {
  const updated = structuredClone(timeline);
  const index = updated.events.findIndex((e) => e.id === eventId);
  if (index < 0) throw new Error(`Timeline event "${eventId}" not found.`);
  const source = updated.events[index];
  if (source.locked) throw new Error("The locked master audio event cannot be split.");
  if (updated.tracks.find((t) => t.id === source.trackId)?.locked) {
    throw new Error("This track is locked. Unlock it before splitting its events.");
  }
  const minimum = 1 / Math.max(1, updated.clock.frameRate);
  const boundary = quantizeSecToFrame(
    Number.isFinite(splitSec) ? splitSec : (source.startSec + source.endSec) / 2,
    updated.clock.frameRate
  );
  if (boundary <= source.startSec + minimum || boundary >= source.endSec - minimum) {
    throw new Error("Split point must be strictly inside the event.");
  }

  const leftRange = normalizeTimeRangeSec(source.startSec, boundary, updated.clock.audioDurationSec, updated.clock.frameRate);
  const rightRange = normalizeTimeRangeSec(boundary, source.endSec, updated.clock.audioDurationSec, updated.clock.frameRate);
  const left = structuredClone(source);
  const right = structuredClone(source);
  const frameSuffix = clockFields(boundary, boundary, updated.clock).startFrame;
  let rightId = `${source.id}-s${frameSuffix}`;
  let counter = 1;
  while (updated.events.some((e) => e.id === rightId)) {
    rightId = `${source.id}-s${frameSuffix}-${(counter += 1)}`;
  }
  right.id = rightId;
  left.payload.splitFrom = source.id;
  right.payload.splitFrom = source.id;
  applyEventRange(left, leftRange, updated.clock);
  applyEventRange(right, rightRange, updated.clock);
  updated.events.splice(index, 1, left, right);
  invalidateApproval(updated, "Approved snapshot preserved before event split");
  updated.updatedAt = new Date().toISOString();
  updated.validation = validateAVTimeline(updated, production, ctx);
  updated.status = updated.validation.status === "failed" ? "generated" : "validated";
  return updated;
}

/** Merge two or more same-track events into one continuous frame-accurate event. */
export function mergeAVTimelineEvents(timeline, production, eventIds, ctx = null) {
  const ids = Array.from(new Set(eventIds));
  if (ids.length < 2) throw new Error("Select at least two events to merge.");
  const updated = structuredClone(timeline);
  const selected = ids
    .map((id) => updated.events.find((e) => e.id === id))
    .filter(Boolean)
    .sort((a, b) => a.startSec - b.startSec);
  if (selected.length < 2) throw new Error("Could not resolve the selected events.");
  if (selected.some((e) => e.locked)) throw new Error("The locked master audio event cannot be merged.");
  if (selected.some((e) => updated.tracks.find((t) => t.id === e.trackId)?.locked)) {
    throw new Error("This track is locked. Unlock it before merging its events.");
  }
  if (selected.some((e) => e.trackId !== selected[0].trackId)) {
    throw new Error("Only events on the same track can be merged.");
  }

  const firstIndex = updated.events.findIndex((e) => e.id === selected[0].id);
  const merged = structuredClone(selected[0]);
  const range = normalizeTimeRangeSec(
    Math.min(...selected.map((e) => e.startSec)),
    Math.max(...selected.map((e) => e.endSec)),
    updated.clock.audioDurationSec,
    updated.clock.frameRate
  );
  const mergedPayload = Object.assign({}, ...selected.map((e) => e.payload));
  mergedPayload.mergedFrom = selected.map((e) => e.id);
  merged.payload = mergedPayload;
  merged.label =
    selected.length === 2
      ? `${selected[0].label} + ${selected[1].label}`
      : `${selected[0].label} + ${selected.length - 1} more`;
  merged.description = selected.map((e) => e.description).filter(Boolean).join(" · ");
  applyEventRange(merged, range, updated.clock);
  const selectedIds = new Set(selected.map((e) => e.id));
  updated.events = updated.events.filter((e) => !selectedIds.has(e.id));
  updated.events.splice(
    Math.min(firstIndex, updated.events.length),
    0,
    merged
  );
  invalidateApproval(updated, "Approved snapshot preserved before event merge");
  updated.updatedAt = new Date().toISOString();
  updated.validation = validateAVTimeline(updated, production, ctx);
  updated.status = updated.validation.status === "failed" ? "generated" : "validated";
  return updated;
}

/** Delete one or more segments while preserving the master clock and approval. */
export function deleteAVTimelineEvents(timeline, production, eventIds, ctx = null) {
  const ids = Array.from(new Set(eventIds.map(String)));
  if (ids.length === 0) throw new Error("Select at least one segment to delete.");

  const updated = structuredClone(timeline);
  const selected = ids
    .map((id) => updated.events.find((e) => e.id === id))
    .filter(Boolean);
  if (selected.length !== ids.length) {
    throw new Error("One or more selected segments no longer exist.");
  }
  if (selected.some((e) => e.locked)) {
    throw new Error("The locked master audio segment cannot be deleted.");
  }
  if (selected.some((e) => updated.tracks.find((t) => t.id === e.trackId)?.locked)) {
    throw new Error("This track is locked. Unlock it before deleting its segments.");
  }

  const removeIds = new Set(ids);
  updated.events = updated.events.filter((e) => !removeIds.has(e.id));
  invalidateApproval(updated, "Approved snapshot preserved before segment delete");
  updated.updatedAt = new Date().toISOString();
  updated.validation = validateAVTimeline(updated, production, ctx);
  updated.status = updated.validation.status === "failed" ? "generated" : "validated";
  return updated;
}

/** Replace the full timeline for client-side undo/redo while keeping the server-owned clock. */
export function replaceAVTimeline(timeline, production, incoming, ctx = null) {
  if (!incoming || incoming.productionId !== production.id) {
    throw new Error("Timeline belongs to a different production.");
  }
  if (!Array.isArray(incoming.events) || !Array.isArray(incoming.tracks) || incoming.tracks.length !== AV_TRACK_BLUEPRINTS.length) {
    throw new Error(`A complete ${AV_TRACK_BLUEPRINTS.length}-track timeline snapshot is required.`);
  }
  if (incoming.clock.masterAudioId !== timeline.clock.masterAudioId) {
    throw new Error("The master audio clock cannot be replaced.");
  }

  const authoritativeById = new Map(timeline.events.map((event) => [event.id, event]));
  const comparable = (event) => JSON.stringify({
    label: event.label,
    description: event.description,
    eventType: event.eventType,
    startSec: event.startSec,
    endSec: event.endSec,
    confidence: event.confidence,
    estimated: event.estimated,
    origin: event.origin,
    payload: event.payload,
  });

  const updated = structuredClone(incoming);
  updated.id = timeline.id;
  updated.productionId = production.id;
  updated.clock = structuredClone(timeline.clock);
  updated.createdAt = timeline.createdAt;
  updated.updatedAt = new Date().toISOString();
  for (const event of updated.events) {
    const track = updated.tracks.find((t) => t.id === event.trackId);
    if (!track) {
      throw new Error(`Event ${event.id} references an unknown track.`);
    }
    if (!Number.isFinite(event.startSec) || !Number.isFinite(event.endSec)) {
      throw new Error(`Event ${event.id} has an invalid timestamp.`);
    }
    const range = normalizeTimeRangeSec(
      event.startSec,
      event.endSec,
      updated.clock.audioDurationSec,
      updated.clock.frameRate
    );
    event.startSec = range.startSec;
    event.endSec = range.endSec;
    Object.assign(event, clockFields(range.startSec, range.endSec, updated.clock));
    event.payload.timecodeIn = formatFrameTimecode(event.startSec, updated.clock.frameRate);
    event.payload.timecodeOut = formatFrameTimecode(event.endSec, updated.clock.frameRate);
    if (track.locked) {
      const authoritative = authoritativeById.get(event.id);
      if (!authoritative || comparable(authoritative) !== comparable(event)) {
        throw new Error(`Event ${event.id} is on a locked track.`);
      }
    }
  }

  // A full snapshot is an edit, not a way to resurrect or mutate an approved
  // package.
  updated.versions = structuredClone(timeline.versions ?? []);
  const hadApprovedSnapshot = timeline.approval.status === "approved" && Boolean(timeline.approvedPackage);
  if (hadApprovedSnapshot && timeline.approvedPackage) {
    updated.versions.push({
      version: timeline.version,
      createdAt: timeline.updatedAt,
      note: "Approved snapshot preserved before timeline replacement",
      package: timeline.approvedPackage,
    });
  }
  updated.versions = Array.from(
    new Map(updated.versions.map((entry) => [entry.version, entry])).values()
  ).sort((a, b) => a.version - b.version);
  updated.version = timeline.version + 1;
  updated.approval.status = "pending";
  updated.approval.approvedAt = null;
  updated.approval.gates = AV_APPROVAL_GATES.map((g) => ({ ...g, approved: false, approvedAt: null }));
  updated.approval.acknowledgedWarningIds = [];
  updated.approval.downstreamOutdated = true;
  updated.approvedPackage = null;
  updated.validation = null;
  updated.validation = validateAVTimeline(updated, production, ctx);
  updated.status = updated.validation.status === "failed" ? "generated" : "validated";
  return updated;
}

export function approveAVTimeline(timeline, production, payload, ctx = null) {
  const updated = structuredClone(timeline);
  const required = AV_APPROVAL_GATES.map((g) => g.id);
  const approvedGates = new Set(payload.approvedGateIds ?? []);
  for (const gate of updated.approval.gates) {
    if (approvedGates.has(gate.id) || gate.approved) {
      gate.approved = true;
      gate.approvedAt = gate.approvedAt ?? new Date().toISOString();
    }
  }
  updated.approval.acknowledgedWarningIds = payload.acknowledgedWarningIds ?? updated.approval.acknowledgedWarningIds;
  updated.validation = validateAVTimeline(updated, production, ctx);
  // Rebuild warnings after acknowledgement so the status reflects explicit
  // acknowledgement.
  updated.validation.acknowledgedWarningIds = updated.approval.acknowledgedWarningIds;
  updated.validation.status = updated.validation.errors.length
    ? "failed"
    : updated.validation.warnings.some((w) => !updated.approval.acknowledgedWarningIds.includes(w.id))
      ? "passed_with_warnings"
      : "passed";

  const unapproved = required.filter((id) => !updated.approval.gates.find((g) => g.id === id)?.approved);
  if (unapproved.length) {
    throw new Error(`Approval blocked — pending gates: ${unapproved.join(", ")}.`);
  }
  if (updated.validation.errors.length) {
    throw new Error(`Approval blocked — ${updated.validation.errors.length} validation error(s) remain.`);
  }
  if (updated.validation.status === "passed_with_warnings") {
    throw new Error("Approval blocked — acknowledge all warnings before approving the master timeline.");
  }

  if (updated.approval.status === "approved") {
    updated.versions.push({
      version: updated.version,
      createdAt: updated.updatedAt,
      note: "Previous approved package preserved",
      package: updated.approvedPackage,
    });
    updated.version += 1;
  }
  updated.approval.status = "approved";
  updated.approval.approvedAt = new Date().toISOString();
  updated.approval.downstreamOutdated = false;
  updated.status = "approved";
  updated.updatedAt = updated.approval.approvedAt;
  const pkg = buildProductionPackage(updated, production, true);
  const schemaErrors = validatePackageSchema(pkg);
  if (schemaErrors.length) throw new Error(`Production package schema invalid: ${schemaErrors.join("; ")}`);
  updated.approvedPackage = pkg;
  return { timeline: updated, pkg, schemaErrors };
}

export function getApprovedPackage(timeline, version) {
  if (!timeline) return null;
  if (version !== undefined) {
    if (timeline.version === version) return timeline.approvedPackage;
    const historic = (timeline.versions ?? []).find((v) => v.version === version);
    return historic?.package ?? null;
  }
  return timeline.approvedPackage;
}

export function setGateApproval(timeline, gateId, approved) {
  const updated = structuredClone(timeline);
  const gate = updated.approval.gates.find((g) => g.id === gateId);
  if (!gate) throw new Error(`Unknown approval gate: ${gateId}`);
  gate.approved = approved;
  gate.approvedAt = approved ? new Date().toISOString() : null;
  updated.updatedAt = new Date().toISOString();
  if (updated.approval.status === "approved") {
    invalidateApproval(updated, "Approval gate changed after approval");
  }
  return updated;
}

export function setTrackFlags(timeline, trackId, patch) {
  const updated = structuredClone(timeline);
  const track = updated.tracks.find((t) => t.id === trackId);
  if (!track) throw new Error(`Unknown track: ${trackId}`);
  if (typeof patch.visible === "boolean") track.visible = patch.visible;
  if (typeof patch.locked === "boolean") track.locked = patch.locked;
  if (typeof patch.collapsed === "boolean") track.collapsed = patch.collapsed;
  updated.updatedAt = new Date().toISOString();
  if (updated.approval.status === "approved") {
    invalidateApproval(updated, "Track flags changed after approval");
  }
  return updated;
}

export function timelineStatusLabel(status) {
  return String(status).replace(/_/g, " ").toUpperCase();
}

export function clockSummary(clock) {
  return `${clock.audioDurationSec.toFixed(2)}s · ${clock.frameRate}fps · ${clock.sampleRateHz}Hz · ${clock.bpm} BPM`;
}

export function quantizeTimecode(sec, frameRate) {
  return formatFrameTimecode(quantizeSecToFrame(sec, frameRate), frameRate);
}

export function eventDuration(event) {
  return round3(event.endSec - event.startSec);
}

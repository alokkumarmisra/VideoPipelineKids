// Sanskriti KIDS — Time-Aligned Lyrics & Discrepancy Audit (pure).
//
// Compares the authoritative/original lyric text of every aligned line against
// what ASR (WhisperX) actually heard, and reports discrepancies instead of
// silently replacing words. No network, no fs, no db: fully unit-testable.
//
// Data shape consumed: LyricTimelineLine[] from MasterTimelineResponse.timeline.lines,
// where each line carries lyric_text (authoritative) + heard_text (ASR) +
// confidence / low_confidence / timing / match.

import { formatTimecode } from "./timeline_view.mjs";

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => String(v ?? "").trim();
const num = (v, fb = null) => (v == null || v === "" || !Number.isFinite(Number(v)) ? fb : Number(v));

/** Collapse whitespace / case for comparison so punctuation drift isn't a false discrepancy. */
export function normalizeText(t) {
  return str(t).toLowerCase().replace(/\s+/g, " ").replace(/[.,!?;:()'"“”‘’]/g, "").trim();
}

/**
 * Decide whether a single aligned line carries a discrepancy.
 * A discrepancy exists when:
 *   - the ASR-heard text differs from the authoritative lyric text, OR
 *   - the line is low-confidence, OR
 *   - the timing is only estimated (not measured).
 */
export function lineHasDiscrepancy(line) {
  const l = line && typeof line === "object" ? line : {};
  const original = normalizeText(l.lyric_text);
  const heard = normalizeText(l.heard_text);
  const textChanged = Boolean(original && heard && original !== heard);
  const weakMatch = Boolean(l.match) && l.match !== "whisperx";
  return Boolean(textChanged || l.low_confidence === true || l.timing === "estimated" || weakMatch);
}

/** Structured discrepancy report for one line. */
export function lineDiscrepancy(line) {
  const l = line && typeof line === "object" ? line : {};
  const original = str(l.lyric_text);
  const recognized = str(l.heard_text);
  const has = lineHasDiscrepancy(l);
  const confidence = num(l.confidence);
  const confidencePct = confidence != null ? Math.round(confidence * 100) : null;
  const estimated = l.timing === "estimated" || l.estimated === true;
  const measured = l.timing === "measured";
  const source = l.match || (estimated ? "estimated" : "unknown");
  const window = {
    start: num(l.start_seconds),
    end: num(l.end_seconds),
    label: formatTimecode(num(l.start_seconds, 0)) + " → " + formatTimecode(num(l.end_seconds, 0)),
  };
  return {
    lineId: num(l.line_id),
    lineIndex: num(l.line_id),
    originalText: original,
    recognizedText: recognized,
    hasDiscrepancy: has,
    confidence: confidence,
    confidencePct: confidencePct,
    lowConfidence: Boolean(l.low_confidence),
    estimated,
    measured,
    source,
    timing: str(l.timing),
    match: str(l.match),
    language: str(l.language),
    window,
    words: arr(l.words).map((w) => ({
      word: str(w.word),
      recognizedWord: str(w.recognizedWord),
      start: num(w.start_seconds),
      end: num(w.end_seconds),
      confidence: num(w.confidence),
      timing: str(w.timing),
      discrepancy: Boolean(w.discrepancy) || (str(w.word).toLowerCase() !== str(w.recognizedWord).toLowerCase() && Boolean(str(w.recognizedWord))),
    })),
  };
}

/** Aggregate discrepancy stats across all lines. */
export function discrepancySummary(lines) {
  const list = arr(lines).map(lineDiscrepancy);
  const discrepancies = list.filter((l) => l.hasDiscrepancy).length;
  const lowConfidence = list.filter((l) => l.lowConfidence).length;
  const estimated = list.filter((l) => l.estimated).length;
  const measured = list.filter((l) => l.measured).length;
  const total = list.length;
  const pct = total ? Math.round((discrepancies / total) * 100) : 0;
  return {
    total,
    discrepancies,
    lowConfidence,
    estimated,
    measured,
    clean: total - discrepancies,
    pct,
    fullyAligned: total > 0 && discrepancies === 0 && lowConfidence === 0,
    lines: list,
  };
}

/** Human-readable method label from the analysis source method. */
export function methodLabel(sourceMethod) {
  const m = str(sourceMethod);
  if (/lyrics_plus_audio|lyrics\+audio|method.?b/i.test(m)) return "Method B (Original Lyrics + Audio)";
  if (/audio_only|method.?a/i.test(m)) return "Method A (Audio Only)";
  return "Method A (Audio Only)";
}

export { formatTimecode };

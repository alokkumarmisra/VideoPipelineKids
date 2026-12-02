// Sanskriti KIDS — Time-Aligned Lyrics & Discrepancy Audit.
//
// Ported from the Sanskriti AI Studio "Audio & Lyrics" section into the
// Synchronized Audio-Visual Timeline tab. Renders the aligned lyric lines from
// the board's WhisperX lyric timeline, flags every line where the ASR-heard
// text differs from the authoritative/original lyric text (or confidence is
// low / timing is estimated), and preserves the original text verbatim instead
// of silently replacing words. Click any line to seek the master audio; toggle
// to a per-word timing table for fine-grained inspection.
//
// Pure presentation: reads LyricTimelineLine[] and delegates save/re-align to
// the parent via onSaveLyrics. The comparison engine is lib/lyric_discrepancy.mjs.

import { useCallback, useEffect, useMemo, useState } from "react";
import { IconAlert, IconCheck, IconMusic, Spinner } from "./Icons";
import type { LyricTimelineLine } from "../api";
import {
  discrepancySummary,
  methodLabel,
} from "../../../lib/lyric_discrepancy.mjs";

type Props = {
  /** Aligned lyric lines from the lyric timeline (lyric_text = authoritative, heard_text = ASR). */
  lines: LyricTimelineLine[];
  /** Master audio duration (seconds) for clamping seeks. */
  duration: number;
  /** Seek the audio player to a timestamp. */
  onSeek: (seconds: number) => void;
  /** Authoritative/original lyric text (editable). Defaults to joined line lyric_text. */
  originalLyrics: string;
  /** Save the authoritative lyrics and re-align. */
  onSaveLyrics: (lyrics: string) => Promise<void>;
  /** Whether a save/analysis is in flight. */
  busy: boolean;
  /** Analysis source method, e.g. "whisperx" | "lyrics_plus_audio" | "audio_only". */
  sourceMethod: string | null;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function LyricDiscrepancyAudit({
  lines, duration, onSeek, originalLyrics, onSaveLyrics, busy, sourceMethod,
}: Props) {
  const summary = useMemo(() => discrepancySummary(lines), [lines]);
  const [showWordTable, setShowWordTable] = useState(false);
  const [draft, setDraft] = useState(originalLyrics);

  // Keep the draft in sync with the authoritative text the parent passes down.
  useEffect(() => {
    setDraft(originalLyrics);
  }, [originalLyrics]);

  const audioReady = Boolean(duration && duration > 0);
  const seek = useCallback((seconds: number) => {
    if (!audioReady) return;
    onSeek(clamp(seconds, 0, duration));
  }, [audioReady, duration, onSeek]);

  const discrepancies = summary.lines.filter((l) => l.hasDiscrepancy);

  return (
    <section className="avt-panel avt-audit" aria-label="Time-Aligned Lyrics & Discrepancy Audit">
      {/* Header: method + counts */}
      <div className="avt-panel-head">
        <strong>Time-Aligned Lyrics &amp; Discrepancy Audit</strong>
        <span className="hint">
          {methodLabel(sourceMethod)} · {summary.total} lines ·{" "}
          <span className={summary.discrepancies > 0 ? "avt-audit-flag" : "avt-audit-clean"}>
            {summary.discrepancies} flagged discrepanc{summary.discrepancies === 1 ? "y" : "ies"}
          </span>
          {summary.total > 0 && ` · ${summary.pct}% aligned`}
        </span>
        <span className="spacer" style={{ flex: 1 }} />
        <button
          type="button"
          className="ghost avt-audit-toggle"
          onClick={() => setShowWordTable((v) => !v)}
        >
          {showWordTable ? "Show Line View" : `Inspect Word Timings (${summary.lines.reduce((n, l) => n + l.words.length, 0)} words)`}
        </button>
      </div>

      {/* Source + audit side by side: the authoritative lyrics (left) against
          what ASR heard (right) — like the source studio's 5/7-column layout. */}
      <div className="avt-audit-cols">
        {/* Original lyrics — authoritative source, preserved verbatim */}
        <div className="avt-audit-col">
          <div className="avt-audit-source">
            <div className="avt-audit-source-head">
              <span>Original Lyrics (Authoritative Source)</span>
              <span className="hint">
                Your original text is preserved verbatim; ASR discrepancies are flagged, never silently replaced.
              </span>
            </div>
            <textarea
              aria-label="Original authoritative lyrics"
              rows={10}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={busy}
              placeholder="Paste original lyrics line-by-line…"
            />
            <div className="row" style={{ gap: 8, alignItems: "center" }}>
              <button
                type="button"
                className="ghost"
                onClick={() => void onSaveLyrics(draft)}
                disabled={busy || !draft.trim()}
                title="Save the authoritative lyrics on the board — the next WhisperX analysis aligns against this text"
              >
                {busy ? <Spinner size={12} /> : <IconCheck size={12} />} {busy ? "Saving…" : "Save & Re-Align"}
              </button>
              {busy && <span className="hint">Re-aligning against the uploaded audio…</span>}
            </div>
          </div>
        </div>

        {/* Aligned lines / word timings — what the analysis measured */}
        <div className="avt-audit-col">
          {!summary.total && audioReady ? (
            <div className="avt-audit-empty">
              <div className="avt-audit-empty-icon"><IconMusic size={24} /></div>
              <span>
                No aligned lyrics yet. Upload audio and run <b>Analyze audio</b> — the WhisperX
                alignment fills this audit from the same analysis that builds the timeline.
              </span>
            </div>
          ) : !showWordTable ? (
            <div className="avt-audit-lines">
          {summary.lines.map((line) => (
            <div
              key={`line-${line.lineId}`}
              onClick={() => line.window.start != null && seek(line.window.start)}
              className={`avt-audit-line${line.window.start != null && audioReady ? " focusable" : ""}`}
            >
              <div className="avt-audit-line-meta">
                <span className="avt-audit-line-time">
                  #{line.lineIndex} · {line.window.label}
                </span>
                <span className="avt-audit-line-side">
                  {line.language.toUpperCase()} · {line.confidencePct ?? "—"}% conf ·{" "}
                  {line.estimated ? "ESTIMATED" : line.measured ? "MEASURED" : "—"}
                </span>
              </div>
              <p className="avt-audit-line-text">{line.originalText || "(no text)"}</p>
              {line.hasDiscrepancy ? (
                <div className="avt-audit-warn">
                  <IconAlert size={13} />
                  <span>
                    {line.recognizedText
                      ? `ASR heard “${line.recognizedText}” — original lyric preserved verbatim.`
                      : line.lowConfidence
                        ? "Low-confidence alignment — review against the original lyric."
                        : "Timing estimated — verify against the audio."}
                  </span>
                </div>
              ) : (
                <div className="avt-audit-ok">
                  <IconCheck size={11} />
                  <span>Aligned cleanly to audio</span>
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="avt-audit-table-wrap">
          <table className="gen-compact-table avt-audit-table">
            <thead>
              <tr>
                <th>Word</th>
                <th>Window</th>
                <th>Conf</th>
                <th>Status</th>
                <th style={{ textAlign: "right" }}>Line</th>
              </tr>
            </thead>
            <tbody>
              {summary.lines.flatMap((line) =>
                line.words.map((w) => (
                  <tr
                    key={`word-${line.lineId}-${w.start}`}
                    onClick={() => w.start != null && seek(w.start)}
                    className={w.start != null && audioReady ? "focusable" : ""}
                  >
                    <td>{w.word}</td>
                    <td>
                      {w.start != null ? w.start.toFixed(2) : "—"}s –{" "}
                      {w.end != null ? w.end.toFixed(2) : "—"}s
                    </td>
                    <td>{w.confidence != null ? `${Math.round(w.confidence * 100)}%` : "—"}</td>
                    <td>
                      {w.discrepancy ? (
                        <span className="avt-audit-flag">Discrepancy ({w.recognizedWord || "—"})</span>
                      ) : w.timing === "estimated" ? (
                        <span className="avt-audit-muted">Estimated</span>
                      ) : (
                        <span className="avt-audit-clean">Measured</span>
                      )}
                    </td>
                    <td style={{ textAlign: "right" }} className="avt-audit-muted">#{line.lineIndex}</td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </div>
      )}
        </div>
      </div>

      {/* Flagged-line chips — quick jump to every discrepancy */}
      {discrepancies.length > 0 && !showWordTable ? (
        <div className="avt-audit-flags">
          <span className="avt-audit-flags-label">Flagged lines — click to seek</span>
          <div className="avt-issue-pills">
            {discrepancies.map((line) => (
              <button
                key={`flag-${line.lineId}`}
                type="button"
                className="avt-seg-chip warn"
                onClick={() => line.window.start != null && seek(line.window.start)}
              >
                L{line.lineIndex} · {line.window.label.replace(" → ", "–")}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default LyricDiscrepancyAudit;

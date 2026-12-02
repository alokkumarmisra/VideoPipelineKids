// Sanskriti KIDS — Time-Aligned Lyrics & Discrepancy Audit (Audio Analysis tab).
//
// Renders the aligned lyric lines from the derived master timeline, flags every
// line where ASR-heard text differs from the authoritative/original lyric text
// (or confidence is low / timing is estimated), and preserves the original text
// verbatim instead of silently replacing words. Click any line to seek the
// master audio; toggle to a per-word timing table for fine-grained inspection.
//
// Pure presentation: reads LyricTimelineLine[] from MasterTimelineResponse and
// delegates save/re-align to the parent via onSaveLyrics.

import { useCallback, useEffect, useMemo, useState } from "react";
import { IconAlert, IconCheck, IconMusic } from "./Icons";
import type { LyricTimelineLine } from "../api";
import {
  discrepancySummary,
  methodLabel,
} from "../../../lib/lyric_discrepancy.mjs";

type Props = {
  /** Aligned lyric lines from the master timeline (lyric_text = authoritative, heard_text = ASR). */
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
  /** Analysis source method, e.g. "audio_only" | "lyrics_plus_audio". */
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
    <section className="w-full space-y-6" aria-label="Time-Aligned Lyrics & Discrepancy Audit">
      {/* Header: method + counts */}
      <div className="bg-[#12161E] border border-[#232A37] rounded-lg p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-base font-semibold text-[#ECEEF2]">
            Time-Aligned Lyrics &amp; Discrepancy Audit
          </h2>
          <p className="text-xs text-[#9AA4B2]">
            {methodLabel(sourceMethod)} ·{" "}
            <span className="text-[#ECEEF2] font-mono">{summary.total} lines</span> ·{" "}
            <span className={(summary.discrepancies > 0 ? "text-amber-300" : "text-emerald-400") + " font-mono"}>
              {summary.discrepancies} flagged discrepancy{summary.discrepancies !== 1 ? "s" : ""}
            </span>
            {summary.total > 0 && ` · ${summary.pct}% aligned`}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowWordTable((v) => !v)}
          className="text-xs font-medium text-[#D99B38] hover:text-[#E5AB4D] cursor-pointer"
        >
          {showWordTable ? "Show Line View" : `Inspect Word Timings (${summary.lines.reduce((n, l) => n + l.words.length, 0)} words)`}
        </button>
      </div>

      {/* Original lyrics — authoritative source, preserved verbatim */}
      <section className="bg-[#12161E] border border-[#232A37] rounded-lg p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-[#ECEEF2]">Original Lyrics (Authoritative Source)</h3>
            <p className="text-xs text-[#9AA4B2]">
              Method B preserves your original text verbatim and flags ASR discrepancies instead of silently replacing words.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onSaveLyrics(draft)}
            disabled={busy || !draft.trim()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded bg-[#D99B38] text-[#0B0D11] text-xs font-semibold hover:bg-[#E5AB4D] disabled:opacity-50 cursor-pointer"
          >
            <IconCheck size={14} /> {busy ? "Saving…" : "Save & Re-Align"}
          </button>
        </div>
        <textarea
          aria-label="Original authoritative lyrics"
          rows={6}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          disabled={busy}
          placeholder="Paste original lyrics line-by-line…"
          className="w-full px-3 py-2.5 rounded bg-[#0B0D11] border border-[#232A37] text-sm font-mono text-[#ECEEF2] leading-relaxed focus:border-[#D99B38] disabled:opacity-60"
        />
        {busy && (
          <p className="text-xs text-[#9AA4B2]">Re-aligning against the uploaded audio…</p>
        )}
      </section>

      {!summary.total && audioReady ? (
        <div className="bg-[#0B0D11] border border-[#232A37] rounded p-6 text-center text-sm text-[#9AA4B2]">
          <div className="mb-2 flex justify-center text-[#697485]"><IconMusic size={24} /></div>
          No aligned lyrics yet. Upload audio and run <strong>Analyze Audio &amp; Build 19-Track Timeline</strong>.
        </div>
      ) : !showWordTable ? (
        <div className="divide-y divide-[#232A37] border border-[#232A37] rounded bg-[#0B0D11] max-h-[64vh] overflow-y-auto">
          {summary.lines.map((line) => (
            <div
              key={`line-${line.lineId}`}
              onClick={() => line.window.start != null && seek(line.window.start)}
              className="p-3.5 hover:bg-[#141923] cursor-pointer transition-colors space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                <span className="text-[#D99B38] tabular-nums">
                  #{line.lineIndex} · {line.window.label}
                </span>
                <span className="text-[#9AA4B2] tabular-nums">
                  {line.language.toUpperCase()} · {line.confidencePct ?? "—"}% conf ·{" "}
                  {line.estimated ? "ESTIMATED" : line.measured ? "MEASURED" : "—"}
                </span>
              </div>
              <p className="text-sm text-[#ECEEF2] font-medium">{line.originalText || "(no text)"}</p>
              {line.hasDiscrepancy ? (
                <div className="flex items-start gap-2 text-xs text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded px-2.5 py-1.5">
                  <IconAlert size={14} className="shrink-0 mt-0.5" />
                  <span>
                    {line.recognizedText
                      ? `ASR heard “${line.recognizedText}” — original lyric preserved verbatim.`
                      : line.lowConfidence
                        ? "Low-confidence alignment — review against the original lyric."
                        : "Timing estimated — verify against the audio."}
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 text-[11px] text-emerald-400">
                  <IconCheck size={12} />
                  <span>Aligned cleanly to audio</span>
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="max-h-[64vh] overflow-y-auto border border-[#232A37] rounded bg-[#0B0D11]">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#12161E] border-b border-[#232A37] text-[#9AA4B2] font-mono uppercase">
              <tr>
                <th className="px-3 py-2">Word</th>
                <th className="px-3 py-2">Window</th>
                <th className="px-3 py-2">Conf</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2 text-right">Line</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#232A37] font-mono">
              {summary.lines.flatMap((line) =>
                line.words.map((w) => (
                  <tr
                    key={`word-${line.lineId}-${w.start}`}
                    onClick={() => w.start != null && seek(w.start)}
                    className="hover:bg-[#141923] cursor-pointer"
                  >
                    <td className="px-3 py-2 font-sans text-[#ECEEF2] font-medium">{w.word}</td>
                    <td className="px-3 py-2 text-[#9AA4B2] tabular-nums">
                      {w.start != null ? w.start.toFixed(2) : "—"}s –{" "}
                      {w.end != null ? w.end.toFixed(2) : "—"}s
                    </td>
                    <td className="px-3 py-2 text-[#9AA4B2] tabular-nums">
                      {w.confidence != null ? Math.round(w.confidence * 100) + "%" : "—"}
                    </td>
                    <td className="px-3 py-2">
                      {w.discrepancy ? (
                        <span className="text-amber-300">Discrepancy ({w.recognizedWord || "—"})</span>
                      ) : w.timing === "estimated" ? (
                        <span className="text-[#9AA4B2]">Estimated</span>
                      ) : (
                        <span className="text-emerald-400">Measured</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right text-[#697485]">#{line.lineIndex}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Discrepancy detail strip (quick jump to flagged lines) */}
      {discrepancies.length > 0 && !showWordTable ? (
        <section className="bg-[#12161E] border border-[#232A37] rounded-lg p-4 space-y-2">
          <h3 className="text-xs font-semibold text-amber-300 uppercase tracking-wider">
            Flagged lines — click to seek
          </h3>
          <div className="flex flex-wrap gap-2">
            {discrepancies.map((line) => (
              <button
                key={`flag-${line.lineId}`}
                type="button"
                onClick={() => line.window.start != null && seek(line.window.start)}
                className="px-2.5 py-1.5 rounded bg-amber-950/40 border border-amber-500/30 text-xs text-amber-200 hover:bg-amber-900/60 cursor-pointer"
              >
                L{line.lineIndex} · {line.window.label.replace(" → ", "–")}
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </section>
  );
}

export default LyricDiscrepancyAudit;

// Types for the pure discrepancy-audit helpers ../frontend/src/components/
// LyricDiscrepancyAudit.tsx consumes.

/** Structured discrepancy report for one aligned lyric line. */
export interface LyricLineDiscrepancy {
  lineId: number | null;
  lineIndex: number | null;
  originalText: string;
  recognizedText: string;
  hasDiscrepancy: boolean;
  confidence: number | null;
  confidencePct: number | null;
  lowConfidence: boolean;
  estimated: boolean;
  measured: boolean;
  source: string;
  timing: string;
  match: string;
  language: string;
  window: {
    start: number | null;
    end: number | null;
    label: string;
  };
  words: {
    word: string;
    recognizedWord: string;
    start: number | null;
    end: number | null;
    confidence: number | null;
    timing: string;
    discrepancy: boolean;
  }[];
}

/** Aggregate discrepancy stats across all aligned lines. */
export interface DiscrepancySummary {
  total: number;
  discrepancies: number;
  lowConfidence: number;
  estimated: number;
  measured: number;
  clean: number;
  pct: number;
  fullyAligned: boolean;
  lines: LyricLineDiscrepancy[];
}

/** Collapse whitespace / case for comparison so punctuation drift isn't a false discrepancy. */
export function normalizeText(text: unknown): string;
/** Decide whether a single aligned line carries a discrepancy. */
export function lineHasDiscrepancy(line: unknown): boolean;
/** Structured discrepancy report for one line. */
export function lineDiscrepancy(line: unknown): LyricLineDiscrepancy;
/** Aggregate discrepancy stats across all lines. */
export function discrepancySummary(lines: unknown): DiscrepancySummary;
/** Human-readable method label from the analysis source method. */
export function methodLabel(sourceMethod: unknown): string;
/** HH:MM:SS.mmm — the same clock display used by the ruler and the toolbar. */
export function formatTimecode(seconds: number, withMs?: boolean): string;

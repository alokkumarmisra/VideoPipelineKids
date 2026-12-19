// Deterministic global alignment: 188 lyric lines <-> 439 WhisperX transcript words.
// Produces honest per-line windows: matched lines anchor on real word timings,
// unmatched lines interpolate between their matched neighbours.
// Prints a report; writes nothing.
import fs from "node:fs";

const BOARD = "director/shiv_tandav_new_story.json";
const board = JSON.parse(fs.readFileSync(BOARD, "utf8"));
const tl = board.lyric_timeline;
const lines = tl.lines;
const words = [];
for (const seg of tl.whisper.segments || []) {
  for (const w of seg.words || []) {
    if (Number.isFinite(w.start_seconds) && Number.isFinite(w.end_seconds) && (w.word || "").trim())
      words.push({ word: String(w.word).trim(), start: w.start_seconds, end: w.end_seconds, score: w.confidence });
  }
}
words.sort((a, b) => a.start - b.start);
console.log("words:", words.length, "lines:", lines.length);

// --- tokenization -----------------------------------------------------------
const DEV_ONLY = (s) => String(s).replace(/[^\u0900-\u097F]/gu, "");
const norm = (s) => DEV_ONLY(s)
  .replace(/[\u200C\u200D]/g, "")   // ZWJ/ZWNJ
  .replace(/[\u0902\u0901]/g, "")   // anusvara / candrabindu
  .replace(/\u093C/g, "");          // nukta
const lev = (a, b) => {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
};
const sim = (a, b) => {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const d = lev(a, b), L = Math.max(a.length, b.length);
  const s = 1 - d / L;
  if (L >= 4 && s >= 0.6) return Math.min(0.9, s);
  if (L === 3 && d <= 1) return 0.8;
  if (L <= 2 && d === 1) return 0.6;
  if (L >= 4 && (a.startsWith(b) || b.startsWith(a)) && Math.min(a.length, b.length) >= 3) return 0.85;
  return 0;
};

// lyric tokens with line ownership
const lyricToks = [];
lines.forEach((l, li) => {
  const toks = String(l.lyric_text || "").split(/\s+/).map(DEV_ONLY).filter(Boolean).map(norm);
  for (const t of toks) lyricToks.push({ tok: t, line: li });
});
const wordToks = words.map((w) => ({ tok: norm(w.word), w }));
console.log("lyric tokens:", lyricToks.length, "word tokens:", wordToks.length);

// --- DP (Needleman-Wunsch) --------------------------------------------------
const GAP_W = 0.06;   // transcript word not claimed by any lyric token
const GAP_L = 0.22;   // lyric token not heard by ASR
const N = lyricToks.length, M = wordToks.length;
const NEG = -1e9;
// score[i][j]: best score using first i lyric tokens and first j words
const score = Array.from({ length: N + 1 }, () => new Float64Array(M + 1));
const bt = Array.from({ length: N + 1 }, () => new Uint8Array(M + 1)); // 1=diag 2=skipWord 3=skipLyric
for (let i = 1; i <= N; i++) { score[i][0] = score[i - 1][0] - GAP_L; bt[i][0] = 3; }
for (let j = 1; j <= M; j++) { score[0][j] = score[0][j - 1] - GAP_W; bt[0][j] = 2; }
for (let i = 1; i <= N; i++) {
  const lt = lyricToks[i - 1].tok;
  for (let j = 1; j <= M; j++) {
    const s = sim(lt, wordToks[j - 1].tok);
    const diag = score[i - 1][j - 1] + (s > 0 ? s : -0.35);
    const sw = score[i][j - 1] - GAP_W;
    const sl = score[i - 1][j] - GAP_L;
    let best = diag, b = 1;
    if (sw > best) { best = sw; b = 2; }
    if (sl > best) { best = sl; b = 3; }
    score[i][j] = best; bt[i][j] = b;
  }
}
// traceback
const matched = []; // {li, wj}
let i = N, j = M;
while (i > 0 || j > 0) {
  const b = (i > 0 && j > 0) ? bt[i][j] : (j > 0 ? 2 : 3);
  if (b === 1) { if (sim(lyricToks[i - 1].tok, wordToks[j - 1].tok) > 0) matched.push({ li: lyricToks[i - 1].line, wj: j - 1 }); i--; j--; }
  else if (b === 2) j--;
  else i--;
}
matched.reverse();

// per-line aggregates
const perLine = lines.map(() => ({ hits: 0, toks: 0, words: [] }));
lyricToks.forEach((t) => perLine[t.line].toks++);
for (const m of matched) { perLine[m.li].hits++; perLine[m.li].words.push(wordToks[m.wj].w); }

// --- windows ----------------------------------------------------------------
const DUR = tl.duration_seconds || board.input.targetSeconds || 446.76;
const out = [];
for (let li = 0; li < lines.length; li++) {
  const p = perLine[li];
  const ratio = p.toks ? p.hits / p.toks : 0;
  let window = null, quality = "estimated";
  if (p.hits > 0 && ratio >= 0.4) {
    const start = Math.min(...p.words.map((w) => w.start));
    const end = Math.max(...p.words.map((w) => w.end));
    const span = end - start;
    const cap = Math.max(8, p.toks * 3);
    if (span <= cap) { window = [start, end]; quality = "measured"; }
  }
  out.push({ li, quality, window, hits: p.hits, toks: p.toks });
}
// interpolate unmatched between anchors
const anchors = out.filter((o) => o.quality === "measured");
console.log("measured lines:", anchors.length, "/", lines.length);
let cursor = 0;
for (let k = 0; k < out.length; k++) {
  const o = out[k];
  if (o.quality === "measured") { cursor = o.window[1]; continue; }
  const nextA = out.slice(k + 1).find((x) => x.quality === "measured");
  const from = cursor, to = nextA ? nextA.window[0] : DUR;
  const between = out.slice(k, nextA ? out.indexOf(nextA) : out.length);
  const tot = between.reduce((s, x) => s + Math.max(1, lines[x.li] ? String(lines[x.li].lyric_text || "").split(/\s+/).filter(Boolean).length : 1), 0);
  let acc = from;
  for (const b of between) {
    const n = Math.max(1, String(lines[b.li].lyric_text || "").split(/\s+/).filter(Boolean).length);
    const share = (to - from) * (n / tot);
    b.window = [Math.min(acc, DUR), Math.min(acc + share, DUR)];
    b.quality = "estimated";
    acc += share;
  }
  k = out.indexOf(between[between.length - 1]);
}

// --- validation report ------------------------------------------------------
let mono = true, prevEnd = -1, overlaps = 0;
for (const o of out) {
  if (!o.window) { mono = false; continue; }
  if (o.window[0] < prevEnd - 0.01) overlaps++;
  prevEnd = o.window[1];
}
console.log("monotonic+nonoverlap:", mono, "overlap count:", overlaps);
console.log("first:", out[0].window, "last:", out[out.length - 1].window);
// sample: lines with hits but demoted
const demoted = out.filter((o) => o.quality === "estimated" && o.hits > 0);
console.log("matched-but-demoted (span cap):", demoted.length);
for (const o of demoted.slice(0, 10)) console.log("  line", o.li + 1, o.hits + "/" + o.toks, JSON.stringify(lines[o.li].lyric_text).slice(0, 40));
console.log("--- sample aligned lines:");
for (const idx of [0, 1, 2, 3, 4, 5, 6, 7, 11, 29, 34, 39, 51, 60, 99, 187]) {
  const o = out[idx];
  console.log(" L" + (idx + 1), o.quality, o.window ? o.window.map((x) => x.toFixed(2)).join("-") : "-", "|", String(lines[idx].lyric_text || "").slice(0, 42), o.hits ? "(" + o.hits + "/" + o.toks + " tok)" : "");
}
fs.writeFileSync("wx_align_result.json", JSON.stringify({ lines: out.map((o) => ({ line_id: lines[o.li].line_id, quality: o.quality, window: o.window, hits: o.hits, toks: o.toks })) }, null, 1));
console.log("wrote wx_align_result.json");

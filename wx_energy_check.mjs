// Decode the song at low rate and print RMS energy per region of interest.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const board = JSON.parse(fs.readFileSync("director/shiv_tandav_new_story.json", "utf8"));
const audio = board.input.sourceAudio?.file || board.input.whisperxAudio?.file;
const path = audio && audio.startsWith("director/") ? audio : "director/" + String(audio || "").replace(/^.*[\\\/]/, "");
console.log("audio:", path, fs.existsSync(path));

const RAW = "audio_16k.f32";
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", path, "-ac", "1", "-ar", "16000", "-f", "f32le", RAW], { stdio: "inherit" });
const buf = fs.readFileSync(RAW);
const n = buf.length / 4;
const sr = 16000;
const dur = n / sr;
console.log("decoded seconds:", dur.toFixed(2));

const rmsOf = (a, b) => {
  const i0 = Math.max(0, Math.floor(a * sr)), i1 = Math.min(n, Math.ceil(b * sr));
  let s = 0, cnt = 0;
  for (let i = i0; i < i1; i++) { const v = buf.readFloatLE(i * 4); s += v * v; cnt++; }
  return Math.sqrt(s / Math.max(1, cnt));
};
const ref = rmsOf(47, 65); // known singing region
console.log("reference singing RMS (47-65s):", ref.toFixed(4));
const gaps = [
  [27.64, 40.54], [65.52, 69.71], [93.05, 99.06], [121.84, 126.6], [150.81, 154.39],
  [163.64, 164.02], [180.55, 184.06], [195.55, 198.44], [218.11, 226.98], [249.05, 254.55],
  [283.42, 286.33], [308.65, 318.25], [334.3, 347.11], [373.08, 388.33], [395.2, 425.76], [444.86, 446.76],
];
for (const [a, b] of gaps) {
  const r = rmsOf(a, b);
  console.log(`gap ${a.toFixed(2)}-${b.toFixed(2)} (${(b - a).toFixed(1)}s): RMS ${r.toFixed(4)}  ${(100 * r / ref).toFixed(0)}% of singing ref`);
}
fs.rmSync(RAW, { force: true });

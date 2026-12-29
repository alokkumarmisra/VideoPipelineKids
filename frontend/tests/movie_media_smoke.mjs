// Phase 5 live smoke test — Movie shot media (keyframe -> clip -> audio).
//
// Runs against a REAL server (npm run serve) with a REAL ComfyUI box. It
// creates its own throwaway movie project, renders a keyframe, approves it,
// then queues a clip AND a second keyframe back to back to prove the single
// sequential media queue never runs two renders at once. The speech provider
// is probed for real: if edge-tts is missing the API must answer 503 with an
// install hint (documented as a limitation, never faked as success).
//
// Run: node frontend/tests/movie_media_smoke.mjs   (server must be up)
// Exit 0 = every assertion held.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = process.env.SMOKE_BASE || "http://localhost:8790";
const env = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
const envOf = (key) => (env.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1] || "").trim().replace(/^"|"$/g, "");

let cookie = "";
const failures = [];
const notes = [];
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(label);
};
const call = async (route, method = "GET", body) => {
  const response = await fetch(`${BASE}${route}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
  return { status: response.status, data, setCookie: response.headers.get("set-cookie") || "" };
};

// ---------------------------------------------------------------- login
const login = await call("/api/login", "POST", { username: envOf("LOGIN_USER") || "admin", password: envOf("LOGIN_PASS") || "admin" });
if (login.status !== 200) { console.error("login failed", login.status, login.data); process.exit(1); }
cookie = (login.setCookie.match(/^[^;]+/) || [""])[0];
console.log(`logged in as ${login.data.user}`);

// ------------------------------------------------- provider availability
const caps = await call("/api/movie/media-capabilities");
check(caps.status === 200, "GET /api/movie/media-capabilities", `HTTP ${caps.status}`);
const cap = caps.data || {};
console.log("capabilities:", JSON.stringify(cap, null, 1));
check(cap.image?.available === true, "image provider (ComfyUI) reported available", cap.image?.detail || "");
check(cap.video?.available === true && !!cap.video?.model, "video provider reports the model read from the real workflow file", cap.video?.model || cap.video?.detail || "");
check(typeof cap.audio?.available === "boolean" && (cap.audio.available ? true : /edge-tts/.test(cap.audio.detail || "")),
  "speech provider reports its REAL availability", cap.audio?.available ? "installed" : `unavailable: ${cap.audio?.detail}`);

// ------------------------------------------------------ project + blueprint
const title = `Phase5 Smoke ${Date.now()}`;
const created = await call("/api/movie/projects", "POST", { title });
check(created.status === 201, "create throwaway movie project", created.data?.movie_id || JSON.stringify(created.data));
const movieId = created.data.movie_id;
const sceneId = `${movieId}_SC01`, shotId = `${sceneId}_SH01`;
const production = await call(`/api/movie/projects/${movieId}/production`, "PUT", {
  screenplay: { logline: "Smoke test", screenplay_text: "FADE IN" },
  scenes: [{ scene_id: sceneId, scene_number: 1, title: "The Ridge", location: "Smoke Ridge", time_of_day: "dawn",
    duration_seconds: 8, summary: "A lone walker crosses the ridge at dawn.",
    shots: [{ shot_id: shotId, shot_number: 1, character_ids: [], action: "walks across the ridge",
      duration_seconds: 6, dialogue: "", camera_angle: "wide", camera_movement: "pan", shot_size: "wide",
      lighting: "dawn", composition: "centered" }],
    state_snapshots: [] }],
});
check(production.status === 200, "save the Phase 3 production blueprint", `HTTP ${production.status}`);

// --------------------------------------- locked location reference (Phase 4)
const asset = await call(`/api/movie/projects/${movieId}/environment-assets`, "POST",
  { kind: "location", name: "Smoke Ridge", description: "A bare stone ridge under dawn light", aliases: ["smoke ridge"] });
check(asset.status === 201 || asset.status === 200, "register the location", `HTTP ${asset.status}`);
const projectView = await call(`/api/movie/projects/${movieId}`);
const assetId = (projectView.data?.environment_assets || []).find((a) => a.name === "Smoke Ridge")?.asset_id || asset.data?.asset_id;
check(!!assetId, "location row persisted", assetId || JSON.stringify(asset.data));
const sample = fs.readdirSync(path.join(ROOT, "outputs")).flatMap((dir) => {
  try { return fs.readdirSync(path.join(ROOT, "outputs", dir)).filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f)).map((f) => path.join(ROOT, "outputs", dir, f)); }
  catch { return []; }
})[0];
if (!sample) { console.error("no sample image found under outputs/"); process.exit(1); }
const dataUrl = `data:image/png;base64,${fs.readFileSync(sample).toString("base64")}`;
const ref = await call(`/api/movie/environment-assets/${assetId}/reference`, "POST", { data_url: dataUrl });
check(ref.status === 200 || ref.status === 201, "upload the location reference", `HTTP ${ref.status}`);
const approved = await call(`/api/movie/environment-assets/${assetId}/reference/approve`, "POST", {});
check(approved.status === 200, "approve the location reference", `HTTP ${approved.status}`);
const locked = await call(`/api/movie/environment-assets/${assetId}/lock`, "POST", {});
check(locked.status === 200, "lock the location identity", `HTTP ${locked.status}`);

// ------------------------------------------------------------ keyframe (image)
const kf = await call(`/api/movie/shots/${shotId}/keyframe`, "POST", {});
check(kf.status === 202, "queue the shot keyframe", `HTTP ${kf.status} ${kf.data?.error || ""}`);
const pollJobs = async (deadlineMs) => {
  const seenRunning = new Set();
  let maxParallel = 0, snapshot = { jobs: [], assets: [] };
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    const res = await call(`/api/movie/projects/${movieId}/jobs`);
    snapshot = res.data || { jobs: [], assets: [] };
    const running = (snapshot.jobs || []).filter((j) => j.status === "running").map((j) => j.job_id);
    running.forEach((id) => seenRunning.add(id));
    maxParallel = Math.max(maxParallel, running.length);
    if (!(snapshot.jobs || []).some((j) => ["queued", "running"].includes(j.status))) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { snapshot, maxParallel };
};
let { snapshot } = await pollJobs(300_000);
const keyframe = (snapshot.assets || []).find((a) => a.kind === "keyframe");
check(!!keyframe && keyframe.status === "review", "keyframe rendered and landed in review",
  keyframe ? `v${keyframe.version} ${keyframe.file_path}` : JSON.stringify((snapshot.jobs || []).map((j) => [j.kind, j.status, j.error])));
check(!!keyframe && keyframe.provider === "comfyui" && !!keyframe.model, "keyframe carries real provider/model metadata",
  keyframe ? `${keyframe.provider} · ${keyframe.workflow} · ${keyframe.model}` : "");

// ------------------------------------------------------------ approve -> clip
if (keyframe) {
  const okApprove = await call(`/api/movie/shot-assets/${keyframe.asset_id}/approve`, "POST", {});
  check(okApprove.status === 200, "approve the keyframe (media approval gate)", `HTTP ${okApprove.status}`);
}
const clip = await call(`/api/movie/shots/${shotId}/clip`, "POST", {});
check(clip.status === 202, "queue the shot clip from the APPROVED keyframe", `HTTP ${clip.status} ${clip.data?.error || ""}`);
check(clip.data?.model === cap.video?.model, "clip job model matches the model read from the workflow file", clip.data?.model || "");

// -------- a second keyframe queued behind the clip: prove the serial queue
const kf2 = await call(`/api/movie/scenes/${sceneId}/generate`, "POST", { kinds: ["keyframe"] });
check(kf2.status === 202 && (kf2.data.queued || []).length === 1, "scene-level generate queues the scene's keyframes",
  `HTTP ${kf2.status} queued=${(kf2.data.queued || []).length} skipped=${(kf2.data.skipped || []).length}`);

const polled = await pollJobs(900_000);
snapshot = polled.snapshot;
check(polled.maxParallel <= 1, "never two renders at once (single sequential media queue)", `max parallel running = ${polled.maxParallel}`);
const clipAsset = (snapshot.assets || []).find((a) => a.kind === "clip");
check(!!clipAsset, "clip rendered as a new shot asset version", clipAsset ? `v${clipAsset.version} ${clipAsset.file_path}` : JSON.stringify((snapshot.jobs || []).map((j) => [j.kind, j.status, String(j.error || "").slice(0, 160)])));
const keyframes = (snapshot.assets || []).filter((a) => a.kind === "keyframe");
check(keyframes.length >= 2, "regeneration produced a NEW keyframe version (no overwrite)", keyframes.map((k) => `v${k.version}`).join(","));
if (clipAsset) {
  const file = path.resolve(ROOT, clipAsset.file_path);
  check(fs.existsSync(file) && fs.statSync(file).size > 10_000, "clip file exists on disk", `${clipAsset.file_path} (${fs.existsSync(file) ? fs.statSync(file).size : 0} bytes)`);
  if (fs.existsSync(file)) {
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration,format_name", "-of", "json", file], { encoding: "utf8" });
    const out = probe.stdout || "";
    check(!probe.error && /"format_name"/.test(out), "clip is a real container (ffprobe)", out.replace(/\s+/g, " ").slice(0, 200));
    notes.push(`clip ffprobe: ${out.replace(/\s+/g, " ").slice(0, 300)}`);
  }
  check(clipAsset.settings?.duration > 0 && clipAsset.settings?.fps > 0, "clip settings persisted on the asset",
    JSON.stringify(clipAsset.settings));
}

// ------------------------------------------------------------- audio honesty
const audio = await call(`/api/movie/shots/${shotId}/audio`, "POST", { kind: "dialogue" });
if (cap.audio?.available) {
  check(audio.status === 202, "audio job queued (edge-tts installed)", `HTTP ${audio.status} ${audio.data?.error || ""}`);
} else {
  check(audio.status === 503 && /edge-tts/.test(audio.data?.error || ""), "speech provider honestly refused (503) while edge-tts is absent",
    `HTTP ${audio.status} ${audio.data?.error || ""}`);
}
const badKind = await call(`/api/movie/shots/${shotId}/audio`, "POST", { kind: "song" });
check(badKind.status === 400, "unsupported audio kind rejected", `HTTP ${badKind.status} ${badKind.data?.error || ""}`);
// The clip gate must refuse a shot with no approved keyframe.
const noKeyframeShot = `${sceneId}_SH02`;
const second = await call(`/api/movie/projects/${movieId}/production`, "PUT", {
  screenplay: { logline: "Smoke test", screenplay_text: "FADE IN" },
  scenes: [{ scene_id: sceneId, scene_number: 1, title: "The Ridge", location: "Smoke Ridge", time_of_day: "dawn",
    duration_seconds: 8, summary: "A lone walker crosses the ridge at dawn.",
    shots: [{ shot_id: shotId, shot_number: 1, character_ids: [], action: "walks across the ridge", duration_seconds: 6, dialogue: "", camera_angle: "wide", camera_movement: "pan", shot_size: "wide", lighting: "dawn", composition: "centered" },
      { shot_id: noKeyframeShot, shot_number: 2, character_ids: [], action: "stops", duration_seconds: 3, dialogue: "", camera_angle: "wide", camera_movement: "static", shot_size: "wide", lighting: "dawn", composition: "centered" }],
    state_snapshots: [] }],
});
check(second.status === 200, "add a second shot without a keyframe", `HTTP ${second.status}`);
const noGate = await call(`/api/movie/shots/${noKeyframeShot}/clip`, "POST", {});
check(noGate.status === 409 && /Approve a keyframe/.test(noGate.data?.error || ""), "clip refused without an approved keyframe", `HTTP ${noGate.status} ${noGate.data?.error || ""}`);

// ------------------------------------------------------------------ cleanup
const { DatabaseSync } = await import("node:sqlite");
try {
  const db = new DatabaseSync(path.join(ROOT, "data", "movie.sqlite"));
  db.prepare("DELETE FROM movie_projects WHERE movie_id=?").run(movieId);
  db.close();
  notes.push(`cleaned up ${movieId}`);
} catch (error) { notes.push(`cleanup failed: ${error.message}`); }

console.log("\n--- notes ---");
for (const note of notes) console.log(`· ${note}`);
console.log(failures.length ? `\n${failures.length} FAILURE(S):\n- ${failures.join("\n- ")}` : "\nALL SMOKE CHECKS PASSED");
process.exit(failures.length ? 1 : 0);

// Phase 5 — Movie shot media (clip + narration/dialogue) production.
// PURE helper tests + store/queue contract tests. NOTHING here fakes a
// provider: the edge-tts probe test asserts honesty, not availability.
import test from "node:test";
import assert from "node:assert/strict";
import { movieDb, createMovieProject, saveMovieProduction, createMovieJob, updateMovieJob, addMovieShotAsset, listMovieShotAssets, nextQueuedMovieJob, cancelMovieJob, retryMovieJob, nextMovieAssetVersion, approvedMovieShotAsset, reviewMovieShotAsset } from "../frontend/movieStore.mjs";
import { normalizeMovieClipSettings, buildMovieClipPrompt, movieDialogueSpeaker, movieDialogueText, buildMovieAudioPlan, MOVIE_CLIP_DEFAULTS, MOVIE_AUDIO_KINDS } from "../lib/movie.mjs";
import { edgeTtsAvailable } from "../lib/tts.mjs";

function shotFixture(label) {
  const project = createMovieProject(`movie-media-${label}-${Date.now()}`);
  const sceneId = `${project.movie_id}_SC01`, shotId = `${sceneId}_SH01`;
  const saved = saveMovieProduction(project.movie_id, { logline: "A lantern is carried uphill", screenplay_text: "FADE IN" }, [{
    scene_id: sceneId, scene_number: 1, title: "The Ridge", location: "Stone Ridge", time_of_day: "dawn",
    duration_seconds: 8, summary: "Rani climbs the ridge while the lantern light fades.",
    shots: [{ shot_id: shotId, shot_number: 1, character_ids: [], action: "climbs the ridge holding the lantern",
      duration_seconds: 6, dialogue: "Rani: I will carry the light.", camera_angle: "low angle",
      camera_movement: "push in", shot_size: "medium", lighting: "dawn glow", composition: "rule of thirds" }],
    state_snapshots: [],
  }]);
  return { project, scenes: saved.scenes, sceneId, shotId };
}

test("Movie clip settings clamp to what the installed LTX graph can render", () => {
  // Defaults come from the shot's own duration — never an invented number.
  assert.deepEqual(normalizeMovieClipSettings({}, { duration_seconds: 6 }),
    { duration: 6, fps: 16, megapixels: 0.5, ratio: "16:9 (Widescreen)" });
  assert.equal(normalizeMovieClipSettings({}, {}).duration, MOVIE_CLIP_DEFAULTS.duration);
  const over = normalizeMovieClipSettings({ duration: 999, fps: 999, megapixels: 9 }, {});
  assert.equal(over.duration, MOVIE_CLIP_DEFAULTS.maxDuration);
  assert.equal(over.fps, MOVIE_CLIP_DEFAULTS.maxFps);
  assert.equal(over.megapixels, 1);
  const under = normalizeMovieClipSettings({ duration: 1, fps: 1, megapixels: 0.001 }, {});
  assert.equal(under.duration, MOVIE_CLIP_DEFAULTS.minDuration);
  assert.equal(under.fps, MOVIE_CLIP_DEFAULTS.minFps);
  assert.equal(under.megapixels, 0.1);
  // A caller-supplied ratio passes through; a blank one does not.
  assert.equal(normalizeMovieClipSettings({ ratio: "9:16 (Portrait Widescreen)" }, {}).ratio, "9:16 (Portrait Widescreen)");
  assert.equal(normalizeMovieClipSettings({ ratio: "   " }, {}).ratio, MOVIE_CLIP_DEFAULTS.ratio);
});

test("The clip prompt animates the keyframe and never re-describes the cast", () => {
  const { project, scenes, shotId } = shotFixture("prompt");
  try {
    const scene = scenes[0], shot = scene.shots[0];
    // The scene summary is deliberately free of cast names so the assertion
    // below proves the CAST LIST itself is never rendered into a motion prompt.
    const prompt = buildMovieClipPrompt({ shot: { ...shot, character_ids: ["CHAR_001"], characters: ["Rani"] },
      scene: { ...scene, summary: "The lantern light fades on the ridge." } });
    assert.match(prompt, /ACTION: climbs the ridge/);
    assert.match(prompt, /CAMERA: medium, low angle, push in/);
    assert.match(prompt, /LIGHT AND COMPOSITION: dawn glow; rule of thirds/);
    // Identity lives in the approved keyframe, not in the motion prompt.
    assert.match(prompt, /Animate only this keyframe/);
    assert.doesNotMatch(prompt, /CHAR_001/);
    assert.doesNotMatch(prompt, /Rani/);
    // Scene context is carried so geography stays stable.
    assert.match(prompt, /SCENE 1 — The Ridge/);
  } finally { movieDb.prepare("DELETE FROM movie_projects WHERE movie_id=?").run(project.movie_id); }
});

test("Dialogue strings split into speaker and spoken line", () => {
  assert.equal(movieDialogueSpeaker("Rani: I will carry the light."), "Rani");
  assert.equal(movieDialogueText("Rani: I will carry the light."), "I will carry the light.");
  assert.equal(movieDialogueSpeaker("ambient wind"), "");
  assert.equal(movieDialogueText("ambient wind"), "ambient wind");
  assert.equal(movieDialogueText(""), "");
  // A colon inside the speech is not mistaken for a speaker prefix.
  assert.equal(movieDialogueSpeaker("Note: careful: the rope frays"), "Note");
  assert.equal(movieDialogueText("Note: careful: the rope frays"), "careful: the rope frays");
});

test("The audio plan speaks only real text and never invents a line", () => {
  const { project, scenes, shotId } = shotFixture("audio");
  try {
    const scene = scenes[0], shot = scene.shots[0];
    const characters = [{ character_id: "CHAR_001", name: "Rani", voice_profile: "hi-IN-SwaraNeural" }];
    const dialogue = buildMovieAudioPlan({ kind: "dialogue", shot, scene, characters });
    assert.equal(dialogue.kind, "dialogue");
    assert.equal(dialogue.text, "I will carry the light.");
    assert.equal(dialogue.speaker, "CHAR_001");
    assert.equal(dialogue.voice, "hi-IN-SwaraNeural");
    assert.equal(dialogue.source, "shot.dialogue");
    // An explicit voice wins over the character's registered voice.
    assert.equal(buildMovieAudioPlan({ kind: "dialogue", shot, scene, characters, voice: "hi-IN-MadhurNeural" }).voice, "hi-IN-MadhurNeural");
    // Narration falls back scene summary -> shot action, and says which it used.
    const narration = buildMovieAudioPlan({ kind: "narration", shot, scene, characters });
    assert.equal(narration.text, scene.summary);
    assert.equal(narration.source, "scene.summary");
    assert.equal(narration.speaker, "");
    const noSummary = buildMovieAudioPlan({ kind: "narration", shot: { ...shot }, scene: { ...scene, summary: "" }, characters });
    assert.equal(noSummary.text, shot.action);
    assert.equal(noSummary.source, "shot.action");
    // Nothing to speak -> an explicit error, never a fabricated line.
    assert.throws(() => buildMovieAudioPlan({ kind: "dialogue", shot: { ...shot, dialogue: "" }, scene, characters }), /no dialogue text/);
    assert.throws(() => buildMovieAudioPlan({ kind: "narration", shot: { ...shot, action: "" }, scene: { ...scene, summary: "" }, characters }), /no narration text/);
    assert.throws(() => buildMovieAudioPlan({ kind: "song", shot, scene, characters }), /Unsupported audio kind/);
    assert.deepEqual([...MOVIE_AUDIO_KINDS], ["narration", "dialogue"]);
  } finally { movieDb.prepare("DELETE FROM movie_projects WHERE movie_id=?").run(project.movie_id); }
});

test("Movie media jobs queue oldest-first and honour cancel/retry", () => {
  const { project, shotId } = shotFixture("queue");
  try {
    const clip = createMovieJob({ movie_id: project.movie_id, shot_id: shotId, kind: "clip", prompt: "clip prompt",
      workflow: "ltx2_5_i2v", model: "ltx-2.5-22b.safetensors", provider: "comfyui", settings: { duration: 4, fps: 16 } });
    const audio = createMovieJob({ movie_id: project.movie_id, shot_id: shotId, kind: "dialogue", prompt: "I will carry the light.",
      workflow: "edge-tts", model: "hi-IN-SwaraNeural", provider: "edge-tts", settings: { voice: "hi-IN-SwaraNeural" } });
    // Provider + settings are persisted with the job (real metadata, not guessed later).
    assert.equal(clip.provider, "comfyui");
    assert.equal(clip.settings.duration, 4);
    assert.equal(audio.provider, "edge-tts");
    assert.equal(audio.settings.voice, "hi-IN-SwaraNeural");
    // Oldest first: while the clip job is queued, the newer audio job must not
    // be picked (whatever else is queued in this database, it is older or the
    // clip job itself is picked).
    const first = nextQueuedMovieJob();
    assert.ok(first);
    assert.notEqual(first.job_id, audio.job_id);
    // A queued job cancels outright.
    assert.equal(cancelMovieJob(clip.job_id).status, "cancelled");
    // A cancelled job never re-enters the queue until it is explicitly retried.
    assert.notEqual(nextQueuedMovieJob()?.job_id, clip.job_id);
    // Retry restores the ORIGINAL prompt and settings — never a changed spec.
    const retried = retryMovieJob(clip.job_id);
    assert.equal(retried.status, "queued");
    assert.equal(retried.prompt, "clip prompt");
    assert.deepEqual(retried.settings, { duration: 4, fps: 16 });
    assert.notEqual(nextQueuedMovieJob()?.job_id, audio.job_id);
    // A running job cannot be retried; cancelling it flags the pump to kill it.
    updateMovieJob(audio.job_id, { status: "running" });
    assert.throws(() => retryMovieJob(audio.job_id), /only failed or cancelled/);
    const flagged = cancelMovieJob(audio.job_id);
    assert.equal(flagged.status, "running");
    assert.equal(flagged.error, "Cancellation requested");
    // Finished jobs are neither cancellable nor retryable.
    updateMovieJob(audio.job_id, { status: "review", asset_path: "data/movie/x/clip_v1.mp4" });
    assert.equal(cancelMovieJob(audio.job_id), null);
    assert.throws(() => retryMovieJob(audio.job_id), /only failed or cancelled/);
  } finally {
    // Never leave a queued row behind: the sequential pump would pick it up.
    for (const { job_id } of movieDb.prepare("SELECT job_id FROM movie_generation_jobs WHERE movie_id=?").all(project.movie_id)) cancelMovieJob(job_id);
    movieDb.prepare("DELETE FROM movie_projects WHERE movie_id=?").run(project.movie_id);
  }
});

test("Shot media versions never overwrite and a clip needs an APPROVED keyframe", () => {
  const { project, shotId } = shotFixture("versions");
  try {
    assert.equal(nextMovieAssetVersion(shotId, "clip"), 1);
    // The clip gate: nothing approved yet.
    assert.equal(approvedMovieShotAsset(shotId, "keyframe"), undefined);
    const job = createMovieJob({ movie_id: project.movie_id, shot_id: shotId, kind: "keyframe", prompt: "keyframe prompt", workflow: "flux", model: "flux-2-klein", provider: "comfyui", settings: { steps: 4 } });
    const v1 = addMovieShotAsset({ shot_id: shotId, job_id: job.job_id, kind: "keyframe", version: 1,
      file_path: "data/movie/Movies/x/Scenes/1/SH01/keyframe_v1.png", prompt: "keyframe prompt", workflow: "flux", model: "flux-2-klein", provider: "comfyui", settings: { steps: 4 } });
    // New media always starts in review — approval is a separate, explicit act.
    assert.equal(v1.status, "review");
    assert.equal(v1.provider, "comfyui");
    assert.deepEqual(v1.settings, { steps: 4 });
    // A regeneration is a NEW version row; the old file row survives.
    assert.equal(nextMovieAssetVersion(shotId, "keyframe"), 2);
    const job2 = createMovieJob({ movie_id: project.movie_id, shot_id: shotId, kind: "keyframe", prompt: "keyframe prompt v2", workflow: "flux", model: "flux-2-klein", provider: "comfyui" });
    const v2 = addMovieShotAsset({ shot_id: shotId, job_id: job2.job_id, kind: "keyframe", version: 2,
      file_path: "data/movie/Movies/x/Scenes/1/SH01/keyframe_v2.png", prompt: "keyframe prompt v2", workflow: "flux", model: "flux-2-klein" });
    assert.notEqual(v2.asset_id, v1.asset_id);
    // Approving the newest keyframe unlocks the clip input gate.
    reviewMovieShotAsset(v2.asset_id, "approved");
    assert.equal(approvedMovieShotAsset(shotId, "keyframe").asset_id, v2.asset_id);
    // A rejected version stays in history and never becomes the approved input.
    reviewMovieShotAsset(v1.asset_id, "rejected");
    assert.equal(approvedMovieShotAsset(shotId, "keyframe").asset_id, v2.asset_id);
    const history = listMovieShotAssets(shotId);
    assert.equal(history.length, 2);
    assert.deepEqual(history.map((row) => [row.version, row.status]).sort(), [[1, "rejected"], [2, "approved"]]);
    // An approved AUDIO row never satisfies the keyframe gate.
    const audioJob = createMovieJob({ movie_id: project.movie_id, shot_id: shotId, kind: "narration", prompt: "Rani climbs", workflow: "edge-tts", model: "hi-IN-SwaraNeural", provider: "edge-tts" });
    const narration = addMovieShotAsset({ shot_id: shotId, job_id: audioJob.job_id, kind: "narration", version: 1,
      file_path: "data/movie/Movies/x/Scenes/1/SH01/narration_v1.mp3", prompt: "Rani climbs", workflow: "edge-tts", model: "hi-IN-SwaraNeural", provider: "edge-tts" });
    reviewMovieShotAsset(narration.asset_id, "approved");
    assert.equal(approvedMovieShotAsset(shotId, "keyframe").asset_id, v2.asset_id);
  } finally {
    // Never leave a queued row behind: the sequential pump would pick it up.
    for (const { job_id } of movieDb.prepare("SELECT job_id FROM movie_generation_jobs WHERE movie_id=?").all(project.movie_id)) cancelMovieJob(job_id);
    movieDb.prepare("DELETE FROM movie_projects WHERE movie_id=?").run(project.movie_id);
  }
});

test("The speech provider reports its real availability instead of assuming it", () => {
  // ttlMs:0 forces a fresh probe. The assertion is about HONESTY: a missing
  // CLI must be reported as missing (with an install hint), never as success.
  const probe = edgeTtsAvailable({ ttlMs: 0 });
  assert.equal(typeof probe.ok, "boolean");
  assert.ok(String(probe.detail || "").trim().length > 0, "the probe must explain its result");
  if (!probe.ok) assert.match(probe.detail, /edge-tts/);
});

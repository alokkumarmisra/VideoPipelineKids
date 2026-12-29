# Phase 5 — Media Production Engine (Movie module)

**Status: implemented and live-verified** (see `PHASE_5_TEST_RESULTS.md` for the
exact run and `PHASE_5_FINAL_STATUS.md` for the honest scope boundaries).

Phase 5 renders **real media for approved shots/scenes** — keyframe images
(Flux), shot clips (LTX 2.5 i2v from the approved keyframe), and narration /
dialogue audio (Edge-TTS) — on top of the Phase 1 story draft, the Phase 2
analysis, the Phase 3 production blueprint and the Phase 4 asset registry,
**inside the existing Movie module** (`/movie` → `MoviePage.tsx` →
`/api/movie/*` → `frontend/movieStore.mjs`). No new nav, no new dashboard, no
second queue, no Phase 6/7/8 features.

---

## 1. Existing-system audit (what was reused, what was repaired, what is new)

### Reused unchanged
| Existing system | How Phase 5 uses it |
| --- | --- |
| `lib/comfy.mjs` (`run`/`queue`/`wait`/`download`/`uploadToInput` + `buildLtxGraph`) | the ONLY HTTP path to ComfyUI; the clip renderer calls `buildLtxGraph` on a clone of `workflows/ltx2_5_i2v.json` |
| `scripts/movie_keyframe.mjs` (Phase-2 image renderer) | the keyframe job kind still runs it verbatim — Phase 5 only adds the queue wrapper, gates and asset bookkeeping |
| `frontend/movieStore.mjs` (`movie_generation_jobs`, `movie_shot_assets`) | the ONE job queue and the versioned shot-asset registry; no new tables, only 4 new columns (below) |
| `frontend/server.mjs` run/queue conventions (202 + poll, `[asset]` events, auth gate on `/api/*`) | every new route follows them |
| `MoviePage.tsx` Scene & Shot Planner + `.movie-*` design system | the media bar is an inline block inside the existing shot cards; the approval/review vocabulary (review → approved/rejected, version chips) is reused for all three media kinds |
| `lib/tts.mjs` (Edge-TTS voices, already used by the dialogue/Reface pipelines) | `synthesizeSpeech()` + a real availability probe |
| `ffmpeg`/`ffprobe` (already on PATH for the workspace) | wav conversion and smoke-test container verification |

### Repaired (pre-existing bugs that block Phase 5)
1. **Shot-asset approval was unreachable** — the route passed the URL verb
   (`approve`/`reject`) straight into `reviewMovieShotAsset`, whose validator
   expects the adjective (`approved`/`rejected`), so *every* media approval
   failed `400 Invalid review status`. The character-reference route next door
   already did the mapping; the shot-asset route now does too (fixed in
   `frontend/server.mjs`, pinned by the live smoke test).
2. **`MoviePage_new.tsx`** (broken untracked draft) broke `tsc` for the whole
   app → excluded in `frontend/tsconfig.json` (not deleted — it is the user's
   file).
3. **UTF-8 → CP437 mojibake** in `MoviePage.tsx` from an earlier edit round →
   round-tripped back to UTF-8 (the file is byte-identical to its pre-edit
   content again).

### Added (the essential minimum)
- `lib/movie.mjs` — pure helpers: `normalizeMovieClipSettings`,
  `buildMovieClipPrompt`, `movieDialogueSpeaker/Text`, `buildMovieAudioPlan`.
- `lib/tts.mjs` — `edgeTtsAvailable()` (cached spawn probe, honest ENOENT
  message) + `synthesizeSpeech()` (mp3 or ffmpeg-wav).
- `scripts/movie_clip.mjs` — LTX i2v from the shot's **approved** keyframe
  (refuses to run without one; never overwrites a version).
- `scripts/movie_audio.mjs` — Edge-TTS narration/dialogue renderer (honest
  failure when the CLI is missing).
- `frontend/movieStore.mjs` — queue helpers (`getMovieJob`,
  `nextQueuedMovieJob`, `queuedMovieJobCount`, `cancelMovieJob`,
  `retryMovieJob`, `latestMovieShotAsset`, `approvedMovieShotAsset`,
  `nextMovieAssetVersion`) + provider/settings on jobs and assets.
- `frontend/server.mjs` — the **single sequential Movie media pump**
  (`enqueueMovieJob` → `kickMovieMediaWorker` → `runMovieJob`) and the new
  routes listed in §3.
- `MoviePage.tsx` + `styles.css` — the per-shot media bar, scene-level
  "Generate all keyframes", job cancel/retry, audio `<audio>` playback.
- Tests: `tests/movie_media.test.mjs` (7 tests) +
  `frontend/tests/movie_media_smoke.mjs` (live E2E).

---

## 2. Data model (additive only, never a reset)

`movieDb` is SQLite (`data/movie.sqlite`) with an idempotent `CREATE TABLE IF
NOT EXISTS` + `ALTER TABLE … ADD COLUMN` migration in `movieStore.mjs`
(boot-migrated, no DB reset):

| Table | New columns | Why essential |
| --- | --- | --- |
| `movie_shot_assets` | `provider TEXT`, `settings_json TEXT` | every rendered file must carry the REAL provider + generation settings (requirement: real metadata, not guesses) |
| `movie_generation_jobs` | `provider TEXT`, `settings_json TEXT` | the job records the provider/settings it will render with, so a retry re-uses the exact same spec |

Existing columns reused as-is: `kind` (`keyframe|clip|narration|dialogue`),
`version`, `status` (`queued|running|review|approved|rejected|failed|
cancelled`), `prompt`, `workflow`, `model`, `file_path`, `job_id`, `error`,
`cancel_requested`.

**Versioning rule (no overwrite):** a new asset row is always appended with
`version = nextMovieAssetVersion(shot, kind)`; old rows and files survive,
rejected media stays in history, and `approvedMovieShotAsset(shot,"keyframe")`
picks the newest APPROVED keyframe only.

---

## 3. API (all under the existing auth gate)

| Route | Method | Behaviour |
| --- | --- | --- |
| `POST /api/movie/shots/:id/keyframe` | POST | **202** — queues a Flux keyframe (existing renderer) through the shared pump; returns `{job}` |
| `POST /api/movie/shots/:id/clip` | POST | **202** — LTX i2v from the shot's approved keyframe. **409** without one; **503** when ComfyUI is unreachable (honest, with the probe detail) |
| `POST /api/movie/shots/:id/audio` | POST | **202** — Edge-TTS narration/dialogue. **503** with an install hint while the CLI is absent; **400** for an unknown kind; the text is the shot's REAL dialogue or the scene summary (never invented) |
| `POST /api/movie/scenes/:id/generate` | POST | **202** — queues the keyframes of every shot in the scene (one job each, skipped with reasons); no-LLM, no fabrication |
| `GET /api/movie/media-capabilities` | GET | image/video/audio availability as **probed** (video model read from the real workflow file at runtime) |
| `POST /api/movie/shots/:id/jobs/:jobId/cancel` | POST | queued → `cancelled` (never rendered); running → `cancel_requested` (the pump kills the child and leaves NO asset) |
| `POST /api/movie/shots/:id/jobs/:jobId/retry` | POST | failed/cancelled → `queued` with the ORIGINAL prompt+settings; a completed job cannot be re-run (it would render a duplicate) |
| `POST /api/movie/shot-assets/:id/approve` / `:reject` | POST | media approval (Phase 2 extraction approval and Phase 4 asset approval are separate routes and stay untouched) |
| `GET /api/movie/projects/:id/jobs` | GET | job + asset lists (stranded `running` → failed; stranded `queued` → resumed by the pump on read) |

## 4. The single sequential media pump

`kickMovieMediaWorker()` runs **one job at a time, for every Movie media kind**
(keyframe / clip / narration / dialogue), because the ComfyUI queue is serial
and two parallel renders would fight over the same GPU. Key facts:

- `enqueueMovieJob` → **202 immediately**, the pump is kicked after the
  response (it never blocks a request).
- **Version + output path are computed at run time**, not at enqueue time —
  two jobs queued for the same shot+kind cannot collide on
  `UNIQUE(shot_id,kind,version)`.
- Each job kind probes its own provider first and fails **honestly** with the
  probe detail (no fake success, no auto-downloaded models).
- `movieVideoWorkflowInfo()` reads the model + workflow id from the actual
  `workflows/ltx2_5_i2v.json` (UNETLoader node) at request time — no
  hardcoded model names or node ids anywhere in Phase 5 code.
- Cancellation: a queued job flips to `cancelled` without ever spawning; a
  running job gets `cancel_requested`, the pump kills the child process, the
  failure write is guarded to `PROCESSING` (so "cancelled by user" survives),
  and **a cancel that arrives after a successful render still yields `review`**
  — the media exists and is kept.
- On boot / job-list read, stranded `running` rows are marked failed (honest)
  and stranded `queued` rows are resumed — successful jobs never re-run.

## 5. UI (inside the existing planner only)

- Each shot card in the **Scene & Shot Planner** gains a `MovieMediaBar`:
  *Generate clip* (disabled until a keyframe is approved, with the reason
  spelled out), an *Audio* kind selector (Dialogue = the shot's own line,
  Narration = the scene summary) + *Generate audio*, live per-job status with
  **Cancel** (queued/running) and **Retry** (failed/cancelled), and an honest
  hint while the speech provider is unavailable.
- The scene header gains **Generate all keyframes** (queues every shot's
  keyframe and reports queued/skipped).
- Rendered media reuse the existing keyframe tiles: clips show as
  `<video>`, narration/dialogue as `<audio>`, all with version chips,
  provider · workflow · model · settings metadata and Approve/Reject.
- No new nav items, no new pages, no Phase 6/7/8 controls.

## 6. Provider honesty

| Provider | Probe | Behaviour when down |
| --- | --- | --- |
| ComfyUI (image + video) | `system_stats` with timeout, before the job is claimed | job fails with the probe detail; capabilities endpoint reports `available:false` |
| Edge-TTS (audio) | spawn probe of the CLI (60 s cached), before enqueue | route answers **503** with `pip install edge-tts` — the UI shows the same hint; no silent fallback, no fabricated audio |
| LM Studio | not used by Phase 5 (no LLM calls in the media path) | n/a |

## 7. Test map

- **Pure (no network):** `tests/movie_media.test.mjs` — settings clamps,
  prompt composition (action/camera/light, no re-described cast), dialogue
  parsing, audio plan (source of every string, explicit errors instead of
  invented text), queue ordering + cancel/retry, version/approval invariants.
- **Live real-provider:** `frontend/tests/movie_media_smoke.mjs` — real server,
  real ComfyUI: keyframe render → approve → clip render → ffprobe container
  check → seriality proof (two queued renders, max parallel = 1) → version
  no-overwrite → honest 503 for the missing speech CLI → 409 clip gate.
- **Regression:** the full suite (`node --test tests/*.test.mjs`) — the 6
  failures in `director`/`image_workflows`/`storyboard_approval_ui` are
  **pre-existing at clean HEAD** (verified in a throwaway HEAD worktree) and
  untouched by Phase 5.

## 8. Explicitly NOT in scope

Timeline editing (Phase 6), post-production (Phase 7), final export
(Phase 8), song/music generation, lip-sync, cloud/external uploads, model
auto-download, any second queue, any new dashboard or navigation entry.

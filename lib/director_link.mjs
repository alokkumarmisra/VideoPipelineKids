// Pure helpers for the Director -> project link and storage-folder coverage.
//
// A storyboard's link to a generated project is written in TWO places on every
// approve/migration:
//   * director_boards / director/<id>.json (board.scenarioName, board.project_id)
//   * the saved scenario config (config.director_board_id), which is also
//     exported to prompts/<name>.json on every save in BOTH database modes.
// The board object is edited frequently (planning, manual edits, semantics),
// so it can be round-tripped from an older copy and lose its link fields. The
// config id is the durable witness: it survives reload/restart and lets the
// server heal the board on read/write without any story-specific knowledge.

/** Parse a JSON string without throwing (configs can be malformed legacy rows). */
function asConfig(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string") return null;
  try { return JSON.parse(value); } catch { return null; }
}

/**
 * Find the saved project whose `director_board_id` points at this board.
 * `rows` is any iterable of `{ name, config }` (DB rows or prompt-file reads).
 * Returns `{ name, config }` or null. The first match wins deterministically.
 */
export function boardLinkFromConfigs(boardId, rows) {
  if (boardId == null) return null;
  const id = String(boardId);
  if (!id) return null;
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue;
    const cfg = asConfig(row.config ?? row.cfg);
    if (!cfg || typeof cfg !== "object") continue;
    if (String(cfg.director_board_id || "") !== id) continue;
    return { name: String(row.name || ""), config: cfg };
  }
  return null;
}

/**
 * Restore a board's project link in place. `stored` is the board already on
 * disk/DB (existing link wins over a stale incoming object); `linked` is the
 * result of boardLinkFromConfigs (the durable config-level witness).
 * Never invents a link: both witnesses must actually carry it.
 */
export function healBoardLink(board, stored = null, linked = null) {
  if (!board || typeof board !== "object") return board;
  const name = stored && stored.scenarioName
    ? stored.scenarioName
    : linked && linked.name ? linked.name : null;
  if (name && !board.scenarioName) board.scenarioName = String(name);
  if (board.project_id == null && stored && stored.project_id != null) board.project_id = stored.project_id;
  if (board.migratedScenes == null) {
    if (stored && stored.migratedScenes != null && Number.isFinite(Number(stored.migratedScenes))) {
      board.migratedScenes = Number(stored.migratedScenes);
    } else if (linked && Array.isArray(linked.config?.sequence)) {
      board.migratedScenes = linked.config.sequence.length;
    }
  }
  return board;
}

/**
 * True when a board belongs to a project. Only POSITIVE link witnesses count:
 *   * the saved project config's `director_board_id` (durable, both DB modes),
 *   * a matching integer `project_id`.
 * A board's `scenarioName` is deliberately NOT a witness on its own — a stale
 * name left by a deleted board must never attach an independently created
 * project with the same name to Director.
 */
export function isBoardLinkedToProject(board, project) {
  if (!board || !project) return false;
  if (project.project_id != null && board.project_id === project.project_id) return true;
  const id = project.director_board_id ?? project.config?.director_board_id;
  return id != null && String(id) === String(board.id);
}

/**
 * Drop a board's stale `scenarioName` when neither durable witness exists.
 * Read paths use this so Director never renders "approved → <independent
 * project>" just because an old board object/DB row carried a name. The board
 * file itself is left untouched; a later approve/migration writes fresh
 * witnesses and the name reappears through `healBoardLink`.
 */
export function clearOrphanBoardLink(board, linked = null) {
  if (!board || typeof board !== "object") return board;
  if (!linked?.name && board.project_id == null) board.scenarioName = null;
  return board;
}

/** Beats a board would produce at approve: one per timed shot (scene minimum 1). */
export function directorBeatCount(board) {
  const scenes = Array.isArray(board?.scenes) ? board.scenes : [];
  return scenes.reduce((n, s) =>
    n + Math.max(1, s && Array.isArray(s.shots) ? s.shots.length : 0), 0);
}

/**
 * Every output folder that can hold media for one project. `folder_name` is
 * frozen once, but older runs / partial migrations leave sibling folders with
 * the same generation base (e.g. film_ab12… and film_cd34…). Reads must union
 * that family so real keyframes/clips are never reported as zero; mismatched
 * prefixes are ignored by the coverage scanner, so extra names are harmless.
 */
export function projectOutputDirs(name, cfg, dirNames = [], extraCfgDirs = [], excludeDirs = []) {
  const out = new Set();
  const excluded = new Set((excludeDirs || []).filter((d) => typeof d === "string" && d));
  const add = (d) => { if (typeof d === "string" && d && !excluded.has(d)) out.add(d); };
  add(cfg && cfg.folder_name);
  add(name);
  const slug = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 100) || "project";
  const prefixes = [slug + "_"];
  if (typeof name === "string" && name) prefixes.push(name + "_");
  if (typeof cfg?.folder_name === "string" && cfg.folder_name) {
    const base = cfg.folder_name.replace(/_[a-f0-9]{12}$/i, "");
    if (base && base !== cfg.folder_name) prefixes.push(base + "_");
  }
  for (const d of dirNames) {
    if (prefixes.some((prefix) => d.startsWith(prefix))) add(d);
  }
  // A sibling folder explicitly claimed by ANOTHER saved project is never
  // this project's media (same-name families can collide). Folders linked to
  // the same Director board are forced back in — a re-migrate can leave two
  // configs for one board.
  for (const d of extraCfgDirs || []) if (typeof d === "string" && d) out.add(d);
  return [...out];
}

// Helpers shared by the Director asset HTTP routes and the job pump.
// These functions only manipulate plain board-state objects — no fs/network.

import {
  assetVersionId, blueprintAssetSignature, buildBoardAssetState, buildCompactAssetIndex,
} from "./asset_service.mjs";

export function emptyAssetState() {
  return { status: "idle", assets: [], jobs: [], skipped: false, updatedAt: null };
}

export function getBoardAssetState(board) {
  const production = board?.assetProduction;
  if (!production || typeof production !== "object") return emptyAssetState();
  return {
    status: String(production.status || "idle"),
    assets: Array.isArray(production.assets) ? production.assets : [],
    jobs: Array.isArray(production.jobs) ? production.jobs : [],
    skipped: Boolean(production.skipped),
    sourceSignature: production.sourceSignature || null,
    updatedAt: production.updatedAt || null,
  };
}

/**
 * Asset rows shown in Characters & World are DERIVED from the AI blueprint.
 * A freshly analysed board has no persisted `assetProduction` yet — without
 * this derived view its character/location/object cards have no asset object,
 * so the Upload button only appears after Generate assets is clicked. The
 * derived state is read-only here: an upload/generate persists it explicitly.
 */
export function assetStateForBoard(board) {
  const persisted = getBoardAssetState(board);
  const blueprint = board?.blueprint;
  const hasBlueprintRows = ["characters", "locations", "objects"].some(
    (key) => Array.isArray(blueprint?.[key]) && blueprint[key].length > 0,
  );
  if (!hasBlueprintRows || (
    persisted.assets.length && persisted.sourceSignature === blueprintAssetSignature(blueprint)
  )) return persisted;
  const derived = buildBoardAssetState(blueprint, persisted);
  // Read-only view: keep the persisted stamp stable so the versioned-file
  // cache is not invalidated on every panel refresh.
  return { ...derived, updatedAt: persisted.updatedAt || null };
}

export function isValidAssetId(id) {
  // Accept stable master ids (CHAR_001 / LOC_001 / OBJ_001 / CRT_001) as well
  // as name-based reference ids produced by assetVersionId (NAND_01, SHIV_01,
  // PARV_02, ...). The shape is always PREFIX_DIGITS — a bare name like
  // "rabbit" or a path traversal like "../etc/passwd" is rejected.
  return /^[A-Za-z]+_\d+$/.test(String(id || ""));
}

export function findAsset(state, assetId) {
  return (state.assets || []).find((a) => a.id === assetId) || null;
}

export function assetsReadyToApprove(state) {
  return (state.assets || []).filter((a) => a.status === "review" && Boolean(a.reference));
}

/**
 * Approve rendered stills. An optional `pins` map (`{ [assetId]: { reference,
 * version } }`) locks the EXACT render the user approved in the version
 * picker — the asset's reference is re-pointed to that file, so a newer
 * regeneration can never silently replace the approved master when the board
 * migrates into a project. A pin also works on an ALREADY approved asset:
 * that is how the user changes the approved image at any time (the asset
 * stays approved, only the pinned render moves). Without a pin the asset's
 * current render is approved (previous behaviour, byte-identical).
 */
export function approveAssets(state, ids = null, pins = null) {
  const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
  const pinOf = (id) => {
    if (!pins || typeof pins !== "object") return null;
    const pin = pins[String(id)];
    if (!pin || typeof pin !== "object") return null;
    const reference = String(pin.reference || "").trim();
    const version = Math.max(1, Math.floor(Number(pin.version) || 0));
    return reference && version ? { reference, version } : null;
  };
  const now = new Date().toISOString();
  let changed = 0;
  const assets = (state.assets || []).map((a) => {
    const pinned = wanted && !wanted.has(a.id) ? null : pinOf(a.id);
    // A pin approves (or re-points) a rendered asset explicitly — for an
    // approved asset it changes WHICH render is the approved master.
    if (pinned && a.reference && (a.status === "review" || a.status === "approved")) {
      changed += 1;
      return {
        ...a,
        reference: pinned.reference,
        version: pinned.version,
        status: "approved",
        approvedAt: now,
        error: null,
      };
    }
    if (wanted && !wanted.has(a.id)) return a;
    if (a.status !== "review" || !a.reference) return a;
    changed += 1;
    return { ...a, status: "approved", approvedAt: now, error: null };
  });
  const allApproved = assets.length > 0 && assets.every((a) => a.status === "approved" || a.status === "skipped");
  return {
    state: { ...state, assets, status: allApproved ? "approved" : state.status, updatedAt: now },
    changed,
  };
}

/** Mark the whole stage skipped (no renders) so the pipeline can continue. */
export function skipAssets(state) {
  const now = new Date().toISOString();
  return {
    ...state,
    status: "approved",
    skipped: true,
    assets: (state.assets || []).map((a) => ({
      ...a,
      status: a.status === "approved" ? "approved" : "skipped",
      approvedAt: a.approvedAt || now,
    })),
    updatedAt: now,
  };
}

export function compactIndex(state) {
  return buildCompactAssetIndex(state.assets, false);
}

/** Validate compact Director scene references against the approved master
 * library. Legacy bible ids are translated to asset ids without duplicating
 * any asset description into the scene row. */
export function resolveSceneAssetRefs(scene, state) {
  const assets = (state?.assets || []).filter((a) => a?.status === "approved" && a.reference);
  const byId = new Map(assets.map((a) => [String(a.id), { asset: a, refId: assetVersionId(a) }]));
  const byBlueprint = new Map(assets.filter((a) => a.blueprint_id).map((a) => [String(a.blueprint_id), { asset: a, refId: assetVersionId(a) }]));
  const byReferenceId = new Map();
  for (const asset of assets) {
    const currentRef = String(asset.reference_id || assetVersionId(asset));
    byReferenceId.set(currentRef, { asset, refId: currentRef });
    // Older versioned ids of the SAME asset resolve to the CURRENT approved
    // render: the master approval (or a later approval change) always wins,
    // so scenes bound before the change follow the newly approved image.
    for (const v of Array.isArray(asset.image_versions) ? asset.image_versions : []) {
      if (v?.reference_id && v.reference) byReferenceId.set(String(v.reference_id), { asset, refId: currentRef });
    }
  }
  const issues = [];
  const resolveOne = (id, kind, where, explicit, rowIssues) => {
    const value = String(id || "").trim();
    if (!value) return null;
    const resolved = byReferenceId.get(value) || byId.get(value) || byBlueprint.get(value);
    if (!resolved) {
      if (explicit) rowIssues.push(`${where}: ${value} is not an approved asset id`);
      return null;
    }
    const asset = resolved.asset;
    if (asset.type !== kind) {
      rowIssues.push(`${where}: ${asset.id} is a ${asset.type}, not a ${kind}`);
      return null;
    }
    return resolved.refId;
  };
  const oneRow = (row, where) => {
    if (!row || typeof row !== "object") return;
    const rowIssues = [];
    const refs = row.asset_refs && typeof row.asset_refs === "object" ? row.asset_refs : {};
    const resolveList = (values, type, label, useExplicit) => [...new Set((Array.isArray(values) ? values : values ? [values] : [])
      .map((v) => resolveOne(typeof v === "object" ? v.asset_id || v.id : v, type, `${where} ${label}`, useExplicit, rowIssues))
      .filter(Boolean))];
    row.asset_refs = {
      characters: resolveList(refs.characters, "character", "character refs", Array.isArray(refs.characters) && refs.characters.length > 0),
      locations: resolveList(refs.locations, "location", "location refs", Array.isArray(refs.locations) && refs.locations.length > 0),
      objects: resolveList(refs.objects, "object", "object refs", Array.isArray(refs.objects) && refs.objects.length > 0),
    };
    // The bible slots are a SECOND reference source, UNIONED with the
    // explicit asset_refs (not an either/or fallback): the planner contract
    // keeps the bible id in characters/location/objects BESIDE the approved
    // asset id for the same entity, so a scene that named a depicted entity
    // by bible id but forgot the asset id (or the reverse) still binds its
    // approved reference. Unresolvable bible ids are dropped silently — they
    // stay in the bible slot and bind automatically once their asset is
    // approved.
    row.asset_refs.characters = [...new Set([...row.asset_refs.characters, ...resolveList(row.characters, "character", "character refs", false)])];
    row.asset_refs.locations = [...new Set([...row.asset_refs.locations, ...resolveList(row.location ? [row.location] : [], "location", "location refs", false)])];
    row.asset_refs.objects = [...new Set([...row.asset_refs.objects, ...resolveList(row.objects, "object", "object refs", false)])];
    issues.push(...rowIssues);
    if (rowIssues.length) row.asset_reference_issues = [...new Set(rowIssues)];
    else delete row.asset_reference_issues;
  };
  oneRow(scene, `scene ${scene?.scene_number ?? "?"}`);
  for (const shot of Array.isArray(scene?.shots) ? scene.shots : []) oneRow(shot, `shot ${shot?.shot_id ?? "?"}`);
  return { scene, issues };
}

/**
 * Re-bind a MIGRATED project's per-beat reference data to the CURRENT
 * approved master renders. Pure: returns one plan row per input beat — the
 * resolved reference rows (`reference` = board-relative file path) or null
 * when a beat keeps its frozen data (identity-free beats, or beats with no
 * approved asset). Binding follows the board's own rule: explicit asset_refs
 * first, then the beat's bible ids; ANY versioned reference id of an asset
 * binds that asset's current approved render — master approval wins, beats
 * follow (an approval made after migration still reaches generation).
 */
export function approvedReferencePlan(beats, versionedAssets) {
  const list = (x) => (Array.isArray(x) ? x : x ? [x] : []);
  const approved = (Array.isArray(versionedAssets) ? versionedAssets : [])
    .filter((a) => a && a.status === "approved" && a.reference);
  const byId = new Map();
  for (const a of approved) {
    byId.set(String(a.id), a);
    if (a.blueprint_id) byId.set(String(a.blueprint_id), a);
    byId.set(String(a.reference_id || assetVersionId(a)), a);
    // Any older versioned id of the asset binds its CURRENT approved render.
    for (const v of Array.isArray(a.image_versions) ? a.image_versions : []) {
      if (v?.reference_id) byId.set(String(v.reference_id), a);
    }
  }
  return (Array.isArray(beats) ? beats : []).map((beat) => {
    if (!beat || typeof beat !== "object" || beat.identity_free === true) return null;
    const refs = beat.asset_refs && typeof beat.asset_refs === "object" ? beat.asset_refs : {};
    // Use explicit asset_refs as the authoritative source. Bible ids are a
    // fallback ONLY when the corresponding asset_refs category is empty —
    // mirroring resolvedRefs() in boardToScenario so scene references stay
    // consistent between planning and run-time re-resolution. Unioning both
    // would attach every cast member the AI mentioned to every scene, causing
    // over-referencing (e.g. Vasuki/Trishul/Crescent moon on a close-up of
    // Shiva's eyes where they are not visible).
    const ids = [
      ...(list(refs.characters).length ? list(refs.characters) : list(beat.characters)),
      ...(list(refs.locations).length ? list(refs.locations) : (beat.location ? [beat.location] : [])),
      ...(list(refs.objects).length ? list(refs.objects) : list(beat.objects)),
    ];
    const picked = [];
    const seen = new Set();
    for (const id of ids) {
      const asset = byId.get(String(id ?? "").trim());
      if (!asset || seen.has(asset.id)) continue;
      seen.add(asset.id);
      picked.push({
        asset_id: String(asset.id),
        reference_id: String(asset.reference_id || assetVersionId(asset)),
        version: Math.max(1, Number(asset.version) || 1),
        type: asset.type,
        reference: String(asset.reference).replace(/\\/g, "/"),
      });
    }
    return picked.length ? picked : null;
  });
}


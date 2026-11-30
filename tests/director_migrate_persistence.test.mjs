// `Migrate partial` must keep its project link across reload/restart, and the
// Projects panel must count the media that actually exists on disk even when
// a re-migrate changed the project's frozen output folder.
//   PURE tests: lib/director_link.mjs (no fs/network/db).
//   WIRING tests: server heals the board from the durable config link, unions
//   the output-folder family for coverage, and the sidebar uses those real
//   counts instead of the (possibly empty) canonical folder.
// Run: node --test tests/director_migrate_persistence.test.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  boardLinkFromConfigs,
  healBoardLink,
  clearOrphanBoardLink,
  isBoardLinkedToProject,
  projectOutputDirs,
  directorBeatCount,
} from "../lib/director_link.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverSrc = fs.readFileSync(path.join(ROOT, "frontend", "server.mjs"), "utf8");
const appSrc = fs.readFileSync(path.join(ROOT, "frontend", "src", "App.tsx"), "utf8");
const cardSrc = fs.readFileSync(path.join(ROOT, "frontend", "src", "components", "ProjectCard.tsx"), "utf8");

describe("Director → project link (pure)", () => {
  const rows = [
    { name: "other", config: JSON.stringify({ sequence: [], folder_name: "other_ab12cd34ef56" }) },
    { name: "shiv_tandav", config: JSON.stringify({ director_board_id: "DIRECTOR_001", sequence: [{ title: "a" }], folder_name: "shiv_tandav_75a44b5938be" }) },
  ];

  it("finds the durable link in the saved scenario config", () => {
    const link = boardLinkFromConfigs("DIRECTOR_001", rows);
    assert.equal(link.name, "shiv_tandav");
    assert.equal(link.config.sequence.length, 1);
    assert.equal(boardLinkFromConfigs("DIRECTOR_002", rows), null);
    assert.equal(boardLinkFromConfigs(null, rows), null);
  });

  it("heals a board whose own link fields were dropped by an older edit", () => {
    const stale = { id: "DIRECTOR_001", status: "scenes-partial", scenarioName: null, project_id: null, scenes: [{}, {}] };
    healBoardLink(stale, null, boardLinkFromConfigs("DIRECTOR_001", rows));
    assert.equal(stale.scenarioName, "shiv_tandav");
    assert.equal(stale.migratedScenes, 1);
    // A stored board link wins over the config; a second stale round-trip
    // never unlinks it (sticky).
    const second = { id: "DIRECTOR_001", scenarioName: null, project_id: null };
    healBoardLink(second, { scenarioName: "shiv_tandav", project_id: 5, migratedScenes: 2 }, null);
    assert.equal(second.scenarioName, "shiv_tandav");
    assert.equal(second.project_id, 5);
    assert.equal(second.migratedScenes, 2);
  });

  it("never invents a link and keeps an explicit re-migrate target", () => {
    const bare = { id: "DIRECTOR_009", scenarioName: null };
    healBoardLink(bare, null, null);
    assert.equal(bare.scenarioName, null);
    const renamed = { id: "DIRECTOR_001", scenarioName: "new_project" };
    healBoardLink(renamed, null, boardLinkFromConfigs("DIRECTOR_001", rows));
    assert.equal(renamed.scenarioName, "new_project");
  });

  it("resolves the link only from durable witnesses", () => {
    const board = { id: "DIRECTOR_001" };
    assert.equal(isBoardLinkedToProject(board, { name: "shiv_tandav", project_id: null }), false);
    assert.equal(isBoardLinkedToProject(board, { name: "shiv_tandav", config: { director_board_id: "DIRECTOR_001" } }), true);
    assert.equal(isBoardLinkedToProject(board, { name: "shiv_tandav", director_board_id: "DIRECTOR_001" }), true);
    assert.equal(isBoardLinkedToProject(board, { name: "other", config: { director_board_id: "DIRECTOR_002" } }), false);
    assert.equal(isBoardLinkedToProject({ id: "D", project_id: 5 }, { name: "other", project_id: 5 }), true);
  });

  it("never links an independent project by a stale board name", () => {
    const stale = { id: "DIRECTOR_001", scenarioName: "indie", status: "approved" };
    assert.equal(isBoardLinkedToProject(stale, { name: "indie", project_id: null }), false);
    assert.equal(isBoardLinkedToProject(stale, { name: "indie", config: {} }), false);
    // Read paths drop the orphan name so Director's own cards also stop
    // claiming a link to an independently created project.
    assert.equal(clearOrphanBoardLink({ ...stale }, null).scenarioName, null);
    assert.equal(clearOrphanBoardLink({ ...stale }, { name: "shiv_tandav" }).scenarioName, "indie");
    assert.equal(clearOrphanBoardLink({ ...stale, project_id: 7 }, null).scenarioName, "indie");
  });

  it("counts planned shots for boards with no explicit sequence", () => {
    assert.equal(directorBeatCount({ scenes: [{}, { shots: [{}, {}] }, { shots: [] }] }), 4);
    assert.equal(directorBeatCount(null), 0);
  });
});

describe("output folder family (pure)", () => {
  it("unions the frozen folder with older generation folders of the same project", () => {
    const dirs = [
      "shiv_tandav_75a44b5938be",
      "shiv_tandav_75a44b5938be_ltx_landscape",
      "shiv_tandav_1542a6bfe2f2",
      "shiv_tandav_1542a6bfe2f2_ltx_landscape",
      "shiv_tandav_2_aaaabbbbcccc",
    ];
    const got = projectOutputDirs("shiv_tandav", { folder_name: "shiv_tandav_75a44b5938be" }, dirs);
    assert.ok(got.includes("shiv_tandav_75a44b5938be_ltx_landscape"));
    assert.ok(got.includes("shiv_tandav_1542a6bfe2f2"));
    assert.ok(got.includes("shiv_tandav_1542a6bfe2f2_ltx_landscape"));
    assert.ok(got.includes("shiv_tandav_2_aaaabbbbcccc")); // same-family, prefix check filters files
    assert.equal(got.filter((d) => d === "shiv_tandav_1542a6bfe2f2").length, 1);
  });

  it("excludes sibling folders explicitly owned by another project", () => {
    const dirs = ["shiv_tandav_75a44b5938be", "shiv_tandav_1542a6bfe2f2", "shiv_tandav_2_aaaabbbbcccc"];
    const got = projectOutputDirs("shiv_tandav", { folder_name: "shiv_tandav_75a44b5938be" }, dirs,
      [], ["shiv_tandav_2_aaaabbbbcccc"]);
    assert.ok(got.includes("shiv_tandav_1542a6bfe2f2"));
    assert.ok(!got.includes("shiv_tandav_2_aaaabbbbcccc"));
  });

  it("never includes unrelated folders", () => {
    const got = projectOutputDirs("film", { folder_name: "film_111111111111" }, ["other", "other_ltx", "film_222222222222"]);
    assert.deepEqual(got, ["film_111111111111", "film", "film_222222222222"]);
  });
});

describe("migration persistence wiring", () => {
  it("board reads and writes heal the link from files, DB columns and configs", () => {
    assert.match(serverSrc, /healBoardLink\(board, stored, linkedScenarioForBoard\(board\.id\)\)/);
    assert.match(serverSrc, /clearOrphanBoardLink\(healBoardLink\(readDirectorBoard\(id\), null, linked\), linked\)/);
    assert.match(serverSrc, /boardLinkFromConfigs\(boardId, rows\)/);
    assert.match(serverSrc, /if \(!b\.scenarioName && row\.scenario_name\) b\.scenarioName = row\.scenario_name/);
    assert.match(serverSrc, /clearOrphanBoardLink\(healBoardLink\(\{ \.\.\.raw \}, null, linked\), linked\)/);
  });

  it("dashboard counts real media across the folder family", () => {
    assert.match(serverSrc, /projectOutputDirs\(n, cfg, outputDirNames, extraCfgDirs, foreignDirs\)/);
    assert.match(serverSrc, /diskCoverageFor\(dirsOf\(n\), cfgs\.get\(n\)\)/);
    assert.match(serverSrc, /seq\.length \|\| directorBeatsForBoardId\(cfg\?\.director_board_id\)/);
  });

  it("sidebar progress falls back to dashboard counters when the folder is empty", () => {
    assert.match(appSrc, /getDashboard\(\)\.catch\(\(\) => null\)/);
    assert.match(appSrc, /dashByName\.get\(projectName\)/);
    assert.match(appSrc, /if \(d && !mediaSeen\)/);
    assert.match(appSrc, /images = d\.imageCount \?\? 0;/);
    assert.match(appSrc, /assetsGenerated: images \+ videos \+ \(hasReference \? 1 : 0\)/);
  });

  it("shows the link in BOTH views and never derives it from a name", () => {
    // Project side: sidebar chip + Home project card both use the durable id.
    assert.match(appSrc, /\(project\.director_board_id != null && String\(project\.director_board_id\) === String\(board\.id\)\)/);
    assert.doesNotMatch(appSrc, /board\.scenarioName === project\.name/);
    assert.match(serverSrc, /director_board_id: cfg\?\.director_board_id != null \? String\(cfg\.director_board_id\) : null/);
    assert.match(cardSrc, /project\.director_board_id && \(/);
    assert.match(cardSrc, /directorDisplayId\(project\.director_board_id\)/);
    // Director side: orphan board names are cleared on read, so the board's
    // own "approved → project" pill cannot point at an independent project.
    assert.match(serverSrc, /clearOrphanBoardLink\(/);
  });
});

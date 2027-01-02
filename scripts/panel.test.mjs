import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../skills/panel/panel.mjs", import.meta.url));
const brief = {
  source: "Interview notes — allow offline edits to a shared list.",
  artifact: "Plan",
  goals: "Keep changes through reconnects",
  bindingConstraints: "No cloud storage",
  nonGoals: "Live collaboration",
  settledDecisions: "Use local files",
  openQuestions: "Who resolves conflicts?",
  permittedContext: "Only these notes",
  evaluationCriteria: "No lost edits",
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "panel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const draft = join(dir, "draft.json");
  const runs = join(repo, ".git", "panel", "runs");
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", repo);
  git("-C", repo, "config", "user.name", "Panel Test");
  git("-C", repo, "config", "user.email", "panel@example.org");
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "base");
  function panel(cwd, data, ...args) {
    writeFileSync(draft, JSON.stringify(data));
    const result = spawnSync(process.execPath, [cli, ...args, draft], { cwd, encoding: "utf8" });
    assert.equal(result.error, undefined);
    return result;
  }
  function success(...args) {
    const result = panel(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { repo, dir, runs, git, panel, success };
}

test("preview shows the full brief and cancellation leaves no run", (t) => {
  const { repo, runs, git, success } = fixture(t);
  const preview = success(repo, { brief, perspectives: ["Feasibility"] }, "preview");
  assert.deepEqual(preview.brief, brief);
  assert.deepEqual(preview.perspectives, ["Feasibility"]);
  assert.equal(preview.inputRevision, git("-C", repo, "rev-parse", "HEAD"));
  assert.match(preview.version, /^[a-f0-9]{64}$/);
  assert.equal(existsSync(runs), false);
  assert.equal(git("-C", repo, "status", "--porcelain"), "");
});

test("confirmation binds edits and revision while linked worktrees share distinct runs", (t) => {
  const { repo, dir, runs, git, panel, success } = fixture(t);
  const linked = join(dir, "linked");
  git("-C", repo, "worktree", "add", "-q", "--detach", linked);
  const original = success(repo, { brief }, "preview");
  const edited = { brief: { ...brief, goals: "Preserve all conflicting versions" } };
  const current = success(repo, edited, "preview");
  assert.deepEqual(current.brief, edited.brief);
  assert.notEqual(original.version, current.version);
  const stale = panel(repo, edited, "confirm", original.version);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /preview/);
  assert.equal(existsSync(runs), false);

  const first = success(linked, edited, "confirm", current.version);
  const second = success(repo, { brief }, "confirm", original.version);
  const repeat = success(repo, { brief }, "confirm", original.version);
  assert.notEqual(second.runId, repeat.runId);
  assert.equal(readdirSync(runs).length, 3);
  for (const [record, expected] of [[first, current], [second, original], [repeat, original]]) {
    const path = join(runs, record.runId, "brief.json");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ...expected, runId: record.runId });
  }
  git("-C", linked, "commit", "-q", "--allow-empty", "-m", "changed");
  assert.equal(panel(linked, edited, "confirm", current.version).status, 1);
  assert.equal(readdirSync(runs).length, 3);
  for (const cwd of [repo, linked]) assert.equal(git("-C", cwd, "status", "--porcelain"), "");
});

test("incomplete notes and misplaced perspectives cannot be approved", (t) => {
  const { repo, runs, panel, success } = fixture(t);
  const { version } = success(repo, { brief }, "preview");
  for (const data of [
    { brief: { source: "Notes" } },
    { brief: { ...brief, openQuestions: " " } },
    { brief: { ...brief, goals: 1 } },
    { brief: { ...brief, perspectives: ["Cost"] } },
    { brief, perspectives: "Cost" },
    { brief, perspectives: [""] },
    { brief, extra: "ignored constraint" },
  ]) {
    const preview = panel(repo, data, "preview");
    assert.equal(preview.status, 1, preview.stdout);
    assert.match(preview.stderr, /brief|array of nonempty strings/);
  }
  assert.equal(panel(repo, { brief, perspectives: ["Cost"] }, "confirm", version).status, 1);
  for (const args of [["confirm"], ["preview", version], ["send", version]]) {
    const invalid = panel(repo, { brief }, ...args);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Usage/);
  }
  assert.equal(existsSync(runs), false);
});

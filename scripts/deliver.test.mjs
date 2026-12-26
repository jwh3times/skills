import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runCommand } from "../skills/deliver/deliver.mjs";
import { defaultContext, deliveryRun, evaluate } from "./guard.mjs";

const helper = path.join(import.meta.dirname, "..", "skills", "deliver", "deliver.mjs");
const NOW = "2026-12-26T09:00:00.000Z";
const now = () => new Date(NOW);

// A clone with one commit and a linked worktree, and the helper's command function run in each.
function withClone(fn) {
  // git prints the long path where Windows CI's temporary folder is a short one.
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "deliver-")));
  const clone = path.join(base, "clone");
  const worktree = path.join(base, "worktree");
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: clone, stdio: "ignore" });
  try {
    mkdirSync(clone);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    git("worktree", "add", "-q", worktree);
    fn({
      clone,
      worktree,
      record: path.join(clone, ".git", "deliver", "run.json"),
      run: (...argv) => runCommand(argv, { cwd: clone, now }),
      inWorktree: (...argv) => runCommand(argv, { cwd: worktree, now }),
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const guardIn = (root) => ({ ...defaultContext(), root: root.replaceAll("\\", "/") });

test("a run is active from its start to its end", () => {
  withClone(({ run, record }) => {
    assert.deepEqual(run("status"), { active: false, run: null, problem: null });
    const started = { session: "runner", startedAt: NOW };
    assert.deepEqual(run("start", "--session", "runner"), { started: true, run: started });
    assert.deepEqual(run("status"), { active: true, run: started, problem: null });
    assert.deepEqual(run("end", "--session", "runner"), { ended: true, run: started });
    assert.deepEqual(run("status"), { active: false, run: null, problem: null });
    assert.equal(existsSync(record), false);
  });
});

test("a second run in the same clone is refused, from any of its worktrees and sessions", () => {
  withClone(({ run, inWorktree }) => {
    inWorktree("start", "--session", "runner");
    assert.equal(run("status").run.session, "runner");
    for (const start of [run, inWorktree]) {
      for (const session of ["runner", "someone-else"]) {
        assert.throws(() => start("start", "--session", session), /already active.*runner.*2026-12-26T09:00/);
      }
    }
    assert.equal(run("status").run.session, "runner");
  });
});

test("only the session that owns a run ends it, unless forced", () => {
  withClone(({ run }) => {
    assert.throws(() => run("end", "--session", "runner"), /No delivery run is active/);
    run("start", "--session", "runner");
    assert.throws(() => run("end", "--session", "someone-else"), /belongs to session runner.*--force/);
    assert.throws(() => run("end"), /--session/);
    assert.equal(run("status").active, true);
    assert.equal(run("end", "--force").ended, true);
    assert.equal(run("status").active, false);
  });
});

// Ways a record can be there and not be readable. Windows needs rights a test should not to make the
// links.
const DAMAGED = [
  ...["", "{", "null", '{"startedAt":"x"}', '{"session":""}'].map((text) => [
    JSON.stringify(text),
    (record) => writeFileSync(record, text),
  ]),
  ["a folder in its place", (record) => mkdirSync(record)],
  ["a file where its folder belongs", (record) => {
    rmdirSync(path.dirname(record));
    writeFileSync(path.dirname(record), "");
  }],
  ...(process.platform === "win32"
    ? []
    : [
        ["a link to nothing", (record) => symlinkSync("nowhere", record)],
        ["a link to nothing where its folder belongs", (record) => {
          rmdirSync(path.dirname(record));
          symlinkSync("nowhere", path.dirname(record));
        }],
      ]),
];

test("a record that cannot be read counts as an active run, for the guard too, and only a forced end clears it", () => {
  withClone(({ clone, run, record }) => {
    for (const [name, damage] of DAMAGED) {
      mkdirSync(path.dirname(record));
      damage(record);
      const status = run("status");
      assert.deepEqual([status.active, status.run], [true, null], name);
      assert.match(status.problem, /cannot be read.*end --force/, name);
      assert.equal(deliveryRun(guardIn(clone), "anyone").active, true, name);
      assert.throws(() => run("start", "--session", "runner"), /cannot be read.*end --force/, name);
      assert.throws(() => run("end", "--session", "runner"), /cannot be read.*end --force/, name);
      assert.deepEqual(run("end", "--force"), { ended: true, run: null }, name);
      assert.equal(run("status").active, false, name);
      assert.equal(deliveryRun(guardIn(clone), "anyone").active, false, name);
    }
  });
});

test("a start that fails with no run active gives the real error, and starts nothing", (t) => {
  withClone(({ clone, run }) => {
    const full = t.mock.method(fs, "writeFileSync", () => {
      throw new Error("no space left on device");
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => run("start", "--session", "runner"), /no space left on device/);
    } finally {
      full.mock.restore();
      syncBuiltinESMExports();
    }
    // It leaves the record's folder behind, empty, which is no run to the guard either.
    assert.equal(run("status").active, false);
    assert.equal(deliveryRun(guardIn(clone), "runner").active, false);
    assert.equal(run("start", "--session", "runner").started, true);
  });
});

test("the helper writes nothing but its own record", () => {
  withClone(({ clone, run, record }) => {
    const before = readdirSync(path.join(clone, ".git")).sort();
    run("status");
    assert.deepEqual(readdirSync(path.join(clone, ".git")).sort(), before);
    run("start", "--session", "runner");
    assert.deepEqual(readdirSync(path.join(clone, ".git")).sort(), [...before, "deliver"].sort());
    assert.deepEqual(readdirSync(path.dirname(record)), ["run.json"]);
    assert.deepEqual(readdirSync(clone), [".git"]);
  });
});

test("the guard reads the record the helper writes, in the clone and in its worktree", () => {
  withClone(({ clone, worktree, run }) => {
    const answers = (session) => [clone, worktree].map((root) => deliveryRun(guardIn(root), session).active);
    const prompt = (session) => evaluate({ tool: "Bash", input: { command: "git clean -xfd" }, cwd: worktree, session }, guardIn(worktree)).decision;
    assert.deepEqual(answers("runner"), [false, false]);
    assert.equal(prompt("runner"), "ask");
    run("start", "--session", "runner");
    assert.deepEqual(answers("runner"), [true, true]);
    assert.deepEqual(answers("someone-else"), [false, false]);
    assert.deepEqual([prompt("runner"), prompt("someone-else")], ["deny", "ask"]);
    run("end", "--session", "runner");
    assert.deepEqual(answers("runner"), [false, false]);
  });
});

test("the proving command fails when it runs, and the guard denies it as written", () => {
  assert.throws(() => runCommand(["prove-guard"]), /guard is not on/);
  const command = "node .agents/skills/deliver/deliver.mjs prove-guard";
  assert.equal(evaluate({ tool: "Bash", input: { command }, cwd: null, session: "s" }, defaultContext()).decision, "deny");
});

test("bad arguments are refused", () => {
  assert.throws(() => runCommand([]), /start, end, status, prove-guard/);
  assert.throws(() => runCommand(["pause"]), /start, end, status, prove-guard/);
  withClone(({ run }) => {
    assert.throws(() => run("start"), /--session/);
    assert.throws(() => run("start", "--session"), /--session/);
    assert.throws(() => run("start", "--session", "--force"), /--session/);
    assert.throws(() => run("status", "--sesion", "x"), /--sesion/);
    assert.equal(run("status").active, false);
  });
});

test("spawned: each call prints one JSON object, and a failure exits 1", () => {
  withClone(({ clone, worktree }) => {
    const spawn = (cwd, ...args) => {
      const result = spawnSync(process.execPath, [helper, ...args], { cwd, encoding: "utf8" });
      return { code: result.status, out: JSON.parse(result.stdout) };
    };
    assert.equal(spawn(clone, "start", "--session", "runner").out.started, true);
    const second = spawn(worktree, "start", "--session", "other");
    assert.equal(second.code, 1);
    assert.match(second.out.error, /already active/);
    assert.equal(spawn(clone, "prove-guard").code, 1);
  });
});

test("outside a Git repository the helper says so", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deliver-none-"));
  try {
    assert.throws(() => runCommand(["status"], { cwd: dir }), /not in a Git repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

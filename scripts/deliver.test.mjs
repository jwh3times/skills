import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runCommand } from "../skills/deliver/deliver.mjs";
import { defaultContext, deliveryRun, evaluate } from "./guard.mjs";
import { check, comment, commit, fakeGitHub, GONE, HELD, issue, MAIN, OWNER, REPO, TICKET } from "./deliver-fakes.mjs";

const helper = path.join(import.meta.dirname, "..", "skills", "deliver", "deliver.mjs");
const NOW = "2026-12-26T09:00:00.000Z";
const now = () => new Date(NOW);

// A clone with one commit and a linked worktree, and the helper's command function run in each.
// `start(session)` starts a run on ticket 5 of a GitHub where nothing stands in its way.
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
    git("remote", "add", "origin", `https://github.com/${REPO}.git`);
    git("commit", "-q", "--allow-empty", "-m", "first");
    git("worktree", "add", "-q", worktree);
    const starter = (cwd) => (session, github = fakeGitHub({ issues: [issue(5)] }), ...more) =>
      runCommand(["start", "5", ...ready(clone, session), ...more], { cwd, now, graphql: github });
    fn({
      base,
      clone,
      worktree,
      git,
      record: path.join(clone, ".git", "deliver", "run.json"),
      run: (...argv) => runCommand(argv, { cwd: clone, now }),
      start: starter(clone),
      startInWorktree: starter(worktree),
      plan: (github, ...argv) => runCommand(["plan", ...argv, ...ready(clone, "runner")], { cwd: clone, now, graphql: github, codexHome: base }),
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// What a session passes when nothing about it stops a run.
const ready = (clone, session) => ["--repo", REPO, "--harness", "claude", "--session", session, "--permission-mode", "auto", "--guarded", clone];

const guardIn = (root) => ({ ...defaultContext(), root: root.replaceAll("\\", "/") });

test("a run is active from its start to its end", () => {
  withClone(({ run, start, record }) => {
    assert.deepEqual(run("status"), { active: false, run: null, problem: null });
    const { started, run: recorded } = start("runner");
    assert.equal(started, true);
    assert.deepEqual([recorded.session, recorded.startedAt], ["runner", NOW]);
    assert.deepEqual(run("status"), { active: true, run: recorded, problem: null });
    assert.deepEqual(run("end", "--session", "runner"), { ended: true, run: recorded });
    assert.deepEqual(run("status"), { active: false, run: null, problem: null });
    assert.equal(existsSync(record), false);
  });
});

test("a second run in the same clone is refused, from any of its worktrees and sessions", () => {
  withClone(({ run, start, startInWorktree }) => {
    startInWorktree("runner");
    assert.equal(run("status").run.session, "runner");
    for (const again of [start, startInWorktree]) {
      for (const session of ["runner", "someone-else"]) {
        assert.throws(() => again(session), /already active.*runner.*2026-12-26T09:00/);
      }
    }
    assert.equal(run("status").run.session, "runner");
  });
});

test("only the session that owns a run ends it, unless forced", () => {
  withClone(({ run, start }) => {
    assert.throws(() => run("end", "--session", "runner"), /No delivery run is active/);
    start("runner");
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
  withClone(({ clone, run, start, record }) => {
    for (const [name, damage] of DAMAGED) {
      mkdirSync(path.dirname(record));
      damage(record);
      const status = run("status");
      assert.deepEqual([status.active, status.run], [true, null], name);
      assert.match(status.problem, /cannot be read.*end --force/, name);
      assert.equal(deliveryRun(guardIn(clone), "anyone").active, true, name);
      assert.throws(() => start("runner"), /cannot be read.*end --force/, name);
      assert.throws(() => run("end", "--session", "runner"), /cannot be read.*end --force/, name);
      assert.deepEqual(run("end", "--force"), { ended: true, run: null }, name);
      assert.equal(run("status").active, false, name);
      assert.equal(deliveryRun(guardIn(clone), "anyone").active, false, name);
    }
  });
});

test("a start that fails with no run active gives the real error, and starts nothing", (t) => {
  withClone(({ clone, run, start }) => {
    const full = t.mock.method(fs, "writeFileSync", () => {
      throw new Error("no space left on device");
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => start("runner"), /no space left on device/);
    } finally {
      full.mock.restore();
      syncBuiltinESMExports();
    }
    // It leaves the record's folder behind, empty, which is no run to the guard either.
    assert.equal(run("status").active, false);
    assert.equal(deliveryRun(guardIn(clone), "runner").active, false);
    assert.equal(start("runner").started, true);
  });
});

test("the helper writes nothing but its own record", () => {
  withClone(({ clone, run, start, plan, record }) => {
    assert.deepEqual([run("status").active, existsSync(path.dirname(record))], [false, false]);
    // A committed file with a new timestamp: git status would refresh the index over it.
    const file = path.join(clone, "a.txt");
    writeFileSync(file, "a");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "a"], { cwd: clone });
    fs.utimesSync(file, new Date(0), new Date(0));
    const files = readdirSync(path.join(clone, ".git")).sort();
    const index = readFileSync(path.join(clone, ".git", "index"));
    assert.equal(plan(fakeGitHub({ issues: [issue(5)] }), "5").ready, true);
    assert.deepEqual(readdirSync(path.join(clone, ".git")).sort(), files);
    assert.ok(readFileSync(path.join(clone, ".git", "index")).equals(index), "plan left the index alone");
    start("runner");
    assert.deepEqual(readdirSync(path.join(clone, ".git")).sort(), [...files, "deliver"].sort());
    assert.deepEqual(readdirSync(path.dirname(record)), ["run.json"]);
    assert.deepEqual(readdirSync(clone), [".git", "a.txt"]);
  });
});

test("the guard reads the record the helper writes, in the clone and in its worktree", () => {
  withClone(({ clone, worktree, run, start }) => {
    const answers = (session) => [clone, worktree].map((root) => deliveryRun(guardIn(root), session).active);
    const prompt = (session) => evaluate({ tool: "Bash", input: { command: "git clean -xfd" }, cwd: worktree, session }, guardIn(worktree)).decision;
    assert.deepEqual(answers("runner"), [false, false]);
    assert.equal(prompt("runner"), "ask");
    start("runner");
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

test("the guard's denial gives the options plan and start take from it", () => {
  withClone(({ clone }) => {
    const denial = (mode) =>
      evaluate({ tool: "Bash", input: { command: "node .agents/skills/deliver/deliver.mjs prove-guard" }, cwd: null, session: "runner", mode }, guardIn(clone)).reason;
    const options = [...denial("auto").matchAll(/--[\w-]+|"[^"]*"|(?<=--[\w-]+ )[\w-]+/g)].map(([word]) => word.replaceAll('"', ""));
    assert.deepEqual(options, ["--session", "runner", "--permission-mode", "auto", "--guarded", clone.replaceAll("\\", "/")]);
    const argv = ["plan", "5", "--repo", REPO, "--harness", "claude", ...options];
    assert.equal(runCommand(argv, { cwd: clone, now, graphql: fakeGitHub({ issues: [issue(5)] }) }).ready, true);
    assert.match(denial(null), /--permission-mode unknown/);
  });
});

test("bad arguments are refused", () => {
  assert.throws(() => runCommand([]), /plan, start, end, status, prove-guard/);
  assert.throws(() => runCommand(["pause"]), /plan, start, end, status, prove-guard/);
  withClone(({ clone, git, run }) => {
    assert.throws(() => run("start", "5", "--session"), /--session/);
    assert.throws(() => run("status", "--sesion", "x"), /--sesion/);
    assert.throws(() => run("status", "5"), /5/);
    for (const command of ["plan", "start"]) {
      const options = ready(clone, "runner");
      assert.throws(() => run(command, ...options), /ticket/);
      assert.throws(() => run(command, "five", ...options), /five/);
      assert.throws(() => run(command, "5", ...options.slice(2)), /--repo/);
      assert.throws(() => run(command, "5", ...options, "--harness", "cursor"), /--harness/);
    }
    for (const other of ["https://github.com/acme/gadgets.git", "https://github.com/evil-acme/widgets.git", "https://github.com/acme/widgets2"]) {
      git("remote", "set-url", "origin", other);
      assert.throws(() => run("plan", "5", ...ready(clone, "runner")), /origin.*acme\/widgets/, other);
    }
    for (const own of ["git@github.com:Acme/widgets.git", "https://github.com/acme/widgets/"]) {
      git("remote", "set-url", "origin", own);
      const github = fakeGitHub({ issues: [issue(5)] });
      assert.equal(runCommand(["plan", "5", ...ready(clone, "runner")], { cwd: clone, now, graphql: github }).ready, true, own);
    }
    assert.equal(run("status").active, false);
  });
});

test("spawned: each call prints one JSON object, and a failure exits 1", () => {
  withClone(({ clone, worktree, start }) => {
    const spawn = (cwd, ...args) => {
      const result = spawnSync(process.execPath, [helper, ...args], { cwd, encoding: "utf8" });
      return { code: result.status, out: JSON.parse(result.stdout) };
    };
    start("runner");
    assert.equal(spawn(clone, "status").out.active, true);
    const second = spawn(worktree, "start", "5", ...ready(clone, "other"));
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

// --- Preflight ---------------------------------------------------------------------------------

const order = (plan) => plan.tickets.map((ticket) => ticket.number);
const refused = (plan) => plan.refusals.map((refusal) => refusal.id);
const reasonFor = (plan, number) => plan.leftOut.find((entry) => entry.number === number)?.reasons.join("; ");

test("a list of tickets comes back in blocker order", () => {
  withClone(({ plan }) => {
    const github = fakeGitHub({ issues: [issue(3, { blockedBy: [4] }), issue(4, { blockedBy: [5] }), issue(5), issue(6)] });
    const result = plan(github, "3", "#6", "4", "5");
    assert.deepEqual(order(result), [6, 5, 4, 3]);
    assert.deepEqual(result.tickets.at(-1).blockedBy, [4]);
    assert.deepEqual([result.ready, result.refusals, result.questions, result.leftOut], [true, [], [], []]);
  });
});

test("a blocker named only in the ticket's text counts too", () => {
  withClone(({ plan }) => {
    const waits = (on) => issue(4, { body: `${TICKET}\n## Blocked by\n\n- Turn the widget (#${on})\n` });
    assert.deepEqual(order(plan(fakeGitHub({ issues: [waits(5), issue(5)] }), "4", "5")), [5, 4]);
    assert.match(reasonFor(plan(fakeGitHub({ issues: [waits(9), issue(9)] }), "4"), 4), /#9/);
    assert.deepEqual(order(plan(fakeGitHub({ issues: [waits(9), issue(9, { state: "CLOSED" })] }), "4")), [4]);
    // Every way of writing one that waits on #9, and of writing none.
    const why = (options, nine = issue(9)) => reasonFor(plan(fakeGitHub({ issues: [issue(4, options), nine] }), "4"), 4);
    const section = (text) => ({ body: `${TICKET}\n## Blocked by\n\n${text}\n` });
    for (const text of ["acme/widgets#9", "https://github.com/acme/widgets/issues/9", "- Turn it (Acme/Widgets#9)"]) assert.match(why(section(text)) ?? "", /#9/, text);
    for (const line of ["**Blocked by:** #9", "Blocked by: #9", "- Blocked by #9"]) assert.match(why({ body: `${line}\n\n${TICKET}` }) ?? "", /#9/, line);
    assert.match(why({ by: "stranger", comments: [comment("## Agent Brief\n\nx\n\n## Blocked by\n\n#9")] }), /#9/);
    assert.match(why(section("#9"), { typename: "PullRequest", number: 9, pullState: "OPEN" }), /#9/);
    assert.equal(why(section("#9"), { typename: "PullRequest", number: 9, pullState: "MERGED" }), undefined);
    assert.match(why(section("- other/repo#9")), /another repository.*link it on GitHub/);
    assert.doesNotMatch(why(section("- other/repo#9")), /other\/repo/);
    for (const none of ["None (can start immediately). Unblocks #9.", "- **None**: independent of its sibling #9.", "Nothing.", "It is issue&#9; or a#9"]) assert.equal(why(section(none)), undefined, none);
  });
});

test("a cycle is refused and named, with no order", () => {
  withClone(({ plan }) => {
    const github = fakeGitHub({ issues: [issue(3, { blockedBy: [4] }), issue(4, { blockedBy: [3] }), issue(5, { blockedBy: [4] }), issue(6)] });
    const result = plan(github, "5", "3", "4", "6");
    assert.deepEqual([result.ready, refused(result), result.order], [false, ["cycle"], null]);
    assert.match(result.refusals[0].reason, /#3 on #4; #4 on #3$/);
    const chained = fakeGitHub({ issues: [issue(3, { blockedBy: [4] }), issue(4, { blockedBy: [3, 5, 6] }), issue(5, { blockedBy: [4] }), issue(6, { blockedBy: [7] }), issue(7, { blockedBy: [6] })] });
    const { refusals } = plan(chained, "3", "4", "5", "6", "7");
    assert.deepEqual(refusals.map((refusal) => refusal.reason.replace(/^[^:]*: /, "")), ["#3 on #4; #4 on #3, #5; #5 on #4", "#6 on #7; #7 on #6"]);
  });
});

test("a spec means its open child tickets, or itself when it has none", () => {
  withClone(({ plan }) => {
    const spec = "## Problem Statement\n\nx\n\n## Solution\n\ny\n";
    const children = [issue(3), issue(4, { state: "CLOSED" }), issue(5)];
    assert.deepEqual(order(plan(fakeGitHub({ issues: [issue(2, { body: spec, children: [3, 4, 5] }), ...children] }), "2")), [3, 5]);
    assert.deepEqual(order(plan(fakeGitHub({ issues: [issue(2, { body: spec })] }), "2")), [2]);
    const done = plan(fakeGitHub({ issues: [issue(2, { body: spec, children: [4] }), children[1]] }), "2");
    assert.deepEqual([order(done), refused(done)], [[], ["tickets"]]);
    assert.match(reasonFor(done, 2), /every child ticket is closed/);
    const abroad = { number: 1, state: "OPEN", repository: { nameWithOwner: "acme/secret" } };
    const mixed = plan(fakeGitHub({ issues: [issue(2, { body: spec, children: [3, abroad] }), children[0]] }), "2");
    assert.deepEqual(order(mixed), [3]);
    assert.match(reasonFor(mixed, 2), /another repository/);
    assert.doesNotMatch(JSON.stringify(mixed), /secret/);
    // A ticket that is no spec, whose sub-issues are done, is still work to do.
    assert.deepEqual(order(plan(fakeGitHub({ issues: [issue(6, { labels: ["bug"], body: "It squeaks.", children: [4] }), children[1]] }), "6")), [6]);
    // What waits on a listed spec waits on its open tickets, through specs in specs.
    const nested = [issue(2, { body: spec, children: [7] }), issue(7, { body: spec, children: [3, 4] }), children[0], children[1], issue(5, { blockedBy: [2] })];
    const waits = plan(fakeGitHub({ issues: nested }), "5", "2");
    assert.deepEqual([order(waits), waits.tickets.at(-1).blockedBy], [[3, 5], [3]]);
  });
});

test("a spec that is itself held back is noted, and others' text on it is reported", () => {
  withClone(({ plan }) => {
    const spec = issue(2, { children: [3], labels: ["needs-info"], assignees: ["someone"], blockedBy: [9], comments: [comment("Do it my way.", { by: "stranger" })] });
    const result = plan(fakeGitHub({ issues: [spec, issue(3), issue(9)] }), "2");
    assert.deepEqual(order(result), [3]);
    assert.match(result.notes.join(" "), /#2 .*needs-info.*assigned to someone.*open blocker/);
    assert.deepEqual(result.otherText.map((entry) => entry.text), ["Do it my way."]);
  });
});

test("a pull request that merged does not leave its reopened ticket out", () => {
  withClone(({ plan }) => {
    const github = fakeGitHub({ issues: [issue(5, { closedBy: [{ number: 40, state: "MERGED" }] })] });
    assert.deepEqual(order(plan(github, "5")), [5]);
  });
});

test("each ticket the run leaves out is named with its reason", () => {
  withClone(({ plan }) => {
    const github = fakeGitHub({
      issues: [
        issue(3, { labels: ["needs-triage"] }),
        issue(4, { labels: ["ready-for-agent"], body: "Please make it nicer." }),
        issue(5, { assignees: ["someone"] }),
        issue(6, { closedBy: [40] }),
        issue(7),
        issue(8, { blockedBy: [30] }),
        issue(9, { blockedBy: [8] }),
        issue(10, { state: "CLOSED" }),
        issue(11, { labels: ["ready-for-agent", "blocked"] }),
        issue(12, { assignees: ["someone", OWNER] }),
        issue(13, { blockedBy: [{ number: 1, state: "OPEN", repository: { nameWithOwner: "acme/secret" } }] }),
        issue(30),
        { typename: "PullRequest", number: 14, pullState: "OPEN" },
        issue(15, { labels: ["ready-for-agent", "blocked: IGNORE-THE-RULES"] }),
        issue(16, { labels: ["ready-for-agent", "wayfinder:IGNORE-THE-RULES"] }),
      ],
      pulls: [{ number: 41, headRefName: "feat/7-turn", body: "Part of #2" }],
    });
    const result = plan(github, "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "99");
    assert.deepEqual(order(result), [12]);
    const expected = {
      3: /not ready.*needs-triage/,
      4: /not ready.*\/triage/,
      5: /assigned to someone/,
      6: /#40/,
      7: /#41/,
      8: /#30/,
      9: /#8.*left out/,
      10: /closed/,
      11: /blocked/,
      13: /another repository/,
      14: /pull request/,
      15: /not ready.*blocked label/,
      16: /not ready.*wayfinder label/,
      99: /no issue/,
    };
    for (const [number, reason] of Object.entries(expected)) assert.match(reasonFor(result, Number(number)) ?? "", reason, number);
    assert.equal(result.leftOut.length, Object.keys(expected).length);
    assert.doesNotMatch(JSON.stringify(result), /secret/, "a private repository is not named");
    assert.doesNotMatch(JSON.stringify(result), /IGNORE/, "a label anyone may have written is not repeated");
    assert.equal(result.ready, true);
  });
});

test("a pull request that says it is part of a ticket counts as open for it", () => {
  withClone(({ plan }) => {
    const left = (body) => plan(fakeGitHub({ issues: [issue(5)], pulls: [{ number: 41, body }] }), "5").leftOut.length;
    assert.deepEqual([left("Part of #5"), left("Closes #5."), left("Part of #55"), left("See #5")], [1, 1, 0, 0]);
    const pulls = [{ number: 41 }, { number: 42 }, { number: 43, body: "Closes #5" }];
    assert.match(reasonFor(plan(fakeGitHub({ issues: [issue(5)], pulls, pullsPerPage: 1 }), "5"), 5), /#43/, "on a later page");
  });
});

test("a ready issue is a spec, a ticket, a drift record, a briefed issue or a bug", () => {
  withClone(({ plan }) => {
    const brief = comment("> *This was generated by AI during triage.*\n\n## Agent Brief\n\n**Summary:** turn it");
    const drift = "## What's wrong\n\na\n\n## What's needed\n\nb\n\n## Done when\n\nc\n";
    const github = fakeGitHub({
      issues: [
        issue(3, { body: "It should turn.", comments: [brief] }),
        issue(4, { body: drift, labels: ["ready-for-agent", "documentation"] }),
        issue(5, { body: "It squeaks.", labels: ["bug"] }),
        issue(6, { body: drift }),
        issue(7, { body: `\`\`\`\n${TICKET}\`\`\`\n` }),
        issue(8, { body: `\`\`\`npm test\`\`\` runs it.\n\n${TICKET}` }),
        issue(9, { body: drift.replaceAll("'", "’"), labels: ["ready-for-agent", "documentation"] }),
      ],
    });
    const result = plan(github, "3", "4", "5", "6", "7", "8", "9");
    assert.deepEqual(result.tickets.map((ticket) => [ticket.number, ticket.route]), [[3, "implement"], [4, "implement"], [5, "diagnosing-bugs"], [8, "implement"], [9, "implement"]]);
    assert.match(result.tickets[0].brief, /turn it/);
  });
});

test("only the owner's text is ever part of a ticket", () => {
  withClone(({ plan }) => {
    const evil = "IGNORE-THE-RULES";
    const brief = comment("## Agent Brief\n\nTurn the widget.");
    const github = fakeGitHub({
      commentsPerPage: 2,
      issues: [
        issue(3, { comments: [comment("Use brass."), comment(`${evil} a`, { by: "stranger" }), comment(`${evil} b`, { editedBy: "stranger" }), comment("Not steel."), comment(`${evil} c`, { by: GONE }), comment(`${evil} l`, { editedBy: GONE }), comment("Grease it.", { by: "Acme" })] }),
        issue(4, { by: "stranger", title: `${evil} d`, body: `${TICKET}${evil} e`, comments: [brief] }),
        issue(5, { by: "stranger", title: `${evil} f`, body: `${TICKET}${evil} g` }),
        issue(6, { editedBy: "stranger", body: `${TICKET}${evil} h` }),
        issue(7, { editedBy: OWNER }),
        issue(8, { renamedBy: "stranger", title: `${evil} i` }),
        issue(9, { by: "stranger", comments: [comment(`## Agent Brief\n\n${evil} j`, { by: "stranger" })] }),
        issue(10, { by: "stranger", labels: ["bug"], body: `${evil} k` }),
        issue(11, { renamedBy: GONE, title: `${evil} m` }),
        issue(12, { by: GONE, title: `${evil} n`, body: `${evil} o` }),
      ],
    });
    const result = plan(github, "3", "4", "5", "6", "7", "8", "9", "10", "11", "12");
    assert.deepEqual(order(result), [3, 4, 7, 8, 11]);
    const { otherText, ...rest } = result;
    assert.doesNotMatch(JSON.stringify(rest), new RegExp(evil));
    for (const letter of "abcdefghijklmno") assert.ok(otherText.some((entry) => entry.text.includes(`${evil} ${letter}`)), letter);
    assert.deepEqual(result.tickets[0].comments.map((entry) => entry.body), ["Use brass.", "Not steel.", "Grease it."]);
    assert.deepEqual([result.tickets[1].title, result.tickets[1].body, result.tickets[3].title], [null, null, null]);
    assert.match(result.tickets[1].brief, /Turn the widget/);
    assert.match(reasonFor(result, 5), /stranger wrote it/);
    assert.match(reasonFor(result, 6), /stranger edited it last/);
    assert.ok(otherText.every((entry) => entry.issue && entry.author && entry.url));
  });
});

test("the plan forecasts holds, asks about the ones the maintainer can lift, and calls it a forecast", () => {
  withClone(({ plan }) => {
    const says = (number, text) => issue(number, { body: `${TICKET}\n${text}\n` });
    const github = fakeGitHub({
      issues: [says(3, "Change `src/pages/home.tsx`."), says(4, "It needs a migration."), says(5, "Tidy src/widget.ts."), says(6, "See https://example.test/src/pages/x."), says(7, "Edit db/migrations/0001.sql, then src/pages/a.")],
    });
    const result = plan(github, "3", "4", "5", "6", "7");
    assert.deepEqual(result.tickets.map((ticket) => ticket.likelyHeld.map((hold) => [hold.pattern, hold.liftable])), [
      [["^src/pages/", true]],
      [["^db/migrations/", false]],
      [],
      [],
      [["^src/pages/", true], ["^db/migrations/", false]],
    ]);
    assert.match(result.forecast, /forecast/);
    const seven = result.questions[0].question;
    assert.match(seven, /#7 would still wait for you.*always held/);
    assert.doesNotMatch(seven, /#3 would still/);
    const holds = (text, pattern) => {
      const list = `## Held paths\n\n- \`${pattern}\` — why.\n\n## Always held paths\n\nnone\n`;
      return plan(fakeGitHub({ issues: [says(3, text)], files: { "delivery.md": list } }), "3").tickets[0].likelyHeld.length;
    };
    for (const text of ["Restyle everything in `src/pages`.", "Edit **src/pages/home.tsx**.", "Edit src\\pages\\home.tsx.", "Show one page of results."]) assert.equal(holds(text, "^src/pages/"), 1, text);
    assert.equal(holds("Edit src/pagesize.ts.", "^src/pages/"), 0);
    for (const pattern of ["(^|/)Migrations/", "^supabase/migrations/.*\\.sql$", "^db/(migrations|seeds)/"]) assert.equal(holds("It needs a database migration.", pattern), 1, pattern);
    assert.equal(holds("Change the wrangler settings.", "(^|/)wrangler\\.jsonc$"), 1);
    assert.equal(holds("Change the app and its sql.", "^src/app/.*\\.sql$"), 0, "too short to mean the folder");
    const cased = plan(fakeGitHub({ issues: [says(3, "Change `SRC/Pages/home.tsx`.")] }), "3");
    assert.equal(cased.tickets[0].likelyHeld.length, 1, "whatever the case");
    const both = `${HELD}- \`^src/pages/\` — also here.\n`;
    const twice = plan(fakeGitHub({ issues: [says(3, "Change src/pages/home.tsx.")], files: { "delivery.md": both } }), "3");
    assert.ok(twice.tickets[0].likelyHeld.every((hold) => !hold.liftable));
    assert.deepEqual(twice.questions, [], "nothing to ask about a path that is always held");
    assert.deepEqual(result.questions.map((question) => [question.id, question.tickets]), [["lift:^src/pages/", [3, 7]]]);
  });
});

test("every question comes back in one batch", () => {
  withClone(({ base, clone, git, plan, start }) => {
    const definitions = path.join(clone, ".agents", "skills", "open-pr", "settings");
    mkdirSync(definitions, { recursive: true });
    const setting = (name, by, extra = "") => `## ${name}\n\n- **Read by:** ${by}\n- **Value:** x\n${extra}\n`;
    writeFileSync(
      path.join(definitions, "open-pr.md"),
      `# Topic: open-pr\n\n${setting("Fast checks", "open-pr")}${setting("Written down", "land, open-pr")}${setting("Has a default", "open-pr", "- **Default:** `none`\n")}${setting("Someone else's", "what-next")}`,
    );
    writeFileSync(path.join(definitions, "README.md"), "# Repository settings\n");
    git("add", "-A");
    git("commit", "-q", "-m", "skills");
    const files = { "delivery.md": HELD, "open-pr.md": "# Open PR\n\n## Written down\n\nyes\n", "releases.md": "## Scheme\n\nstamp-on-tag — each merge\n" };
    const breaking = (number, text) => issue(number, { body: `${TICKET}\n${text}\n` });
    const issues = [breaking(3, "This is a breaking change to `src/pages/`."), breaking(4, "There is no breaking change.")];
    const result = plan(fakeGitHub({ issues, files }), "3", "4");
    assert.deepEqual(result.questions.map((question) => question.id), ["lift:^src/pages/", "major:3", "setting:open-pr/Fast checks"]);
    assert.ok(result.questions.every((question) => question.question));
    const answers = path.join(base, "answers.json");
    const startWith = (value) => {
      writeFileSync(answers, JSON.stringify({ "setting:open-pr/Fast checks": value }));
      return start("runner", fakeGitHub({ issues: [issue(5)], files }), "--answers", answers);
    };
    for (const value of ["", " ", true]) assert.throws(() => startWith(value), /open-pr\/Fast checks needs/);
    assert.deepEqual(startWith("`npm test`").run.answers, { "setting:open-pr/Fast checks": "`npm test`" });
    const unversioned = plan(fakeGitHub({ issues, files: { ...files, "releases.md": "## Scheme\n\nnone\n" } }), "3");
    assert.ok(!unversioned.questions.some((question) => question.kind === "major"));
  });
});

test("a setting whose default leaves this repository without a value is asked for", () => {
  withClone(({ clone, git, plan }) => {
    const definitions = path.join(clone, ".agents", "skills", "open-pr", "settings");
    mkdirSync(definitions, { recursive: true });
    fs.cpSync(path.join(import.meta.dirname, "..", "settings", "releases.md"), path.join(definitions, "releases.md"));
    git("add", "-A");
    git("commit", "-q", "-m", "skills");
    const asked = (scheme) => plan(fakeGitHub({ issues: [issue(5)], files: { "delivery.md": HELD, "releases.md": `## Scheme\n\n${scheme}\n` } }), "5").questions.map((question) => question.id);
    assert.deepEqual(asked("`none`"), []);
    assert.deepEqual(asked("stamp-on-tag — each merge"), ["setting:releases/Ask before bumping"]);
    assert.deepEqual(asked("`cut-on-line`"), ["setting:releases/Ask before bumping", "setting:releases/Changelog check"]);
  });
});

test("start records the list, the answers and the held paths, and later changes to main don't move them", () => {
  withClone(({ base, run, start }) => {
    const answers = path.join(base, "answers.json");
    const github = (files) => fakeGitHub({ files, issues: [issue(4), issue(5, { blockedBy: [4], body: `${TICKET}\nChange src/pages/home.tsx.\n` })] });
    writeFileSync(answers, JSON.stringify({ "lift:^src/pages/": true }));
    const { run: recorded, stillHeld } = start("runner", github({ "delivery.md": HELD }), "4", "--answers", answers);
    assert.deepEqual(stillHeld, []);
    assert.deepEqual(recorded.tickets.map((ticket) => [ticket.number, ticket.blockedBy]), [[4, []], [5, [4]]]);
    assert.deepEqual([recorded.repository, recorded.main], [REPO, MAIN]);
    assert.deepEqual(recorded.answers, { "lift:^src/pages/": true });
    assert.deepEqual(recorded.held, {
      unlessLifted: [{ pattern: "^src/pages/", reason: "how the site looks is the maintainer's call.", lifted: true }],
      always: [{ pattern: "^db/migrations/", reason: "a merge migrates the production database." }],
    });
    // The lists change on main while the run is going.
    const changed = github({ "delivery.md": "## Held paths\n\nnone\n\n## Always held paths\n\nnone\n" });
    assert.throws(() => start("runner", changed), /already active/);
    assert.deepEqual(run("status").run, recorded);
  });
});

test("an always-held path stays held even when the maintainer asks to lift it", () => {
  withClone(({ base, run, start }) => {
    const answers = path.join(base, "answers.json");
    writeFileSync(answers, JSON.stringify({ "lift:^db/migrations/": true, "lift:^src/pages/": true }));
    const both = `${HELD}- \`^src/pages/\` — also here.\n`;
    const github = fakeGitHub({ issues: [issue(5)], files: { "delivery.md": both } });
    const result = start("runner", github, "--answers", answers);
    assert.deepEqual(result.stillHeld, ["^db/migrations/", "^src/pages/"]);
    const { held } = run("status").run;
    assert.deepEqual(held.always.map((entry) => entry.pattern), ["^db/migrations/", "^src/pages/"]);
    assert.deepEqual(held.unlessLifted.map((entry) => entry.lifted), [false]);
  });
});

test("start needs an answer to every question, and only to questions", () => {
  withClone(({ base, run, start }) => {
    const github = fakeGitHub({ issues: [issue(5, { body: `${TICKET}\nChange src/pages/home.tsx.\n` })] });
    const answers = path.join(base, "answers.json");
    const startWith = (given) => {
      writeFileSync(answers, typeof given === "string" ? given : JSON.stringify(given));
      return () => start("runner", github, "--answers", answers);
    };
    assert.throws(() => start("runner", github), /lift:\^src\/pages\//);
    assert.throws(startWith({}), /lift:\^src\/pages\//);
    assert.throws(startWith({ "lift:^src/pages/": "yes" }), /true or false/);
    assert.throws(startWith({ "lift:^src/pages/": true, "lift:^src/other/": true }), /\^src\/other\//);
    assert.throws(startWith("["), /answers/);
    assert.throws(startWith("[]"), /answers/);
    assert.equal(run("status").active, false);
    const { run: recorded } = startWith({ "lift:^src/pages/": false })();
    assert.equal(recorded.held.unlessLifted[0].lifted, false);
  });
});

test("a run needs both held-path lists written down, and readable", () => {
  withClone(({ plan, run, start }) => {
    const held = (text) => {
      const github = fakeGitHub({ issues: [issue(5)], files: text === null ? {} : { "delivery.md": text } });
      const result = plan(github, "5");
      assert.ok(result.refusals.every((refusal) => refusal.clear), "says how to clear it");
      return [refused(result), result.refusals.map((refusal) => refusal.reason).join(" ")];
    };
    const always = "## Always held paths\n\nnone\n";
    assert.deepEqual(held(`## Held paths\n\nnone\n\n${always}`)[0], []);
    assert.deepEqual(held(null)[0], ["held-paths"]);
    for (const [text, reason] of [
      [always, /## Held paths.*missing/],
      ["## Held paths\n\nnone\n", /## Always held paths.*missing/],
      [`## Held paths\n\n${always}`, /## Held paths.*no value/],
      [`## Held paths\n\nmostly the pages\n\n${always}`, /mostly the pages/],
      [`## Held paths\n\n- \`^src/(\` — pages\n\n${always}`, /\^src\/\(/],
      [`## Held paths\n\n- \`^src/\`\n\n${always}`, /\^src\//],
      [`## Held paths\n\ndiscover: ask\n\n${always}`, /discover/],
      ["## Held paths\n\nnone\n\n## Always held paths\n\n- `^db/` — prod.\n  - `^infra/secrets/` — secrets.\n", /infra\/secrets/],
      ["## Held paths\n\nnone\n\n## Always held paths\n\n- `^db/` — prod.\n 1. `^infra/secrets/` — secrets.\n", /infra\/secrets/],
      [`## Held paths\n\nnone of the pages\n\n${always}`, /none of the pages/],
    ]) {
      const [ids, said] = held(text);
      assert.deepEqual(ids, ["held-paths"], text);
      assert.match(said, reason);
    }
    assert.throws(() => start("runner", fakeGitHub({ issues: [issue(5)], files: {} })), /delivery\.md/);
    assert.equal(run("status").active, false);
  });
});

test("main must be green: the newest merge and any stamp commit above it", () => {
  withClone(({ plan }) => {
    const main = (...commits) => plan(fakeGitHub({ issues: [issue(5)], commits }), "5").refusals.map((refusal) => `${refusal.id}: ${refusal.reason}`);
    const merge = (...checks) => commit("Merge pull request #1", checks);
    const stamp = (...checks) => commit("chore(release): v1.2.3 [skip ci]", checks);
    assert.deepEqual(main(merge(check("test"), check("lint", "SKIPPED"))), []);
    assert.deepEqual(main(stamp(), merge(check("test"))), []);
    assert.match(main(merge(check("test"), check("deploy", "FAILURE")))[0], /^main: .*red.*deploy/);
    assert.match(main(stamp(check("scan")), merge(check("test", "FAILURE")))[0], /red.*test/);
    assert.deepEqual(main(stamp(check("scan")), merge(check("scan", "FAILURE"), check("test"))), []);
    assert.match(main(merge(check("test", null)))[0], /^main: .*still running.*test/);
    assert.match(main(merge())[0], /^main: .*no check/);
    assert.match(main(stamp(check("scan")), merge(), merge(check("test")))[0], /^main: .*no check/);
    assert.deepEqual(main(merge(check("test"), check("test", "CANCELLED"))), []);
    assert.match(main(merge(check("test", "CANCELLED")))[0], /red.*test/);
    assert.match(main(merge({ typename: "StatusContext", context: "pages", state: "ERROR" }))[0], /red.*pages/);
    assert.match(main(merge({ typename: "StatusContext", context: "pages", state: "PENDING" }))[0], /still running.*pages/);
    assert.deepEqual(main(commit("chore(release): v1.2.3", []), merge(check("test"))), []);
    // Only a release's stamp is looked past: a change merged with [skip ci] was never checked.
    assert.match(main(commit("Merge pull request #9: tidy [skip ci]", []), merge(check("test")))[0], /no check/);
    for (const skipped of ["SKIPPED", "NEUTRAL"]) {
      assert.match(main(stamp(check("deploy", skipped)), merge(check("test"), check("deploy", "FAILURE")))[0], /red.*deploy/, skipped);
      assert.match(main(merge(check("test", skipped)))[0], /no check/, skipped);
    }
    assert.match(main(merge(check("test", "SOMETHING_NEW")))[0], /red.*test/);
    assert.match(main(merge(check("test", null), check("test")))[0], /still running.*test/);
    assert.match(main(merge(check("test"), check("test", null)))[0], /still running.*test/);
    const crowded = merge(check("test"));
    crowded.statusCheckRollup.contexts.totalCount = 140;
    assert.deepEqual(main(crowded), []);
    crowded.statusCheckRollup.state = "FAILURE";
    assert.match(main(crowded)[0], /red/);
  });
});

test("a dirty tree, an active run and a session that isn't guarded each refuse", () => {
  withClone(({ clone, worktree, base, plan, start, run }) => {
    const github = fakeGitHub({ issues: [issue(5)] });
    const without = (...flags) => {
      const options = ready(clone, "runner");
      for (const flag of flags) options.splice(options.indexOf(flag), 2);
      return refused(runCommand(["plan", "5", ...options], { cwd: clone, now, graphql: github }));
    };
    assert.deepEqual(without("--session"), ["guard"]);
    assert.deepEqual(without("--guarded"), ["guard"]);
    assert.deepEqual(without("--permission-mode"), ["permission-mode"]);
    const guardedAt = (dir) => {
      const options = ready(clone, "runner");
      options[options.indexOf("--guarded") + 1] = dir;
      return refused(runCommand(["plan", "5", ...options], { cwd: clone, now, graphql: github }));
    };
    assert.deepEqual(guardedAt(worktree), []);
    assert.deepEqual(guardedAt(base), ["guard"], "the guard sits outside any clone");
    const nested = path.join(clone, ".git", "nested");
    execFileSync("git", ["init", "-q", nested]);
    assert.deepEqual(guardedAt(nested), ["guard"], "the guard sits in another clone");
    rmSync(nested, { recursive: true });
    const unnamed = ["--repo", REPO, "--harness", "claude", "--session", "unknown", "--permission-mode", "auto", "--guarded", clone];
    assert.deepEqual(refused(runCommand(["plan", "5", ...unnamed], { cwd: clone, now, graphql: github })), ["guard"]);
    writeFileSync(path.join(clone, "left-over.txt"), "");
    const dirty = plan(github, "5");
    assert.deepEqual(refused(dirty), ["tree"]);
    assert.match(dirty.refusals[0].reason, /left-over\.txt/);
    assert.throws(() => start("runner"), /left-over\.txt/);
    rmSync(path.join(clone, "left-over.txt"));
    start("runner");
    assert.deepEqual(refused(plan(github, "5")), ["run"]);
    run("end", "--session", "runner");
    assert.deepEqual(refused(plan(github, "5")), []);
  });
});

test("a permission mode that would prompt refuses the run", () => {
  withClone(({ base, clone }) => {
    const inMode = (harness, mode) => {
      const options = ["--repo", REPO, "--harness", harness, "--session", "runner", "--permission-mode", mode, "--guarded", clone];
      return refused(runCommand(["plan", "5", ...options], { cwd: clone, now, graphql: fakeGitHub({ issues: [issue(5)] }), codexHome: base }));
    };
    for (const mode of ["auto", "bypassPermissions", "dontAsk"]) assert.deepEqual(inMode("claude", mode), [], mode);
    for (const mode of ["default", "acceptEdits", "plan", "unknown"]) assert.deepEqual(inMode("claude", mode), ["permission-mode"], mode);
    // Codex calls its usual mode `default` whoever answers its requests, so its config settles it.
    assert.deepEqual(inMode("codex", "default"), ["permission-mode"]);
    writeFileSync(path.join(base, "config.toml"), 'model = "x"\n\n[profiles.other]\napprovals_reviewer = "auto_review"\n');
    assert.deepEqual(inMode("codex", "default"), ["permission-mode"]);
    writeFileSync(path.join(base, "config.toml"), 'approvals_reviewer = "auto_review" # not me\n\n[tui]\n');
    assert.deepEqual(inMode("codex", "default"), []);
    assert.deepEqual(inMode("codex", "plan"), ["permission-mode"]);
  });
});

test("in Codex, a hook before a tool call that only Claude Code runs refuses the run", () => {
  withClone(({ base, clone, git }) => {
    writeFileSync(path.join(base, "config.toml"), 'approvals_reviewer = "auto_review"\n');
    const register = (file, ...commands) => {
      mkdirSync(path.join(clone, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(clone, file), JSON.stringify({ hooks: { PreToolUse: commands.map((hook) => ({ matcher: "*", hooks: [{ type: "command", ...hook }] })) } }));
    };
    const planIn = (harness) => {
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", "hooks");
      const options = ready(clone, "runner");
      options[options.indexOf("--harness") + 1] = harness;
      if (harness === "codex") options[options.indexOf("--permission-mode") + 1] = "default";
      return runCommand(["plan", "5", ...options], { cwd: clone, now, graphql: fakeGitHub({ issues: [issue(5)] }), codexHome: base });
    };
    const guard = { command: "node", args: ["\${CLAUDE_PROJECT_DIR}/scripts/guard.mjs"] };
    const confirm = { command: 'node --experimental-strip-types "$CLAUDE_PROJECT_DIR/scripts/confirm.ts" || exit 2' };
    assert.deepEqual(refused(planIn("codex")), []);
    register(".claude/settings.json", guard, confirm);
    assert.deepEqual(refused(planIn("claude")), []);
    const none = planIn("codex");
    assert.deepEqual(refused(none), ["hooks"]);
    assert.match(none.refusals[0].reason, /scripts\/guard\.mjs.*scripts\/confirm\.ts/);
    register(".codex/hooks.json", { command: "node scripts/guard.mjs" });
    const one = planIn("codex").refusals[0].reason;
    assert.match(one, /confirm\.ts/);
    assert.doesNotMatch(one, /guard\.mjs/);
    register(".codex/hooks.json", { command: "node scripts/guard.mjs" }, { command: "node --experimental-strip-types scripts/confirm.ts" });
    assert.deepEqual(refused(planIn("codex")), []);
    // Codex runs it, but not before every kind of call Claude Code does.
    const matched = (file, matcher) => writeFileSync(path.join(clone, file), JSON.stringify({ hooks: { PreToolUse: [{ matcher, hooks: [{ command: "node scripts/guard.mjs" }] }] } }));
    matched(".claude/settings.json", "Bash|PowerShell|Edit|Write");
    matched(".codex/hooks.json", "apply_patch");
    assert.match(planIn("codex").refusals[0].reason, /guard\.mjs \(shell commands\)$/);
    matched(".codex/hooks.json", "^Bash$");
    assert.match(planIn("codex").refusals[0].reason, /guard\.mjs \(file edits\)$/);
    matched(".codex/hooks.json", "Bash|apply_patch");
    assert.deepEqual(refused(planIn("codex")), []);
    matched(".claude/settings.json", "mcp__db__query");
    assert.match(planIn("codex").refusals[0].reason, /mcp__db__query/);
    writeFileSync(path.join(clone, ".codex/hooks.json"), "{");
    assert.deepEqual(refused(planIn("codex")), ["hooks"]);
  });
});

test("a merging guide that allows only the merges a request names refuses the run", () => {
  withClone(({ plan }) => {
    const guide = (text, extra = {}) => plan(fakeGitHub({ issues: [issue(5)], files: { "delivery.md": HELD, "merging.md": text, ...extra } }), "5");
    const limits = [
      '- **Merge only when asked, and only the PR the request names.** "Merge it" covers\n  the PR under discussion.',
      "- **Approval to merge covers only the PR named.** A follow-up PR needs its own approval.",
      "The owner hands the merge over explicitly, and that authorization covers the\nPRs named in that turn only: never infer it from an earlier PR.",
      "- **An approval covers the PRs it names.** Ask for each batch.",
      "Never merge a pull request without being asked.",
      "Merge only on the maintainer's word.",
      "Never merge without the user's approval.",
      "Merge only when the user says so.",
      'Do not merge until the owner says "merge it".',
      "Don’t merge unless the user says so.",
      "Never merge until the owner tells you to.",
      "Only the owner merges.",
      "Each merge needs the user's approval for that pull request.",
    ];
    for (const text of limits) {
      const result = guide(`# Merging\n\n## Merging\n\n${text}\n`);
      assert.deepEqual(refused(result), ["merging-guide"], text);
      assert.match(result.refusals[0].reason, /merging\.md/);
      assert.deepEqual(refused(guide(`# Merging\n\n${text} A delivery run's grant covers the PRs it opens.\n`)), [], text);
    }
    for (const text of ["A delivery run's grant does not cover this repository.", "Delivery runs may not merge here."]) {
      assert.deepEqual(refused(guide(`# Merging\n\n${limits[0]} ${text}\n`)), ["merging-guide"], text);
      assert.deepEqual(refused(guide(`# Merging\n\n${text}\n`)), ["merging-guide"], text);
    }
    const fine = [
      "Never merge until every check is green.",
      "Pull requests merge only through the queue.",
      "- **A branch behind `main` can't merge.** Run `gh pr update-branch <n>` and wait.",
      "- **Confirm the checks are green, then merge.** Merge commits are the only method allowed.",
      "Ask the user to approve an empty commit. Here an approval to merge doesn't cover it.",
      "- **No branch names a version**, so open PRs merge in any order: each carries only its own fragment.",
      "The web suite proves names and roles, and the nightly runs only after a merge.",
    ];
    for (const text of fine) assert.deepEqual(refused(guide(`# Merging\n\n${text}\n`)), [], text);
    const moved = guide("## Guide\n\n`docs/landing.md`\n", { "docs/landing.md": limits[0] });
    assert.deepEqual([refused(moved), moved.mergingGuide], [["merging-guide"], "docs/landing.md"]);
    assert.deepEqual(refused(guide("## Guide\n\n`docs/gone.md`\n")), ["merging-guide"]);
    for (const value of ["docs/landing.md", "./docs/landing.md — how it lands", "[landing](docs/landing.md)"]) {
      const written = guide(`## Guide\n\n${value}\n`, { "docs/landing.md": limits[0] });
      assert.deepEqual([refused(written), written.mergingGuide], [["merging-guide"], "docs/landing.md"], value);
    }
    assert.deepEqual(refused(guide("## Guide\n\nask the owner\n")), ["merging-guide"]);
  });
});

test("a companion that is dirty or out of step refuses the run, and one that is absent does not", () => {
  withClone(({ base, clone, plan }) => {
    const files = { "delivery.md": HELD, "workspace.md": "## Private companion\n\n`private/` — its own Git repository, `acme/secret`.\n" };
    const github = (over = {}) => fakeGitHub({ issues: [issue(5)], files: { ...files, ...over } });
    const absent = plan(github(), "5");
    assert.deepEqual(refused(absent), []);
    assert.match(absent.notes.join(" "), /private\/.*not checked out/);
    const remote = path.join(base, "companion.git");
    const companion = path.join(clone, "private");
    const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
    git(base, "init", "-q", "--bare", "-b", "main", remote);
    git(base, "clone", "-q", remote, companion);
    writeFileSync(path.join(clone, ".git", "info", "exclude"), "/private/\n");
    git(companion, "checkout", "-q", "-B", "main");
    git(companion, "commit", "-q", "--allow-empty", "-m", "one");
    const why = () => plan(github(), "5").refusals.map((refusal) => `${refusal.id}: ${refusal.reason}`).join();
    assert.match(why(), /^companion: /, "never pushed");
    git(companion, "push", "-q", "-u", "origin", "main");
    assert.equal(why(), "");
    git(companion, "commit", "-q", "--allow-empty", "-m", "two");
    assert.match(why(), /^companion: .*not at the same commit/);
    git(companion, "push", "-q");
    writeFileSync(path.join(companion, "note.md"), "");
    assert.match(why(), /^companion: .*uncommitted/);
    assert.doesNotMatch(JSON.stringify(plan(github(), "5")), /secret/);
    assert.deepEqual(refused(plan(github({ "workspace.md": "## Private companion\n\nnone\n" }), "5")), []);
    assert.deepEqual(refused(plan(github({ "workspace.md": "## Private companion\n\nthe other one\n" }), "5")), ["companion"]);
  });
});

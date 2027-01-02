import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import fs, { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runCommand } from "../skills/deliver/deliver.mjs";
import { validateRepository } from "./check-docs.mjs";
import { fakeGitHub, issue, REPO } from "./deliver-fakes.mjs";
import { evaluate, parsePayload, splitCommands } from "./guard.mjs";

const windows = process.platform === "win32";
const skill = (file) => readFileSync(path.join(import.meta.dirname, "../skills/deliver", file), "utf8").replaceAll("\r\n", "\n");
const briefs = skill("briefs.md");

test("349: a continued prover keeps matching D7 out of refusal history", () => {
  const shell = briefs.split("## Shell")[1].split("## Refusals")[0].replace(/\n>\s*/g, " ").replace(/\s+/g, " ");
  const refusals = briefs.split("## Refusals")[1].split("## Implement")[0].replace(/[>\s]+/g, " ");
  // Pass the brief's probe and a subsequent committed read through the real guard.
  // No shell, Git process or external approval service runs here.
  const ctx = {
    platform: "linux", root: "/repo", cwd: "/repo", home: "/home/test",
    exists: (p) => p === "/repo/.git", missing: (p) => p !== "/repo/.git",
    readFile: () => null, git: () => null,
  };
  const guard = (command) => evaluate(parsePayload(JSON.stringify({
    tool_name: "Bash", tool_input: { command }, session_id: "owner", permission_mode: "default",
  })), ctx, { codex: true });
  const probe = shell.match(/run exactly `([^`]+)` on its own/)[1];
  const proof = guard(probe);
  assert.equal(proof.decision, "deny");
  assert.match(proof.reason, /\[guard D7\].*--session owner --permission-mode default --guarded "\/repo"/);
  assert.equal(guard("git diff abc1234 def5678 -- src/example.test.ts"), null);
  assert.ok(refusals.includes("Keep the matching D7 proof out of refusal history"), "D7 proof lacks an explicit exclusion from refusal history");
  assert.match(refusals, /Preserve all earlier refusals/);
  assert.match(refusals, /Every subsequent operational denial stops that operation/);
  assert.match(refusals, /Never repeat it through another launcher/);
  assert.match(shell, /Require the expected D7 denial matching <owner session, permission mode and guarded folder>/);
  assert.match(shell, /If missing, unexpected or mismatched, stop without changes and report failed proof/);
  assert.match(shell, /A match completes only the guard check\. Then verify the shell/);
  assert.match(shell, /Verify the supplied route and evidence for each required check before the first invocation/);
  assert.match(shell, /Describe only the operation being requested and the access it needs/);
  assert.match(shell, /read-only committed diff, specify the revisions and scope\. Describe scratch worktree creation separately/);
  const coordinator = skill("SKILL.md").replace(/\s+/g, " ");
  assert.match(coordinator, /Only the expected D7 response to this standalone probe satisfies the guard prerequisite\. It grants no permissions/);
  assert.match(coordinator, /Stop on missing, unexpected or mismatched proof/);
  const handoff = coordinator.split("**Refusals come first.**")[1].split("1. Report a refused merge")[0];
  assert.match(handoff, /Repeat standalone proof for every fresh, continued, replacement and delegated assignment/);
  assert.match(handoff, /owner's D7 session, permission mode and guarded folder/);
  assert.match(handoff, /Do not record a matching D7 proof as a refusal/);
  assert.match(handoff, /Preserve prior refusals and apply the rules below to any subsequent denial/);
});

test("coordinator and workers distinguish route evidence from future approval", () => {
  for (const text of [skill("SKILL.md").split("Then plan")[0], briefs.split("## Refusals")[0]]) {
    const instructions = text.replace(/[>\s]+/g, " ");
    assert.match(instructions, /current policy/i);
    assert.match(instructions, /prior successful run/i);
    assert.match(instructions, /operation, scope, environment and policy/);
    assert.match(instructions, /verify inheritance/i);
    assert.match(instructions, /does not guarantee automatic approval/);
    assert.match(instructions, /never retry/i);
  }
});

test("coordinator and worker cover Git status access and successful commands with denials", () => {
  const preflight = skill("SKILL.md").split("## 2. Preflight")[1].split("Then plan")[0];
  const shell = briefs.split("## Shell")[1].split("## Refusals")[0];
  for (const instructions of [preflight, shell]) {
    assert.match(instructions, /git status/);
    assert.match(instructions, /host [^.]*required and already authorized/);
    assert.match(instructions, /Skip optional\s+diagnostics without a verified route/);
  }
  assert.match(preflight, /on resume/);
  assert.match(preflight, /missing or uncertain[^.]*stop before starting or resuming/);
  assert.match(shell, /Stop and report if\s+>\s+required access is uncertain or missing/);
  const refusals = briefs.split("## Refusals")[1].split("## Implement")[0];
  assert.match(refusals, /permission denial in a warning counts as a refusal even with exit code 0/);
});

test("325: required checks inherit the access needs of nested Git diagnostics", (t) => {
  // Discover the real check's Git operation without reading any user configuration.
  const git = t.mock.method(childProcess, "execFileSync", () => "");
  syncBuiltinESMExports();
  try {
    validateRepository(import.meta.dirname);
  } finally {
    git.mock.restore();
    syncBuiltinESMExports();
  }
  const [program, args] = git.mock.calls[0].arguments;
  assert.equal(program, "git");
  assert.ok(args.includes("ls-files") && args.includes("--exclude-standard"));
  const preflight = skill("SKILL.md").split("## 2. Preflight")[1].split("Then plan")[0].replace(/\s+/g, " ");
  const shell = briefs.split("## Shell")[1].split("## Refusals")[0].replace(/[>\s]+/g, " ");
  for (const [role, text] of [["coordinator", preflight], ["worker", shell]]) {
    assert.ok(text.includes("node scripts/check-docs.mjs") && text.includes("git ls-files"), role + " misses Git inside check-docs");
  }
  assert.match(preflight, /Trace required checks .*npm scripts and Node helpers/);
  assert.match(preflight, /For each role verify that the authorized route covers the enclosing command and its subprocesses/);
  assert.match(preflight, /Approval for Git alone does not authorize a wrapper/);
  assert.match(preflight, /Pass each check's route and evidence in the Shell block/);
  assert.match(preflight, /If coverage is uncertain, stop before planning or resuming/);
  assert.match(shell, /Verify the supplied route and evidence for each required check before the first invocation/);
  assert.match(shell, /Confirm coverage for the enclosing command and its subprocesses for your role and each delegate/);
  assert.match(shell, /Stop and report any gap before running the check/);
});

test("delivery claim, cleanup and shared claim pass one literal assignee", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "delivery args "));
  try {
    const bash = windows ? path.resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe") : "bash";
    const coordinator = skill("SKILL.md");
    const commands = [coordinator, skill("../../settings/dev-flow.md")]
      .flatMap((body) => [...body.matchAll(/\x60gh issue edit <n> (--(?:add|remove)-assignee) (['"]?@me['"]?)\x60/g)]);
    assert.deepEqual(commands.map(([, flag]) => flag), ["--add-assignee", "--remove-assignee", "--add-assignee"]);
    if (!windows) for (const [, , value] of commands) assert.equal(value, "'@me'");
    // Capture native arguments without invoking gh or executing arbitrary skill text.
    const script = commands.map(([, flag, value]) => `git rev-parse --sq-quote ${flag} ${value} END`).join("\n");
    const expected = commands.map(([, flag]) => ` '${flag}' '@me' 'END'`);
    for (const [exe, args, file] of [[bash, [], "args.sh"], ...(windows ? [["pwsh", ["-NoProfile", "-File"], "args.ps1"]] : [])]) {
      writeFileSync(path.join(cwd, file), script);
      const output = execFileSync(exe, [...args, file], { cwd, encoding: "utf8" });
      assert.deepEqual(output.trimEnd().split(/\r?\n/), expected);
    }
    assert.match(coordinator, /Verify each\s+write separately with `gh issue view <n> --json assignees`/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function fixture(check) {
  const cwd = realpathSync.native(mkdtempSync(path.join(tmpdir(), "delivery checks ")));
  try {
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", `https://github.com/${REPO}.git`);
    const github = fakeGitHub({ issues: [issue(5)] });
    const run = (...args) => runCommand(args, { cwd, graphql: github, rest: github.rest });
    const session = ["--harness", "claude", "--session", "worker", "--permission-mode", "auto", "--guarded", cwd];
    const ticket = ["5", "--repo", REPO, ...session];
    check({ cwd, git, run, session, ticket });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("delivery passes the planned shell to the worker and keeps it on subsequent actions", () => {
  fixture(({ run, ticket, git }) => {
    const shell = windows ? path.resolve(git("--exec-path"), "../../../bin/bash.exe").replaceAll("\\", "/") : "bash";
    assert.equal(run("plan", ...ticket).shell, shell);
    assert.equal(run("start", ...ticket, "--preview", "5").next.shell, shell);
    assert.equal(run("event", "started", "--session", "worker", "--ticket", "5").next.shell, shell);
    assert.equal(run("next").next.shell, shell);
  });
});

test("delivery refuses missing Git Bash at preflight and rechecks before resume", { skip: !windows }, (t) => {
  fixture(({ run, ticket, session }) => {
    run("start", ...ticket, "--preview", "5");
    const before = run("status");
    const exists = fs.existsSync;
    const mock = t.mock.method(fs, "existsSync", (file) => !String(file).endsWith("bash.exe") && exists(file));
    syncBuiltinESMExports();
    try {
      assert.throws(() => run("resume", ...session), /Git Bash is missing/);
      assert.deepEqual(run("status"), before);
      run("end", "--session", "worker");
      assert.throws(() => run("plan", ...ticket), /Git Bash/);
      assert.throws(() => run("start", ...ticket, "--preview", "5"), /Git Bash/);
      assert.equal(run("status").active, false);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("delivery rejects ambiguous Windows shell discovery before planning", { skip: !windows }, (t) => {
  fixture(({ run, ticket }) => {
    const execute = spawnSync;
    let reported;
    const mock = t.mock.method(childProcess, "spawnSync", (cmd, args, options) =>
      args.includes("GIT_SHELL_PATH") ? { status: 0, stdout: reported, stderr: "" } : execute(cmd, args, options));
    syncBuiltinESMExports();
    try {
      for (reported of ["sh.exe", "prefix C:/Git/usr/bin/sh.exe", "C:/Git/usr/bin/sh.exe.extra"]) {
        assert.throws(() => run("plan", ...ticket), /Cannot identify Git Bash/);
      }
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

// Replay the literal PowerShell call from the brief with inert launchers. With no
// instruction the Windows tool interprets the settings command as PowerShell.
const wrap = (shell, check) => {
  const template = /\x60(& '<Git Bash>' -c '<check>'[^\x60]*)\x60/.exec(briefs)?.[1] ?? "<check>";
  return template.replace("<Git Bash>", () => shell.replaceAll("'", "''")).replace("<check>", () => check.replaceAll("'", "''"));
};

test("Windows delivery runs the first npm check in Git Bash", { skip: !windows }, () => {
  fixture(({ cwd, run, ticket }) => {
    const shell = run("plan", ...ticket).shell ?? "bash";
    writeFileSync(path.join(cwd, "bash.cmd"), "@echo WSL shim\r\n");
    for (const name of ["npm", "npx"]) {
      writeFileSync(path.join(cwd, name + ".ps1"), "Write-Output 'PowerShell'\nexit 1\n");
      writeFileSync(path.join(cwd, name), "#!/bin/bash\necho 'Git Bash'\npwd -W\nprintf '%s\\n' \"$@\"\nexit 17\n");
      const command = wrap(shell, name + " test 'two words' '$literal'");
      writeFileSync(path.join(cwd, "first.ps1"), command);
      const result = spawnSync("pwsh", ["-NoProfile", "-File", "first.ps1"], {
        cwd, env: { ...process.env, PATH: cwd + ";" + process.env.PATH }, encoding: "utf8",
      });
      assert.equal(result.stderr, "");
      assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["Git Bash", cwd.replaceAll("\\", "/"), "test", "two words", "$literal"]);
      assert.equal(result.status, 17);
    }
  });
});

test("delivery keeps the check visible to the guard in the worker brief", () => {
  const command = wrap("D:/Git Tools/bin/bash.exe", "npm run format:check");
  assert.ok(splitCommands(command, "powershell").some(({ words }) => words.join(" ") === "npm run format:check"));
  assert.match(briefs, /<next\.shell>/);
  assert.match(briefs.split("## Fix")[1], /\*\*Shell\*\*/);
  assert.match(skill("SKILL.md"), /\x60next\.shell\x60 in every assignment/);
});

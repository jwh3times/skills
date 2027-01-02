import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../skills/panel/panel.mjs", import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "panel setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  const config = join(dir, ".config", "panel", "presets.json");
  const env = { HOME: dir, USERPROFILE: dir, PATH: dir, SystemRoot: process.env.SystemRoot };
  function install(name, help, auth) {
    const script = join(dir, name + ".cjs");
    writeFileSync(script, `
      const args = process.argv.slice(2).join(" ");
      require("node:fs").appendFileSync(${JSON.stringify(log)}, "${name} " + args + "\\n");
      console.error("credential-canary");
      if (args === "--help") console.log(${JSON.stringify(help)});
      else if (args === "login status" || args === "auth status --json") {
        console.log(${JSON.stringify(auth)});
      } else process.exit(1);
    `);
    if (process.platform === "win32") {
      writeFileSync(join(dir, name + ".cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
    } else {
      writeFileSync(join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 });
    }
  }
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /credential-canary/);
    return result;
  }
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { dir, config, env, install, run, ok, calls: () => readFileSync(log, "utf8").trim().split("\n") };
}

function confirmed(t) {
  const fixtureData = fixture(t);
  const { dir, install, env, ok } = fixtureData;
  install("codex", "--model <MODEL>", "Logged in");
  install("claude", "--effort <level> (choices: medium, high, max)", '{"loggedIn":true}');
  install("agy", "--model <name> [possible values: flash, pro]");
  env.PATH += delimiter + process.env.PATH;
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  git("config", "user.name", "Panel Test");
  git("config", "user.email", "panel@example.org");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const draft = join(dir, "draft.json");
  const keys = ["source", "artifact", "goals", "bindingConstraints", "nonGoals",
    "settledDecisions", "openQuestions", "permittedContext", "evaluationCriteria"];
  writeFileSync(draft, JSON.stringify({ brief: Object.fromEntries(keys.map((k) => [k, "private-canary"])) }));
  const { runId } = ok("confirm", ok("preview", draft).version, draft);
  const file = join(dir, "request.json");
  function plan(request = {}) {
    writeFileSync(file, JSON.stringify(request));
    return ok("preflight", runId, file);
  }
  return { ...fixtureData, runId, file, plan };
}

test("preflight shows call limits and requires separate private peer permission", (t) => {
  const { ok, runId, file, plan, calls } = confirmed(t);
  const initial = ok("preflight", runId);
  assert.equal(initial.mode, "balanced");
  assert.deepEqual(initial.calls, { planned: 10, correction: 1, retries: 11, maximum: 22 });
  assert.deepEqual(initial.stages.map((s) => s.stage), ["proposals", "cross-review", "synthesis", "final-review", "correction"]);
  assert.ok(initial.stages.every((s) => s.runnable === false));
  assert.equal(initial.executionConfirmation, true);
  assert.equal(initial.sharingApproved, false);
  assert.doesNotMatch(JSON.stringify(initial), /private-canary/);
  const { presets } = ok("setup");
  presets.quick.trustedCalls = 6;
  presets.balanced.trustedCalls = 100;
  writeFileSync(file, JSON.stringify(presets));
  ok("save", ok("setup", file).version, file);
  const quick = plan({ mode: "quick" });
  assert.deepEqual(quick.calls, { planned: 3, correction: 0, retries: 3, maximum: 6 });
  assert.equal(quick.executionConfirmation, false);
  assert.equal(quick.sharingApproved, false);
  assert.deepEqual(quick.missingSharing, { brief: ["codex", "claude"], peers: ["invoker"] });
  const brief = ["codex", "claude", "antigravity"];
  const large = plan({ share: { brief, peers: [] } });
  assert.equal(large.executionConfirmation, true);
  assert.equal(large.sharingApproved, false);
  assert.deepEqual(large.missingSharing.peers, [...brief, "invoker"]);
  const request = { mode: "quick", share: { brief, peers: ["invoker"] } };
  const allowed = plan(request);
  assert.equal(allowed.sharingApproved, true);
  assert.equal(allowed.runnable, false);
  const selection = { provider: "claude", model: "opus", effort: "high" };
  assert.equal(plan({ ...request, synthesizer: selection }).executionConfirmation, true);
  const custom = plan({ ...request, participants: [selection, selection],
    synthesizer: selection, weights: { ...presets.quick.weights, alignment: 50 } });
  assert.equal(custom.executionConfirmation, true);
  assert.deepEqual(custom.missingSharing.peers, ["claude"]);
  assert.equal(custom.participants[1].model, "opus");
  assert.equal(custom.weights.alignment, 0.4);
  assert.equal(plan({ mode: "quick" }).participants[0].provider, "codex");
  const thorough = plan({ mode: "thorough", rebuttal: true, participants: Array(5).fill(selection) });
  assert.deepEqual(thorough.calls, { planned: 21, correction: 1, retries: 22, maximum: 44 });
  assert.ok(calls().every((s) => /^(codex --help|codex login status|claude --help|claude auth status --json|agy --help)$/.test(s)));
});

test("setup proposes diverse presets and saves only the reviewed settings", (t) => {
  const { dir, config, install, ok, run } = fixture(t);
  install("codex", "--model <MODEL>", "Logged in");
  install("claude", "--effort <level> (choices: medium, high, max)", '{"loggedIn":true}');
  const { presets } = ok("setup");
  assert.deepEqual(presets.quick.participants.map((p) => p.effort), ["medium", "medium"]);
  assert.deepEqual(presets.balanced.participants.map((p) => p.provider), ["codex", "claude", "codex"]);
  assert.deepEqual(presets.balanced.participants.map((p) => p.effort), ["high", "high", "high"]);
  assert.deepEqual(presets.thorough.participants.map((p) => p.effort), ["highest", "max", "highest"]);
  const file = join(dir, "settings.json");
  presets.quick.trustedCalls = 6;
  writeFileSync(file, JSON.stringify(presets));
  const { version } = ok("setup", file);
  assert.equal(run("save", "stale", file).status, 1);
  assert.equal(existsSync(config), false);
  ok("save", version, file);
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), presets);
  assert.deepEqual(ok("setup").presets, presets);
  const unavailable = { provider: "antigravity", model: "pro", effort: "medium" };
  presets.quick.participants[0] = unavailable;
  presets.quick.participants[1].effort = "low";
  writeFileSync(file, JSON.stringify(presets));
  const review = ok("setup", file);
  assert.deepEqual(review.support.quick, ["unavailable", "unsupported effort"]);
  assert.equal(run("save", review.version, file).status, 1);
  assert.deepEqual(ok("setup").presets.quick.participants.map((p) => p.provider), ["codex", "claude"]);
  rmSync(config);
  install("claude", "--effort <level> (choices: high, max)", '{"loggedIn":true}');
  const compatible = ok("setup");
  assert.deepEqual(compatible.presets.quick.participants.map((p) => p.provider), ["codex", "codex"]);
  assert.equal(compatible.presets.balanced.participants[1].provider, "claude");
});

test("invalid overrides cannot expand trust or silently change models", (t) => {
  const { plan, file, runId, run, ok } = confirmed(t);
  const { quick } = ok("setup").presets;
  const selection = { provider: "antigravity", model: "not-listed", effort: "high" };
  const unsupported = plan({ synthesizer: selection });
  assert.equal(unsupported.synthesizer.model, "not-listed");
  assert.equal(unsupported.support.synthesizer, "unsupported model");
  assert.equal(unsupported.support.p1, "unknown");
  assert.equal(unsupported.runnable, false);
  for (const request of [
    { trustedCalls: 100 }, { mode: "faster" }, { participants: [selection] },
    { mode: "thorough", participants: quick.participants },
    { mode: "thorough", participants: Array(6).fill(selection) },
    { mode: "quick", rebuttal: true }, { share: { peers: "invoker" } },
    { share: { brief: ["any"] } }, { weights: { alignment: 2 } },
    { weights: { ...quick.weights, risks: -1 } }, { synthesizer: { ...selection, provider: "other" } },
    { synthesizer: { ...selection, model: "" } }, { synthesizer: { ...selection, effort: "turbo" } },
  ]) {
    writeFileSync(file, JSON.stringify(request));
    const result = run("preflight", runId, file);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Invalid/);
  }
});

test("setup discovers metadata without leaking credentials or launching a model", (t) => {
  const { config, install, ok, calls } = fixture(t);
  install("codex", "--model <MODEL>", "Logged in using ChatGPT");
  install("claude", "--effort <level> (choices: \"medium\", \"high\", \"max\")",
    '{"loggedIn":false,"email":"credential-canary"}');
  const { providers } = ok("setup");
  assert.equal(providers.codex.auth, "authenticated");
  assert.equal(providers.codex.models, "unknown");
  assert.equal(providers.codex.adapter, "unavailable");
  assert.equal(providers.claude.auth, "unauthenticated");
  assert.deepEqual(providers.claude.efforts, ["medium", "high", "max"]);
  assert.equal(providers.antigravity.installed, false);
  install("agy", "--model <name> [possible values: flash, pro]");
  const second = ok("setup");
  assert.equal(second.providers.antigravity.auth, "unknown");
  assert.deepEqual(second.providers.antigravity.models, ["flash", "pro"]);
  assert.equal(existsSync(config), false);
  assert.deepEqual(calls().sort(), [
    "agy --help", ...Array(2).fill(["codex --help", "codex login status", "claude --help", "claude auth status --json"]).flat(),
  ].sort());
});

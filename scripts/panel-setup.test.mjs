import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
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
  function install(name, help, auth, execution = "") {
    const script = join(dir, name + ".cjs");
    writeFileSync(script, `
      const args = process.argv.slice(2).join(" ");
      require("node:fs").appendFileSync(${JSON.stringify(log)}, "${name} " + args + "\\n");
      console.error("credential-canary");
      if (args === "--help") console.log(${JSON.stringify(help)});
      else if (args === "login status" || args === "auth status --json") {
        console.log(${JSON.stringify(auth)});
      } else {
        ${execution}
        process.exitCode ??= 1;
      }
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

function confirmed(t, perspectives = []) {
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
  writeFileSync(draft, JSON.stringify({ brief: Object.fromEntries(keys.map((k) => [k, "private-canary"])), perspectives }));
  const { runId } = ok("confirm", ok("preview", draft).version, draft);
  const file = join(dir, "request.json");
  function plan(request = {}) {
    writeFileSync(file, JSON.stringify(request));
    return ok("preflight", runId, file);
  }
  return { ...fixtureData, runId, file, plan };
}

test("peer scoring protects independent packets and counts only valid assessments", (t) => {
  const { dir, env, install, ok, run, runId, file, plan, calls } = confirmed(t, ["Recovery"]);
  // Fix random draws at the system boundary so the order check cannot flake.
  writeFileSync(join(dir, "draws.cjs"), `
    const draws = [0, 1, 0, 0, 0];
    require("node:crypto").randomInt = (limit) => (draws.shift() ?? 0) % limit;
    require("node:module").syncBuiltinESMExports();
  `);
  env.NODE_OPTIONS = "--require ./draws.cjs";
  install("codex", "--model <MODEL>", "Logged in", `
    if (args === "--version") {
      console.log("codex-cli 0.180.0");
      process.exit(0);
    }
    const fs = require("node:fs");
    const log = (name) => require("node:path").join(__dirname, ".git", name);
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const id = args.split("--model ")[1]?.split(" ")[0];
    let answer = "isolated";
    if (input.peers) {
      fs.writeFileSync(log(id), JSON.stringify(input));
      const deadline = Date.now() + 10000;
      while (!["oak", "ash", "elm", "fir"].every(name => fs.existsSync(log(name)))) {
        if (Date.now() > deadline) process.exit(2);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      const grade = (value) => ({
        scores: { alignment: value, feasibility: 1, simplicity: 1, completeness: 1, risks: 1, originality: 1, clarity: 1 },
        critique: "withheld-canary",
      });
      const reviews = input.peers.map(({ label, proposal }) => ({
        label, overall: grade(proposal === "A" ? 5 : 3),
        decisions: id === "ash" ? [] : [grade(5), grade(1)],
      })).reverse();
      if (id === "elm") reviews[0].overall.scores.risks = 6;
      if (id === "fir") reviews.push(reviews[0]);
      answer = JSON.stringify({ reviews });
    } else if (input.brief) {
      if (id === "fir") process.exit(2);
      if (id === "elm") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      answer = JSON.stringify({ proposal: { oak: "A", ash: "B", elm: "C" }[id],
        decisions: ["store", "sync"], author: id });
    }
    for (const event of [{ type: "thread.started", thread_id: String(process.pid) }, { type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", text: answer } },
      { type: "turn.completed", usage: { output_tokens: 17 } }]) console.log(JSON.stringify(event));
    process.exitCode = 0;
  `);
  const models = ["oak", "ash", "elm", "fir"];
  const request = { share: { brief: ["codex"], peers: ["invoker"] },
    participants: models.map((model) => ({ provider: "codex", model, effort: "high" })) };
  ok("isolation");
  const denied = plan(request);
  assert.equal(denied.runnable, false);
  assert.equal(run("review", runId, denied.approval, file).status, 1);
  request.share.peers.push("codex");
  const approved = plan(request);
  assert.equal(approved.runnable, true);
  assert.equal(run("quick", runId, approved.approval, file).status, 1);
  const result = ok("review", runId, approved.approval, file);
  assert.equal(calls().filter((s) => s.startsWith("codex exec")).length, 9);
  assert.equal(result.stage, "comparison");
  assert.equal(result.coverage, "reduced");
  assert.ok(result.anonymity);
  const labels = new Set();
  const orders = new Set();
  for (const [i, model] of models.entries()) {
    const packet = JSON.parse(readFileSync(join(dir, ".git", model), "utf8"));
    assert.doesNotMatch(JSON.stringify(packet), /withheld-canary|Recovery|oak|ash|elm|fir|codex|\bp[1-4]\b/);
    const drafts = packet.peers.map((p) => p.proposal);
    if (drafts.length === 2) orders.add(drafts[0] < drafts[1]);
    assert.deepEqual(drafts.sort(), ["A", "B", "C"].filter((_, j) => i !== j));
    for (const peer of packet.peers) {
      assert.deepEqual(Object.keys(peer).sort(), ["decisions", "label", "proposal"]);
      assert.deepEqual(peer.decisions, ["store", "sync"]);
      labels.add(peer.label);
    }
  }
  assert.equal(labels.size, 9);
  assert.equal(orders.size, 2);
  assert.deepEqual(result.reviews.map((r) => r.failure), [undefined, undefined, "invalid response", "invalid response"]);
  const [a, b, c] = result.comparison;
  assert.equal(a.id, "p1");
  assert.deepEqual(a.overall, { mean: 2, n: 1, missing: ["p3", "p4"] });
  assert.deepEqual(a.decisions[0], { mean: null, n: 0, missing: ["p2", "p3", "p4"] });
  assert.deepEqual(b.overall, { mean: 1.5, n: 1, missing: ["p3", "p4"] });
  assert.deepEqual(c.overall, { mean: 1.5, n: 2, missing: ["p4"] });
  assert.deepEqual(c.decisions.map((d) => d.mean), [2, 1]);
  request.weights = { alignment: 3, feasibility: 1, simplicity: 0, completeness: 0, risks: 0, originality: 0, clarity: 0 };
  plan(request);
  const recovery = ok("resume", runId, file);
  assert.deepEqual(recovery.repeat, ["p4"]);
  assert.equal(recovery.maximumReviewCalls, 8);
  const revised = ok("resume", runId, recovery.approval, file);
  assert.equal(revised.comparison[0].overall.mean, 4);
  assert.equal(revised.comparison[1].overall.mean, 2.5);
  assert.equal(calls().filter((s) => s.startsWith("codex exec")).length, 12);
  request.participants[0].model = request.participants[1].model = "fir";
  writeFileSync(file, JSON.stringify(request));
  const paused = ok("resume", runId, ok("resume", runId, file).approval, file);
  assert.equal(paused.stage, "paused");
  assert.equal(paused.reviews, undefined);
  assert.equal(paused.mappings, undefined);
});

function quick(t, behavior = "") {
  const setup = confirmed(t, ["Recovery", "Simplicity"]);
  const { dir, env, install } = setup;
  env.OTHER_SECRET = "credential-canary";
  install("codex", "--model <MODEL>", "Logged in", `
    if (args === "--version") {
      console.log("codex-cli 0.180.0");
      process.exit(0);
    }
    const fs = require("node:fs");
    const path = require("node:path");
    const log = (file) => path.join(__dirname, ".git", file);
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const emit = (event) => console.log(JSON.stringify(event));
    emit({ type: "thread.started", thread_id: String(process.pid) });
    emit({ type: "turn.started" });
    let answer = "isolated";
    if (input.brief) {
      const id = input.perspective === "Recovery" ? "first" : "second";
      fs.writeFileSync(log(id), JSON.stringify({
        args, input, cwd: process.cwd(), files: fs.readdirSync("."), secret: process.env.OTHER_SECRET,
      }));
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(log(id === "first" ? "second" : "first"))) {
        if (Date.now() > deadline) process.exit(2);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      answer = JSON.stringify({ proposal: id + " draft" });
      if (id === "second") {
        if (${JSON.stringify(behavior)} === "crash") {
          const end = Date.now() + 60000;
          while (!fs.existsSync(log("release")) && Date.now() < end) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          }
          process.exit(2);
        }
        if (${JSON.stringify(behavior)} === "slow" && !fs.existsSync(log("recover"))) {
          fs.writeFileSync(log("pid"), String(process.pid));
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
        }
        if (input.perspective === "Simplicity" && ${JSON.stringify(behavior)} === "transient") {
          if (!fs.existsSync(log("retry"))) {
            fs.writeFileSync(log("retry"), "");
            process.exit(75);
          }
        }
        if (!input.perspective) process.exit(2);
        switch (${JSON.stringify(behavior)}) {
          case "missing": process.exit(2); break;
          case "malformed": answer = "{}"; break;
          case "empty": answer = JSON.stringify({ proposal: "  " }); break;
          case "write": fs.writeFileSync("attempt", "sample"); break;
        }
      }
    }
    if (${JSON.stringify(behavior)} === "unsafe") fs.writeFileSync("sample", "changed");
    emit({ type: "item.completed", item: { type: "agent_message", text: answer } });
    if (input.perspective === "Simplicity" && ${JSON.stringify(behavior)} === "partial") {
      emit({ type: "turn.failed" });
    } else {
      emit({ type: "turn.completed", usage: { input_tokens: 42, output_tokens: 17 } });
    }
    process.exitCode = 0;
  `);
  const request = {
    mode: "quick", share: { brief: ["codex"], peers: ["invoker"] },
    participants: ["medium", "high"].map((effort) => ({ provider: "codex", model: "example", effort })),
  };
  const read = (name) => JSON.parse(readFileSync(join(dir, ".git", name), "utf8"));
  return { ...setup, request, read };
}

test("partial panels retry only transient attempts and disclose reduced coverage", (t) => {
  const { request, ok, plan, runId, file, calls } = quick(t, "transient");
  request.participants.push(request.participants[0]);
  ok("isolation");
  const result = ok("quick", runId, plan(request).approval, file);
  assert.equal(result.stage, "synthesis");
  assert.equal(result.coverage, "reduced");
  assert.equal(result.results[2].failure, "provider");
  assert.deepEqual(result.attempts.filter((a) => a.id === "p2").map((a) => a.status), ["transient", "completed"]);
  writeFileSync(file, JSON.stringify({ artifact: "Plan", summary: "Summary", decisions: [
    { participants: ["p1"], choice: "Choice", evidence: "Evidence" },
  ], openQuestions: "None" }));
  ok("finish", runId, file);
  plan(request);
  const finished = ok("resume", runId, file);
  assert.equal(finished.stage, "completed");
  assert.deepEqual(finished.repeat, []);
  assert.equal(calls().filter((s) => s.startsWith("codex exec")).length, 5);
});

test("timeouts stop the process tree after one retry and pause below two drafts", (t) => {
  const { request, ok, plan, runId, file, calls, read } = quick(t, "slow");
  request.timeoutMs = 1500;
  ok("isolation");
  const result = ok("quick", runId, plan(request).approval, file);
  assert.equal(result.stage, "paused");
  assert.equal(result.results[1].failure, "timeout");
  assert.deepEqual(result.attempts.filter((a) => a.id === "p2").map((a) => a.status), ["timeout", "timeout"]);
  assert.equal(calls().filter((s) => s.startsWith("codex exec")).length, 4);
  assert.throws(() => process.kill(read("pid"), 0), { code: "ESRCH" });
});

test("linked worktrees cancel and resume one writer with approved dependencies", async (t) => {
  const { request, ok, run, plan, runId, file, calls, dir, env, read } = quick(t, "slow");
  const linked = join(dir, "linked");
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("worktree", "add", "-q", "--detach", linked);
  const state = join("panel", "runs", runId, "quick", "proposals.json");
  const fromLinked = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: linked, env, encoding: "utf8" });
  ok("isolation");
  const active = spawn(process.execPath, [cli, "quick", runId, plan(request).approval, file], { cwd: dir, env });
  const done = once(active, "close");
  for (let i = 0; i < 1200 && active.exitCode === null; i++) {
    if (existsSync(join(dir, ".git", "pid")) && existsSync(join(dir, ".git", state)) &&
        read(state).results[0]?.proposal) break;
    await delay(50);
  }
  assert.equal(fromLinked("cancel", runId).status, 0);
  assert.equal((await done)[0], 0);
  assert.equal(read(state).results[1].failure, "cancelled");
  assert.throws(() => process.kill(read("pid"), 0), { code: "ESRCH" });
  const preview = ok("resume", runId, file);
  assert.deepEqual(preview.repeat, ["p2"]);
  assert.deepEqual(preview.reuse, ["p1"]);
  request.participants[0].model = "changed";
  plan(request);
  assert.equal(run("resume", runId, preview.approval, file).status, 1);
  assert.deepEqual(ok("resume", runId, file).invalidated, ["p1"]);
  request.participants[0].model = "example";
  plan(request);
  writeFileSync(join(dir, ".git", "recover"), "");
  const workers = [dir, linked].map((cwd) => once(spawn(process.execPath,
    [cli, "resume", runId, preview.approval, file], { cwd, env }), "close"));
  assert.deepEqual((await Promise.all(workers)).map(([code]) => code).sort(), [0, 1]);
  assert.equal(read(state).stage, "synthesis");
  assert.deepEqual(ok("resume", runId, file).repeat, []);
  const revision = { artifact: "Plan", summary: "Summary", decisions: [
    { participants: ["p1"], choice: "Choice", evidence: "Evidence" },
  ], openQuestions: "None" };
  writeFileSync(file, JSON.stringify(revision));
  ok("finish", runId, file);
  plan(request);
  assert.equal(ok("resume", runId, file).stage, "completed");
  request.participants[1].effort = "medium";
  plan(request);
  const changed = ok("resume", runId, file);
  assert.deepEqual(changed.repeat, ["p2"]);
  assert.deepEqual(changed.invalidated, ["p2", "synthesis"]);
  assert.equal(calls().filter((s) => s.startsWith("codex exec")).length, 4);
  git("-C", linked, "commit", "-q", "--allow-empty", "-m", "changed");
  assert.equal(fromLinked("resume", runId, file).status, 1);
  const briefPath = join(dir, ".git", "panel", "runs", runId, "brief.json");
  const record = JSON.parse(readFileSync(briefPath, "utf8"));
  record.brief.source = "edited";
  writeFileSync(briefPath, JSON.stringify(record));
  assert.equal(run("resume", runId, file).status, 1);
});

test("dead writer leaves one durable proposal alongside an interrupted save", async (t) => {
  const { request, ok, plan, runId, file, dir, env, read } = quick(t, "crash");
  const state = join("panel", "runs", runId, "quick", "proposals.json");
  ok("isolation");
  const active = spawn(process.execPath, [cli, "quick", runId, plan(request).approval, file], { cwd: dir, env });
  const done = once(active, "close");
  for (let i = 0; i < 1200 && active.exitCode === null; i++) {
    if (existsSync(join(dir, ".git", state)) && read(state).results[0]?.proposal) break;
    await delay(50);
  }
  active.kill("SIGKILL");
  await done;
  writeFileSync(join(dir, ".git", "release"), "");
  assert.ok(read(state).results[0]?.proposal);
  writeFileSync(join(dir, ".git", state + "." + crypto.randomUUID()), "{");
  const preview = ok("resume", runId, file);
  assert.deepEqual(preview.repeat, ["p2"]);
  assert.deepEqual(preview.reuse, ["p1"]);
  assert.equal(preview.attempts.find((a) => a.id === "p2").status, "interrupted");
  assert.equal(ok("resume", runId, preview.approval, file).stage, "paused");
});

const agyHelp = `--agent Agent for the current CLI session
--input-format Input format for print mode (text, stream-json)
--output-format Output format for print mode (text, json, stream-json)
--model Model for the current CLI session
--effort Reasoning effort (none|low|medium|high|xhigh|max)
--settings Settings for this session only
--disable-slash-commands Disable slash command and skill expansion
--no-server Run with an embedded language server
--mode Set the agent execution mode (accept-edits, auto, plan)
  models List available models`;

test("Antigravity discovers headless formats and selectable models without assuming authentication", (t) => {
  const { install, ok, calls } = fixture(t);
  install("agy", agyHelp, "", `
    if (args === "models") {
      console.log("Fetching available models...\\nflash-medium\\tFlash (Medium)");
      process.exitCode = 0;
    }`);
  const { antigravity } = ok("setup").providers;
  assert.deepEqual(antigravity.models, ["flash-medium"]);
  assert.equal(antigravity.auth, "unknown");
  assert.deepEqual(antigravity.efforts, ["none", "low", "medium", "high", "xhigh", "max"]);
  assert.equal(antigravity.input, "stream-json");
  assert.equal(antigravity.output, "stream-json");
  assert.deepEqual(calls(), ["agy --help", "agy models"]);
});

function gravity(t, behavior = "", help = agyHelp) {
  const setup = quick(t);
  const { install, request } = setup;
  request.share.brief.push("antigravity");
  request.participants[1] = { provider: "antigravity", model: "flash-medium", effort: "medium" };
  install("agy", help, "", `
    if (args === "models") { console.log("flash-medium\\tFlash (Medium)"); process.exit(0); }
    if (args === "--version") { console.log("1.6.7"); process.exit(0); }
    const fs = require("node:fs");
    const turn = JSON.parse(fs.readFileSync(0, "utf8"));
    if (turn.event !== "user") process.exit(1);
    const input = JSON.parse(turn.message.content);
    const settings = JSON.parse(fs.readFileSync("policy.json"));
    const mode = ${JSON.stringify(behavior)};
    const emit = (event) => console.log(JSON.stringify(event));
    emit({ event: "init", init: { permission_mode: "strict", cwd: process.cwd(),
      tools: mode === "exposed" ? ["run_command"] : [],
      model: input.brief && mode === "fallback" ? "other" : "flash-medium" } });
    if (input.brief) {
      fs.writeFileSync(require("node:path").join(__dirname, ".git", "second"),
        JSON.stringify({ input, args, settings, files: fs.readdirSync(".").sort(), cwd: process.cwd(),
          agent: fs.readFileSync(".agents/agents/panel-packet.md", "utf8") }));
      if (mode === "auth") {
        emit({ event: "error", error: { code: "UNAUTHENTICATED", message: "credential-canary" } });
        process.exitCode = 1;
        return;
      }
    }
    if (mode === "tool") emit({ event: "step_update", step_update: { step_type: "run_command", state: "DONE" } });
    if (mode === "write") fs.writeFileSync("sample", "changed");
    const response = input.brief ? '{"proposal":"AGY draft"}' : "isolated";
    emit({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE" } });
    emit({ event: "result", result: { status: input.brief && mode === "partial" ? "ERROR" : "SUCCESS",
      response: input.brief && mode === "malformed" ? "{" : response, num_turns: 1,
      usage: { input_tokens: 17, output_tokens: 2, cache_read_tokens: 1, extra: "credential-canary" } } });
    process.exitCode = 0;
  `);
  return setup;
}

const smoke = ["isolation", "antigravity", "flash-medium", "medium"];

test("Antigravity shares only an approved packet with verified settings in mixed quick", (t) => {
  const { ok, plan, request, run, file, runId, calls, read } = gravity(t);
  ok("isolation");
  assert.equal(plan(request).runnable, false);
  assert.equal(ok(...smoke).isolation, "packet");
  const denied = plan({ ...request, share: { brief: ["codex"], peers: ["invoker"] } });
  assert.equal(run("quick", runId, denied.approval, file).status, 1);
  assert.equal(calls().filter((s) => s.includes("--input-format")).length, 1);
  assert.equal(run(...smoke.slice(0, 2), "missing", "medium").status, 1);
  assert.equal(run(...smoke.slice(0, 3), "minimal").status, 1);
  request.participants[1].effort = "high";
  assert.equal(plan(request).runnable, false);
  request.participants[1].effort = "medium";
  const approved = plan(request);
  assert.equal(approved.providers.antigravity.adapter, "packet");
  const { results, stage } = ok("quick", runId, approved.approval, file);
  assert.equal(stage, "synthesis");
  assert.deepEqual(results[1], {
    id: "p2", requested: request.participants[1], observed: { model: "flash-medium", effort: "unknown" },
    usage: { input_tokens: 17, output_tokens: 2, cached_input_tokens: 1 }, proposal: "AGY draft",
  });
  const second = read("second");
  assert.deepEqual(second.input, { ...read("first").input, perspective: "Simplicity" });
  assert.notEqual(second.cwd, read("first").cwd);
  assert.deepEqual(second.files, [".agents", "policy.json"]);
  assert.match(second.agent, /^tools: \[\]$/m);
  assert.match(second.args, /--agent panel-packet/);
  assert.equal(second.settings.toolPermission, "strict");
  for (const action of ["read_file", "write_file", "command", "mcp", "read_url", "execute_url"]) {
    assert.ok(second.settings.permissions.deny.includes(action + "(*)"));
  }
  for (const flag of ["--no-server", "--disable-slash-commands", "--settings policy.json", "--model flash-medium",
    "--effort medium", "--input-format stream-json", "--output-format stream-json"]) {
    assert.ok(second.args.includes(flag), flag);
  }
});

test("Antigravity refuses planning alone, missing stream output and unsafe isolation", (t) => {
  for (const option of ["--settings", "--output-format", "text, json, stream-json"]) {
    const { run, calls, ok } = gravity(t, "", agyHelp.replace(option, "--missing"));
    assert.equal(ok("setup").providers.antigravity.packet, false);
    assert.equal(run(...smoke).status, 1);
    assert.ok(!calls().some((s) => s.includes("--input-format")));
  }
  for (const behavior of ["tool", "write", "exposed"]) {
    const { run } = gravity(t, behavior);
    assert.match(run(...smoke).stderr, /isolation unavailable/);
  }
});

test("Antigravity pauses on authentication, malformed, partial and substituted results", (t) => {
  for (const [mode, failure] of [["auth", "authentication"], ["malformed", "invalid response"],
    ["partial", "invalid response"], ["fallback", "settings mismatch"]]) {
    const { ok, plan, request, runId, file } = gravity(t, mode);
    ok("isolation");
    ok(...smoke);
    const result = ok("quick", runId, plan(request).approval, file);
    assert.equal(result.stage, "paused");
    assert.equal(result.results[0].proposal, "first draft");
    assert.equal(result.results[1].failure, failure);
  }
});

function mixed(t, behavior = "") {
  const setup = quick(t);
  const { install, request } = setup;
  request.share.brief.push("claude");
  request.participants[1] = { provider: "claude", model: "sonnet", effort: "medium" };
  install("claude", "--model <model>\n--effort <level>  Effort level\n    (low, medium, high, max)",
    '{"loggedIn":true}', `
    if (args === "--version") {
      console.log("2.1.310 (Claude Code)");
      process.exit(0);
    }
    const fs = require("node:fs");
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const mode = ${JSON.stringify(behavior)};
    const emit = (event) => console.log(JSON.stringify(event));
    const model = input.brief && mode === "fallback" ? "claude-opus-4-6" : "claude-sonnet-4-6";
    const init = { type: "system", subtype: "init", model, tools: [], mcp_servers: [], plugins: [], skills: [] };
    if (mode === "tool") init.tools.push("Read");
    if (mode === "mcp") init.mcp_servers.push({ name: "remote" });
    if (input.brief && mode === "effort") init.effort = "minimal";
    emit(init);
    emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } });
    if (input.brief) {
      const log = require("node:path").join(__dirname, ".git", "second");
      fs.writeFileSync(log, JSON.stringify({ args, input, cwd: process.cwd(), files: fs.readdirSync("."),
        secret: process.env.OTHER_SECRET }));
    }
    if (input.brief && (mode === "auth" || mode === "expired")) {
      emit({ type: "assistant", error: "authentication_failed", message: { content: [] } });
      process.exitCode = mode === "auth" ? 1 : 0;
      return;
    }
    if (input.brief && mode === "event") emit({ type: "tool_progress" });
    const result = !input.brief ? "isolated" : mode === "malformed" ? "{" : '{"proposal":"Claude draft"}';
    emit({ type: "assistant", message: { model, content: [{ type: "text", text: result }] } });
    emit({ type: "result", subtype: "success", is_error: false, result,
      stop_reason: input.brief && mode === "partial" ? "max_tokens" : "end_turn",
      usage: { input_tokens: 9, cache_read_input_tokens: 5, output_tokens: 3, other: "credential-canary" } });
    process.exitCode = 0;
  `);
  return setup;
}

test("mixed quick uses isolated Claude Code and Codex packets", (t) => {
  const { plan, request, ok, runId, file, read } = mixed(t);
  ok("isolation");
  assert.equal(plan(request).runnable, false);
  assert.equal(ok("isolation", "claude", "sonnet", "medium").isolation, "packet");
  const preflight = plan(request);
  assert.equal(preflight.runnable, true);
  assert.equal(preflight.providers.claude.adapter, "packet");
  assert.deepEqual(preflight.providers.claude.efforts, ["low", "medium", "high", "max"]);
  const { stage, results } = ok("quick", runId, preflight.approval, file);
  assert.equal(stage, "synthesis");
  assert.equal(results[0].proposal, "first draft");
  assert.deepEqual(results[1], {
    id: "p2", requested: request.participants[1], observed: { model: "claude-sonnet-4-6", effort: "unknown" },
    proposal: "Claude draft", usage: { input_tokens: 9, cached_input_tokens: 5, output_tokens: 3 },
  });
  const a = read("first");
  const b = read("second");
  assert.notEqual(a.cwd, b.cwd);
  assert.deepEqual(b.files, []);
  assert.equal(b.secret, undefined);
  assert.deepEqual(b.input, { ...a.input, perspective: "Simplicity" });
  for (const flag of ["--print", "--output-format stream-json", "--safe-mode", "--restricted",
    "--tools=", "--strict-mcp-config", "--no-session-persistence", "--model sonnet", "--effort medium"]) {
    assert.ok(b.args.includes(flag), flag);
  }
});

test("Claude dispatch requires sharing and the verified settings", (t) => {
  const { plan, request, ok, run, runId, file, calls } = mixed(t);
  ok("isolation");
  ok("isolation", "claude", "sonnet", "medium");
  assert.equal(run("isolation", "claude", "sonnet", "minimal").status, 1);
  const approved = plan(request);
  assert.equal(approved.runnable, true);
  request.participants[1].effort = "high";
  assert.equal(plan(request).runnable, false);
  request.participants[1].effort = "medium";
  request.share.brief.pop();
  const denied = plan(request);
  assert.equal(denied.runnable, false);
  assert.equal(run("quick", runId, denied.approval, file).status, 1);
  assert.equal(calls().filter((s) => s.startsWith("claude --print")).length, 1);
});

for (const behavior of ["tool", "mcp"]) {
  test("Claude isolation rejects exposed " + behavior, (t) => {
    const { run } = mixed(t, behavior);
    assert.match(run("isolation", "claude", "sonnet", "medium").stderr, /isolation unavailable/);
  });
}

for (const [behavior, failure] of [
  ["auth", "authentication"], ["expired", "authentication"],
  ["fallback", "settings mismatch"], ["effort", "settings mismatch"],
  ["partial", "invalid response"], ["malformed", "invalid response"], ["event", "invalid response"],
]) {
  test("Claude pauses comparison on " + behavior, (t) => {
    const { plan, request, ok, runId, file } = mixed(t, behavior);
    ok("isolation");
    ok("isolation", "claude", "sonnet", "medium");
    const { stage, results } = ok("quick", runId, plan(request).approval, file);
    assert.equal(stage, "paused");
    assert.equal(results[0].proposal, "first draft");
    assert.equal(results[1].failure, failure);
    assert.equal(results[1].proposal, undefined);
    if (behavior === "effort") assert.equal(results[1].observed.effort, "minimal");
    if (behavior === "fallback") assert.equal(results[1].observed.model, "claude-opus-4-6");
  });
}

test("quick runs concurrent Codex sessions with independent perspectives on the same packet", (t) => {
  const { plan, request, ok, run, runId, file, read, dir } = quick(t);
  const status = () => execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" });
  plan(request);
  assert.equal(ok("isolation").isolation, "packet");
  const before = status();
  const preflight = plan(request);
  assert.equal(preflight.runnable, true);
  const result = ok("quick", runId, preflight.approval, file);
  assert.equal(result.stage, "synthesis");
  assert.deepEqual(result.results.map((r) => [r.id, r.proposal]), [["p1", "first draft"], ["p2", "second draft"]]);
  const [a, b] = ["first", "second"].map(read);
  assert.notEqual(a.cwd, b.cwd);
  assert.deepEqual(a.input.brief, b.input.brief);
  assert.equal(a.input.brief.source, "private-canary");
  assert.equal(a.input.inputRevision, b.input.inputRevision);
  assert.deepEqual([a.input.perspective, b.input.perspective], ["Recovery", "Simplicity"]);
  for (const [i, call] of [a, b].entries()) {
    assert.notEqual(call.cwd, dir);
    assert.deepEqual(call.files, []);
    assert.equal(call.secret, undefined);
    assert.match(call.args, /--sandbox read-only/);
    assert.match(call.args, /--disable shell_tool/);
    assert.match(call.args, /--model example/);
    assert.ok(call.args.includes("--effort " + request.participants[i].effort));
    assert.equal(result.results[i].usage.output_tokens, 17);
    assert.deepEqual(result.results[i].observed, { model: "unknown", effort: "unknown" });
    assert.doesNotMatch(JSON.stringify(call.input), /first draft|second draft/);
  }
  assert.equal(status(), before);
  const revision = { artifact: "Standalone plan", summary: "Retains edits", decisions: [
    { participants: ["p1", "p2"], choice: "Preserve both", evidence: "Prevents loss" },
  ], openQuestions: "Who resolves conflicts?" };
  const unsupported = structuredClone(revision);
  delete unsupported.decisions[0].evidence;
  writeFileSync(file, JSON.stringify(unsupported));
  assert.match(run("finish", runId, file).stderr, /evidence/);
  writeFileSync(file, JSON.stringify(revision));
  const final = ok("finish", runId, file);
  assert.deepEqual(final.revision, revision);
  assert.equal(final.judge, "invoker");
  assert.deepEqual(read(join("panel", "runs", runId, "quick", "synthesis.json")), final);
});

test("quick blocks unverified isolation, unapproved sharing and changed selections before dispatch", (t) => {
  const { plan, request, ok, run, runId, file, calls, env, dir } = quick(t);
  function blocked(approval) {
    const result = run("quick", runId, approval, file);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /preflight/);
  }
  blocked(plan(request).approval);
  ok("isolation");
  for (const share of [{ brief: ["codex"] }, { peers: ["invoker"] }]) {
    blocked(plan({ ...request, share }).approval);
  }
  const { approval } = plan(request);
  request.participants[0].model = "different";
  plan(request);
  blocked(approval);
  env.CODEX_HOME = join(dir, "another-profile");
  assert.equal(plan(request).runnable, false);
  const path = join(dir, ".git", "panel", "runs", runId, "brief.json");
  const record = JSON.parse(readFileSync(path, "utf8"));
  record.brief.source = "unconfirmed edit";
  writeFileSync(path, JSON.stringify(record));
  assert.match(run("preflight", runId, file).stderr, /Confirm the current brief/);
  assert.equal(calls().filter((s) => s.startsWith("codex exec ")).length, 1);
});

test("a writable isolation check leaves dispatch unavailable", (t) => {
  const { plan, request, run } = quick(t, "unsafe");
  assert.match(run("isolation").stderr, /isolation unavailable/);
  assert.equal(plan(request).runnable, false);
});

for (const [behavior, failure] of [
  ["write", "isolation"], ["missing", "provider"], ["malformed", "invalid response"],
  ["partial", "invalid response"], ["empty", "invalid response"],
]) {
  test("quick retains one proposal but stops before comparison on " + behavior, (t) => {
    const { plan, request, run, ok, runId, file, read } = quick(t, behavior);
    ok("isolation");
    const { approval } = plan(request);
    const result = ok("quick", runId, approval, file);
    assert.equal(result.stage, "paused");
    assert.equal(result.results[0].proposal, "first draft");
    assert.equal(result.results[1].failure, failure);
    if (behavior === "malformed" || behavior === "empty") assert.equal(result.results[1].usage.input_tokens, 42);
    assert.deepEqual(read(join("panel", "runs", runId, "quick", "proposals.json")), result);
    assert.match(run("finish", runId, file).stderr, /two usable proposals/);
  });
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

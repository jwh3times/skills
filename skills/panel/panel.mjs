#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setup, save, preflight, adapters, checkPair, participantId } from "./presets.mjs";

function revParse(...args) {
  // A separate Git directory may end in whitespace. Remove only Git's line terminator.
  return execFileSync("git", ["rev-parse", ...args], { encoding: "utf8" }).replace(/\n$/, "");
}

const fields = [
  "source", "artifact", "goals", "bindingConstraints", "nonGoals",
  "settledDecisions", "openQuestions", "permittedContext", "evaluationCriteria",
];

function hasText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function briefVersion({ inputRevision, brief, perspectives }) {
  return createHash("sha256").update(JSON.stringify({ inputRevision, brief, perspectives })).digest("hex");
}

function preview(file) {
  const { brief, perspectives = [], ...extra } = JSON.parse(readFileSync(file, "utf8")) ?? {};
  const missing = fields.filter((field) => !hasText(brief?.[field]));
  if (missing.length) throw new Error(`Need text for brief fields: ${missing.join(", ")}`);
  if (Object.keys(extra).length || Object.keys(brief).length !== fields.length) {
    throw new Error("Unexpected field. Keep perspectives separate from the shared brief.");
  }
  if (!Array.isArray(perspectives) || !perspectives.every(hasText)) {
    throw new Error("Expected perspectives to be an array of nonempty strings.");
  }
  const input = { inputRevision: revParse("HEAD"), brief, perspectives };
  return { ...input, version: briefVersion(input) };
}

function runsDirectory() {
  return join(revParse("--path-format=absolute", "--git-common-dir"), "panel", "runs");
}

function confirm(file, version) {
  const reviewed = preview(file);
  if (reviewed.version !== version) throw new Error("Inputs changed. Run preview again.");
  const runs = runsDirectory();
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  const record = { ...reviewed, runId: randomUUID() };
  const dir = join(runs, record.runId);
  mkdirSync(dir, { mode: 0o700 });
  const pending = join(dir, "brief.tmp");
  writeFileSync(pending, JSON.stringify(record, null, 2), { flag: "wx", mode: 0o600 });
  renameSync(pending, join(dir, "brief.json"));
  return record;
}

function finish(record, file) {
  const dir = join(runsDirectory(), record.runId, "quick");
  const { stage, plan, results } = JSON.parse(readFileSync(join(dir, "proposals.json"), "utf8"));
  if (stage !== "synthesis" || plan.version !== record.version || plan.runId !== record.runId ||
      results.length !== 2 || !results.every((r, i) => r.id === participantId(i) && hasText(r.proposal))) {
    throw new Error("Need two usable proposals");
  }
  const revision = JSON.parse(readFileSync(file, "utf8"));
  const { artifact, summary, decisions, openQuestions } = revision;
  if (![artifact, summary, openQuestions].every(hasText) || !Array.isArray(decisions) || !decisions.length ||
      !decisions.every((d) => hasText(d?.choice) && hasText(d.evidence) && Array.isArray(d.participants) &&
        d.participants.length && d.participants.every((id) => ["p1", "p2", "invoker"].includes(id)))) {
    throw new Error("Need a standalone artifact, summary, attributable decisions with evidence and open questions");
  }
  const final = { runId: record.runId, version: record.version, judge: "invoker", revision };
  writeFileSync(join(dir, "synthesis.json"), JSON.stringify(final, null, 2), { flag: "wx", mode: 0o600 });
  return final;
}

async function quick(record, plan, approval) {
  if (!plan.runnable || plan.approval !== approval) throw new Error("Unavailable or changed. Repeat preflight.");
  const dir = join(runsDirectory(), record.runId, "quick");
  mkdirSync(dir, { mode: 0o700 });
  const { inputRevision, brief } = record;
  const results = await Promise.all(plan.participants.map((participant) =>
    adapters[participant.provider].execute(participant, { inputRevision, brief },
      plan.capabilities[participant.id].fingerprint)));
  const stage = results.every((r) => r.proposal) ? "synthesis" : "paused";
  const result = { plan, stage, results };
  writeFileSync(join(dir, "proposals.json"), JSON.stringify(result, null, 2), { flag: "wx", mode: 0o600 });
  return result;
}

function main([command, ...args]) {
  if (command === "isolation" && !args.length) return adapters.codex.isolation();
  if (command === "isolation" && args.length === 3 && ["claude", "antigravity"].includes(args[0])) {
    return checkPair(...args);
  }
  if (command === "setup" && args.length <= 1) return setup(...args);
  if (command === "save" && [1, 2].includes(args.length)) return save(...args);
  if ((command === "finish" && args.length === 2) || (command === "preflight" && [1, 2].includes(args.length)) ||
      (command === "quick" && args.length === 3)) {
    const [runId, value, file] = args;
    if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error("Invalid run ID");
    const record = JSON.parse(readFileSync(join(runsDirectory(), runId, "brief.json"), "utf8"));
    if (record.version !== briefVersion(record) || record.runId !== runId || record.inputRevision !== revParse("HEAD")) {
      throw new Error("Confirm the current brief first.");
    }
    if (command === "finish") return finish(record, value);
    if (command === "quick") return quick(record, preflight(record, file), value);
    return preflight(record, value);
  }
  if (command === "preview" && args.length === 1) return preview(args[0]);
  if (command === "confirm" && args.length === 2) return confirm(args[1], args[0]);
  throw new Error("Usage: panel.mjs preview FILE | confirm VERSION FILE | setup [FILE] | save VERSION [FILE] | preflight RUN [FILE] | isolation [(claude|antigravity) MODEL EFFORT] | quick RUN APPROVAL FILE | finish RUN FILE");
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid JSON" : error.message);
  process.exitCode = 1;
}

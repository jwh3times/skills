#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setup, save, preflight, adapters, checkPair, participantId } from "./presets.mjs";
import { cancel, dispatch, exclusive, proposals, saveSynthesis } from "./recovery.mjs";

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
  const state = proposals(dir, record);
  const { stage, results } = state ?? {};
  if (stage !== "synthesis" ||
      results.filter((r, i) => r.id === participantId(i) && hasText(r.proposal)).length < 2) {
    throw new Error("Need two usable proposals");
  }
  const revision = JSON.parse(readFileSync(file, "utf8"));
  const { artifact, summary, decisions, openQuestions } = revision;
  if (![artifact, summary, openQuestions].every(hasText) || !Array.isArray(decisions) || !decisions.length ||
      !decisions.every((d) => hasText(d?.choice) && hasText(d.evidence) && Array.isArray(d.participants) &&
        d.participants.length && d.participants.every((id) =>
          id === "invoker" || results.some((r) => r.id === id && hasText(r.proposal))))) {
    throw new Error("Need a standalone artifact, summary, attributable decisions with evidence and open questions");
  }
  const final = { runId: record.runId, version: record.version, judge: "invoker", revision };
  return saveSynthesis(dir, state, final);
}

function main([command, ...args]) {
  if (command === "isolation" && !args.length) return adapters.codex.isolation();
  if (command === "isolation" && args.length === 3 && ["claude", "antigravity"].includes(args[0])) {
    return checkPair(...args);
  }
  if (command === "setup" && args.length <= 1) return setup(...args);
  if (command === "save" && [1, 2].includes(args.length)) return save(...args);
  if ((command === "finish" && args.length === 2) || (command === "preflight" && [1, 2].includes(args.length)) ||
      (["quick", "review"].includes(command) && args.length === 3) || (command === "cancel" && args.length === 1) ||
      (command === "resume" && [2, 3].includes(args.length))) {
    const [runId, value, file] = args;
    if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error("Invalid run ID");
    const dir = join(runsDirectory(), runId, "quick");
    if (command === "cancel") return cancel(dir);
    const record = JSON.parse(readFileSync(join(runsDirectory(), runId, "brief.json"), "utf8"));
    if (record.version !== briefVersion(record) || record.runId !== runId || record.inputRevision !== revParse("HEAD")) {
      throw new Error("Confirm the current brief first.");
    }
    if (command === "finish") return exclusive(dir, () => finish(record, value));
    if (command !== "preflight") {
      const plan = preflight(record, file ?? value);
      if (command !== "resume" && (command === "quick") !== (plan.mode === "quick")) {
        throw new Error("Command does not match preflight mode");
      }
      if (!file) return dispatch(dir, record, plan, true);
      return exclusive(dir, (signal) => dispatch(dir, record, plan, command === "resume", value, signal));
    }
    return preflight(record, value);
  }
  if (command === "preview" && args.length === 1) return preview(args[0]);
  if (command === "confirm" && args.length === 2) return confirm(args[1], args[0]);
  throw new Error("Usage: panel.mjs preview FILE | confirm VERSION FILE | setup [FILE] | save VERSION [FILE] | preflight RUN [FILE] | isolation [(claude|antigravity) MODEL EFFORT] | (quick|review) RUN APPROVAL FILE | finish RUN FILE | cancel RUN | resume RUN [APPROVAL] FILE");
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid JSON" : error.message);
  process.exitCode = 1;
}

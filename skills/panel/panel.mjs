#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setup, save, preflight } from "./presets.mjs";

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
  const version = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return { ...input, version };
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

function main([command, ...args]) {
  if (command === "setup" && args.length <= 1) return setup(...args);
  if (command === "save" && [1, 2].includes(args.length)) return save(...args);
  if (command === "preflight" && [1, 2].includes(args.length)) {
    const [runId, file] = args;
    if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error("Invalid run ID");
    const record = JSON.parse(readFileSync(join(runsDirectory(), runId, "brief.json"), "utf8"));
    if (record.runId !== runId || record.inputRevision !== revParse("HEAD")) {
      throw new Error("Confirm the current brief first.");
    }
    return preflight(record, file);
  }
  if (command === "preview" && args.length === 1) return preview(args[0]);
  if (command === "confirm" && args.length === 2) return confirm(args[1], args[0]);
  throw new Error("Usage: panel.mjs preview FILE | confirm VERSION FILE | setup [FILE] | save VERSION [FILE] | preflight RUN [FILE]");
}

try {
  console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid JSON" : error.message);
  process.exitCode = 1;
}

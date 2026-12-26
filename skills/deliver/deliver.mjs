#!/usr/bin/env node
// Keeps the record of a delivery run: started, ended, and whether one is active. The shared guard
// (`scripts/guard.mjs`) reads the same record, and while a run is active it denies the session that
// owns it whatever it would have asked, since nobody is there to answer.
//
//   node .agents/skills/deliver/deliver.mjs start --session <id>
//   node .agents/skills/deliver/deliver.mjs end   (--session <id> | --force)
//   node .agents/skills/deliver/deliver.mjs status
//   node .agents/skills/deliver/deliver.mjs prove-guard
//
// `prove-guard` does nothing, and is never meant to run: the guard always denies it, with the
// session id in the reason, which is the id `start` takes. If it does run, no guard is on, and a run
// must not start. Write it as above, a command of its own: the guard reads the words it is given, not
// a path behind a variable or another program. `start` belongs in the checkout the session was opened
// in, whose guard reads the record of its own clone. `end --force` ends another session's run or
// clears a record that cannot be read, and is for the user to decide.
//
// The record is `deliver/run.json` in the Git directory that all of a clone's worktrees share, so a
// clone has at most one run and the record is never committed. It is the only file this script
// writes. `scripts/guard.mjs` also names that path and reads `session` from it: change both.
// Every command prints one JSON object, and exits 1 with `{ "error": ... }` on failure.

import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const FORCE = "`node .agents/skills/deliver/deliver.mjs end --force`";

export class DeliverError extends Error {}

function recordPath(cwd) {
  try {
    const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    const out = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    return path.join(out.trim(), "deliver", "run.json");
  } catch (error) {
    throw new DeliverError(`${cwd} is not in a Git repository, or git failed there`, { cause: error });
  }
}

// Certainly not there, as the guard tells it. Its folder is listed because Windows calls a file
// missing under something that is no folder. With no listing, it is missing only when the folder is.
function isMissing(file) {
  const folder = path.dirname(file);
  try {
    return !readdirSync(folder).includes(path.basename(file));
  } catch {
    try {
      lstatSync(folder);
      return false;
    } catch (error) {
      return error.code === "ENOENT";
    }
  }
}

// The run in the clone's record, or what is wrong with it. A record that cannot be read counts as an
// active run, as it does for the guard.
function readRun(record) {
  let run = null;
  try {
    run = JSON.parse(readFileSync(record, "utf8"));
  } catch {
    if (isMissing(record)) return { active: false, run: null, problem: null };
  }
  if (typeof run?.session === "string" && run.session) return { active: true, run, problem: null };
  const problem = `The delivery run record ${record} cannot be read, so it counts as an active run. If the user confirms that no run is going, clear it with ${FORCE}.`;
  return { active: true, run: null, problem };
}

function start(record, { session }, now) {
  if (!session) throw new DeliverError("start needs --session <id>, the id prove-guard's denial gives");
  const run = { session, startedAt: now().toISOString() };
  try {
    mkdirSync(path.dirname(record), { recursive: true });
    // `wx` fails when the file exists, so two sessions starting at once cannot both succeed.
    writeFileSync(record, `${JSON.stringify(run, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    const { active, run: other, problem } = readRun(record);
    if (!active) throw error;
    throw new DeliverError(problem ?? `A delivery run is already active in this clone: session ${other.session}, started ${other.startedAt}`, { cause: error });
  }
  return { started: true, run };
}

function end(record, { session, force }) {
  const { active, run, problem } = readRun(record);
  if (!active) throw new DeliverError("No delivery run is active in this clone");
  if (!force) {
    if (problem) throw new DeliverError(problem);
    if (!session) throw new DeliverError("end needs --session <id>, or --force on the user's word");
    if (session !== run.session) {
      throw new DeliverError(`This clone's delivery run belongs to session ${run.session}. If the user wants it ended from here, use ${FORCE}.`);
    }
  }
  // The folder holds nothing else, and removing it clears whatever stands in the record's place.
  rmSync(path.dirname(record), { recursive: true });
  return { ended: true, run };
}

function proveGuard() {
  throw new DeliverError("The guard is not on: it would have denied this command. Do not start a delivery run.");
}

const COMMANDS = { start, end, status: readRun, "prove-guard": proveGuard };

export function runCommand(argv, { cwd = process.cwd(), now = () => new Date() } = {}) {
  const [name, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, name ?? "")) {
    throw new DeliverError(`Expected one of: ${Object.keys(COMMANDS).join(", ")}`);
  }
  const { values } = parseArgs({ args: rest, options: { session: { type: "string" }, force: { type: "boolean" } } });
  const record = name === "prove-guard" ? null : recordPath(cwd);
  return COMMANDS[name](record, values, now);
}

function cli() {
  try {
    console.log(JSON.stringify(runCommand(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }, null, 2));
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) cli();

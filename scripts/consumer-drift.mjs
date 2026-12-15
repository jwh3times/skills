#!/usr/bin/env node
// Reports which consumer repositories are behind this repository's main. A consumer is behind when
// a shared skill it installs from here, or a canonical script it carries, differs from the copy
// here, or when its lock pins an older third-party snapshot than the shared install commands name.
// `check-skills.mjs` in each consumer only proves the consumer matches its own lock, so without this
// every merge here leaves the consumers behind, silently.
//
//   GH_TOKEN="$(gh auth token)" node scripts/consumer-drift.mjs   # a local run (AGENTS.md)
//
// Each form below takes the same prefix locally, unless `GH_TOKEN` or `GITHUB_TOKEN` is already
// set in the shell; CI sets the token itself:
//
//   node scripts/consumer-drift.mjs                      # print the report as Markdown
//   node scripts/consumer-drift.mjs --json <file>        # also write the result as JSON
//   node scripts/consumer-drift.mjs --markdown <file>    # write the report to a file instead
//   node scripts/consumer-drift.mjs --check              # exit 1 if any consumer is behind or unreadable
//
// The consumers are listed in `consumers.json`; `sync: true` marks one the Consumers workflow keeps
// current with pull requests (`scripts/consumer-sync.mjs`). Their files are read through the GitHub
// API, authenticated only from `GH_TOKEN` or `GITHUB_TOKEN`: without either the calls are
// anonymous, and GitHub's 60 anonymous requests an hour run out partway through one run, so every
// repository after that point comes back `HTTP 403`. They are compared by git object id: a skill by
// its folder's tree, a script by its blob. The lock's `commit` field moves on every install, so it
// is never compared; only content is.
//
// It also reads the `.nvmrc` of each repository the Dependabot review routine reviews, and reports
// a pinned Node version the routine's setup script does not install (both listed in
// `docs/routines/dependabot-review.md`). That keeps the drift issue open, but is never a consumer
// item: no sync pull request can fix it. `--check` exits 1 on either kind of drift.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const defaultRoot = path.resolve(path.dirname(scriptPath), "..");

export const OWN_SOURCE = "jwh3times/skills";
export const BLOCK_FILE = "settings/agents-md.md";
export const ROUTINE_FILE = "docs/routines/dependabot-review.md";
// Every consumer carries these; the optional ones only where its release scheme uses them.
export const ALWAYS_SCRIPTS = ["sync-agents", "lint-agent-neutrality", "check-docs", "check-skills", "guard"];
export const OPTIONAL_SCRIPTS = ["sync-main", "next-version", "check-changelog", "stamp-changelog"];
export const SCRIPT_SUFFIXES = [".mjs", ".test.mjs"];

// Parses every `npx skills add` command in the shared block text, joining `\` continuations.
export function parseInstallCommands(text) {
  const joined = text.replace(/\r\n/g, "\n").replace(/\\\n\s*/g, " ");
  const commands = [];
  for (const line of joined.split("\n")) {
    const match = /^\s*npx (skills add \S+.*)$/.exec(line);
    if (!match) continue;
    const args = match[1].trim().split(/\s+/);
    const [source, ref = null] = args[2].split("#");
    const skills = [];
    for (let i = 3; i < args.length; i += 1) if (args[i] === "-s") skills.push(args[i + 1]);
    commands.push({ source, ref, skills, args });
  }
  return commands;
}

// The Node versions the Dependabot review routine's setup script installs (its `for v in …; do nvm
// install` loop) and the repositories it reviews (the names under `## Repositories`), from the
// routine's document. Either one missing is an error, so a reworded document never reads as an
// empty list that every pin would miss, or that would check nothing.
export function parseRoutine(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  const loop = /^[ \t]*for v in ([^;\n]+);[ \t]*do[ \t]+nvm install\b/m.exec(normalized);
  const versions = loop ? loop[1].trim().split(/\s+/) : [];
  if (versions.length === 0) throw new Error(`${ROUTINE_FILE} has no setup script \`for v in …; do nvm install\` loop.`);
  const list = /^## Repositories[ \t]*\n+([^#\n][^\n]*)/m.exec(normalized);
  const repos = list
    ? list[1]
        .replace(/\.\s*$/, "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
    : [];
  if (repos.length === 0) throw new Error(`${ROUTINE_FILE} has no names under its \`## Repositories\` heading.`);
  return { versions, repos };
}

export function scriptFiles() {
  return [...ALWAYS_SCRIPTS, ...OPTIONAL_SCRIPTS].flatMap((base) =>
    SCRIPT_SUFFIXES.map((suffix) => `${base}${suffix}`),
  );
}

function runGit(root, args) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

// What a current consumer holds, read from this checkout's HEAD.
export function upstreamState(root = defaultRoot, git = runGit) {
  const commands = parseInstallCommands(readFileSync(path.join(root, BLOCK_FILE), "utf8"));
  const own = commands.find((command) => command.source === OWN_SOURCE);
  if (!own) throw new Error(`${BLOCK_FILE} has no \`npx skills add ${OWN_SOURCE}\` command.`);
  const skills = {};
  for (const name of own.skills) skills[name] = git(root, ["rev-parse", `HEAD:skills/${name}`]);
  const scripts = {};
  for (const file of scriptFiles()) scripts[file] = git(root, ["rev-parse", `HEAD:scripts/${file}`]);
  const snapshots = commands
    .filter((command) => command.source !== OWN_SOURCE)
    .map(({ source, ref, skills: names }) => ({ source, ref, skills: names }));
  return { head: git(root, ["rev-parse", "HEAD"]), skills, scripts, snapshots };
}

// The longest suffix first, so `guard.test.mjs` is `guard`, not `guard.test`.
const baseOf = (file) => {
  const suffix = SCRIPT_SUFFIXES.toSorted((a, b) => b.length - a.length).find((s) => file.endsWith(s));
  return suffix ? file.slice(0, -suffix.length) : file;
};

// Lists what a consumer is behind on. `consumer` holds `skills` (folder name to tree id), `scripts`
// (file name to blob id) and `lock` (the parsed skills-lock.json, or null).
export function compareConsumer(upstream, consumer) {
  const items = [];
  for (const [name, id] of Object.entries(upstream.skills)) {
    const have = consumer.skills[name];
    if (!have) items.push({ kind: "skill", name, state: "missing" });
    else if (have !== id) items.push({ kind: "skill", name, state: "stale", have });
  }
  for (const [file, id] of Object.entries(upstream.scripts)) {
    if (!id) continue;
    const have = consumer.scripts[file];
    if (!have) {
      if (ALWAYS_SCRIPTS.includes(baseOf(file))) items.push({ kind: "script", name: file, state: "missing" });
    } else if (have !== id) items.push({ kind: "script", name: file, state: "stale", have });
  }
  for (const snapshot of upstream.snapshots) {
    const off = snapshot.skills.filter((name) => {
      const entry = consumer.lock?.skills?.[name];
      return !entry || entry.source !== snapshot.source || (snapshot.ref && entry.ref !== snapshot.ref);
    });
    if (off.length > 0) {
      items.push({ kind: "snapshot", name: snapshot.source, state: "stale", count: off.length });
    }
  }
  return items;
}

// The commit date of the newest upstream version a consumer's stale copy equals, or null.
export function versionDate(root, relPath, id, git = runGit) {
  const log = git(root, ["log", "--format=%H %cs", "-n", "300", "HEAD", "--", relPath]);
  for (const line of log ? log.split("\n") : []) {
    const [sha, date] = line.split(" ");
    if (git(root, ["rev-parse", `${sha}:${relPath}`]) === id) return date;
  }
  return null;
}

// Opens a repository for reading files from its main branch. A 404 on a path means the path is
// absent; a 404 on the repository itself (deleted, or private to this token) is an error, so an
// unreadable repository is not reported as missing everything. A renamed repository answers with a
// redirect, which fetch follows.
async function openRepository(repo, { token, fetchImpl = globalThis.fetch } = {}) {
  const request = (url, raw = false) => {
    const headers = {
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "User-Agent": "consumer-drift",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetchImpl(url, { headers });
  };
  const repository = await request(`https://api.github.com/repos/${repo}`);
  if (repository.status === 404) throw new Error(`GET ${repo}: repository not found or not readable (HTTP 404)`);
  if (!repository.ok) throw new Error(`GET ${repo}: HTTP ${repository.status}`);
  return async (rel, raw = false) => {
    const response = await request(`https://api.github.com/repos/${repo}/contents/${rel}?ref=main`, raw);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GET ${repo}/${rel}: HTTP ${response.status}`);
    return raw ? response.text() : response.json();
  };
}

// Reads a consumer's installed skills, scripts and lock from its main branch.
export async function fetchConsumer(repo, options = {}) {
  const get = await openRepository(repo, options);
  const ids = (entries, type) =>
    Object.fromEntries((Array.isArray(entries) ? entries : []).filter((e) => e.type === type).map((e) => [e.name, e.sha]));
  const [skillDirs, scriptEntries, lockText] = await Promise.all([
    get(".agents/skills"),
    get("scripts"),
    get("skills-lock.json", true),
  ]);
  return { skills: ids(skillDirs, "dir"), scripts: ids(scriptEntries, "file"), lock: lockText ? JSON.parse(lockText) : null };
}

// The Node version a repository's `.nvmrc` pins on main: its first line, trimmed, without a leading
// `v` before a digit (nvm reads `v26.4.0` as `26.4.0`); null when it has no `.nvmrc`.
export async function fetchNodePin(repo, options = {}) {
  const get = await openRepository(repo, options);
  const text = await get(".nvmrc", true);
  if (text === null) return null;
  return text.split(/\r?\n/)[0].trim().replace(/^v(?=\d)/, "");
}

// Each repository the Dependabot review routine reviews whose `.nvmrc` pins a version its setup
// script does not install (#214), and each whose pin could not be read. Without this, a consumer
// that moves its pin makes every scheduled review download that version again, silently.
export async function checkNodePins(root = defaultRoot, options = {}) {
  const { versions, repos } = parseRoutine(readFileSync(path.join(root, ROUTINE_FILE), "utf8"));
  // The routine's list holds bare names: its prompt reviews them all under this repository's owner.
  const owner = OWN_SOURCE.split("/")[0];
  const missing = [];
  const unreadable = [];
  for (const name of repos) {
    const repo = `${owner}/${name}`;
    try {
      const pin = await fetchNodePin(repo, options);
      if (pin !== null && !versions.includes(pin)) missing.push({ repo, pin });
    } catch (error) {
      unreadable.push({ repo, error: error.message });
    }
  }
  return { versions, missing, unreadable };
}

function describe(item, dateOf) {
  const name = item.kind === "snapshot" ? `${item.name} snapshot` : `\`${item.name}\``;
  if (item.state === "missing") return `${name} (missing)`;
  if (item.kind === "snapshot") return `${name} (${item.count} skill${item.count === 1 ? "" : "s"} off the pinned commit)`;
  const date = dateOf(item);
  return date ? `${name} (has the ${date} version)` : `${name} (differs from every recent version)`;
}

export function renderMarkdown({ head, results, nodePins }, dateOf = () => null) {
  const behind = results.filter((r) => r.items?.length > 0);
  const failed = results.filter((r) => r.error);
  const current = results.filter((r) => !r.error && r.items.length === 0);
  const lines = [
    `Consumers behind \`${OWN_SOURCE}\` at ${head ? head.slice(0, 7) : "HEAD"}. The Consumers workflow`,
    "rewrites this report after every push to `main` and daily, and closes the issue once every",
    "consumer was read and is current, and the Dependabot review routine's setup script installs",
    "every Node version its repositories pin in `.nvmrc`.",
    "",
  ];
  if (behind.length > 0) {
    lines.push("| Consumer | Behind on | Update |", "| --- | --- | --- |");
    for (const r of behind) {
      const what = r.items.map((item) => describe(item, (i) => dateOf(r, i))).join(", ");
      lines.push(`| ${r.repo} | ${what} | ${r.sync ? "sync PR" : "by hand"} |`);
    }
    lines.push(
      "",
      "By hand: on a branch of the consumer's checkout, run",
      "`node scripts/consumer-sync.mjs <consumer-checkout>` from a clone of this repository, then run",
      "`open-pr` on that branch. What the script does, in order, is in this repository's `README.md`,",
      'under "Install, and later update".',
    );
  }
  if (failed.length > 0) {
    lines.push("", "Could not read:", "");
    for (const r of failed) lines.push(`- ${r.repo}: ${r.error}`);
  }
  if (current.length > 0) lines.push("", `Current: ${current.map((r) => r.repo).join(", ")}.`);
  const pins = nodePins ?? { versions: [], missing: [], unreadable: [] };
  if (pins.missing.length > 0 || pins.unreadable.length > 0) {
    lines.push(
      "",
      `Node pins: the Dependabot review routine's setup script installs ${pins.versions.join(", ")}.`,
    );
    if (pins.missing.length > 0) {
      lines.push("Each version below makes every scheduled review download it again (#93):", "");
      for (const { repo, pin } of pins.missing) lines.push(pin ? `- ${repo} pins \`${pin}\`` : `- ${repo} has an empty \`.nvmrc\``);
      lines.push(
        "",
        "Add each version to the setup script on claude.ai and in `docs/routines/dependabot-review.md`",
        "together.",
      );
    }
    if (pins.unreadable.length > 0) {
      lines.push("", "Could not read the `.nvmrc` of:", "");
      for (const { repo, error } of pins.unreadable) lines.push(`- ${repo}: ${error}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function checkConsumers(root = defaultRoot, { token, fetchImpl, git = runGit } = {}) {
  const upstream = upstreamState(root, git);
  const { consumers } = JSON.parse(readFileSync(path.join(root, "consumers.json"), "utf8"));
  const results = [];
  for (const { repo, sync = false } of consumers) {
    try {
      const consumer = await fetchConsumer(repo, { token, fetchImpl });
      results.push({ repo, sync, items: compareConsumer(upstream, consumer) });
    } catch (error) {
      results.push({ repo, sync, error: error.message });
    }
  }
  const syncTargets = results
    .filter((r) => r.sync && r.items?.length > 0)
    .map((r) => ({ repo: r.repo, name: r.repo.split("/")[1] }));
  const nodePins = await checkNodePins(root, { token, fetchImpl });
  return { head: upstream.head, results, syncTargets, nodePins };
}

// What keeps the drift issue open: each consumer behind or unreadable, and each Node pin the
// routine's setup script lacks or that could not be read. The Consumers workflow reads it from the
// JSON report as `drift`, and `--check` fails on it.
export function driftCount({ results, nodePins }) {
  const consumers = results.filter((r) => r.error || r.items?.length > 0).length;
  return consumers + (nodePins?.missing.length ?? 0) + (nodePins?.unreadable.length ?? 0);
}

async function main(argv) {
  const option = (flag) => {
    const i = argv.indexOf(flag);
    return i === -1 ? null : argv[i + 1];
  };
  const root = option("--root") ? path.resolve(option("--root")) : defaultRoot;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || undefined;
  const report = await checkConsumers(root, { token });
  const dateOf = (result, item) => {
    if (item.state !== "stale" || item.kind === "snapshot") return null;
    return versionDate(root, item.kind === "skill" ? `skills/${item.name}` : `scripts/${item.name}`, item.have);
  };
  const markdown = renderMarkdown(report, dateOf);
  const drift = driftCount(report);
  if (option("--json")) writeFileSync(option("--json"), `${JSON.stringify({ ...report, drift }, null, 2)}\n`);
  if (option("--markdown")) writeFileSync(option("--markdown"), markdown);
  else process.stdout.write(markdown);
  for (const r of report.results.filter((x) => x.error)) console.error(`::warning::${r.repo}: ${r.error}`);
  for (const u of report.nodePins.unreadable) console.error(`::warning::${u.repo}: ${u.error}`);
  if (argv.includes("--check") && drift > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}

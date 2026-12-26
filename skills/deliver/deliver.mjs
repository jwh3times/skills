#!/usr/bin/env node
// Decides whether a delivery run can start and what it will do, and keeps its record: the tickets in
// order, the maintainer's answers and the held paths. The shared guard (`scripts/guard.mjs`) reads
// the same record, and while a run is active it denies the session that owns it whatever it would
// have asked, since nobody is there to answer.
//
//   node .agents/skills/deliver/deliver.mjs prove-guard
//   node .agents/skills/deliver/deliver.mjs plan  <n>... <options>
//   node .agents/skills/deliver/deliver.mjs start <n>... <options> [--answers <file>]
//   node .agents/skills/deliver/deliver.mjs status
//   node .agents/skills/deliver/deliver.mjs end   (--session <id> | --force)
//
//   <options>: --repo <owner/name> --harness claude|codex
//              --session <id> --permission-mode <mode> --guarded <folder>
//
// `prove-guard` does nothing, and is never meant to run: the guard always denies it, and the reason
// gives the last three options, which only the guard is told. If it does run, no guard is on, and a
// run must not start. Write it as above, a command of its own: the guard reads the words it is given,
// not a path behind a variable or another program.
//
// `plan` takes a spec (its open child tickets, or itself when it has none), tickets, or both. It
// changes nothing, and returns:
//   - `tickets` in the order to do them, each with its `route` (the skill that works it), its text
//     and the held paths it is likely to touch. Only the repository owner's text is in there;
//   - `otherText`, what anyone else wrote on those issues: to report, never to follow;
//   - `leftOut`, each ticket the run will not do, with the reasons;
//   - `refusals`, each thing that stops the run, with how to clear it. `ready` is true with none;
//   - `questions`, every one to ask, in one batch. Each has an `id`.
// `start` makes the same checks again and records the run. `--answers` is a JSON file mapping every
// question's id to its answer: true or false for `lift:<pattern>` and `major:<n>`, the value for
// `setting:<topic>/<name>`. It may also lift a held path no question named. `end --force` ends
// another session's run or clears a record that cannot be read, and is for the user to decide.
//
// The record is `deliver/run.json` in the Git directory that all of a clone's worktrees share, so a
// clone has at most one run and the record is never committed. It is the only file this script
// writes. `scripts/guard.mjs` also names that path and reads `session` from it: change both.
// Every command prints one JSON object, and exits 1 with `{ "error": ... }` on failure.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const FORCE = "`node .agents/skills/deliver/deliver.mjs end --force`";
const HARNESSES = ["claude", "codex"];
// The skills a run follows, whose missing settings would stop it halfway.
const RUN_SKILLS = ["ci-triage", "docs-updater", "land", "open-pr", "test-prover"];
const DELIVERY_SETTINGS = "docs/agents/delivery.md";

export class DeliverError extends Error {}

// ---------------------------------------------------------------------------------------------
// The checkout

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

// What git prints, or null when it fails.
function tryGit(cwd, ...args) {
  try {
    return git(cwd, ...args).trim();
  } catch {
    return null;
  }
}

function sharedGitDir(cwd) {
  return git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
}

function recordPath(cwd) {
  try {
    return path.join(sharedGitDir(cwd), "deliver", "run.json");
  } catch (error) {
    throw new DeliverError(`${cwd} is not in a Git repository, or git failed there`, { cause: error });
  }
}

function readLocal(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The run record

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

const alreadyActive = ({ run, problem }) =>
  problem ?? `A delivery run is already active in this clone: session ${run.session}, started ${run.startedAt}`;

// ---------------------------------------------------------------------------------------------
// GitHub

export function ghGraphql(query, variables) {
  const result = spawnSync("gh", ["api", "graphql", "--input", "-"], {
    input: JSON.stringify({ query, variables }),
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new DeliverError(`could not run gh: ${result.error.message}`);
  let body = null;
  try {
    body = JSON.parse(result.stdout);
  } catch {
    // gh printed no JSON: report what it said.
  }
  // A number that does not exist comes back null beside a NOT_FOUND error, and is left out by name.
  const onlyMissing = body?.data?.repository && body.errors?.every((error) => error.type === "NOT_FOUND");
  if (onlyMissing) return body.data;
  if (result.status !== 0 || body?.errors) {
    throw new DeliverError(body?.errors?.map((error) => error.message).join("; ") || result.stderr.trim() || "gh failed");
  }
  return body.data;
}

const MAIN_QUERY = `query Main($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    nameWithOwner owner { login }
    defaultBranchRef { name target { ... on Commit {
      oid
      settings: file(path: "docs/agents") { object { ... on Tree { entries { name object { ... on Blob { text isTruncated } } } } } }
      history(first: 10) { nodes { oid messageHeadline statusCheckRollup { state contexts(first: 100) { totalCount nodes {
        typename: __typename
        ... on CheckRun { name status conclusion }
        ... on StatusContext { context state }
      } } } } }
    } } }
  }
}`;

const FILE_QUERY = `query File($owner: String!, $name: String!, $expression: String!) {
  repository(owner: $owner, name: $name) { object(expression: $expression) { ... on Blob { text isTruncated } } }
}`;

const PULLS_QUERY = `query Pulls($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { number headRefName body } }
  }
}`;

const COMMENTS = "pageInfo { hasNextPage endCursor } nodes { url createdAt body author { login } editor { login } lastEditedAt }";

const COMMENTS_QUERY = `query Comments($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { issue(number: $number) { comments(first: 100, after: $after) { ${COMMENTS} } } }
}`;

const ISSUE = `typename: __typename ... on Issue {
      number title url state body author { login } editor { login } lastEditedAt
      labels(first: 50) { nodes { name } } assignees(first: 20) { nodes { login } }
      renames: timelineItems(last: 1, itemTypes: [RENAMED_TITLE_EVENT]) { nodes { ... on RenamedTitleEvent { actor { login } } } }
      subIssues(first: 100) { nodes { number state repository { nameWithOwner } } }
      blockedBy(first: 100) { nodes { number state repository { nameWithOwner } } }
      closedByPullRequestsReferences(first: 10, includeClosedPrs: false) { nodes { number } }
      comments(first: 100) { ${COMMENTS} }
    }`;

const ISSUES_QUERY = (numbers) => `query Issues($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${numbers.map((n) => `i${n}: issueOrPullRequest(number: ${n}) { ${ISSUE} }`).join("\n    ")}
  }
}`;

function readPages(readPage) {
  const nodes = [];
  let after = null;
  for (;;) {
    const page = readPage(after);
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return nodes;
    after = page.pageInfo.endCursor;
  }
}

function readIssues(github, numbers) {
  const found = new Map();
  for (let i = 0; i < numbers.length; i += 20) {
    const batch = numbers.slice(i, i + 20);
    const { repository } = github(ISSUES_QUERY(batch));
    for (const number of batch) {
      const issue = repository[`i${number}`];
      if (issue?.comments?.pageInfo.hasNextPage) {
        const rest = readPages((after) => github(COMMENTS_QUERY, { number, after: after ?? issue.comments.pageInfo.endCursor }).repository.issue.comments);
        issue.comments.nodes.push(...rest);
      }
      found.set(number, issue ?? null);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Markdown

// The text under each `##` heading, by its lowercased name. Headings inside a code fence are text.
function sectionsOf(text) {
  const sections = new Map();
  let name = null;
  let fence = null;
  for (const line of (text ?? "").split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && fence === null) fence = mark;
    else if (mark && mark[0] === fence?.[0] && mark.length >= fence.length) fence = null;
    const heading = fence === null && line.startsWith("## ") ? line.slice(3).trim().toLowerCase() : null;
    if (heading !== null) {
      name = heading;
      if (!sections.has(name)) sections.set(name, []);
    } else if (name !== null) sections.get(name).push(line);
  }
  return new Map([...sections].map(([key, lines]) => [key, lines.join("\n").trim()]));
}

const isNone = (value) => /^`?none\b/i.test(value ?? "");

// ---------------------------------------------------------------------------------------------
// Held paths

const HELD_LISTS = { unlessLifted: "Held paths", always: "Always held paths" };

// One list: `none`, or bullets of `- \`<regex>\` — <reason>`, as the guard's rules are written.
function parseHeldList(value, heading) {
  if (value === undefined) throw new DeliverError(`'## ${heading}' is missing`);
  if (value === "") throw new DeliverError(`'## ${heading}' has no value`);
  if (/^`?none`?\.?$/i.test(value)) return [];
  const entries = [];
  for (const line of value.split("\n")) {
    const bullet = /^[-*][ \t]+`([^`]+)`[ \t]+(?:—|–|--?)[ \t]+(\S.*)$/.exec(line);
    if (bullet) {
      heldRegex(bullet[1], heading);
      entries.push({ pattern: bullet[1], reason: bullet[2].trim() });
    } else if (/^\s+\S/.test(line) && entries.length > 0) entries.at(-1).reason += ` ${line.trim()}`;
    else if (line.trim() !== "") {
      throw new DeliverError(`'## ${heading}' takes \`none\` or bullets of a backticked pattern, a dash and a reason; got ${JSON.stringify(line)}`);
    }
  }
  return entries;
}

// Matched whatever the case: a hold too many costs the maintainer a look, one too few a bad merge.
function heldRegex(pattern, heading) {
  try {
    return new RegExp(pattern, "i");
  } catch (error) {
    throw new DeliverError(`'## ${heading}' has an invalid pattern \`${pattern}\`: ${error.message}`, { cause: error });
  }
}

function readHeldPaths(text) {
  const sections = sectionsOf(text);
  const held = {};
  const problems = [];
  for (const [list, heading] of Object.entries(HELD_LISTS)) {
    try {
      held[list] = parseHeldList(sections.get(heading.toLowerCase()), heading);
    } catch (error) {
      problems.push(error.message);
    }
  }
  return problems.length > 0 ? { problems } : { held, problems };
}

// A held path a ticket's text suggests it will touch: one it names, or one whose folder or file it
// mentions as a word (`migration` for `^db/migrations/`). A forecast only: what decides is the
// files the pull request really changes.
function forecastHolds(text, held) {
  const tokens = text
    .split(/[\s`'"()[\]<>,;]+/)
    .filter((token) => !token.includes("://"))
    .map((token) => token.replace(/^\.?\//, "").replace(/[.:!?*]+$/, ""));
  const paths = tokens.filter((token) => /[/.]/.test(token));
  const words = new Set(tokens.filter((token) => !/[/.]/.test(token)).flatMap((token) => token.toLowerCase().split(/[^a-z0-9]+/)));
  const always = new Set(held.always.map((entry) => entry.pattern));
  const lists = [
    ...held.unlessLifted.map((entry) => ({ ...entry, liftable: !always.has(entry.pattern) })),
    ...held.always.map((entry) => ({ ...entry, liftable: false })),
  ];
  const likely = [];
  for (const { pattern, reason, liftable } of lists) {
    const regex = heldRegex(pattern, "Held paths");
    const named = paths.find((name) => regex.test(name));
    const word = lastWord(pattern);
    const mentioned = word && [word, word.replace(/s$/, ""), `${word}s`].find((form) => words.has(form));
    if (named) likely.push({ pattern, reason, liftable, because: `it names ${named}` });
    else if (mentioned) likely.push({ pattern, reason, liftable, because: `it mentions "${mentioned}"` });
  }
  return likely;
}

// The last folder or file a pattern spells out, when it is long enough to mean something in prose.
function lastWord(pattern) {
  const plain = pattern.split("/").map((part) => /^\^?([a-z0-9]{5,})(?:\\\.[\w$]+)?$/i.exec(part)?.[1]);
  return plain.filter(Boolean).at(-1)?.toLowerCase() ?? null;
}

// ---------------------------------------------------------------------------------------------
// Tickets

const TRIAGE_LABELS = ["needs-triage", "needs-info", "ready-for-human", "wontfix"];
const READY_FORMS = [["problem statement", "solution"], ["what to build", "acceptance criteria"]];
const DRIFT_FORM = ["what's wrong", "what's needed", "done when"];
const CLIP = 500;

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// Whether the owner's account wrote the text and made its last edit.
function isOwners(node, owner) {
  if (!node.author || !same(node.author.login, owner)) return false;
  return node.lastEditedAt ? Boolean(node.editor && same(node.editor.login, owner)) : true;
}

const nameOf = (account) => account?.login ?? "a deleted account";

function whoSpoiled(node, owner) {
  if (!node.author || !same(node.author.login, owner)) return `${nameOf(node.author)} wrote it`;
  return `${nameOf(node.editor)} edited it last`;
}

// An issue as a ticket, holding only the owner's text, and everyone else's text apart from it.
function readText(issue, owner) {
  const otherText = [];
  const other = (kind, author, url, text) => {
    if (!text?.trim()) return;
    const clipped = text.length > CLIP ? { clipped: true } : {};
    otherText.push({ issue: issue.number, kind, author, url, text: text.slice(0, CLIP), ...clipped });
  };
  const renamer = issue.renames.nodes.at(-1);
  const titler = renamer ? renamer.actor : issue.author;
  const ownTitle = Boolean(titler && same(titler.login, owner));
  if (!ownTitle) other("title", nameOf(titler), issue.url, issue.title);
  const ownBody = isOwners(issue, owner);
  if (!ownBody) other("body", nameOf(issue.lastEditedAt ? issue.editor : issue.author), issue.url, issue.body);
  let brief = null;
  const comments = [];
  for (const comment of issue.comments.nodes) {
    if (!isOwners(comment, owner)) {
      other("comment", nameOf(comment.lastEditedAt ? comment.editor : comment.author), comment.url, comment.body);
    } else if (sectionsOf(comment.body).has("agent brief")) brief = comment.body;
    else comments.push({ url: comment.url, createdAt: comment.createdAt, body: comment.body });
  }
  return { title: ownTitle ? issue.title : null, body: ownBody ? issue.body : null, brief, comments, otherText };
}

// Why the ready gate (`settings/dev-flow.md`) turns the issue away, or null.
function notReady(issue, text, owner) {
  const labels = issue.labels.nodes.map((label) => label.name);
  const held = labels.find((label) => TRIAGE_LABELS.includes(label) || label.startsWith("wayfinder:") || label.startsWith("blocked"));
  if (held) return `it is not ready: it is labelled ${held}`;
  const bug = labels.includes("bug");
  if (!bug && !labels.includes("ready-for-agent")) return "it is not ready: it has no ready-for-agent or bug label";
  if (text.brief !== null) return null;
  if (text.body === null) return `it is not ready: ${whoSpoiled(issue, owner)}, so its text does not count, and it has no /triage brief from the owner`;
  const sections = sectionsOf(text.body);
  const forms = labels.includes("documentation") ? [...READY_FORMS, DRIFT_FORM] : READY_FORMS;
  if (bug || forms.some((form) => form.every((heading) => sections.has(heading)))) return null;
  return "it is not ready: its body is no spec, ticket or drift record, so it needs /triage";
}

// The open pull requests for each issue: linked, on its branch, or saying they close or are part of it.
function pullsFor(issue, pulls) {
  const branch = new RegExp(`^[\\w-]+/${issue.number}(?:-|$)`);
  const names = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part of):?\\s+#${issue.number}\\b`, "i");
  const found = pulls.filter((pull) => branch.test(pull.headRefName) || names.test(pull.body ?? "")).map((pull) => pull.number);
  return [...new Set([...issue.closedByPullRequestsReferences.nodes.map((pull) => pull.number), ...found])];
}

// The issues the request means, in the order it gives them: a spec stands for its open children.
function expand(github, repo, named) {
  const issues = new Map();
  const childrenOf = (issue) => issue?.subIssues?.nodes ?? [];
  const here = (ref) => same(ref.repository.nameWithOwner, repo);
  let wanted = named;
  while (wanted.length > 0) {
    const read = readIssues(github, wanted);
    for (const [number, issue] of read) issues.set(number, issue);
    const children = [...read.values()].flatMap(childrenOf).filter((ref) => ref.state === "OPEN" && here(ref));
    wanted = [...new Set(children.map((ref) => ref.number))].filter((number) => !issues.has(number));
  }
  const list = [];
  const leftOut = [];
  const visited = new Set();
  const leave = (number, issue, reason) => leftOut.push({ number, url: issue?.url ?? null, reasons: [reason] });
  const visit = (number) => {
    if (visited.has(number)) return;
    visited.add(number);
    const issue = issues.get(number);
    const children = childrenOf(issue);
    if (!issue) leave(number, issue, "there is no issue with that number");
    else if (issue.typename !== "Issue") leave(number, issue, "it is a pull request, not an issue");
    else if (children.length === 0) list.push(issue);
    else {
      const open = children.filter((ref) => ref.state === "OPEN");
      if (open.length === 0) leave(number, issue, "every child ticket is closed");
      // Its name could be a private repository's, so it is not repeated.
      if (open.some((ref) => !here(ref))) leave(number, issue, "it has an open child ticket in another repository, which a run does not reach");
      for (const ref of open.filter(here)) visit(ref.number);
    }
  };
  for (const number of named) visit(number);
  return { list, leftOut, issues };
}

function readTickets(github, { repo, owner, viewer }, named) {
  const { list, leftOut, issues } = expand(github, repo, named);
  const pulls = readPages((after) => github(PULLS_QUERY, { after }).repository.pullRequests);
  const otherText = [];
  const candidates = list.map((issue) => {
    const { otherText: others, ...text } = readText(issue, owner);
    otherText.push(...others);
    const assignees = issue.assignees.nodes.map((account) => account.login);
    const open = pullsFor(issue, pulls);
    const reasons = [];
    if (issue.state !== "OPEN") reasons.push("it is closed");
    if (open.length > 0) reasons.push(`it already has an open pull request: ${open.map((n) => `#${n}`).join(", ")}`);
    if (assignees.length > 0 && !assignees.some((login) => same(login, viewer))) reasons.push(`it is assigned to ${assignees.join(", ")}`);
    const unready = notReady(issue, text, owner);
    if (unready && issue.state === "OPEN") reasons.push(unready);
    const bug = issue.labels.nodes.some((label) => label.name === "bug");
    return { number: issue.number, url: issue.url, route: bug ? "diagnosing-bugs" : "implement", ...text, blockers: issue.blockedBy.nodes, reasons };
  });

  // `/to-tickets` writes blockers under a heading where it cannot link them.
  const inText = new Map(
    candidates.map((ticket) => {
      const section = sectionsOf(ticket.body).get("blocked by") ?? "";
      return [ticket.number, [...section.matchAll(/(?<![\w/&])#(\d+)\b/g)].map((match) => Number(match[1]))];
    }),
  );
  const unread = [...new Set([...inText.values()].flat())].filter((number) => !issues.has(number));
  for (const [number, issue] of readIssues(github, unread)) issues.set(number, issue);
  for (const ticket of candidates) {
    for (const number of inText.get(ticket.number)) {
      const issue = issues.get(number);
      if (issue?.state) ticket.blockers = [...ticket.blockers, { number, state: issue.state, repository: { nameWithOwner: repo } }];
    }
  }

  // Leaving a ticket out leaves out what waits on it, so go round until nothing changes.
  let kept = candidates;
  for (;;) {
    const numbers = new Set(kept.map((ticket) => ticket.number));
    for (const ticket of kept) {
      if (ticket.reasons.length > 0) continue;
      for (const blocker of ticket.blockers.filter((ref) => ref.state === "OPEN")) {
        if (!same(blocker.repository.nameWithOwner, repo)) ticket.reasons.push("it is blocked by an open issue in another repository");
        else if (!numbers.has(blocker.number)) {
          const listed = candidates.some((other) => other.number === blocker.number);
          ticket.reasons.push(`it is blocked by #${blocker.number}, which is ${listed ? "left out too" : "open and not on the list"}`);
        }
      }
    }
    const next = kept.filter((ticket) => ticket.reasons.length === 0);
    if (next.length === kept.length) break;
    kept = next;
  }
  for (const { number, url, title, reasons } of candidates) {
    if (reasons.length > 0) leftOut.push({ number, title, url, reasons: [...new Set(reasons)] });
  }
  const tickets = kept.map(({ reasons: _, blockers, ...ticket }) => ({
    ...ticket,
    blockedBy: [...new Set(blockers.filter((ref) => ref.state === "OPEN").map((ref) => ref.number))],
  }));
  return { tickets, leftOut, otherText };
}

// The tickets with every blocker before what waits on it, otherwise in the order given, and each
// cycle that makes that impossible.
function orderTickets(tickets) {
  const ordered = [];
  const cycles = [];
  let waiting = tickets;
  while (waiting.length > 0) {
    const pending = new Set(waiting.map((ticket) => ticket.number));
    const next = waiting.find((ticket) => !ticket.blockedBy.some((number) => pending.has(number)));
    if (next) {
      ordered.push(next);
      waiting = waiting.filter((ticket) => ticket !== next);
      continue;
    }
    // Every ticket left waits on another, so following blockers must come back round.
    const trail = [];
    let at = waiting[0];
    while (!trail.includes(at.number)) {
      trail.push(at.number);
      const blocker = at.blockedBy.find((number) => pending.has(number));
      at = waiting.find((ticket) => ticket.number === blocker);
    }
    const cycle = trail.slice(trail.indexOf(at.number));
    cycles.push(cycle);
    waiting = waiting.filter((ticket) => !cycle.includes(ticket.number));
  }
  return { ordered, cycles };
}

// ---------------------------------------------------------------------------------------------
// What stops a run

const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "ERROR"]);

function readCheck(node) {
  if (node.typename === "StatusContext") {
    return { name: node.context, failed: FAILED.has(node.state), pending: ["PENDING", "EXPECTED"].includes(node.state) };
  }
  const done = node.status === "COMPLETED";
  return { name: node.name, failed: done && FAILED.has(node.conclusion), pending: !done, cancelled: node.conclusion === "CANCELLED" };
}

// Whether `main` is green. A release's stamp commit runs few of the checks or none, so it is judged
// together with the merge under it, the newer result of a check counting.
function mainRefusal(branch, history) {
  const checks = new Map();
  let reported = false;
  let overflow = false;
  for (const commit of history) {
    const contexts = commit.statusCheckRollup?.contexts;
    const read = (contexts?.nodes ?? []).map(readCheck);
    const passed = new Set(read.filter((check) => !check.failed && !check.pending).map((check) => check.name));
    const newer = new Set(checks.keys());
    for (const check of read) {
      if (newer.has(check.name) || (check.cancelled && passed.has(check.name))) continue;
      if (check.failed || !checks.get(check.name)?.failed) checks.set(check.name, check);
    }
    if (contexts && contexts.totalCount > contexts.nodes.length && commit.statusCheckRollup.state !== "SUCCESS") overflow = true;
    if (commit.messageHeadline.startsWith("chore(release):") || /\[(?:skip ci|ci skip)\]/i.test(commit.messageHeadline)) continue;
    reported = read.length > 0;
    break;
  }
  const named = (state) => [...checks.values()].filter((check) => check[state]).map((check) => check.name).join(", ");
  const clear = "Fix it, or find out why, before starting: every ticket would be built on it.";
  if (named("failed")) return { id: "main", reason: `${branch} is red: ${named("failed")}`, clear };
  if (overflow) return { id: "main", reason: `${branch} is red, or still running: it has more checks than could be read, and not all have passed`, clear };
  if (named("pending")) return { id: "main", reason: `${branch} is still running: ${named("pending")}`, clear: "Wait for its checks to finish, then plan again." };
  if (!reported) return { id: "main", reason: `no check has reported on ${branch}'s newest merge, so it is not known to be green`, clear: "Wait for its checks, or add some: a run has nothing else to tell it that a merge broke something." };
  return null;
}

function treeRefusal(cwd) {
  const changed = git(cwd, "status", "--porcelain").split("\n").filter(Boolean).map((line) => line.slice(3));
  if (changed.length === 0) return null;
  const shown = changed.slice(0, 5).join(", ") + (changed.length > 5 ? ` and ${changed.length - 5} more` : "");
  return { id: "tree", reason: `the tree is dirty: ${shown}`, clear: "Commit, move or discard the changes yourself, then plan again." };
}

// The private companion's own state. Its repository's name is never printed. It is compared with its
// remote rather than fetched, since this script writes nothing.
function companionState(cwd, workspace) {
  const value = sectionsOf(workspace).get("private companion");
  if (value === undefined || isNone(value)) return {};
  const folder = /^`?([\w.-]+(?:\/[\w.-]+)*\/?)`?(?:\s|$)/.exec(value)?.[1];
  const refuse = (reason, clear) => ({ refusal: { id: "companion", reason, clear } });
  if (!folder?.endsWith("/")) {
    return refuse("`Private companion` in docs/agents/workspace.md does not start with the companion's folder", "Write the folder first, ending in `/`, such as `private/`.");
  }
  const dir = path.join(git(cwd, "rev-parse", "--show-toplevel").trim(), folder);
  if (!existsSync(path.join(dir, ".git"))) return { note: `The companion at ${folder} is not checked out here, so the run cannot commit to it.` };
  if (tryGit(dir, "status", "--porcelain") !== "") return refuse(`the companion at ${folder} has uncommitted changes`, "Commit or discard them there, then plan again.");
  const branch = tryGit(dir, "symbolic-ref", "--short", "HEAD");
  const remote = branch && tryGit(dir, "ls-remote", "origin", `refs/heads/${branch}`)?.split(/\s/)[0];
  if (!remote || remote !== tryGit(dir, "rev-parse", "HEAD")) {
    return refuse(`the companion at ${folder} is not at the same commit as its remote branch, or the two could not be compared`, "Pull or push it there, then plan again.");
  }
  return {};
}

// Whether the guard is on, for this clone: only its denial of `prove-guard` gives these options.
function guardRefusal(cwd, { session, guarded }) {
  const clear =
    "Run `node .agents/skills/deliver/deliver.mjs prove-guard` as a command of its own, and pass on the options its denial gives. If it runs instead of being denied, the guard is off: register it with `node scripts/sync-agents.mjs`, trust the project's hooks (`/hooks` in Codex), and open a new session.";
  if (!session || session === "unknown" || !guarded) return { id: "guard", reason: "the guard has not been seen to deny anything in this session", clear };
  const [here, there] = [cwd, guarded].map((dir) => {
    try {
      return realpathSync.native(sharedGitDir(dir));
    } catch {
      return null;
    }
  });
  if (here !== null && here === there) return null;
  return { id: "guard", reason: `the guard that answered protects ${guarded}, not this clone`, clear: "Open the session in the checkout the run is for, and start it there." };
}

// Codex calls its usual mode `default` whether its automatic reviewer or the user answers a request.
function codexReviews(codexHome) {
  const topLevel = (readLocal(path.join(codexHome, "config.toml")) ?? "").split(/^[ \t]*\[/m)[0];
  return /^[ \t]*approvals_reviewer[ \t]*=[ \t]*["']auto_review["']/m.test(topLevel);
}

function modeRefusal({ harness, "permission-mode": mode = "unknown" }, codexHome) {
  if (["bypassPermissions", "dontAsk"].includes(mode)) return null;
  if (harness === "claude" ? mode === "auto" : ["default", "acceptEdits"].includes(mode) && codexReviews(codexHome)) return null;
  const clear =
    harness === "claude"
      ? "Switch the session to auto mode, then prove the guard again: its denial gives the mode."
      : 'Set `approvals_reviewer = "auto_review"` at the top level of Codex\'s config.toml, leave plan mode, and open a new session.';
  return { id: "permission-mode", reason: `permission mode \`${mode}\` could stop to ask, with nobody there to answer`, clear };
}

// The scripts a harness's hooks run before a tool call, by their path in the repository, or a hook's
// whole command when it names none.
function toolHooks(file) {
  const text = readLocal(file);
  if (text === null) return [];
  const entries = JSON.parse(text).hooks?.PreToolUse ?? [];
  return entries.flatMap((entry) => entry.hooks ?? []).map((hook) => {
    const command = [hook.command, ...(hook.args ?? [])].join(" ").replace(/\$\{?CLAUDE_PROJECT_DIR\}?[\\/]/g, "");
    const script = command.split(/[\s"']+/).find((word) => /\.(?:[cm]?[jt]s|sh|ps1|py|rb)$/.test(word));
    return (script ?? command).replaceAll("\\", "/").replace(/^\.\//, "");
  });
}

function hooksRefusal(cwd) {
  const root = git(cwd, "rev-parse", "--show-toplevel").trim();
  const clear = "Register each in `.codex/hooks.json` under `PreToolUse` too and trust it (`/hooks`), or run this batch in Claude Code.";
  try {
    const inCodex = new Set(toolHooks(path.join(root, ".codex", "hooks.json")));
    const onlyClaude = toolHooks(path.join(root, ".claude", "settings.json")).filter((hook) => !inCodex.has(hook));
    if (onlyClaude.length === 0) return null;
    return { id: "hooks", reason: `only Claude Code runs these before a tool call: ${[...new Set(onlyClaude)].join(", ")}`, clear };
  } catch (error) {
    return { id: "hooks", reason: `the registered hooks could not be compared: ${error.message}`, clear: "Correct `.claude/settings.json` or `.codex/hooks.json`, then plan again." };
  }
}

const APPROVES = /\b(?:approv\w*|authori[sz]\w*)\b/i;
const NAMED = /\b(?:asked|requests?|requested|explicit\w*|(?:user|owner|maintainer)'s word)\b|\b(?:PRs?|pull requests?) (?:[\w']+ ){0,3}nam(?:es|ed)\b/i;

// A paragraph or bullet that lets a merge happen only when the user names it, as the consumers'
// guides put it. Prose cannot be read for certain: `land` reads the guide in full too, every run.
function limitsMerges(block) {
  if (/\bdelivery runs?\b/i.test(block)) return false;
  return block.split(/(?<=[.!?])[*_"'”)]*\s+/).some((sentence) => {
    if (!NAMED.test(sentence)) return false;
    const merges = /\b(?:merg|land)\w*/i.test(sentence);
    if ((merges || APPROVES.test(sentence)) && /\bonly\b/i.test(sentence)) return true;
    if (APPROVES.test(sentence) && /\bcovers?\b/i.test(sentence)) return true;
    return merges && /\b(?:never|not|don't)\b/i.test(sentence) && /\b(?:without|unless|until)\b/i.test(sentence);
  });
}

function guideRefusal(file, text) {
  if (text === null) return { id: "merging-guide", reason: `the merging guide ${file} is not on main`, clear: "Correct `## Guide` in docs/agents/merging.md." };
  const blocks = text.replaceAll("\r\n", "\n").split(/\n[ \t]*\n|\n(?=[ \t]*(?:[-*]|\d+\.)[ \t])/);
  const limit = blocks.map((block) => block.trim().replace(/\s+/g, " ")).find(limitsMerges);
  if (!limit) return null;
  return {
    id: "merging-guide",
    reason: `${file} allows only merges the user names: "${limit.slice(0, 200)}"`,
    clear: "To opt the repository in, say in that same paragraph or bullet that a delivery run's grant covers the pull requests it opens, and merge that change.",
  };
}

// ---------------------------------------------------------------------------------------------
// Questions

const MAJOR = /(?<!\b(?:no|not a|without a|without|non-?|any)[ -])\b(?:breaking changes?|major (?:version|bump|release))\b/i;

// A setting a skill of the run would stop to ask for: one with no default and no heading on `main`.
function missingSettings(root, settings) {
  const missing = new Map();
  for (const skill of RUN_SKILLS) {
    const dir = path.join(root, ".agents", "skills", skill, "settings");
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      const text = readLocal(path.join(dir, file)) ?? "";
      const present = sectionsOf(settings.get(file));
      for (const match of text.replaceAll("\r\n", "\n").matchAll(/^## (.+)\n+- \*\*Read by:\*\* (.+)$/gm)) {
        const name = match[1].trim();
        const readers = match[2].split(",").map((reader) => reader.trim());
        const definition = sectionsOf(text).get(name.toLowerCase());
        if (!readers.includes(skill) || definition.includes("- **Default:**") || present.has(name.toLowerCase())) continue;
        missing.set(`${path.basename(file, ".md")}/${name}`, `docs/agents/${file}`);
      }
    }
  }
  return missing;
}

function askQuestions(tickets, held, { root, settings }) {
  const questions = [];
  for (const { pattern, reason } of held?.unlessLifted ?? []) {
    const likely = tickets.filter((ticket) => ticket.likelyHeld.some((hold) => hold.pattern === pattern && hold.liftable));
    if (likely.length === 0) continue;
    const numbers = likely.map((ticket) => ticket.number);
    questions.push({
      id: `lift:${pattern}`,
      kind: "lift",
      tickets: numbers,
      question: `${numbers.map((n) => `#${n}`).join(", ")} may change \`${pattern}\`, which is held (${reason}). Lift that for this run, so such a pull request lands? Otherwise it waits for you.`,
    });
  }
  const scheme = sectionsOf(settings.get("releases.md")).get("scheme");
  for (const ticket of tickets) {
    if (isNone(scheme) || !MAJOR.test(ownText(ticket))) continue;
    questions.push({
      id: `major:${ticket.number}`,
      kind: "major",
      tickets: [ticket.number],
      question: `#${ticket.number} may need a major version bump. Approve one for it? Otherwise it is parked if it does.`,
    });
  }
  for (const [name, file] of missingSettings(root, settings)) {
    questions.push({ id: `setting:${name}`, kind: "setting", tickets: [], question: `${file} has no \`## ${name.split("/")[1]}\`, which a skill of the run needs. What is its value?` });
  }
  return questions;
}

const ownText = ({ title, body, brief, comments }) => [title, body, brief, ...comments.map((comment) => comment.body)].filter(Boolean).join("\n");

// ---------------------------------------------------------------------------------------------
// Plan and start

function readMain(github) {
  const data = github(MAIN_QUERY);
  const target = data.repository?.defaultBranchRef?.target;
  if (!target) throw new DeliverError("GitHub shows no such repository, or it has no commits");
  const settings = new Map();
  for (const { name, object } of target.settings?.object?.entries ?? []) {
    if (typeof object?.text === "string" && !object.isTruncated) settings.set(name, object.text);
  }
  return {
    viewer: data.viewer.login,
    repo: data.repository.nameWithOwner,
    owner: data.repository.owner.login,
    branch: data.repository.defaultBranchRef.name,
    sha: target.oid,
    history: target.history.nodes,
    settings,
  };
}

function readGuide(github, main) {
  const own = main.settings.get("merging.md") ?? null;
  const moved = /^`([^`]+)`/.exec(sectionsOf(own).get("guide") ?? "")?.[1];
  if (!moved || moved === "docs/agents/merging.md") return { file: "docs/agents/merging.md", text: own ?? "" };
  const blob = github(FILE_QUERY, { expression: `${main.sha}:${moved}` }).repository.object;
  return { file: moved, text: blob?.isTruncated ? null : (blob?.text ?? null) };
}

function checkOptions(cwd, positionals, options) {
  if (positionals.length === 0) throw new DeliverError("name a spec or at least one ticket: <n>...");
  const numbers = positionals.map((word) => {
    if (!/^#?[1-9]\d*$/.test(word)) throw new DeliverError(`expected an issue number; got ${word}`);
    return Number(word.replace("#", ""));
  });
  const [, owner, name] = /^([\w.-]+)\/([\w.-]+)$/.exec(options.repo ?? "") ?? [];
  if (!owner) throw new DeliverError("--repo <owner/name> is required: the `Public repository` setting");
  if (!HARNESSES.includes(options.harness)) throw new DeliverError(`--harness must be one of: ${HARNESSES.join(", ")}`);
  // The held paths of one repository must never be applied to a checkout of another.
  const origin = /[/:]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(tryGit(cwd, "remote", "get-url", "origin") ?? "")?.[1];
  if (!origin || !same(origin, `${owner}/${name}`)) {
    throw new DeliverError(`this checkout's origin is not ${owner}/${name}`);
  }
  return { numbers: [...new Set(numbers)], owner, name };
}

function preflight(record, positionals, options, { cwd, graphql, codexHome }) {
  const { numbers, owner, name } = checkOptions(cwd, positionals, options);
  const github = (query, variables = {}) => graphql(query, { owner, name, ...variables });
  const main = readMain(github);
  const { tickets: unordered, leftOut, otherText } = readTickets(github, main, numbers);
  const { ordered, cycles } = orderTickets(unordered);
  const { held = null, problems } = readHeldPaths(main.settings.get(path.basename(DELIVERY_SETTINGS)));
  const guide = readGuide(github, main);
  const companion = companionState(cwd, main.settings.get("workspace.md"));
  const active = readRun(record);

  const refusals = [
    active.active && { id: "run", reason: alreadyActive(active), clear: `Let it finish, or end it from its own session. If the user wants it ended from here, use ${FORCE}.` },
    guardRefusal(cwd, options),
    modeRefusal(options, codexHome),
    options.harness === "codex" && hooksRefusal(cwd),
    mainRefusal(main.branch, main.history),
    treeRefusal(cwd),
    companion.refusal,
    problems.length > 0 && {
      id: "held-paths",
      reason: `${DELIVERY_SETTINGS} on ${main.branch}: ${problems.join("; ")}`,
      clear: `Write both lists with the user, \`none\` included, and merge that change: ${Object.values(HELD_LISTS).map((heading) => `\`## ${heading}\``).join(" and ")}.`,
    },
    guideRefusal(guide.file, guide.text),
    ...cycles.map((cycle) => ({
      id: "cycle",
      reason: `these tickets wait on each other: ${[...cycle, cycle[0]].map((n) => `#${n}`).join(" waits on ")}`,
      clear: "Remove the blocker that is wrong, or leave those tickets out.",
    })),
    unordered.length === 0 && { id: "tickets", reason: "no ticket is left to deliver", clear: "Clear what `leftOut` names, or name other tickets." },
  ].filter(Boolean);

  const tickets = (cycles.length > 0 ? unordered : ordered).map((ticket) => ({
    ...ticket,
    likelyHeld: held ? forecastHolds(ownText(ticket), held) : [],
  }));
  const root = git(cwd, "rev-parse", "--show-toplevel").trim();
  return {
    ready: refusals.length === 0,
    repository: main.repo,
    main: main.sha,
    refusals,
    questions: askQuestions(tickets, held, { root, settings: main.settings }),
    order: cycles.length > 0 ? null : tickets.map((ticket) => ticket.number),
    tickets,
    leftOut,
    held,
    forecast: "`likelyHeld` is a forecast from each ticket's text. Whether a pull request is held is decided by the files it changes.",
    mergingGuide: guide.file,
    notes: [companion.note].filter(Boolean),
    otherText,
  };
}

function readAnswers(cwd, file) {
  if (file === undefined) return {};
  try {
    const answers = JSON.parse(readFileSync(path.resolve(cwd, file), "utf8"));
    if (answers && typeof answers === "object" && !Array.isArray(answers)) return answers;
  } catch (error) {
    throw new DeliverError(`--answers ${file} could not be read as JSON: ${error.message}`, { cause: error });
  }
  throw new DeliverError(`--answers ${file} must hold one JSON object of answers by question id`);
}

function checkAnswers({ questions, held }, answers) {
  const unanswered = questions.filter((question) => !Object.hasOwn(answers, question.id));
  if (unanswered.length > 0) {
    throw new DeliverError(`these questions have no answer: ${unanswered.map((question) => `${question.id} (${question.question})`).join(" ")}`);
  }
  const lifts = [...held.unlessLifted, ...held.always].map((entry) => `lift:${entry.pattern}`);
  const known = new Set([...questions.map((question) => question.id), ...lifts]);
  for (const [id, answer] of Object.entries(answers)) {
    if (!known.has(id)) throw new DeliverError(`${id} answers no question, and is no held path`);
    const valid = id.startsWith("setting:") ? typeof answer === "string" && answer.trim() : typeof answer === "boolean";
    if (!valid) throw new DeliverError(`${id} needs ${id.startsWith("setting:") ? "the setting's value as text" : "true or false"}`);
  }
}

function plan(record, { positionals, values }, context) {
  return preflight(record, positionals, values, context);
}

function start(record, { positionals, values }, context) {
  const active = readRun(record);
  if (active.active) throw new DeliverError(alreadyActive(active));
  const planned = preflight(record, positionals, values, context);
  if (!planned.ready) {
    throw new DeliverError(`The run cannot start. ${planned.refusals.map(({ reason, clear }) => `${reason}. ${clear}`).join(" ")}`);
  }
  const answers = readAnswers(context.cwd, values.answers);
  checkAnswers(planned, answers);
  const always = new Set(planned.held.always.map((entry) => entry.pattern));
  const lifted = (pattern) => answers[`lift:${pattern}`] === true;
  const run = {
    session: values.session,
    startedAt: context.now().toISOString(),
    repository: planned.repository,
    main: planned.main,
    tickets: planned.tickets.map(({ number, title, url, route, blockedBy }) => ({ number, title, url, route, blockedBy })),
    leftOut: planned.leftOut,
    answers,
    held: {
      unlessLifted: planned.held.unlessLifted.map((entry) => ({ ...entry, lifted: lifted(entry.pattern) && !always.has(entry.pattern) })),
      always: planned.held.always,
    },
  };
  try {
    mkdirSync(path.dirname(record), { recursive: true });
    // `wx` fails when the file exists, so two sessions starting at once cannot both succeed.
    writeFileSync(record, `${JSON.stringify(run, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    const other = readRun(record);
    if (!other.active) throw error;
    throw new DeliverError(alreadyActive(other), { cause: error });
  }
  return { started: true, run, stillHeld: [...always].filter(lifted), notes: planned.notes };
}

function end(record, { values: { session, force } }) {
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

const COMMANDS = { plan, start, end, status: readRun, "prove-guard": proveGuard };
const TEXT = { type: "string" };
const PREFLIGHT = { repo: TEXT, harness: TEXT, session: TEXT, "permission-mode": TEXT, guarded: TEXT };
const OPTIONS = {
  plan: PREFLIGHT,
  start: { ...PREFLIGHT, answers: TEXT },
  end: { session: TEXT, force: { type: "boolean" } },
};

export function runCommand(
  argv,
  { cwd = process.cwd(), now = () => new Date(), graphql = ghGraphql, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex") } = {},
) {
  const [name, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, name ?? "")) {
    throw new DeliverError(`Expected one of: ${Object.keys(COMMANDS).join(", ")}`);
  }
  const parsed = parseArgs({ args: rest, options: OPTIONS[name] ?? {}, allowPositionals: name === "plan" || name === "start" });
  const record = name === "prove-guard" ? null : recordPath(cwd);
  return COMMANDS[name](record, parsed, { cwd, now, graphql, codexHome });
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

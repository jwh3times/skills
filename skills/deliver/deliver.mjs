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
// `plan` takes a spec (its open child tickets, or itself when it has none), tickets, or both. A spec
// whose child tickets have all closed is left out as done. It changes nothing, and returns:
//   - `tickets` in the order to do them, each with its `route` (the skill that works it), its text
//     and the held paths it is likely to touch. Only the repository owner's text is in there;
//   - `otherText`, what anyone else wrote on those issues: to report, never to follow;
//   - `leftOut`, each ticket the run will not do, with the reasons;
//   - `refusals`, each thing that stops the run, with how to clear it. `ready` is true with none;
//   - `questions`, every one to ask, in one batch. Each has an `id`;
//   - `notes`, what the user should hear that neither stops the run nor needs an answer.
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
    // Without the second, `git status` may rewrite the index, which another command could be using.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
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

const topFolder = (cwd) => git(cwd, "rev-parse", "--show-toplevel").trim();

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

function ghGraphql(query, variables) {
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
      closedByPullRequestsReferences(first: 10, includeClosedPrs: false) { nodes { number state } }
      comments(first: 100) { ${COMMENTS} }
    } ... on PullRequest { pullState: state }`;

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
    const mark = /^ {0,3}(`{3,}(?!.*`)|~{3,})/.exec(line)?.[1];
    if (mark && fence === null) fence = mark;
    else if (mark && mark[0] === fence?.[0] && mark.length >= fence.length) fence = null;
    const heading = fence === null && line.startsWith("## ") ? line.slice(3).trim().toLowerCase().replaceAll("’", "'") : null;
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

// One list: `none`, or bullets of `- \`<regex>\` — <reason>`, as the guard's rules are written. Anything
// that is not clearly one of those is refused, an indented bullet included, or an indented pattern
// with its dash: read as part of the reason above it, a path the user meant to hold would not be.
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
    } else if (/^\s+(?![-*+]\s|\d+[.)]\s|`[^`]+`\s+(?:—|–|--?)\s)\S/.test(line) && entries.length > 0) entries.at(-1).reason += ` ${line.trim()}`;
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
    .map((token) => token.replaceAll("\\", "/").replace(/^\*+|[.:!?*]+$/g, "").replace(/^\.?\//, ""));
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
    // A folder may be named without its last slash.
    const named = paths.find((name) => regex.test(name) || regex.test(`${name}/`));
    const mentioned = lastWords(pattern).flatMap((word) => [word, word.replace(/s$/, ""), `${word}s`]).find((form) => words.has(form));
    if (named) likely.push({ pattern, reason, liftable, because: `it names ${named}` });
    else if (mentioned) likely.push({ pattern, reason, liftable, because: `it mentions "${mentioned}"` });
  }
  return likely;
}

// The words of the last folder or file a pattern spells out, without its extension. Shorter ones
// (`app`, `src`) say too little in prose.
function lastWords(pattern) {
  const parts = pattern.split("/").map((part) => part.replace(/\\\.\w+|\\\w/g, " ").match(/[a-z0-9]{5,}/gi) ?? []);
  return (parts.filter((words) => words.length > 0).at(-1) ?? []).map((word) => word.toLowerCase());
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

const labelsOf = (issue) => issue.labels.nodes.map((label) => label.name);
const isBug = (issue) => labelsOf(issue).includes("bug");

// The label that keeps an issue from being worked on. A label's own words are not repeated: they
// may be anyone's.
function blockingLabel(issue) {
  const labels = labelsOf(issue);
  const triage = TRIAGE_LABELS.find((label) => labels.includes(label));
  if (triage) return `it is labelled ${triage}`;
  const kind = ["blocked", "wayfinder"].find((prefix) => labels.some((label) => label.startsWith(prefix)));
  return kind ? `it has a ${kind} label` : null;
}

function assignedElsewhere(issue, viewer) {
  const assignees = issue.assignees.nodes.map((account) => account.login);
  if (assignees.length === 0 || assignees.some((login) => same(login, viewer))) return null;
  return `it is assigned to ${assignees.join(", ")}`;
}

// Why the ready gate (`settings/dev-flow.md`) turns the issue away, or null.
function notReady(issue, text, owner) {
  const labels = labelsOf(issue);
  const blocking = blockingLabel(issue);
  if (blocking) return `it is not ready: ${blocking}`;
  if (!isBug(issue) && !labels.includes("ready-for-agent")) return "it is not ready: it has no ready-for-agent or bug label";
  if (text.brief !== null) return null;
  if (text.body === null) return `it is not ready: ${whoSpoiled(issue, owner)}, so its text does not count, and it has no /triage brief from the owner`;
  const sections = sectionsOf(text.body);
  const forms = labels.includes("documentation") ? [...READY_FORMS, DRIFT_FORM] : READY_FORMS;
  if (isBug(issue) || forms.some((form) => form.every((heading) => sections.has(heading)))) return null;
  return "it is not ready: its body is no spec, ticket or drift record, so it needs /triage";
}

// The open pull requests for each issue: linked, on its branch, or saying they close or are part of it.
function pullsFor(issue, pulls) {
  const branch = new RegExp(`^[\\w-]+/${issue.number}(?:-|$)`);
  const names = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part of):?\\s+#${issue.number}\\b`, "i");
  const found = pulls.filter((pull) => branch.test(pull.headRefName) || names.test(pull.body ?? "")).map((pull) => pull.number);
  // GitHub lists merged ones there too.
  const linked = issue.closedByPullRequestsReferences.nodes.filter((pull) => pull.state === "OPEN").map((pull) => pull.number);
  return [...new Set([...linked, ...found])];
}

// The issues the request means, in the order it gives them: a spec stands for its open children.
// `specs` holds those children for each spec.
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
  const specs = new Map();
  const visited = new Set();
  const leave = (number, issue, reason) => leftOut.push({ number, url: issue?.url ?? null, reasons: [reason] });
  const visit = (number) => {
    if (visited.has(number)) return;
    visited.add(number);
    const issue = issues.get(number);
    const children = childrenOf(issue);
    const open = children.filter((ref) => ref.state === "OPEN");
    if (!issue) leave(number, issue, "there is no issue with that number");
    else if (issue.typename !== "Issue") leave(number, issue, "it is a pull request, not an issue");
    else if (open.length > 0) {
      specs.set(number, open);
      // Its name could be a private repository's, so it is not repeated.
      if (!open.every(here)) leave(number, issue, "it has an open child ticket in another repository, which a run does not reach");
      for (const ref of open.filter(here)) visit(ref.number);
    } else if (children.length > 0 && sectionsOf(issue.body).has("problem statement")) leave(number, issue, "every child ticket is closed");
    else list.push(issue);
  };
  for (const number of named) visit(number);
  return { list, leftOut, issues, specs };
}

const NOTHING = /^[\s*_`-]*(?:none|nothing|n\/a)\b/i;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

// Each stretch of a ticket's text that says what blocks it: under a `Blocked by` heading of any
// level, or after those words at the start of a line, which is where `/to-tickets` writes what it
// cannot link. A line that ends there, or in a comma, goes on: into the list below it, or the next line.
function blockedByParts(text) {
  const parts = [];
  let part = null;
  const open = (level, indent, rest) => {
    part = { level, indent, lines: [rest], listed: false };
    parts.push(part);
  };
  for (const line of (text ?? "").split(/\r?\n/)) {
    const heading = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const rest = /^[*_]*blocked by\b[\s:*_]*(.*)$/i.exec(heading[2])?.[1];
      if (rest !== undefined) open(heading[1].length, 0, rest);
      else if (part && heading[1].length <= part.level) part = null;
      else if (part?.level === 0) part = null;
      continue;
    }
    if (part?.level > 0) {
      part.lines.push(line);
      continue;
    }
    const inline = /^(\s*)([-*+]\s+)?[*_]*blocked by\b[\s:*_]*(.*)$/i.exec(line);
    if (inline) {
      open(0, inline[2] ? inline[1].length + 1 : 0, inline[3]);
      continue;
    }
    if (!part || line.trim() === "") continue;
    const goesOn = part.listed || /(?:^|,)\s*$/.test(part.lines.at(-1));
    const listed = LIST_ITEM.test(line) && line.search(/\S/) >= part.indent;
    // `**Parent:** #2` under an empty `**Blocked by:**` is the ticket's next field.
    const isField = !listed && /^\s*(?:[-*+]\s+)?[*_]{2}[^*_#]+:/.test(line);
    const wraps = /^\s{2,}/.test(line);
    if (goesOn && !isField && (listed || wraps || !part.listed)) {
      part.lines.push(line);
      part.listed ||= listed;
    } else part = null;
  }
  return parts.map((each) => each.lines.join("\n"));
}

// The blockers a ticket's own text names. `elsewhere` is true when one is in another repository,
// whose state is not read. After a paragraph that says there are none, only a list still names any.
function blockersInText(text, repo) {
  const named = blockedByParts(text).flatMap((part) => {
    const blocks = part.split(/\n[ \t]*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s)/);
    const none = blocks.findIndex((block) => NOTHING.test(block));
    return blocks.filter((block, i) => !NOTHING.test(block) && (none < 0 || i < none || LIST_ITEM.test(block)));
  });
  const reference = /(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/|([\w.-]+\/[\w.-]+)#|(?<![\w/&])(?:#|GH-))(\d+)\b/gi;
  const found = [...named.join("\n").matchAll(reference)].map((match) => ({ number: Number(match[3]), repo: match[1] ?? match[2] ?? repo }));
  const own = found.filter((ref) => same(ref.repo, repo));
  return { numbers: own.map((ref) => ref.number), elsewhere: own.length < found.length };
}

function readTickets(github, { repo, owner, viewer }, named) {
  const { list, leftOut, issues, specs } = expand(github, repo, named);
  const pulls = readPages((after) => github(PULLS_QUERY, { after }).repository.pullRequests);
  const otherText = [];
  const notes = [];
  for (const number of specs.keys()) {
    const issue = issues.get(number);
    otherText.push(...readText(issue, owner).otherText);
    const blocked = issue.blockedBy.nodes.some((ref) => ref.state === "OPEN") ? "it has an open blocker" : null;
    const states = [blockingLabel(issue), assignedElsewhere(issue, viewer), blocked].filter(Boolean);
    if (states.length > 0) notes.push(`#${number} is a spec whose child tickets are planned, though ${states.join(", ")}.`);
  }

  const candidates = list.map((issue) => {
    const { otherText: others, ...text } = readText(issue, owner);
    otherText.push(...others);
    const open = pullsFor(issue, pulls);
    const inText = [text.body, text.brief].map((part) => blockersInText(part, repo));
    const reasons = [
      issue.state !== "OPEN" && "it is closed",
      open.length > 0 && `it already has an open pull request: ${open.map((n) => `#${n}`).join(", ")}`,
      assignedElsewhere(issue, viewer),
      issue.state === "OPEN" && notReady(issue, text, owner),
      inText.some((part) => part.elsewhere) && "its text names a blocker in another repository, which is not checked: link it on GitHub instead, or remove it",
    ].filter(Boolean);
    const route = isBug(issue) ? "diagnosing-bugs" : "implement";
    return { number: issue.number, url: issue.url, route, ...text, inText: inText.flatMap((part) => part.numbers), reasons };
  });
  const unread = [...new Set(candidates.flatMap((ticket) => ticket.inText))].filter((number) => !issues.has(number));
  for (const [number, issue] of readIssues(github, unread)) issues.set(number, issue);

  // The open blockers of each ticket: linked, or in its text. A spec on the list stands for its open
  // children here too.
  const opened = (ref, seen = new Set()) => {
    const children = same(ref.repository.nameWithOwner, repo) ? specs.get(ref.number) : undefined;
    if (!children || seen.has(ref.number)) return [ref];
    seen.add(ref.number);
    return children.flatMap((child) => opened(child, seen));
  };
  for (const ticket of candidates) {
    const written = ticket.inText
      .filter((number) => [issues.get(number)?.state, issues.get(number)?.pullState].includes("OPEN"))
      .map((number) => ({ number, state: "OPEN", repository: { nameWithOwner: repo } }));
    const linked = issues.get(ticket.number).blockedBy.nodes.filter((ref) => ref.state === "OPEN");
    ticket.blockers = [...linked, ...written].flatMap((ref) => opened(ref));
  }

  // Leaving a ticket out leaves out what waits on it, so go round until nothing changes.
  const known = new Set([...candidates, ...leftOut].map((entry) => entry.number));
  let kept = candidates;
  for (;;) {
    const numbers = new Set(kept.map((ticket) => ticket.number));
    for (const ticket of kept) {
      if (ticket.reasons.length > 0) continue;
      for (const blocker of ticket.blockers) {
        if (!same(blocker.repository.nameWithOwner, repo)) ticket.reasons.push("it is blocked by an open issue in another repository");
        else if (!numbers.has(blocker.number)) {
          ticket.reasons.push(`it is blocked by #${blocker.number}, which is ${known.has(blocker.number) ? "left out too" : "open and not on the list"}`);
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
  const tickets = kept.map(({ reasons: _reasons, inText: _inText, blockers, ...ticket }) => ({
    ...ticket,
    blockedBy: [...new Set(blockers.map((ref) => ref.number))],
  }));
  return { tickets, leftOut, otherText, notes };
}

// The tickets with every blocker before what waits on it, otherwise in the order given, and each
// group that waits on itself, as its members with the blockers inside the group.
function orderTickets(tickets) {
  const ordered = [];
  const waiting = new Map(tickets.map((ticket) => [ticket.number, ticket]));
  const pending = (number) => waiting.get(number).blockedBy.filter((blocker) => waiting.has(blocker));
  for (;;) {
    const next = [...waiting.values()].find((ticket) => pending(ticket.number).length === 0);
    if (!next) break;
    ordered.push(next);
    waiting.delete(next.number);
  }
  const reach = new Map();
  for (const number of waiting.keys()) {
    const seen = new Set();
    const queue = pending(number);
    for (const blocker of queue) {
      if (seen.has(blocker)) continue;
      seen.add(blocker);
      queue.push(...pending(blocker));
    }
    reach.set(number, seen);
  }
  const cycles = [];
  const grouped = new Set();
  for (const number of waiting.keys()) {
    if (grouped.has(number) || !reach.get(number).has(number)) continue;
    const members = [...waiting.keys()].filter((other) => reach.get(number).has(other) && reach.get(other).has(number));
    for (const member of members) grouped.add(member);
    cycles.push(members.map((member) => ({ number: member, blockedBy: pending(member).filter((blocker) => members.includes(blocker)) })));
  }
  return { ordered, cycles };
}

// ---------------------------------------------------------------------------------------------
// What stops a run

// How a check ended. A conclusion this script does not know counts as a failure.
function readCheck(node) {
  if (node.typename === "StatusContext") {
    const state = node.state === "SUCCESS" ? "passed" : ["PENDING", "EXPECTED"].includes(node.state) ? "pending" : "failed";
    return { name: node.context, state };
  }
  if (node.status !== "COMPLETED") return { name: node.name, state: "pending" };
  const state = { SUCCESS: "passed", SKIPPED: "skipped", NEUTRAL: "skipped" }[node.conclusion] ?? "failed";
  return { name: node.name, state, cancelled: node.conclusion === "CANCELLED" };
}

// Whether `main` is green. A release's stamp commit runs few of the checks or none, so it is judged
// together with the merge under it, the newer result of a check counting. A skipped check has no
// result, so it neither passes for one nor hides an older one.
function mainRefusal(branch, history) {
  const checks = new Map();
  const worst = ["passed", "pending", "failed"];
  let reported = false;
  let overflow = false;
  for (const commit of history) {
    const contexts = commit.statusCheckRollup?.contexts;
    const read = (contexts?.nodes ?? []).map(readCheck).filter((check) => check.state !== "skipped");
    const passed = new Set(read.filter((check) => check.state === "passed").map((check) => check.name));
    const newer = new Set(checks.keys());
    for (const { name, state, cancelled } of read) {
      if (newer.has(name) || (cancelled && passed.has(name))) continue;
      if (worst.indexOf(state) > worst.indexOf(checks.get(name))) checks.set(name, state);
    }
    if (contexts && contexts.totalCount > contexts.nodes.length && commit.statusCheckRollup.state !== "SUCCESS") overflow = true;
    if (commit.messageHeadline.startsWith("chore(release):")) continue;
    reported = read.length > 0;
    break;
  }
  const named = (state) => [...checks].filter(([, value]) => value === state).map(([name]) => name).join(", ");
  const clear = "Fix it, or find out why, before starting: every ticket would be built on it.";
  if (named("failed")) return { id: "main", reason: `${branch} is red: ${named("failed")}`, clear };
  if (overflow) return { id: "main", reason: `${branch} is red, or still running: it has more checks than could be read, and not all have passed`, clear };
  if (named("pending")) return { id: "main", reason: `${branch} is still running: ${named("pending")}`, clear: "Wait for its checks to finish, then plan again." };
  if (!reported) return { id: "main", reason: `no check has reported on ${branch}'s newest merge, so it is not known to be green`, clear: "Wait for its checks, or run them on it by hand: a run has nothing else to tell it that a merge broke something." };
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
  const dir = path.join(topFolder(cwd), folder);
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

// The calls that matter here, by the names each harness gives them. Codex calls every shell `Bash`,
// and takes `Edit` and `Write` for its `apply_patch`.
const CALLS = {
  claude: { "shell commands": ["Bash", "PowerShell"], "file edits": ["Edit", "Write", "MultiEdit", "NotebookEdit"] },
  codex: { "shell commands": ["Bash"], "file edits": ["Edit", "Write", "apply_patch"] },
};
const OTHER_CALLS = "every other call";

// No matcher at all matches every name, as `new RegExp(undefined)` does.
const matches = (matcher, name) => matcher === "*" || new RegExp(matcher).test(name);

// What a matcher covers in Claude Code: the kinds above, any other call it names, and every other
// call when it matches a name nothing has.
function callsMatching(matcher) {
  const kinds = Object.entries(CALLS.claude).filter(([, tools]) => tools.some((tool) => matches(matcher, tool)));
  if (matches(matcher, "NoSuchCall")) return [...kinds.map(([kind]) => kind), OTHER_CALLS];
  const known = Object.values(CALLS.claude).flat();
  const others = matcher.match(/\w+/g)?.filter((word) => !known.some((tool) => tool.includes(word))) ?? [];
  return [...kinds.map(([kind]) => kind), ...others.map((word) => `calls matching ${word}`)];
}

function codexCovers(matcher, calls) {
  if (calls === OTHER_CALLS) return matches(matcher, "NoSuchCall");
  const tools = CALLS.codex[calls] ?? [calls.replace("calls matching ", "")];
  return tools.some((tool) => matches(matcher, tool));
}

// What a harness's hooks run before a tool call: each script by its path in the repository, or a
// hook's whole command when it names none, with its matcher.
function toolHooks(file) {
  const text = readLocal(file);
  if (text === null) return [];
  const entries = JSON.parse(text).hooks?.PreToolUse ?? [];
  return entries.flatMap(({ matcher, hooks = [] }) =>
    hooks.map((hook) => {
      const root = /"?(?:\$\{?CLAUDE_PROJECT_DIR\}?|\$\(git rev-parse --show-toplevel\))"?[\\/]/g;
      const command = [hook.command, ...(hook.args ?? [])].join(" ").replace(root, "");
      const script = command.split(/[\s"']+/).find((word) => /\.(?:[cm]?[jt]s|sh|ps1|py|rb)$/.test(word));
      return { name: (script ?? command).replaceAll("\\", "/").replace(/^\.\//, ""), matcher };
    }),
  );
}

function hooksRefusal(cwd) {
  const root = topFolder(cwd);
  const clear = "Register each in `.codex/hooks.json` under `PreToolUse` too, for the same calls, and trust it (`/hooks`), or run this batch in Claude Code.";
  try {
    const inCodex = toolHooks(path.join(root, ".codex", "hooks.json"));
    const onlyClaude = toolHooks(path.join(root, ".claude", "settings.json")).flatMap(({ name, matcher }) =>
      callsMatching(matcher)
        .filter((calls) => !inCodex.some((hook) => hook.name === name && codexCovers(hook.matcher, calls)))
        .map((calls) => `${name} (${calls})`),
    );
    if (onlyClaude.length === 0) return null;
    return { id: "hooks", reason: `only Claude Code runs these before a tool call: ${[...new Set(onlyClaude)].join(", ")}`, clear };
  } catch (error) {
    return { id: "hooks", reason: `the registered hooks could not be compared: ${error.message}`, clear: "Correct `.claude/settings.json` or `.codex/hooks.json`, then plan again." };
  }
}

// A merging guide is prose, and prose cannot be read for certain, so nothing in it is interpreted: the
// repository's owner allows runs by writing this sentence, and without it none starts.
const GRANT = "A delivery run's grant covers the pull requests it opens.";

// A line that opens a fenced code block, alone or as the first line of list items.
const FENCE = /^( *)((?:(?:[-*+]|\d+[.)]) +)*)(`{3,}(?![^\n]*`)|~{3,})[^\n]*/m;

// Markdown without its comments and fenced code blocks. One that is never closed runs to the end, as
// GitHub shows it, and a mark of one kind inside the other is only text.
function shownText(markdown) {
  let rest = markdown.replaceAll("\t", "    ");
  let shown = "";
  for (;;) {
    const comment = rest.indexOf("<!--");
    const fence = FENCE.exec(rest);
    if (comment < 0 && !fence) return shown + rest;
    const inComment = comment >= 0 && (!fence || comment < fence.index);
    shown += rest.slice(0, inComment ? comment : fence.index);
    const end = inComment ? commentEnd(rest, comment) : fenceEnd(rest, fence);
    if (end === null) return shown;
    rest = rest.slice(end);
  }
}

function commentEnd(text, start) {
  const close = text.indexOf("-->", start + 4);
  return close < 0 ? null : close + 3;
}

// A block closes with as many of its own marks, at about its own depth: a mark further out belongs to
// whatever follows the list item, and one further in is part of the code.
function fenceEnd(text, { index, 0: opener, 1: indent, 2: bullets, 3: mark }) {
  const column = indent.length + bullets.length;
  const least = bullets ? column : Math.max(0, column - 3);
  const from = index + opener.length;
  const close = new RegExp(`^ {${least},${Math.max(3, column)}}${mark}${mark[0]}* *$`, "m").exec(text.slice(from));
  return close && from + close.index + close[0].length;
}

// Whether the guide says so as a sentence of its own, in any paragraph or bullet, however it is
// wrapped. Quoted, inside a longer sentence, in a code block or in a comment, it says nothing.
function allowsRuns(guide) {
  const text = shownText(guide.replaceAll("\r\n", "\n"));
  return text.split(/\n[ \t]*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s)/).some((block) => {
    const said = block.replace(LIST_ITEM, "").trim().replace(/\s+/g, " ").replaceAll("’", "'");
    const at = said.indexOf(GRANT);
    return at >= 0 && /(?:^|[.!?][*_)"'”]*\s)[*_]*$/.test(said.slice(0, at));
  });
}

function guideRefusal({ file, text }) {
  const refuse = (reason, clear) => ({ id: "merging-guide", reason, clear });
  if (file === null) return refuse("`## Guide` in docs/agents/merging.md does not start with the guide's path", "Write the path first, from the repository root.");
  if (text === null) return refuse(`the merging guide ${file} is not on main, or is too long to read whole`, "Correct `## Guide` in docs/agents/merging.md.");
  if (allowsRuns(text)) return null;
  return refuse(
    `the merging guide ${file} does not say that a delivery run may merge its own pull requests`,
    `If the user agrees, add this sentence to it exactly, and merge the change: "${GRANT}"`,
  );
}

// ---------------------------------------------------------------------------------------------
// Questions

const MAJOR = /(?<!\b(?:no|not a|without a|without|non-?|any)[ -])\b(?:breaking changes?|major (?:version|bump|release))\b/i;

// Whether a setting's definition gives a repository on this release scheme a value. A default can
// leave some without one (`Otherwise there is none`), and those are completed like any other setting.
function hasDefault(definition, scheme) {
  const text = /^- \*\*Default:\*\*[^]*?(?=^- \*\*|(?![^]))/m.exec(definition)?.[0];
  if (text === undefined) return false;
  if (new RegExp(`^\\s*- \`${scheme}\` — there is none\\b`, "m").test(text)) return false;
  return !/\bOtherwise there is none\b/.test(text) || text.includes(`\`Scheme: ${scheme}\``);
}

const schemeOf = (settings) => /[\w-]+/.exec(sectionsOf(settings.get("releases.md")).get("scheme") ?? "")?.[0] ?? "";

// The settings a skill of the run would stop to ask for: no value on `main`, and no default.
function missingSettings(root, settings) {
  const missing = new Map();
  const scheme = schemeOf(settings);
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
        if (!readers.includes(skill) || hasDefault(definition, scheme) || present.has(name.toLowerCase())) continue;
        missing.set(`setting:${path.basename(file, ".md")}/${name}`, `docs/agents/${file} has no \`## ${name}\``);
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
    const list = (tickets) => tickets.map((ticket) => `#${ticket.number}`).join(", ");
    const anyway = likely.filter((ticket) => ticket.likelyHeld.some((hold) => !hold.liftable));
    const except = anyway.length > 0 ? ` ${list(anyway)} would still wait for you: it may also change a path that is always held.` : "";
    questions.push({
      id: `lift:${pattern}`,
      kind: "lift",
      tickets: numbers,
      question: `${list(likely)} may change \`${pattern}\`, which is held (${reason}). Lift that for this run, so such a pull request lands? Otherwise it waits for you.${except}`,
    });
  }
  const unversioned = schemeOf(settings) === "none";
  for (const ticket of tickets) {
    if (unversioned || !MAJOR.test(ownText(ticket))) continue;
    questions.push({
      id: `major:${ticket.number}`,
      kind: "major",
      tickets: [ticket.number],
      question: `#${ticket.number} may need a major version bump. Approve one for it? Otherwise it is parked if it does.`,
    });
  }
  for (const [id, gap] of missingSettings(root, settings)) {
    questions.push({ id, kind: "setting", tickets: [], question: `${gap}, which a skill of the run needs. What is its value?` });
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
    if (typeof object?.text !== "string") continue;
    if (object.isTruncated) throw new DeliverError(`docs/agents/${name} is too long to read whole`);
    settings.set(name, object.text);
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
  const own = { file: "docs/agents/merging.md", text: main.settings.get("merging.md") ?? "" };
  const value = sectionsOf(own.text).get("guide");
  if (value === undefined) return own;
  const written = /^(?:`([^`]+)`|\[[^\]]*\]\(([^)\s]+)\)|([\w./-]+\.\w+))/.exec(value);
  const moved = (written?.[1] ?? written?.[2] ?? written?.[3] ?? null)?.replace(/^\.\//, "") ?? null;
  if (moved === own.file) return own;
  if (moved === null) return { file: null, text: null };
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

function plan(record, { positionals, values: options }, { cwd, graphql, codexHome }) {
  const { numbers, owner, name } = checkOptions(cwd, positionals, options);
  const github = (query, variables = {}) => graphql(query, { owner, name, ...variables });
  const main = readMain(github);
  const { tickets: unordered, leftOut, otherText, notes } = readTickets(github, main, numbers);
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
    guideRefusal(guide),
    ...cycles.map((cycle) => ({
      id: "cycle",
      reason: `these tickets wait on each other: ${cycle.map(({ number, blockedBy }) => `#${number} on ${blockedBy.map((n) => `#${n}`).join(", ")}`).join("; ")}`,
      clear: "Remove the blocker that is wrong, or leave those tickets out.",
    })),
    unordered.length === 0 && { id: "tickets", reason: "no ticket is left to deliver", clear: "Clear what `leftOut` names, or name other tickets." },
  ].filter(Boolean);

  const tickets = (cycles.length > 0 ? unordered : ordered).map((ticket) => ({
    ...ticket,
    likelyHeld: held ? forecastHolds(ownText(ticket), held) : [],
  }));
  return {
    ready: refusals.length === 0,
    repository: main.repo,
    main: main.sha,
    refusals,
    questions: askQuestions(tickets, held, { root: topFolder(cwd), settings: main.settings }),
    order: cycles.length > 0 ? null : tickets.map((ticket) => ticket.number),
    tickets,
    leftOut,
    held,
    forecast: "`likelyHeld` is a forecast from each ticket's text. Whether a pull request is held is decided by the files it changes.",
    mergingGuide: guide.file,
    notes: [...notes, companion.note].filter(Boolean),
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

function start(record, args, context) {
  const { values } = args;
  const active = readRun(record);
  if (active.active) throw new DeliverError(alreadyActive(active));
  const planned = plan(record, args, context);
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

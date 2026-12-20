import assert from "node:assert/strict";
import test from "node:test";

import {
  LandError,
  locateMerge,
  mentionedNumbers,
  parseArgs,
  parseLinkLine,
  parseRules,
  prVerdict,
  releaseVerdict,
  runCommand,
  summarizeChecks,
  tagsAt,
} from "../skills/land/land.mjs";

const REPO = "acme/widgets";
const HEAD = "a".repeat(40);
const MERGE = "b".repeat(40);
const STAMP = "c".repeat(40);
const OTHER = "d".repeat(40);
const BASE = "e".repeat(40);
const TIP = "f".repeat(40);
const REBASED = "1".repeat(40);

function checkRun(name, { status = "COMPLETED", conclusion = "SUCCESS", required = true, runStatus = null } = {}) {
  return {
    typename: "CheckRun",
    name,
    status,
    conclusion: status === "COMPLETED" ? conclusion : null,
    title: null,
    detailsUrl: `https://example.test/${encodeURIComponent(name)}`,
    isRequired: required,
    checkSuite: {
      app: { slug: "github-actions" },
      workflowRun: {
        databaseId: 11,
        event: "pull_request",
        workflow: { name: "CI" },
        checkSuite: { status: runStatus ?? (status === "COMPLETED" ? "COMPLETED" : "IN_PROGRESS") },
      },
    },
  };
}

function pullRequest(overrides = {}) {
  return {
    number: 7,
    title: "Add the widget",
    url: "https://github.com/acme/widgets/pull/7",
    body: "Closes #3\n\nSee #4 for the follow-up.",
    state: "OPEN",
    isDraft: false,
    mergedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    headRefName: "feat/3-widget",
    headRefOid: HEAD,
    baseRefName: "main",
    author: { typename: "User", login: "someone" },
    mergeCommit: null,
    closing: [{ number: 3, state: "OPEN", repo: REPO }],
    contexts: [checkRun("test"), checkRun("lint")],
    ...overrides,
  };
}

const RULES = [
  { type: "deletion" },
  {
    type: "required_status_checks",
    parameters: {
      strict_required_status_checks_policy: true,
      required_status_checks: [{ context: "test" }, { context: "lint" }],
    },
  },
  { type: "pull_request", parameters: { allowed_merge_methods: ["merge", "squash"] } },
  { type: "code_scanning", parameters: { code_scanning_tools: [{ tool: "CodeQL" }] } },
];

// A repository held in memory. Each read takes the next of a list of PR states, so a wait can be
// replayed; the last state repeats.
// `onBase` lists the commits on the base branch, as the compare API answers for them, behind its
// tip `baseTip`; `unknown`, the ones it refuses to compare; `compareFailures`, retryable errors
// the next compare calls throw.
// `issues` maps a number in this repository to an issue's state, or to `{ pr: state }` for a pull
// request; `elsewhere` holds the same for other repositories, by `owner/name`.
function fakeRepo({ prs = [pullRequest()], rules = RULES, issues = { 4: "OPEN" }, elsewhere = {}, alerts = [], runs = [], history, tags = [], workflowRuns = {}, checkRuns = {}, failures = [], prCommits = [], onBase = [BASE], baseTip = null, unknown = [], compareFailures = [] } = {}) {
  const calls = [];
  let prIndex = 0;
  const failCompare = [...compareFailures];
  const failNext = [...failures];
  const fail = () => {
    const next = failNext.shift();
    if (next) {
      const error = new LandError(next.message);
      error.retryable = next.retryable;
      throw error;
    }
  };
  const graphql = (query, variables, options) => {
    calls.push({ kind: "graphql", query, variables, options });
    fail();
    if (query.startsWith("query Pr(")) {
      const pr = prs[Math.min(prIndex, prs.length - 1)];
      prIndex += 1;
      return {
        repository: {
          pullRequest: {
            ...pr,
            closingIssuesReferences: {
              nodes: pr.closing.map((ref) => ({ number: ref.number, state: ref.state, repository: { nameWithOwner: ref.repo } })),
            },
            commits: {
              nodes: [
                {
                  commit: {
                    oid: pr.headRefOid,
                    parents: { nodes: (pr.headParents ?? []).map((oid) => ({ oid })) },
                    statusCheckRollup: { contexts: { nodes: pr.contexts } },
                  },
                },
              ],
            },
          },
        },
      };
    }
    if (query.startsWith("query Issues(")) {
      const repository = {};
      const name = `${variables.owner}/${variables.name}`;
      const known = name === REPO ? issues : (elsewhere[name] ?? {});
      for (const match of query.matchAll(/i(\d+): issueOrPullRequest/g)) {
        const number = Number(match[1]);
        const found = known[number];
        if (!found) repository[`i${number}`] = null;
        else if (found.pr) repository[`i${number}`] = { typename: "PullRequest", number, state: found.pr };
        else repository[`i${number}`] = { typename: "Issue", number, state: found };
      }
      return { repository };
    }
    if (query.startsWith("query Main(")) {
      return {
        repository: {
          defaultBranchRef: { name: "main", target: { history: { nodes: history } } },
          refs: { nodes: tags },
        },
      };
    }
    throw new Error(`unexpected query ${query.slice(0, 30)}`);
  };
  const rest = (endpoint) => {
    calls.push({ kind: "rest", endpoint });
    fail();
    if (endpoint.includes("/rules/branches/")) return rules;
    if (endpoint.includes("/code-scanning/alerts")) return alerts;
    if (/\/pulls\/\d+\/commits/.test(endpoint)) return prCommits;
    const compare = /\/compare\/([^.]+)\.\.\.([0-9a-f]{40})\?per_page=1$/.exec(endpoint);
    if (compare && failCompare.length > 0) {
      const error = new LandError(failCompare.shift());
      error.retryable = true;
      throw error;
    }
    if (compare && unknown.includes(compare[2])) throw new LandError("No common ancestor or unknown commit (HTTP 404)");
    if (compare && compare[2] === baseTip) return { status: "identical" };
    if (compare) return { status: onBase.includes(compare[2]) ? "behind" : "diverged" };
    if (endpoint.includes("/actions/runs?head_sha=")) return { workflow_runs: runs };
    const workflow = /\/actions\/workflows\/([^/]+)\/runs/.exec(endpoint);
    if (workflow) return { workflow_runs: workflowRuns[decodeURIComponent(workflow[1])] ?? [] };
    const check = /\/check-runs\?check_name=([^&]+)/.exec(endpoint);
    if (check) return { check_runs: checkRuns[decodeURIComponent(check[1])] ?? [] };
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
  return { graphql, rest, calls };
}

// A clock that only moves when the script sleeps.
function clock() {
  let time = 0;
  return { now: () => time, sleep: (ms) => (time += ms), elapsed: () => time };
}

function runWith(repo, argv) {
  const time = clock();
  const result = runCommand(argv, { graphql: repo.graphql, rest: repo.rest, sleep: time.sleep, now: time.now });
  return { result, slept: time.elapsed() };
}

const commit = (oid, headline, parent) => ({ oid, messageHeadline: headline, parents: { nodes: parent ? [{ oid: parent }] : [] } });

test("parseArgs reads each command and refuses what does not fit it", () => {
  assert.deepEqual(parseArgs(["pr", "--repo", REPO, "--pr", "#7", "--wait", "300"]).pr, 7);
  assert.equal(parseArgs(["pr", "--repo", REPO, "--pr", "7", "--expect-head", HEAD.toUpperCase()]).expectHead, HEAD);
  assert.deepEqual(parseArgs(["runs", "--repo", REPO, "--sha", MERGE, "--workflow", "deploy.yml", "--check", "Pages"]).checks, ["Pages"]);
  assert.throws(() => parseArgs(["merge", "--repo", REPO]), /expected one of/);
  assert.throws(() => parseArgs(["pr", "--pr", "7"]), /--repo/);
  assert.throws(() => parseArgs(["pr", "--repo", REPO]), /--pr/);
  assert.throws(() => parseArgs(["release", "--repo", REPO, "--sha", "abc1234", "--workflow", "v.yml"]), /full 40-character sha/);
  assert.throws(() => parseArgs(["release", "--repo", REPO, "--sha", MERGE]), /exactly one --workflow/);
  assert.throws(() => parseArgs(["runs", "--repo", REPO, "--sha", MERGE]), /at least one/);
  assert.throws(() => parseArgs(["pr", "--repo", REPO, "--pr", "7", "--wait"]), /needs a value/);
  assert.throws(() => parseArgs(["pr", "--repo", "widgets", "--pr", "7"]), /owner\/name/);
});

test("checks are summarized: failures, pending, stuck, cancelled duplicates and required checks that never ran", () => {
  const summary = summarizeChecks(
    [
      checkRun("test"),
      checkRun("lint", { conclusion: "FAILURE" }),
      checkRun("e2e", { status: "IN_PROGRESS" }),
      checkRun("changelog", { status: "IN_PROGRESS", runStatus: "COMPLETED" }),
      checkRun("build", { conclusion: "CANCELLED" }),
      checkRun("build"),
      checkRun("deploy", { conclusion: "SKIPPED", required: false }),
      { typename: "StatusContext", context: "Pages", state: "PENDING", isRequired: false, description: "Building" },
    ],
    ["test", "lint", "Verify generated agent config"],
  );
  assert.deepEqual(summary.failed, ["lint"]);
  assert.deepEqual(summary.pending, ["e2e", "changelog", "Pages"]);
  assert.deepEqual(summary.stuck, ["changelog"]);
  assert.deepEqual(summary.cancelledDuplicates, ["build"]);
  assert.deepEqual(summary.missingRequired, ["Verify generated agent config"]);
  assert.equal(summary.items.find((check) => check.name === "Pages").kind, "status");
});

test("the branch rules give the required checks, strictness, merge methods and the code scanning gate", () => {
  assert.deepEqual(parseRules(RULES), {
    requiredContexts: ["test", "lint"],
    strict: true,
    mergeMethods: ["merge", "squash"],
    codeScanning: true,
  });
  assert.deepEqual(parseRules([]), { requiredContexts: [], strict: false, mergeMethods: null, codeScanning: false });
});

test("the verdict reads state, head, conflicts, checks and then GitHub's merge state, in that order", () => {
  const none = { failed: [], pending: [], missingRequired: [] };
  const pr = (overrides) => ({ state: "OPEN", isDraft: false, headRefOid: HEAD, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", ...overrides });
  assert.equal(prVerdict(pr({ state: "MERGED" }), none), "merged");
  assert.equal(prVerdict(pr({ state: "CLOSED" }), none), "closed");
  assert.equal(prVerdict(pr({}), none, OTHER), "head-moved");
  assert.equal(prVerdict(pr({ isDraft: true }), none), "draft");
  assert.equal(prVerdict(pr({ mergeStateStatus: "DIRTY" }), { ...none, failed: ["x"] }), "conflicts");
  assert.equal(prVerdict(pr({ mergeStateStatus: "BEHIND" }), { ...none, failed: ["x"], pending: ["y"] }), "failed");
  assert.equal(prVerdict(pr({ mergeStateStatus: "BEHIND" }), { ...none, pending: ["y"], missingRequired: ["z"] }), "pending");
  assert.equal(prVerdict(pr({ mergeStateStatus: "BLOCKED" }), { ...none, missingRequired: ["z"] }), "missing-checks");
  assert.equal(prVerdict(pr({ mergeStateStatus: "BEHIND" }), none), "behind");
  assert.equal(prVerdict(pr({ mergeStateStatus: "BLOCKED" }), none), "blocked");
  assert.equal(prVerdict(pr({ mergeStateStatus: "UNKNOWN" }), none), "pending");
  assert.equal(prVerdict(pr({}), none, HEAD), "ready");
  assert.equal(prVerdict(pr({}), none, null, { catchUp: false, reason: "not a merge" }), "head-moved");
  assert.equal(prVerdict(pr({ state: "MERGED" }), none, null, { catchUp: false, reason: "not a merge" }), "merged");
  assert.equal(prVerdict(pr({}), none, null, { catchUp: true, shape: "merge" }), "ready");
});

test("the link line names what the PR means to close, and other references are mentions", () => {
  const repo = { owner: "acme", name: "widgets" };
  assert.deepEqual(parseLinkLine("\n  Closes #3 and fixes acme/tools#9\nThis also resolves #12", repo).closes, [
    { repo: REPO, number: 3 },
    { repo: "acme/tools", number: 9 },
  ]);
  // One finished issue per line at the top is the link line too; a blank line or other text ends it.
  const stacked = parseLinkLine("Closes #108\r\n  closes #109.\nFixes #5 and part of #6\n\nSupersedes #110. Closes #7\nCloses #8", repo);
  assert.deepEqual(stacked.closes.map((ref) => ref.number), [108, 109, 5]);
  assert.deepEqual(stacked.partOf.map((ref) => ref.number), [6]);
  assert.equal(stacked.text, "Closes #108\ncloses #109.\nFixes #5 and part of #6");
  assert.deepEqual(parseLinkLine("Closes #1\nand then closes #2", repo).closes.map((ref) => ref.number), [1]);
  assert.deepEqual(parseLinkLine("Closes #1\nFixes #2 once the migration lands", repo).closes.map((ref) => ref.number), [1]);
  assert.deepEqual(parseLinkLine("Closes #1\nCloses: #2", repo).closes.map((ref) => ref.number), [1, 2]);
  assert.deepEqual(parseLinkLine("Part of #469.", repo).partOf, [{ repo: REPO, number: 469 }]);
  assert.deepEqual(parseLinkLine("", repo), { text: "", closes: [], partOf: [] });
  assert.deepEqual(mentionedNumbers("Closes #3. Follows #4, not &#39; or a/b#5; #4 again; #6", new Set([3])), [4, 6]);
});

test("pr reports a ready PR with its checks, closing issues and the issues it only mentions", () => {
  const repo = fakeRepo();
  const { result } = runWith(repo, ["pr", "--repo", REPO, "--pr", "7"]);
  assert.equal(result.verdict, "ready");
  assert.equal(result.headSha, HEAD);
  assert.deepEqual(result.closing, [{ repo: REPO, number: 3, state: "OPEN" }]);
  assert.deepEqual(result.unexpectedClosing, []);
  assert.deepEqual(result.mentioned, [{ number: 4, kind: "issue", state: "OPEN" }]);
  assert.equal(result.rules.strict, true);
  assert.equal(result.codeScanningAlerts, undefined);
  const issues = repo.calls.find((call) => call.query?.startsWith("query Issues("));
  assert.deepEqual(issues.options, { allowNotFound: true });
});

test("a closing reference the link line does not name, or names as Part of, is unexpected", () => {
  const partOf = fakeRepo({ prs: [pullRequest({ body: "Part of #3.", closing: [{ number: 3, state: "OPEN", repo: REPO }] })] });
  assert.deepEqual(runWith(partOf, ["pr", "--repo", REPO, "--pr", "7"]).result.unexpectedClosing, [
    { repo: REPO, number: 3, state: "OPEN", kind: "issue" },
  ]);
  const negated = fakeRepo({
    prs: [pullRequest({ body: "Closes #3\n\nThis does not close #22.", closing: [{ number: 3, state: "OPEN", repo: REPO }, { number: 22, state: "OPEN", repo: REPO }] })],
  });
  assert.deepEqual(runWith(negated, ["pr", "--repo", REPO, "--pr", "7"]).result.unexpectedClosing.map((ref) => ref.number), [22]);
  // jwh3times/skills#112: one `Closes` line per finished issue is not a stray keyword.
  const stacked = fakeRepo({
    prs: [pullRequest({ body: "Closes #108\nCloses #109\n\nSupersedes #110.", closing: [{ number: 108, state: "OPEN", repo: REPO }, { number: 109, state: "OPEN", repo: REPO }] })],
  });
  assert.deepEqual(runWith(stacked, ["pr", "--repo", REPO, "--pr", "7"]).result.unexpectedClosing, []);
});

// jwh3times/skills#239: GitHub closes a pull request a closing keyword names, but
// closingIssuesReferences lists only issues.
test("a closing keyword outside the link line that names a pull request is unexpected too", () => {
  const prose = fakeRepo({
    prs: [pullRequest({ body: "Closes #1\n\nOnce this merges, Dependabot should close #2.", closing: [{ number: 1, state: "OPEN", repo: REPO }] })],
    issues: { 2: { pr: "OPEN" } },
  });
  assert.deepEqual(runWith(prose, ["pr", "--repo", REPO, "--pr", "7"]).result.unexpectedClosing, [
    { repo: REPO, number: 2, state: "OPEN", kind: "pr" },
  ]);
  // Each repository's numbers are looked up in that repository, and a PR named twice is one entry.
  const elsewhere = fakeRepo({
    prs: [pullRequest({ body: "Closes #3\n\nThis fixes #2, fixes acme/tools#9, resolves #4, and closes #2.", closing: [{ number: 3, state: "OPEN", repo: REPO }] })],
    issues: { 2: { pr: "MERGED" }, 4: "OPEN" },
    elsewhere: { "acme/tools": { 9: { pr: "OPEN" } } },
  });
  assert.deepEqual(runWith(elsewhere, ["pr", "--repo", REPO, "--pr", "7"]).result.unexpectedClosing, [
    { repo: REPO, number: 2, state: "MERGED", kind: "pr" },
    { repo: "acme/tools", number: 9, state: "OPEN", kind: "pr" },
  ]);
  // A reference GitHub already lists as a closing issue is not looked up again.
  const listed = fakeRepo({
    prs: [pullRequest({ body: "Closes #3\n\nThis does not close #22.", closing: [{ number: 3, state: "OPEN", repo: REPO }, { number: 22, state: "OPEN", repo: REPO }] })],
    issues: {},
  });
  runWith(listed, ["pr", "--repo", REPO, "--pr", "7"]);
  assert.equal(listed.calls.some((call) => call.query?.startsWith("query Issues(")), false);
  // A pull request the link line names is meant, and an issue is GitHub's own list to report.
  const named = fakeRepo({
    prs: [pullRequest({ body: "Closes #2\n\nSee #4.", closing: [] })],
    issues: { 2: { pr: "OPEN" }, 4: "OPEN" },
  });
  assert.deepEqual(runWith(named, ["pr", "--repo", REPO, "--pr", "7"]).result.unexpectedClosing, []);
});

test("a bot's PR skips the mention and closing-keyword lookups, and a Dependabot author is flagged", () => {
  const repo = fakeRepo({
    prs: [pullRequest({ author: { typename: "Bot", login: "dependabot" }, body: "Bumps x.\n\nSee #1314 upstream, which fixes #2.", closing: [] })],
    issues: { 2: { pr: "OPEN" } },
  });
  const { result } = runWith(repo, ["pr", "--repo", REPO, "--pr", "7"]);
  assert.equal(result.dependabot, true);
  assert.deepEqual(result.mentioned, []);
  assert.deepEqual(result.unexpectedClosing, []);
  assert.equal(repo.calls.some((call) => call.query?.startsWith("query Issues(")), false);
});

const DEPENDABOT_PR = { author: { typename: "Bot", login: "dependabot" }, body: "Bumps x.", closing: [] };
const prCommit = (sha, login, parent = null) => ({ sha, author: login ? { login } : null, parents: parent ? [{ sha: parent }] : [] });

test("a Dependabot PR with a commit by anyone else is one Dependabot no longer manages", () => {
  const repo = fakeRepo({
    prs: [pullRequest(DEPENDABOT_PR)],
    prCommits: [prCommit("b1", "dependabot[bot]"), prCommit("c2", "someone")],
  });
  const { result } = runWith(repo, ["pr", "--repo", REPO, "--pr", "7"]);
  assert.equal(result.dependabot, true);
  assert.equal(result.maintainedByDependabot, false);
  assert.deepEqual(result.othersCommitted, ["c2"]);
});

test("only Dependabot's own login counts as Dependabot's commit; an unlinked author does not", () => {
  const repo = fakeRepo({
    prs: [pullRequest(DEPENDABOT_PR)],
    prCommits: [
      prCommit("b1", "dependabot[bot]"),
      prCommit("e4", "dependabot-preview[bot]"),
      prCommit("f5", "not-dependabot"),
      prCommit("d3", null),
    ],
  });
  const { result } = runWith(repo, ["pr", "--repo", REPO, "--pr", "7"]);
  assert.deepEqual(result.othersCommitted, ["e4", "f5", "d3"]);
});

test("a Dependabot PR with only Dependabot's commits is managed by it", () => {
  const repo = fakeRepo({ prs: [pullRequest(DEPENDABOT_PR)], prCommits: [prCommit("b1", "dependabot[bot]")] });
  const { result } = runWith(repo, ["pr", "--repo", REPO, "--pr", "7"]);
  assert.equal(result.maintainedByDependabot, true);
  assert.deepEqual(result.othersCommitted, []);
});

test("a PR Dependabot did not open is not managed by it, and its commits are not read", () => {
  const other = fakeRepo({ prCommits: [prCommit("c2", "someone")] });
  const { result: human } = runWith(other, ["pr", "--repo", REPO, "--pr", "7"]);
  assert.equal(human.dependabot, false);
  assert.equal(human.maintainedByDependabot, false);
  assert.equal("othersCommitted" in human, false);
  assert.equal(other.calls.some((call) => call.endpoint?.includes("/commits")), false);
});

test("a blocked PR with every check green lists its open code scanning alerts", () => {
  const alerts = [{ number: 41, rule: { id: "js/xss", security_severity_level: "high" }, most_recent_instance: { location: { path: "a.js", start_line: 3 } }, html_url: "u" }];
  const repo = fakeRepo({ prs: [pullRequest({ mergeStateStatus: "BLOCKED" })], alerts });
  const { result } = runWith(repo, ["pr", "--repo", REPO, "--pr", "7"]);
  assert.equal(result.verdict, "blocked");
  assert.deepEqual(result.codeScanningAlerts, [{ number: 41, rule: "js/xss", severity: "high", path: "a.js", line: 3, url: "u" }]);
  const endpoint = repo.calls.find((call) => call.endpoint?.includes("code-scanning")).endpoint;
  assert.match(endpoint, /ref=refs%2Fpull%2F7%2Fhead&state=open/);
});

test("waiting polls until the checks finish, and stops at the deadline", () => {
  const pending = pullRequest({ contexts: [checkRun("test", { status: "IN_PROGRESS" }), checkRun("lint")] });
  const repo = fakeRepo({ prs: [pending, pending, pullRequest()] });
  const { result, slept } = runWith(repo, ["pr", "--repo", REPO, "--pr", "7", "--wait", "300"]);
  assert.equal(result.verdict, "ready");
  assert.equal(result.timedOut, false);
  assert.equal(slept, 40_000);

  const stuck = fakeRepo({ prs: [pending] });
  const timedOut = runWith(stuck, ["pr", "--repo", REPO, "--pr", "7", "--wait", "60"]);
  assert.equal(timedOut.result.verdict, "pending");
  assert.equal(timedOut.result.timedOut, true);
  assert.ok(timedOut.slept <= 60_000);

  const once = runWith(fakeRepo({ prs: [pending] }), ["pr", "--repo", REPO, "--pr", "7"]);
  assert.equal(once.slept, 0);
  assert.equal(once.result.timedOut, undefined);
});

test("a required check absent right after a push is waited for, then reported as missing", () => {
  const missing = pullRequest({ contexts: [checkRun("test")], mergeStateStatus: "BLOCKED" });
  const { result, slept } = runWith(fakeRepo({ prs: [missing] }), ["pr", "--repo", REPO, "--pr", "7", "--wait", "600"]);
  assert.equal(result.verdict, "missing-checks");
  assert.deepEqual(result.checks.missingRequired, ["lint"]);
  assert.equal(slept, 120_000);
});

test("a new head stops the wait as head-moved", () => {
  const { result } = runWith(fakeRepo({ prs: [pullRequest({ headRefOid: OTHER })] }), [
    "pr", "--repo", REPO, "--pr", "7", "--expect-head", HEAD, "--wait", "300",
  ]);
  assert.equal(result.verdict, "head-moved");
});

test("--moved-from waits past the old head's behind or conflicts until a new head arrives", () => {
  const behind = pullRequest({ mergeStateStatus: "BEHIND" });
  const conflicting = pullRequest({ mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" });
  const moved = pullRequest({ headRefOid: OTHER, headParents: [HEAD, BASE] });
  const repo = fakeRepo({ prs: [conflicting, behind, moved] });
  const { result, slept } = runWith(repo, ["pr", "--repo", REPO, "--pr", "7", "--moved-from", HEAD, "--wait", "300"]);
  assert.equal(result.headSha, OTHER);
  assert.equal(result.verdict, "ready", "the new head's own verdict");
  assert.equal(result.timedOut, false);
  assert.equal(slept, 40_000);

  const never = runWith(fakeRepo({ prs: [behind] }), ["pr", "--repo", REPO, "--pr", "7", "--moved-from", HEAD, "--wait", "60"]);
  assert.equal(never.result.verdict, "behind");
  assert.equal(never.result.timedOut, true);

  const merged = runWith(fakeRepo({ prs: [pullRequest({ state: "MERGED" })] }), ["pr", "--repo", REPO, "--pr", "7", "--moved-from", HEAD, "--wait", "300"]);
  assert.equal(merged.result.verdict, "merged");
  assert.equal(merged.slept, 0);

  assert.throws(() => parseArgs(["pr", "--repo", REPO, "--pr", "7", "--moved-from", HEAD, "--expect-head", HEAD]), /not both/);
  assert.throws(() => parseArgs(["release", "--repo", REPO, "--sha", MERGE, "--workflow", "v.yml", "--moved-from", HEAD]), /only pr/);
});

const waitMovedFrom = (repo) => runWith(repo, ["pr", "--repo", REPO, "--pr", "7", "--moved-from", HEAD, "--wait", "300"]).result;

test("--moved-from answers head-moved for a new head that is not a merge of the old one", () => {
  // A bot rebuilt its branch on main and force-pushed it during the wait (GuardianTracker#577).
  const result = waitMovedFrom(fakeRepo({ prs: [pullRequest({ headRefOid: OTHER, headParents: [BASE] })] }));
  assert.equal(result.headSha, OTHER);
  assert.equal(result.verdict, "head-moved");
  assert.equal(result.newHead.catchUp, false);
  assert.match(result.newHead.reason, /not a merge/);
});

test("--moved-from answers head-moved for a merge that is not the old head's branch update", () => {
  const wrongFirst = waitMovedFrom(fakeRepo({ prs: [pullRequest({ headRefOid: OTHER, headParents: [STAMP, BASE] })] }));
  assert.equal(wrongFirst.verdict, "head-moved");
  assert.match(wrongFirst.newHead.reason, /first parent/);

  const offBase = waitMovedFrom(fakeRepo({ prs: [pullRequest({ headRefOid: OTHER, headParents: [HEAD, STAMP] })] }));
  assert.equal(offBase.verdict, "head-moved");
  assert.match(offBase.newHead.reason, /not on the base branch/);

  const refused = waitMovedFrom(fakeRepo({ prs: [pullRequest({ headRefOid: OTHER, headParents: [HEAD, STAMP] })], unknown: [STAMP] }));
  assert.equal(refused.verdict, "head-moved");
  assert.match(refused.newHead.reason, /could not be compared .*HTTP 404/);

  const update = waitMovedFrom(fakeRepo({ prs: [pullRequest({ headRefOid: OTHER, headParents: [HEAD, BASE] })] }));
  assert.equal(update.verdict, "ready");
  assert.deepEqual(update.newHead, { catchUp: true, shape: "merge" });

  // `gh pr update-branch` merges the base branch's tip, which the compare API calls identical.
  const tipMerge = pullRequest({ headRefOid: OTHER, headParents: [HEAD, TIP] });
  const tip = waitMovedFrom(fakeRepo({ prs: [tipMerge], onBase: [], baseTip: TIP }));
  assert.equal(tip.verdict, "ready");
  assert.deepEqual(tip.newHead, { catchUp: true, shape: "merge" });

  // A compare GitHub fails to answer is retried on the next poll, not taken as off the branch.
  const retried = waitMovedFrom(fakeRepo({ prs: [tipMerge], onBase: [], baseTip: TIP, compareFailures: ["HTTP 502 Bad Gateway"] }));
  assert.equal(retried.verdict, "ready");
  assert.deepEqual(retried.newHead, { catchUp: true, shape: "merge" });
  assert.match(retried.recoveredFrom, /502/);
});

test("--moved-from takes a Dependabot rebase of a PR Dependabot manages as the catch-up's own", () => {
  const rebased = pullRequest({ ...DEPENDABOT_PR, headRefOid: OTHER, headParents: [BASE] });
  const result = waitMovedFrom(fakeRepo({ prs: [rebased], prCommits: [prCommit(OTHER, "dependabot[bot]", BASE)] }));
  assert.equal(result.verdict, "ready");
  assert.deepEqual(result.newHead, { catchUp: true, shape: "dependabot-rebase" });

  const offBase = waitMovedFrom(fakeRepo({ prs: [rebased], prCommits: [prCommit(OTHER, "dependabot[bot]", STAMP)] }));
  assert.equal(offBase.verdict, "head-moved");
  assert.match(offBase.newHead.reason, /base branch/);

  const pushed = pullRequest({ ...DEPENDABOT_PR, headRefOid: OTHER, headParents: [HEAD] });
  const fix = waitMovedFrom(fakeRepo({ prs: [pushed], prCommits: [prCommit(HEAD, "dependabot[bot]", BASE), prCommit(OTHER, "someone", HEAD)] }));
  assert.equal(fix.verdict, "head-moved");
  assert.equal(fix.newHead.catchUp, false);

  // A rebase of two commits sits on the base branch through its oldest; the newest sits on that.
  const twoCommits = [prCommit(REBASED, "dependabot[bot]", BASE), prCommit(OTHER, "dependabot[bot]", REBASED)];
  const pair = waitMovedFrom(fakeRepo({ prs: [pullRequest({ ...DEPENDABOT_PR, headRefOid: OTHER, headParents: [REBASED] })], prCommits: twoCommits }));
  assert.equal(pair.verdict, "ready");
  assert.deepEqual(pair.newHead, { catchUp: true, shape: "dependabot-rebase" });
});

test("after a merge, a wait polls until GitHub closes the issues the PR closes", () => {
  const open = pullRequest({ state: "MERGED", closing: [{ number: 3, state: "OPEN", repo: REPO }] });
  const closed = pullRequest({ state: "MERGED", closing: [{ number: 3, state: "CLOSED", repo: REPO }] });
  const { result, slept } = runWith(fakeRepo({ prs: [open, closed] }), ["pr", "--repo", REPO, "--pr", "7", "--wait", "60"]);
  assert.equal(result.verdict, "merged");
  assert.deepEqual(result.closing, [{ repo: REPO, number: 3, state: "CLOSED" }]);
  assert.equal(result.timedOut, false);
  assert.equal(slept, 20_000);
});

test("after a merge, an issue GitHub does not close ends the wait after a minute, not at its end", () => {
  const open = pullRequest({ state: "MERGED", closing: [{ number: 3, state: "OPEN", repo: REPO }] });
  const { result, slept } = runWith(fakeRepo({ prs: [open] }), ["pr", "--repo", REPO, "--pr", "7", "--wait", "300"]);
  assert.equal(result.verdict, "merged");
  assert.deepEqual(result.closing, [{ repo: REPO, number: 3, state: "OPEN" }]);
  assert.equal(result.timedOut, false);
  assert.equal(slept, 60_000);
});

test("after a merge, the window, not the wait, ends the poll when each read takes time", () => {
  const time = clock();
  const repo = fakeRepo({ prs: [pullRequest({ state: "MERGED" })] });
  const graphql = (...args) => {
    time.sleep(1_500);
    return repo.graphql(...args);
  };
  const argv = ["pr", "--repo", REPO, "--pr", "7", "--wait", "300"];
  const result = runCommand(argv, { graphql, rest: repo.rest, sleep: time.sleep, now: time.now });
  assert.equal(result.closing[0].state, "OPEN");
  assert.equal(result.timedOut, false);
  assert.ok(result.waitedSeconds >= 60 && result.waitedSeconds < 90, `waited ${result.waitedSeconds}s`);
});

test("after a merge, a wait with every closing issue closed, or none, returns at once", () => {
  for (const closing of [[], [{ number: 3, state: "CLOSED", repo: REPO }]]) {
    const merged = pullRequest({ state: "MERGED", closing });
    const { result, slept } = runWith(fakeRepo({ prs: [merged] }), ["pr", "--repo", REPO, "--pr", "7", "--wait", "300"]);
    assert.equal(result.verdict, "merged");
    assert.equal(result.timedOut, false);
    assert.equal(slept, 0);
  }
});

test("every query asks for __typename as typename, which some consumers' lint requires", () => {
  const repo = fakeRepo({
    prs: [pullRequest({ mergeStateStatus: "BLOCKED" })],
    history: [commit(MERGE, "Merge pull request #7", BASE)],
  });
  runWith(repo, ["pr", "--repo", REPO, "--pr", "7"]);
  runWith(repo, ["release", "--repo", REPO, "--sha", MERGE, "--workflow", "version.yml"]);
  const queries = repo.calls.filter((call) => call.kind === "graphql").map((call) => call.query);
  assert.deepEqual(
    queries.map((query) => query.split("(")[0]),
    ["query Pr", "query Issues", "query Main"],
  );
  for (const query of queries) assert.doesNotMatch(query, /(?<!typename: )__typename/);
});

test("a failed call is retried on the next poll, but only a retryable one, and only twice", () => {
  const recovered = fakeRepo({ failures: [{ message: "TLS handshake timeout", retryable: true }] });
  const { result } = runWith(recovered, ["pr", "--repo", REPO, "--pr", "7", "--wait", "120"]);
  assert.equal(result.verdict, "ready");
  assert.equal(result.recoveredFrom, "TLS handshake timeout");

  const flaky = fakeRepo({ failures: Array(3).fill({ message: "HTTP 502", retryable: true }) });
  assert.throws(() => runWith(flaky, ["pr", "--repo", REPO, "--pr", "7", "--wait", "300"]), /HTTP 502/);

  const fatal = fakeRepo({ failures: [{ message: "Bad credentials", retryable: false }] });
  assert.throws(() => runWith(fatal, ["pr", "--repo", REPO, "--pr", "7", "--wait", "300"]), /Bad credentials/);
});

test("the merge's stamp commits and what landed since are found on the default branch", () => {
  const history = [
    commit(OTHER, "Merge pull request #8", STAMP),
    commit(STAMP, "chore(release): v1.2.3 [skip ci]", MERGE),
    commit(MERGE, "Merge pull request #7", BASE),
    commit(BASE, "older", null),
  ];
  assert.deepEqual(locateMerge(history, MERGE), {
    onMain: true,
    stamps: [{ sha: STAMP, headline: "chore(release): v1.2.3 [skip ci]" }],
    landedSince: [{ sha: OTHER, headline: "Merge pull request #8" }],
  });
  assert.deepEqual(locateMerge(history, HEAD), { onMain: false, stamps: [], landedSince: [] });
  // A release commit that is not on top of the merge is another merge's stamp.
  const elsewhere = [commit(STAMP, "chore(release): v1.2.4 [skip ci]", OTHER), commit(MERGE, "Merge pull request #7", BASE)];
  assert.deepEqual(locateMerge(elsewhere, MERGE).stamps, []);
  assert.deepEqual(
    tagsAt(
      [
        { name: "v1.2.3", target: { typename: "Tag", oid: "t1", target: { oid: MERGE } } },
        { name: "v1.2.2", target: { typename: "Commit", oid: BASE } },
        { name: "light", target: { typename: "Commit", oid: MERGE } },
      ],
      MERGE,
    ),
    ["v1.2.3", "light"],
  );
});

const run_ = (overrides) => ({
  id: 1,
  name: "Version",
  path: ".github/workflows/version.yml",
  event: "push",
  head_sha: MERGE,
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
  created_at: "t",
  html_url: "u",
  ...overrides,
});

test("the release verdict follows the run for the merge's sha and the tag on the merge", () => {
  assert.equal(releaseVerdict([], []), "no-run");
  assert.equal(releaseVerdict([{ status: "in_progress" }], []), "running");
  assert.equal(releaseVerdict([{ status: "completed", conclusion: "failure" }], []), "failed");
  assert.equal(releaseVerdict([{ status: "completed", conclusion: "success" }], []), "untagged");
  assert.equal(releaseVerdict([{ status: "completed", conclusion: "success" }], ["v1"]), "released");
});

test("product release verification ignores unrelated tags on the same merge", () => {
  const verify = (product) => {
    const repo = fakeRepo({
      runs: [run_()],
      history: [commit(MERGE, "Merge pull request #7", BASE)],
      tags: ["alpha/v1.2.3", "v2.1.0", "beta/v1.0.0-rc", "beta/preview", "demo/v1.2.4"].map((name) => ({
        name, target: { typename: "Commit", oid: MERGE },
      })),
    });
    return runWith(repo, [
      "release", "--repo", REPO, "--sha", MERGE, "--workflow", "version.yml", "--product", product,
    ]).result;
  };
  assert.equal(verify("beta").verdict, "untagged");
  assert.deepEqual(verify("alpha").main.tags, ["alpha/v1.2.3"]);
});

test("release finds the workflow's run by the merge sha, ignoring other workflows' runs", () => {
  const repo = fakeRepo({
    runs: [run_(), run_({ id: 2, name: "CI", path: ".github/workflows/ci.yml", status: "in_progress", conclusion: null })],
    history: [commit(STAMP, "chore(release): v1.2.3 [skip ci]", MERGE), commit(MERGE, "Merge pull request #7", BASE)],
    tags: [{ name: "v1.2.3", target: { typename: "Tag", oid: "t1", target: { oid: MERGE } } }],
  });
  const { result } = runWith(repo, ["release", "--repo", REPO, "--sha", MERGE, "--workflow", "version.yml"]);
  assert.equal(result.verdict, "released");
  assert.deepEqual(result.runs.map((r) => r.id), [1]);
  assert.deepEqual(result.main.tags, ["v1.2.3"]);
  assert.equal(result.main.stamps[0].sha, STAMP);
  assert.ok(repo.calls.some((call) => call.endpoint === `repos/acme/widgets/actions/runs?head_sha=${MERGE}&per_page=100`));
});

test("runs matches a workflow_run deploy by the stamp commit it lists, and a deploy check by name", () => {
  const repo = fakeRepo({
    history: [commit(STAMP, "chore(release): v1.2.3 [skip ci]", MERGE), commit(MERGE, "Merge pull request #7", BASE)],
    workflowRuns: {
      "deploy.yml": [
        run_({ id: 5, name: "Deploy", path: ".github/workflows/deploy.yml", event: "workflow_run", head_sha: STAMP, status: "in_progress", conclusion: null }),
        run_({ id: 4, name: "Deploy", path: ".github/workflows/deploy.yml", event: "workflow_run", head_sha: BASE }),
      ],
    },
    checkRuns: { "Cloudflare Pages": [{ id: 9, name: "Cloudflare Pages", head_sha: MERGE, status: "completed", conclusion: "success", output: { title: "Deployed" } }] },
  });
  const { result } = runWith(repo, ["runs", "--repo", REPO, "--sha", MERGE, "--workflow", "deploy.yml", "--check", "Cloudflare Pages"]);
  assert.equal(result.verdict, "running");
  assert.deepEqual(result.watched[0].runs.map((r) => r.id), [5]);
  assert.equal(result.watched[1].state, "success");
  assert.equal(result.watched[1].runs[0].title, "Deployed");
});

test("runs with no run yet waits two minutes for one to start, then reports waiting", () => {
  const repo = fakeRepo({ history: [commit(MERGE, "Merge pull request #7", BASE)], workflowRuns: {} });
  const { result, slept } = runWith(repo, ["runs", "--repo", REPO, "--sha", MERGE, "--workflow", "deploy.yml", "--wait", "600"]);
  assert.equal(result.verdict, "waiting");
  assert.equal(slept, 120_000);
});

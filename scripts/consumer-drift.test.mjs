import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  OWN_SOURCE,
  checkConsumers,
  compareConsumer,
  driftCount,
  fetchConsumer,
  parseInstallCommands,
  parseRoutine,
  renderMarkdown,
  upstreamState,
  versionDate,
} from "./consumer-drift.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const BLOCK = [
  "```bash",
  "npx skills add jwh3times/skills -s ship -s handoff -a codex --copy -y",
  "npx skills add someone/skills#abc123 \\",
  "  -s tdd -s grilling \\",
  "  -a codex --copy -y",
  "node scripts/sync-agents.mjs",
  "```",
].join("\r\n");

const upstream = {
  head: "f00ba47",
  skills: { ship: "tree-ship", handoff: "tree-handoff" },
  scripts: {
    "check-skills.mjs": "blob-cs",
    "check-skills.test.mjs": "blob-cst",
    "stamp-changelog.mjs": "blob-sc",
    "stamp-changelog.test.mjs": "blob-sct",
  },
  snapshots: [{ source: "someone/skills", ref: "abc123", skills: ["tdd", "grilling"] }],
};

const currentConsumer = () => ({
  skills: { ship: "tree-ship", handoff: "tree-handoff", local: "tree-own" },
  scripts: { "check-skills.mjs": "blob-cs", "check-skills.test.mjs": "blob-cst", "other.mjs": "x" },
  lock: {
    skills: {
      tdd: { source: "someone/skills", ref: "abc123" },
      grilling: { source: "someone/skills", ref: "abc123" },
      ship: { source: OWN_SOURCE, commit: "an-older-commit" },
    },
  },
});

test("install commands are parsed across continuations and CRLF", () => {
  const [own, snapshot] = parseInstallCommands(BLOCK);
  assert.deepEqual(own, {
    source: OWN_SOURCE,
    ref: null,
    skills: ["ship", "handoff"],
    args: ["skills", "add", OWN_SOURCE, "-s", "ship", "-s", "handoff", "-a", "codex", "--copy", "-y"],
  });
  assert.equal(snapshot.source, "someone/skills");
  assert.equal(snapshot.ref, "abc123");
  assert.deepEqual(snapshot.skills, ["tdd", "grilling"]);
  assert.equal(snapshot.args.at(-1), "-y");
});

test("the shared block here names this repository's skills and a pinned snapshot", () => {
  const state = upstreamState(repoRoot);
  assert.ok(state.skills["open-pr"], "open-pr has a tree id");
  assert.equal(state.skills.ship, undefined, "the retired ship is not listed");
  assert.ok(Object.values(state.skills).every(Boolean), "every listed skill exists under skills/");
  assert.ok(state.scripts["check-skills.mjs"]);
  assert.ok(state.snapshots.length > 0 && state.snapshots.every((s) => s.ref));
});

test("a consumer matching every id is current, whatever its lock commit says", () => {
  assert.deepEqual(compareConsumer(upstream, currentConsumer()), []);
});

test("a skill or script with another id is stale, and its id is kept", () => {
  const consumer = currentConsumer();
  consumer.skills.ship = "tree-old";
  consumer.scripts["check-skills.test.mjs"] = "blob-old";
  assert.deepEqual(compareConsumer(upstream, consumer), [
    { kind: "skill", name: "ship", state: "stale", have: "tree-old" },
    { kind: "script", name: "check-skills.test.mjs", state: "stale", have: "blob-old" },
  ]);
});

test("a missing skill or always-carried script is reported; an absent optional script is not", () => {
  const consumer = currentConsumer();
  delete consumer.skills.handoff;
  delete consumer.scripts["check-skills.mjs"];
  assert.deepEqual(compareConsumer(upstream, consumer), [
    { kind: "skill", name: "handoff", state: "missing" },
    { kind: "script", name: "check-skills.mjs", state: "missing" },
  ]);
});

test("the guard is always carried, so a consumer without it is behind", () => {
  const withGuard = {
    ...upstream,
    scripts: { ...upstream.scripts, "guard.mjs": "blob-g", "guard.test.mjs": "blob-gt" },
  };
  assert.deepEqual(compareConsumer(withGuard, currentConsumer()), [
    { kind: "script", name: "guard.mjs", state: "missing" },
    { kind: "script", name: "guard.test.mjs", state: "missing" },
  ]);
});

test("a carried optional script is compared", () => {
  const consumer = currentConsumer();
  consumer.scripts["stamp-changelog.mjs"] = "blob-old";
  consumer.scripts["stamp-changelog.test.mjs"] = "blob-sct";
  assert.deepEqual(compareConsumer(upstream, consumer), [
    { kind: "script", name: "stamp-changelog.mjs", state: "stale", have: "blob-old" },
  ]);
});

test("a lock off the pinned snapshot, or no lock, is one snapshot item", () => {
  const consumer = currentConsumer();
  consumer.lock.skills.tdd.ref = "older";
  assert.deepEqual(compareConsumer(upstream, consumer), [
    { kind: "snapshot", name: "someone/skills", state: "stale", count: 1 },
  ]);
  consumer.lock = null;
  assert.deepEqual(compareConsumer(upstream, consumer), [
    { kind: "snapshot", name: "someone/skills", state: "stale", count: 2 },
  ]);
});

// Serves the repository itself with `repoStatus`, and each path under `contents/` from `routes`
// (a body, or a status number); any other path is a 404.
function fakeFetch(routes, { seen = [], repoStatus = 200 } = {}) {
  return async (url, { headers }) => {
    seen.push({ url, headers });
    const { pathname } = new URL(url);
    if (/^\/repos\/[^/]+\/[^/]+$/.test(pathname)) {
      return repoStatus === 200
        ? { status: 200, ok: true, json: async () => ({ full_name: pathname.slice("/repos/".length) }) }
        : { status: repoStatus, ok: false };
    }
    const rel = pathname.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, "");
    const body = routes[rel];
    if (body === undefined) return { status: 404, ok: false };
    if (typeof body === "number") return { status: body, ok: false };
    return {
      status: 200,
      ok: true,
      json: async () => body,
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    };
  };
}

test("fetchConsumer keeps folder trees, file blobs and the raw lock from main", async () => {
  const seen = [];
  const fetchImpl = fakeFetch(
    {
      ".agents/skills": [
        { name: "ship", type: "dir", sha: "t1" },
        { name: "README.md", type: "file", sha: "b0" },
      ],
      scripts: [
        { name: "check-skills.mjs", type: "file", sha: "b1" },
        { name: "lib", type: "dir", sha: "t2" },
      ],
      "skills-lock.json": '{"version":2,"skills":{}}',
    },
    { seen },
  );
  const consumer = await fetchConsumer("o/r", { token: "tok", fetchImpl });
  assert.deepEqual(consumer, {
    skills: { ship: "t1" },
    scripts: { "check-skills.mjs": "b1" },
    lock: { version: 2, skills: {} },
  });
  const contents = seen.filter(({ url }) => url.includes("/contents/"));
  assert.equal(contents.length, 3);
  assert.ok(contents.every(({ url }) => url.endsWith("?ref=main")));
  assert.ok(seen.every(({ headers }) => headers.Authorization === "Bearer tok"));
  assert.match(seen.find(({ url }) => url.includes("skills-lock.json")).headers.Accept, /raw/);
});

test("fetchConsumer treats a 404 on a path in a readable repository as absent, and any other failure as an error", async () => {
  const empty = await fetchConsumer("o/r", { fetchImpl: fakeFetch({}) });
  assert.deepEqual(empty, { skills: {}, scripts: {}, lock: null });
  await assert.rejects(fetchConsumer("o/r", { fetchImpl: fakeFetch({ scripts: 403 }) }), /HTTP 403/);
  await assert.rejects(
    fetchConsumer("o/r", { fetchImpl: fakeFetch({}, { repoStatus: 403 }) }),
    { message: "GET o/r: HTTP 403" },
  );
});

test("fetchConsumer reports a 404 on the repository itself as unreadable, not as missing everything", async () => {
  await assert.rejects(
    fetchConsumer("o/gone", { fetchImpl: fakeFetch({}, { repoStatus: 404 }) }),
    { message: "GET o/gone: repository not found or not readable (HTTP 404)" },
  );
});

const ROUTINE = [
  "```bash",
  'for v in 26 26.4.0 26.14.0; do nvm install "$v" || echo "nvm install $v failed"; done',
  "```",
  "",
  "## Repositories",
  "pinned-new, pinned-v, pinned-major, alias, unpinned, refused, gone, covered.",
  "",
].join("\n");

// A checkout holding what checkConsumers reads: the shared block, the routine's document and the
// consumer list. The caller removes it.
function driftRoot(consumers) {
  const root = mkdtempSync(path.join(tmpdir(), "consumer-drift-"));
  mkdirSync(path.join(root, "settings"));
  mkdirSync(path.join(root, "docs", "routines"), { recursive: true });
  writeFileSync(path.join(root, "settings", "agents-md.md"), BLOCK);
  writeFileSync(path.join(root, "docs", "routines", "dependabot-review.md"), ROUTINE);
  writeFileSync(path.join(root, "consumers.json"), JSON.stringify({ consumers }));
  return root;
}

test("checkConsumers reports each consumer, keeps going past a failure, and lists sync targets", async () => {
  const root = driftRoot([{ repo: "o/behind", sync: true }, { repo: "o/broken" }, { repo: "o/manual" }]);
  try {
    const git = (_root, args) => {
      if (args[1] === "HEAD") return "f00ba47";
      const rel = args[1].slice("HEAD:".length);
      return { "skills/ship": "tree-ship", "skills/handoff": "tree-handoff" }[rel] ?? null;
    };
    const fetchImpl = async (url, options) => {
      if (url.includes("/o/broken/")) return { status: 500, ok: false };
      return fakeFetch({ ".agents/skills": [{ name: "ship", type: "dir", sha: "tree-ship" }] })(url, options);
    };
    const report = await checkConsumers(root, { fetchImpl, git });
    assert.equal(report.head, "f00ba47");
    assert.deepEqual(
      report.results.map((r) => [r.repo, r.error ? "error" : r.items.map((i) => `${i.name}:${i.state}`).join(" ")]),
      [
        ["o/behind", "handoff:missing someone/skills:stale"],
        ["o/broken", "error"],
        ["o/manual", "handoff:missing someone/skills:stale"],
      ],
    );
    assert.deepEqual(report.syncTargets, [{ repo: "o/behind", name: "behind" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the report has a row per consumer behind, the failures, and who is current", () => {
  const markdown = renderMarkdown(
    {
      head: "f00ba47cafe",
      results: [
        { repo: "o/a", sync: true, items: [{ kind: "skill", name: "ship", state: "stale", have: "t" }] },
        { repo: "o/b", sync: false, items: [{ kind: "script", name: "check-docs.mjs", state: "missing" }] },
        { repo: "o/c", sync: false, items: [] },
        { repo: "o/d", sync: false, error: "GET o/d/scripts: HTTP 500" },
      ],
    },
    () => "2026-11-12",
  );
  assert.match(markdown, /at f00ba47\./);
  assert.match(markdown, /\| o\/a \| `ship` \(has the 2026-11-12 version\) \| sync PR \|/);
  assert.match(markdown, /\| o\/b \| `check-docs.mjs` \(missing\) \| by hand \|/);
  assert.match(markdown, /- o\/d: GET o\/d\/scripts: HTTP 500/);
  assert.match(markdown, /Current: o\/c\./);
});

test("the by-hand steps run consumer-sync.mjs in the consumer's checkout, then open-pr, and name the README section that lists its steps", () => {
  const markdown = renderMarkdown({
    head: "f00ba47",
    results: [{ repo: "o/b", sync: false, items: [{ kind: "skill", name: "ship", state: "missing" }] }],
  });
  const byHand = markdown.slice(markdown.indexOf("By hand:")).replace(/\s+/g, " ");
  assert.match(byHand, /`node scripts\/consumer-sync\.mjs <consumer-checkout>`/);
  assert.match(byHand, /`open-pr`/);
  const section = byHand.match(/`README\.md`, under "([^"]+)"/)?.[1];
  assert.ok(section, "the by-hand text names a README.md section");
  const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8").replace(/\r\n/g, "\n");
  const headings = readme.split(/^(?=## )/m);
  const body = headings.find((part) => part.split("\n")[0] === `## ${section}`);
  assert.ok(body, `README.md has a "## ${section}" heading`);
  assert.match(body, /consumer-sync\.mjs/);
});

test("versionDate finds the upstream commit whose copy a consumer still has", () => {
  const root = mkdtempSync(path.join(tmpdir(), "consumer-drift-git-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    mkdirSync(path.join(root, "scripts"));
    const commit = (content, date) => {
      writeFileSync(path.join(root, "scripts", "a.mjs"), content);
      git("add", ".");
      execFileSync("git", ["commit", "-q", "-m", content], {
        cwd: root,
        env: { ...process.env, GIT_COMMITTER_DATE: `${date}T12:00:00Z`, GIT_AUTHOR_DATE: `${date}T12:00:00Z` },
      });
      return git("rev-parse", "HEAD:scripts/a.mjs");
    };
    const first = commit("one\n", "2026-10-01");
    commit("two\n", "2026-11-01");
    assert.equal(versionDate(root, "scripts/a.mjs", first), "2026-10-01");
    assert.equal(versionDate(root, "scripts/a.mjs", "0".repeat(40)), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the routine's document gives the Node versions its setup script installs and the repositories it reviews", () => {
  const routine = parseRoutine(readFileSync(path.join(repoRoot, "docs", "routines", "dependabot-review.md"), "utf8"));
  assert.deepEqual(routine.versions, ["26", "26.4.0", "26.14.0", "26.15.0"]);
  // A repository joining the routine's list joins this one too.
  assert.deepEqual(routine.repos, [
    "holland-vip",
    "caitlyn-holland-vip",
    "magic-agenda",
    "valleys-at-ashebrook-hoa",
    "LeaseBook",
    "apexracers",
    "GuardianTracker",
    "Nearcited",
    "PressGolf",
    "TirelessInvest",
    "speed-of-light",
    "hopover",
    "RaceEngineerOverlays",
    "skills",
  ]);
});

test("a routine document with no setup loop or no Repositories list is an error, never an empty list", () => {
  const loop = "```bash\nfor v in 26 26.4.0; do nvm install \"$v\" || echo failed; done\n```\n";
  const list = "## Repositories\nholland-vip, skills.\n";
  assert.deepEqual(parseRoutine(`${loop}\n${list}`), { versions: ["26", "26.4.0"], repos: ["holland-vip", "skills"] });
  assert.throws(() => parseRoutine(list), /setup script/);
  assert.throws(() => parseRoutine(loop), /Repositories/);
  assert.throws(() => parseRoutine(`${loop}\n## Repositories\n\n## Next\n`), /Repositories/);
});

test("checkConsumers reports each reviewed repository's Node pin missing from the setup script, apart from the consumers", async () => {
  // pinned-new is a current consumer marked for sync whose pin the script lacks: it must stay a
  // consumer with no items and no sync target.
  const root = driftRoot([{ repo: "jwh3times/pinned-new", sync: true }]);
  try {
    const git = (_root, args) => {
      if (args[1] === "HEAD") return "f00ba47";
      return { "HEAD:skills/ship": "tree-ship", "HEAD:skills/handoff": "tree-handoff" }[args[1]] ?? null;
    };
    const current = {
      ".agents/skills": [
        { name: "ship", type: "dir", sha: "tree-ship" },
        { name: "handoff", type: "dir", sha: "tree-handoff" },
      ],
      "skills-lock.json": JSON.stringify(currentConsumer().lock),
    };
    const nvmrc = {
      "pinned-new": "26.15.0\n",
      "pinned-v": "v26.4.0\n",
      "pinned-major": "26\r\n",
      alias: "lts/*\n",
      refused: 403,
      covered: "26.14.0",
    };
    const fetchImpl = async (url, options) => {
      const name = new URL(url).pathname.split("/")[3];
      if (name === "gone") return { status: 404, ok: false };
      const routes = nvmrc[name] === undefined ? {} : { ".nvmrc": nvmrc[name] };
      return fakeFetch(name === "pinned-new" ? { ...current, ...routes } : routes)(url, options);
    };
    const report = await checkConsumers(root, { fetchImpl, git });
    assert.deepEqual(report.nodePins.versions, ["26", "26.4.0", "26.14.0"]);
    assert.deepEqual(report.nodePins.missing, [
      { repo: "jwh3times/pinned-new", pin: "26.15.0" },
      { repo: "jwh3times/alias", pin: "lts/*" },
    ]);
    assert.deepEqual(
      report.nodePins.unreadable.map((u) => u.repo),
      ["jwh3times/refused", "jwh3times/gone"],
    );
    assert.match(report.nodePins.unreadable[0].error, /HTTP 403/);
    assert.match(report.nodePins.unreadable[1].error, /not found or not readable/);
    assert.deepEqual(report.results, [{ repo: "jwh3times/pinned-new", sync: true, items: [] }], "a pin is never a consumer item");
    assert.deepEqual(report.syncTargets, [], "a pin never makes a sync target");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the report names each Node pin the setup script lacks, and how to add it, and says nothing when every pin is covered", () => {
  const current = [{ repo: "o/c", sync: false, items: [] }];
  const markdown = renderMarkdown({
    head: "f00ba47",
    results: current,
    nodePins: {
      versions: ["26", "26.4.0"],
      missing: [{ repo: "o/a", pin: "26.15.0" }],
      unreadable: [{ repo: "o/b", error: "GET o/b/.nvmrc: HTTP 403" }],
    },
  });
  const flat = markdown.replace(/\s+/g, " ");
  assert.match(flat, /- o\/a pins `26\.15\.0`/);
  assert.match(flat, /- o\/b: GET o\/b\/\.nvmrc: HTTP 403/);
  assert.match(flat, /setup script on claude\.ai and in `docs\/routines\/dependabot-review\.md` together/);
  assert.match(flat, /installs 26, 26\.4\.0/);
  const onlyMissing = renderMarkdown({
    head: "f00ba47",
    results: current,
    nodePins: { versions: ["26"], missing: [{ repo: "o/a", pin: "27" }], unreadable: [] },
  });
  assert.match(onlyMissing, /- o\/a pins `27`/, "a missing pin alone shows the section");
  const empty = renderMarkdown({
    head: "f00ba47",
    results: current,
    nodePins: { versions: ["26"], missing: [{ repo: "o/e", pin: "" }], unreadable: [] },
  });
  assert.match(empty, /- o\/e has an empty `\.nvmrc`/);
  assert.doesNotMatch(onlyMissing, /Could not read the `\.nvmrc`/);
  const onlyUnreadable = renderMarkdown({
    head: "f00ba47",
    results: current,
    nodePins: { versions: ["26"], missing: [], unreadable: [{ repo: "o/b", error: "HTTP 403" }] },
  });
  assert.match(onlyUnreadable, /Could not read the `\.nvmrc` of:\n\n- o\/b: HTTP 403/, "an unreadable pin alone shows the section");
  assert.doesNotMatch(onlyUnreadable, /pins `/);
  const covered = renderMarkdown({ head: "f00ba47", results: current, nodePins: { versions: ["26"], missing: [], unreadable: [] } });
  assert.doesNotMatch(covered, /Node pins:|pins `/);
  assert.match(covered.replace(/\s+/g, " "), /setup script installs every Node version its repositories pin/);
});

test("driftCount keeps the drift issue open for a consumer behind or unreadable, and for a Node pin missing or unreadable", () => {
  const clear = { versions: ["26"], missing: [], unreadable: [] };
  const current = { repo: "o/c", sync: false, items: [] };
  assert.equal(driftCount({ results: [current], nodePins: clear }), 0);
  assert.equal(
    driftCount({ results: [current], nodePins: { ...clear, missing: [{ repo: "o/a", pin: "26.15.0" }] } }),
    1,
    "a missing pin alone keeps the issue open",
  );
  assert.equal(
    driftCount({ results: [current], nodePins: { ...clear, unreadable: [{ repo: "o/b", error: "HTTP 403" }] } }),
    1,
    "an unreadable pin is never read as covered",
  );
  assert.equal(
    driftCount({
      results: [current, { repo: "o/d", items: [{ kind: "skill", name: "ship", state: "missing" }] }, { repo: "o/e", error: "HTTP 500" }],
      nodePins: { ...clear, missing: [{ repo: "o/a", pin: "27" }] },
    }),
    3,
  );
});

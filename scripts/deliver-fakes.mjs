// A GitHub held in memory for deliver.test.mjs and deliver-outcomes.test.mjs: issues, pull requests,
// the files under docs/agents on `main`, and the checks on its newest commits. It answers from the
// objects it was given, so a test changes one of them to change what GitHub says next.

export const REPO = "acme/widgets";
export const OWNER = "acme";
export const MAIN = "a".repeat(40);

export const HELD = `# Delivery

## Held paths

- \`^src/pages/\` — how the site looks is the maintainer's call.

## Always held paths

- \`^db/migrations/\` — a merge migrates the production database.
`;

export const TICKET = "## What to build\n\nA widget.\n\n## Acceptance criteria\n\n- [ ] It turns.\n";

// The sentence a merging guide needs before a run may start. Every GitHub here has it unless told not to.
export const GRANT = "A delivery run's grant covers the pull requests it opens.";

// `by`, `editedBy` and `renamedBy` take GONE for a deleted account, which GitHub gives as null.
export const GONE = "(deleted)";
const account = (login) => (login === GONE ? null : { login });

export function comment(body, { by = OWNER, editedBy = null } = {}) {
  return {
    url: "https://github.com/acme/widgets/issues/1#issuecomment-1",
    createdAt: "2026-12-20T00:00:00Z",
    body,
    author: account(by),
    editor: editedBy === null ? null : account(editedBy),
    lastEditedAt: editedBy === null ? null : "2026-12-21T00:00:00Z",
  };
}

const toRef = (ref) => (typeof ref === "number" ? { number: ref, repository: { nameWithOwner: REPO } } : ref);

// A ready ticket the owner wrote, unless the options say otherwise. `blockedBy` and `children` list
// numbers in this repository, whose states come from the issues beside it.
export function issue(number, options = {}) {
  const { body = TICKET, by = OWNER, editedBy = null, renamedBy = null, labels = ["ready-for-agent"], assignees = [] } = options;
  return {
    typename: "Issue",
    number,
    title: options.title ?? `Ticket ${number}`,
    ...comment(body, { by, editedBy }),
    url: `https://github.com/${REPO}/issues/${number}`,
    state: options.state ?? "OPEN",
    labels: { nodes: labels.map((name) => ({ name })) },
    assignees: { nodes: assignees.map((login) => ({ login })) },
    renames: { nodes: renamedBy === null ? [] : [{ actor: account(renamedBy) }] },
    subIssues: { nodes: (options.children ?? []).map(toRef) },
    blockedBy: { nodes: (options.blockedBy ?? []).map(toRef) },
    closedByPullRequestsReferences: { nodes: (options.closedBy ?? []).map((pr) => (typeof pr === "number" ? { number: pr, state: "OPEN" } : pr)) },
    comments: options.comments ?? [],
  };
}

export const check = (name, conclusion = "SUCCESS") => ({
  typename: "CheckRun",
  name,
  status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  conclusion,
});

export const commit = (messageHeadline, checks, oid = MAIN) => ({
  oid,
  messageHeadline,
  statusCheckRollup: checks.length === 0 ? null : { state: "SUCCESS", contexts: { totalCount: checks.length, nodes: checks } },
});

export const headOf = (number) => String(number).padStart(40, "b");

// An open pull request the owner opened from this repository to `main`, unless the options say
// otherwise. `files` lists what it changes, by path, or as `[old, new]` for a renamed file.
export const pull = (number, options = {}) => ({
  number,
  url: `https://github.com/${REPO}/pull/${number}`,
  state: "OPEN",
  isCrossRepository: false,
  baseRefName: "main",
  headRefName: "topic",
  body: "",
  mergeCommit: null,
  author: { login: OWNER },
  headRefOid: headOf(number),
  changedFiles: (options.files ?? []).length,
  ...options,
});

// `files` holds the files on `main` by name, null for one that is absent; `truncated` names those
// GitHub cuts short. `parents` holds the parents of a commit by its sha, null for one GitHub fails
// to read, and `onMain` how `main` compares with a commit by its sha, "diverged" for any other.
export function fakeGitHub({
  issues = [],
  pulls = [],
  files = { "delivery.md": HELD },
  commits = [commit("Merge pull request #1", [check("test")])],
  viewer = OWNER,
  commentsPerPage = 100,
  pullsPerPage = 100,
  truncated = [],
  parents = {},
  onMain = {},
} = {}) {
  const present = () => Object.entries({ "merging.md": `# Merging\n\n${GRANT}\n`, ...files }).filter(([, text]) => text !== null);
  const byNumber = new Map(issues.map((entry) => [entry.number, entry]));
  const page = (entry, from = 0) => ({
    pageInfo: { hasNextPage: from + commentsPerPage < entry.comments.length, endCursor: String(from + commentsPerPage) },
    nodes: entry.comments.slice(from, from + commentsPerPage),
  });
  const withState = ({ nodes }) => ({ nodes: nodes.map((ref) => ({ state: byNumber.get(ref.number)?.state ?? "OPEN", ...ref })) });
  const blob = ([name, text]) => ({ text, isTruncated: truncated.includes(name) });
  // Only the fields the query asks for, as GitHub answers.
  const asked = (node, query) => Object.fromEntries(Object.entries(node).filter(([field]) => new RegExp(`\\b${field}\\b`).test(query)));
  const answers = {
    Main: () => ({
      viewer: { login: viewer },
      repository: {
        nameWithOwner: REPO,
        owner: { login: OWNER },
        defaultBranchRef: {
          name: "main",
          target: {
            oid: commits[0].oid,
            settings: { object: { entries: present().filter(([name]) => !name.includes("/")).map((file) => ({ name: file[0], object: blob(file) })) } },
            history: { nodes: commits },
          },
        },
      },
    }),
    File: ({ expression }) => {
      // Only the commit that was planned from has the files.
      const file = present().find(([name]) => expression === `${commits[0].oid}:${name}`);
      return { repository: { object: file ? blob(file) : null } };
    },
    Pulls: ({ after }) => {
      const from = Number(after ?? 0);
      const open = pulls.map((entry) => pull(entry.number, entry)).filter((entry) => entry.state === "OPEN");
      const nodes = open.slice(from, from + pullsPerPage);
      const pageInfo = { hasNextPage: from + pullsPerPage < open.length, endCursor: String(from + pullsPerPage) };
      return { repository: { pullRequests: { pageInfo, nodes } } };
    },
    // Newest first, whatever their state.
    Recent: ({ after }, query) => {
      const from = Number(after ?? 0);
      const all = pulls.map((entry) => asked(pull(entry.number, entry), query)).sort((a, b) => b.number - a.number);
      const pageInfo = { hasNextPage: from + pullsPerPage < all.length, endCursor: String(from + pullsPerPage) };
      return { repository: { pullRequests: { pageInfo, nodes: all.slice(from, from + pullsPerPage) } } };
    },
    Newest: () => ({ repository: { pullRequests: { nodes: pulls.map(({ number }) => ({ number })).sort((a, b) => b.number - a.number).slice(0, 1) } } }),
    Pull: ({ number }, query) => {
      const found = pulls.find((entry) => entry.number === number);
      const asker = /^\s*viewer \{ login \}/m.test(query) ? { viewer: { login: viewer } } : {};
      if (!found) return { ...asker, repository: { defaultBranchRef: { name: "main" }, pullRequest: null } };
      const answer = asked(pull(number, found), query);
      if (answer.mergeCommit && !/parents \{ totalCount \}/.test(query)) answer.mergeCommit = { oid: answer.mergeCommit.oid };
      return { ...asker, repository: { defaultBranchRef: { name: "main" }, pullRequest: answer } };
    },
    Issues: (_, query) => ({
      repository: Object.fromEntries(
        [...query.matchAll(/i(\d+): issueOrPullRequest/g)].map(([, number]) => {
          const entry = byNumber.get(Number(number));
          if (!entry || entry.typename !== "Issue") return [`i${number}`, entry ?? null];
          return [`i${number}`, { ...entry, comments: page(entry), subIssues: withState(entry.subIssues), blockedBy: withState(entry.blockedBy) }];
        }),
      ),
    }),
    Comments: ({ number, after }) => ({ repository: { issue: { comments: page(byNumber.get(number), Number(after)) } } }),
  };
  const graphql = (query, variables) => {
    if (`${variables.owner}/${variables.name}` !== REPO) throw new Error(`no repository ${variables.owner}/${variables.name}`);
    return answers[/^query (\w+)/.exec(query)[1]](variables, query);
  };
  // What REST gives: a commit's parents, whether `main` holds a commit, and a pull request's files, a page
  // at a time, a renamed one with both paths, and no more than 3000.
  graphql.rest = (endpoint) => {
    const [, oid] = new RegExp(`^repos/${REPO}/git/commits/(\\w+)$`).exec(endpoint) ?? [];
    if (oid) {
      if (parents[oid] === null) throw new Error("Not Found");
      return { sha: oid, parents: (parents[oid] ?? [headOf(1)]).map((sha) => ({ sha })) };
    }
    const [, compared] = new RegExp(`^repos/${REPO}/compare/main\\.\\.\\.(\\w+)\\?per_page=1$`).exec(endpoint) ?? [];
    if (compared) return { status: onMain[compared] ?? "diverged" };
    const [, number, size, at] = new RegExp(`^repos/${REPO}/pulls/(\\d+)/files\\?per_page=(\\d+)&page=(\\d+)$`).exec(endpoint);
    const files = pulls.find((entry) => entry.number === Number(number)).files ?? [];
    if (at * size > 3000) throw new Error(`no page ${at}`);
    return files
      .slice((at - 1) * size, at * size)
      .map((file) => (Array.isArray(file) ? { status: "renamed", previous_filename: file[0], filename: file[1] } : { status: "modified", filename: file }));
  };
  return graphql;
}

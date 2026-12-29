<img src="docs/assets/icon.svg" width="72" height="72" alt="">

# skills

Agent skills shared across jwh3times repositories, for Claude Code and Codex. Each skill's body is
identical in every repository; what is specific to a repository lives in that repository's
`docs/agents/` settings files, which each skill that needs them proposes and writes on its first
run.

| Skill | Does |
| --- | --- |
| `end-session` | Closes out a session: memory, issues and the board, human follow-ups, docs, workspace. |
| `handoff` | Hands the session to the next one, on either machine, through the Handoffs folder, then runs `end-session`. |
| `lets-go` | Resumes the active handoff, on whichever machine runs it. Needs `handoff` installed beside it. |
| `open-pr` | Takes a finished branch to an open PR: release level, docs, changelog, human follow-ups, fast checks. |
| `land` | Merges a PR the user names: catches it up, waits for its checks on the current head, explains a blocked merge, then confirms the release tag, the deploys, and the closed issues' board status. Needs `ci-triage` installed beside it. |
| `dependabot` | Reviews the open Dependabot PRs: reads CI first, reproduces the lockfile install, reads the release notes of every major, and posts an evidence-based verdict; then, on the user's word, pushes a known fix and hands the PRs the user names to `land`. Never merges on its own. Needs `land` and `ci-triage` installed beside it. |
| `docs-updater` | Finds where the docs and the code disagree and fixes the docs, or reports it in `check` mode. `open-pr` and `end-session` run it, so install it beside them. |
| `what-next` | Ranks the open work across the trackers and the board, puts an active handoff and overdue deadlines first, and recommends what to pick up next. Read-only. Needs `handoff` installed beside it. |
| `test-prover` | Proves a change's new tests in a scratch worktree: each runs on its own and matches a test, goes red with the fix reverted, and catches each changed guard being broken. Runs in a subagent of its own; `open-pr` runs it when a branch adds tests. |
| `ci-triage` | Reads a red check, read-only: the failing step, the log's first error, the repository's known reds and `main`'s runs, and classes it known red, runner/infra, likely flake, real failure or unknown. Runs in a subagent of its own; `land` and `dependabot` run it. Reads `land`'s `land.mjs` for the required checks when `land` is installed beside it. |
| `records-audit` | Audits the board, the trackers, the follow-up wiki and the changelog against each other, read-only, and names the fix for each finding; run it weekly. |
| `deliver` | Takes a planned batch of ready tickets to landed pull requests without stopping for the user, one at a time: `/deliver <spec or tickets>`, and `/deliver resume` after an interruption. Only the user can start it. Not in the install command yet; see [Unattended delivery](#unattended-delivery). |
| `tldr` | Catches the user up in about ten lines: what the session did and why, what waits on them, and the next step, checked against the live state of its branches, PRs and issues. Read-only. |

## Install, and later update

```bash
npx skills add jwh3times/skills -s end-session -s handoff -s lets-go -s open-pr -s land -s dependabot -s docs-updater -s what-next -s test-prover -s ci-triage -s records-audit -s tldr -a codex --copy -y
node scripts/sync-agents.mjs   # mirror .agents/skills/ into .claude/skills/, write the AGENTS.md blocks
```

Re-running the same command is the update. Never run `npx skills update`; see
[docs/design.md](docs/design.md) for why, and for the architecture.

`open-pr` brings text every repository's `AGENTS.md` shares, and `sync-agents.mjs` fails until
`AGENTS.md` carries the marker lines of each block, or the `AGENTS.md blocks` setting leaves that
block out: see [settings/agents-md.md](settings/agents-md.md). Its `shared-skills` block also holds a
second install command, for the `mattpocock/skills` snapshot every repository runs, pinned by commit;
`check-skills.mjs` fails until both have run.

### Unattended delivery

`deliver` is written but not in the install command: it joins once a full delivery run has been proven
in both harnesses. That is done in Claude Code (#270), and not yet in Codex (#271). Installing it
starts nothing. A repository takes part only after its maintainer has done all of this on `main`:

1. Written both lists of held paths in `docs/agents/delivery.md`, database migrations among those
   always held: [settings/delivery.md](settings/delivery.md) says what belongs there. `none` is an
   answer, and has to be written.
2. Put the sentence that file quotes into the merging guide, beside any rule that leaves merges to
   the maintainer.
3. Installed `open-pr`, `land`, `docs-updater`, `test-prover` and `ci-triage` beside it, with
   `implement`, `code-review` and `diagnosing-bugs` from `mattpocock/skills`, and `guard.mjs`
   registered as a hook.

`/deliver` checks the first two and that the guard is on, says what is missing, and refuses to start
until it is there. Everything else in the development flow stays as it is: without `/deliver`, the
user still starts every phase and approves every merge.

### Scripts

The CLI installs only skills. The settings' defaults also call scripts, which a repository copies
from `scripts/` here, each with its test:

| Script | Copied by | Does |
| --- | --- | --- |
| `sync-agents.mjs`, `lint-agent-neutrality.mjs` | every repository | Mirror the skills for Claude Code and write the shared `AGENTS.md` blocks, and lint the skills for tool neutrality. |
| `check-docs.mjs` | every repository | Checks local links, and that the `Doc map` matches the documents. |
| `check-skills.mjs` | every repository | Fails when an installed skill differs from `skills-lock.json`, or the lock from the shared install commands. |
| `guard.mjs` | every repository | Guards shell commands and file edits in Claude Code and Codex. `sync-agents.mjs` registers it in `.claude/settings.json` and `.codex/hooks.json`. In Codex, review and trust the entry in `/hooks` on installation and when the entry changes. Codex skips untrusted hooks and lets `ask` through. In the session running `/deliver` and its subagents, the guard turns `ask` into `deny`. See [guard settings](settings/guard.md). |
| `sync-main.mjs` | a repository with a private companion | Fast-forwards the checkout and the companion to `origin/main`, both or neither. |
| `next-version.mjs`, `check-changelog.mjs` | a repository with a changelog | Predict the next version and verify the proposed changelog changes. |
| `stamp-changelog.mjs` | a repository with `Scheme: stamp-on-tag`, beside the two above | The tag workflow writes a dated section for each release and tags its merge commit. |

For independently released products, all three release scripts accept `--product <slug>`.
See [the product release procedure](settings/releases.md#product-scoped-stamp-on-tag) for
fragment checks, the first release baseline and tag names.

To update another repository's checkout in one step, run `node scripts/consumer-sync.mjs <checkout>`
from a clone of this repository. It first removes each skill this repository retired where the
checkout's lock still holds it from here, and moves each settings file renamed with one unless the
new file exists (Decision 15 in `docs/design.md`). Then it re-runs the install commands there,
copies each script above that every repository carries and each other one the checkout already
has, and runs its `sync-agents.mjs`. It commits nothing.

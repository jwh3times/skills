# skills

Source for the agent skills published as `jwh3times/skills` and installed into the consumer
repositories under `~/dev/`: apexracers, caitlyn-holland-vip, causet, guardiantracker, holland-vip,
hopover, leasebook, magic-agenda, Nearcited, PressGolf, RaceEngineerOverlays, speed-of-light,
TirelessInvest, valleys-at-ashebrook-hoa. A new consumer joins this list, `consumers.json` and the
Status line of `docs/design.md`. One with Dependabot (`.github/dependabot.yml`) also joins the
Repositories list in `docs/routines/dependabot-review.md` and, on claude.ai, the live routine's
prompt and sources; this repository is on that list too, for its GitHub Actions. When the new
consumer's `.nvmrc` pins a Node version missing from the routine's cloud environment setup script,
that version joins the script's list, on claude.ai and in `docs/routines/dependabot-review.md`.
An existing repository's moved pin shows up on the `consumer-drift` issue, which
`scripts/consumer-drift.mjs` keeps. `docs/design.md` is the architecture; read it before changing
how a skill is structured, configured, or installed.

## Development flow

<!-- shared:development-flow -->

The flow skills are this repository's binding process for changing code. Read
`.agents/skills/open-pr/settings/dev-flow.md` (the routing, exemptions and issue linking) and
`docs/agents/dev-flow.md` (what this repository adds) before the first edit of a change, and
whenever no ready issue exists. `/ask-matt` maps the flow itself.

- **The gate.** Every code edit starts from a ready issue: an open `ready-for-agent` issue whose
  body is a `/to-spec` spec, a `/to-tickets` ticket or a Filing drift record (labelled
  `documentation`, with `## What's wrong`, `## What's needed` and `## Done when`), or that carries a
  `/triage` brief, or a `bug` issue worked through `/diagnosing-bugs`, which needs the number and
  no spec. With none, stop before the first edit and route the user. Reading code, running tests
  and answering questions need no issue.
- **Private work.** A ready issue in the private tracker counts. Its number stays out of the branch,
  the PR, commits and public issues, and it is closed by hand after the merge.
- **The human starts every phase.** `/wayfinder`, `/grill-with-docs`, `/to-spec`, `/to-tickets`,
  `/implement` and `/triage` stay user-invoked. At a phase boundary, name the next command, say in
  one line why, and wait. Inside a phase, use `/tdd`, `/code-review`, `/diagnosing-bugs`,
  `/domain-modeling`, `/codebase-design`, `/prototype` and `/research` whenever they fit. One
  exception, where `/deliver` is installed: a user who types it starts a delivery run, which takes
  the tickets on its list, and only those, from `/implement` to `/land` without stopping. No agent
  starts one.
- **Exempt from the gate:** dependency bumps, changes touching only docs and agent config, release
  prep, and an explicit user waiver recorded in the PR body as `Flow waived by the user: <reason>`.
- **Linking.** Branches are `<type>/<issue#>-<slug>`; the PR body opens with `Closes #N` or
  `Part of #N`.
- **The flow ends at `/open-pr`.** `/implement` stops at a commit; `/open-pr` refreshes the docs,
  writes the changelog and the PR body, and opens the PR (Claude Code's built-in `/ship` is a
  different command, outside this flow). When the user says to merge it, `/land` merges it
  and confirms its release. `/dependabot` reviews the open Dependabot PRs and hands the ones the
  user names to `/land`; nothing merges a Dependabot PR on its own. `/ask-matt` also routes to
  `/pr`, `/retro` and `/implement-spec`, which are not installed here.
- **Tests are proven, reds are read.** Before `/implement` commits a change that adds or changes
  tests, and in `/code-review`, run `/test-prover`: in a scratch worktree it reverts the fix and
  breaks its guards, and every new test must go red. `/open-pr` runs it too. `/land` and
  `/dependabot` read a red check with `/ci-triage`, which never re-runs anything.
  `/records-audit` checks the board, the trackers, the follow-up wiki and the changelog against
  each other; run it weekly, and `/what-next` says when it is due.
- **`/handoff` is the shared skill.** It parks the session for the next one, on either machine or
  harness, closes it out with `/end-session`, and `/lets-go` resumes it. It does not write the
  portable file `/ask-matt` describes, so a `/prototype` detour stays in the session or uses a
  branch.
- **A wizard is not the record.** A step only a human can take follows the `## Procedure` in
  `.agents/skills/open-pr/settings/human-follow-up.md`, whose instructions stand without the script.
- **Research goes where it is safe to keep.** `/research` findings that would expose private
  material go to the private companion, where there is one, never to an ignored folder with no
  repository behind it. Details of an unpublished vulnerability are a draft advisory, never a
  research file.

<!-- /shared:development-flow -->

## Skill bodies

- A skill body is identical in every repository it lands in, so re-running the install delivers
  fixes everywhere. Repo-specific behavior is read at run time from that repository's
  `docs/agents/<topic>.md` settings files; machine-specific behavior from the machine config. When
  a skill needs a fact about its repository, add a setting and teach the skill's first-run step to
  propose it.
- Bodies run under both Claude Code and Codex: tool-neutral wording, and paths written as plain
  repo-root-relative text (`docs/agents/open-pr.md`). Installed copies are mirrored into
  `.claude/skills/`, where relative Markdown links break.
- Shell snippets in a `SKILL.md` use named variables (`"$branch"`, `${1:-default}`). Claude Code
  replaces a bare `$0`–`$9` in a loaded `SKILL.md` with the invocation's argument words
  (apexracers#451).

## Layout

- `skills/<name>/` is what installs. Its `settings/` folder is generated from the catalog in
  `settings/` (topics named under `metadata: settings:` in the skill's frontmatter): edit
  `settings/`, then `npm run build`. `settings/agents-md.md` is the shared text
  `scripts/sync-agents.mjs` writes into consumers' `AGENTS.md`. This repository takes its
  `development-flow` block, under "Development flow" above, and not `shared-skills`, which speaks to
  a repository that installs these skills rather than their source.
- This repository installs its own skills: `.agents/skills/` holds copies of `skills/`, and
  `.claude/skills/` mirrors those. Edit only `skills/`; `npm run build` refreshes both. Its own
  settings are in `docs/agents/`. A new skill is installed once, with
  `npx skills@1.7.4 add ./ -s <name> -a codex --copy -y`, before `npm run build` picks it up. Once
  the `shared-skills` block lists it, `npm run check` fails until `skills/<name>` is committed:
  `scripts/consumer-drift.test.mjs` checks each listed skill, which `consumer-drift.mjs` reads
  from `HEAD`, not from the index.
- Installing `deliver` leaves a repository opted out until its maintainer writes both held-path
  lists and allows delivery runs in the merging guide on `main` (see `settings/delivery.md`).
- It also installs the `mattpocock/skills` snapshot its consumers do, so the flow's routes
  (`/diagnosing-bugs`, `/triage`, `/implement`) work here too. They are never edited here. Moving
  the snapshot is the `mattpocock/skills` command in `settings/agents-md.md`'s `shared-skills`
  block, run here as well, then `npm run build`.
- `scripts/sync-agents.mjs`, `lint-agent-neutrality.mjs`, `sync-main.mjs`, `next-version.mjs`,
  `check-changelog.mjs`, `stamp-changelog.mjs`, `check-docs.mjs`, `check-skills.mjs` and
  `guard.mjs` are the canonical copies of the scripts the consumer repositories carry, each with
  its test. Fix them here first; consumers take the new copy. A new one also joins the lists at
  the top of `scripts/consumer-drift.mjs`, which the drift report and `consumer-sync.mjs` read.
  The other scripts (`build-settings`, `self-install`, `consumer-drift`, `consumer-sync`) run only
  here.
- `scripts/sync-agents.mjs` registers `scripts/guard.mjs` in `.claude/settings.json` and
  `.codex/hooks.json` (Decisions 13 and 18 in `docs/design.md`). It preserves other hooks and
  formats changed files at the repository's width. In Codex, review and trust the entry in
  `/hooks` when it first appears or changes. Codex skips untrusted hooks and lets `ask` through.
  The guard denies edits to generated and installed skills. Edit `skills/` and run `npm run build`.
  `scripts/guard.test.mjs` includes the captured Codex calls so consumers can run the same tests.
- `settings/agents-md.md` also holds the `mattpocock/skills` snapshot every consumer installs: its
  commit and skill list are in the `shared-skills` block's install command.
- A skill's helper script (`skills/handoff/handoff-map.mjs`, `skills/end-session/board.mjs`,
  `skills/land/land.mjs`, `skills/dependabot/dependabot.mjs`, `skills/test-prover/mutate.mjs`,
  `skills/deliver/deliver.mjs`)
  lives in its skill's folder and installs with it, unlike the scripts above; its test sits in
  `scripts/` so the test does not install (`deliver.test.mjs` and
  `deliver-outcomes.test.mjs`, with their fake GitHub, `deliver-fakes.mjs`; the second also checks
  that the events, reasons and values in the skill's text are the script's own). A skill that runs
  another skill's helper names it under `metadata: helpers:` (`end-session/board.mjs`), and
  `npm run build` writes it a copy in its own folder. Edit only the source, `skills/end-session/board.mjs`; the copies are generated,
  and `npm run check` fails when one drifts, when a skill calls another skill's copy, or when a
  skill's body or a settings copy it installs calls, by its path, a helper some skill names that
  this skill neither owns nor names. So a settings topic writes a helper's path
  (`.agents/skills/<skill>/board.mjs`) only when every skill that installs it carries the helper.
  Any other topic refers to the command in a topic that does: **Filing drift** in
  `settings/issue-tracker.md` refers to the board command in `settings/human-follow-up.md`.
  Three skills call a helper in its own skill's folder without naming it. `lets-go`
  needs `handoff` installed beside it for `handoff-map.mjs`. `what-next` only reads
  through `handoff-map.mjs` and `deliver.mjs` and says what to do where one is missing.
  `ci-triage` asks `land.mjs` which checks are required and continues if it gets no answer.
- `test-prover` and `ci-triage` run in a forked subagent (`context: fork` in their frontmatter),
  and every forked skill and agent file takes `model: inherit`, never a pinned model (Decision 14
  in `docs/design.md`). A session that launches a subagent passes no model override either: the
  subagent runs on the model that launched it. Their bodies still say what to do where the harness
  cannot fork (Codex): follow them inline.
- A skill derived from someone else's keeps their license notice inside its own folder (as
  `skills/handoff/LICENSE`), since the folder installs without the rest of this repository.
- `npm run check` (CI runs it) must pass before a commit. CI also runs
  `git diff --check "$(git mktree </dev/null)" HEAD`, the whitespace rule the strictest consumer
  enforces on every file it copies from here, so no trailing space or blank line at a file's end.
- The `main` ruleset requires every `.github/workflows/check.yml` job by its check name (Linux on
  Node 22 and 26, Windows on Node 26, and Whitespace), with the branch up to date, CodeQL code
  scanning, code quality (its `code_quality` rule), and every review thread resolved, Copilot's
  included. Renaming a job or changing the matrix there needs the ruleset's required checks
  changed when it merges, not before (`docs/consumer-traps.md`), or every pull request waits on a
  check that never reports. It has no bypass actor, and a pull request from a fork is never merged:
  CodeQL never scans one, and an outside fix is redone on the owner's branch (Decision 17 in
  `docs/design.md`).
  Every action is pinned to a full commit SHA, which the repository's Actions settings require,
  and Dependabot moves the pins.

## Consumer repositories

Read-only sources: ask before editing any repository other than this one. Read each skill from
`~/dev/<repo>/.agents/skills/` (authored); `.claude/skills/` there is a generated mirror.
apexracers is the most maintained baseline.

Every merge here leaves the consumers behind until each takes it. The Consumers workflow
(`.github/workflows/consumers.yml`) runs `scripts/consumer-drift.mjs` after each push to `main` and
daily, and keeps the open `consumer-drift` issue listing who is behind on what, and any Node pin
the Dependabot review's setup script lacks (which no sync pull request fixes). For a consumer
marked `sync: true` in `consumers.json` (those on `Scheme: stamp-on-tag`), it also runs
`scripts/consumer-sync.mjs` there and opens a `chore/take-skills` pull request through the release
GitHub App. The others are refreshed by hand the same way: `node scripts/consumer-sync.mjs
<consumer-checkout>`, then run `open-pr` on that branch. To see the report locally, run
`GH_TOKEN="$(gh auth token)" node scripts/consumer-drift.mjs`: it authenticates only from
`GH_TOKEN` or `GITHUB_TOKEN`. Without either its calls are anonymous, and GitHub's 60 an hour run
out partway through one run, so every repository after that point comes back `HTTP 403`.

## Publishing

- Ask before creating any GitHub repository or pushing.
- This repository is public. Describe the consumers' private companion repositories and project
  boards by role, never by name or number: several consumers deliberately keep those out of public
  files.
- Settle the `skills` CLI questions under "Unverified" in `docs/design.md` by running the CLI in a
  scratch directory, and record the result there.

## Decisions

Bring a recommendation for each decision; ask before anything load-bearing.

## On the Fedora machine

- `grep` is `ugrep`; lookahead needs `-P`.
- No Proton Drive sync client: handoffs go through the `proton-drive` CLI with
  `HANDOFFS_DIR=~/dev/handoffs`.

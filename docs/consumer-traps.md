# Traps across the consumers

Facts learned in this repository or while rolling the shared skills and scripts out to the
consumer repositories. They hold for more than one consumer, so none of them belongs in a single
repository's `docs/agents/`. A trap that turns out to belong to one repository moves there.

## Setting up a consumer

Found bootstrapping hopover (2026-11-24) unless an entry says otherwise; each is GitHub's
behavior, so it holds for every new consumer.

- **CodeQL default setup accepts only languages on the default branch.** Enabling a language
  that is still only on the bootstrap branch, such as `actions` before the first workflow merges
  or `javascript-typescript` before `scripts/*.mjs` does, fails with HTTP 422, "One or more
  languages you selected are not present in the repository". Enable what `main` has, then add the
  rest after the bootstrap merges, from the settings page in a consumer with Rust (next entry).
  GitHub's language statistics can lag that merge by an hour or more, and the 422 lasts until
  `gh api repos/<owner>/<repo>/languages` lists the language.
- **CodeQL default setup's REST API has no `rust`.** Found bootstrapping RaceEngineerOverlays
  (2026-11-25 and 2026-11-26). An explicit `languages` list containing `rust`, sent to
  `PATCH repos/<owner>/<repo>/code-scanning/default-setup`, fails with HTTP 422, "`rust` is not a
  possible value. Must be one of the following: actions, c-cpp, csharp, go, java-kotlin,
  javascript-typescript, python, ruby, swift", although a configured setup reads `rust` back
  among its languages.
  - **First configuration:** leave `languages` out
    (`{"state":"configured","query_suite":"default"}`), which configures every detected language,
    Rust included. Default setup later added `actions` by itself, once the workflows reached
    `main`.
  - **Adding a language later** works only from the settings page: *Settings → Code security →
    CodeQL analysis → Default setup → Edit configuration*, tick the new language and keep Rust.
    Once setup is configured, a `PATCH` with no list is a no-op: it returns the previous setup
    run's ID, leaves `languages` and `updated_at` unchanged, and does not re-detect languages. An
    explicit list replaces the whole set, so one without `rust` turns Rust scanning off. Default
    setup never added `javascript-typescript` by itself either, a day after the language
    statistics listed it; why it added `actions` and not this is unknown. A script that sets up a
    Rust consumer's CodeQL languages hands every change after the first configuration to the
    settings page.
- **A PR opened before CodeQL is set up is `BLOCKED` until its next push.** The `main` ruleset's
  code scanning rule needs a CodeQL analysis of the PR's head, and default setup analyzes a pull
  request only on a push. With every check green and no alerts, an empty commit on the branch
  starts the analysis.
- **A PR from a fork is `BLOCKED` for good under CodeQL default setup.** Found in this repository
  on #162 (2026-11-29). Default setup analyzes pull requests "excluding pull requests from forks"
  (GitHub's *About setup types for code scanning*), so no CodeQL run is created for a fork's
  head, not even one awaiting approval. The `main` ruleset's code scanning rule then holds the PR
  with every check green. Unlike the entry above, neither a push nor closing and reopening the PR
  helps, and with no bypass actor nobody can merge it, the admin included. Whether the
  `code_quality` rule reports on a fork PR is unverified. This repository merges no fork PRs
  (Decision 17 in `docs/design.md`), so the block costs nothing here. A consumer that does take
  outside PRs needs CodeQL advanced setup (a `codeql.yml` workflow, with default setup turned off)
  and a fork PR seen to get an analysis, or a bypass actor, before it relies on one.
- **Requiring an unmerged PR's new checks blocks every other PR.** Found in this repository
  (2026-11-25). A branch reports the jobs of the workflow it carries, so until it includes the PR
  that adds the new check names, it reports only the old ones. A `main` ruleset that already
  requires the new names leaves it waiting on checks that never report. Here the ruleset was
  changed to require #117's checks (`Whitespace`, `Check (Linux, Node 22)` and the rest) before
  #117 merged, and `land.mjs pr` read #118 as `missing-checks` until it did. Change the required
  checks in the same step as the merge that introduces them, or after it.
- **A required check must report on every pull request.** Found in this repository's CI hardening
  (#117, 2026-11-25). The ruleset matches a check by its name: a renamed job or matrix value is a
  new name, which the entry above covers. A `paths` filter on a required check's workflow strands
  every pull request that touches no matching path: the workflow never runs, the check stays
  "Expected", and the pull request stays `BLOCKED` with nothing red. Keep required workflows
  unfiltered, as `.github/workflows/check.yml` says beside its jobs.
- **The release App must be installed before the ruleset can name it.** Creating the `main`
  ruleset with the App as its bypass actor fails with HTTP 422, "Actor release-stamper
  integration must be part of the ruleset source or owner organization", until the App is
  installed on the repository. Create the ruleset without the bypass actor, or wait for the
  install, then add the actor with a `PUT` of the whole ruleset.
- **Dependabot's `uv` updater supports only a range of Python versions,** 3.10 to 3.15 on
  2026-11-24, and reads it from `.python-version`. A pin outside the range fails every `uv`
  update job before it reads a dependency, with `tool_version_not_supported`, and no PR or issue
  says so: read the `Dependabot Updates` runs (`gh run list`, event `dynamic`) after a consumer's
  first scheduled update.

## Releases and deploys

- **Deployers and the stamp commit.** `version.yml`'s `[skip ci]` stamp commit lands on `main`
  right after each merge.
  - GitHub Actions honors `[skip ci]`, and so do Cloudflare Pages and Workers Builds (the latter
    with no watch path configured).
  - Railway ignores `[skip ci]`. It deploys the stamp commit, which supersedes the merge's
    deploy.
  - Check every Git-integrated deployer for that supersede effect, not only for whether it deploys
    the same code.
- **`workflow_run` deploys.** A `workflow_run` deploy must check out
  `github.event.workflow_run.head_sha`. After a merge, `main`'s tip is the stamp commit, and the
  run's listed head is the default branch's head, not the merge.
- **An environment secret falls back to the repository's.** A job that declares
  `environment: release` reads the environment's `RELEASE_APP_PRIVATE_KEY` when it has one, and
  the repository secret of the same name when it does not. So a green run after the move proves
  nothing while the repository copy exists: delete it first, then let the next stamp run prove the
  environment's copy, and restore it from the secret store if that run fails.
- **Bash steps in GitHub Actions** run with `-eo pipefail`, so `git show … | awk '{exit}'` fails on
  SIGPIPE. Write to a file first.

## Working in a checkout

- **Rehearsals.** A local `git clone` of a checkout copies its stale local `main` and its current
  branch. Base a rehearsal on the source's `origin/main`.
- **Prettier and the canonical scripts.** Never pass the canonical `.mjs` scripts to
  `prettier --write`, which rewrites them. Check stamped output with the repository's pinned
  Prettier, not a bare `npx` in a clone with no `node_modules`.
- **`gh pr merge --delete-branch`** removes a local worktree checked out on the merged branch.
  Unlink any junction inside that worktree first. On Windows, a junction to another checkout's
  `node_modules` would otherwise leave that folder exposed to whatever deletes the rest.
- **pnpm through a linked `node_modules`.** Found by `test-prover` (#166): before `pnpm exec`
  runs, pnpm 12 reinstalls a `node_modules` it judges stale (pnpm 10 did not), and in a
  worktree whose `node_modules` links to another checkout's, that reinstall points the other
  checkout's package links into the worktree. They dangle once the worktree is removed, and
  `git status` shows nothing. Call the runner by its path (`node node_modules/vitest/vitest.mjs`),
  or set `pnpm_config_verify_deps_before_run=false` as `skills/test-prover/mutate.mjs` does (the
  `npm_config_` form does not reach pnpm 12). To recover, run `pnpm install --frozen-lockfile` in
  the damaged checkout, with `--config.confirm-modules-purge=false` where there is no terminal.
- **A browser suite on a fixed port.** Found by `test-prover` (#215): proved from `test-prover`'s
  scratch worktree, a suite that reuses a server already up on its port tests the checkout's code,
  not the worktree's, and passes. A command that unsets `CI` (`env -u CI npx playwright test …`)
  reuses whatever server is up, even where the config reuses only outside CI. Name the suite's
  server ports as `ports` in its `Test commands` entry (`docs/agents/test-proof.md`), and
  `mutate.mjs` refuses the run while one is taken. The `docs/agents/test-proof.md` section of
  `docs/design.md` gives the cases.
- **A sync pull request takes no commits.** The Consumers workflow rewrites a consumer's
  `chore/take-skills` branch from that consumer's `main` whenever a run has something to sync,
  with `git push --force`, and the PR body says to push nothing to it. A commit pushed there is
  gone at the next such run, a push to `main` here or the daily one (2026-12-07: apexracers#647
  and magic-agenda#763 lost #146's doc fixes within hours); it survives only while a sync would
  change nothing in the consumer. An edit a sync makes necessary in a consumer's own files goes in
  a PR of its own.
- **Contact data in a copied file.** valleys-at-ashebrook-hoa's `lint:fixtures` rejects, in every
  tracked file, an email address or phone number that could be real, so a test address in a script
  here can turn its sync pull request red (skills#258). An address takes a reserved name
  (`example.com`, `.test`, `.example`, `.invalid`, `.localhost`) or is `git@github.com`; any other
  `user@host.tld` fails, an SSH clone address included. A phone number takes area code or exchange
  555. `npm run check` here has no such rule.
- **Whitespace.** causet checks whitespace on every file it carries from here, so skills CI runs
  `git diff --check` over the whole tree.
- **Windows CI paths.** On GitHub's Windows runners the temporary folder is an 8.3 short path
  (`C:\Users\RUNNER~1`). Node's JavaScript `realpathSync` keeps the short name while git prints
  the long one, so a script that compares a path with git's output can fail on the runner alone.
  Resolve such paths with `realpathSync.native`, as `skills/test-prover/mutate.mjs` does (#117).

## Agents and routines

- **Merges.** Subagents can't merge: the `land` skill stops them ("No user, no merge"), and the
  permission classifier blocks a subagent's merge too. Subagents ship, bring a PR to `ready` and
  catch it up; the session the user spoke to runs the merge itself (`land` step 1, `dependabot`
  step 9).
- **Cloud routines.** The claude.ai routine environment answers GraphQL with 403, so helpers a
  routine runs must use REST only (`dependabot.mjs` does). The job-log host is blocked there too:
  see [the Dependabot review routine's prompt and setup script](routines/dependabot-review.md).
  The routine's `node` is 22, with nvm at `/opt/nvm`, outside `PATH`, and its cloud environment's
  setup script pre-installs each Node version the reviewed repositories pin in `.nvmrc`: a pin
  missing from the script's list is downloaded on every run (#93), unless the bare major entry
  (`26`) resolved to it when the environment's snapshot was last built (#245). The
  `consumer-drift` issue reports one either way (#214).
- **Codex read-only agents.** A Codex agent that `sync-agents.mjs` generates is not read-only,
  whatever its Claude tool list says: one whose tools cannot write carries only a no-writing line
  in its instructions, which is advice (Decision 14 in [the design](design.md)). To keep a Codex
  subagent from writing, run the parent session read-only (`codex --sandbox read-only`). Four
  consumers' own docs promised the `sandbox_mode = "read-only"` line `sync-agents.mjs` used to
  write (#146).

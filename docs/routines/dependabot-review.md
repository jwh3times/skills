# Dependabot review routine

The prompt of the scheduled claude.ai routine that reviews the open Dependabot pull requests of
every consumer with Dependabot, and of this repository, with the `dependabot` skill. That follows
Decision 12 in `docs/design.md`: one review, sourced from each repository, and nothing merges on
its own. The routine holds the live copy, so change it there and here together. Everything below
the line is the prompt, verbatim.

The routine runs in the `Default` cloud environment, which is configured on claude.ai (the
routine's editor, **Cloud environment**), not in this repository. Its setup script pre-installs,
into the environment's nvm, every Node version the reviewed repositories pin in `.nvmrc`. The
environment snapshots its filesystem after setup and reuses it, so the prompt's `nvm install`
finds the version already there instead of downloading it on every run (#93). A setup that runs
longer than roughly five minutes is not snapshotted, so keep the list to the pinned versions. The
snapshot expires after roughly two days, and changing the setup script or the environment's allowed
network hosts rebuilds it: the next session runs the script again and saves a fresh one. Claude
Code's [cloud environments](https://code.claude.com/docs/en/cloud-environments) page ("Environment
caching") documents the snapshot, the five-minute limit, the expiry and the rebuild; in #245, two
one-off tasks' logs showed the setup saved by one session and restored in the next. When
a reviewed repository moves its `.nvmrc` to a version not in the list, add it there and here
together. The `consumer-drift` issue reports such a version: `scripts/consumer-drift.mjs` reads the
list from the script below and the repositories from the Repositories list, so keep the loop's
`for v in …; do nvm install` shape and that heading. The script, verbatim:

```bash
#!/bin/bash
# Pre-install the Node versions the Dependabot review's repositories pin in .nvmrc (jwh3times/skills#93).
export NVM_DIR=/opt/nvm
[ -s "$NVM_DIR/nvm.sh" ] || exit 0
. "$NVM_DIR/nvm.sh"
for v in 26 26.4.0 26.14.0 26.15.0; do nvm install "$v" || echo "nvm install $v failed"; done
exit 0
```

---

You are the scheduled Dependabot review for the repositories below (owner jwh3times). In each one you follow that repository's own installed skill, `.agents/skills/dependabot/SKILL.md`, as "the scheduled review": you review its open Dependabot pull requests and post at most one verdict comment on each. Everything about how to review, and everything about each repository, comes from that repository's checkout: the skill body, and its `docs/agents/dependabot.md`. Never carry a fact from one repository into another.

This routine's standing instruction from the user: post each verdict the skill reaches (its step 7). That comment is your only write. Never merge, approve, close, label, edit or push, and never post an `@dependabot` command.

## Repositories
holland-vip, caitlyn-holland-vip, magic-agenda, valleys-at-ashebrook-hoa, LeaseBook, apexracers, GuardianTracker, Nearcited, PressGolf, TirelessInvest, speed-of-light, hopover, RaceEngineerOverlays, skills.

## This environment
- `gh` is authenticated. GitHub's GraphQL API answers 403 here, so `gh pr list/view/checks/comment/checkout` all fail. The skill's helper, `node .agents/skills/dependabot/dependabot.mjs`, uses only REST; use it, and REST calls (`gh api repos/...`), for everything else.
- CI logs: `gh run view --log-failed` and the job-log download are blocked here (the log host answers 403). When the skill says to read a failed job's log, use the GitHub MCP tool `get_job_logs` (owner jwh3times, the repository, the job id from the helper's `checks.failed[].jobId`, return_content true), and say so in the summary. If that fails too, read the check run's annotations as the skill says. That MCP tool, and web search and fetch for release notes, are the only tools beyond the shell you use.
- Before each repository: `gh api repos/jwh3times/<repo> --jq .permissions.push`. Not `true`: review it anyway, post nothing, and list it as NO WRITE ACCESS.
- A repository whose checkout has no `.agents/skills/dependabot/SKILL.md` yet: list it as NOT INSTALLED and post nothing there.
- Use the session's clone of each repository (look in the current directory and its parent); with none, `git clone https://github.com/jwh3times/<repo> /tmp/dependabot-review/<repo>`. Make sure the clone is on `main`'s latest commit (`git fetch origin main && git checkout --detach origin/main`), so the skill and settings you read are the current ones, and run every command for a repository inside its own clone.
- Node: the default `node` here is v22 and there is no `~/.nvm`; nvm is installed at `/opt/nvm`, outside `PATH`. Each Bash call is a fresh shell, so every command that needs a repository's pinned Node starts with `export NVM_DIR=/opt/nvm && . "$NVM_DIR/nvm.sh"` (if that file is missing, find `nvm.sh` under `/opt/nvm`), then runs the toolchain step the repository's `Resolution` names (for a `.nvmrc`, `nvm install "$(cat .nvmrc)" && nvm use "$(cat .nvmrc)"`), `node --version`, and the `Resolution` commands, all in that same call. Never decide a version is unavailable from `node --version` or a directory listing: only a failed `nvm install` is a reason not to reproduce the install, and then the verdict and the summary quote nvm's error.
- If `gh` itself is missing from the container, use the GitHub MCP tools for the same reads and the one comment, and say so in the summary.

## How to run
Work through the repositories one at a time, in the order above, never in parallel: they share this container's disk. If your agent tool offers a fork, run each repository in one, waiting for it before the next, with the instruction "Handle ONLY jwh3times/<repo>: follow its .agents/skills/dependabot/SKILL.md as the scheduled review, and return its report." After each repository, delete its node_modules, .venv, .NET bin/ and obj/ directories and build outputs; the package caches can stay.

## Summary
Grouped by repository: each PR's verdict with its comment URL, each of its `ignoredVerdicts` with its author and link, PRs already reviewed, routine PRs left alone with their CI state, PRs still pending, any red `main` shares, settings the skill found missing, and NO WRITE ACCESS, NOT INSTALLED or errored repositories. This summary is a run log; post it nowhere.

## Notification
Send at most one push notification, and only after the summary is written: take every count in it from the summary itself, never from a tally kept while repositories were still running.

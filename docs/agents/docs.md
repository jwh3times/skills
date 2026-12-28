# Docs

## Doc map

- `docs/design.md` — the architecture, settings catalog, Decisions, Verified and Unverified, Pilot
  plan, and Found while surveying. **When:** a decision is settled; a setting is added, renamed or
  removed (`settings/`); a `skills` CLI question is tested; the pilot advances (the Status line and
  Pilot plan); a skill reaches the consumers (the Status line); a consumer-repository
  problem turns up.
- `AGENTS.md` — durable rules for working in this repository. **When:** the layout, the build and
  check scripts, or a publishing rule changes; a consumer is added.
- `GLOSSARY.md` — the terms of the development flow, definitions only. **When:** a term is settled,
  renamed or dropped.
- `docs/consumer-traps.md` — traps that hold across several consumers (setting up a consumer's
  CodeQL, required checks, ruleset and Dependabot, deployers and the stamp commit, `workflow_run`,
  rehearsals, sync pull requests, pnpm through a linked `node_modules`, Windows CI paths, merges
  from subagents, cloud routines, Codex agents' sandbox).
  **When:** a trap found anywhere, this repository included, holds for more than one consumer, or
  one turns out to belong to a single repository.
- `docs/routines/dependabot-review.md` — the scheduled Dependabot review routine's prompt, and the
  setup script of the cloud environment it runs in. **When:** the routine's prompt or its cloud
  environment changes on claude.ai, a reviewed repository's `.nvmrc` pin changes, or the
  `dependabot` skill changes what the routine must say.
- `skills/*/SKILL.md` — each skill's contract with the skills that call it (what one passes in, what
  the other returns or owes). **When:** a skill changes what it takes from or hands to another
  skill.
- `skills/deliver/briefs.md` — what a delivery run tells its subagents, beside the steps in
  `skills/deliver/SKILL.md`. **When:** what a run asks of a subagent, or takes back from one, changes.
- `skills/handoff/machine-config.md` — how the Handoffs folder reaches a machine, and its machine
  label. **When:** a transport, a key or a reader of the machine config changes.
- `skills/dependabot/resolution.md` — how a review reads each ecosystem's lockfile install (peers,
  pnpm's unmet peers, uv, NuGet, Go). **When:** a resolution signal is found to mislead a verdict,
  or an ecosystem is added.
- `settings/*.md` — the settings catalog that installs with each skill. **When:** a setting is
  added, renamed or removed, or a default changes.
- `skills/*/settings/*.md` — copies of `settings/` that `npm run build` generates. `frozen`.
- `.agents/skills/*/**` — installed skills, mirrored to `.claude/skills/`: copies of `skills/`,
  which `npm run build` refreshes, and the `mattpocock/skills` snapshot. `frozen`: edit `skills/`,
  and the snapshot only by moving its pin.
- `docs/agents/*.md` — this repository's own settings. **When:** a setting changes.
- `.out-of-scope/*.md` — requests rejected in `/triage`, one file per concept, with the reasons and
  the issues that asked. **When:** a request is rejected, a later issue asks for the same thing, or
  a rejection is reconsidered.
- `consumers.json`, `.github/workflows/consumers.yml` — the consumer list (`sync: true` marks a
  consumer that takes sync pull requests) and the Consumers workflow that reads it. **When:** a
  consumer is added or removed, or moves to or from `stamp-on-tag`; the workflow changes what it
  reports, when it closes the `consumer-drift` issue, or how it syncs.
- `CLAUDE.md` — `@AGENTS.md` only. **When:** never for operating context.
- `README.md` — what is published, how to install it, and the scripts a repository copies.
  **When:** a skill is added to or removed from `skills/`, an install command changes, or a
  canonical script is added or removed.

## Drift probes

- Published skills: `skills/*/SKILL.md`, against the `README.md` table and install command and the
  `docs/design.md` Status line. A skill `AGENTS.md` keeps off the shared install list (`deliver`)
  belongs in the table and the Status line, and not in the install command.
- Canonical scripts: `ALWAYS_SCRIPTS` and `OPTIONAL_SCRIPTS` at the top of
  `scripts/consumer-drift.mjs`, against `AGENTS.md`, the `README.md` script table, the
  `shared-skills` block in `settings/agents-md.md`, and the list of shared scripts under
  Architecture in `docs/design.md`. The scripts that run only here (`build-settings`,
  `self-install`, `consumer-drift`, `consumer-sync`) are not canonical.
- Consumers: the repositories in `consumers.json`, against the consumer list in `AGENTS.md` and
  the Status line of `docs/design.md`. A change to the list that does not touch both is drift. A
  consumer with `.github/dependabot.yml` is also on the Repositories list in
  `docs/routines/dependabot-review.md`.
- The `mattpocock/skills` snapshot: the install command in the `shared-skills` block, against the
  version in that block and the commit and skill count in Wave 5 of `docs/design.md`.

## Docs validation

`npm run check`

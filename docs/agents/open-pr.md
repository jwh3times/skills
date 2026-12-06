# Open PR

## Fast checks

- repo root: `npm run check` (CI's `Check (<OS>, Node <n>)` jobs), fixed by `npm run build`,
  committing what it regenerates.
- repo root: `git diff --check "$(git mktree </dev/null)" HEAD` (CI's `Whitespace` job), over the
  committed tree, fixed by correcting each whitespace error it names.

## Issue link

none

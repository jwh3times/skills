# Delivery

## Held paths

none

## Always held paths

- `^\.github/workflows/` — Workflows run required checks and can push changes to consumer repositories.
- `^consumers\.json$` — The consumer list selects which repositories receive sync pull requests.
- `^scripts/consumer-(drift|sync)\.mjs$` — These scripts select sync targets and prepare the changes
  the Consumers workflow pushes.

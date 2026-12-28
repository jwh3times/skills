# Merging

Use the default merge commit and catch-up commands. GitHub requires the branch to
be current with `main` and deletes the remote branch after merging.

## Deploys

- `consumers.yml` reports drift and updates sync pull requests in participating
  repositories. Each consumer's maintainer decides when to merge its pull request.

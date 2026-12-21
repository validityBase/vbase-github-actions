# Agent Memory

## Repository Purpose

`vbase-github-actions` is the central home for shared validityBase GitHub
Actions and reusable workflows.

## Design Decisions

- Reusable workflows are preferred for full processes such as Python CI,
  linting, E2E tests, coverage, documentation publication, and deployments.
- Composite actions are used for focused reusable operations.
- Composite actions currently live under `.github/actions/<name>/action.yml`.
- `setup-python-deps` keeps `require-hashes` disabled by default for backwards
  compatibility; migrated repositories opt in with `require-hashes: true`.
- Python dependency hash migration guidance lives in
  `internal/specs/python-dependency-hashes.md`.
- Secrets are always supplied by caller repositories; this repo must not store
  secret values.
- Downstream repositories should consume reviewed release refs such as `@v1` or
  full commit SHAs, based on policy.
- Internal specs and memory live under `internal/`; root `CLAUDE.md` and
  `AGENTS.md` stay small and point here.

## Current Shared Actions

- `.github/actions/validate-runner-routing/action.yml`
- `.github/actions/setup-python-deps/action.yml`
- `.github/actions/setup-node-deps/action.yml`
- `.github/actions/setup-cypress-deps/action.yml`
- `.github/actions/notifications/action.yml`
- `.github/actions/publish-docs/action.yml`
- `.github/actions/prepare-bitwarden-env/action.yml`
- `.github/actions/run-with-bitwarden-env/action.yml`

## Current Reusable Workflows

- `.github/workflows/select-runner.yml`

- `.github/workflows/publish-docs.yml`
- `.github/workflows/python-lint.yml`

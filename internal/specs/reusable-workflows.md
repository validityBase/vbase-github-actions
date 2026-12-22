# Reusable Workflows

Reusable workflows live under `.github/workflows/` and should be preferred for
full CI/CD processes.

`publish-docs.yml` and `python-lint.yml` default their `runner` input to
`ubuntu-24.04`; callers can override it explicitly.

Reusable workflow roadmap:
- `publish-docs.yml` (implemented)
- `python-lint.yml` (implemented)
- `python-ci.yml`
- `e2e-tests.yml`
- `coverage.yml`
- `deploy-ecs-service.yml`
- `deploy-lambda.yml`

Reusable workflows should expose stable, minimal inputs and accept caller
secrets explicitly or through `secrets: inherit` only when the workflow is
trusted for the consuming repository.

Example consumption pattern:

```yaml
jobs:
  ci:
    uses: validityBase/vbase-github-actions/.github/workflows/python-ci.yml@v1
    with:
      python-version: "3.11"
      requirements-files: |
        requirements-dev.txt
    secrets: inherit
```

Reusable workflows must avoid printing secrets, generated `.env` files, or
private configuration payloads.

## select-runner.yml

Use a reviewed full commit SHA for the selector. Set `runner-group` to a
group restricted to the calling repository. The selector does not provision
groups or enforce their access policy. It accepts no secrets and checks out
no code. One hosted job returns `route`, a JSON object with native `ci` and
`docker` runs-on values and a `lane` string. The individual `ci`, `docker`
and `lane` outputs remain available for existing callers.

The caller controls activation. Skip the selector if the project is not ready
and use a hosted default. For an existing self-hosted project, passing
`fifo: false` keeps trusted jobs on their normal runners without queueing.
`hosted: true`, forks, Dependabot and unsupported events bypass the queues
and use hosted Ubuntu. With FIFO enabled, a `ci:priority` PR label or manual
`priority` choice selects a separate hosted lane. Set `docker-priority-ready`
only after validating a dedicated Docker runner. It affects only priority Docker.

Use a direct dependency on the selector for each routed job. The empty
`lane` bypasses sharing. Append matrix identifiers to the run-specific
fallback for parallel matrix legs. Keep trigger filters, required check names,
release locks and cancellation policy in the caller. In this example a
skipped or failed selector still lets the check run on hosted Ubuntu.
Use the same fallback when GitHub suppresses `route`, even if individual
outputs survive. A successful route with an empty lane keeps its selected
runner and uses a run-specific group.

```yaml
jobs:
  routing:
    uses: validityBase/vbase-github-actions/.github/workflows/select-runner.yml@<reviewed-sha>
    with:
      runner-group: example-ci
      fifo: ${{ vars.FIFO_ENABLED == 'true' }}
      priority: ${{ inputs.priority || 'normal' }}
  test:
    needs: routing
    if: ${{ !cancelled() }}
    runs-on: ${{ needs.routing.result == 'success' && needs.routing.outputs.route && fromJSON(needs.routing.outputs.route).ci || 'ubuntu-24.04' }}
    concurrency:
      group: example-ci-${{ needs.routing.result == 'success' && needs.routing.outputs.route && fromJSON(needs.routing.outputs.route).lane || github.run_id }}
      queue: max
    steps:
      - run: echo "Run the project tests here"
```

For `python-lint.yml`, pass the runner as a JSON string under `with`:

```yaml
runner-config: ${{ toJSON(needs.routing.result == 'success' && needs.routing.outputs.route && fromJSON(needs.routing.outputs.route).ci || 'ubuntu-24.04') }}
```

Run `python -m unittest discover -s .github/scripts/runner-tests -v` with
PyYAML installed. The smoke workflow also checks the actual output mapping
on GitHub without sending work to a self-hosted runner.

### Validate caller routing

Keep a YAML inventory in the caller repository. Paths are relative to the
checkout root. Include every `.github/workflows/*.yml` and `*.yaml` file that
calls the shared selector. Give each such workflow one selector job named
`routing`. List each routed job and its pool. For a matrix job, set
`matrix-key` to the dotted path below `matrix` that identifies a leg.

```yaml
runner-group: example-linux
group-prefix: example-
fifo: EXAMPLE_FIFO
project:
  variable: EXAMPLE_ENABLED
  repository: example/widgets
workflows:
  .github/workflows/checks.yml:
    build: ci
    lint: ci
    image: docker
    integration:
      pool: ci
      matrix-key: region.name
```

Set `fifo` to a boolean for a constant input or a repository variable name
for a switch. Set `project` when the routing job requires both a repository
match and a project opt-in. Otherwise omit it. The validator expects each
workflow's `routing` job to use the same full selector SHA. A routed job
must depend on it and require `!cancelled()` in its job condition.
Additional conditions can depend on other jobs. Keep them independent of
the routing result and outputs, including aggregate status calls such as
`success()` and `failure()`. List every job that needs or reads routing.
In action mode the validator requires the shared action repository and a full
40-character commit SHA matching the selector. The offline CLI checks the
workflow files independently of the action environment.

[`checkJob`](../../.github/actions/validate-runner-routing/src/index.js)
requires `concurrency.queue: max`. Omit `cancel-in-progress` or set it to the
boolean `false`. Runner, reusable `runner-config` and concurrency group
expressions may read `github.run_id` from the GitHub context and
`needs.routing` from job dependencies. Use a literal key in dotted or
bracketed form for each lookup. Project and job conditions may read other
GitHub properties. Job conditions may also read named unrelated dependencies.
Set `matrix-key` for every matrix job
and omit it for other jobs.
Each static matrix leg must have a distinct, nonempty value at that path.
The only supported reusable job is `python-lint.yml`. Keep tests for
project-specific conditions in the caller.

Use `<group-prefix><pool>-<lane>` for shared groups. For run-specific groups,
replace the lane with the run ID. Append `-<leg>` for a matrix fallback.
The validator checks direct runs-on values and parses the JSON string passed
to reusable Python Lint. It exercises missing decisions with legacy outputs,
stale decisions after selector failure, and both empty and shared lanes.

After checking out the caller, run the bundled Node 24 action:

```yaml
- uses: validityBase/vbase-github-actions/.github/actions/validate-runner-routing@<reviewed-sha>
  with:
    config: .github/routing-checks.yml
```

To run the same check offline, start in the caller repository with Node 24
and a local copy of the shared repository at the pinned revision:

```sh
node "$SHARED_REPO/.github/actions/validate-runner-routing/dist/index.cjs" .github/routing-checks.yml
```

To test changes to the validator, run these commands from
`.github/actions/validate-runner-routing`:

```sh
npm ci --ignore-scripts
npm run build
npm test
```

Commit the rebuilt `dist/index.cjs`. CI rebuilds it and rejects a diff.

## python-lint.yml

`python-lint.yml` standardizes the common Python pylint workflow:

- checkout caller repository;
- optionally configure `~/.netrc` for private GitHub dependencies;
- set up Python and install caller requirements through
  `.github/actions/setup-python-deps`;
- run the caller-provided pylint command.

With `use-repository-setup: true`, checkout does not persist credentials.
The caller's `.github/actions/setup-ci-python` composite action replaces both
the credential step and the default installer. It receives `requirements-files`,
`python-version`, `require-hashes` and the optional `private-github-token`.
The caller owns interpreter verification, hash enforcement and credential
handling. Only opt in for trusted caller code. The action must make Python
and Pylint available to subsequent steps through `GITHUB_PATH`. Missing or
failed setup stops the job without falling back to the default installer.

The default mode accepts an optional `PRIVATE_GITHUB_TOKEN` secret. When supplied,
the token is written only to `~/.netrc` and is also exposed as
`VBASE_COMMON_REPO_READ_TOKEN` and `VBASE_REPO_READ_TOKEN` for requirements
files that already use those environment variables.

Important inputs:
- `runner` selects a runner by label. A nonempty `runner-config` takes
  precedence. Supply a JSON object with `group` and `labels` or a JSON string
  containing a runner label.
- `requirements-files` is required and supports one or more newline-separated
  requirements files.
- `require-hashes` defaults to `false`; migrated repositories can set it to
  `true` to install with pip `--require-hashes`.
- `python-version` defaults to `3.11`.
- `pylint-command` defaults to `pylint $(git ls-files '*.py')`.
- `working-directory` defaults to the repository root.

## regenerate-dependabot-locks.yml

Opt-in repair for pip-compile locks in Dependabot PRs. A maintainer with
repository write access adds `regenerate-locks` to an open, same-repository
Dependabot pip PR. The caller listens for `pull_request_target: labeled` and
grants `contents: write` and `pull-requests: read`. No caller secrets are
required. To retry, remove and
reapply the label.

- `lock-files`: space-separated basenames for matching
  `requirements/<name>.in` and `.txt` files.
- `repair-paths`: alternative to `lock-files` for repository-relative paths
  to pip-compile-generated `.txt` locks. This mode removes duplicate hash
  rows from allowlisted locks modified by the PR without invoking pip-compile
  or checking out PR files. Existing lock validation in the caller's CI
  still checks the result.
- `allow-unsafe-lock-files`: subset compiled with `--allow-unsafe`.
- `python-version` and `tooling-lock`: Python version and hash-locked tooling
  basename under `requirements/`; default to `3.11` and `tools`.
- `compile-profile`: `standard` (default), or `linux-wheel-cp311` for the
  binary-only manylinux2014 x86-64 / CPython 3.11 settings used by the pilot.

Compilation has no write credentials. Only the separate publish job can
write with the built-in `GITHUB_TOKEN`. It does not
check out the PR. It loads its validator from the reusable workflow's own
commit and only commits duplicate SHA-256 removal or, in the Linux profile,
restoration of the `--only-binary :all:` header option from the base lock.
Either repair can be committed on its own; all other content must remain
unchanged. A moved head, missing label, or wider diff prevents the commit.
After the commit, a maintainer may need to approve the resulting PR check
runs. Push-triggered workflows do not run for commits made with
`GITHUB_TOKEN`. Neither behavior changes the PR's merge approval requirements.

The regeneration job uses the pinned Python setup action directly because
`setup-python-deps` enables a shared pip cache. Do not enable a shared
cache for dependency resolution based on pull request files.

## publish-docs.yml

`publish-docs.yml` standardizes the common documentation publishing skeleton:

- checkout caller repository;
- optionally set up Node.js;
- optionally set up Python and install requirements;
- optionally run a caller-provided docs generation command using
  `pre-publish-shell`;
- publish docs through `.github/actions/publish-docs`.

The workflow intentionally does not hardcode Sphinx, TypeDoc, MSBuild,
Widdershins, or repository-specific patch commands. Those vary across
repositories and are passed through `pre-publish-command`.
Supported `pre-publish-shell` values are `bash`, `sh`, `pwsh`, `powershell`,
and `cmd`.
It accepts `DOCS_REPO_ACCESS_TOKEN` as a required secret and
`VBASE_COMMON_REPO_READ_TOKEN` as an optional secret for private Python
dependencies.

Important inputs:
- `requirements-files` enables shared Python dependency setup.
- `require-hashes` defaults to `false`; set it to `true` when the docs
  requirements file is a generated hashed lock file.
- `node-version` and `node-cache` enable Node.js setup when docs generation
  needs it.
- `pre-publish-command` and `pre-publish-shell` run repository-specific docs
  generation.
- `source-docs-path`, `target-docs-path`, `target-repository`, and
  `target-repository-branch` are passed through to the publish action.
- `preprocess-plant-uml` and `resolve-absolute-links-repos` control publish
  action preprocessing.

Known local workflow variants:
- Sphinx builds from `docs/` to `docs/_build/markdown`;
- TypeDoc builds from TypeScript to `_docs`;
- C# docs require MSBuild plus a repository-local markdown patch script;
- `vbase-django-tools` generates OpenAPI markdown on Windows before publishing;
- some sample repositories publish existing `docs/` without a build step.

## Python release workflows

`prepare-python-release.yml`, `tag-python-release.yml`,
`build-python-release.yml`, and `github-python-release.yml` centralize the
release process. Callers keep event triggers and the OIDC upload job. Required
inputs are version-file, preparation bump, and the build package-name; optional
settings and service-account defaults are listed in the
[release contract](../../.github/actions/python-release/README.md).
When pinning a workflow SHA, release-tools-ref must match it. Existing unrelated
workflows are unchanged. Run shared release tests on Python 3.11 and 3.12.

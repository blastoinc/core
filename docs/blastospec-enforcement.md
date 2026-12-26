# BlastoSpec enforcement

BlastoSpec files use the `.blastospec` extension by default. The checks also read older `.json` spec files.

`python3 scripts/blastospec_coverage.py` runs these checks:

1. `coverage_check`: scans API routes, CLI commands and screens in the code, including `.blasto` sources, and reports any that the repo's BlastoSpec does not list.
2. `require_spec`: reports a repo with no BlastoSpec file, or a CLAUDE.md or AGENTS.md that does not point at it.
3. `cross_repo`: reports an endpoint this repo's BlastoSpec consumes when the service that serves it does not list that endpoint. It needs sibling checkouts: pass `--repos DIR` or set `BLASTOSPEC_REPOS_DIR`.
4. `scheduled_review`: the same drift scan, used by the daily Core spec review (`scripts/blastospec_review.py`). When it is not off and drift is found, the review opens a pull request with `docs/blastospec-drift.md`. It never merges.
5. `pr_reminder`: reports a missing pull request template, or one that does not ask whether the BlastoSpec was updated.

Each check is `off`, `warn` or `required`. The default is `warn`: findings are printed and the check passes. Set a check to `required` once the existing gaps are cleaned up, and it fails when it finds a gap.

This repository requires `coverage_check` and `require_spec`. A pull request that adds a route, command or screen must also list it in a file under `spec/`. The other checks are warnings.

## Blasto sources

Comments and top-level `test(...)` assertions in `.blasto` files are ignored. Absolute `http://` and `https://` URLs, and API paths concatenated onto a host, are upstream addresses rather than Core routes. Some policies receive a path after the Worker bridge removes its prefix, such as `GET policy` for `/api/updates/policy`. When you add a policy like that, add its file and prefix to `MOUNTS` in `scripts/blastospec_coverage.py`. In a spec with a `base`, keys under `routes` are relative to that base.

Run `python3 scripts/test_blastospec_coverage.py` after changing the script. The workflow runs it before the check.

## Settings

The repository setting is `blastospec.enforcement.json` in the repo root. It is committed, so it works the same on GitHub, Bitbucket and Origin.

```json
{
  "coverage_check": "required",
  "require_spec": "required",
  "cross_repo": "warn",
  "scheduled_review": "warn",
  "pr_reminder": "warn"
}
```

A repository variable with the same name in capitals overrides the file:

- GitHub: Settings, Secrets and variables, Actions, Variables. The workflow passes each variable to the check.
- Bitbucket: Repository settings, Pipelines, Repository variables. Pipelines exposes them as environment variables.
- Origin: if the repository has no variables, change the committed file.

Variable names: `BLASTOSPEC_COVERAGE_CHECK`, `BLASTOSPEC_REQUIRE_SPEC`, `BLASTOSPEC_CROSS_REPO`, `BLASTOSPEC_SCHEDULED_REVIEW`, `BLASTOSPEC_PR_REMINDER`.

## Daily Core spec review

The Core scheduler tick calls `blasto_node.spec_review.maybe_daily` and runs the review once per UTC day in the background. It does nothing until `BLASTOSPEC_REVIEW_REPOS` lists repository checkouts as JSON, for example `[{"path": "/checkouts/vibe", "repo": "blastoinc/vibe", "provider": "github"}]`. Each repository's `scheduled_review` setting can turn its review off. When drift is found, the review opens a pull request with `docs/blastospec-drift.md` on GitHub, Bitbucket or Origin, using `GITHUB_TOKEN`, `BITBUCKET_TOKEN` or `ORIGIN_TOKEN`. It never merges. This runs in the Node runtime. The Cloudflare Worker cannot check out repositories.

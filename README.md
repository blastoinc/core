# agent-queue

Run a list of coding tasks through several agent CLIs (Claude Code, Codex, Grok, or
your own) and collect one reviewable patch per task.

- Routes tasks by stream, role or tag, with load balancing and per-provider caps.
- Falls back to another provider on quota, rate-limit or other errors.
- Runs every attempt in its own detached git worktree; your checkout is never edited.
- Uses subscription logins by default: API keys are stripped from the agent's environment.
- Can run continuously: `watch` keeps every slot busy and picks up new tasks as they land.
- Reads configs and task lists from files or URLs, including private GitHub repositories.
- Dry run by default. Python 3.11+ standard library only. Linux and macOS.

## Quickstart

Install from a checkout, along with whichever agent CLIs you want to use, logged in:

```sh
pip install .
```

From the repository you want to change, with a `queue.json` and `tasks.json` (copy the
[examples](examples)):

```sh
agent-queue providers                 # which CLIs are installed?
agent-queue plan                      # preview routing
agent-queue run                       # same preview; nothing runs without --execute
agent-queue run --execute --limit 1   # run one task
agent-queue status
git apply .agent-queue/jobs/BLASTO-001/change.patch
```

Use `--config`, `--tasks` and `--repo` for other locations, and `--jobs` and `--timeout`
(seconds per attempt) to override the config for one run. `run` exits with 0 if every
task it ran reached `review`, 1 if any did not, and 2 on configuration errors.

The task list can also be given as an argument (`agent-queue plan other.json`) or as `tasks`
in the config. The command line wins; without either, it is `tasks.json`.

## Tasks

A task file mixes `[stream, prompt]` pairs and full objects:

```json
[
  ["BLASTO", "Fix the pagination helper."],
  ["SPEC", "Specify the CSV export."],
  {"id": "DOCS-README", "stream": "DOCS", "role": "writer", "tags": ["docs"], "prompt": "..."}
]
```

Entries without an `id` are numbered by position in the file: `BLASTO-001`, `SPEC-002`.
Append new tasks rather than inserting them, or set ids. If an id that already has a result
shows up with a different prompt, the run stops instead of overwriting it.

## Tasks and configs from URLs

`--tasks`, `tasks` in the config and `--config` accept `http://` and `https://` URLs. GitHub
file pages are converted to their raw URL, so you can paste either one:

```sh
agent-queue plan -t https://github.com/OWNER/REPO/blob/main/tasks.json
agent-queue watch -c examples/blasto-codex-only.json \
  -t https://github.com/OWNER/REPO/blob/main/tasks.json
```

or, in the config: `"tasks": "https://github.com/OWNER/REPO/blob/main/tasks.json"`.

- For private repositories, set `GITHUB_TOKEN` or `GH_TOKEN`. The token is only sent to
  `github.com` and `raw.githubusercontent.com` over https, is not passed on by redirects and is
  never logged. Agents inherit your environment, so they can see it too.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are respected.
- With `--execute`, the last good task list and its ETag are kept in `<state_dir>/sources`.
  Unchanged lists then cost only a `304 Not Modified`, and the copy is used, with a warning, if a
  fetch fails. Config URLs are not cached, because the config decides where the state lives.
- GitHub caches raw files for about five minutes, so a push can take that long to show up.

Prompts are instructions for agents running as you: only use URLs whose content you trust.

## Continuous mode

```sh
agent-queue watch             # preview what it would launch, then exit
agent-queue watch --execute   # keep running; same as: agent-queue run --continuous --execute
nohup agent-queue watch --execute --pid-file daemon.pid --log-file daemon.log &
touch .agent-queue/STOP       # stop it
```

`watch` launches a pending task whenever a slot frees up, within `max_jobs`, `max_concurrency`
and `stream_concurrency`. Unlike with `run`, a task whose provider or stream is busy does not
take up a job slot. When nothing is left to launch, it polls for new tasks.

| Option | Config key | Meaning |
| --- | --- | --- |
| `--poll-interval SECONDS` | `poll_interval_s` (30) | Time between polls |
| `--max-cycles N` | | Exit after N cycles; one cycle runs all tasks that can start, then polls |
| `--pid-file PATH` | | Holds the process id while running |
| `--log-file PATH` | | Append the log here instead of printing it |
| | `sync_command` | Runs before the base is refreshed, e.g. `"git fetch origin"` |
| | `preflight_command` | Exit code 0 allows launching; anything else holds new tasks |

**Hooks** are shell strings or argument lists, run in the target repository at the start of each
cycle and once per poll interval while agents are working. This config follows a remote branch and
launches nothing while pull requests labeled `coordinator` are open:

```json
"ref": "origin/main",
"sync_command": "git fetch origin",
"preflight_command": "test \"$(gh pr list --label coordinator --json number --jq length)\" = 0"
```

A hold does not affect running agents and is checked again after the poll interval. A failing
`sync_command`, or a hook that cannot start or runs for over 5 minutes, also holds new tasks and is
retried with exponential backoff, up to 5 minutes. A hook's stdout is discarded.

**Base.** New tasks start from the current commit of `ref`, recorded as `base_sha` in
`<state_dir>/daemon.json`. When `ref` moves, finished jobs and their patches stay as they are.

**Quota.** While every provider for a task is cooling down or refused by the quota gate, the task
stays `waiting` and is tried again after the poll interval, or sooner if a cooldown ends.

**Rollover.** The task list's SHA-256 is recorded in `daemon.json`. Once it changes and no task of
the current queue is `waiting`, the state directory is renamed to
`<state_dir>-archive-<UTC timestamp>` and the new list starts right away. Until then the old list
is finished first, even across restarts.

- The new queue runs **every** task in the new list, including ones already done in the archived
  queue. Publish only the new tasks for each wave instead of appending to the old list.
- `blocked` tasks do not hold up a rollover. Archives are never deleted.
- `patch_path` in an archived `job.json` still names the original location; the patch is next to it.

**Stopping.** Only a `STOP` file in the state directory, SIGINT (Ctrl-C), SIGTERM or
`--max-cycles` ends the daemon; other errors are logged and retried. Running agents are killed and
their tasks stay `waiting` for the next start. Remove the `STOP` file before starting again.
The config itself is read once, so restart to apply changes to it.

## How it works

```
tasks.json -> QueueRunner -> TaskRouter -> CodingProvider -> git worktree -> change.patch
                  |          rules, caps,   builds argv/env,
              job state      gate, fallback runs the CLI
```

| Module | Purpose |
| --- | --- |
| `models.py` | Dataclasses and JSON loaders |
| `router.py` | Provider selection |
| `providers/` | CLI adapters and registry |
| `runner.py` | Worktrees, patches, state, concurrency |
| `daemon.py` | Continuous mode |
| `sources.py` | Files and URLs, GitHub authentication, URL cache |
| `cli.py` | Command line |

Each job has a directory `<state_dir>/jobs/<task id>/` holding `job.json`, one log per
attempt and `change.patch`. The patch covers modified, deleted and untracked files, plus any
commits the agent made; files ignored by git are left out. A relative `state_dir` is
resolved against the target repository.

| Status | Meaning | Next `run` |
| --- | --- | --- |
| `waiting` | Not run yet, interrupted, or every provider was out of capacity | Runs it |
| `review` | An agent succeeded; read the patch (or the log if nothing changed) | Skips it |
| `blocked` | No provider succeeded and at least one failed with a real error | Skips it |

To retry a blocked task, edit its prompt or delete its job directory. Do not run two queues
against the same state directory at once.

## Routing and load balancing

```json
{
  "policy": "round_robin",
  "providers": {
    "claude": {"model": "sonnet", "max_concurrency": 2, "weight": 2},
    "codex": {"options": {"reasoning_effort": "high"}}
  },
  "routes": [
    {"stream": "SPEC", "providers": ["claude"], "fallback": ["codex"]},
    {"tags": ["docs"], "providers": ["claude", "codex"], "policy": "weighted"}
  ],
  "default_providers": ["codex"],
  "default_fallback": ["claude"]
}
```

The first matching route wins. A route may set `stream`, `role` and `tags`; all that are set
must match, and `tags` matches if any tag overlaps. Unmatched tasks use
`default_providers` (all providers if omitted).

**Policies** balance a route's `providers`:

- `round_robin`: take turns.
- `weighted`: take turns in proportion to `weight`.
- `least_busy`: fewest running tasks, then fewest assigned so far.

**Fallback.** When an attempt fails, the task moves to the remaining `providers`, then to
`fallback` in order. Quota and rate-limit failures also take the provider out of rotation for
`quota_cooldown_s` (3600) or `rate_limit_cooldown_s` (300). They are detected from
the end of the failed CLI's output, so the match is a heuristic.

**Caps.** `max_jobs` limits the whole run and `max_concurrency` (default 1) each provider. A
busy provider is waited for, not skipped, and the waiting task keeps its job slot.
`stream_concurrency` optionally limits streams the same way, for example
`{"BLASTO": 4, "SPEC": 4}`; streams that are not listed have no limit of their own.

**Quota gate.** `quota_gate` is a shell string or argument list run before each attempt, for
example to hold back a usage reserve. Exit code 0 allows the provider; anything else skips it
for that task. The command receives `AGENT_QUEUE_PROVIDER`, `AGENT_QUEUE_MODEL`,
`AGENT_QUEUE_TASK_ID` and `AGENT_QUEUE_STREAM`. From Python, pass a callable:

```python
from agent_queue import QueueRunner, load_config, load_tasks

runner = QueueRunner(
    load_config("queue.json"),
    quota_gate=lambda provider, task: provider.name != "codex" or task.stream == "AI",
)
records = runner.run(load_tasks("tasks.json"), execute=True)
```

Dry runs do not call the gate, so the real order can differ from the plan.

## Providers

Settings shared by all types: `type` (defaults to the provider's name), `model`, `command`,
`extra_args`, `env`, `max_concurrency`, `weight`, `included_only`, `proxy_passthrough`.

| Type | Runs | `options` |
| --- | --- | --- |
| `claude` | `claude -p` | `effort`, `permission_mode` (default `acceptEdits`) |
| `codex` | `codex exec` | `reasoning_effort`, `service_tier`, `sandbox` (default `workspace-write`) |
| `grok` | `["grok", "-p", "{prompt}"]` or your `command` | none |
| `command` | your `command` | none |

- With `included_only` (default `true`), `claude` drops `ANTHROPIC_API_KEY` and
  `ANTHROPIC_AUTH_TOKEN`, and `codex` drops `OPENAI_API_KEY` and `CODEX_API_KEY`. Set it to
  `false` to bill an API key. It only affects environment variables: a CLI that was logged in
  with an API key keeps using it. `grok` and `command` never drop keys.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are passed on in upper and lower case. Set
  `proxy_passthrough` to `false` to drop inherited ones; values in `env` always apply.
- Keep secrets out of `env` in a config you commit; inherit them from your shell.

Agents run with your user's permissions. A worktree isolates changes, but it is not a sandbox.

## Blasto examples

[`examples/blasto-queue.json`](examples/blasto-queue.json) splits BLASTO work 2:1 between
Claude and Codex, sends SPEC to Claude first, and alternates AI between Codex and Grok, each
with a fallback chain:

```sh
agent-queue plan -c examples/blasto-queue.json -t examples/blasto-tasks.json
```

[`examples/blasto-codex-only.json`](examples/blasto-codex-only.json) is a drop-in replacement that
sends everything to one Codex model on your subscription, with up to 12 agents at once and at most
4 each for BLASTO, SPEC and AI:

```sh
agent-queue watch -c examples/blasto-codex-only.json -t examples/blasto-tasks.json --execute
```

Both also work with a [task list on GitHub](#tasks-and-configs-from-urls): pass its URL to `-t`.

## Custom providers

Most CLIs only need a template. `{prompt}` is required and `{model}` optional:

```json
"my-agent": {"type": "command", "command": ["my-agent", "--model", "{model}", "{prompt}"], "model": "fast"}
```

For more control, subclass `CodingProvider` and set `"type": "my_package.agents:MyProvider"`.
The module must be importable, for example through `PYTHONPATH`.

```python
from agent_queue import CodingProvider

class MyProvider(CodingProvider):
    api_key_vars = ("MY_AGENT_API_KEY",)  # dropped when included_only is true

    def build_command(self, prompt):
        return ["my-agent", *self.config.extra_args, "--", prompt]
```

From Python you can also call `ProviderRegistry.register("my-type", MyProvider)` and pass the
registry to `QueueRunner`.

## Development

```sh
python -m unittest discover -s tests -v
```

The tests are offline and use fake agents. Licensed under [MIT](LICENSE).

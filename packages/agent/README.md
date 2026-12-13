# contribbot-agent

The Phase 3 patrol runtime for contribbot.

Initialize the current repository context before using contribbot in a new AI
session:

```bash
uv run --project packages/agent contribbot init
```

This detects the current repository's `origin`, initializes `repo_config`, and
prints the explicit repository context and safe next steps. It does not run a
patrol or perform public GitHub writes.

```bash
uv sync --project packages/agent
uv run --project packages/agent contribbot patrol darkingtail/contribbot
```

The first patrol implementation:

1. reads repository state through `contribbot-mcp`;
2. asks the analyst profile (configured in `~/.contribbot/providers.yaml`) for a
   structured assessment and action plan, through `contribbot-run provider exec`;
   a reply that does not match the analysis JSON Schema fails the run;
3. saves the report, source snapshot, analysis, and trace locally;
4. optionally creates reviewable knowledge proposals after confirmation;
5. never performs public GitHub writes.

A report-only Run can later resume its pending actions without repeating the
observation and model-analysis stages:

```bash
uv run --project packages/agent contribbot patrol owner/repo --resume RUN_ID
```

Pick a profile other than the analyst default with `--profile <id>`. Python never
starts an agent CLI itself; it only calls the TypeScript runner (set `CONTRIBBOT_RUN`
to a JSON argv array to use an installed runner instead of this checkout's source).
An `agent.json` that still says `"backend": "codex"` is rejected with a message;
change it to `"provider"`.

Use `--backend rules` for an offline collection smoke test. It gathers and
records the same repository snapshot without model-backed judgment.

## Phase 3 commands

Run all locally tracked repositories from any directory:

```bash
uv run --project packages/agent contribbot patrol-all --backend rules --max-investigation-rounds 0
```

Create a scheduler configuration without touching the default path:

```bash
uv run --project packages/agent contribbot init-config --config .contribbot-agent.json
uv run --project packages/agent contribbot patrol-schedule --once --config .contribbot-agent.json
```

The scheduler defaults to `report_only`; configure `repos` explicitly for a
repeatable unattended run. A scheduled run records one auditable Run per
repository and isolates failures between repositories. It produces no output
when nothing needs attention; pass `--show-unchanged` for a full batch report.

Each recorded run includes `snapshot.json`, `analysis.json`, `trace.json`,
`run.json`, `actions.json`, and the human-readable `report.md`.

## Controlled remediation

The remediation command is the first worktree-based executor:

```bash
uv run --project packages/agent contribbot remediate C:/src/my-repo \
  --prompt "Fix the failing test and add coverage." \
  --validate "pnpm test"
```

It requires a clean repository root, creates a separate worktree and branch,
lets the worker profile edit only that worktree (an OS sandbox refuses writes
anywhere else), checks changed paths, runs validation, and
writes `result.json`, `changes.patch`, and `VERIFICATION.txt` under
`~/.contribbot/remediation/{run-id}/`. It intentionally does not commit, push,
change remotes, or create a pull request.

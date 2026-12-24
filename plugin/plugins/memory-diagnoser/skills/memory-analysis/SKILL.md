---
name: memory-analysis
description: Work with the Memory Diagnoser's analysis of Claude Code memory — read a project's health score and findings, start an analysis, fix findings and check the fixes.
argument-hint: '[question or task]'
disable-model-invocation: true
---

# Memory analysis

Answer the user's question about the memory analysis, or do the task, with the `claude-code-memory-explorer` CLI. With no question, show `analysis` for the current folder.

## Find the CLI

Use the first that exists:

1. The command your system prompt names for the memory CLI.
2. When the Memory Diagnoser runs (for example in Claude Code Hub), it writes `<config dir>/.memory/server.json`. Read its `script` field, the path of the CLI, and run `node "<that path>"`. The config dir is `$CLAUDE_CONFIG_DIR`, else `~/.claude`. Quote the path: on Windows it has backslashes.
3. `claude-code-memory-explorer` on PATH.
4. `npx claude-code-memory-explorer`.

Run `help` first with the command you found. If it prints no command list, the installed version has no CLI: stop, and tell the user to update the Memory Diagnoser or start it.

## Commands

| Command | What it prints |
|---|---|
| `projects` | The projects that have results: health score, finding counts, number of runs, time of the latest run |
| `analysis [<project>]` | The findings, each with an id; several runs are merged. `<project>` is a path, a folder name or a part of one; left out, it is the current folder. `--user` shows the user scope. `--severity <level>` and `--kind <kind>` filter the findings |
| `analyze [<project path>]` | Starts an analysis. Costs tokens and takes minutes |
| `recheck [<project>]` | Asks Claude if the findings whose files changed are fixed. Costs tokens, less than `analyze` |
| `resolve [<project>] --finding <ids> --note <text>` | Marks findings as fixed, without a check |

All take `--json`. `help <command>` prints the other flags.

## Start an analysis

When there are no results, or they are too old for the question, offer a run:

1. Run `analyze --dry-run`. It costs nothing and prints the files and the cost of the last run.
2. Tell the user what it covers and costs, and start it only when they agree. A request to analyze is that agreement.
3. Run `analyze --wait` as a background command, or with `--timeout` below the limit of your shell tool. Exit code 3 means that the run goes on: read `analysis` later.

Exit code 2 means that no dashboard runs, or that it is too old. Pass the message on to the user.

## Fix findings

1. Read the files that a finding names, and check that it is true. Fix the ones that the user asked for. When a named file is a generated copy, fix its source and refresh the copy: a recheck before the refresh says still open.
2. Check the fixes with `recheck --wait`. A request to fix and verify is the agreement to its cost; else show `recheck --dry-run` and ask. It takes the findings whose files you changed. A finding that is still open comes with the reason.
3. Fixed in a file that the finding does not name, or fixed and only dismissed until now: `resolve` with a `--note` that says where, then `recheck --finding <id>` if the user wants a check.
4. Dismissed means "not a problem", never "fixed", and it is the user's decision in the dashboard. Report a finding that is wrong, and leave it open.

Done when each finding that you fixed is resolved, or you reported why it is not.

## Answer

- Report the time of the run with its findings. A run can be old: read the named file before you act on a finding.
- Change a memory file only when the user asks.

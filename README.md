# usage-meter

A Claude Code mod that measures what each task costs. After every answer it prints two dim
rows in the transcript, the task and the session so far:

```
usage-meter: Task     1m 12s AI time · 48.2k tokens (in 1.1k · out 3.4k · cache read 41.0k · cache write 2.7k) · 2 subagent runs · ≈$0.41
usage-meter: Session  9m 05s AI time · 310.6k tokens (…) · 4 tasks · ≈$2.87
```

and it writes every task to Markdown statistics on the computer it runs on: one file a
day, one a month, with totals by origin (interactive, headless, scheduled, desktop app,
…), by Jira ticket, by project and by model.

The mod adds nothing to what the model reads and makes no model calls of its own, so it
uses no tokens. Nothing leaves the computer.

## What is measured

- **Tokens** are the API's own counts for every turn of the task: the main loop's and
  each subagent's, a workflow's agents included.
- **AI time** is the time a model or a tool was working. Time a question or a plan
  approval waited for the person is left out.
- **Cost** is Claude Code's own estimate at list prices, the figure `/cost` shows, with
  each model at its own price. On a subscription it is not a charge.
- A **task** is one prompt and everything Claude did for it. A message added while Claude
  is still working is part of the same task.
- **Jira**: the issue keys a task is about, read from a Jira link or a known project's key
  in the prompt, from the issue a Jira tool call names, or from the git branch.
- **Origin**: whether a person typed the prompt, a headless run made it, or a scheduled
  job did (`scheduled · <job>`), so automated work can be told from a person's.

## Where the statistics are

In `statistics` inside Claude Code's configuration folder: `~/.claude/statistics` on macOS
and Linux, `%USERPROFILE%\.claude\statistics` on Windows.

```
statistics/
  README.md          every column explained (written once)
  2026-12.md         the month: a row a day
  2026-12/
    2026-12-16.md    the day: totals, breakdowns and a row a task
```

Each file ends with a comment block that holds its records, one JSON object a line. The
tables are redrawn from that block, and the block is what to read for statistics of your
own.

## Installing

Written for and tested on Claude Code 2.1.348; mods need 2.1.287 or later (desktop app
2.1.286). The mod runs in sessions on the computer itself: the terminal, the desktop app's
local sessions and VS Code. It does not run in cloud sessions, nor in the desktop app's
SSH or WSL sessions.

### From GitHub (recommended)

This repository is also the mod's marketplace. At the prompt of a terminal session:

```
/plugin install usage-meter --marketplace jyrgenhannus/usage-meter
```

Answer `y` to add the marketplace, then press Enter for the user scope, so every session
on the computer loads the mod. From a shell:

```
claude plugin install usage-meter --marketplace jyrgenhannus/usage-meter
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then
**Plugins**, **Add marketplace** with `jyrgenhannus/usage-meter`, then **Add plugin**. A mod
installed from a terminal at the user scope also loads in the desktop app's local sessions.

While the repository is private, the install works only for people who can read it on
GitHub and whose computer already holds a git credential for github.com (an SSH key, or
`gh auth login` followed by `gh auth setup-git`); the install never asks for one.

To update later: `claude plugin update usage-meter@usage-meter`.

### From a folder

To run a copy of this folder instead (for developing the mod), load it from a folder.
Use one way or the other, not both:

1. Copy this folder to `~/.claude/mods/usage-meter` (Windows:
   `%USERPROFILE%\.claude\mods\usage-meter`).
2. Add the folder to the `env` block of Claude Code's `settings.json`
   (`~/.claude/settings.json`, Windows: `%USERPROFILE%\.claude\settings.json`):

   ```json
   {
     "env": {
       "CLAUDE_CODE_PLUGIN_DIRS": "~/.claude/mods/usage-meter"
     }
   }
   ```

   If the variable is there already, add the folder to it after the platform's
   path-list separator: `;` on Windows, `:` on macOS and Linux.

3. Start a new session. Sessions that were already open keep running without the mod.

## Settings

Environment variables, read when a session starts. Set them in the `env` block of
`settings.json`, or in the environment of a job.

| Variable | What it does | Default |
| --- | --- | --- |
| `USAGE_METER_DIR` | The statistics folder: an absolute path, or one that starts with `~` | `statistics` in Claude Code's configuration folder |
| `USAGE_METER_PROMPT_CHARS` | How many characters of each prompt are kept as an excerpt (500 at most), credentials masked; `0` keeps none | `80` |
| `USAGE_METER_JIRA_PROJECTS` | Jira project keys known from the start, comma-separated (`ABC,DEMO`); their keys count in small letters too (`abc-12`), so a host name such as `db-2` counts as well | the projects seen in Jira links and Jira tool calls |
| `USAGE_METER_JOB` | The name of the scheduled job a session runs for: its tasks are filed as `scheduled · <name>` | on macOS, the launchd job's label |
| `USAGE_METER_USER` | The name written in each record | the system's user name |

A scheduled job that launchd does not start as its own (Task Scheduler, cron on any
system, a CI runner) names itself with `USAGE_METER_JOB`; on macOS a launchd job is
recognised by itself.

A folder in `USAGE_METER_DIR` spelled any other way (a relative path, `%USERPROFILE%\stats`)
is passed over, and the default folder is used. In `settings.json` write a Windows path
with forward slashes (`C:/stats`) or doubled backslashes (`C:\\stats`): a single
backslash makes the file invalid JSON.

## What is kept, and where

The statistics stay in the folder above, on the computer the session ran on. A task's
record holds:

- when the task began and ended, its AI time, its token counts (in all and by model) and
  its cost;
- the session's id and the task's number in the session;
- the account name on the computer (`USAGE_METER_USER` sets another), the system (macOS,
  Windows, Linux), how Claude Code was started and what drew the session (a terminal, the
  desktop app, an editor);
- the project folder, with the session's own home folder written as `~`, and the git branch;
- the origin, and the scheduled job's name where there is one;
- the Jira keys;
- the first characters of the prompt, with credentials masked by Claude Code's own mask
  before anything is stored. With `USAGE_METER_PROMPT_CHARS` set to `0` no excerpt is
  kept: the files hold nothing of the prompt but the Jira keys found in it.

Two things are kept outside the files. The Jira project keys seen in links and in Jira
tool calls go to Claude Code's own store for the mod, so that later sessions know them.
And while a session runs, its state holds the task being counted: the figures, the
prompt's excerpt, and the words of the prompt that may be Jira keys (`ABC-12`). A word
of that shape that the mask hides, as part of a credential, is not kept.

## Limits

- The cost is an estimate. Claude Code keeps one running total for a session, so the cost
  of a subagent that is still working when the next prompt begins is counted in the task
  that is current while it is spent. Its tokens are added to the task that started it.
- A background agent that is still working after a `/clear`: its tokens are added to the
  task that started it, and what it costs after the `/clear` is counted in the next task.
- Cloud sessions are not seen: the mod runs only where the session runs on the computer.
- A job that starts Claude Code with hooks or plugins turned off is not recorded.

A month's file can always be made again: delete it, and the next task writes it from the
days' files.

## Developing

```
claude plugin validate .
claude plugin test .
```

`hooks/register.ts` holds the hooks, `hooks/meter.ts` the counting, `hooks/ledger.ts` the
files, `hooks/jira.ts` and `hooks/origin.ts` what a task is about and where it came from.

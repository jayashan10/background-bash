# background-bash

Detached background shell jobs for [pi](https://github.com/badlogic/pi-mono).

`background-bash` adds a practical background runner to pi so long-running commands do not block your session. Jobs are launched in detached processes, rediscovered from disk after reloads, and scoped to the current project.

## What it adds

- `background_bash` tool for the agent
- `/bg` slash command for starting and managing jobs
- `/jobs` interactive jobs panel
- `!bg ...` user-bash shortcut
- footer/widget status for running jobs
- optional completion notifications

## Install

### Install from GitHub

```bash
pi install git:github.com/jayashan10/background-bash
```

Then reload pi:

```text
/reload
```

### Install from a local checkout

```bash
pi install ~/projects/background-bash
```

Or copy the extension directory directly into your global extensions folder:

```bash
mkdir -p ~/.pi/agent/extensions/background-bash
cp -R extensions/background-bash/* ~/.pi/agent/extensions/background-bash/
```

Then reload pi:

```text
/reload
```

## Usage

### Slash commands

```text
/bg
/bg start npm run dev
/bg status bg_1_ab12cd
/bg logs bg_1_ab12cd 100
/bg kill bg_1_ab12cd
/jobs
```

### User bash shortcut

```text
!bg npm run dev
!bg list
!bg status bg_1_ab12cd
!bg logs bg_1_ab12cd 100
!bg kill bg_1_ab12cd
```

If you use `!bg <command>` without a subcommand, it is treated as `start`.

### Agent tool

Ask pi things like:

- `run npm run dev in the background`
- `check the logs for the background server`
- `kill that background job`

The tool name is `background_bash` and it supports these actions:

- `start`
- `list`
- `status`
- `logs`
- `kill`

Example tool call:

```json
{
  "action": "start",
  "command": "npm run dev",
  "name": "frontend dev server",
  "notifyOnCompletion": true
}
```

## Behavior

- Jobs are spawned through your shell with `bash -lc ...` in a detached process.
- Jobs persist across pi reloads and session changes because status is stored on disk.
- Job state is scoped by project. Inside a git repo, the git root is used; outside a git repo, the current working directory is used.
- Logs and status files live under `~/.pi/agent/background-bash/<project-key>/`.
- `/jobs` gives you an interactive picker for viewing status, tailing logs, and killing running jobs.
- Completed jobs remain visible until cleanup. Old finished jobs are pruned automatically.
- Completion notifications can be enabled or disabled per job with `notifyOnCompletion`.

## When this is useful

- dev servers
- file watchers
- long builds
- tailing logs while continuing other work
- any command that should keep running while you keep chatting with pi

## Repo layout

```text
extensions/
  background-bash/
    index.ts
```

This repository is structured as a pi package, so you can install it directly from GitHub with `pi install`.

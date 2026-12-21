[![CI](https://github.com/Kumar123ips/night-warden/actions/workflows/ci.yml/badge.svg)](https://github.com/Kumar123ips/night-warden/actions/workflows/ci.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=Kumar123ips_night-warden&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=Kumar123ips_night-warden)

# night-warden

**Demo video (2:49):** https://youtu.be/FtD2eYdj1Yg

Overnight AI agents (Omega + Tirion + SonarQube) for the WeMakeDevs Night Shift hackathon.

A team of agents built on Future AGI's Omega framework (`@future-agi/omega-core`, `-sdk`, `-memory`)
works through the night on our fork of expressjs/express and fixes SonarQube issues one small,
safe fix at a time.

## What the agents do

| Agent | Job |
| --- | --- |
| **Scout** | Fetches open SonarQube issues, keeps the small and safe ones (by rule and severity), ranks them and queues them. Omega writes a one-sentence safety note per issue; if the model fails, rule-based notes are used. |
| **Fixer** | Takes one queued issue, makes a branch, hands the change to **Tirion**, then runs the target repo's tests. Empty diffs and failing tests are rejected. |
| **Gatekeeper** | Commits, pushes and opens the PR, waits for the SonarQube quality gate on the PR, and merges only if the gate passes. |
| **Reviewer** | Omega engine only: an Omega agent that writes a short review of the change and posts it on the PR. It cannot merge or block; the quality gate alone decides. |
| **Reporter** | Writes the morning report (Markdown and HTML) from the state and the night's log. Omega writes the one-line headline. |

## Architecture

```mermaid
flowchart LR
  S[Scout<br/>SonarQube issues] --> F[Fixer<br/>Omega agent]
  F -->|every code change| T[Tirion<br/>coding agent]
  T --> X[npm test<br/>in the target repo]
  X -->|pass| G[Gatekeeper<br/>commit, push, open PR]
  X -->|fail| R[rejected]
  G --> Q{SonarQube PR gate}
  Q -->|OK| M[merge]
  Q -->|ERROR or timeout| R
  M --> P[Reporter<br/>morning report]
  R --> P
```

### Omega engine (default): the `fix-issue` workflow

With `NIGHT_ENGINE=omega` each issue runs as a durable Omega workflow (`src/workflow/fix-issue.js`),
one thread per issue key. Omega checkpoints after every node into `state/omega-runs.json`.

```mermaid
flowchart LR
  Q[queued issue] --> FX[fixer<br/>Tirion + tests]
  FX --> D{decide-tests}
  D -->|pass| O[gatekeeper-open<br/>commit, push, PR]
  D -->|fail, skipped, retry| REC[record]
  O --> GW[gate-wait<br/>SonarQube PR gate]
  GW -->|OK| RV[reviewer<br/>Omega agent]
  GW -->|timeout| REC
  RV --> MR[merge-or-reject]
  MR --> REC
  REC --> P[Reporter]
  FX -.checkpoint after each node.-> CK[(state/omega-runs.json)]
  O -.-> CK
  GW -.-> CK
  MR -.-> CK
  REC -.-> PR[(state/progress.json)]
```

`state/progress.json` stays the record the Scout and Reporter read. `NIGHT_ENGINE=classic` runs the
older Fixer then Gatekeeper loop instead (no workflow, no checkpoint store). If a loop iteration
makes no progress (nothing finished, no sleep), the night loop sleeps one minute before trying again.

Omega agents never edit code themselves: the Fixer hands **every** code change to Tirion, which works
in its own branch of the target repo. Nothing reaches the base branch without passing the tests and
**SonarQube gating every merge**: the Gatekeeper merges a PR only when its quality gate is `OK`.
A gate error or timeout leaves the issue rejected (or the PR open for a human) and says why in the report.

Progress is kept crash-safe in `state/progress.json` (atomic write + rename), so a restart resumes
the unfinished issue at its step and never redoes a finished one.

## Setup

1. Install Node.js 22 and run `npm install`.
2. `cp .env.example .env` and fill in the target repo (`TARGET_REPO_DIR`, `TARGET_GITHUB_REPO`,
   `TARGET_BASE_BRANCH`) and SonarQube settings (`SONAR_TOKEN`, `SONAR_PROJECT_KEY`, `SONAR_ORG`).
   `.env` is git-ignored; the token is never written to logs.
3. `gh auth login`: the Gatekeeper uses the GitHub CLI to open and merge PRs.
4. Install and sign in to `tirion`: the coding agent the Fixer calls.
5. `omega login --reuse`: reuses the signed-in CLI session for the agents' model calls
   (`OMEGA_BACKEND` defaults to `claude-code`, so no API key is needed).

```bash
npm test               # unit tests (node:test)
npm run coverage       # tests with c8; writes coverage/lcov.info
```

## Run a night shift

```bash
npm start              # same as npm run night
```

It runs until `MAX_FIXES_PER_NIGHT` (default 20) PRs are merged or `RUN_HOURS` (default 7) have
passed, then writes the morning report. Ctrl-C (SIGINT/SIGTERM) pauses cleanly; run `npm start` again to continue.

## Pull-the-plug test

1. Start `npm start` and wait until an issue is mid-fix (see `runs/night-<date>.log`).
2. Kill it hard: `kill -9 <pid>` (or pull the power).
3. Run `npm start` again. The log shows `RESUMING after crash: ...`, the unfinished issue continues
   from its saved step, and finished issues are not redone. The report counts restarts and resumes.
   With the Omega engine the log names the checkpoint, e.g. `RESUMING after crash: KEY (omega checkpoint gatekeeper-open)`:
   the thread continues after its last finished node, so there is no second Tirion run and no second PR.
   Set `NIGHT_ENGINE=omega` (default) or `NIGHT_ENGINE=classic` in `.env` to pick the engine.

## How it stays honest

Suppression comments (`NOSONAR`, `eslint-disable`, `noinspection`, `@ts-ignore`, `@ts-expect-error`) are rejected: if Tirion only silences a rule, the change is discarded and the issue is skipped, never committed. The Morning Report counts only the shift's own work; merges from earlier shifts appear as one "Already merged before this shift" line.

## Logs and reports

- `runs/night-<YYYY-MM-DD>.log`: one readable line per event; `runs/night-<YYYY-MM-DD>.jsonl`: the same as JSON.
  Secrets are redacted. `runs/` is committed as proof of the run.
- `runs/morning-report-<date>.md` and `.html` (one self-contained page, readable on a phone).
  Regenerate from existing logs with `npm run report`.
- `state/progress.json` and `state/shift.json`: crash-safe progress (git-ignored).
- `prompts/`: the prompts used to build the project; `prompts/logs/` holds their run logs.

## Tools used

- **Tirion**: the main builder. The project was built with it from the prompts in `prompts/`, and it makes every code fix at night.
- **Omega** (Future AGI): the agent framework for Scout, Fixer, Gatekeeper and Reporter.
- **SonarQube Cloud**: finds the issues and gates every merge.
- **Claude Code**: used only to write these prompts and the setup scripts.

## License

MIT © 2026 Team Graveyard

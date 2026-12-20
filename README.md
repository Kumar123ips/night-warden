[![CI](https://github.com/Kumar123ips/night-warden/actions/workflows/ci.yml/badge.svg)](https://github.com/Kumar123ips/night-warden/actions/workflows/ci.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=Kumar123ips_night-warden&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=Kumar123ips_night-warden)

# night-warden

Overnight AI agents (Omega + Tirion + SonarQube) for the WeMakeDevs Night Shift hackathon.

A team of agents built on Future AGI's Omega framework (`@future-agi/omega-core`, `-sdk`, `-memory`)
works through the night on our fork of expressjs/express and fixes SonarQube issues one small,
safe fix at a time:

- **scout** finds fixable SonarQube issues and queues them;
- **fixer** makes one fix on its own branch, runs the tests and opens a pull request;
- **gatekeeper** merges it only when the quality gate and CI pass;
- **reporter** writes the morning report.

Progress is kept crash-safe in `state/progress.json`, and every night is logged to
`runs/night-<YYYY-MM-DD>.log` and `.jsonl`, which are committed as proof of the run.

## Setup

```bash
npm install
cp .env.example .env   # fill in the target repo and SonarQube settings
npm start              # the night shift (agents are stubs for now)
npm test               # unit tests (node:test)
npm run coverage       # tests with c8; writes coverage/lcov.info
```

Requires Node.js 22. `OMEGA_BACKEND` defaults to `claude-code`, the locally signed-in Claude Code
CLI, so no API key is needed.

## License

MIT © 2026 Team Graveyard

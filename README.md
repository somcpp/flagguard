<div align="center">

# 🛡️ FlagGuard

**An AI agent that takes risky code from pull request to safe production, using [Flagsmith](https://flagsmith.com) feature flags.**

It acts on its own when that makes things _safer_, and asks a human whenever it would put more users at risk.

[![CI](https://github.com/somcpp/flagguard/actions/workflows/ci.yml/badge.svg)](https://github.com/somcpp/flagguard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
[![Demo video](https://img.shields.io/badge/▶_Demo-YouTube-red?logo=youtube)](https://youtu.be/Axa3cjTbVEU)

</div>

---

## See it in action

### ▶️ Demo video

[![FlagGuard Agent demo video](https://img.youtube.com/vi/Axa3cjTbVEU/hqdefault.jpg)](https://youtu.be/Axa3cjTbVEU)

<sub>Click to watch on YouTube: a pull request reviewed, a rollout approved by a human, and a bad release rolled back by the agent on its own.</sub>

**A bad release, caught and rolled back by the agent on its own.** A bug was injected into the new checkout
while it was live for part of the users. The new code's error rate split away from the old code's,
and about 10 seconds later FlagGuard switched the flag off in Flagsmith and explained why:

![FlagGuard dashboard: rolled back automatically after detecting a regression](docs/images/dashboard-auto-rollback.jpg)

**Every pull request gets a release review.** Rules plus AI score the risk (the AI can raise it, never
lower it), the flag is created in Flagsmith, and the report says which steps are automatic and which need a
human. A live example is [pull request #1](https://github.com/somcpp/flagguard/pull/1):

![FlagGuard review on a pull request](docs/images/pr-review.jpg)

## Try it in one command

```bash
npm install
npm run demo
```

This builds everything and starts the demo shop (http://localhost:3000), steady checkout traffic, and the
dashboard with the agent loop (http://localhost:4000), all in one terminal. No account or `.env` is needed:
without Flagsmith keys it runs **offline**. With `FLAGSMITH_API_KEY`, `FLAGSMITH_PROJECT_ID` and
`FLAGSMITH_SERVER_KEY` in `.env` it drives **real Flagsmith flags**. Then:

1. Dashboard → **Propose next stage**, then **Approve** (you are the human in the loop)
2. Shop → **Inject bug into new checkout**
3. Watch the agent roll the flag back on its own within about 10 seconds

`npm run demo -- --offline` forces offline mode, `--keep` keeps the previous timeline, `--rps <n>` sets the
traffic rate. Ctrl+C stops everything.

## The problem

Feature flags are the safest way to ship risky changes, but only if someone does the chores:
spot the risky change, create the flag in every environment, wrap the code, ramp the rollout,
watch the metrics, kill it at 2 a.m. when errors spike, and finally delete the flag.

Teams skip steps. Risky code ships unflagged, rollouts jump from 0% to 100%, and stale
flags pile up.

## What FlagGuard does

| Stage          | What happens                                                                                                                                                      | Who decides                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| **1. Guard**   | Reads every PR diff, scores risk (payments, auth, migrations…), creates a flag in Flagsmith (on in dev, off in prod) and suggests a patch that wraps the new code | 🤖 Agent                                   |
| **2. Rollout** | Ramps production exposure 5% → 25% → 50% → 100% using Flagsmith percentage-split segments                                                                         | 🧑 **Human approves each step**            |
| **3. Watch**   | Compares error rate and latency of users on the new code vs the old code. On a regression it **kills the flag immediately** and posts an incident report          | 🤖 Agent                                   |
| **4. Cleanup** | Once a flag has been at 100% everywhere long enough, AI removes it from the code in a PR; archiving it in Flagsmith needs approval                                | 🤖 opens PR · 🧑 merges + approves archive |

### The autonomy principle

> **The agent may act alone only when an action reduces risk.**
> Creating a disabled flag or killing a misbehaving one is always safe, so it's automatic.
> Anything that exposes more real users to new code needs a human.

This isn't just a convention. It's enforced in the policy schema: configuring
`advance_rollout: auto` is a **validation error** unless you explicitly set
`autonomy.allowUnsafe: true`, and the kill switch can never be disabled.

## How it uses Flagsmith

- **Features** are created idempotently via the Admin API, disabled by default.
- **Environments** each get their own state: on in Development, gated in Production.
- **Feature-specific segments** with `PERCENTAGE_SPLIT` rules drive gradual rollouts.
  Flagsmith hashes identities consistently, so users who had the feature at 5% keep it at 25%.
- **Segment overrides** are updated read-modify-write, so your team's own overrides
  (such as "internal users") are never clobbered.
- The **unified flag-state API** (`/api/__future__/…/features/{id}/`) works with and without
  v2 feature versioning.

## Status

FlagGuard is being built in phases during the
[Flagsmith hackathon](https://www.wemakedevs.org/hackathons/flagsmith) (Track 02: AI Agents & Feature Flags).

- [x] **Phase 1: Core.** Policy schema, autonomy engine, typed Flagsmith client, rollout primitives, kill switch
- [x] **Phase 2: Demo app.** A shop app wired to Flagsmith (local evaluation), a traffic simulator, per-cohort health metrics and chaos injection
- [x] **Phase 3: Rollout engine.** Staged rollouts with approval gates, cohort-based health guardrails, automatic kill switch, audit log, `flagguard` CLI
- [x] **Phase 4: Guard.** PR risk analysis (rules + AI), inline code suggestions that wrap the change, GitHub Action, `/flagguard` PR commands
- [x] **Phase 5: Dashboard.** Local web UI: approvals, rollout stages, new-vs-old health charts, the agent's activity, and the agent loop built in
- [x] **Phase 6: Cleanup.** Finds flags fully on for longer than the policy allows, removes them from the code with AI (validated, self-correcting) in a pull request, then archives them in Flagsmith with human approval

## Repository layout

```
packages/
  core/        @flagguard/core: policy, autonomy, Flagsmith client, rollout engine, guardrails, audit log
  cli/         @flagguard/cli: the `flagguard` command
examples/
  shop/        demo storefront + traffic simulator (the app FlagGuard protects)
docs/
  architecture.md
flagguard.example.yml   annotated policy file
```

## Getting started (development)

```bash
git clone https://github.com/somcpp/flagguard.git
cd flagguard
npm install
npm run check        # format, lint, typecheck, test
```

Copy `.env.example` to `.env` and fill in your Flagsmith **Organisation API key**
(Organisation Settings → API Keys) and project ID. AI keys are optional: add
comma-separated `GROQ_API_KEYS` and/or `GEMINI_API_KEYS`, or nothing for rules-only
reviews. Run `npm run flagguard -- doctor` to check every key and model.

## Try the demo shop

```bash
npm run build
npm run shop      # http://localhost:3000
npm run traffic   # second terminal: steady checkout traffic
```

Works offline out of the box. Add `FLAGSMITH_SERVER_KEY` to `.env` to evaluate the flag with
Flagsmith. Click **Inject bug into new checkout** and watch the new-checkout cohort's error
rate climb while the legacy cohort stays healthy. See [examples/shop](examples/shop).

## Watch the agent save production (2 minutes, no account needed)

Three terminals from the repository root, after `npm install && npm run build`:

```bash
# 1. the app being protected
npm run shop
# 2. real traffic
npm run traffic
# 3. the agent
alias fg='npm run -s flagguard -- --offline http://localhost:3000 --policy examples/shop/flagguard.yml'
fg propose fg_new_checkout        # 🤖 "Start rollout at 5%?"  → pending approval
fg approve fg_new_checkout        # 🧑 you approve
fg advance fg_new_checkout --force  # 🧑 25%
fg watch fg_new_checkout          # 🤖 watching cohort health every 5s
```

Now click **Inject bug into new checkout** at http://localhost:3000. Within one check:

```
25%  UNHEALTHY  new: 41 req, 36.6% err, p95 315ms  │  old: 122 req, 0.0% err, p95 108ms
 🛑 KILL SWITCH PULLED: fg_new_checkout is OFF in Production
   36.6% errors on new code vs 0.0% on old code (max 2x); p95 315ms on new code vs 108ms on old code (max 1.5x)
```

`fg audit fg_new_checkout` shows the full story: who proposed, who approved, and why the agent
killed it. Drop `--offline` and the exact same commands drive Flagsmith via the Admin API.
See the [CLI reference](packages/cli).

## Cleanup: no flag left behind

Old flags are tech debt: dead code paths nobody dares to delete. Once a flag has been on for 100% of users
in every environment for `cleanup.staleAfterDays` (from FlagGuard's history, or Flagsmith's own
`last_modified` date), FlagGuard removes it:

```bash
npm run flagguard -- cleanup scan                       # which flags are ready, and where they are used
npm run flagguard -- cleanup propose fg_dark_mode       # preview the AI's removal as a diff
npm run flagguard -- cleanup propose fg_dark_mode --open-pr
```

1. **Finds every reference** with `git grep` (docs, lockfiles and `flagguard.yml` are skipped).
2. **Rewrites each file as if the flag were always on**: keep the new path, delete the old one and the check.
   Every rewrite is validated (the flag must be gone, and the file can't be gutted), with one self-correction
   attempt. If any file fails, nothing is proposed, so the flag is never left half-removed.
3. **Opens a pull request** on a new branch. That's safe, so it's automatic, and a human reviews and merges.
4. **Asks to archive the flag in Flagsmith.** Archiving removes a safety net, so it needs a human:
   `/flagguard archive` on the PR, **Approve archive** in the dashboard, or `flagguard approve <flag>`.

The **FlagGuard cleanup** workflow (`.github/workflows/flagguard-cleanup.yml`, manual by default) runs the same
thing in CI with `mode: cleanup`.

## Dashboard

```bash
npm run flagguard -- --metrics http://localhost:3000 dashboard --watch   # http://localhost:4000
```

One screen for a rollout:

- **Incident banner:** when the agent rolls a flag back, it says why, with the numbers.
- **Approvals:** the agent's pending request with **Approve** and **Reject**. Approving re-checks health first.
- **Rollout:** current exposure, the stage stepper, time in stage, and state in every environment.
- **Health:** error rate and p95 latency for users on the **new code vs the old code** over the same
  window, with the kill threshold and the current delta. A cohort with no traffic shows "no traffic",
  never a fake 0.
- **Activity:** every decision from the audit log, filterable by agent or people.

`--watch` runs the agent loop inside the dashboard, so it checks health and pulls the kill switch on
its own. It binds to localhost only, and state changes require a custom header (CSRF-safe), go through
a single queue (a double-clicked Approve applies once), and are recorded with the approver's name.

## Configuration

Drop a `flagguard.yml` in your repository root (or `.github/`). Every field is optional
except `version`. See [`flagguard.example.yml`](flagguard.example.yml) for all options.

```yaml
version: 1
rollout:
  stages: [5, 25, 50, 100]
  minStageMinutes: 10
guardrails:
  maxErrorRate: 0.05 # absolute ceiling for users on the new code
  maxErrorRateRatio: 2 # kill if 2x worse than users on the old code
autonomy:
  actions:
    advance_rollout: approval # "auto" is rejected unless allowUnsafe: true
    kill_flag: auto
```

## Use it on your pull requests (GitHub Action)

```yaml
# .github/workflows/flagguard.yml
name: FlagGuard
on:
  pull_request:
    types: [opened, synchronize, reopened]
  issue_comment:
    types: [created]
permissions:
  contents: read
  pull-requests: write
  issues: write
jobs:
  guard:
    if: github.event_name == 'pull_request' || (github.event.issue.pull_request && startsWith(github.event.comment.body, '/flag'))
    runs-on: ubuntu-latest
    steps:
      - uses: somcpp/flagguard@v1
        with:
          flagsmith-api-key: ${{ secrets.FLAGSMITH_API_KEY }} # Organisation API key
          flagsmith-project-id: ${{ secrets.FLAGSMITH_PROJECT_ID }}
          # optional AI review; keys are comma-separated, keyhopper fails over between them
          groq-api-keys: ${{ secrets.GROQ_API_KEYS }}
          gemini-api-keys: ${{ secrets.GEMINI_API_KEYS }}
```

On every pull request FlagGuard:

1. **Scores risk** with your `flagguard.yml` rules (deterministic, explainable), then asks the AI
   for a second opinion. **The AI can raise the score but never lower it**. Through
   [keyhopper](https://github.com/somcpp/keyhopper), a rate-limited key or overloaded provider
   (e.g. Groq) hops to the next key, model or provider (e.g. Gemini), and only if every one is
   down does the review fall back to rules.
2. **Creates the flag** in Flagsmith when the change is risky: on in non-production, off in production.
3. **Posts one living report** (updated on every push), plus **one-click code suggestions** that
   wrap the new code in the flag. Suggestions are only posted on lines the PR added.
4. **Takes commands** from owners, members and collaborators:
   `/flagguard status`, `/flagguard approve` (next stage, health-checked), `/flagguard reject`,
   `/flagguard kill`.

Without Flagsmith secrets (for example on PRs from forks) it reviews and comments, but changes nothing.
Run the same review locally with `flagguard guard --base main`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)

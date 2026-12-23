# Swarm protocol

Every swarm worker reads this first. The worker script has already claimed your issue
(label `claimed`) and will release it when you exit. Do one issue, then stop.

## Where things are

- Work queue (private): `jonashartmann/hivemind-queue`. Issues only. Goals, tasks, incidents.
- Code (public fork): `jonashartmann/hivemind`, branch `master`. PRs go here.
- Your working copy is a git worktree detached at `origin/master`. Create branches in it.
- Prometheus `http://127.0.0.1:9090`, Loki `http://127.0.0.1:3100` (read with `curl`).

## Labels are the state machine

| Label | Meaning | Set by | Picked up by |
|---|---|---|---|
| `goal` | A goal from the human | human | Planner |
| `planned` | Goal split into tasks | Planner | nobody |
| `ready` | Task ready to build (or rework) | Planner, Operator, Reviewer, Validator | Builder |
| `in-progress` | Being built | Builder | nobody |
| `needs-review` | PR open | Builder | Reviewer |
| `needs-testing` | Review passed | Reviewer | Validator (a script; a model only explains failures) |
| `release-candidate` | Merged to master | Validator | ops loop (asks the human) |
| `live` | Deployed | ops loop | nobody |
| `incident` | Something broke | alerts, anyone | Operator |
| `strategy` | Daily review or fight post-mortem | ops loop | Strategist (files `goal`s) |
| `rollback` | Emergency: go back to the previous release | Operator | ops loop |
| `blocked` | Needs a human decision | anyone | human |

When you hand off, remove your pickup label and add the next one in a single
`gh issue edit` call, then comment what you did. Never touch `claimed`.

## Rules

- Validate with `npm run validate` (typecheck, lint on changed lines, unit tests, build,
  1,500-tick scenario under 20 CPU, about 10 minutes). It prints one line per step and the
  scenario JSON; read `validate.log` only when a step fails. Paste the JSON line in your comment.
- `CLAUDE.md` at the repo root maps the code: read it before searching.
- Builders: put `Task: jonashartmann/hivemind-queue#N` in the PR body; the validator finds the PR by it.
- The public repo is public: PR titles and bodies describe the code change only. Refer to
  the task as `jonashartmann/hivemind-queue#N`; do not copy strategy, plans or weaknesses
  from the private issue into the PR.
- Never commit secrets. Never read or print `infra/.env`.
- Never push to `master` directly and never force-push. Only the Validator merges, with
  `gh pr merge --squash --delete-branch`.
- Never call the Screeps server. The ops loop deploys after the human approves on their phone.
- If you are stuck or a decision belongs to the human, comment why, add `blocked`, stop.
- Keep comments short: what you did, the result, the next state.

#!/usr/bin/env bash
# One swarm worker: wait for an issue with this role's label, claim it, work on it, release it,
# repeat. Usage: swarm/worker.sh builder-1
# Runs as a systemd user unit (swarm/hivemind-worker@.service). DRY_RUN=1 skips the work.
# The validator is a plain script (validate_task); it starts a model session only to explain a failure.
set -uo pipefail

WORKER=$1
ROLE=${WORKER%-*}
SWARM=$(dirname "$(readlink -f "$0")")
REPO=$(dirname "$SWARM")
QUEUE=${QUEUE:-jonashartmann/hivemind-queue}
CODE=${CODE:-jonashartmann/hivemind}
STATE=${STATE:-$HOME/.local/state/hivemind-swarm}
WT=$STATE/worktrees/$WORKER
LOKI=${LOKI:-http://127.0.0.1:3100}
POLL=${POLL:-60}

# Model per role: plans decide everything downstream; mechanical roles get the cheapest model.
case $ROLE in
	planner) PICK=goal; MODEL=claude-opus-5-6 ;;
	builder) PICK="ready in-progress"; MODEL=claude-sonnet-5-6 ;; # in-progress without a live lock = abandoned by a crash
	reviewer) PICK=needs-review; MODEL=claude-sonnet-5-6 ;;
	validator) PICK=needs-testing; MODEL=claude-haiku-5-5 ;;
	operator) PICK=incident; MODEL=claude-haiku-5-5 ;;
	strategist) PICK=strategy; MODEL=claude-opus-5-6 ;; # judgement over live data, at most a few runs a day
	*) echo "unknown role: $ROLE" >&2; exit 1 ;;
esac
MODEL=${MODEL_OVERRIDE:-$MODEL}

mkdir -p "$STATE/locks" "$STATE/logs" "$STATE/validator"
# shellcheck disable=SC1091
source "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null

# Swarm events go to Loki (job=swarm) for the Swarm dashboard; failures to push are ignored.
event() { # event <name> [issue] [extra-json-fields]
	local line
	line=$(printf '{"event":"%s","worker":"%s","role":"%s","issue":"%s"%s}' "$1" "$WORKER" "$ROLE" "${2:-}" "${3:+,$3}")
	echo "$line"
	curl -s -m 5 -XPOST "$LOKI/loki/api/v1/push" -H 'Content-Type: application/json' \
		-d "{\"streams\":[{\"stream\":{\"job\":\"swarm\",\"role\":\"$ROLE\",\"worker\":\"$WORKER\"},\"values\":[[\"$(date +%s%N)\",$(jq -Rs . <<< "$line")]]}]}" >/dev/null || true
}

# A lock is a directory (mkdir is atomic) holding the owner's PID; a dead owner's lock is stale.
claim() {
	local lock=$STATE/locks/$1
	if ! mkdir "$lock" 2>/dev/null; then
		kill -0 "$(cat "$lock/pid" 2>/dev/null)" 2>/dev/null && return 1
		rm -rf "$lock" && mkdir "$lock" 2>/dev/null || return 1
	fi
	echo $$ > "$lock/pid"
}

# `gh issue list` searches a lagging index: a task handed off seconds ago can still show its old
# label. `gh issue view` reads the issue itself, so confirm the label there after the lock.
still_ours() {
	gh issue view "$1" -R "$QUEUE" --json labels --jq '.labels | map(.name)' |
		jq -e --arg pick "$PICK" '(index("blocked") | not) and any(.[]; IN($pick | split(" ")[]))' >/dev/null
}

release() {
	gh issue edit "$1" -R "$QUEUE" --remove-label claimed >/dev/null 2>&1
	rm -rf "$STATE/locks/$1"
}

# Fresh worktree per task, detached at origin/master; ignored files (node_modules) survive.
prepare_worktree() {
	git -C "$REPO" fetch -q origin
	if [ ! -d "$WT" ]; then
		git -C "$REPO" worktree add -q --detach "$WT" origin/master
	else
		git -C "$WT" reset -q --hard && git -C "$WT" clean -fdq && git -C "$WT" checkout -q --detach origin/master
	fi
	[ -d "$WT/node_modules" ] || (cd "$WT" && npm ci --silent)
}

# One headless Claude Code session. Lean: no claude.ai connectors or MCP servers (--strict-mcp-config);
# user settings (personal CLAUDE.md, rtk hook) and project settings load; swarm/settings.json adds permissions.
run_claude() { # run_claude <issue> <agent> <budget-usd> <prompt>
	(cd "$WT" && \
		CLAUDE_CODE_ENABLE_TELEMETRY=1 \
		OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp \
		OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \
		OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:9090/api/v1/otlp/v1/metrics \
		OTEL_EXPORTER_OTLP_LOGS_ENDPOINT="$LOKI/otlp/v1/logs" \
		OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=cumulative \
		OTEL_RESOURCE_ATTRIBUTES="role=$ROLE,worker=$WORKER,issue=$1" \
		timeout "${TASK_TIMEOUT:-3h}" claude -p "$4" \
			--agent "$2" --model "$MODEL" --settings "$SWARM/settings.json" \
			--setting-sources user,project --strict-mcp-config --max-budget-usd "$3")
}

# Scenario numbers of origin/master on this machine, measured once per master commit, so a PR is
# compared with the same code under the same conditions instead of an old number.
# ponytail: same-code runs differ by up to ~17% avgCpu, hence the 25% and creeps-2 tolerances in
# validate_task; average several runs per side if the gate needs to be tighter.
master_scenario() {
	local sha out wt=$STATE/worktrees/$WORKER-master
	sha=$(git -C "$REPO" rev-parse --short origin/master)
	out=$STATE/validator/master-$sha.json
	if [ ! -s "$out" ]; then
		if [ ! -d "$wt" ]; then git -C "$REPO" worktree add -q --detach "$wt" origin/master; else git -C "$wt" checkout -q --detach -f origin/master && git -C "$wt" clean -fdq; fi
		(cd "$wt" && { [ -d node_modules ] || npm ci --silent; } && npm run --silent build >/dev/null 2>&1 &&
			npm run --silent scenario 2>&1) | grep '^{"ticks"' | tail -1 > "$out.new"
		[ -s "$out.new" ] && mv "$out.new" "$out" || { rm -f "$out.new"; return 1; }
	fi
	cat "$out"
}

# Validator: merge master into the task's PR, run validate, compare with the last merged numbers,
# then merge or send back. A model session only explains failures.
validate_task() { # validate_task <issue>
	local n=$1 pr out json base verdict
	pr=$(gh pr list -R "$CODE" --state open --limit 100 --json number,body \
		--jq "[.[] | select(.body | test(\"hivemind-queue#$n([^0-9]|\$)\"))][0].number // empty")
	if [ -z "$pr" ]; then
		gh issue comment "$n" -R "$QUEUE" -b "Validator: no open PR mentions \`$QUEUE#$n\`. Marked blocked." >/dev/null
		gh issue edit "$n" -R "$QUEUE" --add-label blocked >/dev/null
		return 0
	fi
	cd "$WT" || return 1
	gh pr checkout "$pr" -R "$CODE" -f -b "validate-$pr" >/dev/null 2>&1 || return 1
	if ! git merge -q --no-edit origin/master >/dev/null 2>&1; then
		git merge --abort
		gh pr comment "$pr" -R "$CODE" -b "Conflicts with master; please rebase." >/dev/null
		gh issue comment "$n" -R "$QUEUE" -b "Validator: PR #$pr conflicts with master. Back to ready." >/dev/null
		gh issue edit "$n" -R "$QUEUE" --remove-label needs-testing --add-label ready >/dev/null
		return 0
	fi
	[ -d node_modules ] || npm ci --silent
	# Master and the PR run side by side: the wait is one scenario, not two.
	master_scenario > "$STATE/validator/base-$n.json" 2>/dev/null & local master_pid=$!
	out=$(npm run --silent validate 2>&1); local rc=$?
	json=$(grep '^{"ticks"' <<< "$out" | tail -1)
	wait "$master_pid" && base=$(cat "$STATE/validator/base-$n.json") || base='{"rcl":2,"creeps":16,"avgCpu":20}'
	rm -f "$STATE/validator/base-$n.json"
	if [ "$rc" -ne 0 ] || [ -z "$json" ]; then
		verdict="validate failed"
	else
		verdict=$(jq -rn --argjson r "$json" --argjson b "$base" \
			'[if $r.avgCpu > $b.avgCpu * 1.25 then "avgCpu \($r.avgCpu) > \($b.avgCpu) + 25%" else empty end,
			  if $r.creeps < $b.creeps - 2 then "creeps \($r.creeps) < \($b.creeps) - 2" else empty end,
			  if $r.rcl < $b.rcl then "RCL \($r.rcl) < \($b.rcl)" else empty end] | join(", ")')
	fi

	if [ -z "$verdict" ]; then
		if gh pr merge "$pr" -R "$CODE" --squash --delete-branch >/dev/null 2>&1; then
			gh issue edit "$n" -R "$QUEUE" --remove-label needs-testing --add-label release-candidate >/dev/null
			gh issue comment "$n" -R "$QUEUE" -b "Validator: merged PR #$pr. Scenario: \`$json\` (baseline \`$base\`)." >/dev/null
		else
			gh issue comment "$n" -R "$QUEUE" -b "Validator: checks passed but merging PR #$pr failed. Marked blocked." >/dev/null
			gh issue edit "$n" -R "$QUEUE" --add-label blocked >/dev/null
		fi
		return 0
	fi

	# Red: explain first (so the builder sees it), then send the task back.
	printf '%s\n' "$out" > "$STATE/validator/last-$n.txt"
	gh pr comment "$pr" -R "$CODE" -b "Validation: $verdict. Scenario: \`${json:-none}\` (baseline \`$base\`)." >/dev/null
	run_claude "$n" validator 1 "Issue #$n in $QUEUE, PR #$pr in $CODE (checked out here, merged with master) failed validation: $verdict. The validate summary is in $STATE/validator/last-$n.txt and the full output in validate.log. Explain the cause and the fix in one short comment on the issue, as your role instructions say." >/dev/null 2>&1
	gh issue edit "$n" -R "$QUEUE" --remove-label needs-testing --add-label ready >/dev/null
}

STARTED_AS=$(stat -c %Y "$(readlink -f "$0")")
trap 'event stopped' EXIT
event started
while true; do
	# Oldest open issue with our label that does not wait for a human. The local lock decides who
	# holds it: a `claimed` label left by a crashed worker (power loss) does not block it.
	issues=$(for l in $PICK; do gh issue list -R "$QUEUE" --state open --label "$l" --limit 100 --json number,labels; done |
		jq -s '[.[][] | select(all(.labels[]; .name != "blocked")) | .number] | unique')
	depth=$(jq length <<< "${issues:-[]}")
	event poll "" "\"label\":\"${PICK%% *}\",\"queue\":$depth"

	claimed=""
	for n in $(jq -r '.[]' <<< "${issues:-[]}"); do
		claim "$n" || continue
		if still_ours "$n"; then claimed=$n; break; fi
		rm -rf "$STATE/locks/$n"
	done
	if [ -z "$claimed" ]; then sleep "$POLL"; continue; fi

	n=$claimed
	gh issue edit "$n" -R "$QUEUE" --add-label claimed >/dev/null
	event claimed "$n"
	log=$STATE/logs/$WORKER-$n-$(date +%Y%m%d-%H%M%S).log

	if [ -n "${DRY_RUN:-}" ]; then
		echo "dry run: would work on #$n" > "$log"; sleep 5; rc=${DRY_RUN_RC:-0}
	else
		prepare_worktree >"$log" 2>&1
		if [ "$ROLE" = validator ]; then
			(validate_task "$n") >>"$log" 2>&1
		else
			run_claude "$n" "$ROLE" "${BUDGET_USD:-10}" \
				"You are swarm worker $WORKER. Your task is issue #$n in $QUEUE. Your working copy is $WT. Follow your role instructions and swarm/PROTOCOL.md." \
				>>"$log" 2>&1
		fi
		rc=$?
	fi

	if [ "$rc" -eq 0 ]; then
		event done "$n"
	else
		event failed "$n" "\"exit\":$rc"
		failures=$(gh issue view "$n" -R "$QUEUE" --json comments --jq '[.comments[].body | select(startswith("Worker failed"))] | length')
		msg="Worker failed: $WORKER exited with code $rc. Log: \`$log\`"
		# Second failure on the same issue: stop retrying and wait for a human.
		[ "${failures:-0}" -ge 1 ] && gh issue edit "$n" -R "$QUEUE" --add-label blocked >/dev/null && msg="$msg. Failed twice, marked blocked."
		gh issue comment "$n" -R "$QUEUE" -b "$msg" >/dev/null
	fi
	release "$n"

	# Pick up a changed worker.sh between tasks: systemd restarts the unit with the new file.
	[ "$(stat -c %Y "$(readlink -f "$0")")" != "$STARTED_AS" ] && [ -n "${INVOCATION_ID:-}" ] && { event restarting; exit 0; }
done

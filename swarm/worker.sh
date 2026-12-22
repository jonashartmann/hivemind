#!/usr/bin/env bash
# One swarm worker: wait for an issue with this role's label, claim it, run one fresh
# Claude Code session on it, release it, repeat. Usage: swarm/worker.sh builder-1
# Runs as a systemd user unit (swarm/hivemind-worker@.service). DRY_RUN=1 skips Claude.
set -uo pipefail

WORKER=$1
ROLE=${WORKER%-*}
SWARM=$(dirname "$(readlink -f "$0")")
REPO=$(dirname "$SWARM")
QUEUE=${QUEUE:-jonashartmann/hivemind-queue}
STATE=${STATE:-$HOME/.local/state/hivemind-swarm}
WT=$STATE/worktrees/$WORKER
LOKI=${LOKI:-http://127.0.0.1:3100}
POLL=${POLL:-60}

case $ROLE in
	planner) PICK=goal ;;
	builder) PICK="ready in-progress" ;; # in-progress without a live lock = abandoned by a crash
	reviewer) PICK=needs-review ;;
	validator) PICK=needs-testing ;;
	operator) PICK=incident ;;
	*) echo "unknown role: $ROLE" >&2; exit 1 ;;
esac

mkdir -p "$STATE/locks" "$STATE/logs"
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
		if claim "$n"; then claimed=$n; break; fi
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
		(cd "$WT" && \
			CLAUDE_CODE_ENABLE_TELEMETRY=1 \
			OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp \
			OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \
			OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:9090/api/v1/otlp/v1/metrics \
			OTEL_EXPORTER_OTLP_LOGS_ENDPOINT="$LOKI/otlp/v1/logs" \
			OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=cumulative \
			OTEL_RESOURCE_ATTRIBUTES="role=$ROLE,worker=$WORKER,issue=$n" \
			timeout "${TASK_TIMEOUT:-3h}" claude -p \
				"You are swarm worker $WORKER. Your task is issue #$n in $QUEUE. Your working copy is $WT. Follow your role instructions and swarm/PROTOCOL.md." \
				--agent "$ROLE" --settings "$SWARM/settings.json" --max-budget-usd "${BUDGET_USD:-10}" \
				>>"$log" 2>&1)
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
done

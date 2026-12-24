#!/usr/bin/env bash
# Trusted ops loop (no Claude). The only code that holds the Screeps token. Every minute:
#   1. alerts: Prometheus checks -> incident issues + phone push
#   2. rollback: an issue labelled `rollback` (set by the Operator) -> switch to the previous branch
#   3. release: new merged work on master -> validate (in the background), upload, ask for
#      approval on the phone
#   4. approval: the phone's Deploy button -> make the uploaded branch live
# Usage: swarm/ops.sh            (loop, as hivemind-ops.service)
#        swarm/ops.sh rollback   (manual emergency rollback)
# ponytail: same unix user as the agents, so the token is guarded by their permission rules,
# not by the OS. Upgrade path: run the workers as a separate user.
set -uo pipefail

SWARM=$(dirname "$(readlink -f "$0")")
REPO=$(dirname "$SWARM")
QUEUE=${QUEUE:-jonashartmann/hivemind-queue}
STATE=${STATE:-$HOME/.local/state/hivemind-swarm}
WT=$STATE/worktrees/release
PROM=${PROM:-http://127.0.0.1:9090}
GRAFANA=${GRAFANA:-http://127.0.0.1:3000}
# RELEASE_CHECK="npm run build" skips the scenario for a one-off release (run by hand).
QUIET=${QUIET:-300}   # wait until master has not changed for this long before releasing
mkdir -p "$STATE/ops"
# shellcheck disable=SC1091
source "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null

env_get() { sed -n "s/^$1=//p" "${ENV_FILE:-$REPO/infra/.env}" 2>/dev/null | tail -1; } # read, never export
TOKEN=$(env_get SCREEPS_TOKEN)
SHARD=$(env_get SCREEPS_SHARD); SHARD=${SHARD:-shard3}
HOST=$(env_get SCREEPS_HOST); HOST=${HOST:-https://screeps.com}
NTFY=$(env_get NTFY_URL); NTFY=${NTFY:-https://ntfy.sh}
TOPIC=$(env_get NTFY_TOPIC)
APPROVE=$(env_get NTFY_APPROVE_TOPIC)

log() { echo "$(date -Is) $*"; }
api() { # api GET|POST path [json]
	curl -sf -m 30 -X "$1" "$HOST/api/$2" -H "X-Token: $TOKEN" -H 'Content-Type: application/json' ${3:+-d "$3"}
}
push() { # push title message [extra curl args...]
	local t=$1 m=$2; shift 2
	[ -n "$TOPIC" ] && curl -s -m 10 -o /dev/null -H "Title: $t" "$@" -d "$m" "$NTFY/$TOPIC"
	log "push: $t: $m"
}
mark() { # Grafana annotation, shown on both dashboards
	curl -s -m 5 -o /dev/null -XPOST "$GRAFANA/api/annotations" -H 'Content-Type: application/json' \
		-d "$(jq -nc --arg t "$1" --arg tag "$2" '{time:(now*1000|floor),tags:["release",$tag],text:$t}')"
}
active_branch() { api GET user/branches | jq -r '.list[] | select(.activeWorld) | .branch'; }
set_active() { api POST user/set-active-branch "$(jq -nc --arg b "$1" '{branch:$b,activeName:"activeWorld"}')" >/dev/null; }

rollback() { # rollback reason
	local prev cur
	prev=$(cat "$STATE/ops/previous-branch" 2>/dev/null); cur=$(active_branch)
	if [ -z "$prev" ] || [ "$prev" = "$cur" ]; then push "Rollback impossible" "No previous branch to go back to (live: $cur)." -H 'Priority: urgent'; return 1; fi
	set_active "$prev" || { push "Rollback FAILED" "Could not activate $prev." -H 'Priority: urgent'; return 1; }
	echo "$cur" > "$STATE/ops/previous-branch"
	mark "Rollback $cur -> $prev: $1" rollback
	push "Rolled back to $prev" "$1. A fix task follows; you approve the next release." -H 'Priority: high' -H 'Tags: rewind'
}

# 1. Alerts. Each check is a PromQL expression that returns a result while the problem lasts.
ALERTS=(
	'Exporter down|up{job="screeps"} == 0'
	'CPU bucket low|screeps_cpu_bucket < 2000'
	'Console error storm|increase(screeps_console_errors_total[10m]) > 20'
	'Room lost|count(screeps_room_rcl) < max_over_time(count(screeps_room_rcl)[2h:5m])'
	'No creeps|sum(screeps_creeps) == 0'
)
check_alerts() {
	[ -n "$TOKEN" ] || return 0 # exporter only runs with a token
	local a name expr value open
	open=$(gh issue list -R "$QUEUE" --state open --label incident --json title --jq '.[].title') || return 0
	for a in "${ALERTS[@]}"; do
		name=${a%%|*}; expr=${a#*|}
		value=$(curl -sG -m 10 "$PROM/api/v1/query" --data-urlencode "query=$expr" | jq -r '.data.result[0].value[1] // empty' 2>/dev/null)
		[ -z "$value" ] && continue
		grep -qxF "Alert: $name" <<< "$open" && continue
		gh issue create -R "$QUEUE" --label incident --title "Alert: $name" \
			--body "Prometheus check \`$expr\` fired with value $value at $(date -Is). Live branch: $(active_branch)." >/dev/null
		push "Incident: $name" "Value $value. The Operator is on it." -H 'Tags: warning'
	done
}

# Fights: edge-triggered phone pushes (not incidents; the bot fights by itself). When one ends,
# a `strategy` issue asks the Strategist for a post-mortem. Active fights live in $STATE/ops/fights.
FIGHTS=(
	'defense|Under attack|urgent|rotating_light'
	'offense|Attacking|high|crossed_swords'
)
FIGHT_GRACE=${FIGHT_GRACE:-1800} # pauses shorter than this are the same fight (no push, no post-mortem)
check_fights() {
	[ -n "$TOKEN" ] || return 0
	local f kind title prio tag now room players strength since seen
	# No fresh data (exporter down) must not look like every fight ending.
	[ "$(curl -sG -m 10 "$PROM/api/v1/query" --data-urlencode 'query=up{job="screeps"}' | jq -r '.data.result[0].value[1] // 0')" = 1 ] || return 0
	now=$(for f in "${FIGHTS[@]}"; do
		kind=${f%%|*}
		curl -sG -m 10 "$PROM/api/v1/query" --data-urlencode "query=screeps_fight_$kind" |
			jq -r --arg k "$kind" '.data.result[] | "\($k) \(.metric.room) \(.value[1]) \(.metric.players)"' 2>/dev/null
	done) || return 0
	touch "$STATE/ops/fights"
	while read -r kind room strength players; do # started, or still going
		[ -n "$kind" ] || continue
		if grep -q "^$kind $room " "$STATE/ops/fights"; then
			awk -v k="$kind" -v r="$room" -v t="$(date +%s)" '$1 == k && $2 == r {$6 = t} 1' "$STATE/ops/fights" > "$STATE/ops/fights.new" && mv "$STATE/ops/fights.new" "$STATE/ops/fights"
			continue
		fi
		IFS='|' read -r _ title prio tag <<< "$(printf '%s\n' "${FIGHTS[@]}" | grep "^$kind|")"
		echo "$kind $room $(date +%s) $strength ${players:--} $(date +%s)" >> "$STATE/ops/fights"
		mark "$title: $room (${players:-unknown}, strength $strength)" fight
		push "$title: $room" "Players: ${players:-unknown}. Strength $strength. Grafana: $GRAFANA" -H "Priority: $prio" -H "Tags: $tag"
	done <<< "$now"
	while read -r kind room since strength players seen; do # ended: no hits for FIGHT_GRACE seconds
		[ -n "$kind" ] || continue
		grep -q "^$kind $room " <<< "$now" && continue
		[ $(( $(date +%s) - ${seen:-$since} )) -lt "$FIGHT_GRACE" ] && continue
		sed -i "/^$kind $room /d" "$STATE/ops/fights"
		IFS='|' read -r _ title _ _ <<< "$(printf '%s\n' "${FIGHTS[@]}" | grep "^$kind|")"
		push "$title over: $room" "Lasted $(( (${seen:-$since} - since) / 60 )) min. Strategist will review." -H 'Tags: white_check_mark'
		gh issue create -R "$QUEUE" --label strategy --title "Post-mortem: $kind in $room" \
			--body "$title in $room from $(date -Is -d "@$since") to $(date -Is -d "@${seen:-$since}"). Players: $players. Peak strength at start: $strength (defense: 2 normal, 3 strong, 4 deadly; offense: how many of our creeps hit them). Live branch: $(active_branch)." >/dev/null
	done < "$STATE/ops/fights"
}

# Safe mode ends within 2 hours (1800 ticks) and the room cannot defend itself (a tower needs 10
# energy to fire): one urgent push per safe mode. No incident, the Operator cannot fix this.
check_safe_mode() {
	[ -n "$TOKEN" ] || return 0
	local room ticks
	while read -r room ticks; do
		[ -n "$room" ] || continue
		[ -z "$(find "$STATE/ops/safe-mode-$room" -mmin -180 2>/dev/null)" ] || continue
		touch "$STATE/ops/safe-mode-$room"
		push "Safe mode ending: $room" "$ticks ticks left (about $((ticks / 15)) min). A tower is missing or empty, or the ramparts are not sealed." -H 'Priority: urgent'
	done < <(curl -sG -m 10 "$PROM/api/v1/query" --data-urlencode 'query=(screeps_room_safe_mode_ticks > 0 < 1800) and on(room) (screeps_room_tower_energy_min < 10 or screeps_room_ramparts_sealed == 0)' |
		jq -r '.data.result[] | "\(.metric.room) \(.value[1])"' 2>/dev/null)
}

# Daily strategy review, so the Strategist watches the bot even when nothing happens.
check_review() {
	[ -n "$TOKEN" ] || return 0
	[ -z "$(find "$STATE/ops/review" -mmin -1440 2>/dev/null)" ] || return 0
	touch "$STATE/ops/review"
	[ -n "$(gh issue list -R "$QUEUE" --state open --label strategy --json number --jq '.[0].number')" ] && return 0
	gh issue create -R "$QUEUE" --label strategy --title "Daily review $(date +%F)" \
		--body "Routine review of the last 24h. Live branch: $(active_branch)." >/dev/null
}

# 2. Rollback requests from the Operator (it cannot hold the token itself).
check_rollback() {
	local n
	for n in $(gh issue list -R "$QUEUE" --state open --label rollback --json number --jq '.[].number'); do
		if rollback "Requested on $QUEUE#$n"; then
			gh issue comment "$n" -R "$QUEUE" -b "Rolled back to \`$(active_branch)\`." >/dev/null
		else
			gh issue comment "$n" -R "$QUEUE" -b "Rollback failed or impossible. The human has been notified." >/dev/null
			gh issue edit "$n" -R "$QUEUE" --add-label blocked >/dev/null
		fi
		gh issue edit "$n" -R "$QUEUE" --remove-label rollback >/dev/null
	done
}

# Open release-candidate tasks whose merged PR is in commit $1. A task with no merged PR that
# names it counts as included.
tasks_in() { # tasks_in <sha> -> lines "N title"
	local merged
	merged=$(gh pr list -R "${CODE:-jonashartmann/hivemind}" --state merged --limit 200 --json mergeCommit,body \
		--jq '.[] | "\(.mergeCommit.oid) \(.body | [scan("hivemind-queue#[0-9]+")] | join(" "))"')
	gh issue list -R "$QUEUE" --state open --label release-candidate --json number,title --jq '.[] | "\(.number) \(.title)"' |
	while read -r n title; do
		local c; c=$(awk -v t="hivemind-queue#$n" '{for (i = 2; i <= NF; i++) if ($i == t) {print $1; exit}}' <<< "$merged")
		[ -z "$c" ] || git -C "$REPO" merge-base --is-ancestor "$c" "$1" 2>/dev/null || continue
		echo "$n $title"
	done
}

# 3. Release: build validated master, upload to the inactive release branch, ask on the phone.
# Validation runs as a background child, so the other checks keep going; nothing else may touch
# $WT meanwhile. Not kept on disk: a restart kills the child, and master is validated again.
CHECK_PID='' CHECK_SHA=''
start_check() {
	local sha age
	git -C "$REPO" fetch -q origin || return 0
	sha=$(git -C "$REPO" rev-parse --short origin/master)
	[ "$sha" = "$(cat "$STATE/ops/live-sha" 2>/dev/null)" ] && return 0
	[ "$sha" = "$(cat "$STATE/ops/pending-sha" 2>/dev/null)" ] && return 0
	[ -n "$(gh issue list -R "$QUEUE" --state open --label release-candidate --json number --jq '.[0].number')" ] || return 0
	age=$(( $(date +%s) - $(git -C "$REPO" log -1 --format=%ct origin/master) ))
	[ "$age" -lt "$QUIET" ] && return 0
	[ -n "$TOKEN" ] || { log "release $sha ready but no SCREEPS_TOKEN"; return 0; }

	log "release $sha: validating"
	if [ ! -d "$WT" ]; then git -C "$REPO" worktree add -q --detach "$WT" origin/master; else git -C "$WT" checkout -q --detach -f origin/master && git -C "$WT" clean -fdq; fi
	(cd "$WT" && npm ci --silent && ${RELEASE_CHECK:-npm run validate}) > "$STATE/ops/release-$sha.log" 2>&1 &
	CHECK_PID=$! CHECK_SHA=$sha
}
check_release() {
	local sha=$CHECK_SHA pid=$CHECK_PID cur target code map
	if [ -z "$pid" ]; then start_check; return 0; fi
	kill -0 "$pid" 2>/dev/null && return 0
	CHECK_PID=''
	if ! wait "$pid"; then
		echo "$sha" > "$STATE/ops/pending-sha" # do not retry the same commit
		gh issue create -R "$QUEUE" --label incident --title "Release $sha failed validation" \
			--body "\`npm run validate\` failed on master $sha. Log: \`$STATE/ops/release-$sha.log\`" >/dev/null
		push "Release $sha failed validation" "An incident was filed." -H 'Tags: x'
		return 0
	fi

	cur=$(active_branch) || { log "branches API failed"; return 0; }
	target=release-a; [ "$cur" = release-a ] && target=release-b
	api GET user/branches | jq -e --arg b "$target" '.list[] | select(.branch==$b)' >/dev/null ||
		api POST user/clone-branch "$(jq -nc --arg b "$target" '{branch:"",newName:$b,defaultModules:{}}')" >/dev/null
	code=$WT/dist/main.js; map=$WT/dist/main.js.map.js
	jq -n --arg b "$target" --rawfile main "$code" --rawfile map "$map" '{branch:$b,modules:{main:$main,"main.js.map":$map}}' > "$STATE/ops/upload.json"
	curl -sf -m 120 -XPOST "$HOST/api/user/code" -H "X-Token: $TOKEN" -H 'Content-Type: application/json' \
		--data-binary @"$STATE/ops/upload.json" >/dev/null || { log "upload failed"; return 0; }

	echo "$sha $target $(date +%s)" > "$STATE/ops/pending"; echo "$sha" > "$STATE/ops/pending-sha"
	# Share this master measurement with the validator, so it does not run master's scenario again.
	mkdir -p "$STATE/validator" && grep '^{"ticks"' "$STATE/ops/release-$sha.log" | tail -1 > "$STATE/validator/master-$sha.json"
	local tasks scenario
	tasks=$(tasks_in "$sha" | sed 's/^/#/')
	scenario=$(grep '^{"ticks"' "$STATE/ops/release-$sha.log" | tail -1)
	local spawn=""
	[ -s "$STATE/ops/spawn.json" ] && spawn="\nNo spawn yet. $(spawn_summary 1)"
	push "Release $sha ready" "$(printf 'Uploaded to %s (not live).\n%s\nScenario: %s%b' "$target" "$tasks" "$scenario" "$spawn")" \
		-H "Actions: http, Deploy $sha, $NTFY/$APPROVE, method=POST, body=deploy $sha, clear=true" -H 'Tags: package'
}

scan_spawn() { # read-only whole-shard scan, about 24 map-stats calls (limit is about 60 per hour)
	touch "$STATE/ops/spawn.scan"
	SCREEPS_TOKEN=$TOKEN SCREEPS_HOST=$HOST SCREEPS_SHARD=$SHARD node "$SWARM/pick-spawn.mjs" > "$STATE/ops/spawn.new" 2> "$STATE/ops/spawn.err" &&
		mv "$STATE/ops/spawn.new" "$STATE/ops/spawn.json"
}
spawn_summary() { # spawn_summary <how many choices>
	jq -r --argjson n "$1" '([.choices[:$n][] | "\(.room) at \(.x),\(.y): \(["open map","respawn zone","novice zone"][.zone]), \(.sources) sources, \(.swamp)% swamp, \(.freeNearby) free rooms within 3, nearest player \(.playerDistance) rooms (RCL \(.neighbourRcl))"] | join("\n"))
		+ ([.upcoming[] | "\nZone opening \(.opens) UTC: \(.type), \(.rooms) rooms around \(.room)"] | join(""))' "$STATE/ops/spawn.json"
}

# While the account has no spawn, rescan hourly and push the shortlist when the best room changes.
track_spawn() {
	[ -n "$TOKEN" ] || return 0
	[ -z "$(find "$STATE/ops/spawn.scan" -mmin -60 2>/dev/null)" ] || return 0
	if [ "$(api GET user/world-status | jq -r .status)" != empty ]; then rm -f "$STATE/ops/spawn.json" "$STATE/ops/spawn.top"; touch "$STATE/ops/spawn.scan"; return 0; fi
	scan_spawn || { log "spawn scan failed: $(head -c 120 "$STATE/ops/spawn.err")"; return 0; }
	local top; top=$(jq -r '.choices[0].room' "$STATE/ops/spawn.json")
	[ "$top" = "$(cat "$STATE/ops/spawn.top" 2>/dev/null)" ] && return 0
	echo "$top" > "$STATE/ops/spawn.top"
	push "Spawn room shortlist" "$(spawn_summary 3)" -H 'Tags: world_map'
}

# First spawn, when the account has none: try the picked rooms in order (pick again if none were picked).
place_spawn() {
	[ "$(api GET user/world-status | jq -r .status)" = empty ] || { rm -f "$STATE/ops/spawn.json"; return 0; }
	[ -s "$STATE/ops/spawn.json" ] || scan_spawn
	local r x y
	while read -r r x y; do
		if api POST game/place-spawn "$(jq -nc --arg r "$r" --argjson x "$x" --argjson y "$y" --arg s "$SHARD" '{room:$r,x:$x,y:$y,name:"Spawn1",shard:$s}')" >/dev/null; then
			rm -f "$STATE/ops/spawn.json"; mark "First spawn placed in $r at $x,$y" spawn
			push "Spawn placed" "$r at $x,$y on $SHARD." -H 'Tags: house'; return 0
		fi
		log "place-spawn refused: $r $x,$y"
	done < <(jq -r '.choices[:3][] | "\(.room) \(.x) \(.y)"' "$STATE/ops/spawn.json" 2>/dev/null)
	push "Spawn placement FAILED" "No room could be used ($(head -c 120 "$STATE/ops/spawn.err" 2>/dev/null)). The code is live; place the spawn in the game." -H 'Priority: high'
}

# 4. Approval: a "deploy <sha>" message on the secret approve topic, sent after the request.
check_approval() {
	local sha target since n
	[ -f "$STATE/ops/pending" ] || return 0
	read -r sha target since < "$STATE/ops/pending"
	[ -n "$APPROVE" ] || return 0
	curl -s -m 10 "$NTFY/$APPROVE/json?poll=1&since=$since" | jq -e --arg m "deploy $sha" 'select(.event=="message" and .message==$m)' >/dev/null || return 0
	[ "$(git -C "$REPO" rev-parse --short origin/master)" = "$sha" ] || log "note: master moved past $sha; deploying the approved $sha"
	local cur; cur=$(active_branch)
	set_active "$target" || { push "Deploy $sha FAILED" "Could not activate $target." -H 'Priority: high'; return 0; }
	echo "$cur" > "$STATE/ops/previous-branch"; echo "$sha" > "$STATE/ops/live-sha"; rm -f "$STATE/ops/pending"
	mark "Release $sha live on $target" deploy
	place_spawn
	for n in $(tasks_in "$sha" | cut -d' ' -f1); do
		gh issue edit "$n" -R "$QUEUE" --remove-label release-candidate --add-label live >/dev/null
		gh issue close "$n" -R "$QUEUE" -c "Live in release $sha." >/dev/null
	done
	push "Release $sha is live" "Running on $target. Previous: $cur (rollback target)." -H 'Tags: rocket'
}

if [ "${1:-}" = rollback ]; then rollback "Manual rollback"; exit; fi
while true; do
	check_alerts; check_fights; check_safe_mode; check_review; check_rollback; check_release; check_approval; track_spawn
	[ -n "${ONCE:-}" ] && [ -z "$CHECK_PID" ] && break # ONCE still finishes a started release
	sleep "${POLL:-60}"
done

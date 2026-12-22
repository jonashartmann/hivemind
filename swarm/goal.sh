#!/usr/bin/env bash
# Give the swarm a goal: swarm/goal.sh "Remote-mine two rooms earlier"
set -euo pipefail
gh issue create -R "${QUEUE:-jonashartmann/hivemind-queue}" --label goal --title "$1" --body "${2:-$1}"

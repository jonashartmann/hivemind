#!/usr/bin/env bash
# Installs the worker unit and enables one unit per worker. Start with: swarm/install.sh --start
set -euo pipefail
SWARM=$(cd "$(dirname "$0")" && pwd)
WORKERS=(planner-1 builder-1 builder-2 reviewer-1 validator-1 operator-1)
mkdir -p ~/.config/systemd/user ~/.local/share/hivemind-swarm
ln -sf "$SWARM/worker.sh" ~/.local/share/hivemind-swarm/worker
cp "$SWARM/hivemind-worker@.service" ~/.config/systemd/user/
systemctl --user daemon-reload
for w in "${WORKERS[@]}"; do
	if [ "${1:-}" = --start ]; then systemctl --user enable --now "hivemind-worker@$w"; else systemctl --user enable "hivemind-worker@$w"; fi
done
systemctl --user list-units 'hivemind-worker@*' --all --no-legend

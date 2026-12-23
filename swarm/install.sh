#!/usr/bin/env bash
# Installs the worker unit and enables one unit per worker. Start with: swarm/install.sh --start
set -euo pipefail
SWARM=$(cd "$(dirname "$0")" && pwd)
WORKERS=(planner-1 builder-1 builder-2 reviewer-1 validator-1 operator-1 strategist-1)
mkdir -p ~/.config/systemd/user ~/.local/share/hivemind-swarm
ln -sf "$SWARM/worker.sh" ~/.local/share/hivemind-swarm/worker
ln -sf "$SWARM/ops.sh" ~/.local/share/hivemind-swarm/ops
cp "$SWARM/hivemind-worker@.service" "$SWARM/hivemind-ops.service" ~/.config/systemd/user/
systemctl --user daemon-reload
for u in hivemind-ops "${WORKERS[@]/#/hivemind-worker@}"; do
	if [ "${1:-}" = --start ]; then systemctl --user enable --now "$u"; else systemctl --user enable "$u"; fi
done
systemctl --user list-units 'hivemind-*' --all --no-legend

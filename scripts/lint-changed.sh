#!/usr/bin/env bash
# Rung 1 lint: only files changed vs master (upstream code has ~4k legacy lint errors).
set -euo pipefail
base=$(git merge-base HEAD origin/master 2>/dev/null || git rev-parse origin/master)
files=$( { git diff --name-only --diff-filter=ACM "$base" -- 'src/*.ts' 'src/**/*.ts'; git ls-files --others --exclude-standard -- 'src/*.ts' 'src/**/*.ts'; } | sort -u)
[ -z "$files" ] && { echo "lint: no changed src files"; exit 0; }
npx xo $files

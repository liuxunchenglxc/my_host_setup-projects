#!/usr/bin/env bash
set -euo pipefail

BASE="/home/container"
REPO_DIR="$BASE/github/my_host_setup-projects"

mkdir -p "$BASE/github" "$BASE/envs" "$BASE/logs"

if [[ ! -d "$REPO_DIR/.git" ]]; then
  git clone https://github.com/liuxunchenglxc/my_host_setup-projects.git "$REPO_DIR"
else
  git -C "$REPO_DIR" pull --ff-only
fi

if [[ ! -f "$REPO_DIR/.env" ]]; then
  cp "$REPO_DIR/.env.example" "$REPO_DIR/.env"
  chmod 600 "$REPO_DIR/.env"
  echo "Edit $REPO_DIR/.env and set UPDATE_TOKEN before starting the host."
fi

echo "Host files are ready at $REPO_DIR"
echo "Ensure all project env files exist in $BASE/envs before starting."

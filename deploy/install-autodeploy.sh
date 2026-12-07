#!/usr/bin/env bash
# Sets up autodeploy.sh on the server, once. Run as `server`, from anywhere:
#
#   ssh server@<host> 'REPO=git@github.com:<owner>/<repo>.git bash -s' < deploy/install-autodeploy.sh
#
# 1. makes a deploy key (~/.ssh/cockpit_deploy) and, until GitHub knows it,
#    stops with the line to paste: the repository's Settings › Deploy keys,
#    read-only;
# 2. clones the repository into /opt/cockpit/repo, fetched with that key;
# 3. puts autodeploy.sh in /opt/cockpit and a line in the crontab that runs
#    it every minute.
#
# Run again after adding the key; every step is skipped once done.
# `ADOPT=1` records the current main as deployed without deploying it, for a
# core already built from it.
set -euo pipefail

ROOT=${COCKPIT_DEPLOY_ROOT:-/opt/cockpit}
BRANCH=${COCKPIT_DEPLOY_BRANCH:-main}
KEY=$HOME/.ssh/cockpit_deploy
: "${REPO:?set REPO to the SSH address of the repository (git@github.com:owner/repo.git)}"

SSH_CMD="ssh -i $KEY -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new"

if [ ! -f "$KEY" ]; then
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  ssh-keygen -q -t ed25519 -N '' -C "cockpit-deploy@$(hostname)" -f "$KEY" </dev/null
  echo "Made a deploy key."
fi

if ! GIT_SSH_COMMAND=$SSH_CMD timeout 30 git ls-remote "$REPO" "$BRANCH" >/dev/null 2>&1 </dev/null; then
  echo
  echo "GitHub does not know this server's key yet. Add it to the repository,"
  echo "Settings › Deploy keys › Add deploy key, read-only (no write access):"
  echo
  cat "$KEY.pub"
  echo
  echo "Then run this again."
  exit 1
fi

if [ ! -d "$ROOT/repo/.git" ]; then
  GIT_SSH_COMMAND=$SSH_CMD git clone -q --no-checkout --single-branch --branch "$BRANCH" "$REPO" "$ROOT/repo" </dev/null
  echo "Cloned into $ROOT/repo."
fi
git -C "$ROOT/repo" config core.sshCommand "$SSH_CMD"
git -C "$ROOT/repo" fetch -q origin "$BRANCH" </dev/null

install -m 0755 /dev/stdin "$ROOT/autodeploy.sh" < <(git -C "$ROOT/repo" show "origin/$BRANCH:deploy/autodeploy.sh")
mkdir -p "$ROOT/state"

if [ "${ADOPT:-}" = 1 ]; then
  git -C "$ROOT/repo" rev-parse "origin/$BRANCH" >"$ROOT/state/deployed"
  echo "Recorded $(cut -c1-7 "$ROOT/state/deployed") as deployed."
fi

LINE="* * * * * $ROOT/autodeploy.sh >>$ROOT/autodeploy.log 2>&1"
if ! crontab -l 2>/dev/null | grep -qF "$ROOT/autodeploy.sh"; then
  { crontab -l 2>/dev/null || true; echo "$LINE"; } | crontab -
  echo "Added to the crontab: every minute."
fi

echo "Auto-deploy is on: a commit on $BRANCH reaches this server within a minute or two of the build."
echo "What it does: $ROOT/autodeploy.log"

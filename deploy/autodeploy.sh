#!/usr/bin/env bash
# Cockpit's auto-deploy: the server takes main by itself.
#
# `server`'s crontab runs it every minute (install-autodeploy.sh puts it
# there). When main has a commit the server has not taken, it builds the core
# from it while the running one keeps serving, waits until no conversation is
# mid-turn, then swaps the core. A build that fails, or a new core that does
# not answer, leaves (or puts back) the one before, and that commit is not
# tried again: the next one on main is.
#
# The server pulls; nothing on GitHub can reach it. The only access is a
# read-only deploy key on the repository.
#
# In /opt/cockpit:
#   repo/            a clone of the repository, fetched with the deploy key
#   src/             what the running core was built from (src.prev: the one before)
#   state/           built, deployed, failed: one commit each
#   autodeploy.log   what it did
#
# The window says what happened: COCKPIT_HOME/deployed.json, read by the core
# into `core.status`, becomes a toast when the window connects again.
set -euo pipefail

ROOT=${COCKPIT_DEPLOY_ROOT:-/opt/cockpit}
BRANCH=${COCKPIT_DEPLOY_BRANCH:-main}
DATA=${COCKPIT_DEPLOY_DATA:-/srv/cockpit/home}
LOG=$ROOT/autodeploy.log
STATE=$ROOT/state
export PATH=/usr/local/bin:/usr/bin:/bin:$PATH

mkdir -p "$STATE"
exec 9>"$STATE/lock"
# The last run is still building or swapping.
flock -n 9 || exit 0

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >>"$LOG"; }
# Whatever stops it says where, instead of the same line every minute.
trap 'log "stopped at line $LINENO (exit $?)"' ERR
if [ -f "$LOG" ] && [ "$(wc -l <"$LOG")" -gt 4000 ]; then
  tail -n 2000 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

# What the window is told: deployed.json beside the core's data.
note() { # ok(1|0) error
  python3 - "$sha" "$subject" "$1" "$2" "$DATA/deployed.json" <<'PY'
import json, os, sys, time
sha, subject, ok, error, path = sys.argv[1:]
note = {"sha": sha, "subject": subject, "at": int(time.time()), "ok": ok == "1"}
if error:
    note["error"] = error
with open(path + ".tmp", "w") as f:
    json.dump(note, f)
os.chmod(path + ".tmp", 0o644)
os.replace(path + ".tmp", path)
PY
}

fail() { # why
  log "FAILED ${sha:0:7}: $1"
  echo "$sha" >"$STATE/failed"
  rm -f "$STATE/built" "$STATE/waiting"
  note 0 "$1"
  exit 0
}

# Brings the stack to its files, and the core to the image tagged
# cockpit-core:local even when Compose sees nothing else changed.
apply() {
  docker compose up -d >>"$LOG" 2>&1 || true
  if [ "$(docker inspect -f '{{.Image}}' cockpit-core 2>/dev/null || true)" != "$(docker image inspect -f '{{.Id}}' cockpit-core:local)" ]; then
    docker compose up -d --no-deps --force-recreate core >>"$LOG" 2>&1 || true
  fi
}

# Asks the running core (ask-core.mjs): `busy` or `up`.
ask() { # question script
  docker exec -i -e ASK="$1" cockpit-core node --input-type=module - <"$2" 2>/dev/null
}

cd "$ROOT/repo"
if ! timeout 60 git fetch -q origin "$BRANCH" 2>>"$LOG"; then
  # Said once, not every minute.
  if [ ! -f "$STATE/fetch-failed" ]; then log "could not fetch $BRANCH (network, or the deploy key)"; touch "$STATE/fetch-failed"; fi
  exit 0
fi
rm -f "$STATE/fetch-failed"

sha=$(git rev-parse "origin/$BRANCH")
if [ "$sha" = "$(cat "$STATE/deployed" 2>/dev/null || true)" ]; then exit 0; fi
if [ "$sha" = "$(cat "$STATE/failed" 2>/dev/null || true)" ]; then exit 0; fi
subject=$(git log -1 --format=%s "$sha")

# The commit's own copy of this script runs it, so a fix to the script takes
# effect before the deploy it fixes. A rename: the copy running now is not
# changed under it.
if ! git show "$sha:deploy/autodeploy.sh" | cmp -s - "$ROOT/autodeploy.sh"; then
  git show "$sha:deploy/autodeploy.sh" >"$ROOT/autodeploy.sh.new"
  chmod 0755 "$ROOT/autodeploy.sh.new"
  mv -f "$ROOT/autodeploy.sh.new" "$ROOT/autodeploy.sh"
  log "took autodeploy.sh from ${sha:0:7}"
  exec 9>&-
  exec "$ROOT/autodeploy.sh"
fi

cd "$ROOT"

# ── build, while the running core keeps serving ────────────────────────────
if [ "$sha" != "$(cat "$STATE/built" 2>/dev/null || true)" ]; then
  log "building ${sha:0:7} $subject"
  # What runs now keeps a name of its own before the build takes `local`:
  # with Docker's containerd store an image with no name is gone, even under
  # a running container, and there would be nothing to go back to.
  running=$(docker inspect -f '{{.Image}}' cockpit-core 2>/dev/null || true)
  if [ -n "$running" ] && [ "$running" = "$(docker image inspect -f '{{.Id}}' cockpit-core:local 2>/dev/null || true)" ]; then
    docker image tag cockpit-core:local cockpit-core:prev
  fi
  rm -rf src.next
  mkdir src.next
  git -C repo archive "$sha" | tar -x -C src.next
  if ! docker compose -f src.next/deploy/docker-compose.yml --project-directory "$ROOT" config -q >>"$LOG" 2>&1; then
    fail "its docker-compose.yml does not load"
  fi
  if ! cmp -s src.next/deploy/caddy/Dockerfile caddy/Dockerfile; then
    docker build -q -t cockpit-caddy:next src.next/deploy/caddy >>"$LOG" 2>&1 || fail "Caddy's image did not build"
  fi
  if ! CORE_SOURCE=./src.next docker compose build -q core >>"$LOG" 2>&1; then
    fail "the core did not build (autodeploy.log on the server)"
  fi
  echo "$sha" >"$STATE/built"
  log "built ${sha:0:7}"
fi

# ── wait for a quiet moment: a restart cuts a turn under way ───────────────
busy=$(ask busy src.next/deploy/ask-core.mjs) || busy=0
if [ "$busy" != 0 ]; then
  if [ ! -f "$STATE/waiting" ]; then log "waiting: $busy conversation(s) mid-turn"; touch "$STATE/waiting"; fi
  exit 0
fi
rm -f "$STATE/waiting"

# ── swap ───────────────────────────────────────────────────────────────────
log "deploying ${sha:0:7}"
running=$(docker inspect -f '{{.Image}}' cockpit-core 2>/dev/null || true)
# The way back: the image tagged before the build, if it is what runs now;
# otherwise the source it came from, built again.
back=image
if [ -z "$running" ] || [ "$running" != "$(docker image inspect -f '{{.Id}}' cockpit-core:prev 2>/dev/null || true)" ]; then back=source; fi

rm -rf src.prev
if [ -d src ]; then mv src src.prev; fi
mv src.next src

# The stack's own files come with the commit too; the old ones are kept as *.prev.
caddy_changed=0
for f in docker-compose.yml Caddyfile caddy/Dockerfile; do
  if ! cmp -s "src/deploy/$f" "$f"; then
    if [ -f "$f" ]; then cp "$f" "$f.prev"; fi
    cp "src/deploy/$f" "$f"
    log "updated $f"
    case $f in Caddyfile | caddy/*) caddy_changed=1 ;; esac
  fi
done
if docker image inspect cockpit-caddy:next >/dev/null 2>&1; then
  docker image tag cockpit-caddy:next cockpit-caddy:local
  docker image rm cockpit-caddy:next >/dev/null 2>&1 || true
fi

apply
if [ "$caddy_changed" = 1 ]; then docker compose up -d --no-deps --force-recreate caddy >>"$LOG" 2>&1 || true; fi

up=''
for _ in $(seq 1 40); do
  sleep 3
  up=$(ask up src/deploy/ask-core.mjs) && break
done

if [ -z "$up" ]; then
  log "the new core did not answer: putting the one before back (from its $back)"
  rm -rf src.next
  mv src src.next
  if [ -d src.prev ]; then mv src.prev src; fi
  for f in docker-compose.yml Caddyfile caddy/Dockerfile; do
    if [ -f "$f.prev" ]; then mv "$f.prev" "$f"; fi
  done
  if [ "$back" = image ]; then
    docker image tag cockpit-core:prev cockpit-core:local
  elif [ -d src ]; then
    docker compose build -q core >>"$LOG" 2>&1 || log "the one before did not build either"
  fi
  apply
  if [ "$caddy_changed" = 1 ]; then docker compose up -d --no-deps --force-recreate caddy >>"$LOG" 2>&1 || true; fi
  fail "the new core did not answer, so the one before is back"
fi

echo "$sha" >"$STATE/deployed"
rm -f "$STATE/built" "$STATE/failed" "$STATE/waiting"
for f in docker-compose.yml Caddyfile caddy/Dockerfile; do rm -f "$f.prev"; done
note 1 ''
log "deployed ${sha:0:7} (protocol $up)"

# Images this stack left behind (only ours: the compose label says whose).
docker image prune -f --filter label=com.docker.compose.project=cockpit >/dev/null 2>&1 || true

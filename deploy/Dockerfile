# syntax=docker/dockerfile:1
#
# Cockpit's core, for a Linux server (stage 3 of "Cockpit on a server").
# Built from the repository root:
#
#   docker build -f deploy/Dockerfile -t cockpit-core:local .
#
# The image holds the core and the tools it drives (git, ssh, the Docker and
# devcontainer CLIs, zsh, claude). Each project's own toolchain belongs in that
# project's container (phase 2), not here. Data lives in /srv/cockpit, mounted
# at the same path as on the host, never in the image.

FROM node:22-bookworm

ARG PNPM_VERSION=11.22.0

# git and ssh for repositories, zsh for terminals (the history integration is
# zsh's), python3/make/g++ for better-sqlite3 and node-pty, gio for Move to
# Trash, lsof for ports, tini as PID 1 (the core spawns a lot and outlives
# some of it). Chromium and fonts for the agent's browser (core browser.ts):
# it runs here, beside the dev servers, so `localhost` is theirs. Mesa's EGL
# lets it paint on the host's GPU, when the container is given one.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg git openssh-client zsh less procps lsof ripgrep \
      python3 make g++ libglib2.0-bin tini \
      chromium fonts-liberation fonts-noto-core fonts-noto-color-emoji \
      libgl1-mesa-dri libegl1 libegl-mesa0 libgles2 \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin docker-buildx-plugin \
 && rm -rf /var/lib/apt/lists/*

# The engine and the devcontainer CLI, global so every shell the core opens
# finds them. Updated by rebuilding the image, not in place: the core runs as
# `node` and cannot write here.
RUN npm install -g "pnpm@${PNPM_VERSION}" @devcontainers/cli @anthropic-ai/claude-code \
 && npm cache clean --force

WORKDIR /opt/cockpit/app

# Manifests first, so a source edit does not reinstall. Only the core and what
# it needs: no Electron, no desktop app (`--filter @cockpit/core...`). The
# desktop manifest comes along only so the lockfile's workspace still matches.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY scripts/postinstall.mjs scripts/
COPY packages/shared/package.json packages/shared/
COPY packages/core/package.json packages/core/
COPY apps/desktop/package.json apps/desktop/
RUN pnpm install --frozen-lockfile --filter @cockpit/core... \
 && pnpm store prune

COPY packages/shared packages/shared
COPY packages/core packages/core

# The host's `server` user is uid 1000, as `node` is here: files the core
# writes under /srv/cockpit stay the host user's.
USER node

# No NODE_ENV: every terminal and dev server the core starts inherits this
# environment, and `production` there would quietly skip devDependencies.
ENV SHELL=/bin/zsh \
    DISABLE_AUTOUPDATER=1 \
    COCKPIT_BROWSER=/usr/bin/chromium \
    COCKPIT_PORT=7717

EXPOSE 7717
# HOME (keys, git config, shell history) lives on the data volume, which
# starts empty: made on the way in, as the user that will own it.
ENTRYPOINT ["/usr/bin/tini", "--", "/bin/sh", "-c", "mkdir -p \"$HOME\" && exec \"$@\"", "cockpit-core"]
CMD ["/opt/cockpit/app/packages/core/node_modules/.bin/tsx", "/opt/cockpit/app/packages/core/src/index.ts"]

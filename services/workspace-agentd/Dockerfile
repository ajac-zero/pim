# The workspace image: the tools a coding agent needs and the coding harness CLIs. OpenShell runs it as a sandbox (its own runtime is the entrypoint, so the image has none)
# and Pim's commands and files go through the gateway.  Build:  docker build -t pim-workspace:local services/workspace-agentd
# The last stage picks the flavor: `compose` (default), the image above, or `cloudflare` (build arg FLAVOR), which adds agentd for Cloudflare Containers. The `coding-box` target adds agentd for the persistent multi-session container (`--target coding-box`).

# Mistral Vibe's CLI, unmodified, for coding threads whose harness is `mistral-vibe` (docs/coding-vibe.md).
# Pinned: bump it on purpose, after checking `vibe --help`, its streaming output and export.json against
# src/coding/harness/vibe.ts. It needs Python 3.12 or later, which bookworm doesn't have, so uv (pinned too)
# installs it with a Python of its own, both under /opt/vibe, in a stage of its own: the image keeps
# /opt/vibe and not uv.
ARG FLAVOR=compose
ARG UV_VERSION=0.12.9
# mise, which provisions the toolchains a repository pins (src/coding/repo-environment.ts), copied as its static binary
# from its release image. Pinned: bump it on purpose, after checking that `mise use --global`, `mise install` and
# `mise trust` still work as that file runs them.
ARG MISE_VERSION=2026.10.4
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv
FROM ghcr.io/jdx/mise:${MISE_VERSION} AS mise

FROM node:22-bookworm-slim AS vibe
ARG VIBE_VERSION=3.1.0
COPY --from=uv /uv /usr/local/bin/uv
RUN UV_PYTHON_INSTALL_DIR=/opt/vibe/python UV_TOOL_DIR=/opt/vibe/tools UV_TOOL_BIN_DIR=/opt/vibe/bin \
	uv tool install --no-cache --compile-bytecode --managed-python --python 3.12 "mistral-vibe==${VIBE_VERSION}"

FROM node:22-bookworm-slim AS compose

RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ripgrep build-essential ca-certificates curl tini procps time \
	&& rm -rf /var/lib/apt/lists/*

# pnpm, pinned to the repository's `packageManager` field, so large pnpm repositories build without corepack:
# corepack ignores the egress proxy, and /usr/local/bin is read-only at run time.
ARG PNPM_VERSION=12.0.0
RUN npm install -g "pnpm@${PNPM_VERSION}" \
	&& npm cache clean --force \
	&& pnpm --version

# Claude Code's CLI, unmodified, for coding threads whose harness is `claude-code` (docs/coding-claude-code.md).
# Pinned: bump the version on purpose, after checking its flags and stream-json against src/coding/harness/claude-code.ts.
# Its npm package installs the native binary for the platform from an optional dependency. procps (above) gives
# `pkill`, which Pim interrupts a turn with.
ARG CLAUDE_CODE_VERSION=2.1.311
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
	&& npm cache clean --force \
	&& claude --version

# OpenAI's Codex CLI, unmodified, for coding threads whose harness is `codex` (docs/coding-codex.md).
# Pinned the same way: bump it on purpose, after checking `codex exec --help` and its JSONL against
# src/coding/harness/codex.ts. Its npm package also installs the platform's native binary from an
# optional dependency.
ARG CODEX_VERSION=0.167.0
RUN npm install -g "@openai/codex@${CODEX_VERSION}" \
	&& npm cache clean --force \
	&& codex --version

# Mistral Vibe, from its stage above, at the same path: its scripts name their Python by it.
COPY --from=vibe /opt/vibe /opt/vibe
RUN ln -s /opt/vibe/bin/vibe /usr/local/bin/vibe \
	&& vibe --version

# Node's image already has a uid 1000 user; the workspace runs as uid 10001 (the policy Pim creates sandboxes with names it).
RUN groupadd --gid 10001 workspace \
	&& useradd --uid 10001 --gid 10001 --create-home --shell /bin/bash workspace \
	&& mkdir -p /workspace \
	&& chown workspace:workspace /workspace

# A global prefix the runtime user can write, so `npm install -g` works at run time; the pinned CLIs above stay in /usr/local/bin.
RUN mkdir -p /home/workspace/.npm-global && chown 10001:10001 /home/workspace/.npm-global
ENV NPM_CONFIG_PREFIX=/home/workspace/.npm-global PATH=/home/workspace/.npm-global/bin:$PATH

# mise keeps what it installs, its shims and its global configuration under the home directory at run time, /workspace.
# Its shims come first on the PATH, so every
# command, the agent's included, runs the versions the repository pins rather than the image's own Node and pnpm. It
# answers yes and trusts the checkout's mise.toml: the checkout's code runs in the workspace anyway.
COPY --from=mise /usr/local/bin/mise /usr/local/bin/mise
RUN mise --version
ENV MISE_YES=1 MISE_TRUSTED_CONFIG_PATHS=/workspace PATH=/workspace/.local/share/mise/shims:$PATH

# A numeric user and the workspace as the working directory, as OpenShell's Docker driver wants them.
USER 10001:10001
WORKDIR /workspace

# Cloudflare Containers: the same image plus agentd, with the container CA trusted and agentd started as the workspace user
# by services/workspace-agentd/cloudflare-entrypoint.sh. agentd runs as uid 10001, and its token must be provided at run time.
FROM compose AS cloudflare
USER root
COPY --chown=root:root *.mjs package.json /opt/agentd/
EXPOSE 8787
ENV AGENTD_ROOT=/workspace AGENTD_PORT=8787
COPY cloudflare-entrypoint.sh /usr/local/bin/cloudflare-entrypoint
RUN apt-get update && apt-get install -y --no-install-recommends util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && chmod 755 /usr/local/bin/cloudflare-entrypoint
# /workspace must be on the snapshot's root filesystem, not a separate volume.
# Do not declare a VOLUME or mount it separately.
ENV NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
ENTRYPOINT ["tini", "--", "/usr/local/bin/cloudflare-entrypoint"]

# pim-coding-box: one persistent container for every coding thread of a deployment (deploy/compose, profile `coding-box`), reached over HTTP by Forge.
# agentd gives each thread a session directory of its own under /data/workspaces; the dependency caches and the git mirrors are shared across sessions on /data.
# The root filesystem is read-only at run time: everything writable is under /data or /tmp, so `npm install -g` goes to a prefix on /data. `util-linux` is for `flock`, which serializes updates of a git mirror.
FROM compose AS coding-box
USER root
COPY --chown=root:root *.mjs package.json /opt/agentd/
RUN apt-get update && apt-get install -y --no-install-recommends util-linux \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /data/workspaces /data/cache /data/cache/npm-global /data/mirrors \
	&& chown 10001:10001 /data /data/workspaces /data/cache /data/cache/npm-global /data/mirrors
EXPOSE 8787
ENV AGENTD_SESSIONS_ROOT=/data/workspaces \
	AGENTD_ROOT=/data/workspaces \
	PNPM_STORE_DIR=/data/cache/pnpm-store \
	npm_config_cache=/data/cache/npm \
	MISE_DATA_DIR=/data/cache/mise \
	MISE_CACHE_DIR=/data/cache/mise/cache \
	MISE_YES=1 \
	UV_CACHE_DIR=/data/cache/uv \
	PIP_CACHE_DIR=/data/cache/pip \
	CARGO_HOME=/data/cache/cargo \
	GOMODCACHE=/data/cache/go/mod \
	GOCACHE=/data/cache/go/build \
	PIM_GIT_MIRRORS_DIR=/data/mirrors \
	NPM_CONFIG_PREFIX=/data/cache/npm-global \
	PATH=/data/cache/mise/shims:/data/cache/npm-global/bin:/home/workspace/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
USER 10001:10001
WORKDIR /data/workspaces
ENTRYPOINT ["tini", "--", "node", "/opt/agentd/server.mjs"]

FROM ${FLAVOR} AS final

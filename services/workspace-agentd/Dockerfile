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

# Meta's Muse Code CLI (`muse`), unmodified, for coding threads whose harness is `muse` (packages/coding/src/harness/muse.ts), in a stage of its own: the image keeps /usr/local/bin/muse.
# Pinned the same way: bump the version and both checksums on purpose, after checking `muse exec --help` and `muse exec --json` against that file; the checksums
# are the ones in the release's manifest (the channel manifest at https://api.meta.ai/muse-code/channels/muse-stable names it, and it lists every platform's file with its sha256). The installer
# (https://dev.meta.ai/install.sh) only fetches a launcher that downloads this same binary and keeps itself updated, which a pinned image doesn't want. The build fails if either
# architecture's download is not the checksummed one.
FROM node:22-bookworm-slim AS muse
ARG MUSE_VERSION=1.4.28-R10562.1
ARG MUSE_SHA256_AMD64=987080744b3928c3dd9b6ad1165632991b089c044609af7daec1efcd303d4202
ARG MUSE_SHA256_ARM64=393b3b966506ea0d6576ac3e7dc0327873d1c1fb2845561033061a631b708246
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
	case "${TARGETARCH:-amd64}" in \
		amd64) file=muse-x86-linux; sha256="${MUSE_SHA256_AMD64}" ;; \
		arm64) file=muse-aarch64-linux; sha256="${MUSE_SHA256_ARM64}" ;; \
		*) echo "no Muse Code CLI for ${TARGETARCH}" >&2; exit 1 ;; \
	esac; \
	curl -fsSL -o /usr/local/bin/muse "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${MUSE_VERSION}&file=${file}"; \
	echo "${sha256}  /usr/local/bin/muse" | sha256sum -c -; \
	chmod 755 /usr/local/bin/muse; \
	muse --version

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

# Google's Antigravity CLI (`agy`), unmodified, for coding threads whose harness is `antigravity` (packages/coding/src/harness/antigravity.ts).
# Pinned the same way: bump the version and both checksums on purpose, after checking its flags and `-p --output-format stream-json`
# against that file. Its release is a tarball holding one binary, `antigravity`, which is installed as `agy`; the build fails
# if either architecture's download is not the checksummed one.
ARG ANTIGRAVITY_VERSION=1.5.26
ARG ANTIGRAVITY_BUILD=${ANTIGRAVITY_VERSION}-5842117080252416
ARG ANTIGRAVITY_SHA512_AMD64=329e6075826b130477140cc53d19c51dc92336d417283902d33414a0bef4e3fbc9c504c93d8c3174ed5e2449d9378edffefbaeaca0c0a1c40a4b2fb74fb7fe81
ARG ANTIGRAVITY_SHA512_ARM64=e4c21ab9f2d4e201f987eac13a57a984874d5ac5baea8f8aed7a976bd218f1a691c6cb6ac67aa9316f1653c4da83bc1df2d44748d00b4748cfe507ee5f0c7f4a
ARG TARGETARCH
RUN set -eu; \
	case "${TARGETARCH:-amd64}" in \
		amd64) path=linux-x64/cli_linux_x64.tar.gz; sha512="${ANTIGRAVITY_SHA512_AMD64}" ;; \
		arm64) path=linux-arm/cli_linux_arm64.tar.gz; sha512="${ANTIGRAVITY_SHA512_ARM64}" ;; \
		*) echo "no Antigravity CLI for ${TARGETARCH}" >&2; exit 1 ;; \
	esac; \
	curl -fsSL -o /tmp/antigravity.tar.gz "https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_BUILD}/${path}"; \
	echo "${sha512}  /tmp/antigravity.tar.gz" | sha512sum -c -; \
	tar -xzf /tmp/antigravity.tar.gz -C /tmp antigravity; \
	install -m 755 /tmp/antigravity /usr/local/bin/agy; \
	rm -f /tmp/antigravity /tmp/antigravity.tar.gz; \
	agy --version

# Mistral Vibe, from its stage above, at the same path: its scripts name their Python by it.
COPY --from=vibe /opt/vibe /opt/vibe
RUN ln -s /opt/vibe/bin/vibe /usr/local/bin/vibe \
	&& vibe --version

# Muse Code, from its stage above. Its own sandbox needs user namespaces, which the workspace's container can't make, so a run turns it off (docs/coding-muse.md).
COPY --from=muse /usr/local/bin/muse /usr/local/bin/muse
RUN muse --version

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

# celld (https://github.com/denoland/celld), the self-hosted Workers and Durable Objects runtime: the release binary, with its checksum checked, in a small non-root image.
# To upgrade, change CELLD_VERSION and both digests (the release page publishes them), and the image tag in compose.yaml.
FROM debian:bookworm-slim AS fetch
ARG TARGETARCH
ARG CELLD_VERSION=0.6.3
ARG CELLD_SHA256_AMD64=5084a083472cf036551a7eac63fa24d22bb9a56323c517f63205724c12783047
ARG CELLD_SHA256_ARM64=6d617cdf9f049e43ca6a4e37c4cce5d8e35395c8e86b371c984d32ba7d803bf5
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
	case "$TARGETARCH" in \
		amd64) target=x86_64-unknown-linux-gnu; sha="$CELLD_SHA256_AMD64" ;; \
		arm64) target=aarch64-unknown-linux-gnu; sha="$CELLD_SHA256_ARM64" ;; \
		*) echo "no celld release for $TARGETARCH" >&2; exit 1 ;; \
	esac; \
	curl -fsSL -o /celld.gz "https://github.com/denoland/celld/releases/download/v${CELLD_VERSION}/celld-${target}.gz"; \
	echo "$sha  /celld.gz" | sha256sum -c -; \
	gunzip /celld.gz; \
	install -m 0755 /celld /usr/local/bin/celld; \
	/usr/local/bin/celld --version

FROM debian:bookworm-slim
RUN useradd --system --uid 10001 --user-group --home-dir /var/lib/celld --shell /usr/sbin/nologin celld \
	&& install -d -o celld -g celld /var/lib/celld
COPY --from=fetch /usr/local/bin/celld /usr/local/bin/celld
COPY healthcheck.sh /usr/local/bin/celld-healthcheck
USER celld
# Local working state (SQLite and replication logs); the bucket is the long-term store, so losing this directory loses nothing.
ENV CELLD_WATCH=/var/lib/celld/state CELLD_ASSET_CACHE_DIR=/var/lib/celld/assets
ENTRYPOINT ["/usr/local/bin/celld"]

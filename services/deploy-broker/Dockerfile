# The deploy broker (services/deploy-broker/): the one process that runs celld. Build context is the repository root, because the broker also serves services/computer/pim-deploy.ts.
# celld comes from the `celld` image the same Compose file builds (additional_contexts), so its version and checksum are pinned in one place (deploy/compose/celld/Dockerfile).
# esbuild, which celld needs to bundle a Worker, is pinned here to the version scripts/compose/celld-verify.sh used against celld 0.6.3.
FROM node:26-bookworm-slim AS esbuild
RUN npm install --prefix /esbuild --no-audit --no-fund --ignore-scripts esbuild@0.28.2 \
	&& install -m 0755 "$(ls /esbuild/node_modules/@esbuild/*/bin/esbuild)" /usr/local/bin/esbuild \
	&& /usr/local/bin/esbuild --version

FROM node:26-bookworm-slim
COPY --from=celld /usr/local/bin/celld /usr/local/bin/celld
COPY --from=esbuild /usr/local/bin/esbuild /usr/local/bin/esbuild
# The package, for the confined build step (src/bundle-child.js), which uses esbuild's API; the binary above is celld's.
COPY --from=esbuild /esbuild/node_modules /opt/esbuild/node_modules
WORKDIR /app
COPY services/deploy-broker/package.json ./
COPY services/deploy-broker/src ./src
COPY services/deploy-broker/host ./host
COPY services/computer/pim-deploy.ts ./pim-deploy.ts
# Its state (what is deployed, the source a rollback goes back to, the audit log) is on a volume, which takes this owner; /tmp is a tmpfs, where celld bundles.
RUN mkdir /data && chown node:node /data
ENV CELLD_ESBUILD=/usr/local/bin/esbuild ESBUILD_MODULE=/opt/esbuild/node_modules/esbuild/lib/main.js DATA_DIR=/data
USER node
EXPOSE 8080
CMD ["node", "src/main.js"]

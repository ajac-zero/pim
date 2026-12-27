import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { DEFAULT_POOL_BUDGETS } from "@pim/contracts/db";
import { loadProcessConfig } from "@pim/contracts/platform";
import { createPimMetrics } from "../src/observability/signals.ts";
import { BACKEND_PATHS, isBackendPath } from "../../../services/web-host/src/routes.js";

const ROOT = new URL("../../../", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const metricNames = new Set(createPimMetrics().registry.names());
// Histogram series carry these suffixes; the registry knows the base name.
const baseMetric = (name: string) => name.replace(/_(bucket|sum|count)$/, "");
const metricsIn = (expr: string) => [...expr.matchAll(/\b(pim_[a-z0-9_]+|cnpg_[a-z0-9_]+|up)\b/g)].map((m) => m[1]!);

describe("the workflows", () => {
	const workflow = (name: string) => parse(read(`.github/workflows/${name}.yml`)) as any;
	const ci = workflow("ci");
	const publish = workflow("publish");
	const compose = workflow("compose");

	it("starts CI for every pull request, however little changed, so a required check is never left pending", () => {
		for (const w of [ci, compose, publish]) for (const trigger of Object.values<any>(w.on ?? {})) expect(trigger?.paths, "no path filter on a trigger").toBeUndefined();
		expect(Object.keys(ci.on)).toEqual(expect.arrayContaining(["pull_request", "push", "workflow_dispatch"]));
		// One run per change: a branch with a pull request is not also run for its push.
		expect(ci.on.push.branches).toEqual(["main"]);
	});

	it("selects each job from the one table, and reports one check that always runs and fails unless every selected job passed", () => {
		const jobs = ci.jobs as Record<string, any>;
		for (const [name, job] of Object.entries(jobs)) {
			if (name === "changes" || name === "ci") continue;
			expect(job.needs, name).toBe("changes");
			expect(job.if, name).toMatch(/^fromJSON\(needs\.changes\.outputs\.scope\)\.jobs\./);
		}
		expect(jobs.ci.name).toBe("CI result");
		expect(jobs.ci.if).toBe("always()");
		expect(jobs.ci.needs).toEqual(["changes", ...Object.keys(jobs).filter((n) => n !== "changes" && n !== "ci")]);
		expect(jobs.changes.steps[0].with["fetch-depth"]).toBe(0);
	});

	it("cancels what a newer push to a pull request replaces, and never a run on main", () => {
		expect(ci.concurrency["cancel-in-progress"]).toMatch(/github\.event_name == 'pull_request'/);
		expect(compose.concurrency["cancel-in-progress"]).toMatch(/github\.ref != 'refs\/heads\/main'/);
		// Publishing is production: nothing in it is ever cancelled, not a build, not a retag, not the wait for CI.
		expect(publish.concurrency["cancel-in-progress"]).toBe(false);
		for (const job of ["edge", "bootstrap-edge", "release", "rollback-stable"]) expect(publish.jobs[job].concurrency["cancel-in-progress"], job).toBe(false);
		expect(JSON.stringify(publish)).not.toMatch(/"cancel-in-progress":(true|"\$\{\{)/);
	});

	it("builds an image only when its identity is new, and tags a reused one without claiming a build", () => {
		expect(publish.jobs.image.if).toMatch(/needs\.plan\.outputs\.build != '\[\]'/);
		expect(publish.jobs.image.strategy.matrix.include).toMatch(/fromJSON\(needs\.plan\.outputs\.build\)/);
		const build = publish.jobs.image.steps.find((s: any) => s.uses?.startsWith("docker/build-push-action"));
		expect(build.with.tags).toBe("${{ steps.tags.outputs.tags }}");
		expect(build.with.labels).toMatch(/dev\.pim\.image-identity=\$\{\{ matrix\.identity \}\}/);
		const tag = publish.jobs.image.steps.find((s: any) => s.name === "Tags");
		expect(tag.run).toContain("input-$IDENTITY");
		// The reused image is given tags with `imagetools create` from its identity tag (same manifest, same labels), never with a build.
		const reuse = publish.jobs.reuse.steps.find((s: any) => s.name === "Tag the reused images");
		expect(reuse.run).toContain('docker buildx imagetools create $tags "$repository:input-$identity"');
		expect(reuse.run).toContain("reused (built at");
		// Edge follows all three images, and a run where nothing was built still reaches it.
		expect(publish.jobs.edge.if).toMatch(/!cancelled\(\)/);
		expect(publish.jobs.edge.steps.find((s: any) => s.name === "Move edge").run).toContain("edge-promote.mjs promote");
		// Every writer of the edge record shares one group, and every writer of stable and X.Y another, so each record is read, judged and written by one run at a time.
		expect([publish.jobs.edge, publish.jobs["bootstrap-edge"]].map((j: any) => j.concurrency.group)).toEqual(["publish-edge", "publish-edge"]);
		expect([publish.jobs.release, publish.jobs["rollback-stable"]].map((j: any) => j.concurrency.group)).toEqual(["publish-stable", "publish-stable"]);
		// The image job writes the immutable version only; stable and X.Y are the release job's, decided by version precedence.
		expect(publish.jobs.plan.steps.find((s: any) => s.id === "meta").run).not.toMatch(/stable|\$\{version%\.\*\}/);
		expect(publish.jobs.release.steps.at(-1).run).toContain("release-promote.mjs reconcile");
		// A release is promoted only after CI and Compose passed on its commit, waited for outside the group; the CI job that checks the adapter against a real registry is part of the aggregate.
		expect(publish.jobs.release.needs).toEqual(["qualify"]);
		expect(publish.jobs.qualify.concurrency).toBeUndefined();
		expect(publish.jobs.qualify.steps.at(-1).run).toContain("ci-status.mjs wait");
		expect(ci.jobs.registry.services.registry.image).toBe("registry:2");
		expect(ci.jobs.registry.steps.at(-1).env.PIM_TEST_REGISTRY).toBe("localhost:5000");
		expect(publish.jobs.plan.if).toMatch(/inputs\.bootstrap_edge_commit == ''/);
		// Every image the plan names is one that Compose and Kubernetes use.
		expect(compose.jobs.smoke.if).toMatch(/\.smoke/);
	});

	it("shares one setup, caches the package store by the lockfile, and installs only the web app's closure for its jobs", () => {
		const setup = parse(read(".github/actions/setup/action.yml")) as any;
		expect(setup.runs.steps.find((s: any) => s.uses?.startsWith("actions/setup-node")).with.cache).toBe("pnpm");
		for (const name of ["web", "web-build"]) expect(ci.jobs[name].steps.find((s: any) => s.uses === "./.github/actions/setup").with.filter).toBe("pim-web...");
		const text = read(".github/workflows/ci.yml");
		expect(text).not.toMatch(/uses: pnpm\/action-setup/);
	});
});

describe("the web image", () => {
	const dockerfile = read("deploy/Dockerfile.web");

	it("is published for both architectures from one build on the builder's own, of which only the static files reach it", () => {
		const publish = parse(read(".github/workflows/publish.yml")) as any;
		expect(publish.jobs.image.steps.find((s: any) => s.uses?.startsWith("docker/build-push-action")).with.platforms).toBe("linux/amd64,linux/arm64");
		const [, build, runtime] = dockerfile.split(/^FROM /m);
		// With a default, so Docker's older builder, which sets no BUILDPLATFORM, can still build the file.
		expect(build).toMatch(/^--platform=\$\{BUILDPLATFORM:-linux\} node:\S+ AS web$/m);
		// The image itself is each target's: nothing pins it, and nothing but the built app is taken from the builder's stage.
		expect(runtime).not.toContain("--platform");
		expect(runtime!.match(/^COPY --from=.*$/gm)).toEqual(["COPY --from=web /app/web/dist /app/dist"]);
		expect(runtime).toMatch(/^LABEL org\.opencontainers\.image\.version=\$PIM_VERSION org\.opencontainers\.image\.revision=\$PIM_REVISION$/m);
	});

	it("stops a build that hangs after a few minutes, saying why, and otherwise keeps the build's own result", () => {
		const command = /^RUN (timeout .*npm run build.*)$/m.exec(dockerfile)![1]!;
		const bin = mkdtempSync(join(tmpdir(), "pim-web-build-"));
		const run = (npm: string, budget = "5m") => {
			writeFileSync(join(bin, "npm"), `#!/bin/sh\n${npm}\n`);
			chmodSync(join(bin, "npm"), 0o755);
			expect(command).toContain(" 5m npm run build");
			return spawnSync("sh", ["-c", command.replace(" 5m ", ` ${budget} `)], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8", timeout: 20_000 });
		};
		try {
			expect(run("exit 0")).toMatchObject({ status: 0, stderr: "" });
			expect(run("exit 3")).toMatchObject({ status: 3, stderr: "" });
			// The hang is in a child of npm's, as the bundler's is; were it left running, it would hold the pipes open past the test's own limit.
			const hung = run("sleep 60 & wait", "0.5s");
			expect(hung.error).toBeUndefined();
			expect(hung.status).toBe(124);
			expect(hung.stderr).toContain("the web app's build did not finish within 5 minutes");
		} finally {
			rmSync(bin, { recursive: true, force: true });
		}
	});
});

describe("the Compose homelab profile", () => {
	const compose = parse(read("deploy/compose/compose.yaml"), { merge: true }) as any;
	const text = read("deploy/compose/compose.yaml");
	const env = read("deploy/compose/env.example");

	it("is self-contained: no Kubernetes, no Temporal, nothing from Cloudflare, no AWS service", () => {
		// What the stack runs (not the comments that say what it avoids).
		const effective = JSON.stringify(compose);
		for (const forbidden of [/temporal/i, /kubernetes|kubectl|k3s/i, /cloudflare|wrangler|workerd|durable[_ ]?object/i, /\bamazonaws\b|amazon\/|\blambda\b|\bdynamodb\b/i]) expect(effective, String(forbidden)).not.toMatch(forbidden);
		for (const [name, service] of Object.entries<any>(compose.services)) expect(service.image ?? service.build, name).toBeDefined();
	});

	it("has the core services, and the optional ones only behind profiles, so Pim starts with computer and coding off", () => {
		const core = ["caddy", "postgres", "pgbouncer", "nats", "seaweedfs", "objects-init", "migrator", "gate", "live", "runner", "forge", "maintenance", "web", "sandboxd"];
		for (const name of core) expect(compose.services[name], name).toBeDefined();
		for (const name of core) expect(compose.services[name].profiles, `${name} is core`).toBeUndefined();
		const profiled: Record<string, string[]> = { relay: ["computer"], coturn: ["computer"], "workspace-image": ["coding"], "openshell-pki": ["coding"], "openshell-client": ["coding"], "openshell-gateway": ["coding"], prometheus: ["observability"], grafana: ["observability"] };
		for (const [name, profiles] of Object.entries(profiled)) expect(compose.services[name].profiles, name).toEqual(profiles);
		// Nothing in the core waits for an optional service.
		for (const name of core) for (const dep of Object.keys(compose.services[name].depends_on ?? {})) expect(core, `${name} depends on ${dep}`).toContain(dep);
		expect(Object.keys(compose.services.runner.depends_on)).toEqual(expect.arrayContaining(["migrator", "pgbouncer", "nats", "objects-init"]));
	});

	it("runs coding sandboxes on a pinned OpenShell gateway that only the gate and forge roles can authenticate to, and that no sandbox can reach", () => {
		const gateway = compose.services["openshell-gateway"];
		const toml = read("deploy/compose/openshell/gateway.toml");
		// Pinned by digest, as the runtime and supervisor images it starts are.
		for (const image of [gateway.image, compose.services["openshell-pki"].image, toml.match(/sandbox_runtime_image\s*=\s*"([^"]+)"/)![1], toml.match(/supervisor_image\s*=\s*"([^"]+)"/)![1]]) expect(image, image).toMatch(/:0\.1\.10@sha256:[0-9a-f]{64}$/);
		// The Docker socket is the gateway's alone; nothing else in the stack holds it.
		for (const [name, service] of Object.entries<any>(compose.services)) {
			const holds = JSON.stringify(service.volumes ?? []).includes("docker.sock");
			expect(holds, name).toBe(name === "openshell-gateway");
		}
		// Its port is on the host's loopback only (the sandboxes' supervisors run in the host's network namespace), and it answers only clients of its own CA.
		expect(gateway.ports).toEqual(["127.0.0.1:8080:8080"]);
		expect(toml).toMatch(/\[openshell\.gateway\.mtls_auth\]\s+enabled = true/);
		expect(toml).not.toMatch(/disable_tls|allow_unauthenticated_users\s*=\s*true/);
		// Pim's roles cannot add a mount, a bind or a volume to a sandbox.
		expect(toml).toMatch(/allow_driver_config\s*=\s*false/);
		expect(toml).toMatch(/enable_bind_mounts\s*=\s*false/);
		// Only the gate and forge roles get the client certificate, and not the CA's key or the token signing key.
		for (const [name, service] of Object.entries<any>(compose.services)) expect(JSON.stringify(service.volumes ?? []).includes("openshell-client:"), name).toBe(["gate", "forge", "openshell-client"].includes(name));
		// The Runner (which runs an agent's coding_stop) is given neither, so it leaves deleting an archived thread's sandbox to the forge role (`ForgeWorker.reapArchived`) and never reaches for the gateway.
		for (const name of ["gate", "forge"]) expect(Object.keys(compose.services[name].environment), name).toEqual(expect.arrayContaining(["PIM_OPENSHELL_CA", "PIM_OPENSHELL_CERT", "PIM_OPENSHELL_KEY"]));
		for (const name of ["runner", "live", "maintenance"]) expect(Object.keys(compose.services[name].environment), name).not.toContain("PIM_OPENSHELL_CA");
		// The runner asks Forge for the sandbox's state (pim_diagnostics), since it has no route to it.
		expect(compose.services.runner.environment.PIM_FORGE_URL).toBe("http://forge:8080");
		expect(compose.services["openshell-client"].command.join(" ")).toMatch(/\/pki\/ca\.crt \/pki\/client\/tls\.crt \/pki\/client\/tls\.key/);
		expect(compose.services["openshell-client"].command.join(" ")).not.toMatch(/ca\.key|jwt/);
		// No manager, agent daemon or egress proxy of Pim's is left in the stack.
		for (const gone of ["sandbox-manager", "egress-proxy", "docker-socket-proxy"]) expect(compose.services[gone], gone).toBeUndefined();
	});

	it("makes the web app its own component: its own image, container and volume, no dependency on the backend, and nothing of it in the backend's image or services", () => {
		const web = compose.services.web;
		expect(web.image).toMatch(/PIM_WEB_IMAGE/);
		expect(web.image).not.toMatch(/\$\{PIM_IMAGE/);
		expect(web.volumes).toEqual(["pim-web:/web-releases"]);
		expect(compose.volumes).toHaveProperty("pim-web");
		// It has no secret, no database and no service to wait for, so it starts and is replaced alone.
		expect(web.env_file).toBeUndefined();
		expect(web.depends_on).toBeUndefined();
		expect(JSON.stringify(web.environment)).not.toMatch(/PASSWORD|SECRET|KEK|DATABASE|NATS|S3/);
		expect(web.read_only).toBe(true);
		expect(web.cap_drop).toEqual(["ALL"]);
		// Nothing else mounts the volume or is told where a build is.
		for (const [name, service] of Object.entries<any>(compose.services)) {
			if (name !== "web") expect(JSON.stringify([service.volumes ?? [], service.environment ?? {}]), name).not.toMatch(/pim-web|PIM_WEB_/);
		}
		expect(compose.services.caddy.depends_on.web.condition).toBe("service_healthy");
		expect(compose.services["web-release"]).toBeUndefined();
		// The backend image has no web stage, no web build and no variable that points at one.
		const backend = read("deploy/Dockerfile.server");
		expect(backend).not.toMatch(/AS web\b|web\/dist|PIM_WEB_DIR|PIM_WEB_RELEASES|\/web-releases/);
		const frontend = read("deploy/Dockerfile.web");
		expect(frontend).toMatch(/COPY --from=web \/app\/web\/dist \/app\/dist/);
		expect(frontend).toMatch(/ENTRYPOINT \["node", "src\/main\.js"\]/);
		expect(frontend).not.toMatch(/packages\/server\/src|COPY services\/(computer|displayd)/);
		expect(env).toMatch(/^PIM_WEB_IMAGE=ghcr\.io\/ajac-zero\/pim-web:stable$/m);
	});

	it("runs codemode on the sandboxd sidecar: its own image and container, reached by the roles with the shared secret, and nothing else anywhere", () => {
		const sb = compose.services.sandboxd;
		expect(sb.image).toBe("${PIM_SANDBOXD_IMAGE:-ghcr.io/ajac-zero/pim-sandboxd:stable}");
		expect(sb.build).toMatchObject({ context: "../..", dockerfile: "deploy/Dockerfile.sandboxd" });
		expect(sb.profiles).toBeUndefined();
		expect(sb.restart).toBe("unless-stopped");
		expect(sb.read_only).toBe(true);
		expect(sb.tmpfs).toEqual(["/tmp"]);
		expect(sb.cap_drop).toEqual(["ALL"]);
		expect(sb.security_opt).toContain("no-new-privileges:true");
		// Internal only, publishing nothing: the roles are its only callers, and it holds no credential but the secret.
		expect(sb.networks).toEqual(["internal"]);
		expect(sb.ports).toBeUndefined();
		expect(sb.env_file).toBeUndefined();
		expect(Object.keys(sb.environment).sort()).toEqual(["PIM_SANDBOXD_BIND", "PIM_SANDBOXD_SECRET"]);
		expect(sb.environment.PIM_SANDBOXD_BIND).toBe("0.0.0.0:8080");
		expect(sb.environment.PIM_SANDBOXD_SECRET).toMatch(/^\$\{PIM_SANDBOXD_SECRET:\?set PIM_SANDBOXD_SECRET in \.env\}$/);
		// The slim runtime has no curl or wget: the binary probes its own /healthz.
		expect(sb.healthcheck.test).toEqual(["CMD", "/usr/local/bin/sandboxd", "--healthcheck"]);
		expect(read("deploy/Dockerfile.sandboxd")).toMatch(/ENTRYPOINT \["\/usr\/local\/bin\/sandboxd"\]/);
		expect(read("deploy/Dockerfile.sandboxd")).toMatch(/^USER sandboxd$/m);
		// Every role is given the sidecar's address and secret and waits for it healthy; the migrator (which runs no
		// codemode) is given them through the shared environment but does not wait for it.
		for (const name of ["gate", "live", "runner", "forge", "maintenance", "relay", "migrator"]) {
			expect(compose.services[name].environment.PIM_SANDBOXD_URL, name).toBe("http://sandboxd:8080");
			expect(compose.services[name].environment.PIM_SANDBOXD_SECRET, name).toBe(sb.environment.PIM_SANDBOXD_SECRET);
		}
		for (const name of ["gate", "live", "runner", "forge", "maintenance"]) expect(compose.services[name].depends_on.sandboxd, name).toEqual({ condition: "service_healthy" });
		expect(compose.services.migrator.depends_on.sandboxd).toBeUndefined();
		// The secret's name appears in no other service's environment: web, caddy, the broker and celld never hold it.
		const holders = Object.entries<any>(compose.services).filter(([, s]) => s.environment && "PIM_SANDBOXD_SECRET" in s.environment).map(([name]) => name).sort();
		expect(holders).toEqual(["forge", "gate", "live", "maintenance", "migrator", "relay", "runner", "sandboxd"]);
		expect(env).toMatch(/^PIM_SANDBOXD_IMAGE=ghcr\.io\/ajac-zero\/pim-sandboxd:stable$/m);
		expect(env).toMatch(/^PIM_SANDBOXD_SECRET=CHANGE_ME$/m);
	});

	it("sends the backend's paths to the Gate and every other path to the web app, from one list that Caddy, Kubernetes and the preview share", () => {
		const caddy = read("deploy/compose/caddy/Caddyfile");
		const matcher = /@backend path ([^\n]+)/.exec(caddy)![1]!.split(" ");
		expect(matcher).toEqual(BACKEND_PATHS.flatMap((p) => [p, `${p}/*`]));
		// The content origin answers only published pages and the scripts their frames run.
		expect(caddy).toMatch(/@published path \/p \/p\/\*\n\s*handle @published \{\s*reverse_proxy gate:8080/);
		expect(caddy).toMatch(/handle \/artifact-runtime\/\* \{\s*reverse_proxy web:8080/);
		expect(caddy).toMatch(/handle \{\s*respond 404/);
		const preview = read("scripts/dev/preview.mjs");
		expect(preview).toContain('import { isBackendPath } from "../../services/web-host/src/routes.js"');
	});

	it("keeps celld apart: a hard memory limit, no route out, and S3 access to its own bucket only", () => {
		const celld = compose.services.celld;
		// The kernel's limit is the backstop for a tenant that allocates without end, so it has no swap to spill into, and the supervisor never gives up.
		expect(celld.mem_limit).toBe("1g");
		expect(celld.memswap_limit).toBe(celld.mem_limit);
		expect(celld.restart).toBe("always");
		expect(celld.cap_drop).toEqual(["ALL"]);
		expect(celld.read_only).toBe(true);
		// It gets none of Pim's secrets, and sits on the one network with no gateway, with nothing but the S3 relay and the proxy.
		expect(celld.env_file).toBeUndefined();
		expect(celld.networks).toEqual(["deploy"]);
		expect(compose.networks.deploy.internal).toBe(true);
		expect(celld.environment.CELLD_INTERNAL_ADDR).toMatch(/^127\.0\.0\.1:/);
		const onDeploy = Object.entries<any>(compose.services).filter(([, s]) => (Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {})).includes("deploy")).map(([name]) => name);
		expect(onDeploy.sort()).toEqual(["caddy", "celld", "deploy-s3"]);
		// Its identity can use its own bucket and no other, and the compose file gives it a key of its own.
		const identity = JSON.parse(read("deploy/compose/seaweedfs/s3.json.template")).identities.find((i: any) => i.name === "celld");
		expect(identity.actions.length).toBeGreaterThan(0);
		for (const action of identity.actions) expect(action).toMatch(/^[A-Za-z]+:__CELLD_BUCKET__$/);
		expect(celld.environment.AWS_ACCESS_KEY_ID).toMatch(/CELLD_S3_ACCESS_KEY/);
		expect(env).toMatch(/^CELLD_S3_SECRET_KEY=CHANGE_ME$/m);
		// With no hostname set, the route is for a name nothing resolves.
		expect(compose.services.caddy.environment.PIM_DEPLOY_DOMAIN).toMatch(/:-deploy\.invalid\}/);
		// The Dockerfile checks the release's digest.
		expect(read("deploy/compose/celld/Dockerfile")).toMatch(/sha256sum -c/);
	});

	it("backs up and restores celld's bucket and the deploy broker's state together, stopping both for the copy and for the restore", () => {
		const directory = mkdtempSync(join(tmpdir(), "pim-backup-"));
		const scripts = join(directory, "scripts", "v2-backup");
		const compose_ = join(directory, "deploy", "compose");
		execFileSync("mkdir", ["-p", scripts, compose_, join(directory, "bin")]);
		for (const f of ["compose-backup.sh", "compose-restore.sh"]) cpSync(join(ROOT, "scripts/backup", f), join(scripts, f));
		writeFileSync(join(compose_, ".env"), "PIM_PUBLIC_URL=https://pim.example.test\nSEAWEED_ACCESS_KEY=admin-key\nSEAWEED_SECRET_KEY=admin-secret\nCELLD_S3_ACCESS_KEY=celld-key\nCELLD_S3_SECRET_KEY=celld-secret\n");
		// pim.sh and docker record what they are asked, in one log; a `docker run` that syncs celld's bucket fails while FAIL_CELLD_SYNC is set.
		const log = join(directory, "log");
		writeFileSync(join(compose_, "pim.sh"), `#!/bin/sh\necho "pim.sh $*" >> "${log}"\n`);
		writeFileSync(join(directory, "bin", "docker"), `#!/bin/sh\necho "docker $*" >> "${log}"\ncase "$*" in *"s3://celld-fleet"*) [ -z "\${FAIL_CELLD_SYNC:-}" ] || exit 1 ;; esac\n`);
		chmodSync(join(compose_, "pim.sh"), 0o755);
		chmodSync(join(directory, "bin", "docker"), 0o755);
		const run = (script: string, args: string[], extra: Record<string, string> = {}) => {
			writeFileSync(log, "");
			let code = 0;
			try {
				execFileSync("bash", [join(scripts, script), ...args], { env: { PATH: `${join(directory, "bin")}:${process.env.PATH}`, ...extra }, stdio: ["ignore", "ignore", "pipe"] });
			} catch (error: any) {
				code = error.status;
			}
			return { code, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
		};
		const out = join(directory, "out");
		const backup = run("compose-backup.sh", [out]);
		expect(backup.code).toBe(0);
		const at = (calls: string[], what: RegExp) => calls.findIndex((c) => what.test(c));
		// The broker is stopped, then celld, only around the copy of the two that must match, and both are started again.
		expect(at(backup.calls, /pim\.sh stop deploy-broker/)).toBeGreaterThan(at(backup.calls, /s3:\/\/pim-objects/));
		expect(at(backup.calls, /pim\.sh stop celld/)).toBeGreaterThan(at(backup.calls, /pim\.sh stop deploy-broker/));
		expect(at(backup.calls, /s3:\/\/celld-fleet/)).toBeGreaterThan(at(backup.calls, /pim\.sh stop celld/));
		expect(at(backup.calls, /deploy-broker-state:\/data:ro busybox:1.36 tar -C \/data -cf - \./)).toBeGreaterThan(at(backup.calls, /pim\.sh stop celld/));
		expect(at(backup.calls, /pim\.sh start celld deploy-broker/)).toBeGreaterThan(at(backup.calls, /deploy-broker-state\.tar/));
		// Nothing it writes is root's: the sync runs as the invoking user, and the broker's archive is streamed to a file this user makes.
		const syncs = backup.calls.filter((c) => c.startsWith("docker run") && c.includes("aws-cli"));
		expect(syncs).toHaveLength(2);
		for (const c of syncs) expect(c).toMatch(/--user \d+:\d+ -e HOME=\/tmp --network pim_internal -v .*\/objects:\/objects /);
		expect(backup.calls.some((c) => c.includes("-v") && c.includes(":/out"))).toBe(false);
		// Pim's own identity does both bucket copies: celld's credentials go to nothing.
		expect(backup.calls.filter((c) => c.startsWith("docker run") && c.includes("aws-cli")).every((c) => c.includes("AWS_ACCESS_KEY_ID=admin-key") && !c.includes("celld-key") && !c.includes("celld-secret"))).toBe(true);
		const stamp = readdirSync(out)[0]!;
		expect(readdirSync(join(out, stamp, "objects")).sort()).toEqual(["celld-fleet", "pim-objects"]);
		// A copy that fails still starts celld again.
		const failed = run("compose-backup.sh", [join(directory, "out2")], { FAIL_CELLD_SYNC: "1" });
		expect(failed.code).not.toBe(0);
		expect(failed.calls.at(-1)).toBe("pim.sh start celld deploy-broker");
		// Restore: celld is stopped with the rest before the database is touched, its bucket is replaced and its local state dropped, and `up` starts it.
		const dir = join(out, stamp);
		// The stand-in docker wrote no archive but the empty file its stdout was redirected to, which the checksum list already holds.
		expect(readFileSync(join(dir, "deploy-broker-state.tar"), "utf8")).toBe("");
		const restored = run("compose-restore.sh", [dir, "r1"]);
		expect(restored.code).toBe(0);
		expect(restored.calls[0]).toBe("pim.sh stop caddy deploy-broker celld gate live runner forge maintenance");
		expect(at(restored.calls, /s3 sync \/objects\/celld-fleet s3:\/\/celld-fleet --delete/)).toBeGreaterThan(at(restored.calls, /pg_restore/));
		expect(at(restored.calls, /celld-state:\/state/)).toBeGreaterThan(at(restored.calls, /s3:\/\/celld-fleet/));
		// The broker's state comes back with the bucket, after it, while both are stopped.
		expect(at(restored.calls, /deploy-broker-state:\/data .* tar -C \/data -xf \/in\/deploy-broker-state\.tar/)).toBeGreaterThan(at(restored.calls, /celld-state:\/state/));
		expect(restored.calls.at(-1)).toBe("pim.sh up -d");
		// A backup from before the broker's state was kept has only the bucket: the bucket is restored and the broker's state is left as it is, not emptied or replaced.
		execFileSync("sh", ["-c", "rm deploy-broker-state.tar && sed -i '/deploy-broker-state.tar/d' SHA256SUMS"], { cwd: dir });
		const noState = run("compose-restore.sh", [dir, "r2"]);
		expect(noState.code).toBe(0);
		expect(noState.calls.some((c) => /s3:\/\/celld-fleet/.test(c))).toBe(true);
		expect(noState.calls.some((c) => /deploy-broker-state/.test(c))).toBe(false);
		// One from before celld was backed up has neither: both are left alone.
		execFileSync("rm", ["-rf", join(dir, "objects", "celld-fleet")]);
		const older = run("compose-restore.sh", [dir, "r3"]);
		expect(older.code).toBe(0);
		expect(older.calls.some((c) => /celld-fleet|celld-state|deploy-broker-state/.test(c))).toBe(false);
	});

	it("puts the deploy broker between a space's machine and celld: it alone holds the bucket key, it is reached through Caddy under /api/deploy, and celld cannot reach it", () => {
		const broker = compose.services["deploy-broker"];
		// The key to celld's bucket is in celld, the storage that renders its identity, and the broker: no Pim role, and nothing a machine or a Worker reaches.
		const holders = Object.entries<any>(compose.services).filter(([, s]) => JSON.stringify(s.environment ?? {}).includes("CELLD_S3_SECRET_KEY")).map(([name]) => name);
		expect(holders.sort()).toEqual(["celld", "deploy-broker", "seaweedfs"]);
		// It gets none of Pim's secrets but the ingress secret it checks, and celld is not on its network: the app's code cannot call it.
		expect(broker.env_file).toBeUndefined();
		// Its one network has no gateway, and holds only Caddy, the Gate, the S3 relay and the broker: no internet, and no route to PostgreSQL, NATS or SeaweedFS's own ports.
		expect(broker.networks).toEqual(["deploy-control"]);
		expect(compose.networks["deploy-control"].internal).toBe(true);
		const onControl = Object.entries<any>(compose.services).filter(([, s]) => (Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {})).includes("deploy-control")).map(([name]) => name);
		expect(onControl.sort()).toEqual(["caddy", "deploy-broker", "deploy-s3", "gate"]);
		expect(read("deploy/compose/compose.local.yaml")).toMatch(/networks: !override \[[^\]]*deploy-control/);
		expect(Object.keys(broker.environment).filter((k) => /DATABASE|KEK|PASSWORD|NATS/.test(k))).toEqual([]);
		expect(broker.read_only).toBe(true);
		expect(broker.mem_limit).toBeDefined();
		// It is built with celld from the celld image, so the version is pinned once.
		expect(broker.build.additional_contexts.celld).toBe("service:celld");
		expect(broker.depends_on.gate.condition).toBe("service_healthy");
		// Caddy sends /api/deploy to it, signed with the ingress secret, ahead of the backend's own paths.
		const caddy = read("deploy/compose/caddy/Caddyfile");
		const deploy = caddy.indexOf("@deploy path /api/deploy /api/deploy/*");
		expect(deploy).toBeGreaterThan(-1);
		expect(deploy).toBeLessThan(caddy.indexOf("@backend path"));
		expect(caddy).toMatch(/handle @deploy \{\s*reverse_proxy deploy-broker:8080 \{\s*import headers/);
		// Each app is at its own name under the deploy domain: Caddy serves the wildcard, gets a certificate for a name only when the broker says an app has it, and sends it to celld with no Pim header.
		expect(broker.environment.DEPLOY_DOMAIN).toMatch(/PIM_DEPLOY_DOMAIN/);
		expect(compose.services.caddy.environment.PIM_DEPLOY_SITE).toMatch(/\*\.\$\{PIM_DEPLOY_DOMAIN/);
		expect(caddy).toMatch(/on_demand_tls \{\s*ask http:\/\/deploy-broker:8080\/ask\s*\}/);
		expect(caddy).toMatch(/\{\$PIM_DEPLOY_SITE\} \{\s*tls \{\s*on_demand\s*\}\s*import deploy_upstream/);
		expect(caddy.match(/\(deploy_upstream\) \{[^}]*\}[^}]*\}/)![0]).not.toContain("header_up");
		for (const name of ["PIM_DEPLOY_MAX_APPS_PER_SPACE", "PIM_DEPLOY_MAX_APPS", "PIM_DEPLOY_MAX_BYTES_PER_SPACE", "PIM_DEPLOY_MAX_BUILDS", "PIM_DEPLOY_KEEP"]) expect(JSON.stringify(broker.environment), name).toContain(name);
	});

	it("releases the web app by its own tag: a pim.sh command that replaces only the web container, and rolls its image back on failure", () => {
		const directory = mkdtempSync(join(tmpdir(), "pim-sh-"));
		const compose_ = join(directory, "deploy", "compose");
		execFileSync("mkdir", ["-p", compose_, join(directory, "bin")]);
		cpSync(join(ROOT, "deploy/compose/pim.sh"), join(compose_, "pim.sh"));
		writeFileSync(join(compose_, "compose.yaml"), "services: {}\n");
		writeFileSync(join(compose_, ".env"), "PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:backend\nPIM_WEB_IMAGE=ghcr.io/ajac-zero/pim-web:stable@sha256:old\nPIM_PUBLIC_URL=https://pim.example.test\n");
		// A docker that records what it is asked, knows the registry's digest for the web image, and fails `up` while FAIL_UP is set.
		const docker = join(directory, "bin", "docker");
		writeFileSync(docker, `#!/bin/sh\necho "$@" >> "$DOCKER_LOG"\ncase "$1" in\n  pull) exit 0 ;;\n  image) echo "ghcr.io/ajac-zero/pim-web@sha256:new" ;;\n  compose) case "$*" in *" up "*) [ -z "\${FAIL_UP:-}" ] ;; esac ;;\nesac\n`);
		chmodSync(docker, 0o755);
		const run = (extra: Record<string, string>) => {
			try {
				return { out: execFileSync("sh", [join(compose_, "pim.sh"), "update-web"], { cwd: compose_, env: { PATH: `${join(directory, "bin")}:${process.env.PATH}`, DOCKER_LOG: join(directory, "log"), ...extra }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), code: 0 };
			} catch (error: any) {
				return { out: String(error.stdout ?? ""), code: error.status as number };
			}
		};
		const envFile = () => readFileSync(join(compose_, ".env"), "utf8");
		// Succeeds: only the web image is moved, and only the `web` container is replaced, without its dependencies.
		const updated = run({});
		expect(updated.code).toBe(0);
		expect(JSON.parse(updated.out.trim().split("\n").at(-1)!)).toMatchObject({ event: "pim.update.web", result: "updated", to: "ghcr.io/ajac-zero/pim-web:stable@sha256:new" });
		expect(envFile()).toContain("PIM_WEB_IMAGE=ghcr.io/ajac-zero/pim-web:stable@sha256:new");
		expect(envFile()).toContain("PIM_WEB_IMAGE_PREVIOUS=ghcr.io/ajac-zero/pim-web:stable@sha256:old");
		expect(envFile()).toContain("PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:backend");
		const log = readFileSync(join(directory, "log"), "utf8");
		expect(log).toContain("compose -f compose.yaml up -d --no-deps --wait web");
		expect(log).not.toMatch(/backup|pim:stable|up -d --wait\n/);
		// Fails: the previous image is put back.
		writeFileSync(join(compose_, ".env"), "PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:backend\nPIM_WEB_IMAGE=ghcr.io/ajac-zero/pim-web:stable@sha256:old\nPIM_PUBLIC_URL=https://pim.example.test\n");
		const failed = run({ FAIL_UP: "1" });
		expect(failed.code).toBe(1);
		expect(JSON.parse(failed.out.trim().split("\n").at(-1)!)).toMatchObject({ result: "rolled_back" });
		expect(envFile()).toContain("PIM_WEB_IMAGE=ghcr.io/ajac-zero/pim-web:stable@sha256:old");
		rmSync(directory, { recursive: true, force: true });
	});

	it("prunes old backups on update, and removes root-owned legacy ones from a container instead of aborting", () => {
		const directory = mkdtempSync(join(tmpdir(), "pim-sh-prune-"));
		try {
			const compose_ = join(directory, "deploy", "compose");
			execFileSync("mkdir", ["-p", compose_, join(directory, "bin"), join(directory, "scripts", "backup"), join(directory, "backups", "20240101T000000Z"), join(directory, "backups", "20240102T000000Z"), join(directory, "backups", "20240103T000000Z")]);
			cpSync(join(ROOT, "deploy/compose/pim.sh"), join(compose_, "pim.sh"));
			writeFileSync(join(compose_, "compose.yaml"), "services: {}\n");
			writeFileSync(join(compose_, ".env"), `PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:old\nPIM_PUBLIC_URL=https://pim.example.test\nPIM_BACKUP_DIR=${join(directory, "backups")}\nPIM_BACKUP_KEEP=1\n`);
			writeFileSync(join(directory, "scripts", "backup", "compose-backup.sh"), "#!/bin/sh\nmkdir -p \"$1/20240104T000000Z\"\n");
			chmodSync(join(directory, "scripts", "backup", "compose-backup.sh"), 0o755);
			const log = join(directory, "log");
			writeFileSync(log, "");
			// An operator's rm cannot remove the oldest backup (root's files); the stand-in docker removes what it is asked to.
			writeFileSync(join(directory, "bin", "rm"), `#!/bin/sh\ncase "$*" in *20240101T000000Z*) echo "rm: Permission denied" >&2; exit 1 ;; esac\nexec /bin/rm "$@"\n`);
			writeFileSync(join(directory, "bin", "docker"), `#!/bin/sh\necho "$@" >> "${log}"\ncase "$1" in\n  image) echo "ghcr.io/ajac-zero/pim@sha256:new" ;;\n  run) for a; do last=$a; done; /bin/rm -rf "${join(directory, "backups")}/$(basename "$last")" ;;\nesac\n`);
			for (const f of ["rm", "docker"]) chmodSync(join(directory, "bin", f), 0o755);
			const out = execFileSync("sh", [join(compose_, "pim.sh"), "update"], { cwd: compose_, env: { PATH: `${join(directory, "bin")}:${process.env.PATH}` }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
			expect(JSON.parse(out.trim().split("\n").at(-1)!)).toMatchObject({ result: "updated" });
			expect(readFileSync(log, "utf8")).toContain(`run --rm -v ${join(directory, "backups")}:/backups busybox:1.36 rm -rf /backups/20240101T000000Z`);
			expect(readdirSync(join(directory, "backups"))).toEqual(["20240104T000000Z"]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("updates the backend, the web app and the sandbox together, and a web image that cannot be pulled, or a stack that does not come up, leaves or puts back all three pins", () => {
		const directory = mkdtempSync(join(tmpdir(), "pim-sh-update-"));
		try {
			const compose_ = join(directory, "deploy", "compose");
			execFileSync("mkdir", ["-p", compose_, join(directory, "bin"), join(directory, "scripts", "backup")]);
			cpSync(join(ROOT, "deploy/compose/pim.sh"), join(compose_, "pim.sh"));
			writeFileSync(join(compose_, "compose.yaml"), "services: {}\n");
			writeFileSync(join(directory, "scripts", "backup", "compose-backup.sh"), "#!/bin/sh\nmkdir -p \"$1\"\necho backup >> \"$DOCKER_LOG\"\n");
			chmodSync(join(directory, "scripts", "backup", "compose-backup.sh"), 0o755);
			const docker = join(directory, "bin", "docker");
			writeFileSync(docker, `#!/bin/sh\necho "$@" >> "$DOCKER_LOG"\ncase "$1" in\n  pull) case "$*" in *pim-web*) [ -z "\${PULL_FAIL_WEB:-}" ] ;; esac ;;\n  image) echo "ghcr.io/ajac-zero/pim@sha256:newbackend"; echo "ghcr.io/ajac-zero/pim-web@sha256:newweb"; echo "ghcr.io/ajac-zero/pim-sandboxd@sha256:newsandboxd" ;;\n  compose) case "$*" in *" up "*) [ -z "\${FAIL_UP:-}" ] ;; esac ;;\nesac\n`);
			chmodSync(docker, 0o755);
			const before = "PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:oldbackend\nPIM_WEB_IMAGE=ghcr.io/ajac-zero/pim-web:stable@sha256:oldweb\nPIM_SANDBOXD_IMAGE=ghcr.io/ajac-zero/pim-sandboxd:stable@sha256:oldsandboxd\nPIM_PUBLIC_URL=https://pim.example.test\n";
			const envFile = () => readFileSync(join(compose_, ".env"), "utf8");
			const run = (extra: Record<string, string>) => {
				writeFileSync(join(compose_, ".env"), before);
				writeFileSync(join(directory, "log"), "");
				try {
					return { out: execFileSync("sh", [join(compose_, "pim.sh"), "update"], { cwd: compose_, env: { PATH: `${join(directory, "bin")}:${process.env.PATH}`, DOCKER_LOG: join(directory, "log"), ...extra }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), code: 0 };
				} catch (error: any) {
					return { out: String(error.stdout ?? ""), code: error.status as number };
				}
			};
			const last = (out: string) => JSON.parse(out.trim().split("\n").at(-1)!);
			const log = () => readFileSync(join(directory, "log"), "utf8");
			// All three images are pulled, backed up first, and all three pins move in the one `up` that recreates the stack.
			const updated = run({});
			expect(updated.code).toBe(0);
			expect(last(updated.out)).toMatchObject({ result: "updated" });
			expect(envFile()).toContain("PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:newbackend");
			expect(envFile()).toContain("PIM_WEB_IMAGE=ghcr.io/ajac-zero/pim-web:stable@sha256:newweb");
			expect(envFile()).toContain("PIM_WEB_IMAGE_PREVIOUS=ghcr.io/ajac-zero/pim-web:stable@sha256:oldweb");
			expect(envFile()).toContain("PIM_SANDBOXD_IMAGE=ghcr.io/ajac-zero/pim-sandboxd:stable@sha256:newsandboxd");
			expect(envFile()).toContain("PIM_SANDBOXD_IMAGE_PREVIOUS=ghcr.io/ajac-zero/pim-sandboxd:stable@sha256:oldsandboxd");
			// An .env from before the sidecar gains its secret when the new stack is brought up, never before.
			expect(envFile()).toMatch(/^PIM_SANDBOXD_SECRET=.+$/m);
			expect(log().split("\n").filter((l) => /^pull|backup|compose .* up/.test(l))).toEqual(["pull -q ghcr.io/ajac-zero/pim:stable", "pull -q ghcr.io/ajac-zero/pim-web:stable", "pull -q ghcr.io/ajac-zero/pim-sandboxd:stable", "backup", "compose -f compose.yaml up -d --wait"]);
			// A web image that cannot be pulled (not published yet) stops the update before anything is backed up, pinned or recreated: the running stack is as it was.
			const unpublished = run({ PULL_FAIL_WEB: "1" });
			expect(unpublished.code).toBe(1);
			expect(last(unpublished.out)).toMatchObject({ result: "failed" });
			expect(envFile()).toBe(before);
			expect(log()).not.toMatch(/backup|compose/);
			// A stack that does not come up with the new three goes back to the old backend, web app and sandbox together.
			const broken = run({ FAIL_UP: "1" });
			expect(broken.code).toBe(1);
			expect(last(broken.out)).toMatchObject({ result: "rolled_back" });
			expect(envFile()).toContain("PIM_IMAGE=ghcr.io/ajac-zero/pim:stable@sha256:oldbackend");
			expect(envFile()).toContain("PIM_WEB_IMAGE=ghcr.io/ajac-zero/pim-web:stable@sha256:oldweb");
			expect(envFile()).toContain("PIM_SANDBOXD_IMAGE=ghcr.io/ajac-zero/pim-sandboxd:stable@sha256:oldsandboxd");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("orders startup by health: postgres, then pooler and migrator, then roles; roles wait for the migrator to finish", () => {
		expect(compose.services.pgbouncer.depends_on.postgres.condition).toBe("service_healthy");
		expect(compose.services.migrator.depends_on.postgres.condition).toBe("service_healthy");
		for (const role of ["gate", "live", "runner", "forge", "maintenance"]) {
			const deps = compose.services[role].depends_on;
			expect(deps.migrator.condition, role).toBe("service_completed_successfully");
			// Codemode runs only in the sidecar, so no role starts before it is healthy.
			expect(deps.sandboxd.condition, role).toBe("service_healthy");
			expect(compose.services[role].healthcheck, role).toBeDefined();
		}
		expect(compose.services.caddy.depends_on.gate.condition).toBe("service_healthy");
		// No dependency cycle among services.
		const visiting = new Set<string>();
		const done = new Set<string>();
		const visit = (name: string) => {
			expect(visiting.has(name), `cycle through ${name}`).toBe(false);
			if (done.has(name)) return;
			visiting.add(name);
			for (const dep of Object.keys(compose.services[name].depends_on ?? {})) visit(dep);
			visiting.delete(name);
			done.add(name);
		};
		for (const name of Object.keys(compose.services)) visit(name);
	});

	it("runs PostgreSQL 17 with no unsafe durability flag anywhere, and scoped non-superuser roles", () => {
		expect(compose.services.postgres.image).toMatch(/^postgres:17\./);
		const conf = read("deploy/compose/postgres/postgresql.conf");
		expect(conf).toMatch(/^fsync = on$/m);
		expect(conf).toMatch(/^full_page_writes = on$/m);
		expect(conf).toMatch(/^synchronous_commit = on$/m);
		for (const file of ["deploy/compose/compose.yaml", "deploy/compose/postgres/postgresql.conf", "deploy/k8s/base/postgres.yaml"]) expect(read(file), file).not.toMatch(/fsync\s*=\s*off|full_page_writes\s*=\s*off|synchronous_commit\s*=\s*(off|local)|synchronous_commit:\s*"?(off|local)|unlogged/i);
		const init = read("deploy/compose/postgres/init/00-roles.sh");
		// The roles are the ones @pim/contracts' 0001_foundation.sql defines, and every login is a member of exactly its own.
		const foundation = read("packages/contracts/migrations/0001_foundation.sql");
		for (const role of ["pim_gate", "pim_runtime", "pim_live", "pim_forge", "pim_maintenance"]) {
			expect(foundation, role).toContain(`'${role}'`);
			expect(init, role).toMatch(new RegExp(`CREATE ROLE ${role} NOLOGIN`));
			expect(init, role).toMatch(new RegExp(`CREATE ROLE ${role}_login LOGIN .*IN ROLE ${role} NOSUPERUSER NOBYPASSRLS`));
		}
		expect(init).toMatch(/CREATE ROLE pim_migrator LOGIN .*NOSUPERUSER NOBYPASSRLS/);
		expect(init).not.toMatch(/\bSUPERUSER\b(?<!NOSUPERUSER)/);
		expect(init).not.toMatch(/pim_app_role|pim_runtime_role|pim_readonly_role/);
		// Statement timeouts equal the contracts' pool budgets.
		for (const [role, pool] of [["gate", "foreground"], ["live", "foreground"], ["runtime", "runtime"], ["forge", "forge"], ["maintenance", "maintenance"]] as const) expect(init, role).toContain(`ALTER ROLE pim_${role}_login SET statement_timeout = '${DEFAULT_POOL_BUDGETS[pool].statementTimeoutMs / 1000}s'`);
		const grants = read("packages/ops/sql/0502_grants.sql").replace(/^--.*$/gm, "");
		expect(grants).not.toMatch(/TO PUBLIC/);
		expect(grants).toMatch(/GRANT SELECT[^;]*secret_envelopes TO pim_gate/);
		expect(grants).not.toMatch(/secret_envelopes[^;]*TO[^;]*pim_live/);
	});

	it("gives every role an environment that @pim/contracts' loadProcessConfig accepts, and a role it names", () => {
		const filled = (value: unknown) => String(value).replace(/\$\{([A-Z0-9_]+)(?::[-?][^}]*)?\}/g, (_m, name: string) => (name === "PIM_PUBLIC_URL" ? "https://pim.example.test" : `value-of-${name}`));
		for (const [service, role] of [["gate", "gate"], ["live", "live"], ["runner", "runner"], ["forge", "forge"], ["maintenance", "maintenance"], ["relay", "relay"]] as const) {
			const env = Object.fromEntries(Object.entries<unknown>(compose.services[service].environment).map(([k, v]) => [k, filled(v)]));
			const config = loadProcessConfig(env);
			expect(config.role, service).toBe(role);
			expect(config.natsUrl).toBe("nats://nats:4222");
		}
		// The migrator is the SQL runner, not a process role.
		expect(compose.services.migrator.environment.PIM_ROLE).toBeUndefined();
	});

	it("pools connections in transaction mode with bounded per-role pools; the migrator and maintenance bypass the pooler", () => {
		const ini = read("deploy/compose/pgbouncer/pgbouncer.ini");
		expect(ini).toMatch(/^pool_mode = transaction$/m);
		expect(ini).toMatch(/^max_user_connections = \d+$/m);
		expect(ini).toMatch(/^max_db_connections = \d+$/m);
		expect(ini).toMatch(/^auth_type = scram-sha-256$/m);
		expect(compose.services.gate.environment.PIM_DATABASE_URL).toMatch(/pim_gate_login:.*@pgbouncer:6432\//);
		expect(compose.services.runner.environment.PIM_DATABASE_URL).toContain("pim_runtime_login");
		expect(compose.services.live.environment.PIM_DATABASE_URL).toContain("pim_live_login");
		expect(compose.services.forge.environment.PIM_DATABASE_URL).toContain("pim_forge_login");
		expect(compose.services.migrator.environment.PIM_DATABASE_URL).toMatch(/pim_migrator:.*@postgres:5432/);
		expect(compose.services.maintenance.environment.PIM_DATABASE_URL).toMatch(/pim_maintenance_login:.*@postgres:5432/);
	});

	it("scales Runners, drains them on stop, and routes the paths the audit lists to the right role", () => {
		expect(compose.services.runner.stop_grace_period).toBe("120s");
		expect(Number(compose.services.runner.environment.PIM_DRAIN_WINDOW_SECONDS)).toBeLessThan(120);
		const caddy = read("deploy/compose/caddy/Caddyfile");
		expect(caddy).toMatch(/@live path \/api\/ws[^\n]*\n\s*handle @live \{\s*reverse_proxy live:8080/);
		expect(caddy).not.toContain("canvas:8080");
		expect(compose.services.canvas).toBeUndefined();
		expect(caddy).toMatch(/\/api\/computer[\s\S]*reverse_proxy relay:8080/);
		expect(caddy).toMatch(/handle @backend \{\s*reverse_proxy gate:8080/);
		expect(caddy).toMatch(/handle \{\s*reverse_proxy web:8080/);
		expect(caddy).toContain("header_up X-Pim-Ingress-Secret {env.PIM_INGRESS_SECRET}");
	});

	it("takes every required variable from env.example, with no real secret committed, and hardens every Pim container", () => {
		const required = new Set([...text.matchAll(/\$\{([A-Z0-9_]+):\?/g)].map((m) => m[1]!));
		const defined = new Set([...env.matchAll(/^([A-Z0-9_]+)=/gm)].map((m) => m[1]!));
		for (const name of required) expect(defined.has(name), `${name} is in env.example`).toBe(true);
		// init-env.sh copies each line through `echo`, which expands a literal `\n` into a real
		// newline: a comment holding one sheds an uncommented continuation line that Compose
		// then refuses to parse the generated .env at all. Neither example may contain one.
		for (const file of ["deploy/compose/env.example", "deploy/quickstart/env.example"]) {
			const example = read(file);
			expect(example, file).not.toContain("\\n");
			for (const line of example.split("\n")) expect(line, `${file}: ${line}`).toMatch(/^($|#|[A-Za-z_][A-Za-z0-9_]*=)/);
		}
		for (const line of env.split("\n").filter((l) => /(PASSWORD|SECRET|KEY|TOKEN)[A-Z_0-9]*=/.test(l))) expect(line, line).toMatch(/=(CHANGE_ME|)$|=k1$|=pim-objects$/);
		for (const role of ["gate", "live", "runner", "forge", "maintenance", "migrator"]) {
			const s = compose.services[role];
			expect(s.read_only, role).toBe(true);
			expect(s.cap_drop, role).toEqual(["ALL"]);
			expect(s.security_opt, role).toContain("no-new-privileges:true");
		}
		for (const [name, service] of Object.entries<any>(compose.services)) if (service.image) expect(service.image, name).not.toMatch(/:latest$|^[^:]+$/);
		expect(compose.services.postgres.ports).toBeUndefined();
		expect(compose.services.caddy.ports).toBeDefined();
	});
});

describe("the quickstart stack", () => {
	const dir = "deploy/quickstart";
	const compose = parse(read(`${dir}/compose.yaml`), { merge: true }) as any;
	const caddy = read(`${dir}/Caddyfile`);
	/** What `init.sh` wrote: its `.env` as a map, and what it printed. */
	const init = (...args: string[]) => {
		const work = mkdtempSync(join(tmpdir(), "pim-quickstart-"));
		try {
			for (const file of ["init.sh", "env.example"]) cpSync(join(ROOT, dir, file), join(work, file));
			chmodSync(join(work, "init.sh"), 0o755);
			const printed = execFileSync("sh", [join(work, "init.sh"), ...args], { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			const text = readFileSync(join(work, ".env"), "utf8");
			const env = Object.fromEntries(text.split("\n").filter((l) => /^[A-Z0-9_a-z]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
			// A second run does not overwrite the keys that open what is stored.
			let again: unknown;
			try {
				execFileSync("sh", [join(work, "init.sh"), ...args], { cwd: work, stdio: "pipe" });
			} catch (error) {
				again = (error as { status: number }).status;
			}
			const runtimeText = readFileSync(join(work, "runtime.env"), "utf8");
			const runtime = Object.fromEntries(runtimeText.split("\n").filter((l) => /^[A-Z0-9_a-z]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
			const modeOf = (name: string) => (statSync(join(work, name)).mode & 0o777).toString(8);
			return { printed, env, text, again, mode: modeOf(".env"), runtime, runtimeMode: modeOf("runtime.env") };
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	};
	/** A compose value with `${VAR}`, `${VAR:-default}` and `${VAR:?message}` filled from `.env`, as Compose does. */
	const filled = (value: unknown, env: Record<string, string>) =>
		String(value).replace(/\$\{([A-Za-z0-9_]+)(?::([-?])([^}]*))?\}/g, (_m, name: string, op?: string, rest?: string) => {
			const set = env[name] !== undefined && env[name] !== "";
			if (set) return env[name]!;
			if (op === "?") throw new Error(`${name} is required: ${rest}`);
			return op === "-" ? rest! : "";
		});

	it("is five small services and a one-shot migrator, with no NATS, no S3 service and no PgBouncer, and every one hardened", () => {
		expect(Object.keys(compose.services).sort()).toEqual(["caddy", "migrator", "pim", "postgres", "sandboxd", "web"]);
		for (const [name, service] of Object.entries<any>(compose.services)) {
			expect(service.profiles, name).toBeUndefined();
			if (service.image) expect(service.image, name).not.toMatch(/:latest$|^[^:]+$/);
		}
		for (const name of ["pim", "migrator", "web", "sandboxd"]) {
			const s = compose.services[name];
			expect([s.read_only, s.cap_drop, s.security_opt], name).toEqual([true, ["ALL"], ["no-new-privileges:true"]]);
		}
		expect(compose.services.postgres.ports).toBeUndefined();
		expect(compose.services.pim.ports).toBeUndefined();
		expect(compose.services.sandboxd.ports).toBeUndefined();
		expect(compose.services.web.image).toBe("${PIM_WEB_IMAGE:-ghcr.io/ajac-zero/pim-web:stable}");
		expect(compose.services.sandboxd.image).toBe("${PIM_SANDBOXD_IMAGE:-ghcr.io/ajac-zero/pim-sandboxd:stable}");
		// The sandbox holds only its own secret and bind, on `internal` only, healthy by its own --healthcheck.
		expect(Object.keys(compose.services.sandboxd.environment).sort()).toEqual(["PIM_SANDBOXD_BIND", "PIM_SANDBOXD_SECRET"]);
		expect(compose.services.sandboxd.networks).toEqual(["internal"]);
		expect(compose.services.sandboxd.healthcheck.test).toEqual(["CMD", "/usr/local/bin/sandboxd", "--healthcheck"]);
		expect(compose.services.pim.environment.PIM_SANDBOXD_URL).toBe("http://sandboxd:8080");
		expect(JSON.stringify(compose)).not.toMatch(/nats|seaweed|pgbouncer|temporal|kubernetes|cloudflare/i);
		// Postgres comes first, then the migration, then Pim (which also waits for its sandbox), and Caddy waits for the two it sends requests to.
		expect(compose.services.migrator.command).toEqual(["migrate"]);
		expect(compose.services.migrator.restart).toBe("no");
		expect(compose.services.migrator.depends_on.postgres.condition).toBe("service_healthy");
		expect(compose.services.pim.depends_on).toEqual({ migrator: { condition: "service_completed_successfully" }, postgres: { condition: "service_healthy" }, sandboxd: { condition: "service_healthy" } });
		expect(Object.keys(compose.services.caddy.depends_on).sort()).toEqual(["pim", "web"]);
		// Credential scoping: pim reads only the derived runtime.env; no other service reads .env whole.
		expect(compose.services.pim.env_file).toEqual(["runtime.env"]);
		for (const name of ["migrator", "web", "caddy", "sandboxd"]) expect(compose.services[name].env_file, name).toBeUndefined();
	});

	it("runs every role in one process on files in a volume, with no NATS and no S3, and a configuration Pim accepts", () => {
		const pim = compose.services.pim;
		expect(pim.command).toEqual(["all-in-one"]);
		expect(pim.volumes).toEqual(["pim-objects:/data/objects"]);
		expect(compose.volumes).toHaveProperty("pim-objects");
		const { env } = init("http://localhost:8088");
		const config = loadProcessConfig(Object.fromEntries(Object.entries<unknown>(pim.environment).map(([k, v]) => [k, filled(v, env)])));
		expect(config).toMatchObject({ role: "all-in-one", objectStoreDir: "/data/objects", publicUrl: "http://localhost:8088" });
		expect(config.natsUrl).toBeUndefined();
		expect(config.s3).toBeUndefined();
		// The one login is the quickstart's own, and the pools Pim opens as it fit inside its connection limit and Postgres's.
		expect(config.databaseUrl).toMatch(/^postgres:\/\/pim_all_login:[^@]+@postgres:5432\/pim$/);
		expect(pim.environment.PIM_APP_DATABASE_URL).toBe(pim.environment.PIM_DATABASE_URL);
		expect(pim.environment.PIM_FORGE_DATABASE_URL).toBe(pim.environment.PIM_DATABASE_URL);
		const pools = Object.values(config.pools).reduce((sum, p) => sum + p.max, 0);
		const limit = Number(/CONNECTION LIMIT (\d+)/.exec(read(`${dir}/postgres-init.sh`))![1]);
		const maxConnections = Number(/^max_connections = (\d+)/m.exec(read(`${dir}/postgres.conf`))![1]);
		expect(pools + 20, "every pool, and what the process holds besides").toBeLessThanOrEqual(limit);
		expect(limit).toBeLessThan(maxConnections);
		// The migrator is the SQL runner, as a login of its own.
		expect(compose.services.migrator.environment.PIM_ROLE).toBeUndefined();
		expect(filled(compose.services.migrator.environment.PIM_DATABASE_URL, env)).toMatch(/^postgres:\/\/pim_migrator:[^@]+@postgres:5432\/pim$/);
		// No service but PostgreSQL itself is handed the operator credentials: pim reads only the derived runtime.env (the
		// three database passwords removed), the migrator only its own login URL, and web/caddy get no env file at all. In
		// the resolved configuration, neither the superuser nor the migrator password value appears in pim's environment.
		expect(pim.env_file).toEqual(["runtime.env"]);
		for (const name of ["migrator", "web", "caddy", "sandboxd"]) expect(compose.services[name].env_file, name).toBeUndefined();
		const pimEnvValues = Object.values(pim.environment).map((v) => filled(v, env)).join("\n");
		expect(pimEnvValues).not.toContain(env.POSTGRES_SUPERUSER_PASSWORD!);
		expect(pimEnvValues).not.toContain(env.PIM_MIGRATOR_DB_PASSWORD!);
		const migratorEnvValues = Object.values(compose.services.migrator.environment).map((v: unknown) => filled(v, env)).join("\n");
		expect(migratorEnvValues).not.toContain(env.POSTGRES_SUPERUSER_PASSWORD!);
		expect(migratorEnvValues).not.toContain(env.PIM_ALL_DB_PASSWORD!);
	});

	it("writes where the image's non-root user can, on a read-only root: the volume's folder is made in the image and owned by that user", () => {
		const dockerfile = read("deploy/Dockerfile.server");
		const user = /^USER (\w+)$/m.exec(dockerfile)![1];
		expect(user).toBe("node");
		const folder = /^RUN mkdir -p \/data\/objects && chown -R node:node \/data$/m.exec(dockerfile);
		expect(folder, "the folder is made and given to node before USER").not.toBeNull();
		expect(dockerfile.indexOf(folder![0])).toBeLessThan(dockerfile.indexOf("USER node"));
		// Nothing overrides the user, and the only writable places are the volume and /tmp.
		expect(compose.services.pim.user).toBeUndefined();
		expect(compose.services.pim.tmpfs).toEqual(["/tmp"]);
	});

	it("packages the migration CLI into the server image at the path the VM-exit runbook runs", () => {
		const dockerfile = read("deploy/Dockerfile.server");
		expect(dockerfile).toContain("COPY scripts/backup/migrate.mjs ./scripts/backup/migrate.mjs");
		expect(read("docs/operations.md")).toContain("/app/scripts/backup/migrate.mjs");
		expect(read(".github/workflows/migration.yml")).toContain("/app/scripts/backup/migrate.mjs");
	});

	it("keeps row-level security: logins that are not superusers and cannot bypass it, the five process roles, and durability left on", () => {
		const roles = read(`${dir}/postgres-init.sh`);
		for (const login of ["pim_migrator", "pim_all_login"]) expect(roles).toMatch(new RegExp(`CREATE ROLE ${login} LOGIN PASSWORD '[^']+'[^;]* NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`));
		expect(roles).toMatch(/CREATE ROLE pim_all_login[^;]* IN ROLE pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance /);
		for (const role of ["pim_gate", "pim_runtime", "pim_live", "pim_forge", "pim_maintenance"]) expect(roles).toContain(`CREATE ROLE ${role} NOLOGIN;`);
		expect(roles).not.toMatch(/SUPERUSER(?<!NOSUPERUSER)|(?<!NO)BYPASSRLS/);
		// Every role the full stack's migrations expect exists here too.
		const full = read("deploy/compose/postgres/init/00-roles.sh");
		for (const [, role] of full.matchAll(/CREATE ROLE (pim_\w+) NOLOGIN/g)) expect(roles, role).toContain(`CREATE ROLE ${role} NOLOGIN;`);
		const conf = read(`${dir}/postgres.conf`);
		for (const flag of ["fsync", "full_page_writes", "synchronous_commit"]) expect(conf).toMatch(new RegExp(`^${flag} = on$`, "m"));
		expect(conf).toMatch(/^shared_buffers = 128MB$/m);
		expect(conf).not.toMatch(/^(fsync|full_page_writes|synchronous_commit)\s*=\s*(off|false|0)/m);
		expect(read(`${dir}/compose.yaml`)).toContain("postgres-init.sh:/docker-entrypoint-initdb.d/00-roles.sh");
	});

	it("sends the backend's paths to Pim and every other path to the web app, from the same list as the full stack, Kubernetes and the preview", () => {
		const matcher = /@backend path ([^\n]+)/.exec(caddy)![1]!.split(" ");
		expect(matcher).toEqual(BACKEND_PATHS.flatMap((p) => [p, `${p}/*`]));
		// The sockets are the backend's paths (so the web app never answers them), with no response timeout.
		const sockets = /@sockets path ([^\n]+)/.exec(caddy)![1]!.split(" ");
		for (const path of sockets) expect(isBackendPath(path.replace(/\/\*$/, "")), path).toBe(true);
		expect(sockets).toEqual(expect.arrayContaining(["/api/ws", "/api/ws/*", "/api/computer/*"]));
		expect(caddy).toMatch(/handle @sockets \{\s*reverse_proxy pim:8080 \{[^}]*flush_interval -1/);
		expect(caddy).toMatch(/handle @backend \{\s*reverse_proxy pim:8080/);
		expect(caddy).toMatch(/handle \{\s*reverse_proxy web:8080/);
		expect([...caddy.matchAll(/reverse_proxy (\S+)/g)].map((m) => m[1]).every((upstream) => ["pim:8080", "web:8080"].includes(upstream!))).toBe(true);
		// The backend answers only what carries the ingress secret, and Caddy replaces what a client sent as its address.
		expect(caddy).toContain("header_up X-Pim-Ingress-Secret {env.PIM_INGRESS_SECRET}");
		expect(caddy).toContain("header_up X-Pim-Client-IP {remote_host}");
		// What the full stack's Caddyfile routes the same way, it routes to Pim here.
		expect(compose.services.caddy.environment.PIM_INGRESS_SECRET).toBe("${PIM_INGRESS_SECRET:?}");
	});

	it("makes a working .env for a trial on this machine: random secrets, a 32-byte key, a VAPID pair, plain HTTP on localhost only", () => {
		const { env, text, printed, again, mode, runtime, runtimeMode } = init("http://localhost:8088");
		expect(text).not.toMatch(/=CHANGE_ME$/m);
		expect(env).toMatchObject({ PIM_PUBLIC_URL: "http://localhost:8088", PIM_DOMAIN: ":8088", PIM_HTTP_PORT_MAP: "127.0.0.1:8088:8088", PIM_IMAGE: "ghcr.io/ajac-zero/pim:stable", PIM_WEB_IMAGE: "ghcr.io/ajac-zero/pim-web:stable", PIM_SANDBOXD_IMAGE: "ghcr.io/ajac-zero/pim-sandboxd:stable", PIM_KEK_CURRENT: "k1" });
		expect(Buffer.from(env.PIM_KEK_K1!, "base64")).toHaveLength(32);
		expect(Buffer.from(env.PIM_VAPID_PUBLIC_KEY!, "base64url")).toHaveLength(65);
		expect(Buffer.from(env.PIM_VAPID_PRIVATE_KEY!, "base64url")).toHaveLength(32);
		const secrets = ["POSTGRES_SUPERUSER_PASSWORD", "PIM_MIGRATOR_DB_PASSWORD", "PIM_ALL_DB_PASSWORD", "PIM_INGRESS_SECRET", "PIM_SANDBOXD_SECRET", "PIM_KEK_K1"].map((k) => env[k]!);
		expect(new Set(secrets).size).toBe(secrets.length);
		for (const secret of secrets) expect(secret.length, secret).toBeGreaterThanOrEqual(32);
		expect(env.PIM_INGRESS_SECRET).toMatch(/^[A-Za-z0-9_-]{32,}$/);
		// Compose can start from it: every variable it requires is there, and the .env is kept to its owner.
		const required = new Set([...read(`${dir}/compose.yaml`).matchAll(/\$\{([A-Z0-9_]+):\?/g)].map((m) => m[1]!));
		for (const name of required) expect(env[name], name).toBeTruthy();
		expect(mode).toBe("600");
		expect(printed).toContain("docker compose up -d");
		expect(printed).toContain("http://localhost:8088/auth/setup-link");
		expect(printed).toMatch(/ChatGPT/);
		expect(printed).toMatch(/ANTHROPIC_API_KEY/);
		// runtime.env is derived for the pim service alone: the operator database passwords never reach it, its own login's
		// settings (KEK above all) do, and it is kept to its owner like .env. The second run refreshed it from the same .env.
		for (const name of ["POSTGRES_SUPERUSER_PASSWORD", "PIM_MIGRATOR_DB_PASSWORD", "PIM_ALL_DB_PASSWORD"]) expect(runtime[name], name).toBeUndefined();
		expect(runtime.PIM_KEK_K1).toBe(env.PIM_KEK_K1);
		expect(runtime.PIM_INGRESS_SECRET).toBe(env.PIM_INGRESS_SECRET);
		expect(runtimeMode).toBe("600");
		// The same keys are never made twice: a second run refuses and leaves the file.
		expect(again).toBe(1);
		// Two runs make different secrets.
		expect(init("http://localhost:8088").env.PIM_KEK_K1).not.toBe(env.PIM_KEK_K1);
	});

	it("makes a working .env for a public host name: Caddy answers as the name on ports 80 and 443, and Pim is configured at its https address", () => {
		const { env, printed } = init("https://pim.example.com", "--image", "pim:local", "--web-image", "pim-web:local", "--sandboxd-image", "pim-sandboxd:local");
		expect(env).toMatchObject({ PIM_PUBLIC_URL: "https://pim.example.com", PIM_DOMAIN: "pim.example.com", PIM_HTTP_PORT_MAP: "80:80", PIM_HTTPS_PORT_MAP: "443:443", PIM_IMAGE: "pim:local", PIM_WEB_IMAGE: "pim-web:local", PIM_SANDBOXD_IMAGE: "pim-sandboxd:local" });
		const pim = compose.services.pim.environment;
		expect(loadProcessConfig(Object.fromEntries(Object.entries<unknown>(pim).map(([k, v]) => [k, filled(v, env)])))).toMatchObject({ publicUrl: "https://pim.example.com", role: "all-in-one" });
		expect(filled(compose.services.caddy.ports.join(" "), env)).toBe("80:80 443:443 443:443/udp");
		expect(filled(compose.services.caddy.environment.PIM_DOMAIN, env)).toBe("pim.example.com");
		expect(printed).toContain("https://pim.example.com/auth/setup-link");
		expect(printed).not.toMatch(/passkeys only on https/);
	});

	it("publishes a trial on localhost only, and says what cannot work for an http address that is neither", () => {
		const local = init("http://localhost:8088").env;
		expect(filled(compose.services.caddy.ports.join(" "), local)).toBe("127.0.0.1:8088:8088 127.0.0.1:8443:443 127.0.0.1:8443:443/udp");
		const lan = init("http://192.168.1.5:9000");
		expect(lan.env).toMatchObject({ PIM_DOMAIN: ":9000", PIM_HTTP_PORT_MAP: "9000:9000" });
		expect(lan.printed).toMatch(/passkeys only on https or localhost/);
		for (const bad of [["https://pim.example.com:8443"], ["pim.example.com"], []]) expect(() => init(...bad), bad.join(" ")).toThrow();
	});

	it("runs on external persistence with no local database or object volume: the migrator on the direct endpoint, pim on the pooled endpoint and the bucket through runtime.env", () => {
		const external = parse(read(`${dir}/compose.external.yaml`), { merge: true }) as any;
		expect(Object.keys(external.services).sort()).toEqual(["caddy", "migrator", "pim", "sandboxd", "web"]);
		expect(external.services.postgres).toBeUndefined();
		expect(external.volumes).toBeDefined();
		for (const name of ["pim-objects", "postgres-data"]) expect(external.volumes[name], name).toBeUndefined();
		// web, caddy and sandboxd are the local stack's, unchanged, and read no env file.
		expect(external.services.web).toEqual(compose.services.web);
		expect(external.services.caddy).toEqual(compose.services.caddy);
		expect(external.services.sandboxd).toEqual(compose.services.sandboxd);
		for (const name of ["web", "caddy", "sandboxd"]) expect(external.services[name].env_file, name).toBeUndefined();
		// The migrator alone holds the direct (unpooled) URL, under the name the SQL runner reads.
		expect(external.services.migrator.command).toEqual(["migrate"]);
		expect(external.services.migrator.restart).toBe("no");
		expect(external.services.migrator.depends_on).toBeUndefined();
		expect(String(external.services.migrator.environment.PIM_DATABASE_URL)).toContain("${PIM_MIGRATOR_DATABASE_URL:");
		expect(external.services.migrator.environment.PIM_ROLE).toBeUndefined();
		// pim reads runtime.env only; it names no local object directory and mounts no object volume.
		const pim = external.services.pim;
		expect(pim.env_file).toEqual(["runtime.env"]);
		expect(pim.volumes).toBeUndefined();
		expect(pim.environment.PIM_OBJECT_STORE_DIR).toBeUndefined();
		expect(pim.environment.PIM_DATABASE_URL).toBeUndefined();
		expect(pim.environment.PIM_MIGRATOR_DATABASE_URL).toBeUndefined();
		expect(pim.depends_on).toEqual({ migrator: { condition: "service_completed_successfully" }, sandboxd: { condition: "service_healthy" } });
		expect(pim.environment.PIM_SANDBOXD_URL).toBe("http://sandboxd:8080");
		// With the external values in .env, the configuration Pim accepts is the pooled login and S3 (region auto), and
		// no file store: the two are refused together, so the external stack must name only the bucket.
		const { env } = init("http://localhost:8088");
		const externalEnv = {
			...Object.fromEntries(Object.entries<unknown>(pim.environment).map(([k, v]) => [k, filled(v, env)])),
			PIM_DATABASE_URL: "postgres://pim_all_login:all-secret@db.example.test-pooler:5432/pim",
			PIM_S3_ENDPOINT: "https://acct.example.test",
			PIM_S3_BUCKET: "pim-objects",
			PIM_S3_REGION: "auto",
			PIM_S3_ACCESS_KEY: "access",
			PIM_S3_SECRET_KEY: "secret",
		};
		const config = loadProcessConfig(externalEnv);
		expect(config).toMatchObject({ role: "all-in-one", databaseUrl: externalEnv.PIM_DATABASE_URL, s3: { endpoint: "https://acct.example.test", bucket: "pim-objects", region: "auto" } });
		expect(config.objectStoreDir).toBeUndefined();
		expect(config.natsUrl).toBeUndefined();
	});

	it("bootstraps an external database as a non-superuser owner: the seven roles with their ceilings, idempotent creation, and no superuser statement", () => {
		const script = read(`${dir}/bootstrap-external-pg.sh`);
		for (const role of ["pim_gate", "pim_runtime", "pim_live", "pim_forge", "pim_maintenance"]) expect(script, role).toMatch(new RegExp(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`));
		// The logins' passwords arrive through \gexec + format('%L'): psql does not substitute :'variable' inside $$...$$.
		expect(script).toMatch(/SELECT format\('CREATE ROLE pim_migrator LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB', :'migrator_password'\) WHERE NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pim_migrator'\) \\gexec/);
		expect(script).toMatch(/SELECT format\('CREATE ROLE pim_all_login LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB CONNECTION LIMIT 70', :'all_password'\) WHERE NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pim_all_login'\) \\gexec/);
		// With every NOSUPERUSER and NOBYPASSRLS taken out, no superuser or bypass is left anywhere in the script.
		const stripped = script.replaceAll("NOSUPERUSER", "").replaceAll("NOBYPASSRLS", "");
		expect(stripped).not.toMatch(/SUPERUSER|BYPASSRLS/);
		// Idempotent: every creation is guarded, membership and grants (which tolerate a re-run) are re-asserted, and the
		// database grants follow whatever database the bootstrap was pointed at rather than a hard-coded name.
		expect(script.match(/NOT EXISTS \(SELECT 1 FROM pg_roles/g)).toHaveLength(7);
		expect(script).toContain("GRANT pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance TO pim_all_login;");
		expect(script).toContain("current_database()");
		expect(script).toContain("ON_ERROR_STOP=1");
		expect(script).toContain("EXTERNAL_PG_ADMIN_URL");
		expect(script).toContain('PIM_MIGRATOR_DB_PASSWORD:?');
		expect(script).toContain('PIM_ALL_DB_PASSWORD:?');
	});

	it("strips the migrator's direct URL and the bootstrap admin URL from runtime.env, keeping the pooled URL and the bucket settings", () => {
		const work = mkdtempSync(join(tmpdir(), "pim-quickstart-ext-"));
		try {
			for (const file of ["init.sh", "env.example"]) cpSync(join(ROOT, dir, file), join(work, file));
			chmodSync(join(work, "init.sh"), 0o755);
			execFileSync("sh", [join(work, "init.sh"), "http://localhost:8088"], { cwd: work, stdio: "pipe" });
			writeFileSync(join(work, ".env"), `${readFileSync(join(work, ".env"), "utf8")}PIM_DATABASE_URL=postgres://pim_all_login:all-secret@pooler.example.test:6432/pim
PIM_MIGRATOR_DATABASE_URL=postgres://pim_migrator:migrator-secret@db.example.test:5432/pim
EXTERNAL_PG_ADMIN_URL=postgres://neondb_owner:owner-secret@db.example.test:5432/pim
PIM_S3_ENDPOINT=https://acct.example.test
PIM_S3_BUCKET=pim-objects
PIM_S3_REGION=auto
PIM_S3_ACCESS_KEY=access
PIM_S3_SECRET_KEY=secret
`);
			let again: unknown;
			try {
				execFileSync("sh", [join(work, "init.sh"), "http://localhost:8088"], { cwd: work, stdio: "pipe" });
			} catch (error) {
				again = (error as { status: number }).status;
			}
			expect(again).toBe(1);
			const runtime = readFileSync(join(work, "runtime.env"), "utf8");
			for (const name of ["PIM_MIGRATOR_DATABASE_URL", "EXTERNAL_PG_ADMIN_URL", "PIM_MIGRATOR_DB_PASSWORD", "POSTGRES_SUPERUSER_PASSWORD"]) expect(runtime, name).not.toMatch(new RegExp(`^${name}=`, "m"));
			expect(runtime).not.toContain("migrator-secret");
			expect(runtime).not.toContain("owner-secret");
			expect(runtime).toContain("PIM_DATABASE_URL=postgres://pim_all_login:all-secret@pooler.example.test:6432/pim");
			expect(runtime).toContain("PIM_S3_ENDPOINT=https://acct.example.test");
			expect(runtime).toContain("PIM_S3_REGION=auto");
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});

	it("proves the external stack in CI against local containers only: a strict transaction pooler, a twice-run bootstrap, and no live account", () => {
		const workflow = parse(read(".github/workflows/quickstart.yml")) as any;
		const job = workflow.jobs["external-smoke"];
		expect(job, "external-smoke job").toBeDefined();
		expect(job.steps.some((s: any) => String(s.run ?? "").includes("smoke-external.sh"))).toBe(true);
		// Both jobs build the sandboxd image from this checkout and name it for their smoke.
		for (const name of ["smoke", "external-smoke"]) {
			const steps = workflow.jobs[name].steps;
			expect(steps.some((s: any) => String(s.run ?? "").includes("deploy/Dockerfile.sandboxd")), name).toBe(true);
			expect(steps.some((s: any) => s.env && "QS_SANDBOXD_IMAGE" in s.env), name).toBe(true);
		}
		const smoke = read("scripts/quickstart/smoke-external.sh");
		expect(smoke).toContain("compose.external.yaml");
		expect(smoke).toContain("pool_mode = transaction");
		expect(smoke).not.toMatch(/^ignore_startup_parameters\s*=/m);
		expect(smoke).toMatch(/for run in 1 2/);
		expect(smoke).toContain("bootstrap-external-pg.sh");
		expect(smoke).toContain("neondb_owner");
		expect(smoke).toContain("CREATEROLE");
		for (const live of ["neon.tech", "cloudflarestorage.com", "azure", "amazonaws.com"]) expect(smoke, live).not.toContain(live);
	});

	it("leaves the full stack as it was: split roles, NATS, SeaweedFS and PgBouncer, with S3 and NATS configured for every role", () => {
		const full = parse(read("deploy/compose/compose.yaml"), { merge: true }) as any;
		for (const name of ["nats", "seaweedfs", "pgbouncer", "gate", "live", "runner", "forge", "maintenance"]) expect(full.services[name], name).toBeDefined();
		for (const name of ["gate", "live", "runner", "forge", "maintenance"]) {
			expect(full.services[name].environment.PIM_NATS_URL, name).toBe("nats://nats:4222");
			expect(full.services[name].environment.PIM_S3_ENDPOINT, name).toBe("http://seaweedfs:8333");
			expect(full.services[name].environment.PIM_OBJECT_STORE_DIR, name).toBeUndefined();
		}
	});
});

const bin = (name: string) => [join(homedir(), ".cache", "pim-bench", name), `/usr/local/bin/${name}`].find((p) => existsSync(p));

describe("the Kubernetes manifests (Kustomize)", () => {
	const docs = (dir: string) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".yaml") && f !== "kustomization.yaml" && f !== "secrets.example.yaml").flatMap((f) => parseAllDocuments(read(`${dir}/${f}`)).map((d) => d.toJS() as any));
	const base = docs("deploy/k8s/base");
	const kind = (k: string) => base.filter((d) => d?.kind === k);

	it("builds with kustomize and validates against the Kubernetes and operator schemas (kubeconform)", () => {
		const kustomize = bin("kustomize");
		const kubeconform = bin("kubeconform");
		if (!kustomize || !kubeconform) {
			console.warn("kustomize/kubeconform not installed: schema validation skipped (see docs/operations.md)");
			return;
		}
		for (const target of ["deploy/k8s", "deploy/k8s/overlays/production", "deploy/k8s/overlays/monitoring"]) {
			const built = execFileSync(kustomize, ["build", join(ROOT, target), "--load-restrictor", "LoadRestrictionsNone"], { encoding: "utf8" });
			expect(built.length).toBeGreaterThan(1000);
			try {
				execFileSync(kubeconform, ["-strict", "-summary", "-kubernetes-version", "1.30.0", "-schema-location", "default", "-schema-location", "https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json"], { input: built, encoding: "utf8" });
			} catch (error) {
				throw new Error(`${target} failed schema validation:\n${(error as { stdout?: string }).stdout ?? error}`);
			}
		}
	}, 120_000);

	it("gives each role its own Deployment, a disruption budget, and (where it scales) an HPA that targets it", () => {
		const roles = ["gate", "live", "runner", "forge", "relay", "maintenance"];
		const deployments = new Map(kind("Deployment").map((d) => [d.metadata.name, d]));
		for (const role of roles) expect(deployments.get(`pim-${role}`), role).toBeDefined();
		const pdbs = new Set(kind("PodDisruptionBudget").map((p) => p.metadata.name));
		for (const role of roles.filter((r) => r !== "maintenance")) expect(pdbs.has(`pim-${role}`), `${role} PDB`).toBe(true);
		for (const hpa of kind("HorizontalPodAutoscaler")) expect(deployments.has(hpa.spec.scaleTargetRef.name), hpa.metadata.name).toBe(true);
		expect(new Set(kind("HorizontalPodAutoscaler").map((h) => h.metadata.name))).toEqual(new Set(["gate", "live", "runner", "forge", "relay"].map((r) => `pim-${r}`)));
		for (const p of kind("PodDisruptionBudget")) expect(p.spec.minAvailable !== undefined || p.spec.maxUnavailable !== undefined).toBe(true);
	});

	it("gives every role an environment that loadProcessConfig accepts, from the ConfigMap, literals and Secret references", () => {
		const cm = kind("ConfigMap").find((c) => c.metadata.name === "pim-config").data as Record<string, string>;
		for (const role of ["gate", "live", "runner", "forge", "relay", "maintenance"]) {
			const deployment = kind("Deployment").find((d) => d.metadata.name === `pim-${role}`);
			const container = deployment.spec.template.spec.containers[0];
			const env: Record<string, string> = { ...cm };
			for (const e of container.env) env[e.name] = e.value ?? (e.valueFrom.secretKeyRef ? (/endpoint$/.test(e.valueFrom.secretKeyRef.key) ? "https://s3.example.test" : `secret:${e.valueFrom.secretKeyRef.name}/${e.valueFrom.secretKeyRef.key}`) : `pod-name-of-${role}`);
			const config = loadProcessConfig(env);
			expect(config.role).toBe(role);
			expect(config.natsUrl).toBe("nats://pim-nats:4222");
			if (role === "runner") expect(config.runnerHolderId).toMatch(/^pod-name/);
			// The login's secret key names its role: a Runner gets the runtime login, never the migrator's.
			expect(env.PIM_DATABASE_URL).not.toContain("migrator");
		}
		const keys = Object.fromEntries(kind("Deployment").filter((d) => d.metadata.name !== "pim-web").map((d) => [d.metadata.name, d.spec.template.spec.containers[0].env.find((e: any) => e.name === "PIM_DATABASE_URL").valueFrom.secretKeyRef.key]));
		expect(keys).toMatchObject({ "pim-gate": "gate-url", "pim-live": "live-url", "pim-runner": "runtime-url", "pim-forge": "forge-url", "pim-maintenance": "maintenance-url" });
		const cluster = kind("Cluster")[0];
		const roles = new Map<string, any>(cluster.spec.managed.roles.map((r: any) => [r.name, r]));
		for (const r of ["gate", "runtime", "live", "forge", "maintenance"]) {
			expect(roles.get(`pim_${r}`).login).toBe(false);
			expect(roles.get(`pim_${r}_login`)).toMatchObject({ login: true, inRoles: [`pim_${r}`], superuser: false, bypassrls: false });
		}
		for (const r of roles.values()) expect(r.superuser).toBe(false);
	});

	it("serves the web app from its own Deployment and image, and routes to it every path the backend does not own", () => {
		const web = kind("Deployment").find((d) => d.metadata.name === "pim-web");
		const spec = web.spec.template.spec;
		const container = spec.containers[0];
		expect(container.image).toMatch(/\/pim-web:/);
		expect(container.envFrom).toBeUndefined();
		expect(JSON.stringify(container.env)).not.toMatch(/secretKeyRef|configMapRef/);
		expect(spec.serviceAccountName).toBeUndefined();
		expect(spec.automountServiceAccountToken).toBe(false);
		expect(container.securityContext.readOnlyRootFilesystem).toBe(true);
		expect(kind("PersistentVolumeClaim").find((c) => c.metadata.name === "pim-web-releases").spec.accessModes).toEqual(["ReadWriteMany"]);
		// Only the web app's image is the web app's: no backend Deployment mounts its volume, and the backend images carry no web variable.
		for (const d of kind("Deployment").filter((d) => d.metadata.name !== "pim-web")) expect(JSON.stringify(d.spec.template.spec), d.metadata.name).not.toMatch(/pim-web-releases|PIM_WEB_/);
		const ingress = kind("Ingress")[0];
		const rules = new Map<string, any[]>(ingress.spec.rules.map((r: any) => [r.host, r.http.paths]));
		const to = (paths: any[], path: string) => paths.find((p) => p.path === path)?.backend.service.name;
		const main = rules.get("pim.example.test")!;
		for (const path of BACKEND_PATHS) expect(to(main, path), path).toBe("pim-gate");
		expect(to(main, "/")).toBe("pim-web");
		expect(to(main, "/api/ws")).toBe("pim-live");
		expect(kind("Deployment").some((d) => d.metadata.name === "pim-canvas")).toBe(false);
		const content = rules.get("content.pim.example.test")!;
		expect(content.map((p) => [p.path, p.backend.service.name])).toEqual([["/p", "pim-gate"], ["/artifact-runtime", "pim-web"]]);
		expect(JSON.stringify(kind("NetworkPolicy"))).toMatch(/"values":\["gate","live","relay","web"\]/);
		const images = (parse(read("deploy/k8s/base/kustomization.yaml")) as any).images;
		expect(images.map((i: any) => i.name)).toEqual(expect.arrayContaining(["registry.example.test/pim", "registry.example.test/pim-web"]));
	});

	it("drains a Runner: SIGTERM and a preStop hook leave time to hand leases back, bounded below the grace period", () => {
		const runner = kind("Deployment").find((d) => d.metadata.name === "pim-runner");
		expect(runner.spec.template.spec.containers[0].env).toContainEqual({ name: "PIM_FORGE_URL", value: "http://pim-forge:8080" });
		const spec = runner.spec.template.spec;
		const container = spec.containers[0];
		expect(container.lifecycle.preStop.exec.command.join(" ")).toContain("/drain");
		const drain = Number(container.env.find((e: any) => e.name === "PIM_DRAIN_WINDOW_SECONDS").value);
		expect(spec.terminationGracePeriodSeconds).toBeGreaterThan(drain + 5);
		const hpa = kind("HorizontalPodAutoscaler").find((h) => h.metadata.name === "pim-runner");
		expect(hpa.spec.behavior.scaleDown.stabilizationWindowSeconds).toBeGreaterThanOrEqual(300);
		expect(kind("Deployment").find((d) => d.metadata.name === "pim-maintenance").spec.replicas).toBe(1);
	});

	it("hardens every pod: non-root, read-only filesystem, no capabilities, no service-account token, pinned images, probes, no inline secret", () => {
		for (const d of [...kind("Deployment"), ...kind("StatefulSet"), ...kind("Job")]) {
			const pod = d.spec.template.spec;
			expect(pod.automountServiceAccountToken, d.metadata.name).toBe(false);
			expect(pod.securityContext.runAsNonRoot, d.metadata.name).toBe(true);
			for (const c of pod.containers) {
				expect(c.securityContext.readOnlyRootFilesystem, `${d.metadata.name}/${c.name}`).toBe(true);
				expect(c.securityContext.allowPrivilegeEscalation, `${d.metadata.name}/${c.name}`).toBe(false);
				expect(c.securityContext.capabilities.drop, `${d.metadata.name}/${c.name}`).toEqual(["ALL"]);
				expect(c.image, c.name).not.toMatch(/:latest$|^[^:]+$/);
				expect(c.resources.limits.memory, c.name).toBeDefined();
				for (const e of c.env ?? []) if (/KEY|SECRET|TOKEN|PASSWORD|URL/.test(e.name) && e.value !== undefined) expect(e.name, `${d.metadata.name} ${e.name} must come from a Secret`).toMatch(/^(PIM_KEK_DIR|PIM_ROLE|PIM_HTTP_PORT|PIM_KEK_CURRENT|PIM_DRAIN_WINDOW_SECONDS|PIM_S3_REGION|PIM_FORGE_URL)$/);
			}
			if (d.kind === "Deployment" && d.metadata.name !== "pim-migrate") for (const c of pod.containers) expect(c.readinessProbe && c.livenessProbe && c.startupProbe, c.name).toBeTruthy();
		}
		const cm = kind("ConfigMap").find((c) => c.metadata.name === "pim-config");
		for (const key of Object.keys(cm.data)) expect(key, "ConfigMap holds no secrets").not.toMatch(/KEY(?!_CURRENT)|SECRET|TOKEN|PASSWORD/);
	});

	it("sets the PostgreSQL cluster up with PITR and a stated durability choice, and never claims zero-loss on async replication", () => {
		const text = read("deploy/k8s/base/postgres.yaml");
		const cluster = kind("Cluster")[0];
		expect(cluster.spec.instances).toBeGreaterThanOrEqual(3);
		expect(cluster.spec.postgresql.synchronous).toMatchObject({ method: "any", number: 1, dataDurability: "required" });
		expect(cluster.spec.postgresql.parameters.synchronous_commit).toBe("on");
		expect(cluster.spec.backup.barmanObjectStore.wal).toBeDefined();
		expect(cluster.spec.backup.retentionPolicy).toBeDefined();
		expect(kind("ScheduledBackup")).toHaveLength(1);
		const pooler = kind("Pooler")[0];
		expect(pooler.spec.pgbouncer.poolMode).toBe("transaction");
		expect(pooler.spec.type).toBe("rw");
		expect(cluster.spec.affinity.podAntiAffinityType).toBe("required");
		// The tradeoff is written down, with both sides.
		expect(text).toMatch(/DURABILITY AND AVAILABILITY/);
		expect(text).toMatch(/dataDurability: preferred/);
		expect(text).toMatch(/asynchronous, and a primary failure can lose/);
		expect(text).not.toMatch(/zero[- ]?(data[- ])?loss failover|no data loss on failover/i);
	});

	it("isolates untrusted sandbox compute from PostgreSQL, NATS and the control plane, at both ends", () => {
		const sandbox = parseAllDocuments(read("deploy/k8s/sandboxes/sandboxes.yaml")).map((d) => d.toJS() as any);
		const runtime = sandbox.find((d) => d.kind === "RuntimeClass");
		expect(runtime.handler).toBe("runsc");
		expect(runtime.scheduling.tolerations[0].key).toBe("pim.dev/untrusted");
		const template = sandbox.find((d) => d.kind === "Deployment");
		expect(template.spec.template.spec.runtimeClassName).toBe("gvisor");
		expect(template.spec.template.spec.automountServiceAccountToken).toBe(false);
		// Egress: default deny, then DNS, the Gate and the public internet minus private ranges.
		const denyAll = sandbox.find((d) => d.kind === "NetworkPolicy" && d.metadata.name === "default-deny-all");
		expect(denyAll.spec.policyTypes).toEqual(["Ingress", "Egress"]);
		const egress = sandbox.find((d) => d.metadata.name === "sandbox-egress").spec.egress;
		const targets = JSON.stringify(egress);
		expect(targets).toContain('"app.kubernetes.io/component":"gate"');
		expect(targets).not.toMatch(/postgres|nats|cnpg|runner|pgbouncer/i);
		const ipBlock = egress.flatMap((e: any) => e.to).find((t: any) => t.ipBlock).ipBlock;
		for (const range of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"]) expect(ipBlock.except).toContain(range);
		// Ingress to the control plane: default deny; PostgreSQL and NATS accept only control-tier pods.
		const policies = kind("NetworkPolicy");
		expect(policies.find((p) => p.metadata.name === "default-deny-ingress").spec.podSelector).toEqual({});
		for (const name of ["allow-control-to-postgres", "allow-control-to-nats", "allow-control-to-pooler"]) {
			const from = policies.find((p) => p.metadata.name === name).spec.ingress.flatMap((i: any) => i.from);
			for (const peer of from) expect(JSON.stringify(peer), name).toMatch(/pim\.dev\/tier":"control|cnpg\.io\/poolerName":"pim-pg-pooler-rw/);
			expect(JSON.stringify(from), name).not.toContain("sandbox");
		}
		const gateFrom = JSON.stringify(policies.find((p) => p.metadata.name === "allow-sandboxes-to-gate").spec);
		expect(gateFrom).toContain("pim-sandboxes");
		expect(gateFrom).toContain('"app.kubernetes.io/component":"gate"');
		expect(sandbox.filter((d) => d.kind === "Pod" || d.kind === "Deployment").every((d) => d.metadata.namespace === "pim-sandboxes")).toBe(true);
	});

	it("takes secrets from OpenBao through External Secrets, one per Secret the workloads read, and commits none", () => {
		const external = parseAllDocuments(read("deploy/k8s/overlays/openbao/external-secrets.yaml")).map((d) => d.toJS() as any);
		expect(external.find((d) => d.kind === "SecretStore").spec.provider.vault.auth.kubernetes.role).toBe("pim");
		const wanted = new Set(kind("Deployment").flatMap((d) => d.spec.template.spec.containers.flatMap((c: any) => (c.env ?? []).map((e: any) => e.valueFrom?.secretKeyRef?.name).filter(Boolean))).concat(["pim-kek"]));
		for (const name of wanted) expect(external.some((d) => d.kind === "ExternalSecret" && d.spec.target.name === name), `ExternalSecret for ${name}`).toBe(true);
		for (const doc of base) expect(doc?.kind, "no Secret in the base").not.toBe("Secret");
	});
});

describe("alert rules, the dashboard and the runbooks", () => {
	const rules = parse(read("deploy/observability/prometheus/pim-alerts.rules.yml")) as { groups: { rules: any[] }[] };
	const alerts = rules.groups.flatMap((g) => g.rules);
	const dashboard = JSON.parse(read("deploy/observability/grafana/dashboards/pim-operations.json"));
	const runbook = read("deploy/observability/runbooks/README.md");
	const known = (name: string) => metricNames.has(baseMetric(name)) || /^cnpg_/.test(name) || name === "up";

	it("every alert and dashboard query uses a metric the services really export", () => {
		for (const alert of alerts) for (const metric of metricsIn(alert.expr)) expect(known(metric), `${alert.alert}: ${metric}`).toBe(true);
		for (const panel of dashboard.panels) for (const target of panel.targets) for (const metric of metricsIn(target.expr)) expect(known(metric), `${panel.title}: ${metric}`).toBe(true);
	});

	it("covers every required signal with a panel, and every alert has a runbook section", () => {
		const exprs = dashboard.panels.flatMap((p: any) => p.targets.map((t: any) => t.expr)).join("\n");
		for (const metric of ["pim_http_request_duration_seconds", "pim_nodejs_event_loop_delay_seconds", "pim_pg_pool_wait_seconds", "pim_pg_query_duration_seconds", "pim_pg_commit_batch_duration_seconds", "pim_inbox_oldest_age_seconds", "pim_due_work_oldest_age_seconds", "pim_partition_ownership_transfers_total", "pim_fencing_rejects_total", "pim_projection_lag_seconds", "pim_live_cursor_replay_lag_seconds", "pim_live_websockets_active", "pim_live_slow_client_coalesced_total", "pim_live_slow_client_overflow_total", "pim_model_request_duration_seconds", "pim_model_errors_total", "pim_model_tokens_total", "pim_spend_usd_total"]) expect(exprs, metric).toContain(metric);
		for (const alert of alerts) {
			expect(runbook, alert.alert).toMatch(new RegExp(`^## ${alert.alert}$`, "m"));
			expect(alert.annotations.runbook).toContain(`#${alert.alert.toLowerCase()}`);
			expect(["warning", "critical"]).toContain(alert.labels.severity);
		}
	});

	it("the Kubernetes PrometheusRule carries exactly the same rules as the plain file", () => {
		const pr = parse(read("deploy/k8s/overlays/monitoring/prometheus-rule.yaml")) as any;
		expect(pr.spec).toEqual(rules);
	});
});

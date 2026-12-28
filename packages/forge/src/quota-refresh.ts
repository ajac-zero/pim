// Reading one person's harness quota on demand, in a short-lived coding workspace: the login (or key) is
// put in for that workspace alone, the harness's own probe asks the vendor what is left, and the workspace
// is deleted. The reading replaces the cached one (`forge_harness_quotas`); a probe that finds nothing
// reads as no quota and keeps the cached one, so a vendor outage never erases a known allowance.
import { cliHarness } from "@pim/coding/harness/index";
import { runHarnessQuotaProbe } from "@pim/coding/harness/quota";
import { harnessExecEnv } from "@pim/coding/harness/runner";
import { restoreHarnessCredentials, writeBackHarnessCredentials } from "@pim/coding/vault/inject";
import { type WorkspaceProvider, workspaceRoot } from "@pim/coding/workspace/types";
import { isApiKeyHarness, isHarness, isLoginHarness } from "@pim/shared/harnesses";
import type { HarnessQuotaSnapshot } from "@pim/shared/quota";
import { CapabilityUnavailableError, ForgeError } from "./errors";
import type { QuotaRefresh } from "./http/vault";
import { upsertHarnessQuota } from "./quotas";
import { type Db, scopedDb } from "./db";
import type { ForgeVault } from "./vault";

export type QuotaRefreshOptions = {
	/** The coding workspace provider; null when the deployment has none, and every refresh then answers 503. */
	provider: WorkspaceProvider | null;
	/** The workspace provider for a refresh the person asked to run on one of their outposts (`computerId`), as in the sign-ins. */
	providerFor?: (ownerId: string, computerId: string) => WorkspaceProvider | null;
	image: string;
	/** The person's vault, read under their own row-level security scope. */
	vault: (ownerId: string) => ForgeVault;
	db: Db;
	/** How long the reading itself may take, in ms; fifteen seconds unless given (a turn's probe allows about five). */
	timeoutMs?: number;
};

export class HarnessQuotaRefresh implements QuotaRefresh {
	constructor(private readonly o: QuotaRefreshOptions) {}

	async refresh(ownerId: string, harness: string, computerId?: string): Promise<{ harness: string; quota: HarnessQuotaSnapshot | null }> {
		if (!isHarness(harness)) throw new ForgeError("not_found", `No coding harness ${harness}`);
		const cli = cliHarness(harness);
		if (!cli?.quota) throw new ForgeError("unsupported", `${cli?.name ?? harness} has no subscription quota to read`);
		const provider = computerId ? (this.o.providerFor?.(ownerId, computerId) ?? null) : this.o.provider;
		if (!provider) throw new CapabilityUnavailableError("coding:login", computerId ? "this deployment cannot reach that outpost for the quota reading; refusing to run it elsewhere" : "this deployment has no coding workspace backend to run the quota reading in");
		const vault = this.o.vault(ownerId);
		const ref = await provider.create({
			sessionId: `quota-${harness}-${crypto.randomUUID()}`,
			image: this.o.image,
			// No repository: the reading needs none.
			repo: { url: "", ref: "", branch: "" },
			limits: { cpu: 1, memMiB: 1024, diskMiB: 1024, pids: 256, wallClockMin: 5 },
			egress: { allow: [...cli.egress] },
			gitAuth: { mode: "none" },
		});
		try {
			const workspace = await provider.get(ref);
			if (!workspace) throw new Error("The workspace provider lost the workspace it just made");
			const home = workspaceRoot(workspace);
			const env: Record<string, string> = harnessExecEnv(cli, workspace, home);
			const secrets: string[] = [];
			// The person's own sign-in puts the login in this workspace alone (and a login wins over a key, as a run does); with none, their key goes in the environment instead.
			let restored = null as Awaited<ReturnType<typeof restoreHarnessCredentials>> | null;
			if (isLoginHarness(cli.id)) {
				restored = await restoreHarnessCredentials(vault, async (user, session) => user === ownerId && session === ref.sessionId, { userId: ownerId, ref, workspace }, cli.id);
			}
			if (!restored?.connected && cli.apiKeyEnv && isApiKeyHarness(cli.id)) {
				const key = await vault.loadApiKey(ownerId, cli.id);
				if (key) {
					env[cli.apiKeyEnv] = key;
					secrets.push(key);
				}
			}
			const quota = await runHarnessQuotaProbe(cli, workspace, env, { timeoutMs: this.o.timeoutMs ?? 15_000, secrets });
			if (restored?.connected) await writeBackHarnessCredentials(vault, async (user, session) => user === ownerId && session === ref.sessionId, restored, { userId: ownerId, ref, workspace }).catch(() => {});
			// Stored under the person's own scope, as the vault reads are: in the Gate the row-level policy
			// admits the write only for the owner the transaction acts for.
			if (quota) await upsertHarnessQuota(scopedDb(this.o.db, ownerId), ownerId, quota);
			return { harness, quota };
		} finally {
			await provider.destroy(ref).catch(() => {});
		}
	}
}

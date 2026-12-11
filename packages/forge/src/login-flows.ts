// A person signing a harness's CLI in with their subscription, in a short-lived coding workspace (`@pim/coding/harness/login`).
// One sign-in per person and harness lives in this process's memory, so a restart ends it and its workspace is deleted; the login the CLI saves goes to the person's vault.
import { cliHarness } from "@pim/coding/harness/index";
import { HarnessLoginFlow, type LoginStatus } from "@pim/coding/harness/login";
import type { WorkspaceProvider } from "@pim/coding/workspace/types";
import { isLoginHarness } from "@pim/shared/harnesses";
import { CapabilityUnavailableError, ForgeError } from "./errors";
import type { LoginFlows } from "./http/vault";
import type { ForgeVault } from "./vault";

export type HarnessLoginsOptions = {
	/** The coding workspace provider; null when the deployment has none, and every sign-in then answers 503. */
	provider: WorkspaceProvider | null;
	/** The workspace provider for a sign-in the person asked to run on one of their outposts (`computerId`); it answers null for a computer it cannot reach, and the sign-in then refuses there instead of running elsewhere. */
	providerFor?: (ownerId: string, computerId: string) => WorkspaceProvider | null;
	image: string;
	/** The person's vault, read and written under their own row-level security scope. */
	vault: (ownerId: string) => ForgeVault;
	/** After a login is kept: threads that waited for it go on. */
	onConnected?: (ownerId: string, harness: string) => Promise<void>;
	/**
	 * The sign-in's workspace costs the deployment compute as a thread's does: the person's quota is checked before it is made (a refusal is the sign-in's failure, in the quota's words)
	 * and its minutes are counted until the sign-in ends. `begin` answers how many minutes the quota leaves it, or null for no limit.
	 */
	compute?: { begin(ownerId: string, harness: string, provider: string): Promise<number | null>; end(ownerId: string, harness: string): Promise<void> };
};

const none = (harness: string): LoginStatus => ({ harness: harness as never, state: "none", url: null, userCode: null, error: null });

export class HarnessLogins implements LoginFlows {
	private readonly flows = new Map<string, HarnessLoginFlow>();

	constructor(private readonly o: HarnessLoginsOptions) {}

	private cli(harness: string) {
		const cli = isLoginHarness(harness) ? cliHarness(harness) : null;
		if (!cli?.login) throw new ForgeError("not_found", "No sign-in for that harness");
		return cli;
	}

	async start(ownerId: string, harness: string, computerId?: string): Promise<LoginStatus> {
		const cli = this.cli(harness);
		const provider = computerId ? (this.o.providerFor?.(ownerId, computerId) ?? null) : this.o.provider;
		if (!provider) throw new CapabilityUnavailableError("coding:login", computerId ? "this deployment cannot reach that outpost for the sign-in; refusing to run it elsewhere" : "this deployment has no coding workspace backend to run the sign-in in");
		await this.cancel(ownerId, harness);
		const key = `${ownerId}\n${harness}`;
		let wallClockMin: number | null = null;
		if (this.o.compute) {
			try {
				wallClockMin = await this.o.compute.begin(ownerId, harness, provider.id);
			} catch (error) {
				if (!(error instanceof ForgeError && error.code === "quota")) throw error;
				return { harness: harness as never, state: "failed", url: null, userCode: null, error: error.message.replace(/^\w+: /, "") };
			}
		}
		const flow = new HarnessLoginFlow({ harness: cli, userId: ownerId, provider, image: this.o.image, vault: this.o.vault(ownerId), ...(wallClockMin === null ? {} : { wallClockMin }), ...(this.o.onConnected ? { onConnected: () => this.o.onConnected!(ownerId, harness) } : {}) });
		this.flows.set(key, flow);
		return this.settled(ownerId, harness, await flow.start());
	}

	/** A sign-in that is over, connected or failed or gone, no longer counts against the person's compute. */
	private async settled(ownerId: string, harness: string, status: LoginStatus): Promise<LoginStatus> {
		if (this.o.compute && (status.state === "connected" || status.state === "failed" || status.state === "none")) await this.o.compute.end(ownerId, harness).catch((error) => console.warn(JSON.stringify({ event: "pim.coding.compute_end_failed", harness, error: String(error).slice(0, 300) })));
		return status;
	}

	async status(ownerId: string, harness: string): Promise<LoginStatus> {
		this.cli(harness);
		const flow = this.flows.get(`${ownerId}\n${harness}`);
		return flow ? this.settled(ownerId, harness, flow.status()) : none(harness);
	}

	async cancel(ownerId: string, harness: string): Promise<LoginStatus> {
		this.cli(harness);
		const key = `${ownerId}\n${harness}`;
		const flow = this.flows.get(key);
		if (flow) {
			await flow.cancel();
			this.flows.delete(key);
		}
		return this.settled(ownerId, harness, none(harness));
	}

	/** The code the person pasted, for the harness whose sign-in they have under way (a paste-code sign-in takes it, a device-code one never does). */
	async submitCode(ownerId: string, harness: string, code: string): Promise<LoginStatus> {
		const cli = this.cli(harness);
		if (cli.login?.mode !== "paste_code") throw new ForgeError("invalid", "This sign-in takes no code here: enter it on the sign-in page");
		const flow = this.flows.get(`${ownerId}\n${harness}`);
		return this.settled(ownerId, harness, flow ? await flow.submit(code) : none(harness));
	}
}

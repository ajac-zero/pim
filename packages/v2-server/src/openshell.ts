// The OpenShell gateway coding sandboxes run on, as a deployment's environment names it:
//
// - `PIM_OPENSHELL_GATEWAY`: the gateway's address (`https://openshell-gateway:8080` in the Compose stack); without it there are no coding sandboxes;
// - `PIM_OPENSHELL_CA`, `PIM_OPENSHELL_CERT` and `PIM_OPENSHELL_KEY`: files holding the CA that signed the gateway's certificate and the client certificate and key Pim authenticates with (mutual TLS), read when the first sandbox call needs them;
// - `PIM_CODING_DISK_QUOTA_MIB`: the disk cap, in MiB, of the Docker daemon behind the gateway. Required: a sandbox whose /workspace is not bounded to it is deleted (`WorkspaceUnboundedError`).
import { OpenShellWorkspaceProvider } from "@pim/coding/workspace/openshell";
import { readFileSync } from "node:fs";

type Env = Readonly<Record<string, string | undefined>>;

/** The deployment's OpenShell provider, or null when it names no gateway. Throws when the gateway is named but its certificates or disk cap are not. */
export function openShellProvider(env: Env): OpenShellWorkspaceProvider | null {
	if (!env.PIM_OPENSHELL_GATEWAY) return null;
	const file = (name: string) => {
		const path = env[name];
		if (!path) throw new Error(`${name} is not set: the OpenShell gateway is reached with mutual TLS`);
		return readFileSync(path);
	};
	return OpenShellWorkspaceProvider.connect({ gateway: env.PIM_OPENSHELL_GATEWAY, credentials: () => ({ caCert: file("PIM_OPENSHELL_CA"), clientCert: file("PIM_OPENSHELL_CERT"), clientKey: file("PIM_OPENSHELL_KEY") }), diskQuotaMiB: Number(env.PIM_CODING_DISK_QUOTA_MIB) });
}

/** What a workspace may reach besides the hosts a deployment lists: the git broker, as `host` or, when it is not on the scheme's default port, `host:port`. */
export function brokerEndpoint(brokerUrl: string): string[] {
	if (!brokerUrl) return [];
	const url = new URL(brokerUrl);
	const port = url.port || (url.protocol === "https:" ? "443" : "80");
	return [port === "443" ? url.hostname : `${url.hostname}:${port}`];
}

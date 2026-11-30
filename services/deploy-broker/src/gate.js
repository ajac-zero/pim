// Who a caller is, asked of the Gate, which is where Pim already knows its spaces' machines: a computer's `pimc_` token names its space, is revoked when the machine is unpaired, and stops
// working when the space is suspended or deleted. The broker keeps no credential list of its own; it forwards the caller's bearer and takes the Gate's answer on every request.
import { Refusal } from './bundle.js'

export function gateIdentity({ gateUrl, ingressSecret }, doFetch = fetch) {
	return async (authorization, clientIp) => {
		if (!authorization?.startsWith('Bearer ')) throw new Refusal(401, 'unauthorized', 'Send this space machine\'s token as a bearer credential')
		let res
		try {
			res = await doFetch(`${gateUrl}/api/deploy-identity`, {
				headers: { authorization, 'x-pim-ingress-secret': ingressSecret, ...(clientIp ? { 'x-pim-client-ip': clientIp } : {}) },
				signal: AbortSignal.timeout(10_000),
			})
		} catch {
			throw new Refusal(502, 'identity_unavailable', 'Pim could not be asked who this is')
		}
		if (res.status === 200) {
			const who = await res.json().catch(() => null)
			if (typeof who?.ownerId === 'string') return { ownerId: who.ownerId, username: who.username ?? null }
			throw new Refusal(502, 'identity_unavailable', 'Pim answered with something unexpected')
		}
		if (res.status === 401 || res.status === 404) throw new Refusal(401, 'unauthorized', 'This is not the token of a paired machine, or it was revoked')
		if (res.status === 403 || res.status === 410) throw new Refusal(403, 'forbidden', 'This space may not deploy')
		throw new Refusal(502, 'identity_unavailable', `Pim answered ${res.status}`)
	}
}

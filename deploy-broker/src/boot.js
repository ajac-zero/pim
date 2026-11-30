// Getting the fleet ready, before the broker takes a deploy: carry over a legacy single app if there is one, publish the host Worker, and make the bucket say what the registry says. S3 or celld not being up yet
// is not a failure: it is tried again.
import { migrateLegacy, planLegacy } from './migrate.js'

export function boot({ store, artifacts, host, config, readiness, audit, log = console.log, retryMs = 10_000 }) {
	let timer
	let stopped = false

	/** The bucket serves what the registry says each app's current deploy is. A crash between the two writes of a deploy leaves them apart; the registry is what was decided. */
	async function reconcile() {
		for (const [name, app] of Object.entries(store.state.apps)) {
			const want = app.deploys.at(-1)?.id
			if (!want) continue
			if ((await artifacts.current(name)) !== want && (await artifacts.exists(name, want))) {
				await artifacts.activate(name, want)
				audit({ action: 'reconcile', app: name, deploy: want, result: 'ok' })
			}
		}
	}

	async function once() {
		if (!config.base) return
		if (store.state.legacy) {
			const plan = store.state.legacy.deploys.length ? await planLegacy(store) : null
			if (plan?.blocked) {
				readiness.ready = false
				readiness.code = 'legacy_state'
				readiness.reason = `The app this broker held before there were many apps cannot be carried over: ${plan.blocked}. It keeps serving as it was, and new deploys are refused until an operator decides what to do with it.`
				audit({ action: 'migrate', result: 'blocked', reason: plan.blocked })
				return 'blocked'
			}
			if (plan) {
				const name = await migrateLegacy({ store, artifacts, plan })
				audit({ action: 'migrate', app: name, result: 'ok', deploys: plan.deploys.length })
			} else {
				store.state.legacy = null
				store.save()
			}
		}
		const { version } = await host.deploy()
		if (store.state.host?.version !== version) {
			store.state.host = { version, at: new Date().toISOString() }
			store.save()
		}
		await reconcile()
		readiness.ready = true
		readiness.code = null
		readiness.reason = null
	}

	async function run() {
		if (stopped) return
		try {
			if ((await once()) === 'blocked') return
		} catch (e) {
			readiness.ready = false
			readiness.code = 'starting'
			readiness.reason = 'The deploy broker is starting; try again in a moment'
			log(JSON.stringify({ event: 'boot_failed', error: e.message }))
			timer = setTimeout(run, retryMs)
		}
	}

	return {
		start: run,
		stop() {
			stopped = true
			clearTimeout(timer)
		},
	}
}

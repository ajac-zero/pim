/**
 * The in-process wake bus of an `all-in-one` process: what the loops that move work between roles poll for in a
 * deployment of several processes (a `LISTEN` wake or a short interval) is signalled here the moment the write that
 * creates the work happens in this process. With every role in one process, every state-mutating write is in-process,
 * so the loops can sleep completely when there is nothing to do — no timer, no PostgreSQL query, no held `LISTEN`
 * connection — and wake at once when work arrives. A process running one role gets no bus and keeps its cross-process
 * polling and `LISTEN`s.
 *
 * A wake is a hint, like the `NOTIFY`s it replaces: it carries no work itself (except a forge cancellation's thread),
 * and the woken loop re-reads PostgreSQL idempotently, so a wake delivered early, twice, or not at all costs at most
 * one empty pass — the loops also run one catch-up pass at startup, and while they have work they keep their usual
 * cadence.
 */
export type WakeTopics = {
	/** A chat command was admitted (`accepted_commands`): the CommandRelay should hand it to the runtime. */
	commands: undefined;
	/** The runtime's inbox has work: the Runner should claim and pump. */
	runtime: undefined;
	/** The runtime or Forge committed events: the projector should drain its outbox. */
	projector: undefined;
	/** A task may have settled or a wait ended: the task settler should look. */
	tasks: undefined;
	/** Forge has work (a thread started, input arrived, a login finished): its loops should step. */
	forge: undefined;
	/** A coding thread is cancelled or archived: the forge worker running it should stop at once. */
	forge_cancel: { threadId: string };
	/** Something maintenance sweeps may be due (a write landed, a turn ended): it should pass and re-arm its deadline. */
	maintenance: undefined;
	/** A chat's turn ended: the memory nap should look at what settled. */
	nap: undefined;
};

export type WakeTopic = keyof WakeTopics;

type Handler = (payload: never) => void;

/** A lightweight typed pub/sub: `wake(topic)` signals, `on(topic, fn)` subscribes and returns the unsubscribe. */
export class WakeBus {
	readonly #subs = new Map<WakeTopic, Set<Handler>>();

	wake<T extends WakeTopic>(topic: T, payload?: WakeTopics[T]): void {
		for (const fn of [...(this.#subs.get(topic) ?? [])]) {
			try {
				fn(payload as never);
			} catch {
				// A hearer that throws does not stop the others hearing, and never the writer.
			}
		}
	}

	on<T extends WakeTopic>(topic: T, fn: (payload: WakeTopics[T]) => void): () => void {
		const set = this.#subs.get(topic) ?? new Set<Handler>();
		set.add(fn as Handler);
		this.#subs.set(topic, set);
		return () => void set.delete(fn as Handler);
	}
}

/**
 * One loop's sleep until woken: `wait()` resolves when the bus wakes the topic, after `ms` when one is given, or at
 * once when a wake arrived while the loop was busy (so no wake is lost between passes). `dispose()` unsubscribes and
 * releases a waiting loop, as on shutdown.
 */
export class WakeWait {
	readonly #bus: WakeBus;
	readonly #topic: WakeTopic;
	#off: (() => void) | undefined;
	#resolve: (() => void) | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#woke = false;

	constructor(bus: WakeBus, topic: WakeTopic) {
		this.#bus = bus;
		this.#topic = topic;
		this.#off = bus.on(topic, () => this.#signal());
	}

	#signal(): void {
		if (this.#resolve) {
			const resolve = this.#resolve;
			this.#resolve = undefined;
			if (this.#timer) clearTimeout(this.#timer);
			this.#timer = undefined;
			resolve();
		} else this.#woke = true;
	}

	wait(ms?: number): Promise<void> {
		if (this.#woke) {
			this.#woke = false;
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			this.#resolve = () => {
				this.#resolve = undefined;
				resolve();
			};
			if (ms !== undefined) {
				this.#timer = setTimeout(() => this.#signal(), ms);
				this.#timer.unref?.();
			}
		});
	}

	dispose(): void {
		this.#off?.();
		this.#off = undefined;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#signal();
	}

	/** The bus and topic this wait sleeps on (for a loop that also needs the payload, subscribe separately). */
	get bus(): WakeBus {
		return this.#bus;
	}
	get topic(): WakeTopic {
		return this.#topic;
	}
}

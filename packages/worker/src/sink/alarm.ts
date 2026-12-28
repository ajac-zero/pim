/** Sharing a Durable Object's one alarm between execution and search. */

type AlarmStorage = { getAlarm(): Promise<number | null>; setAlarm(scheduledTime: number): Promise<void> };

/**
 * Arms the alarm for the earliest of `deadlines`, never pushing an earlier one back. Call it from `alarm()` itself and
 * after anything that makes work: a commit, a chat change, a delivery report, a wake.
 *
 * The time is a whole millisecond after now. workerd drops an alarm set from `alarm()` for the running alarm's own
 * millisecond. An alarm already past is set again, since one dropped that way is still reported.
 */
export async function armAlarm(storage: AlarmStorage, ...deadlines: (number | null | undefined)[]): Promise<void> {
	const times = deadlines.filter((time): time is number => typeof time === "number");
	const current = await storage.getAlarm();
	const soonest = Date.now() + 1;
	const overdue = current !== null && current < soonest;
	if (times.length === 0 && !overdue) return;
	const at = overdue ? soonest : Math.max(soonest, Math.ceil(Math.min(...times)));
	if (current === null || overdue || at < current) await storage.setAlarm(at);
}

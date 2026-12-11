/**
 * What a sidebar row says of a chat beyond what the runtime knows: when it began and was last answered, whether it is Done, and the
 * agent (or temporary agent), model and reasoning effort it answers with, and, for a chat an agent started for a task, who started it. The application's table holds them; the Gate adds them to the sidebar snapshot (`gate-extras.ts`) and the chat feed
 * (`chat-feed-source.ts`) puts them in the projection, so a row read from the snapshot and a row heard live say the same.
 */

/** The columns of a chat the summary is made of, as the snapshot's query and migration 0711's feed function both return them. */
export type ChatColumns = {
	project_id?: string | null;
	created_at: Date;
	response_at: Date | null;
	/** Whether the chat is Done: the application's `archived_at`, and the feed function's `archived`, which keep the previous release's names. */
	archived: boolean;
	agent_id: string | null;
	agent_name: string | null;
	/** What a temporary agent was given (migration 0726), for the chat of one; it has no agent id, and is not answered as the default agent. */
	ephemeral_agent?: { name: string } | null;
	model: { provider: string; id: string } | null;
	/** The reasoning effort the person chose for this chat alone (migration 0722); null until they choose. */
	thinking_level?: string | null;
	/** The prompt-cache retention the person chose for this chat alone (migration 0277); null is auto, by workload. */
	cache_retention?: string | null;
	/** The chat, agent, task and task state that started a chat made for a task (`pim_app.task_started_by`, migration 0713); null for a chat no task made. */
	started_by: { session: string; agent: { id: string; name: string }; task: string; state: string } | null;
};

/** A chat's own model as the app's `Session.model`; the app finds the rest of it (name, images) among the choices. */
const chosenModel = (m: { provider: string; id: string }) => ({ model: { provider: m.provider, id: m.id, name: m.id, images: false }, override: true });

/** A key a chat no longer has is `null`, not absent: the projection merges summaries, and a merge can't take a key away. */
export function chatSummary(r: ChatColumns) {
	return {
		projectId: r.project_id ?? null,
		createdAt: new Date(r.created_at).getTime(),
		responseAt: r.response_at ? new Date(r.response_at).getTime() : null,
		done: r.archived,
		// What a page opened before Done reads.
		archived: r.archived,
		agent: r.ephemeral_agent ? { id: "temporary", name: r.ephemeral_agent.name, temporary: true } : r.agent_id ? { id: r.agent_id, name: r.agent_name } : null,
		model: r.model ? chosenModel(r.model) : null,
		thinkingLevel: r.thinking_level ?? null,
		cacheRetention: r.cache_retention ?? null,
		startedBy: r.started_by,
	};
}

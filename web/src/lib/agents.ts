import type { Agent, SessionAgent } from "~/lib/pim-api";

/** Your default agent: the one chats started without choosing an agent go to. The first one stands in until the list says which. */
export function defaultAgent(
  agents: readonly Agent[] | undefined,
): Agent | undefined {
  return agents?.find((agent) => agent.default) ?? agents?.[0];
}

/**
 * The agent of yours that a chat is with: the one it names, or your default
 * agent for a chat from before agents. A temporary agent, which one of your
 * agents spawned for a task, is not among yours, so it resolves to nothing:
 * show it by its name instead.
 */
export function agentOfChat(
  agents: readonly Agent[] | undefined,
  chatAgent: SessionAgent | null | undefined,
): Agent | undefined {
  if (!chatAgent) return defaultAgent(agents);
  if (chatAgent.temporary) return undefined;
  return agents?.find((agent) => agent.id === chatAgent.id);
}

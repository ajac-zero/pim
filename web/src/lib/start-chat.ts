import type { ThinkingLevel } from "@pim/shared/thinking";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  type ModelInfo,
  pim,
  type Session,
  type UserContent,
} from "~/lib/pim-api";
import { pimClient } from "~/lib/pim-client";
import { agentsQuery, sessionsQuery } from "~/lib/queries";
import { serverGeneration } from "~/lib/server-capabilities";

/**
 * Starts a chat with an agent (your default agent when `agent` is undefined)
 * with its first message: the chat is made only when there is something to
 * send, then sent to and opened together, in place of the page that started
 * it, so Back skips New chat. `starting` is true from the moment the message
 * is sent until the chat opens, or fails to. With `model`, the chat is set to
 * it before its first message, so it runs on it from the first turn, and
 * the same for `thinkingLevel`.
 */
export function useStartChat(
  agent: string | undefined,
  model?: Pick<ModelInfo, "provider" | "id"> | null,
  tag?: string,
  thinkingLevel?: ThinkingLevel | null,
) {
  const initialTags = tag ? [tag] : undefined;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [starting, setStarting] = useState(false);

  const start = async (content: UserContent) => {
    setStarting(true);
    try {
      // On Pim v2, generate the chat UUID client-side so we navigate into the new chat in 0ms
      // (showing the message and Thinking indicator immediately) while POST /api/sessions,
      // model/thinking selection, and POST /messages run in order behind it.
      if (
        serverGeneration() === "v2" &&
        typeof crypto !== "undefined" &&
        typeof crypto.randomUUID === "function"
      ) {
        const id = crypto.randomUUID();
        const now = Date.now();
        const agentRow = queryClient
          .getQueryData(agentsQuery().queryKey)
          ?.find((a) => a.id === agent);
        const optimistic: Session = {
          id,
          title: null,
          createdAt: now,
          updatedAt: now,
          responseAt: null,
          busy: true,
          unread: false,
          ...(initialTags ? { tags: initialTags } : {}),
          ...(agentRow
            ? {
                agent: {
                  id: agentRow.id,
                  name: agentRow.name,
                },
              }
            : {}),
        };
        queryClient.setQueryData(sessionsQuery().queryKey, (sessions) =>
          sessions ? [optimistic, ...sessions] : [optimistic],
        );
        pimClient.open(id, { knownEmpty: true });
        const ready = (async () => {
          const session = await pim.createSession({
            id,
            ...(agent && { agent }),
            ...(initialTags && { tags: initialTags }),
          });
          if (initialTags) session.tags = initialTags;
          if (model || thinkingLevel) {
            await Promise.all([
              model ? pim.chooseSessionModel(session.id, model) : undefined,
              thinkingLevel
                ? pim.chooseSessionThinking(session.id, thinkingLevel)
                : undefined,
            ]);
          }
          queryClient.setQueryData(sessionsQuery().queryKey, (sessions) =>
            sessions
              ? sessions.map((s) => (s.id === id ? { ...s, ...session } : s))
              : [session],
          );
          void queryClient.invalidateQueries({ queryKey: ["sessions"] });
        })();
        await Promise.all([
          navigate({
            to: "/chat/$sessionId",
            params: { sessionId: id },
            replace: true,
          }),
          pimClient.send(content, { waitFor: ready }),
        ]);
        return;
      }

      const session = await pim.createSession({
        ...(agent && { agent }),
        ...(initialTags && { tags: initialTags }),
      });
      if (initialTags) {
        session.tags = initialTags;
      }
      // Chosen before the first message goes, so its first turn already runs on it (in parallel when both are set).
      if (model || thinkingLevel) {
        await Promise.all([
          model ? pim.chooseSessionModel(session.id, model) : undefined,
          thinkingLevel
            ? pim.chooseSessionThinking(session.id, thinkingLevel)
            : undefined,
        ]);
      }
      // The chat's page finds the chat in the list at once, rather than
      // fetching the list, which sending's own refresh of it would cancel.
      queryClient.setQueryData(
        sessionsQuery().queryKey,
        (sessions) => sessions && [session, ...sessions],
      );
      void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      // Just made, so known empty: it opens at once rather than waiting on its snapshot.
      pimClient.open(session.id, { knownEmpty: true });
      await Promise.all([
        pimClient.send(content),
        navigate({
          to: "/chat/$sessionId",
          params: { sessionId: session.id },
          replace: true,
        }),
      ]);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setStarting(false);
    }
  };

  return { start, starting };
}

/**
 * Forks a chat into a new one and opens it: `fork` through one of the
 * agent's messages, keeping this chat as it is, or `edit` one of the
 * person's, which goes again changed in a fork up to it. Either way this
 * chat stays as it was, in the list, and Back returns to it.
 */
export function useForkChat(session: string) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  // Stable, so the messages that take these don't draw again with every change to the chat.
  return useMemo(() => {
    const open = async (
      from: { at: string } | { before: string },
      content?: UserContent,
    ) => {
      try {
        const forked = await pim.forkSession(session, from);
        queryClient.setQueryData(
          sessionsQuery().queryKey,
          (sessions) => sessions && [forked, ...sessions],
        );
        pimClient.open(forked.id);
        await Promise.all([
          content !== undefined && pimClient.send(content),
          navigate({
            to: "/chat/$sessionId",
            params: { sessionId: forked.id },
          }),
        ]);
        void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      } catch (error) {
        toast.error((error as Error).message);
      }
    };

    return {
      fork: (message: string) => open({ at: message }),
      edit: (message: string, content: UserContent) =>
        open({ before: message }, content),
    };
  }, [session, queryClient, navigate]);
}

/**
 * The search that opens New chat over the page: with `agent`, a chat with
 * that one rather than the open chat's agent or your default agent, and with
 * `prompt`, a message to start from.
 */
export const newChatSearch =
  (agent?: string, prompt?: string) =>
  <T extends object>(prev: T) => ({
    ...prev,
    dialog: "new-chat" as const,
    tag: undefined,
    ...(agent && { agent }),
    ...(prompt && { prompt }),
  });

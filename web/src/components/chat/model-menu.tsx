import { type ThinkingLevel, thinkingLevelFor } from "@pim/shared/thinking";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useI18n } from "~/components/i18n";
import { Check } from "~/components/icons";
import { ModelLogo } from "~/components/model-logo";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "~/components/ui/dropdown-menu";
import { type ModelInfo, type ModelSettings, pim } from "~/lib/pim-api";
import { agentsQuery, modelQuery, sessionsQuery } from "~/lib/queries";
import { modelName } from "~/lib/utils";

/** A model's logo; a custom provider's models have one logo for all. */
export function ModelMark({
  settings,
  model,
  className,
}: {
  settings: ModelSettings;
  model: ModelInfo;
  className: string;
}) {
  return (
    <ModelLogo
      model={model}
      custom={settings.providers.some(
        (provider) => provider.provider === model.provider,
      )}
      className={className}
    />
  );
}

/**
 * What a chat's thinking level (reasoning effort) picker needs: the levels
 * the chat's model takes natively, the one it thinks at now, and the means to
 * choose another. The level is the person's choice when the model takes it,
 * else the default or the nearest the model takes. None for a model that
 * has no choice to offer, which has no picker.
 */
export type ThinkingChoice = {
  levels: readonly ThinkingLevel[];
  level: ThinkingLevel;
  choose: {
    mutate: (level: ThinkingLevel) => void;
    isPending: boolean;
  };
};

/** One chat's prompt-cache retention picker: auto by workload, or a chosen 5 minutes / 1 hour (Anthropic routes). */
export type CacheRetentionChoice = {
  choice: "auto" | "short" | "long";
  choose: {
    mutate: (retention: "auto" | "short" | "long") => void;
    isPending: boolean;
  };
};

function thinkingChoice(
  model: ModelInfo | undefined,
  chosen: string | null | undefined,
  choose: ThinkingChoice["choose"],
): ThinkingChoice | undefined {
  const levels = model?.thinkingLevels;
  if (!levels || levels.length < 2) return undefined;
  const level = thinkingLevelFor(levels, chosen);
  return level && { levels, level, choose };
}

/**
 * The model an agent runs on and the means to change it: its own, if it has
 * one, else the default model. `settings` is undefined until they are known.
 */
export function useAgentModel(agentId: string | undefined) {
  const queryClient = useQueryClient();
  const { data: settings } = useQuery(modelQuery());
  const { data: agents } = useQuery(agentsQuery());
  const own = agents?.find((agent) => agent.id === agentId)?.model;
  const pinned = own
    ? settings?.choices.find(
        (choice) => choice.provider === own.provider && choice.id === own.id,
      )
    : undefined;
  const choose = useMutation({
    mutationFn: (model: Pick<ModelInfo, "provider" | "id"> | null) =>
      pim.chooseAgentModel(agentId ?? "", model),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["agents"] }),
    onError: (error) => toast.error(error.message),
  });
  return {
    settings,
    current: pinned ?? settings?.model,
    pinned: Boolean(pinned),
    choose,
  };
}

/**
 * The model one chat runs on and the means to change it for this chat alone:
 * its own choice if it has one, else its agent's, else the default model.
 * `fallback` is what "Default" in the menu goes back to: the agent's model.
 */
export function useSessionModel(
  sessionId: string,
  agentId: string | undefined,
) {
  const queryClient = useQueryClient();
  const { data: settings } = useQuery(modelQuery());
  const { data: agents } = useQuery(agentsQuery());
  const { data: sessions } = useQuery(sessionsQuery());
  const session = sessions?.find((candidate) => candidate.id === sessionId);
  const shown = session?.model;
  const own = agents?.find((agent) => agent.id === agentId)?.model;
  const find = (
    model: Pick<ModelInfo, "provider" | "id"> | undefined | null,
  ) =>
    model
      ? settings?.choices.find(
          (choice) =>
            choice.provider === model.provider && choice.id === model.id,
        )
      : undefined;
  const choose = useMutation({
    mutationFn: (model: Pick<ModelInfo, "provider" | "id"> | null) =>
      pim.chooseSessionModel(sessionId, model),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    onError: (error) => toast.error(error.message),
  });
  const chooseThinking = useMutation({
    mutationFn: (level: ThinkingLevel) =>
      pim.chooseSessionThinking(sessionId, level),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["sessions"] });
      // The server says what the change costs the cache; no dollar figure is shown, because the prefix's size is the provider's to report.
      if (data.cacheWarning) toast.info(data.cacheWarning);
    },
    onError: (error) => toast.error(error.message),
  });
  const chooseCacheRetention = useMutation({
    mutationFn: (retention: "auto" | "short" | "long") =>
      pim.setSessionCacheRetention(sessionId, retention),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    onError: (error) => toast.error(error.message),
  });
  const current =
    find(shown?.model) ?? shown?.model ?? find(own) ?? settings?.model;
  return {
    settings,
    current,
    pinned: shown?.override ?? false,
    fallback: find(own) ?? settings?.model,
    choose,
    thinking: thinkingChoice(
      current,
      chooseThinking.isPending
        ? chooseThinking.variables
        : session?.thinkingLevel,
      chooseThinking,
    ),
    cacheRetention: {
      choice: (session?.cacheRetention ?? "auto") as "auto" | "short" | "long",
      choose: chooseCacheRetention,
    },
  };
}

/**
 * The model a chat not yet started will begin on, chosen from its prompt
 * input: nothing chosen follows the agent's model, else the default model.
 * The choice is kept when the person picks another agent, since every agent
 * runs on the same choices; one no longer offered is dropped, with a note.
 * It has the shape of `useSessionModel`'s, so the same picker shows it;
 * `model` and `thinkingLevel` are what to give the chat once it exists, and
 * `reset` forgets them. A thinking level the model does not take is dropped
 * when the model changes, and is not given.
 */
export function useDraftModel(agentId: string | undefined) {
  const { t } = useI18n();
  const { data: settings } = useQuery(modelQuery());
  const { data: agents } = useQuery(agentsQuery());
  const [picked, setPicked] = useState<Pick<
    ModelInfo,
    "provider" | "id"
  > | null>(null);
  const find = (
    model: Pick<ModelInfo, "provider" | "id"> | undefined | null,
  ) =>
    model
      ? settings?.choices.find(
          (choice) =>
            choice.provider === model.provider && choice.id === model.id,
        )
      : undefined;
  const [level, setLevel] = useState<ThinkingLevel | null>(null);
  const chosen = find(picked);
  const stale = Boolean(picked && settings && !chosen);
  useEffect(() => {
    if (!stale) return;
    setPicked(null);
    toast.info(t("modelNoLongerOffered"));
  }, [stale, t]);
  const own = find(agents?.find((agent) => agent.id === agentId)?.model);
  const current = chosen ?? own ?? settings?.model;
  const thinking = thinkingChoice(current, level, {
    mutate: setLevel,
    isPending: false,
  });
  return {
    settings,
    current,
    pinned: Boolean(chosen),
    fallback: own ?? settings?.model,
    choose: {
      mutate: (model: Pick<ModelInfo, "provider" | "id"> | null) => {
        setPicked(model && { provider: model.provider, id: model.id });
        const next = (model && find(model)) ?? own ?? settings?.model;
        setLevel((kept) =>
          kept && next?.thinkingLevels?.includes(kept) ? kept : null,
        );
      },
      isPending: false,
    },
    thinking,
    // A chat that does not exist yet has no retention to choose.
    cacheRetention: undefined,
    model: chosen ? { provider: chosen.provider, id: chosen.id } : null,
    // Only a level the chat's model takes is given to it.
    thinkingLevel:
      level && current?.thinkingLevels?.includes(level) ? level : null,
    reset: () => {
      setPicked(null);
      setLevel(null);
    },
  };
}

/**
 * What to choose from for one agent: "Default", which follows Settings →
 * Model, then each model, and a link to Settings for more.
 */
export function ModelMenuItems({
  settings,
  current,
  pinned,
  choose,
  fallback = settings.model,
}: {
  settings: ModelSettings;
  current: ModelInfo;
  pinned: boolean;
  /** The model "Default" stands for; the default model unless a chat's agent has its own. */
  fallback?: ModelInfo;
  choose: (model: Pick<ModelInfo, "provider" | "id"> | null) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <DropdownMenuItem
        onSelect={() => {
          if (pinned) choose(null);
        }}
        className="min-h-11 gap-3"
      >
        <ModelMark
          settings={settings}
          model={fallback}
          className="size-5 text-foreground"
        />
        <span className="min-w-0 flex-1 truncate">
          {modelName(fallback.name)}
          <span className="ml-2 text-muted-foreground text-xs">
            {t("defaultModelTag")}
          </span>
        </span>
        {!pinned && <Check className="size-4 text-primary" />}
      </DropdownMenuItem>
      {settings.choices.map((choice) => {
        const selected =
          pinned &&
          choice.provider === current.provider &&
          choice.id === current.id;
        return (
          <DropdownMenuItem
            key={`${choice.provider}/${choice.id}`}
            onSelect={() => {
              if (!selected) choose(choice);
            }}
            className="min-h-11 gap-3"
          >
            <ModelMark
              settings={settings}
              model={choice}
              className="size-5 text-foreground"
            />
            <span className="min-w-0 flex-1 truncate">
              {modelName(choice.name)}
            </span>
            {selected && <Check className="size-4 text-primary" />}
          </DropdownMenuItem>
        );
      })}
      <DropdownMenuSeparator />
      <DropdownMenuItem asChild>
        <Link
          to="."
          search={(prev) => ({ ...prev, dialog: "settings", tab: "model" })}
        >
          {t("moreModels")}
        </Link>
      </DropdownMenuItem>
    </>
  );
}

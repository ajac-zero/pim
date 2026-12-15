import {
  type ActionPlan,
  type ComponentRenderProps,
  isReactiveAssign,
  useStateField,
  useTriggerAction,
} from "@openuidev/react-lang";
import {
  actionPropOf,
  actionPropsOf,
  MAX_COMPONENT_HEIGHT,
  MIN_COMPONENT_HEIGHT,
  type OpenUiComponentManifest,
} from "@pim/ui-lang";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The host side of an agent-registered custom component: a sandboxed iframe
 * (the static computer-app sandbox: scripts only, opaque origin, no network)
 * whose page the agent wrote under `/workspace/components/<name>/`. Props
 * flow down as `{type: "pim:openui:props", props}` whenever OpenUI evaluates
 * or updates them, events flow up as `{type: "pim:openui:event", event,
 * payload}` and dispatch the bound action prop, and the component may ask
 * for height with `{type: "pim:openui:resize", height}`.
 */

/** The messages the host and a custom component's page exchange. */
export const OPENUI_PROPS_TYPE = "pim:openui:props";
export const OPENUI_EVENT_TYPE = "pim:openui:event";
export const OPENUI_RESIZE_TYPE = "pim:openui:resize";

/** Clamps a requested height to what a component may ask for. */
export function clampComponentHeight(value: unknown, fallback: number): number {
  const height =
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(
    MAX_COMPONENT_HEIGHT,
    Math.max(MIN_COMPONENT_HEIGHT, Math.round(height)),
  );
}

/** A prop value with its binding resolved, as the catalog's views read it. */
function unwrap(value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    "value" in value &&
    "setValue" in value
  )
    return (value as { value: unknown }).value;
  return value;
}

/** The JSON-safe form of the props sent down: bindings resolved, functions and undefined dropped. */
export function serializableProps(
  props: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    const held = unwrap(value);
    if (held === undefined || typeof held === "function") continue;
    out[key] =
      typeof held === "object" &&
      held !== null &&
      !Array.isArray(held) &&
      "target" in held &&
      "expr" in held
        ? null
        : held;
  }
  return out;
}

/** Whether `data` is a host-bound message from a custom component's page. */
export function isComponentMessage(
  data: unknown,
): data is
  | { type: typeof OPENUI_EVENT_TYPE; event: string; payload?: unknown }
  | { type: typeof OPENUI_RESIZE_TYPE; height: number } {
  if (typeof data !== "object" || data === null) return false;
  const message = data as { type?: unknown; event?: unknown; height?: unknown };
  if (message.type === OPENUI_EVENT_TYPE)
    return typeof message.event === "string" && message.event !== "";
  if (message.type === OPENUI_RESIZE_TYPE)
    return typeof message.height === "number";
  return false;
}

/**
 * The action plan an event dispatches: the bound action prop's plan, with an
 * object payload folded in where the plan can carry it — as the hidden
 * context of a `@ToAssistant`, or the text of a `@Copy`. Without a bound
 * plan there is nothing to dispatch.
 */
export function eventActionPlan(
  manifest: OpenUiComponentManifest,
  props: Record<string, unknown>,
  event: string,
  payload: unknown,
): ActionPlan | null {
  const plan = props[actionPropOf(manifest, event)];
  if (typeof plan !== "object" || plan === null || Array.isArray(plan))
    return null;
  const action = plan as ActionPlan & {
    type?: unknown;
    params?: Record<string, unknown>;
    steps?: Record<string, unknown>[];
  };
  if (typeof payload !== "object" || payload === null || Array.isArray(payload))
    return action as ActionPlan;
  const fold = (step: Record<string, unknown>): Record<string, unknown> => {
    const params = {
      ...((step.params as Record<string, unknown> | undefined) ?? {}),
    };
    const out: Record<string, unknown> = { ...step, params };
    // A ToAssistant step carries its hidden context on the step itself.
    if (
      step.type === "continue_conversation" &&
      step.context === undefined &&
      params.context === undefined
    )
      out.context = JSON.stringify(payload);
    if (
      step.type === "Copy" &&
      typeof (payload as { text?: unknown }).text === "string"
    )
      params.text = (payload as { text: string }).text;
    return out;
  };
  // A bound action is a plan of steps (`Action([...])` or one bare step); a legacy plan is flat.
  if (Array.isArray(action.steps))
    return {
      ...action,
      steps: action.steps.map(fold),
    } as unknown as ActionPlan;
  return fold(
    action as unknown as Record<string, unknown>,
  ) as unknown as ActionPlan;
}

/** One reactive prop, reported up as its `$state` binding changes it. */
function ReactiveProp({
  name,
  assign,
  onValue,
}: {
  name: string;
  assign: unknown;
  onValue: (name: string, value: unknown) => void;
}) {
  const field = useStateField(name, assign as string | undefined);
  const value = unwrap(field.value);
  useEffect(() => {
    onValue(name, value);
  }, [name, onValue, value]);
  return null;
}

/** A custom component in its sandboxed frame, drawn by the library the canvas builds for it. */
export function CustomComponentView({
  manifest,
  assetBase,
  props,
}: {
  manifest: OpenUiComponentManifest;
  assetBase: string;
  props: ComponentRenderProps<Record<string, unknown>>["props"];
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const trigger = useTriggerAction();
  const [bound, setBound] = useState<Record<string, unknown>>({});
  const [askedHeight, setAskedHeight] = useState<number | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const manifestRef = useRef(manifest);
  manifestRef.current = manifest;
  const triggerRef = useRef(trigger);
  triggerRef.current = trigger;

  const onValue = useCallback((name: string, value: unknown) => {
    setBound((held) =>
      held[name] === value ? held : { ...held, [name]: value },
    );
  }, []);

  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) merged[key] = unwrap(value);
  Object.assign(merged, bound);
  const height = clampComponentHeight(
    askedHeight ?? merged.height,
    manifest.defaultHeight ?? 200,
  );
  const sent = serializableProps(merged);
  const sentJson = JSON.stringify(sent);

  const postProps = useCallback(() => {
    frame.current?.contentWindow?.postMessage(
      {
        type: OPENUI_PROPS_TYPE,
        props: JSON.parse(sentJson) as Record<string, unknown>,
      },
      "*",
    );
  }, [sentJson]);

  useEffect(postProps, [postProps]);

  useEffect(() => {
    const onMessage = (message: MessageEvent) => {
      if (
        !frame.current?.contentWindow ||
        message.source !== frame.current.contentWindow ||
        message.origin !== "null" ||
        !isComponentMessage(message.data)
      )
        return;
      if (message.data.type === OPENUI_RESIZE_TYPE) {
        setAskedHeight(
          clampComponentHeight(
            message.data.height,
            manifestRef.current.defaultHeight ?? 200,
          ),
        );
        return;
      }
      const plan = eventActionPlan(
        manifestRef.current,
        propsRef.current,
        message.data.event,
        message.data.payload,
      );
      if (plan !== null) triggerRef.current("", undefined, plan);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const reactiveKeys = Object.entries(props)
    .filter(
      ([key, value]) =>
        isReactiveAssign(value) && !actionPropsOf(manifest).includes(key),
    )
    .map(([key]) => key);

  return (
    <div className="min-w-0" data-openui-component={manifest.name}>
      {reactiveKeys.map((key) => (
        <ReactiveProp
          key={key}
          name={key}
          assign={props[key]}
          onValue={onValue}
        />
      ))}
      <iframe
        ref={frame}
        title={manifest.name}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={`${assetBase}index.html`}
        onLoad={postProps}
        style={{ height }}
        className="w-full min-w-0 border-0"
      />
    </div>
  );
}

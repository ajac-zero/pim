import {
  type ActionPlan,
  type ComponentRenderProps,
  createLibrary,
  defineComponent,
  FormNameContext,
  isReactiveAssign,
  reactive,
  useFormName,
  useGetFieldValue,
  useSetFieldValue,
  useStateField,
  useTriggerAction,
} from "@openuidev/react-lang";
import {
  actionPropsOf,
  CATALOG,
  componentPropsZod,
  copyAction,
  type Field,
  formReady,
  gradeForm,
  httpUrlOf,
  MAX_CHART_POINTS,
  numberOf,
  type OpenUiComponentManifest,
  stringOf,
  type UiProgram,
  type Value,
} from "@pim/ui-lang";
import { Pause, Play } from "lucide-react";
import {
  createContext,
  Fragment,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod/v4";
import { CustomComponentView } from "~/components/chat/openui-custom";
import { useI18n } from "~/components/i18n";
import { Button } from "~/components/ui/button";
import { FILES_ROOT, fileContentUrl } from "~/lib/pim-api";
import { cn } from "~/lib/utils";

/**
 * Pim's own OpenUI component library, drawn with the app's Tailwind, Radix
 * and Lucide components: the schemas are @pim/ui-lang's catalog (shared with
 * the server's parser), and every renderer here is Pim's. A form grades its
 * answered fields itself, through the context the block provides, and locks
 * once submitted; the block owns sending the turn the model's action asks
 * for. Nothing is drawn but what the catalog names.
 */

/** What the block provides its components: whether it is settled, and how a form submits. */
export type PimUiContextValue = {
  /** Whether the block is complete: fields stay editable while it streams, but nothing sends or runs. */
  settled: boolean;
  /** Whether a turn a form asked for is being sent. */
  busy: boolean;
  /** The compiled block: its forms and fields, for grading. */
  program: UiProgram;
  /** The forms submitted so far, by id: what they held and how each graded field did. A form with an entry is locked. */
  submittedForms: Record<
    string,
    { values: Record<string, Value>; graded: Record<string, boolean> }
  >;
  /** Records a form's grading and locks it; the form then runs its action. */
  submitForm: (
    formId: string,
    values: Record<string, Value>,
    graded: Record<string, boolean>,
  ) => void;
  /** Called once a form's action has run, so its submission can be kept for good. */
  formSettled: (formId: string) => void;
  /** Reports a field's new value as it changes, so the block can carry and keep it even while streaming. */
  reportValue: (key: string, value: Value) => void;
};

/** The context a Form provides its fields: how to register a field's spec and report its value. */
type FormSpecContextValue = {
  formId: string;
  register: (field: Field) => void;
  setValue: (name: string, value: Value) => void;
};

const PimUi = createContext<PimUiContextValue>({
  settled: true,
  busy: false,
  program: {
    version: 3,
    hasRoot: false,
    initial: {},
    stateKeys: [],
    controls: {},
    forms: {},
    diagnostics: [],
    fallbackMarkdown: "",
    valid: false,
  },
  submittedForms: {},
  submitForm: () => {},
  formSettled: () => {},
  reportValue: () => {},
});

export { PimUi };

const FormSpecs = createContext<FormSpecContextValue | null>(null);

/** The drawn part of a chart is recharts, which only a page with a chart needs. */
const UiChartView = lazy(() => import("~/components/chat/ui-chart"));

/** The component name a field's form state is kept under, by its tag. */
const FIELD_COMPONENT: Record<Field["tag"], string> = {
  input: "TextInput",
  number: "NumberInput",
  select: "Select",
  checkbox: "Checkbox",
  slider: "Slider",
};

/** A prop value with a $binding resolved to what it currently holds. */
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

const asText = (value: unknown): string => {
  const held = unwrap(value);
  return held === undefined || held === null ? "" : stringOf(held as Value);
};

const asNumber = (value: unknown): number | null =>
  numberOf((unwrap(value) ?? null) as Value);

const asList = (value: unknown): unknown[] => {
  const held = unwrap(value);
  return Array.isArray(held) ? held : [];
};

/** The space gap class for a layout component's gap. */
function gapClass(value: unknown): string {
  switch (unwrap(value)) {
    case "none":
      return "gap-0";
    case "sm":
      return "gap-2";
    case "lg":
      return "gap-6";
    default:
      return "gap-4";
  }
}

/** Renders a list of child components in order. */
function Children({
  items,
  renderNode,
}: {
  items: unknown[];
  renderNode: (value: unknown) => ReactNode;
}) {
  return (
    <>
      {items.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a block's order is its children's
        <Fragment key={index}>{renderNode(item)}</Fragment>
      ))}
    </>
  );
}

/** Layout and content components. */
type AnyProps = ComponentRenderProps<Record<string, unknown>>;

function StackView({ props, renderNode }: AnyProps) {
  return (
    <div className={cn("flex min-w-0 flex-col", gapClass(props.gap))}>
      <Children items={asList(props.children)} renderNode={renderNode} />
    </div>
  );
}

function RowView({ props, renderNode }: AnyProps) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-row flex-wrap items-start",
        gapClass(props.gap),
      )}
    >
      <Children items={asList(props.children)} renderNode={renderNode} />
    </div>
  );
}

function CardView({ props, renderNode }: AnyProps) {
  const title = props.title === undefined ? undefined : asText(props.title);
  return (
    <div className="min-w-0 rounded-2xl border bg-background p-4">
      {title !== undefined && title !== "" && (
        <p className="mb-2 font-semibold">{title}</p>
      )}
      <div className="flex min-w-0 flex-col gap-4">
        <Children items={asList(props.children)} renderNode={renderNode} />
      </div>
    </div>
  );
}

function TitleView({ props }: AnyProps) {
  if (isReactiveAssign(props.text))
    return <BoundTextAsTitle value={props.text} />;
  return <p className="font-semibold">{asText(props.text)}</p>;
}

function BoundTextAsTitle({ value }: { value: unknown }) {
  const bound = useStateField("text", value as string | undefined);
  return <p className="font-semibold">{asText(unwrap(bound.value) ?? "")}</p>;
}

function TextView({ props }: AnyProps) {
  if (isReactiveAssign(props.value)) return <BoundText value={props.value} />;
  return <p className="text-[15px] leading-6">{asText(props.value)}</p>;
}

function BoundText({ value }: { value: unknown }) {
  const bound = useStateField("value", value as string | undefined);
  return (
    <p className="text-[15px] leading-6">{asText(unwrap(bound.value) ?? "")}</p>
  );
}

/** A tone's classes, shared by Badge and Callout. */
function toneClass(tone: unknown, pill: boolean): string {
  const kind = pill
    ? "rounded-full px-2 py-0.5 text-xs font-medium"
    : "rounded-xl px-3 py-2 text-sm";
  switch (unwrap(tone)) {
    case "muted":
      return cn(kind, "bg-muted text-muted-foreground");
    case "good":
      return cn(kind, "bg-success/12 text-success");
    case "bad":
      return cn(kind, "bg-destructive/12 text-destructive");
    case "warn":
      return cn(kind, "bg-agent-amber/15 text-agent-amber");
    default:
      return pill
        ? cn(kind, "bg-secondary text-foreground")
        : cn(kind, "bg-muted/50");
  }
}

function BadgeView({ props }: AnyProps) {
  if (isReactiveAssign(props.label)) return <BoundBadge props={props} />;
  return <PlainBadge props={props} />;
}

function BoundBadge({ props }: { props: Record<string, unknown> }) {
  const bound = useStateField("label", props.label as string | undefined);
  return <PlainBadge props={{ ...props, label: unwrap(bound.value) }} />;
}

function PlainBadge({ props }: { props: Record<string, unknown> }) {
  return (
    <span
      data-tone={String(unwrap(props.tone) ?? "default")}
      className={cn(
        "inline-flex w-fit items-center",
        toneClass(props.tone, true),
      )}
    >
      {asText(props.label)}
    </span>
  );
}

function CalloutView({ props }: AnyProps) {
  if (isReactiveAssign(props.text)) return <BoundCallout props={props} />;
  return <PlainCallout props={props} />;
}

function BoundCallout({ props }: { props: Record<string, unknown> }) {
  const bound = useStateField("text", props.text as string | undefined);
  return <PlainCallout props={{ ...props, text: unwrap(bound.value) }} />;
}

function PlainCallout({ props }: { props: Record<string, unknown> }) {
  return (
    <p
      className={toneClass(props.tone, false)}
      data-tone={String(unwrap(props.tone) ?? "default")}
    >
      {asText(props.text)}
    </p>
  );
}

function TabItemView({ props, renderNode }: AnyProps) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Children items={asList(props.children)} renderNode={renderNode} />
    </div>
  );
}

function TabsView({ props, renderNode }: AnyProps) {
  const pim = useContext(PimUi);
  const trigger = useTriggerAction();
  const bound = useStateField("value", props.value as number | undefined);
  const [local, setLocal] = useState(0);
  const tabs = asList(props.tabs);
  const held = asNumber(bound.value);
  const active = Math.max(
    0,
    Math.min(held ?? local, Math.max(0, tabs.length - 1)),
  );
  const choose = (index: number) => {
    setLocal(index);
    try {
      bound.setValue(index);
    } catch {
      // No $variable behind it: the tab still changes.
    }
    if (pim.settled && props.onChange !== undefined)
      trigger("", undefined, props.onChange as ActionPlan);
  };
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap gap-1" role="tablist">
        {tabs.map((tab, index) => {
          const label =
            typeof tab === "object" && tab !== null && "props" in tab
              ? asText((tab as { props: Record<string, unknown> }).props.label)
              : String(index + 1);
          return (
            <button
              // biome-ignore lint/suspicious/noArrayIndexKey: a tab's page is its index
              key={index}
              type="button"
              role="tab"
              aria-selected={index === active}
              disabled={!pim.settled}
              onClick={() => choose(index)}
              className={cn(
                "rounded-full px-3 py-1 text-sm font-medium",
                index === active
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:bg-muted",
              )}
            >
              {label}
            </button>
          );
        })}
      </div>
      {tabs[active] !== undefined && (
        <div className="mt-3">{renderNode(tabs[active])}</div>
      )}
    </div>
  );
}

function TableView({ props, renderNode }: AnyProps) {
  const headers = asList(props.headers).map((header) => asText(header));
  return (
    <div className="my-2 max-w-full overflow-x-auto rounded-xl border border-border scrollbar-thin">
      <table className="w-full border-collapse text-sm">
        {headers.length > 0 && (
          <thead className="bg-muted/50 text-left">
            <tr>
              {headers.map((title, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a table's columns are its order
                <th key={index} className="px-3 py-2 font-semibold">
                  {title}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          <Children items={asList(props.rows)} renderNode={renderNode} />
        </tbody>
      </table>
    </div>
  );
}

function TableRowView({ props, renderNode }: AnyProps) {
  return (
    <tr>
      {asList(props.cells).map((cell, index) => (
        <td
          // biome-ignore lint/suspicious/noArrayIndexKey: a row's cells are its order
          key={index}
          className="border-t border-border px-3 py-2 align-middle"
        >
          {renderNode(cell)}
        </td>
      ))}
    </tr>
  );
}

/** A chart: drawn for those who see, with its data as a table for those who don't. */
function ChartView({
  props,
  kind,
}: {
  props: Record<string, unknown>;
  kind: "bar" | "line" | "pie";
}) {
  const { t } = useI18n();
  const xKey =
    typeof unwrap(props.x) === "string"
      ? (unwrap(props.x) as string)
      : undefined;
  const yKey =
    typeof unwrap(props.y) === "string"
      ? (unwrap(props.y) as string)
      : undefined;
  const points = asList(props.data)
    .map((point, index) => {
      if (typeof point === "number") return { x: String(index + 1), y: point };
      if (typeof point === "object" && point !== null) {
        const row = point as Record<string, unknown>;
        const label = row[xKey ?? "label"] ?? row.label ?? row.name ?? row.x;
        const value = numberOf(
          (row[yKey ?? "value"] ?? row.value ?? row.y ?? null) as Value,
        );
        return typeof label === "string" || typeof label === "number"
          ? { x: String(label), y: value ?? 0 }
          : null;
      }
      return null;
    })
    .filter((point): point is { x: string; y: number } => point !== null)
    .slice(0, MAX_CHART_POINTS);
  const title = props.title === undefined ? undefined : asText(props.title);
  const label = title ?? t("uiChart", { kind });
  return (
    <figure className="my-2 min-w-0" data-chart={kind}>
      {title !== undefined && title !== "" && (
        <figcaption className="mb-1 font-semibold">{title}</figcaption>
      )}
      <div role="img" aria-label={label}>
        <Suspense fallback={<div className="h-[220px] rounded-xl bg-muted" />}>
          <UiChartView kind={kind} points={points} />
        </Suspense>
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">{xKey ?? "label"}</th>
            <th scope="col">{yKey ?? "value"}</th>
          </tr>
        </thead>
        <tbody>
          {points.map((point, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a chart's points are its order
            <tr key={index}>
              <td>{point.x}</td>
              <td>{point.y}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/**
 * An audio address a block may play: a file in the person's workspace (named
 * by its path, loaded through Pim's file address), Pim's own API path, or an
 * http(s) one. Anything else plays nothing.
 */
function audioSrcOf(address: unknown): string | null {
  if (typeof address !== "string") return null;
  // A file in the person's workspace is named by its path, as a video is; the browser loads it through Pim's file address, where the bare path would 404.
  if (address.startsWith(`${FILES_ROOT}/`)) {
    try {
      return fileContentUrl(decodeURIComponent(address));
    } catch {
      return null;
    }
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: an address holding a control character is refused, tabs included
  const refused = /[\u0000-\u0020\u007f-\u009f\\]/;
  if (
    address.startsWith("/") &&
    !address.startsWith("//") &&
    address.length <= 2048 &&
    !refused.test(address)
  )
    return address;
  return httpUrlOf(address);
}

function AudioClipView({ props }: AnyProps) {
  const pim = useContext(PimUi);
  const src = audioSrcOf(unwrap(props.src));
  const label = props.label === undefined ? "" : asText(props.label);
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  if (src === null)
    return label === "" ? null : (
      <p className="text-[15px] leading-6">{label}</p>
    );
  const toggle = () => {
    const el = audio.current;
    if (el === null) return;
    if (playing) {
      el.pause();
      setPlaying(false);
    } else {
      setPlaying(true);
      void el.play()?.catch(() => setPlaying(false));
    }
  };
  return (
    <div
      className="flex min-w-0 items-center gap-2"
      data-audio={label || undefined}
    >
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={!pim.settled || pim.busy}
        onClick={toggle}
        aria-label={`${playing ? "Pause" : "Play"}${label !== "" ? `: ${label}` : ""}`}
      >
        {playing ? <Pause /> : <Play />}
        {label}
      </Button>
      {/* biome-ignore lint/a11y/useMediaCaption: a clip has no caption track to offer */}
      <audio
        ref={audio}
        src={src}
        preload="none"
        onEnded={() => setPlaying(false)}
        onPause={() => setPlaying(false)}
      />
    </div>
  );
}

function ButtonView({ props }: AnyProps) {
  const pim = useContext(PimUi);
  const trigger = useTriggerAction();
  const label = asText(props.label);
  const variant = unwrap(props.variant);
  return (
    <Button
      type="button"
      size="sm"
      variant={
        variant === "secondary" ||
        variant === "ghost" ||
        variant === "destructive"
          ? variant
          : "default"
      }
      disabled={!pim.settled || pim.busy}
      onClick={() => {
        if (!pim.settled) return;
        if (props.onClick !== undefined)
          trigger("", undefined, props.onClick as ActionPlan);
        else trigger(label);
      }}
    >
      {label}
    </Button>
  );
}

/** The mark a graded field shows once its form has been submitted. */
function Mark({ graded }: { graded: boolean }) {
  const { t } = useI18n();
  return (
    <span
      role="img"
      aria-label={t(graded ? "uiCorrect" : "uiWrong")}
      className={cn(
        "shrink-0 font-medium",
        graded ? "text-success" : "text-destructive",
      )}
    >
      {graded ? "✓" : "✗"}
    </span>
  );
}

/** A field's spec as its form registers it, from its props. */
function specOf(
  formId: string,
  tag: Field["tag"],
  props: Record<string, unknown>,
): Field {
  const name = asText(props.name);
  const answer = unwrap(props.answer);
  const held =
    typeof answer === "string" ||
    typeof answer === "number" ||
    typeof answer === "boolean"
      ? answer
      : undefined;
  return {
    key: `${formId}.${name}`,
    form: formId,
    name,
    label: typeof props.label === "string" ? props.label : null,
    tag,
    required:
      tag === "checkbox" ? props.required === true : props.required !== false,
    graded: held !== undefined,
    ...(held !== undefined ? { answer: held } : {}),
    ...(typeof props.tol === "number" ? { tol: props.tol } : {}),
    ...(typeof props.explain === "string" ? { explain: props.explain } : {}),
  };
}

/** What a field starts with when neither the person nor $state has set it. */
function defaultOf(tag: Field["tag"], props: Record<string, unknown>): Value {
  if (tag === "checkbox") return false;
  if (tag === "slider") return typeof props.min === "number" ? props.min : 0;
  return "";
}

/** The classes of a text-like control, as the app's own inputs. */
const controlClass =
  "h-10 w-full min-w-0 rounded-xl border border-input bg-background px-3 text-[15px] outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50";

/** One field, drawn the same inside a form (graded, locking) and standalone (bound to $state). */
function FieldView({
  props,
  tag,
}: {
  props: Record<string, unknown>;
  tag: Field["tag"];
}) {
  const formName = useFormName();
  const specs = useContext(FormSpecs);
  const name = asText(props.name);
  const spec = formName !== undefined ? specOf(formName, tag, props) : null;
  const answer = spec?.answer;
  const explain = spec?.explain;
  const label =
    spec?.label ?? (typeof props.label === "string" ? props.label : null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the spec's primitives are what registers it
  useEffect(() => {
    if (spec !== null && specs !== null) specs.register(spec);
  }, [
    formName,
    name,
    tag,
    label,
    answer,
    explain,
    typeof props.tol === "number" ? props.tol : undefined,
    props.required === true
      ? true
      : props.required === false
        ? false
        : undefined,
    specs,
  ]);
  if (formName !== undefined)
    return (
      <FormField
        props={props}
        tag={tag}
        formId={formName}
        name={name}
        label={label}
        spec={spec}
      />
    );
  return <StandaloneField props={props} tag={tag} name={name} label={label} />;
}

/** The shared drawing of a field, given its current value and how to change it. */
function FieldControl({
  props,
  tag,
  name,
  label,
  value: held,
  disabled,
  gradedField,
  onChange,
}: {
  props: Record<string, unknown>;
  tag: Field["tag"];
  name: string;
  label: string | null;
  value: Value;
  disabled: boolean;
  /** How the field did, once its form was submitted; undefined before. */
  gradedField: boolean | undefined;
  onChange: (value: Value) => void;
}) {
  const { t } = useI18n();
  const required =
    tag === "checkbox" ? props.required === true : props.required !== false;
  const answer = unwrap(props.answer);
  const hasAnswer =
    typeof answer === "string" ||
    typeof answer === "number" ||
    typeof answer === "boolean";
  const wrong = gradedField === false && hasAnswer;
  const expected =
    tag === "checkbox" ? (answer === true ? "✓" : "—") : asText(answer);
  const note = wrong && (
    <p className="mt-1 text-[13px] text-muted-foreground">
      {t("uiExpected", { answer: expected })}
      {typeof props.explain === "string" && <span> · {props.explain}</span>}
    </p>
  );
  const mark = gradedField !== undefined && hasAnswer && (
    <Mark graded={gradedField} />
  );
  if (tag === "checkbox") {
    return (
      <div data-field={name}>
        <label className="flex items-center gap-2 text-[15px]">
          <input
            type="checkbox"
            checked={held === true}
            disabled={disabled}
            aria-required={required}
            onChange={(event) => onChange(event.currentTarget.checked)}
            className="size-4 shrink-0 accent-primary"
          />
          {label ?? name}
          {mark}
        </label>
        {note}
      </div>
    );
  }
  if (tag === "slider") {
    const min = asNumber(props.min) ?? 0;
    const max = asNumber(props.max) ?? min;
    const step = asNumber(props.step) ?? 1;
    const shown = `${asText(held)}${typeof props.unit === "string" ? ` ${props.unit}` : ""}`;
    return (
      <div data-field={name}>
        <div className="mb-1 flex items-baseline justify-between gap-2 text-[13px] text-muted-foreground">
          <label htmlFor={`slider-${name}`}>{label}</label>
          <output
            htmlFor={`slider-${name}`}
            className="tabular-nums text-foreground"
          >
            {shown}
          </output>
        </div>
        <div className="flex items-center gap-2">
          <input
            id={`slider-${name}`}
            type="range"
            min={min}
            max={max}
            step={step}
            value={asNumber(held) ?? min}
            disabled={disabled}
            aria-label={label ?? name}
            aria-valuetext={shown}
            onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
            className="h-6 w-full min-w-0 accent-primary disabled:cursor-not-allowed disabled:opacity-50"
          />
          {mark}
        </div>
        {note}
      </div>
    );
  }
  const control =
    tag === "select" ? (
      <select
        value={asText(held)}
        disabled={disabled}
        aria-label={label ?? undefined}
        aria-required={required}
        onChange={(event) => onChange(event.currentTarget.value)}
        className={controlClass}
      >
        <option value="" hidden />
        {asList(props.options).map((option) => (
          <option key={asText(option)} value={asText(option)}>
            {asText(option)}
          </option>
        ))}
      </select>
    ) : (
      <input
        type={tag === "number" ? "number" : "text"}
        value={asText(held)}
        disabled={disabled}
        aria-label={label ?? undefined}
        aria-required={required}
        placeholder={
          typeof props.placeholder === "string" ? props.placeholder : ""
        }
        onChange={(event) => onChange(event.currentTarget.value)}
        className={controlClass}
      />
    );
  return (
    <div data-field={name}>
      {label !== null && (
        <label className="mb-1 block text-[13px] text-muted-foreground">
          {label}
        </label>
      )}
      <div className="flex items-center gap-2">
        {control}
        {mark}
      </div>
      {note}
    </div>
  );
}

/** A field inside a Form: its value lives in the form's state, and it locks when the form is submitted. */
function FormField({
  props,
  tag,
  formId,
  name,
  label,
  spec,
}: {
  props: Record<string, unknown>;
  tag: Field["tag"];
  formId: string;
  name: string;
  label: string | null;
  spec: Field | null;
}) {
  const pim = useContext(PimUi);
  const specs = useContext(FormSpecs);
  const get = useGetFieldValue();
  const set = useSetFieldValue();
  const submitted = pim.submittedForms[formId];
  const held = get(formId, name);
  const value: Value =
    held !== undefined && held !== null
      ? (held as Value)
      : (submitted?.values[`${formId}.${name}`] ?? defaultOf(tag, props));
  return (
    <FieldControl
      props={props}
      tag={tag}
      name={`${formId}.${name}`}
      label={label}
      value={value}
      disabled={submitted !== undefined || pim.busy}
      gradedField={
        submitted !== undefined && spec?.graded
          ? submitted.graded[`${formId}.${name}`] === true
          : undefined
      }
      onChange={(next) => {
        set(formId, FIELD_COMPONENT[tag], name, next, true);
        specs?.setValue(name, next);
        pim.reportValue(`${formId}.${name}`, next);
      }}
    />
  );
}

/** A field outside any Form: its value is $state the person changes live. */
function StandaloneField({
  props,
  tag,
  name,
  label,
}: {
  props: Record<string, unknown>;
  tag: Field["tag"];
  name: string;
  label: string | null;
}) {
  const pim = useContext(PimUi);
  const binding = tag === "checkbox" ? props.checked : props.value;
  const field = useStateField(name, binding as Value | undefined);
  const held = unwrap(field.value);
  const value: Value =
    held === undefined || held === null
      ? defaultOf(tag, props)
      : (held as Value);
  return (
    <FieldControl
      props={props}
      tag={tag}
      name={name}
      label={label}
      value={value}
      disabled={pim.busy}
      gradedField={undefined}
      onChange={(next) => {
        try {
          field.setValue(next as never);
        } catch {
          // $state that cannot hold it: the control still drew the change.
        }
        const target =
          typeof binding === "object" && binding !== null && "target" in binding
            ? String((binding as { target: unknown }).target)
            : name;
        pim.reportValue(target, next);
      }}
    />
  );
}

/**
 * A form: its fields register their specs and report their values here, so
 * submitting can grade them (numbers within tol, text trimmed and regardless
 * of case, choices exact), lock the form, and run its action — a
 * @ToAssistant turn goes back through the block, which appends the score
 * and answers. While the block still streams, fields stay editable but
 * submit does nothing.
 */
function FormView({ props, renderNode }: AnyProps) {
  const { t } = useI18n();
  const pim = useContext(PimUi);
  const trigger = useTriggerAction();
  const get = useGetFieldValue();
  const id = asText(props.id);
  const getRef = useRef(get);
  getRef.current = get;
  const specsRef = useRef(new Map<string, Field>());
  const valuesRef = useRef<Record<string, Value>>({});
  const [, setTick] = useState(0);
  const register = useCallback(
    (field: Field) => {
      specsRef.current.set(field.key, field);
      if (valuesRef.current[field.key] === undefined) {
        const held = getRef.current(id, field.name);
        if (held !== undefined && held !== null)
          valuesRef.current[field.key] = held as Value;
      }
      setTick((tick) => tick + 1);
    },
    [id],
  );
  const setValue = useCallback(
    (name: string, value: Value) => {
      valuesRef.current[`${id}.${name}`] = value;
      setTick((tick) => tick + 1);
    },
    [id],
  );
  const specContext = useMemo(
    (): FormSpecContextValue => ({ formId: id, register, setValue }),
    [id, register, setValue],
  );
  const spec =
    pim.program.forms[id] ??
    (specsRef.current.size > 0
      ? { id, title: null, fields: [...specsRef.current.values()] }
      : undefined);
  const submitted = pim.submittedForms[id];
  const locked = submitted !== undefined;
  const currentValues = useCallback((): Record<string, Value> => {
    const out: Record<string, Value> = { ...(submitted?.values ?? {}) };
    const fields = spec?.fields ?? [...specsRef.current.values()];
    for (const field of fields) {
      const own = valuesRef.current[field.key];
      if (own !== undefined) out[field.key] = own;
      else {
        const held = getRef.current(id, field.name);
        if (held !== undefined && held !== null) out[field.key] = held as Value;
      }
    }
    return out;
  }, [id, spec, submitted]);
  const ready = spec !== undefined && formReady(spec, currentValues());
  const hintId = `${id}-ready-hint`;
  return (
    <FormNameContext.Provider value={id}>
      <FormSpecs.Provider value={specContext}>
        <form
          data-form={id}
          onSubmit={(event) => {
            event.preventDefault();
            if (!pim.settled || locked || !ready || spec === undefined) return;
            const values = currentValues();
            pim.submitForm(id, values, gradeForm(spec, values));
            if (props.onSubmit !== undefined)
              trigger("", id, props.onSubmit as ActionPlan);
            pim.formSettled(id);
          }}
          className="min-w-0"
        >
          <Children items={asList(props.children)} renderNode={renderNode} />
          <div className="mt-3 flex items-center gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={locked || pim.busy || !ready || !pim.settled}
              aria-describedby={!locked && !ready ? hintId : undefined}
              data-part="submit"
            >
              {props.submitLabel === undefined || props.submitLabel === null
                ? t("uiSubmit")
                : asText(props.submitLabel)}
            </Button>
            {!locked && !ready && (
              <span id={hintId} className="text-[13px] text-muted-foreground">
                {t("uiFillIn")}
              </span>
            )}
            {pim.busy && (
              <span className="text-[13px] text-muted-foreground">
                {t("uiSending")}
              </span>
            )}
          </div>
        </form>
      </FormSpecs.Provider>
    </FormNameContext.Provider>
  );
}

/** Every catalog component with its Pim renderer. */
const RENDERERS: Record<string, (props: AnyProps) => ReactNode> = {
  Stack: StackView,
  Row: RowView,
  Card: CardView,
  Tabs: TabsView,
  TabItem: TabItemView,
  Title: TitleView,
  Text: TextView,
  Badge: BadgeView,
  Callout: CalloutView,
  Table: TableView,
  TableRow: TableRowView,
  BarChart: (props) => <ChartView props={props.props} kind="bar" />,
  LineChart: (props) => <ChartView props={props.props} kind="line" />,
  PieChart: (props) => <ChartView props={props.props} kind="pie" />,
  Form: FormView,
  TextInput: (props) => <FieldView props={props.props} tag="input" />,
  NumberInput: (props) => <FieldView props={props.props} tag="number" />,
  Select: (props) => <FieldView props={props.props} tag="select" />,
  Checkbox: (props) => <FieldView props={props.props} tag="checkbox" />,
  Slider: (props) => <FieldView props={props.props} tag="slider" />,
  Button: ButtonView,
  AudioClip: AudioClipView,
};

/** A registered custom component as the canvas library draws it: its manifest and where its page is served from. */
export type CustomComponentRegistration = {
  manifest: OpenUiComponentManifest;
  assetBase: string;
};

/**
 * Pim's OpenUI library extended with registered custom components, for a
 * `.openui` file's canvas: the catalog's schemas with Pim's renderers, plus
 * each custom component as a thin sandboxed-iframe host. Chat blocks never
 * use this, so custom components stay out of every chat's prompt and parser.
 * Made when a canvas opens, not at module load.
 */
export function buildOpenUiLibrary(
  custom: readonly CustomComponentRegistration[] = [],
) {
  const base = createLibrary({
    components: Object.values(CATALOG).map((spec) => {
      // The catalog's schemas are marked reactive in the server's runtime instance; this
      // app's runtime keeps its own marks, so mark the same schema objects here too.
      let props = spec.props;
      if (spec.reactiveProps !== undefined && spec.reactiveProps.length > 0) {
        const source = spec.props as unknown as {
          shape: Record<string, z.core.$ZodType>;
        };
        const shape: Record<string, z.core.$ZodType> = { ...source.shape };
        for (const key of spec.reactiveProps) {
          const inner = shape[key];
          if (inner !== undefined)
            shape[key] = (reactive as (schema: unknown) => z.core.$ZodType)(
              inner,
            );
        }
        props = z.object(shape);
      }
      return defineComponent({
        name: spec.name,
        description: spec.description,
        props,
        component: RENDERERS[spec.name] as never,
      });
    }),
    actions: [copyAction],
    root: "Stack",
  });
  if (custom.length === 0) return base;
  return createLibrary({
    components: [
      ...Object.values(base.components),
      ...custom.map((registration) => {
        const { manifest } = registration;
        const converted = componentPropsZod(manifest) as unknown as {
          shape: Record<string, z.core.$ZodType>;
        };
        const shape: Record<string, z.core.$ZodType> = { ...converted.shape };
        const actions = actionPropsOf(manifest);
        for (const key of Object.keys(shape)) {
          if (!actions.includes(key) && key !== "height")
            shape[key] = (reactive as (schema: unknown) => z.core.$ZodType)(
              shape[key] as never,
            );
        }
        return defineComponent({
          name: manifest.name,
          description: manifest.description,
          props: z.object(shape),
          component: ((renderProps: AnyProps) => (
            <CustomComponentView
              manifest={manifest}
              assetBase={registration.assetBase}
              props={renderProps.props}
            />
          )) as never,
        });
      }),
    ],
    actions: [copyAction],
    root: "Stack",
  });
}

/** Pim's OpenUI library: the catalog's schemas with Pim's renderers, rooted at Stack. */
export const pimLibrary = buildOpenUiLibrary();

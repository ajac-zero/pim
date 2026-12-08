import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Composer } from "~/components/chat/composer";
import { artifactQuery } from "~/lib/queries";

it("renders an artifact prefix by title while leaving the request editable, and keeps unknown references as text", () => {
  const id = "0b5e8f9c-1d2e-4f3a-8b7c-6d5e4f3a2b1c";
  const client = new QueryClient();
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  const render = (initialInput: string) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Composer initialInput={initialInput} busy={false} onSend={() => {}} />
      </QueryClientProvider>,
    );
  const input = (html: string) =>
    /<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(html)?.[1];
  try {
    const reference = `/artifacts/${id}?v=2\n\n`;
    expect(input(render(`${reference}Add a lunch stop.`))).toBe(
      `${reference}Add a lunch stop.`,
    );
    client.setQueryData(artifactQuery(id).queryKey, {
      id,
      title: "Weekend plan",
      kind: "markdown",
    } as never);
    const html = render(`${reference}Add a lunch stop.`);
    expect(html).toContain("Weekend plan");
    expect(html).toContain('aria-label="Remove app Weekend plan"');
    expect(input(html)).toBe("Add a lunch stop.");
    expect(input(render("An ordinary draft."))).toBe("An ordinary draft.");
  } finally {
    vi.unstubAllGlobals();
    client.clear();
  }
});

it("hides the attach buttons only when asked", () => {
  const client = new QueryClient();
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  const render = (hideAttach?: boolean) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Composer busy={false} onSend={() => {}} hideAttach={hideAttach} />
      </QueryClientProvider>,
    );
  try {
    expect(render()).toMatch(/aria-label="Attach images"/);
    expect(render(true)).not.toMatch(/aria-label="Attach/);
  } finally {
    vi.unstubAllGlobals();
    client.clear();
  }
});

it("offers the model picker on a chat not yet started, from its draft model", () => {
  const client = new QueryClient();
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  const model = { provider: "p", id: "m", name: "Draft Model", images: false };
  const render = (withDraft: boolean) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Composer
          busy={false}
          onSend={() => {}}
          agent={{ id: "a", name: "Ada" }}
          draftModel={
            withDraft
              ? {
                  settings: { model, choices: [model], providers: [] } as never,
                  current: model,
                  pinned: false,
                  fallback: model,
                  choose: { mutate: () => {}, isPending: false },
                }
              : undefined
          }
        />
      </QueryClientProvider>,
    );
  try {
    expect(render(true)).toContain('aria-label="Model: Draft Model"');
    expect(render(false)).not.toMatch(/aria-label="Model:/);
  } finally {
    vi.unstubAllGlobals();
    client.clear();
  }
});

it("puts the thinking level picker beside the model picker, only for a model that takes levels", () => {
  const client = new QueryClient();
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  const model = { provider: "p", id: "m", name: "Draft Model", images: false };
  const render = (thinking: boolean | undefined) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Composer
          busy={false}
          onSend={() => {}}
          agent={{ id: "a", name: "Ada" }}
          draftModel={{
            settings: { model, choices: [model], providers: [] } as never,
            current: model,
            pinned: false,
            fallback: model,
            choose: { mutate: () => {}, isPending: false },
            ...(thinking
              ? {
                  thinking: {
                    levels: ["low", "medium", "high"],
                    level: "medium",
                    choose: { mutate: () => {}, isPending: false },
                  },
                }
              : {}),
          }}
        />
      </QueryClientProvider>,
    );
  try {
    const html = render(true);
    expect(html).toContain('aria-label="Thinking: Medium"');
    // Right before the model picker.
    expect(html.indexOf('aria-label="Thinking: Medium"')).toBeLessThan(
      html.indexOf('aria-label="Model: Draft Model"'),
    );
    // The trigger shows the level as a meter, not as text.
    expect(html).toContain('data-thinking-level="medium"');
    expect(html).not.toContain(">Medium<");
    expect(render(undefined)).not.toMatch(/aria-label="Thinking:/);
  } finally {
    vi.unstubAllGlobals();
    client.clear();
  }
});

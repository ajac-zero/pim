// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreferencesSection } from "~/components/account-settings";
import { I18nProvider } from "~/components/i18n";
import { ProvidersSection } from "~/components/model-providers";
import {
  SettingsDialog,
  WorkspaceFallbacks,
} from "~/components/settings-dialog";
import { ThemeProvider } from "~/components/theme";
import { settingsQuery } from "~/lib/queries";

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    clear: () => kept.clear(),
  });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) =>
      input === "/api/themes"
        ? Response.json({ default: "nord", themes: [] })
        : new Response("{}", { status: 404 }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <ThemeProvider>
          <SettingsDialog open onOpenChange={() => {}} />
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("Appearance settings", () => {
  it("is its own tab, not part of General", () => {
    open();
    expect(screen.getByRole("button", { name: "Appearance" })).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "Mode" })).toBeNull();
  });

  it("shows the mode and theme controls on its tab", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.getByRole("radiogroup", { name: "Mode" })).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
  });
});

describe("Workspace fallbacks", () => {
  it("lists a saved fallback that carries no name, by its id", async () => {
    const choice = {
      provider: "own:ai-gateway",
      id: "gemini-4-argon",
      name: "gemini-4-argon",
      images: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) =>
        input === "/api/model/fallbacks"
          ? Response.json({
              models: [{ provider: "own:ai-gateway", id: "gemini-4-argon" }],
            })
          : new Response("{}", { status: 404 }),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <WorkspaceFallbacks
            settings={
              {
                model: choice,
                default: choice,
                choices: [choice],
                providers: [],
              } as never
            }
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("gemini-4-argon")).toBeTruthy();
  });
});

describe("Refreshing a provider's models", () => {
  const provider = {
    id: "pv_1",
    provider: "own:pv_1",
    name: "Gateway",
    url: "https://gw.test/anthropic",
    hasKey: true,
    chosen: ["claude"],
    models: [{ id: "claude", name: "claude" }],
    shared: false,
  };
  const show = (refresh: () => Response) => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${input}`);
        if (input === "/api/providers/pv_1/refresh-models") return refresh();
        if (input === "/api/providers/pv_1")
          return Response.json({
            provider: { ...provider, chosen: ["claude", "newer"] },
          });
        return new Response("{}", { status: 404 });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <ProvidersSection
            settings={
              {
                providers: [provider],
                choices: [],
                chatgpt: { connected: false },
                chatgptImages: { connected: false },
              } as never
            }
            admin={false}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    return calls;
  };

  it("offers the ids that are new and adds one without dropping the chosen", async () => {
    const calls = show(() =>
      Response.json({
        provider,
        available: ["newer"],
        url: "https://gw.test/v1/models",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh the models of Gateway" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add newer" }));
    await waitFor(() => expect(calls).toContain("PUT /api/providers/pv_1"));
    expect(calls).toContain("POST /api/providers/pv_1/refresh-models");
  });

  it("shows why the server could not be read", async () => {
    show(() =>
      Response.json(
        {
          message:
            "Pim couldn't read the models at https://gw.test: it answered 400",
        },
        { status: 400 },
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh the models of Gateway" }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "it answered 400",
    );
  });
});

describe("Approval settings", () => {
  it("offers waiting for you or approving by itself, and nothing else", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(settingsQuery().queryKey, {
      timeZone: "UTC",
      approvalPolicy: "explicit",
      deviceAlerts: "important",
      defaultAgentId: "p_ada",
      yourName: null,
      approvalTimeoutSeconds: null,
    });
    render(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <PreferencesSection />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const policies = await screen.findByRole("list", { name: "Approvals" });
    expect(
      [...policies.querySelectorAll("li")].map(
        (item) => item.querySelector("span span")?.textContent,
      ),
    ).toEqual(["Wait for me", "Approve it if I don't answer"]);
  });
});

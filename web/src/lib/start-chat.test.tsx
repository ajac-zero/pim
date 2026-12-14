// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { type ModelInfo, pim } from "~/lib/pim-api";
import { pimClient } from "~/lib/pim-client";
import {
  resetServerGeneration,
  setServerGeneration,
} from "~/lib/server-capabilities";
import { useStartChat } from "~/lib/start-chat";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => async () => {},
}));

afterEach(() => {
  resetServerGeneration();
  vi.restoreAllMocks();
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

function spies() {
  const calls: string[] = [];
  vi.spyOn(pim, "createSession").mockImplementation(async () => {
    calls.push("create");
    return { id: "chat" } as never;
  });
  vi.spyOn(pim, "chooseSessionModel").mockImplementation(async (_, model) => {
    calls.push(`model:${model?.id}`);
    return { model: model as ModelInfo };
  });
  vi.spyOn(pim, "chooseSessionThinking").mockImplementation(
    async (_, level) => {
      calls.push(`thinking:${level}`);
      return { level };
    },
  );
  vi.spyOn(pimClient, "open").mockImplementation(() => {});
  vi.spyOn(pimClient, "send").mockImplementation(async () => {
    calls.push("send");
  });
  return calls;
}

it("sets the chosen model on the new chat before its first message goes", async () => {
  const calls = spies();
  const { result } = renderHook(
    () => useStartChat("a", { provider: "own:home", id: "vision" }),
    { wrapper },
  );
  await result.current.start("hello");
  expect(pim.chooseSessionModel).toHaveBeenCalledWith("chat", {
    provider: "own:home",
    id: "vision",
  });
  // Just made, so known empty: the client opens it at once rather than waiting on its snapshot.
  expect(pimClient.open).toHaveBeenCalledWith("chat", { knownEmpty: true });
  expect(calls).toEqual(["create", "model:vision", "send"]);
});

it("sets the chosen thinking level on the new chat after its model and before its first message", async () => {
  const calls = spies();
  const { result } = renderHook(
    () =>
      useStartChat(
        "a",
        { provider: "own:home", id: "vision" },
        undefined,
        "high",
      ),
    { wrapper },
  );
  await result.current.start("hello");
  expect(calls).toEqual(["create", "model:vision", "thinking:high", "send"]);
});

it("makes no model request when none was chosen", async () => {
  const calls = spies();
  const { result } = renderHook(() => useStartChat("a", null), { wrapper });
  await result.current.start("hello");
  expect(calls).toEqual(["create", "send"]);
});

it("creates a chat in its project before sending the first message", async () => {
  const calls = spies();
  const { result } = renderHook(() => useStartChat("a", null, "project-id"), {
    wrapper,
  });
  await result.current.start("hello");
  expect(pim.createSession).toHaveBeenCalledWith({
    agent: "a",
    projectId: "project-id",
  });
  expect(calls).toEqual(["create", "send"]);
});

it("on Pim v2, opens and navigates into the new chat immediately before createSession resolves", async () => {
  setServerGeneration("v2");
  const events: string[] = [];
  let finishCreate: (s: { id: string }) => void = () => {};
  vi.spyOn(pim, "createSession").mockImplementation(
    (opts) =>
      new Promise((resolve) => {
        events.push(`create:${opts?.id}`);
        finishCreate = resolve as never;
      }) as never,
  );
  vi.spyOn(pimClient, "open").mockImplementation((id, opts) => {
    events.push(`open:${id}:${opts?.knownEmpty}`);
  });
  vi.spyOn(pimClient, "send").mockImplementation(async (_, opts) => {
    events.push("send:queued");
    await opts?.waitFor;
    events.push("send:delivered");
  });

  const { result } = renderHook(() => useStartChat("a", null), { wrapper });
  const pending = result.current.start("hello");
  // Before createSession resolves, open + send:queued have already fired with the client UUID.
  expect(events.some((e) => e.startsWith("open:") && e.endsWith(":true"))).toBe(
    true,
  );
  expect(events).toContain("send:queued");
  expect(events).not.toContain("send:delivered");

  const created = events.find((e) => e.startsWith("create:"));
  expect(created).toBeTruthy();
  finishCreate({ id: (created ?? "").slice("create:".length) });
  await pending;
  expect(events).toContain("send:delivered");
});

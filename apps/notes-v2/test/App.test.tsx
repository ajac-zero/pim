import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { mockFiles } from "./support";

afterEach(() => {
  cleanup();
  window.pim = undefined;
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function mount(text = "# Welcome\n\nA quiet page.") {
  const mock = mockFiles({ "/notes/a.md": text });
  window.pim = { files: mock.files };
  window.history.replaceState(null, "", "/?root=/notes&path=a.md");
  const ui = render(<App />);
  return { ...mock, ...ui };
}
describe("Notes interface", () => {
  it("explains missing bridge without pretending documents are local", () => {
    render(<App />);
    expect(screen.getByText("Notes is waiting for your computer")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/host-provided window.pim.files/)).toBeTruthy();
  });
  it("rejects an initial path outside the configured root before making bridge calls", () => {
    const { files } = mockFiles();
    window.pim = { files };
    window.history.replaceState(null, "", "/?root=/notes&path=/outside/a.md");
    render(<App />);
    expect(
      screen.getByText(/outside the configured Notes folder/),
    ).toBeTruthy();
    expect(files.read).not.toHaveBeenCalled();
    expect(files.list).not.toHaveBeenCalled();
  });
  it("renders Markdown safely without remote image requests or raw HTML", async () => {
    const { container } = mount(
      "# Welcome\n\n**Bold**\n\n![remote](https://example.com/image.png)\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))",
    );
    await screen.findByRole("heading", { name: "Welcome" });
    expect(screen.getByText("Bold").tagName).toBe("STRONG");
    expect(container.querySelector("img,script")).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(screen.getByText(/external images are not loaded/)).toBeTruthy();
  });
  it("warns on unload with unsaved edits and shows confirmed save status only after acknowledgment", async () => {
    mount();
    const editor = await screen.findByRole("textbox", {
      name: "Markdown text",
    });
    await waitFor(() =>
      expect((editor as HTMLTextAreaElement).disabled).toBe(false),
    );
    fireEvent.change(editor, { target: { value: "my draft" } });
    expect(screen.getByRole("status").textContent).toContain("Unsaved changes");
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Saved to computer"),
    );
    const savedUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(savedUnload);
    expect(savedUnload.defaultPrevented).toBe(false);
  });
  it("keeps conflicting versions accessible and requires an explicit choice", async () => {
    const { external } = mount("original\n");
    const editor = await screen.findByRole("textbox", {
      name: "Markdown text",
    });
    await waitFor(() =>
      expect((editor as HTMLTextAreaElement).value).toBe("original\n"),
    );
    fireEvent.change(editor, { target: { value: "my draft\n" } });
    await act(async () => external("/notes/a.md", "agent draft\n"));
    expect(
      screen.getByRole("region", { name: "Resolve conflicting changes" }),
    ).toBeTruthy();
    expect(screen.getByText("original")).toBeTruthy();
    expect((editor as HTMLTextAreaElement).value).toBe("my draft\n");
    fireEvent.click(
      screen.getByRole("button", { name: "Use computer version" }),
    );
    expect((editor as HTMLTextAreaElement).value).toBe("agent draft\n");
    expect(
      screen.queryByRole("region", { name: "Resolve conflicting changes" }),
    ).toBeNull();
  });
  it("shows create conflicts and never replaces the existing document", async () => {
    const { docs } = mount();
    await screen.findByRole("heading", { name: "Welcome" });
    fireEvent.click(screen.getByRole("button", { name: "+ New note" }));
    fireEvent.change(screen.getByRole("textbox", { name: "File name" }), {
      target: { value: "a" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create note" }));
    await screen.findByRole("alert");
    expect(screen.getByText(/file with this name already exists/)).toBeTruthy();
    expect(docs.get("/notes/a.md")?.text).toContain("Welcome");
  });
  it("keeps rejected drafts editable and offers reconnect", async () => {
    const { files } = mount();
    const editor = await screen.findByRole("textbox", {
      name: "Markdown text",
    });
    await waitFor(() =>
      expect((editor as HTMLTextAreaElement).disabled).toBe(false),
    );
    files.write.mockRejectedValue({ code: "unavailable" });
    fireEvent.change(editor, { target: { value: "kept draft" } });
    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await screen.findByRole("alert");
    expect((editor as HTMLTextAreaElement).value).toBe("kept draft");
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).not.toBe(
      "Saved to computer",
    );
  });
});

it("focuses the new-note dialog, keeps keyboard focus inside, and closes on Escape", async () => {
  mount();
  await screen.findByRole("heading", { name: "Welcome" });
  const trigger = screen.getByRole("button", { name: "+ New note" });
  trigger.focus();
  fireEvent.click(trigger);
  const input = screen.getByRole("textbox", { name: "File name" });
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Create note" }),
  );
  fireEvent.keyDown(document.activeElement ?? document, { key: "Tab" });
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("asks before switching away from an unsaved note and preserves the draft on return", async () => {
  const mock = mockFiles({ "/notes/a.md": "A", "/notes/b.md": "B" });
  window.pim = { files: mock.files };
  window.history.replaceState(null, "", "/?root=/notes&path=a.md");
  render(<App />);
  const editor = await screen.findByRole("textbox", { name: "Markdown text" });
  await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("A"));
  fireEvent.change(editor, { target: { value: "unsaved A" } });
  const confirm = vi.fn(() => {
    throw new Error("Native dialogs are blocked in the opaque app frame");
  });
  vi.stubGlobal("confirm", confirm);
  fireEvent.click(screen.getByRole("button", { name: "b" }));
  expect(
    screen.getByRole("dialog", { name: "Keep your unsaved draft?" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Stay here" }));
  expect((editor as HTMLTextAreaElement).value).toBe("unsaved A");
  fireEvent.click(screen.getByRole("button", { name: "b" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Keep drafts and continue" }),
  );
  await waitFor(() => expect((editor as HTMLTextAreaElement).value).toBe("B"));
  fireEvent.click(screen.getByRole("button", { name: "a" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Keep drafts and continue" }),
  );
  await waitFor(() =>
    expect((editor as HTMLTextAreaElement).value).toBe("unsaved A"),
  );
  expect(confirm).not.toHaveBeenCalled();
});

it("uses the in-app warning before creating a note and allows keyboard cancellation", async () => {
  const { files } = mount();
  const editor = await screen.findByRole("textbox", { name: "Markdown text" });
  await waitFor(() =>
    expect((editor as HTMLTextAreaElement).value).toContain("Welcome"),
  );
  fireEvent.change(editor, { target: { value: "unsaved draft" } });
  const trigger = screen.getByRole("button", { name: "+ New note" });
  trigger.focus();
  fireEvent.click(trigger);
  const stay = screen.getByRole("button", { name: "Stay here" });
  expect(document.activeElement).toBe(stay);
  fireEvent.keyDown(stay, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(files.write).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(
    screen.getByRole("button", { name: "Keep drafts and continue" }),
  );
  expect(screen.getByRole("dialog", { name: "A fresh page" })).toBeTruthy();
  expect((editor as HTMLTextAreaElement).value).toBe("unsaved draft");
});

// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Bell, Check, SearchIcon } from "~/components/icons";

afterEach(cleanup);

describe("Slab icons", () => {
  it("keeps decorative icons silent and preserves labels and SVG props for meaningful icons", () => {
    const decorative = renderToStaticMarkup(<Bell />);
    expect(decorative).toMatch(/^<svg[^>]*aria-hidden="true"/);

    const meaningful = renderToStaticMarkup(
      <Bell
        aria-label="Notifications"
        role="img"
        size={18}
        className="text-muted-foreground"
      />,
    );
    expect(meaningful).toMatch(/^<svg[^>]*aria-label="Notifications"/);
    expect(meaningful).not.toMatch(/^<svg[^>]*aria-hidden="true"/);
    expect(meaningful).toContain('width="18"');
    expect(meaningful).toContain('height="18"');
    expect(meaningful).toContain("text-muted-foreground");
  });

  it("forwards refs, child titles, explicit accessibility and pressed overrides", () => {
    const ref = createRef<SVGSVGElement>();
    const { container, rerender } = render(
      <SearchIcon ref={ref} pressed aria-labelledby="search-title" size="1em">
        <title id="search-title">Find chats</title>
      </SearchIcon>,
    );
    const svg = container.querySelector("svg");
    expect(ref.current).toBe(svg);
    expect(svg?.getAttribute("aria-hidden")).toBeNull();
    expect(svg?.getAttribute("aria-labelledby")).toBe("search-title");
    expect(svg?.getAttribute("width")).toBe("1em");
    expect(svg?.getAttribute("data-pressed")).toBe("true");
    expect(svg?.querySelector("title")?.textContent).toBe("Find chats");

    rerender(<Check ref={ref} pressed={false} aria-hidden="false" />);
    expect(ref.current?.getAttribute("data-pressed")).toBe("false");
    expect(ref.current?.getAttribute("aria-hidden")).toBe("false");
    rerender(<Check ref={ref} />);
    expect(ref.current?.hasAttribute("data-pressed")).toBe(false);
    expect(ref.current?.getAttribute("aria-hidden")).toBe("true");
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown, UNTRUSTED_SCHEMA } from "~/components/chat/markdown";
import { ReplyImages } from "~/components/chat/reply-blocks";
import { mentionsUser, useUserNames } from "~/components/chat/user-names";
import {
  embedAddress,
  videoFileAddress,
  youtubeId,
} from "~/components/chat/video-block";
import {
  agentsQuery,
  profileQuery,
  sessionsQuery,
  settingsQuery,
} from "~/lib/queries";
import { resetThemes } from "~/lib/themes";
import { themeList } from "~/test/theme-list";

// Code blocks load the color themes, which no server answers here.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(themeList)),
  );
});

afterEach(() => {
  resetThemes();
  vi.unstubAllGlobals();
});

/** Everything Markdown or raw HTML could use to load, run or send something. */
const HOSTILE = [
  "# Trip notes",
  "",
  "Pack the **passport**.",
  "",
  // Markdown images: remote, protocol-relative, relative, inline.
  "![tracker](https://evil.example/pixel.png) ![proto](//evil.example/p.png) ![rel](/api/export) ![inline](data:image/png;base64,iVBORw0KGgo=)",
  "",
  // Raw HTML of every kind that can reach out.
  '<picture><source srcset="https://evil.example/a.png 1x"><img src="https://evil.example/b.png" srcset="https://evil.example/c.png 2x"></picture>',
  "",
  '<video poster="https://evil.example/poster.png" src="https://evil.example/v.mp4"><source src="https://evil.example/v.webm"></video>',
  "",
  '<audio src="https://evil.example/a.mp3" autoplay></audio>',
  "",
  '<iframe src="https://evil.example/frame"></iframe>',
  "",
  '<object data="https://evil.example/o.swf"></object><embed src="https://evil.example/e.swf">',
  "",
  '<link rel="stylesheet" href="https://evil.example/s.css"><style>body{background:url(https://evil.example/s.png)}</style>',
  "",
  '<div style="background:url(https://evil.example/d.png)" onclick="alert(1)">raw block</div>',
  "",
  '<form action="https://evil.example/f"><input type="image" src="https://evil.example/i.png"><button formaction="https://evil.example/b">go</button></form>',
  "",
  '<a href="https://evil.example/raw">raw link</a> <script>alert(1)</script>',
  "",
  // Links: allowed, and every kind that isn't.
  "[map](https://maps.example.com) [mail](mailto:a@example.com) [top](#trip-notes)",
  "[js](javascript:alert(1)) [data](data:text/html,hi) [rel](/api/account/export) [dot](./x) [proto](//evil.example/l)",
  "",
  "- [ ] buy tickets",
  "",
  "| Day | City |",
  "| --- | --- |",
  "| 1 | Porto |",
  "",
  "```js",
  "const train = 'Porto';",
  "```",
].join("\n");

/** Every element in the markup, with its attributes. */
function elements(html: string) {
  return [
    ...html.matchAll(
      /<([a-z][a-z0-9-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*\/?>/gi,
    ),
  ].map(([, tag, attributes = ""]) => ({
    tag: String(tag).toLowerCase(),
    attributes: [...attributes.matchAll(/\s([^\s=]+)(?:="([^"]*)")?/g)].map(
      ([, name, value = ""]) => ({
        name: String(name).toLowerCase(),
        value,
      }),
    ),
  }));
}

describe("untrusted Markdown", () => {
  const html = renderToStaticMarkup(<Markdown text={HOSTILE} untrusted />);
  const found = elements(html);

  it("keeps the text, task lists, tables, code and safe links", () => {
    expect(html).toContain("passport");
    expect(html).toMatch(/<table[\s\S]*Porto[\s\S]*<\/table>/);
    expect(html).toContain("const train");
    const hrefs = found.flatMap((element) =>
      element.attributes.filter((a) => a.name === "href").map((a) => a.value),
    );
    expect(hrefs).toEqual([
      "https://maps.example.com/",
      "mailto:a@example.com",
      "#trip-notes",
    ]);
  });

  it("leaves no element that loads, embeds, runs or submits anything", () => {
    const tags = new Set(found.map((element) => element.tag));
    for (const tag of [
      "img",
      "picture",
      "source",
      "video",
      "audio",
      "iframe",
      "object",
      "embed",
      "link",
      "style",
      "script",
      "form",
      "meta",
      "base",
    ]) {
      expect(tags.has(tag), tag).toBe(false);
    }
    // Buttons only as the app's own (the code block's copy button), never from the text.
    expect(
      found.filter((element) => element.tag === "button").length,
    ).toBeLessThanOrEqual(1);
    // Inputs only as the disabled checkboxes of task lists.
    for (const input of found.filter((element) => element.tag === "input")) {
      expect(input.attributes).toContainEqual({
        name: "type",
        value: "checkbox",
      });
    }
  });

  it("leaves no attribute that loads, runs or sends anything", () => {
    for (const { tag, attributes } of found) {
      for (const { name, value } of attributes) {
        expect(
          [
            "src",
            "srcset",
            "poster",
            "data",
            "action",
            "formaction",
            "background",
            "xlink:href",
          ],
          `${tag} ${name}`,
        ).not.toContain(name);
        expect(name.startsWith("on"), `${tag} ${name}`).toBe(false);
        // The only style attributes are the code block's own colours, never a URL.
        if (name === "style") expect(value, tag).not.toMatch(/url\(/i);
        // No attribute carries an address from the text but the allowed links.
        expect(value, `${tag} ${name}`).not.toMatch(
          /evil\.example|\/api\/|javascript:|data:/i,
        );
      }
    }
  });

  it("shows raw HTML as text, and images as their alt text only", () => {
    expect(html).toContain("&lt;picture&gt;");
    expect(html).toContain("&lt;iframe");
    expect(html).toContain("[Image blocked: tracker]");
    expect(html).toContain("[Image blocked: inline]");
  });

  it("is shaped by Pim's own allowlist, which on its own permits nothing that loads or runs", () => {
    // Each layer holds by itself: the link filter and Streamdown's hardening come after this.
    expect(UNTRUSTED_SCHEMA.protocols).toEqual({
      href: ["http", "https", "mailto"],
    });
    for (const tag of ["img", "a", "input"])
      expect(UNTRUSTED_SCHEMA.tagNames).toContain(tag);
    for (const tag of [
      "picture",
      "source",
      "video",
      "audio",
      "iframe",
      "object",
      "embed",
      "link",
      "style",
      "script",
      "form",
      "button",
      "svg",
      "math",
    ]) {
      expect(UNTRUSTED_SCHEMA.tagNames).not.toContain(tag);
    }
    expect(UNTRUSTED_SCHEMA.attributes.img).toEqual(["alt"]);
    expect(UNTRUSTED_SCHEMA.attributes.a).toEqual(["href"]);
    expect(Object.keys(UNTRUSTED_SCHEMA.attributes)).not.toContain("*");
  });

  it("leaves chat Markdown as it was", () => {
    const chat = renderToStaticMarkup(
      <Markdown text={"![a](https://example.com/a.png)"} />,
    );
    expect(chat).not.toContain("Image blocked");
  });
});

describe("formulas", () => {
  it("are typeset, in chat and in untrusted text", () => {
    const text = "Energy:\n\n$$\nE = mc^2\n$$";
    for (const untrusted of [false, true]) {
      const html = renderToStaticMarkup(
        <Markdown text={text} untrusted={untrusted} />,
      );
      expect(html).toContain('class="katex');
    }
  });
});

describe("formula delimiters", () => {
  it("typesets \\[ \\] and \\( \\) but not inside code", () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={
          "Sum:\n\n\\[\nG(w)=\\sum_i w_i\n\\]\n\nand \\(x^2\\) here, `\\(raw\\)`."
        }
      />,
    );
    expect(html.match(/class="katex"/g)).toHaveLength(2);
    expect(html).toContain("\\(raw\\)");
  });
});

describe("finished Markdown", () => {
  it("keeps a lone * as written, in a reply and in untrusted text", () => {
    for (const untrusted of [false, true]) {
      const text = renderToStaticMarkup(
        <Markdown
          text={"Pick the *early one.\n\n_Sent from Pim._"}
          untrusted={untrusted}
        />,
      ).replace(/<[^>]*>/g, "");
      expect(text).toContain("Pick the *early one.");
      expect(text.match(/\*/g)).toHaveLength(1);
    }
  });
});

describe("a person's message in their bubble", () => {
  const html = renderToStaticMarkup(
    <Markdown
      bubble
      text={[
        "# Packing",
        "Passport",
        "Charger",
        "",
        "Pick the **cheaper** train, the *early one has too many changes.",
        "",
        "![map](https://example.com/map.png) [the route](https://maps.example.com/)",
      ].join("\n")}
    />,
  );

  it("keeps its line breaks and the Markdown it closes, and leaves a lone * as typed", () => {
    expect(html).toMatch(/Passport<br\/?>\s*Charger/);
    expect(html).toMatch(/font-semibold[^>]*>cheaper</);
    expect(html).not.toContain("**");
    const text = html.replace(/<[^>]*>/g, "");
    expect(text).toContain("the *early one has too many changes.");
    // One `*`, the one typed: nothing added to close it.
    expect(text.match(/\*/g)).toHaveLength(1);
  });

  it("shows headings as bold text, and loads nothing from elsewhere", () => {
    expect(html).not.toMatch(/<h[1-6]/);
    expect(html).toContain('<p class="my-3 font-semibold">Packing</p>');
    expect(elements(html).map((element) => element.tag)).not.toContain("img");
    expect(html).toContain('href="https://maps.example.com/"');
  });
});

describe("an agent's Markdown", () => {
  const own = "/api/images/3f1beb2b-bded-4fda-96cc-1af7192f24b6";
  const html = renderToStaticMarkup(
    <Markdown text={`${HOSTILE}\n\n![kept](${own})`} />,
  );

  it("loads no image but Pim's own", () => {
    const loads = elements(html).flatMap((element) =>
      element.attributes
        .filter(
          (a) =>
            ["src", "srcset", "poster", "data"].includes(a.name) ||
            (a.name === "href" && element.tag !== "a"),
        )
        .map((a) => a.value),
    );
    expect(loads).toContain(own);
    expect(new Set(loads)).toEqual(new Set([own]));
    expect(html).toContain("[tracker]");
  });

  it("shows image files in the workspace, and no other file or address", () => {
    const shown = renderToStaticMarkup(
      <Markdown text="![sheet](/workspace/birds/sheet%20one.png) ![notes](/workspace/notes.md) ![etc](/etc/a.png)" />,
    );
    const srcs = elements(shown).flatMap((element) =>
      element.attributes.filter((a) => a.name === "src").map((a) => a.value),
    );
    expect(srcs).toHaveLength(1);
    const url = new URL(srcs[0] as string, "https://pim.example");
    expect([url.pathname, url.searchParams.get("path")]).toEqual([
      "/api/files/content",
      "/workspace/birds/sheet one.png",
    ]);
    // Untargeted: a workspace image resolves Pim's files, never a guessed Outpost.
    expect(url.searchParams.has("outpost")).toBe(false);
    expect(shown).toContain("[notes]");
    expect(shown).toContain("[etc]");
    // A workspace address that isn't canonical (it leaves its folder, however
    // it's spelled) loads nothing, as the alt text it falls back to says.
    const escaped = renderToStaticMarkup(
      <Markdown text="![one](/workspace/%2e%2e/secret.png) ![two](/workspace/../secret.png) ![three](/workspace/a.png?x=1)" />,
    );
    expect(elements(escaped).some((element) => element.tag === "img")).toBe(
      false,
    );
    expect(escaped).toContain("[one]");
    expect(escaped).toContain("[two]");
    expect(escaped).toContain("[three]");
    expect(escaped).not.toContain("secret.png");
  });

  it("plays video files in the workspace, with controls and never by themselves", () => {
    const html = renderToStaticMarkup(
      <Markdown text="![Demo](/workspace/clips/demo%20one.mp4) ![Etc](/etc/a.mp4) ![Elsewhere](https://evil.example/v.mp4)" />,
    );
    const videos = elements(html).filter((element) => element.tag === "video");
    expect(videos).toHaveLength(1);
    const video = videos[0];
    const names = (video?.attributes ?? []).map((a) => a.name.toLowerCase());
    expect(names).toEqual(expect.arrayContaining(["controls", "preload"]));
    expect(names).not.toContain("autoplay");
    const src = video?.attributes.find((a) => a.name === "src")?.value ?? "";
    const url = new URL(src, "https://pim.example");
    expect([url.pathname, url.searchParams.get("path")]).toEqual([
      "/api/files/content",
      "/workspace/clips/demo one.mp4",
    ]);
    expect(html).toContain("[Etc]");
    expect(html).toContain("[Elsewhere]");
  });

  it("draws cards with Pim's copies of their images, and never the images' own addresses", () => {
    const html = renderToStaticMarkup(
      <ReplyImages
        images={{ "https://shop.example/vest.png": own }}
        streaming={false}
      >
        <Markdown
          text={`Found:\n\n\`\`\`cards\n${JSON.stringify([
            {
              title: "Dog vest",
              url: "https://shop.example/vest",
              image: "https://shop.example/vest.png",
              meta: "Shop · $20",
            },
            { title: "Lead", image: "https://shop.example/lead.png" },
          ])}\n\`\`\``}
        />
      </ReplyImages>,
    );
    const sources = elements(html).flatMap((element) =>
      element.tag === "img"
        ? element.attributes.filter((a) => a.name === "src").map((a) => a.value)
        : [],
    );
    expect(sources).toEqual([own]);
    expect(html).toContain('href="https://shop.example/vest"');
    expect(html).toContain("Shop · $20 · shop.example");
    expect(html).toContain("Lead");
    expect(html).not.toContain("shop.example/lead.png");
    expect(html).not.toContain("```");
  });

  it("draws a gallery image Pim couldn't keep as unavailable, with its caption and source, and a pending one as a placeholder", () => {
    const text = `\`\`\`gallery\n${JSON.stringify([
      {
        image: "https://x.example/a.gif",
        caption: "Row",
        url: "https://x.example/row",
      },
      {
        image: "https://x.example/big.gif",
        caption: "Big row",
        url: "https://x.example/big",
      },
    ])}\n\`\`\``;
    const html = renderToStaticMarkup(
      <ReplyImages
        images={{ "https://x.example/a.gif": own }}
        streaming={false}
      >
        <Markdown text={text} />
      </ReplyImages>,
    );
    expect(html).toContain(`src="${own}"`);
    expect(html).toContain("Image unavailable");
    expect(html).toContain("Big row");
    expect(html).toContain('href="https://x.example/big"');
    expect(html).not.toContain("big.gif");
    const pending = renderToStaticMarkup(
      <ReplyImages images={null} streaming={false}>
        <Markdown text={text} />
      </ReplyImages>,
    );
    expect(pending).not.toContain("Image unavailable");
  });

  it("draws workspace image files in a gallery and in cards, from the empty copies map of a kept reply", () => {
    const compare = "/workspace/Websrc/_raptor6_latest/v6_tex_compare.png";
    const closeups = "/workspace/Websrc/_raptor6_latest/v6_tex_closeups.png";
    const text = `\`\`\`gallery\n${JSON.stringify([
      { image: compare, caption: "Compare" },
      { image: closeups, caption: "Closeups" },
    ])}\n\`\`\`\n\n\`\`\`cards\n${JSON.stringify([
      { title: "Compare card", image: compare },
    ])}\n\`\`\``;
    const html = renderToStaticMarkup(
      <ReplyImages images={{}} streaming={false}>
        <Markdown text={text} />
      </ReplyImages>,
    );
    const sources = elements(html).flatMap((element) =>
      element.tag === "img"
        ? element.attributes.filter((a) => a.name === "src").map((a) => a.value)
        : [],
    );
    const paths = sources.map((src) =>
      new URL(src, "https://pim.example").searchParams.get("path"),
    );
    expect(paths).toEqual([compare, closeups, compare]);
    expect(
      sources.every((src) => src.startsWith("/api/files/content?path=")),
    ).toBe(true);
    expect(html).toContain("Compare");
    expect(html).toContain("Closeups");
    expect(html).not.toContain("Image unavailable");
  });

  it("draws a workspace gallery image while the reply is still arriving, without waiting for copies that never come for it", () => {
    const image = "/workspace/Websrc/_raptor6_latest/v6_tex_compare.png";
    const text = `\`\`\`gallery\n${JSON.stringify([
      { image, caption: "Compare" },
      { image: "https://x.example/a.gif", caption: "Theirs" },
    ])}\n\`\`\`\n\n\`\`\`cards\n${JSON.stringify([
      { title: "Compare card", image },
    ])}\n\`\`\``;
    const html = renderToStaticMarkup(
      <ReplyImages images={null} streaming>
        <Markdown text={text} streaming />
      </ReplyImages>,
    );
    const sources = elements(html).flatMap((element) =>
      element.tag === "img"
        ? element.attributes.filter((a) => a.name === "src").map((a) => a.value)
        : [],
    );
    expect(
      sources.map((src) =>
        new URL(src, "https://pim.example").searchParams.get("path"),
      ),
    ).toEqual([image, image]);
    expect(html).not.toContain("Image unavailable");
    expect(html).not.toContain("x.example");
  });

  it("draws no workspace file that isn't a canonical image path in a gallery or cards, and no address from elsewhere", () => {
    const bad = [
      "/workspace/notes.md",
      "/workspace/drawing.svg",
      "/workspace/%2e%2e/secret.png",
      "/workspace/../secret.png",
      "/workspace/a.png?x=1",
      "/workspace//a.png",
      "/api/images/abc?x=1",
      "https://x.example/a.gif",
    ];
    const text = `\`\`\`gallery\n${JSON.stringify(
      bad.map((image, index) => ({ image, caption: `Bad ${index}` })),
    )}\n\`\`\`\n\n\`\`\`cards\n${JSON.stringify(
      bad.map((image, index) => ({ title: `Bad ${index}`, image })),
    )}\n\`\`\``;
    const html = renderToStaticMarkup(
      <ReplyImages images={{}} streaming={false}>
        <Markdown text={text} />
      </ReplyImages>,
    );
    expect(elements(html).some((element) => element.tag === "img")).toBe(false);
    expect(html).toContain("Image unavailable");
    expect(html).not.toContain("secret.png");
    expect(html).not.toContain("x.example/a.gif");
    expect(html).toContain("Bad 0");
  });

  it("draws the copies Pim wrote into a reply's cards and gallery, and never an address from elsewhere, whether the reply is still arriving or kept", () => {
    const text = `\`\`\`cards\n${JSON.stringify([
      { title: "Kept", image: own },
      { title: "Third party", image: "https://shop.example/lead.png" },
    ])}\n\`\`\`\n\n\`\`\`gallery\n${JSON.stringify([
      { image: own, caption: "Mine" },
      { image: "https://x.example/a.gif", caption: "Theirs" },
    ])}\n\`\`\`\n\n![Own](${own}) ![Elsewhere](https://evil.example/pixel.png)`;
    const sources = (html: string) =>
      elements(html).flatMap((element) =>
        element.tag === "img"
          ? element.attributes
              .filter((a) => a.name === "src")
              .map((a) => a.value)
          : [],
      );
    // Kept: a copy loads where the answer says so; everything else is a placeholder or its alt text.
    const kept = renderToStaticMarkup(
      <ReplyImages images={{}} streaming={false}>
        <Markdown text={text} />
      </ReplyImages>,
    );
    expect(sources(kept)).toEqual([own, own, own]);
    expect(kept).toContain("Image unavailable");
    expect(kept).not.toContain("evil.example");
    expect(kept).not.toContain("x.example/a.gif");
    expect(kept).not.toContain("shop.example/lead.png");
    // Still arriving: the copies are not written yet, so what is there is a placeholder.
    const arriving = renderToStaticMarkup(
      <ReplyImages images={null} streaming>
        <Markdown text={text} streaming />
      </ReplyImages>,
    );
    expect(sources(arriving)).not.toContain("https://x.example/a.gif");
    expect(arriving).not.toContain('evil.example/pixel.png"');
    expect(arriving).not.toContain("Image unavailable");
  });

  it("draws a ```widget block as code with a note where it can't be drawn: no chat to load it for, or a name it doesn't know", () => {
    const text = "```widget\npim.schedule/upcoming\n```";
    const none = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <Markdown text={text} />
      </QueryClientProvider>,
    );
    expect(none).toContain("This widget couldn&#x27;t be drawn:");
    expect(none).toContain("pim.schedule/upcoming");
    // Another person's view of it, a public link's copy, never loads the owner's data.
    expect(
      renderToStaticMarkup(<Markdown text={text} untrusted />),
    ).not.toContain("couldn");
  });

  it("draws a diagram only in a sandboxed frame, and anyone else's as code", () => {
    const text = "```mermaid\nflowchart LR\n  A --> B\n```";
    const found = elements(renderToStaticMarkup(<Markdown text={text} />));
    const frames = found.filter((element) => element.tag === "iframe");
    expect(frames.map((frame) => frame.attributes)).toEqual([
      expect.arrayContaining([
        { name: "src", value: "/api/diagram" },
        { name: "sandbox", value: "allow-scripts" },
      ]),
    ]);
    // Nothing draws it in the app's own page.
    expect(found.some((element) => element.tag === "svg")).toBe(false);
    const shared = renderToStaticMarkup(<Markdown text={text} untrusted />);
    expect(shared).not.toContain("<iframe");
    expect(shared).toContain("flowchart LR");
  });
});

describe("a note's drawings", () => {
  const drawing =
    '<svg viewBox="0 0 10 10"><circle r="4" cx="5" cy="5"/></svg>';
  const text = [
    HOSTILE,
    "",
    "```mermaid\nflowchart LR\n  A --> B\n```",
    "",
    `\`\`\`svg\n${drawing}\n\`\`\``,
    "",
    '```svg\n<img src="https://evil.example/x.png" onerror="alert(1)">\n```',
  ].join("\n");
  const found = elements(
    renderToStaticMarkup(<Markdown text={text} untrusted drawings />),
  );
  const attribute = (element: (typeof found)[number], name: string) =>
    element.attributes.find((a) => a.name === name)?.value;

  it("draws a diagram in a sandboxed frame and a drawing as an image of itself, and nothing else", () => {
    const frames = found.filter((element) => element.tag === "iframe");
    expect(
      frames.map((frame) => [
        attribute(frame, "src"),
        attribute(frame, "sandbox"),
      ]),
    ).toEqual([["/api/diagram", "allow-scripts"]]);
    // The one image is the drawing, with its namespace, from its own source: it loads nothing.
    const images = found.filter((element) => element.tag === "img");
    expect(images.map((image) => attribute(image, "src"))).toEqual([
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(drawing.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"'))}`,
    ]);
  });

  it("shows a block that isn't an <svg> element as code", () => {
    expect(
      found.some((element) =>
        element.attributes.some((a) => a.value.includes("evil.example/x.png")),
      ),
    ).toBe(false);
  });
});

describe("chats an agent names", () => {
  const chat = "7af6a6ec-9d58-489a-b2be-512eda1cb34b";
  // An artifact's id, say: no chat of the person's.
  const other = "0b5e8f9c-1d2e-4f3a-8b7c-6d5e4f3a2b1c";
  // A task's chat, with an agent that is not one of the person's.
  const task = "3c1d9e52-0a77-4b0e-9d41-52c7f0b5a6e8";

  async function render(
    text: string,
    path = "/",
    streaming = false,
    bubble = false,
  ) {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionsQuery().queryKey, [
      {
        id: chat,
        title: "Autumn trip",
        busy: false,
        createdAt: 0,
        updatedAt: 0,
        visit: null,
        agent: { id: "p_scout", name: "Scout" },
      },
      {
        id: task,
        title: "Fetch the prices",
        busy: false,
        createdAt: 0,
        updatedAt: 0,
        visit: null,
        agent: { id: "temporary", name: "Runner", temporary: true },
      },
    ] as never);
    queryClient.setQueryData(agentsQuery().queryKey, [
      { id: "p_coach", name: "Coach", role: "Trainer" },
      { id: "p_trip", name: "Trip planner", role: "Travel" },
      { id: "p_a", name: "Twin", role: "First" },
      { id: "p_b", name: "Twin", role: "Second" },
    ] as never);
    const root = createRootRoute({
      component: () => (
        <>
          <Markdown text={text} streaming={streaming} bubble={bubble} />
          <Outlet />
        </>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/chat/$sessionId" }),
        createRoute({ getParentRoute: () => root, path: "/agents/$agentId" }),
      ]),
      history: createMemoryHistory({ initialEntries: [path] }),
    });
    await router.load();
    return renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  it("opens workspace links in the file viewer, including sandbox addresses in older replies and files a person attached", async () => {
    const text = [
      "[Tailored Rx Resume JSON](sandbox:/workspace/Anibal-Angulo-STLabs-Agent-Evaluation.json)",
      "[Changes and follow-up notes](sandbox:/workspace/Anibal-Angulo-STLabs-Tailoring-Notes.md)",
      "[Report](/workspace/reports/notes%20%23%201.md)",
      "[my cv (2).pdf](</workspace/uploads/my cv (2).pdf>)",
    ].join("\n\n");
    for (const [streaming, bubble] of [
      [false, false],
      [true, false],
      [false, true],
    ]) {
      const html = await render(text, "/", streaming, bubble);
      const hrefs = elements(html).flatMap((element) =>
        element.attributes.filter((a) => a.name === "href").map((a) => a.value),
      );
      expect(
        hrefs.map((href) => {
          const url = new URL(href, "https://pim.example");
          return [url.pathname, url.searchParams.get("path")];
        }),
      ).toEqual([
        ["/files", "/workspace/Anibal-Angulo-STLabs-Agent-Evaluation.json"],
        ["/files", "/workspace/Anibal-Angulo-STLabs-Tailoring-Notes.md"],
        ["/files", "/workspace/reports/notes # 1.md"],
        ["/files", "/workspace/uploads/my cv (2).pdf"],
      ]);
      expect(html).not.toContain("[blocked]");
    }
    // Stored Markdown remains untrusted, and unrelated sandbox paths aren't file links.
    expect(
      renderToStaticMarkup(<Markdown text={text} untrusted />),
    ).not.toContain('href="/files');
    expect(
      renderToStaticMarkup(<Markdown text="[Other](sandbox:/etc/passwd)" />),
    ).not.toContain('href="/files');
  });

  it("shows a mentioned agent as a chip that opens it, longest name first", async () => {
    const mentions = (html: string) =>
      [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map(
        ([, href, text]) => [href, String(text).replace(/<[^>]+>/g, "")],
      );
    for (const bubble of [false, true]) {
      const html = await render(
        "@Coach and @trip planner, @Twin, @Travel, @Nobody, ada@example.com",
        "/",
        false,
        bubble,
      );
      // Each opens New chat with its agent.
      const chats = mentions(html).flatMap(([href, text]) => {
        const search = new URL(
          (href ?? "").replaceAll("&amp;", "&"),
          "https://pim.example",
        ).searchParams;
        return search.get("dialog") === "new-chat"
          ? [[search.get("agent"), text]]
          : [];
      });
      expect(chats).toEqual([
        ["p_coach", "@Coach"],
        ["p_trip", "@trip planner"],
        ["p_trip", "@Travel"],
      ]);
      expect(html).toContain("@Twin, ");
    }
  });

  it("opens a link to a tmux session of the computer's terminal in the Computer dialog, over the page it is on", async () => {
    const hrefs = (html: string) =>
      [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map(
        ([, href, text]) => [
          decodeURIComponent((href ?? "").replaceAll("&amp;", "&")),
          String(text).replace(/<[^>]+>/g, ""),
        ],
      );
    const text = [
      "[the build](/?dialog=computer&terminal=1&session=build&pane=%252)",
      "[logs](/chat/abc?dialog=computer&terminal=1&session=logs)",
      "[not a session](/?dialog=computer&terminal=1&session=a%20b)",
    ].join("\n\n");
    for (const bubble of [false, true]) {
      const [first, second] = hrefs(await render(text, "/", false, bubble));
      // Where the person already is: the link adds the terminal to this page's address instead of leaving it.
      expect(first).toEqual([
        "/?dialog=computer&terminal=1&session=build&pane=%2",
        "the build",
      ]);
      expect(second).toEqual([
        "/?dialog=computer&terminal=1&session=logs",
        "logs",
      ]);
    }
  });

  it("links a chat by its id, bare, in backticks or as its address, and shows its title", async () => {
    const links = (html: string) =>
      [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map(
        ([, href, text]) => [href, String(text).replace(/<[^>]+>/g, "")],
      );
    const html = await render(
      `Asked Scout in chat ${chat}, also \`${chat}\` and /chat/${chat}. See [the plan](/chat/${chat}) and artifact ${other}.`,
    );
    expect(links(html)).toEqual([
      [`/chat/${chat}`, "Autumn trip"],
      [`/chat/${chat}`, "Autumn trip"],
      [`/chat/${chat}`, "Autumn trip"],
      [`/chat/${chat}`, "the plan"],
    ]);
    // An id that isn't a chat stays as it was written.
    expect(html).toContain(`artifact ${other}.`);
    // Also while the message streams in, with its words in spans of their own.
    const streamed = await render(`chat ${chat} and /chat/${chat}`, "/", true);
    expect(streamed).toContain("data-sd-animate");
    expect(links(streamed)).toEqual([
      [`/chat/${chat}`, "Autumn trip"],
      [`/chat/${chat}`, "Autumn trip"],
    ]);

    // A person's own message names chats the same way, and still links nowhere else in the app.
    const typed = await render(
      `Like in ${chat}, see [export](/api/account/export)`,
      "/",
      false,
      true,
    );
    expect(links(typed)).toEqual([[`/chat/${chat}`, "Autumn trip"]]);
  });

  it("shows a task's chat with a neutral tile for its temporary agent, which is no agent of the person's", async () => {
    const html = await render(`See ${task}.`);
    expect(html).toContain('aria-label="Temporary agent"');
    expect(html).toContain("Fetch the prices");
    expect(html).not.toContain("/api/agents/");
  });

  it("opens an artifact an agent links to beside the chat, in this window, even by an address it made up", async () => {
    const links = (html: string) =>
      [...html.matchAll(/<a [^>]*>[\s\S]*?<\/a>/g)].map(([tag]) => [
        /href="([^"]*)"/.exec(tag)?.[1]?.replaceAll("&amp;", "&"),
        tag.includes('target="_blank"'),
      ]);
    const text = `See [the plan](/artifacts/${other}), [version 2](/artifacts/${other}?v=2), [it](artifact://${other}) and [elsewhere](https://other.example/artifacts/${other}).`;
    expect(links(await render(text, `/chat/${chat}`))).toEqual([
      [`/chat/${chat}?artifact=${other}`, false],
      [`/chat/${chat}?artifact=${other}&v=2`, false],
      [`/chat/${chat}?artifact=${other}`, false],
      [`https://other.example/artifacts/${other}`, true],
    ]);
    // Outside a chat, on the artifact's own page.
    expect(links(await render(text))[0]).toEqual([
      `/artifacts/${other}`,
      false,
    ]);
  });

  it("opens a computer app an agent links to beside the chat, on its document, and on its own page outside a chat", async () => {
    const links = (html: string) =>
      [...html.matchAll(/<a [^>]*>[\s\S]*?<\/a>/g)].map(([tag]) => [
        /href="([^"]*)"/.exec(tag)?.[1]?.replaceAll("&amp;", "&"),
        tag.includes('target="_blank"'),
      ]);
    const document = encodeURIComponent("/workspace/notes/a b.md");
    const text = `Open [Notes](/computer-apps/app-1), [the plan](/computer-apps/app-1?document=${document}) or [elsewhere](https://other.example/computer-apps/app-1).`;
    expect(links(await render(text, `/chat/${chat}`))).toEqual([
      [`/chat/${chat}?app=%2Fcomputer-apps%2Fapp-1`, false],
      [
        `/chat/${chat}?app=%2Fcomputer-apps%2Fapp-1%3Fdocument%3D${encodeURIComponent(document)}`,
        false,
      ],
      ["https://other.example/computer-apps/app-1", true],
    ]);
    expect(links(await render(text)).slice(0, 2)).toEqual([
      ["/computer-apps/app-1", false],
      ["/computer-apps/app-1?document=%2Fworkspace%2Fnotes%2Fa+b.md", false],
    ]);
  });

  it("opens file links beside the chat, but leaves external links and explicit downloads alone", async () => {
    const links = (html: string) =>
      [...html.matchAll(/<a [^>]*>[\s\S]*?<\/a>/g)].map(([tag]) => [
        /href="([^"]*)"/.exec(tag)?.[1]?.replaceAll("&amp;", "&"),
        tag.includes('target="_blank"'),
      ]);
    const text = [
      "[notes](/files?path=%2Fworkspace%2Ftrip%20notes.md)",
      "[code](/api/files/content?path=/workspace/route.py)",
      "[external](https://other.example/files?path=/workspace/trip.md)",
      "[download](/api/files/content?path=/workspace/trip.md&download)",
      "[outside](/files?path=/etc/passwd)",
    ].join(" ");
    expect(links(await render(text, `/chat/${chat}`))).toEqual([
      [`/chat/${chat}?file=%2Fworkspace%2Ftrip+notes.md`, false],
      [`/chat/${chat}?file=%2Fworkspace%2Froute.py`, false],
      ["https://other.example/files?path=/workspace/trip.md", true],
      ["/api/files/content?path=/workspace/trip.md&download", true],
      ["/files?path=/etc/passwd", true],
    ]);
    expect(links(await render(text))[0]).toEqual([
      "/files?path=%2Fworkspace%2Ftrip+notes.md",
      false,
    ]);
  });
});

describe("videos an agent shows", () => {
  const fence = (items: unknown) =>
    `Watch:\n\n\`\`\`videos\n${typeof items === "string" ? items : JSON.stringify(items)}\n\`\`\``;

  it("draws a poster and the original link, and loads nothing from the provider", () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={fence([
          { url: "https://youtu.be/dQw4w9WgXcQ", title: "Squat form" },
        ])}
      />,
    );
    expect(html).toContain("Play video: Squat form");
    expect(html).toContain("may collect data");
    expect(html).toContain(
      'href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"',
    );
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("youtube-nocookie");
    expect(html).not.toContain("<img");
  });

  it("builds the player's address from the id alone, with a fixed host", () => {
    expect(embedAddress("dQw4w9WgXcQ")).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&playsinline=1",
    );
  });

  it("recognises watch, youtu.be and shorts addresses, and nothing else", () => {
    const id = "dQw4w9WgXcQ";
    for (const ok of [
      `https://www.youtube.com/watch?v=${id}`,
      `https://m.youtube.com/watch?v=${id}&feature=x`,
      `https://youtube.com/shorts/${id}`,
      `https://youtu.be/${id}?t=3`,
    ]) {
      expect(youtubeId(ok), ok).toBe(id);
    }
    for (const bad of [
      `https://youtube.com.evil.test/watch?v=${id}`,
      `https://evil.test/watch?v=${id}`,
      `https://www.youtube.com/embed/${id}`,
      `https://www.youtube.com/watch?v=${id}x`,
      `https://www.youtube.com/watch?v=short`,
      `https://www.youtube.com/watch?v="><script>`,
      `https://www.youtube.com/watch?v=${id}%22onload`,
      `https://user:pw@www.youtube.com/watch?v=${id}`,
      `https://www.youtube.com:8443/watch?v=${id}`,
      `https://youtu.be/${id}/extra`,
      `javascript:alert(1)//youtu.be/${id}`,
      "not a url",
    ]) {
      expect(youtubeId(bad), bad).toBeNull();
    }
  });

  it("draws a video file on the web as a poster, and loads nothing from its site", () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={fence([
          { url: "https://cdn.example/clips/Squat.MP4?x=1", title: "Squat" },
        ])}
      />,
    );
    expect(html).toContain("Play video: Squat");
    expect(html).toContain("cdn.example, which can see your address");
    expect(html).toContain('href="https://cdn.example/clips/Squat.MP4?x=1"');
    expect(html).not.toContain("<video");
    expect(html).not.toContain("<iframe");
  });

  it("recognises https addresses of video files, and nothing else", () => {
    for (const ok of [
      "https://cdn.example/a.mp4",
      "https://cdn.example/a/b.webm?token=1",
      "https://cdn.example/a.MOV",
      "https://cdn.example:8443/a.m4v",
    ]) {
      expect(videoFileAddress(ok), ok).not.toBeNull();
    }
    for (const bad of [
      "http://cdn.example/a.mp4",
      "https://cdn.example/a.mp4/more",
      "https://cdn.example/?f=a.mp4",
      "https://cdn.example/a.png#.mp4",
      "https://user:pw@cdn.example/a.mp4",
      "javascript:alert(1)//a.mp4",
      "/workspace/a.mp4",
      "not a url",
    ]) {
      expect(videoFileAddress(bad), bad).toBeNull();
    }
  });

  it("leaves out hostile items, shows the rest, and shows code when none are valid", () => {
    const mixed = renderToStaticMarkup(
      <Markdown
        text={fence([
          { url: "https://evil.test/watch?v=dQw4w9WgXcQ", title: "Bad" },
          { url: "https://youtu.be/dQw4w9WgXcQ", title: "Good <b>x</b>" },
        ])}
      />,
    );
    expect(mixed).not.toContain("Bad");
    expect(mixed).toContain("Good &lt;b&gt;x&lt;/b&gt;");
    const none = renderToStaticMarkup(
      <Markdown text={fence([{ url: "https://evil.test/x" }])} />,
    );
    expect(none).not.toContain("Play video");
    expect(none).toContain("evil.test");
  });

  it("shows a placeholder, not code, while a block streams, and whole items as they arrive", () => {
    const streamed = (source: string) =>
      renderToStaticMarkup(
        <ReplyImages images={null} streaming>
          <Markdown text={`\`\`\`videos\n${source}`} />
        </ReplyImages>,
      );
    expect(streamed('[{"url": "https://youtu.be/dQw4')).not.toContain(
      "youtu.be",
    );
    expect(streamed('[{"url": "https://youtu.be/dQw4')).toContain(
      "animate-pulse",
    );
    expect(
      streamed('[{"url": "https://youtu.be/dQw4w9WgXcQ"}, {"url": "ht'),
    ).toContain("Play video");
  });

  it("is code in a shared chat", () => {
    const html = renderToStaticMarkup(
      <Markdown
        untrusted
        text={fence([{ url: "https://youtu.be/dQw4w9WgXcQ" }])}
      />,
    );
    expect(html).not.toContain("Play video");
    expect(html).toContain("youtu.be");
  });
});

describe("mentions of the person", () => {
  it("finds @ and a name as a word of its own, in any case, and not inside an address or a longer name", () => {
    expect(mentionsUser("Which flight, @Ada?", ["ada"])).toBe(true);
    expect(mentionsUser("@ada: which flight?", ["Ada"])).toBe(true);
    expect(mentionsUser("Mail ada@example.com", ["ada"])).toBe(false);
    expect(mentionsUser("Ask @adam", ["ada"])).toBe(false);
    expect(mentionsUser("Ada, which flight?", ["ada"])).toBe(false);
    // Any of their names counts, including one of several words.
    expect(mentionsUser("Which flight, @Anita?", ["ana", "Anita"])).toBe(true);
    expect(
      mentionsUser("Which flight, @Ada Lovelace?", ["ada", "Ada Lovelace"]),
    ).toBe(true);
  });
});

describe("the names an agent can mention the person by", () => {
  it("are their username, the name they gave when they joined, and their profile's name", () => {
    const client = new QueryClient();
    client.setQueryData(profileQuery().queryKey, {
      username: "ada",
      displayName: "Ada Lovelace",
      bio: null,
    });
    client.setQueryData(settingsQuery().queryKey, {
      timeZone: "UTC",
      approvalPolicy: "explicit",
      deviceAlerts: "important",
      defaultAgentId: "p_ada",
      yourName: "Annie",
      approvalTimeoutSeconds: null,
    });
    function Names() {
      return <>{useUserNames().join("|")}</>;
    }
    expect(
      renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <Names />
        </QueryClientProvider>,
      ),
    ).toBe("ada|Annie|Ada Lovelace");
  });
});

describe("untrusted Markdown that may show Pim's own images", () => {
  const own = "/api/images/3f1beb2b-bded-4fda-96cc-1af7192f24b6";
  const shown = (text: string) =>
    renderToStaticMarkup(<Markdown text={text} untrusted ownImages />);
  const srcs = (html: string) =>
    elements(html).flatMap((element) =>
      element.attributes.filter((a) => a.name === "src").map((a) => a.value),
    );

  it("shows a kept image and nothing else that loads", () => {
    const html = shown(`${HOSTILE}\n\n![Light](${own})`);
    expect(srcs(html)).toEqual([own]);
    expect(html).not.toContain("Image blocked: Light");
    expect(html).toContain("[Image blocked: tracker]");
    expect(elements(html).map((element) => element.tag)).not.toContain(
      "picture",
    );
  });

  it("blocks every other address, API path and data URL", () => {
    const html = shown(
      [
        "![a](https://evil.example/pixel.png)",
        "![b](//evil.example/p.png)",
        "![c](/api/export)",
        "![d](/api/images/x/../../export)",
        "![e](/api/images/abc?x=1)",
        "![f](data:image/png;base64,AAAA)",
        '<img src="/api/images/abc">',
      ].join("\n\n"),
    );
    expect(srcs(html)).toEqual([]);
  });

  it("shows a coding thread's copy of an attachment, and no other path of the API", () => {
    const attachment =
      "/api/coding/bd5b2da5-c48f-42d4-3c96-bc506960f7f3/attachments/9d4c2c0bfd4b7be280d06c1e2b73dbbc";
    const html = shown(
      `![Clip](${attachment})\n\n![x](${attachment}/../../export)\n\n![y](${attachment}?x=1)\n\n![z](/api/coding/threads/abc)`,
    );
    expect(srcs(html)).toEqual([attachment]);
  });

  it("shows a kept video with controls, never playing by itself", () => {
    const html = shown(
      `![Wave](${own}.mp4)\n\n![Clip](${own}.webm)\n\n![Light](${own})`,
    );
    const found = elements(html);
    const videos = found.filter((element) => element.tag === "video");
    expect(
      videos.map((v) => v.attributes.find((a) => a.name === "src")?.value),
    ).toEqual([`${own}.mp4`, `${own}.webm`]);
    for (const video of videos) {
      const names = video.attributes.map((a) => a.name.toLowerCase());
      expect(names).toEqual(
        expect.arrayContaining(["controls", "playsinline", "preload"]),
      );
      expect(names).not.toContain("autoplay");
    }
    expect(found.filter((element) => element.tag === "img")).toHaveLength(1);
    expect(html).not.toContain("Image blocked");
  });

  it("blocks every other video address and raw video HTML", () => {
    const html = shown(
      [
        '<video poster="https://evil.example/poster.png" src="https://evil.example/v.mp4"><source src="https://evil.example/v.mp4"></video>',
        "![v](https://evil.example/v.mp4)",
        "![v](https://ampcode.com/user-content/attachments/x.mp4)",
        "![v](//evil.example/v.mp4)",
        "![v](data:video/mp4;base64,AAAA)",
        "![v](/api/images/abc.svg)",
        `![v](${own}.mp4?x=1)`,
        "![v](/workspace/clip.mp4)",
      ].join("\n\n"),
    );
    expect(srcs(html)).toEqual([]);
    expect(elements(html).map((element) => element.tag)).not.toContain("video");
  });

  it("stays strict without the opt-in", () => {
    expect(
      srcs(
        renderToStaticMarkup(<Markdown text={`![v](${own}.mp4)`} untrusted />),
      ),
    ).toEqual([]);
    const html = renderToStaticMarkup(
      <Markdown text={`![Light](${own})`} untrusted />,
    );
    expect(srcs(html)).toEqual([]);
  });
});

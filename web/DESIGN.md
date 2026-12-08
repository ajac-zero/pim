# Design

How Pim's web app should look and feel. Use this file when you build or change UI in `web/`.

Pim should feel like a quiet native messaging app, not an AI dashboard. The window is almost colorless, a solid primary color marks the action to take, and the only other color comes from agents' icons and from signals that mean something. Themes choose colors, fonts and icon style; layout, spacing and shapes stay consistent.

## Principles

- **Quiet surfaces.** Use the theme's background and muted tones for everything structural. Show hierarchy with surface tone and muted text, not borders, shadows, or bold type.
- **Color has meaning.** Color appears only on agent icons and on semantic signals (links, unread, success, diffs, errors). Never use it for decoration.
- **Primary is the action.** Each view has at most one solid primary button. Every other button is a muted pill or a ghost.
- **Content first.** Chrome stays thin: one header line, hairline dividers, and no panel borders inside the window.
- **Generous space.** Rows and messages get room to breathe. When something feels crowded, remove elements before shrinking them.

## Color

Components use the tokens in [`src/styles/app.css`](src/styles/app.css), never raw colors; they follow the shadcn/ui variable names. A theme gives every token a value.

| Token | Use |
| --- | --- |
| `--background` | Chat canvas and modals |
| `--sidebar` | Sidebar, one step off the canvas |
| `--muted` / `--secondary` | Cards in the transcript, search and input fills, selected rows, secondary buttons, chips |
| `--border` | Hairline dividers between panes and between an agent's consecutive messages, outlines on fields, tables and settings cards |
| `--foreground` | Body text and titles |
| `--muted-foreground` | Previews, timestamps, section labels, placeholders, system events |
| `--primary` | Primary buttons, the send button |
| `--primary-foreground` | Text and icons on primary |
| `--bubble` / `--bubble-foreground` | Quiet user message surfaces; the secondary colors unless a theme sets them |
| `--agent-<color>` | An agent's icon and its tinted tile, one per color the API accepts |

Semantic colors, used only for their meaning:

| Token | Use |
| --- | --- |
| `--link` / `--ring` | Inline links, unread dots, toggles that are on, the focus ring |
| `--success` | The "Done" status, additions in diff stats |
| `--destructive` | Errors, deletions in diff stats, inline code text |

### Themes

A theme chooses colors and may choose bundled fonts. Every theme has a light and a dark mode. People pick both in Settings, under General → Appearance, where each theme previews its colors, typography and Slab icons in the current mode.

- **Tokyo Night** (the default): "Night" navy for dark mode and the "Day" palette for light mode, with text darkened for contrast. Its blue is the primary.
- **Pixel:** Tokyo Night's palettes with Pixeloid Sans (regular and bold) for interface text and Pixeloid Mono for code. Other themes keep Allo and system monospace fonts. All themes share Pim's Slab icons.
- **Gronk:** neutral grays, with a near-black primary in light mode that inverts to near-white in dark mode. User bubbles stay near the canvas in both modes.
- **Classics:** Catppuccin (Latte / Mocha), Solarized, Gruvbox (medium), Rosé Pine (Dawn / Main), One (Light / Dark), Everforest (medium), Nord (a light mode built from its Snow Storm palette), Dracula (Alucard / Dracula), and Ayu (Light / Mirage). Each uses the official palette, adjusted only in lightness where a pair missed contrast; each theme's header comment lists its deviations.
- **Gronk:** neutral grays, with a near-black primary in light mode that inverts to near-white in dark mode. User bubbles stay near the canvas in both modes.
- **Moose:** cool grays with black (light) or white (dark) buttons, white cards on a gray canvas in light mode, and softly blue user bubbles.

Parody themes like Gronk and Moose are playful nods to apps that inspired Pim. Give them a spoof name and the inspiration's general palette, never its real name, logo, or other brand assets.

In every theme the sidebar is one step off the canvas, bubbles and fills are one step from the canvas, and body text on the canvas and in bubbles meets WCAG AA contrast (4.5:1). Bubble fills stay within 2:1 contrast of the canvas rather than using the primary action's solid color.

Themes are data (see [docs/extensions.md](../docs/extensions.md#themes)); Pim's own are in [`packages/shared/src/theme-data/`](../packages/shared/src/theme-data/), one file each. To add one, copy a file there, give every token a value in `light` and `dark`, name its Shiki code themes, and list it in that folder's `index.ts`. When Shiki ships only a dark code theme, make the light one by recoloring it: map each of its colors (`web/src/lib/themes.test.ts` checks none is left). Agent colors should take the theme's own hues, and none should match the primary, since "no color" means primary.

## Agent icons

An agent is identified by its own icon: a named symbol drawn in the theme's icon set or an emoji in the agent's color, or an image the person uploaded (see `AgentIcon` in `src/components/agent-icon.tsx`). Show it on a tile tinted with its color wherever it stands for the agent: about 24px in headers and menus, 32–40px in lists and cards. Pim's own mark is the pixel wordmark (`PimMark`). It keeps its own colors in every theme. Emoji, uploaded images and app logos do not change with the icon set.

A temporary agent, which one of your agents spawned for a single task, is not one of your agents and has no look of its own: it shows as a neutral muted tile with a dashed outline and the first letter of its name (`TemporaryAgentIcon`), labelled "Temporary agent", and it links to no settings. Your default agent has no mark on its icon; its page shows a muted "Default" tag by its name, and every other agent's page has a Set as default button.

## Typography

Use the theme's UI and monospace font variables (`--theme-font-ui` and `--theme-font-code`), including in forms, dialogs and notifications. UI text defaults to self-hosted Allo Friendly (ROND 50), with automatic optical sizing, contextual alternates (`calt`), disambiguated characters (`ss02`) and prose arrows (`clig`). Code, keyboard hints, editors and terminals keep the system monospace stack without prose arrows. Use `tabular-nums` for numeric counters and metrics; timestamps, tables and badges get it by default. Allo and Pixel fonts are bundled under the SIL Open Font License and fall back to system fonts for unsupported characters. Keep the scale small:

| Style | Size / weight | Use |
| --- | --- | --- |
| Title | 20px, semibold | Modal and page titles |
| Body | 15px, regular | Messages, row titles, inputs, buttons |
| Meta | 13px, regular, muted | Timestamps, previews, section labels, field labels, system events |
| Code | 14px mono, destructive color on a muted chip | Inline code |

Use only regular and medium weight below title size. Show emphasis with color (foreground vs. muted), not weight. Previews and long titles truncate to one line with an ellipsis.

## Shape and elevation

| Radius | Use |
| --- | --- |
| Full (pill) | Every button, chip, tag, status badge, toggle, the composer's circular buttons |
| ~18px | User message bubbles, cards in the transcript, modals, the composer |
| ~12px | Sidebar selection and buttons in the sidebar's lists (New chat), search field, text inputs, settings cards |
| ~10px | File and plugin icons |

Surfaces inside the window are flat. Only floating layers get elevation: modals, popovers, and menus have a soft, wide shadow, and modals dim the content behind them with a translucent black scrim in every theme.

## Layout

The app has two panes, a sidebar and the content, separated by a hairline divider.

- **Sidebar.** One column of navigation, with no icon rail. Pim's mark (or the deployment's logo) is at its top, with a button that hides the sidebar; hiding it leaves only a button at the top left of the page to bring it back, and ⌘B does both. Below are two sections. **Folders** come first, in a section of their own with a hairline under it: a muted title with a compact + icon button (New folder) and the folders, which scroll on their own when there are many, so scrolling the chats never moves them. Folders nest as a tree: each level indents by 0.75rem, a chevron opens or collapses a folder (the browser remembers the collapsed ones), its count includes the chats of the folders inside it, and its options menu holds New chat in folder, New subfolder, Rename, Move to… (a submenu of the other folders as an indented tree, never itself or a folder inside it) and Delete. **Chats** follow, a muted title with three compact icon buttons at its right, each labelled by its tooltip: Search, which opens a search field with a muted fill under the title (focused, closed and cleared by Escape or its ×) and filters the chats; Notifications, which shows only the chats that need you, an approval waiting first and then those with an unread response, newest first, with the muted fill while it is on, a dot while any chat waits and a quiet line when none does (calls your bots' guests wait on you for show above them); and New chat (⌘⇧O). The chats are under muted dividers by age. A chat an agent started for a task sits under the chat it was started from, as Amp shows threads started by other threads: a muted ↳, its agent's icon with a small tile of the agent that started it at the corner, and its title. The starting chat's row ends with a muted count of those tasks done, such as 2/3, and a chevron that hides or shows them; it moves aside for the row's options button on hover. The selected row or icon gets a muted fill with a 12px radius. A footer sticks to the bottom under a hairline: your initial opens a menu upward (closed by Escape or a click outside) with Agents, Discover and Sharing where there are others on this Pim, Settings, Edit profile and Sign out, and beside it are icon buttons for Connectors, the Shell (while your computer is online) and the Computer (where it has a desktop). They open over the page instead of replacing it, so you never lose your place, and each has the muted fill while its dialog is open. A dot on your initial marks requests waiting in Sharing. Skills, Triggers and installed computer apps are not in the sidebar for now; their addresses still open them.
- **Chat header.** The open chats as folder tabs on a shelf in the sidebar's tone. A tab shows the chat's title, a strip along its top in its agent's color (none for an agent with the default look; fainter until the tab is open or hovered), and a mark when the chat is working or waiting for an approval; the close button takes the mark's place on hover. The open chat's tab is the canvas's tone, with 12px top corners and bottom corners that flare into the shelf, so it runs into the transcript with no line between them. The others are muted text on a faint raised fill, so they read as separate tabs, and the fill strengthens on hover. As in a browser, a chat opened from the sidebar shows in the current tab, in place of its chat; Open in new tab in the chat's menu, or dragging the chat onto the conversation, gives it a tab of its own. While a chat is dragged over the conversation, the conversation fades behind a light wash of the canvas's tone, and a small card in the middle, like a menu, says Open in new tab under its icon. With a single chat open there are no tabs: its agent's icon and title sit on the canvas. At the right end is one Options button, which shows or hides the chat's options box: a rounded panel beside the conversation (above it on narrow screens) that holds the terminal, the activity and the summary. The chat's action icons (Copy conversation as Markdown, Pin, Copy chat ID, Public link, Compact, the context meter and the chat's cost) sit in the header beside the Options button from `sm:` up, and on narrower screens as the box's first row. It is closed whenever a chat opens, so it never covers the conversation. Only a waiting approval shows it, small and alone, with Approve and Deny; a dot on the button marks a waiting approval. On narrow screens there are no tabs.
- **Live browser.** A round app-window button floats above the composer while the chat's browser is open, named by its tooltip. It is the canvas tone with a hairline border and a soft shadow, darkening on hover, and opens the browser over the page as the Computer dialog does: back, forward, reload, the address and a power button above the page, for you to watch the agent or take over with your mouse and keyboard.
- **Shell calls.** Each `shell` call stays in the transcript as a compact `$ command` row with its status and duration. Clicking expands only that call inline, with its command, working directory, live output and exit status. Long output shows its tail with Show full and Copy controls. Running a command opens nothing and adds no floating terminal button. The chat's options/activity menu offers its read-only full-session terminal instead: a dark terminal window in every theme, with colored prompts and output, opening at the most recent output and following new output unless you scroll up.
- **Command palette.** ⌘K (Ctrl+K) opens a modal search over everything you can open or do: New chat and New agent, the sidebar's panels and the dialogs, light, dark and color themes, your agents, your apps, and your chats, which show their agent and a note when they wait for your approval. It is a floating layer like any modal, with a hairline under its search field, key hints in a footer on desktop, rows of 12px radius with a muted fill for the selected one, and muted group labels. ⌘⇧O (Ctrl+Shift+O) opens New chat, ⌘⇧E (Ctrl+Shift+E) shows or hides Agents with the open chat's agent chosen, and ⌘B (Ctrl+B) hides or shows the sidebar from anywhere; the palette lists them with their keys.
- **Transcript.** It has a readable max width (~720px) and wide gutters.
- **New chat.** A modal over whatever page is open, so starting a chat never leaves it: 15% down on desktop, about as wide as the transcript, and on narrow screens a sheet along the bottom with rounded top corners, within reach of the thumb, with a muted New chat title and a bare `×`. It holds the composer, focused, with suggested first messages below the field. Escape, the `×` or a click outside closes it and keeps what was typed. Sending the first message closes it and shows the new chat in the tab of the chat last open, as from the sidebar, rather than adding a tab: a chat gets a tab of its own only by Open in new tab or by being dragged onto the conversation.
- **Home.** `/` opens the most recently active chat. A space with no chats shows an empty page with New chat open over it.

On narrow screens there is no sidebar. A bar along the bottom, in the sidebar's tone with a hairline above it, takes its place: notifications, chats, a centered primary New chat icon button, and More. New chat opens the New chat modal over the page. The chosen icon sits on a muted pill, and a dot marks one with something waiting. Chats and notifications (the chats that need you) fill the screen with the chats list; choosing a row opens it. More opens a bottom sheet with your profile, then Agents, the computer and the shell, then Discover, Connectors, Sharing and Settings. The bar stays on every page, as the sidebar does; in a chat it sits below the composer, under a header line with the agent's icon and the chat's title, and the chats icon is the chosen one.

## Components

### Messages

- **Agent messages** are plain text on the canvas, without a bubble or icon, using the transcript's whole width so tables, code, and long formatted answers have room. A faint hairline separates an agent's consecutive messages.
- **Mentions.** Typing `@` in the composer offers your agents in a small menu above it, filtered by the start of their names; arrows move, Enter or Tab picks one, Escape closes it.
- **User messages** are `--bubble` bubbles with `--bubble-foreground` text, aligned right. Their Markdown renders as in agent messages, except that line breaks stay as typed and headings are bold text. Links, inline code, quotes and tables keep the bubble's text color at full opacity. Inline code and table headers use a wash of the canvas color so their fills do not weaken text contrast.
- **Message times** are small muted text under each message: left-aligned under an agent's, right-aligned under a user's bubble. They fade in and out with the copy button on hover or keyboard focus, keeping their space when hidden. A message from another day shows its date too.
- **Work in progress** shows under the last message as a list of the agent's steps, muted 13px lines that grow as it works, with three pulsing dots below. Each step starts with a 14px mark: a lightbulb for a heading of the agent's reasoning, the connector's own icon for a connector's tool, a symbol for Pim's tools it knows (a magnifier for web search, a globe for web pages), and a wrench for the rest. Once the agent sends a message, the list folds into a muted 13px "Worked for 42s" line with a chevron, left-aligned above the message, that opens to its steps again, with their marks, beside a hairline.
- **Hover actions** (copy, retry) are bare icons beside the message's time and appear only on hover or keyboard focus.
- **Timestamps** ("Today 10:01 AM") and **system events** ("Approved: rename the agent", "Scheduled check-in") are centered muted text, never bubbles. A referenced object shows its icon inline and is clickable.

### Cards in the transcript

Rich results render as muted cards with the bubble radius:

- **Approval card:** the action's summary with a status pill on the right, its details as muted rows, then an outline Deny button and a primary Approve button.
- **File card:** a file-type icon tile, the name, the size in muted text, and a download icon. It uses the background fill with a hairline border.

### Composer

The composer is a single rounded field at the bottom of the transcript with a hairline border and no fill change. Attachments sit above the text: an image as a small square preview of itself with a `×` badge at its corner, any other file as a muted pill with an icon in the color of its kind, the name truncated to one line, and a ghost `×`. The text takes its full width below them, with the placeholder "Message <agent name>", and grows up to eight lines before it scrolls. Below it is a row of controls: a muted circular `+` on the left, and on the right, for a model that takes thinking levels, a brain that fills from the bottom like a meter (empty at Off, full at Max) as a ghost icon button with the level as its tooltip, then the model's logo as a ghost icon button, with the model's name as its tooltip, then a primary circular send button, which becomes stop while the agent works. The brain is drawn at the logo's size and `ThinkingMeter` (`src/components/chat/thinking-meter.tsx`) draws it, since a meter keeps its own drawing rules. It opens in place into a level bar (`ThinkingPicker` in `src/components/chat/thinking-picker.tsx`): a muted pill that grows leftward into the row's empty space, so no other control, the model's logo and the send button included, ever moves or gets covered: the bar is only as wide as the free space between the brain and the control before it (the attach buttons, or whatever else the row holds), measured in the row as it is, and its segments shrink from 20px to a 16px slot to fit. The improve-prompt button, which sits right beside the brain, steps out of the row's layout while the bar is open and returns when the bar has shrunk away, so a draft never takes the bar from you. The brain leads the pill's left end and still shows the level; a short segment for each level the model takes follows it (never one for a level it doesn't), filled up to the current level, with the level's name at the right end. The segments fade in one after another over about 200ms, and with reduced motion the bar simply appears. Tapping a segment or dragging across them sets the level on release, and hovering or dragging previews the name. The bar is a slider: Left and Down or Right and Up step, Home and End jump, Enter chooses, Escape closes without choosing. It closes after a choice, on a click outside or after 2.5 seconds unused (a click outside or idle time keeps what the bar shows, Escape does not), and focus goes back to the brain unless the click was elsewhere. Where there is no room for a bar with a 16px slot for each level, because the screen is below the `sm` breakpoint or the row is crowded (a long agent name, an open sidebar, many levels on a tight width), the brain opens a menu of the same levels instead, each with its meter, its name and a check on the current one. With nothing to send and voice input available, the send button shows a sound wave (`AudioLines`) that starts dictation. The logo opens a menu of the models you can choose, under a label saying the choice is for every chat: each with its logo and name, a check on the current one, and a link to Settings → Model for more. Model lists omit provider labels and catalog provider prefixes. The provider picker in Settings shows each service's own logo beside its name. Logos are one color (`ModelLogo` and `ModelProviderLogo` in `src/components/model-logo.tsx`). New composer controls go in that row. Messages sent while the agent works wait in a small muted tray on top of the field, inset from its sides and joined to its top border: one line per message, truncated, with a ghost Steer (to send it into the work after the agent's current step, after which it reads Steering), a pencil that edits it in place, and a `×` that takes it back.

In New chat, the composer's row has whom the chat is with after the attach buttons: a muted pill with the agent's icon, its name and a small chevron. It lists only your other agents with their icons, without a selection indicator. With no other agents, the pill has no chevron and doesn't open. Choosing another updates the composer without starting a chat, keeping unsent text; the first message starts the chat with the selected agent. It starts as the open chat's agent, or your default agent anywhere else.

On touch-first devices, sending dismisses the keyboard, and opening a chat does not focus the input automatically. On desktop, sending keeps the input focused for the next message.

### Buttons

| Variant | Look | Use |
| --- | --- | --- |
| Primary | Primary pill, primary-foreground text | The single main action ("Approve", "Save", "Create") |
| Secondary | Muted pill, foreground text | Other actions ("Add", "Delete", "Use an existing agent") |
| Outline | Background pill, hairline border | Secondary actions next to a primary, split buttons |
| Ghost | Text and icon only, muted | Inline actions ("+ Add another", "View all") |
| Icon | Circular, muted fill or bare | Toolbar and composer actions |

A disabled button keeps its shape and turns muted with muted text. A destructive action uses the secondary style and confirms before acting.

### Forms

- A field has a muted 13px label above it and a 12px radius. Fields have the background fill with a hairline border, except search, which has a muted fill and no border.
- Related settings sit in a bordered settings card with rows inside it. Repeatable rows end with a ghost "+ Add another".
- Toggles are iOS-style switches that turn blue when on, with the label to their right.
- Empty states are a single muted line ("No runs yet", "No chats yet"), with no illustration.

### Chips and tags

- **Filter chips:** outlined pills. The selected chip has a muted fill.
- **Tags** next to a title ("Team", "SEO content"): small muted pills with 13px muted text and an optional leading icon.
- **Status pills:** a colored dot and a label, on a tint of the status color.

### Lists of connectors and templates

Rows with an icon tile, a name, a one-line muted description, and a secondary pill action on the right. Name each section with a muted label.

### Modals

A modal is a centered background surface with an 18px radius, a soft shadow, and the dimming scrim. On narrow screens, large modals (Settings, Connectors, Sharing, Discover) fill the screen, and small ones, such as an agent's settings, rise from the bottom as sheets with rounded top corners. It has a title, muted body copy, and actions at the bottom: the secondary button on the left and the primary on the right. Close with a bare `×` in the top right.

### Sign-in and onboarding

Keep these screens plain: Pim's mark, a title, one muted sentence, the fields, and one primary button.

## Icons

Import utility icons from `src/components/icons/`, not directly from an icon library. All themes use Pim's Slab icons: rounded 1.85-unit outlines with a 1.55-unit straight-down depth that disappears when a button is pressed. Use icons at 16–20px, in muted or foreground color. Icons support labels and default to being decorative next to text. Brand logos keep their own drawings. See [`ICONS.md`](../ICONS.md) for the source geometry, generation pipeline and visual verification rules.

## Motion

Motion is quick and subtle: 150–200ms ease-out fades and small rises for new messages, popovers, and modals. Avoid bouncing, sliding panels, and looping animation except progress indicators and the gentle pulse of unread reply dots in Inbox. Respect `prefers-reduced-motion`.

## Writing

UI text is short and plain. Write labels in sentence case ("Add connector", "Mark all as read"). Agents speak in first person and report results tersely. System events read as past-tense facts ("Approved the rename").

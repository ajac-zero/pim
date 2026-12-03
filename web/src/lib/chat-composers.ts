/*
 * The message boxes of the chats on screen, by chat, for what a computer app
 * puts in the chat it is open beside (`pim.chat.compose`): the box takes it as
 * a draft for the person to review and send.
 */

/** What an app adds to a draft: its title, a text, and attachments as base64, once Pim has checked them. */
export type AppDraft = {
  from: string;
  text: string;
  attachments: { name: string; mime: string; data: string }[];
};

/** Why a message box can't take a draft, with the code an app is told. */
export class ComposeError extends Error {
  constructor(
    readonly code: "unavailable" | "refused",
    message: string,
  ) {
    super(message);
  }
}

const composers = new Map<string, (draft: AppDraft) => void>();

export const chatComposers = {
  /** Makes `add` the box of `chat`, until the returned function is called. */
  register(chat: string, add: (draft: AppDraft) => void) {
    composers.set(chat, add);
    return () => {
      if (composers.get(chat) === add) composers.delete(chat);
    };
  },
  /** Adds the draft to the chat's box, or throws a `ComposeError` saying why it can't. */
  add(chat: string, draft: AppDraft) {
    const add = composers.get(chat);
    if (!add)
      throw new ComposeError(
        "unavailable",
        "The chat's message box isn't open",
      );
    add(draft);
  },
};

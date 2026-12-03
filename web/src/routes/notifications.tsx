import { createFileRoute, redirect } from "@tanstack/react-router";

/** Notifications are a filter of the sidebar's chats now; the old address turns it on, beside the home page. */
export const Route = createFileRoute("/notifications")({
  beforeLoad: () => {
    throw redirect({
      to: "/",
      search: { panel: "notifications" },
      replace: true,
    });
  },
});

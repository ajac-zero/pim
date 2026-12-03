import { createFileRoute, redirect } from "@tanstack/react-router";

/** Skills have no list in the sidebar for now; this address goes home, and each skill's own page still opens. */
export const Route = createFileRoute("/skills/")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});

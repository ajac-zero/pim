import { createFileRoute, redirect } from "@tanstack/react-router";

/** Retired gallery address; direct document links still resolve separately. */
export const Route = createFileRoute("/notes")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});

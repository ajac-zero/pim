import { createFileRoute, redirect } from "@tanstack/react-router";

/** Retired gallery address; direct document links still resolve separately. */
export const Route = createFileRoute("/artifacts/")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});

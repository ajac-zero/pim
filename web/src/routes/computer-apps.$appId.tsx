import { createFileRoute } from "@tanstack/react-router";
import { ComputerAppView } from "~/components/computer-app";
export const Route = createFileRoute("/computer-apps/$appId")({
  validateSearch: (s: Record<string, unknown>) => ({
    document: typeof s.document === "string" ? s.document : undefined,
  }),
  component: ComputerAppPage,
});
function ComputerAppPage() {
  const { appId } = Route.useParams();
  const { document } = Route.useSearch();
  return <ComputerAppView appId={appId} document={document} />;
}

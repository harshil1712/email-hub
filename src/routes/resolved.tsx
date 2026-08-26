import { createFileRoute } from "@tanstack/react-router";

import { InboxApp } from "../components/inbox-app";

export const Route = createFileRoute("/resolved")({
  component: () => <InboxApp view="resolved" />,
});

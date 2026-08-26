import { createFileRoute } from "@tanstack/react-router";

import { InboxApp } from "../components/inbox-app";

export const Route = createFileRoute("/")({
  component: () => <InboxApp view="inbox" />,
});

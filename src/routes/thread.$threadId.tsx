import { createFileRoute } from "@tanstack/react-router";

import { InboxApp } from "../components/inbox-app";

export const Route = createFileRoute("/thread/$threadId")({
  component: ThreadRoute,
});

function ThreadRoute() {
  const { threadId } = Route.useParams();
  return <InboxApp selectedThreadId={threadId} />;
}

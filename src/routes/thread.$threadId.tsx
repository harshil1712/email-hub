import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { InboxApp } from "../components/inbox-app";
import type { ThreadView } from "../lib/thread-views";

const threadSearchSchema = z.object({
  view: z.enum(["inbox", "sent", "resolved"]).optional(),
});

export const Route = createFileRoute("/thread/$threadId")({
  component: ThreadRoute,
  validateSearch: (search) => {
    const parsed = threadSearchSchema.safeParse(search);
    return parsed.success ? parsed.data : { view: "inbox" };
  },
});

function ThreadRoute() {
  const { threadId } = Route.useParams();
  const { view } = Route.useSearch();
  return <InboxApp selectedThreadId={threadId} view={(view ?? "inbox") as ThreadView} />;
}

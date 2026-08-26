export type ThreadView = "inbox" | "sent" | "resolved";

export const THREAD_VIEWS: ThreadView[] = ["inbox", "sent", "resolved"];

export function isThreadView(value: string): value is ThreadView {
  return (THREAD_VIEWS as readonly string[]).includes(value);
}

export function viewTitle(view: ThreadView): string {
  switch (view) {
    case "inbox":
      return "Inbox";
    case "sent":
      return "Sent";
    case "resolved":
      return "Resolved";
  }
}

export function viewEmptyTitle(view: ThreadView): string {
  switch (view) {
    case "inbox":
      return "Inbox empty";
    case "sent":
      return "Nothing sent yet";
    case "resolved":
      return "No resolved conversations";
  }
}

export function viewEmptyDescription(view: ThreadView, searching: boolean): string {
  if (searching) {
    switch (view) {
      case "inbox":
        return "No active conversations match this search.";
      case "sent":
        return "No sent messages match this search.";
      case "resolved":
        return "No resolved conversations match this search.";
    }
  }
  switch (view) {
    case "inbox":
      return "Active conversations appear here.";
    case "sent":
      return "Sent messages appear here.";
    case "resolved":
      return "Resolved conversations appear here.";
  }
}

export function viewPath(view: ThreadView): "/" | "/sent" | "/resolved" {
  switch (view) {
    case "inbox":
      return "/";
    case "sent":
      return "/sent";
    case "resolved":
      return "/resolved";
  }
}

/**
 * Returns true when a successful resolve/reopen removes the thread from the
 * current list view and the UI should return to the list.
 *
 * - Resolving removes a thread from Inbox.
 * - Reopening removes a thread from Resolved.
 * - Sent overlaps both statuses, so the detail stays visible.
 */
export function statusChangeRemovesFromView(
  view: ThreadView,
  action: "resolve" | "reopen",
): boolean {
  return (view === "inbox" && action === "resolve") || (view === "resolved" && action === "reopen");
}

import { describe, expect, it } from "vitest";

import {
  isThreadView,
  statusChangeRemovesFromView,
  viewEmptyDescription,
  viewEmptyTitle,
  viewPath,
  viewTitle,
} from "./thread-views";

describe("thread-views", () => {
  it("recognizes valid view values", () => {
    expect(isThreadView("inbox")).toBe(true);
    expect(isThreadView("sent")).toBe(true);
    expect(isThreadView("resolved")).toBe(true);
    expect(isThreadView("drafts")).toBe(false);
    expect(isThreadView("")).toBe(false);
  });

  it("titles each view", () => {
    expect(viewTitle("inbox")).toBe("Inbox");
    expect(viewTitle("sent")).toBe("Sent");
    expect(viewTitle("resolved")).toBe("Resolved");
  });

  it("returns list paths for each view", () => {
    expect(viewPath("inbox")).toBe("/");
    expect(viewPath("sent")).toBe("/sent");
    expect(viewPath("resolved")).toBe("/resolved");
  });

  it("adapts empty copy by view and search state", () => {
    expect(viewEmptyTitle("inbox")).toContain("Inbox");
    expect(viewEmptyDescription("sent", false)).toContain("Sent messages");
    expect(viewEmptyDescription("resolved", true)).toContain("search");
  });

  it("knows when a status change removes the thread from the current view", () => {
    expect(statusChangeRemovesFromView("inbox", "resolve")).toBe(true);
    expect(statusChangeRemovesFromView("resolved", "reopen")).toBe(true);
    expect(statusChangeRemovesFromView("sent", "resolve")).toBe(false);
    expect(statusChangeRemovesFromView("sent", "reopen")).toBe(false);
    expect(statusChangeRemovesFromView("inbox", "reopen")).toBe(false);
    expect(statusChangeRemovesFromView("resolved", "resolve")).toBe(false);
  });
});

import { Badge, Button, Empty, Input, InputArea } from "@cloudflare/kumo";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CaretDownIcon,
  CheckIcon,
  CirclesThreePlusIcon,
  DownloadSimpleIcon,
  EnvelopeSimpleIcon,
  EyeIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  PaperclipIcon,
  PaperPlaneTiltIcon,
  PlusIcon,
  SparkleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import type { AttachmentHandle, AttachmentView, ComposeInput, ComposeResult, DeliveryStatusResponse, DraftResponse, MailboxSummary, MessageView, ProductDomainSummary, ReplyInput, SearchResponse, SearchResult, SendIntentResult, ThreadDetail, ThreadSummary } from "../lib/api";
import { AttachmentComposer, attachmentTotalBytes, formatBytes, selectAttachmentsForUpload, type PendingAttachment } from "./attachment-composer";
import { DeliveryBadge, DeliveryBreakdown } from "./delivery-status";
import { SafeHtmlFrame } from "./safe-html-frame";
import { ThemeSwitcher } from "./theme-switcher";

interface InboxAppProps {
  selectedThreadId?: string;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(body.error || "Request failed");
  return body;
}

function relativeTime(value: string): string {
  const seconds = Math.max(1, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function initials(name: string | null, address: string): string {
  const source = name || address.split("@")[0];
  return source
    .split(/[\s._-]+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

/** True when a MIME type is in the safe inline preview allowlist. */
function canPreview(mimeType: string): boolean {
  const normalized = mimeType.toLowerCase();
  return ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(normalized) || normalized === "application/pdf";
}

/** Short label for an extraction-error category (safe to display). */
function extractionErrorLabel(category: string): string {
  switch (category) {
    case "too_large":
      return "Too large to store";
    case "count_exceeded":
      return "Attachment not stored";
    case "total_exceeded":
      return "Attachment not stored";
    case "non_binary":
      return "Attachment unavailable";
    default:
      return "Attachment unavailable";
  }
}

/** Helper for a per-message content-type icon class (avoids import churn). */
function isImageType(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith("image/");
}

export function InboxApp({ selectedThreadId }: InboxAppProps) {
  const navigate = useNavigate();
  const [productDomains, setProductDomains] = useState<ProductDomainSummary[]>([]);
  const [mailboxes, setMailboxes] = useState<MailboxSummary[]>([]);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [fullBodyAvailable, setFullBodyAvailable] = useState(true);
  const [searching, setSearching] = useState(false);
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [deliveries, setDeliveries] = useState<DeliveryStatusResponse | null>(null);
  const [deliveryError, setDeliveryError] = useState(false);
  const [productDomain, setProductDomain] = useState("all");
  const [query, setQuery] = useState("");
  const [reply, setReply] = useState("");
  const [loading, setLoading] = useState(true);
  const [drafting, setDrafting] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const replyKey = useRef<string | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [preview, setPreview] = useState<{ url: string; name: string | null; mimeType: string } | null>(null);
  const [htmlBodies, setHtmlBodies] = useState<Record<string, string>>({});
  const [loadedHtmlKinds, setLoadedHtmlKinds] = useState<Record<string, "approved_outbound" | "sanitized_inbound">>({});
  const [renderedHtml, setRenderedHtml] = useState<Record<string, boolean>>({});
  const [expandedMessages, setExpandedMessages] = useState<Record<string, boolean>>({});
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeMailboxId, setComposeMailboxId] = useState("");
  const [composeTo, setComposeTo] = useState("");
  const [composeSubject, setComposeSubject] = useState("");
  const [composeBody, setComposeBody] = useState("");
  const [composeSending, setComposeSending] = useState(false);
  const [composeNotice, setComposeNotice] = useState<string | null>(null);
  const [composeAttachments, setComposeAttachments] = useState<PendingAttachment[]>([]);
  const composeKey = useRef<string | null>(null);
  const [replyAttachments, setReplyAttachments] = useState<PendingAttachment[]>([]);

  useEffect(() => {
    let active = true;
    Promise.all([
      api<ProductDomainSummary[]>("/api/product-domains"),
      api<ThreadSummary[]>(`/api/threads${productDomain === "all" ? "" : `?productDomain=${productDomain}`}`),
      api<MailboxSummary[]>("/api/mailboxes"),
    ])
      .then(([productRows, threadRows, mailboxRows]) => {
        if (!active) return;
        setProductDomains(productRows);
        setThreads(threadRows);
        setMailboxes(mailboxRows);
        setComposeMailboxId((current) => mailboxRows.some((mailbox) => mailbox.id === current) ? current : mailboxRows[0]?.id || "");
        setLoading(false);
      })
      .catch((error: Error) => {
        if (!active) return;
        setNotice(error.message);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [productDomain]);

  // Debounced server-side search. Clearing the query restores the normal
  // Product/Domain inbox list; a non-empty query searches D1 metadata (and, when
  // configured, full body) instead of filtering only the loaded page.
  useEffect(() => {
    const trimmed = query.trim();
    if (searchTimer.current) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    if (!trimmed) {
      setSearchResults([]);
      setFullBodyAvailable(true);
      setSearching(false);
      return;
    }
    setSearching(true);
    searchTimer.current = setTimeout(() => {
      let active = true;
      const params = new URLSearchParams({ q: trimmed, limit: "20" });
      if (productDomain !== "all") params.set("productDomain", productDomain);
      api<SearchResponse>(`/api/search?${params.toString()}`)
        .then((response) => {
          if (!active) return;
          setSearchResults(response.results);
          setFullBodyAvailable(response.fullBodyAvailable);
        })
        .catch((error: Error) => {
          if (!active) return;
          setSearchResults([]);
          setNotice(error.message);
        })
        .finally(() => {
          if (active) setSearching(false);
        });
      return () => {
        active = false;
      };
    }, 300);
    return () => {
      if (searchTimer.current) {
        clearTimeout(searchTimer.current);
        searchTimer.current = null;
      }
    };
  }, [query, productDomain]);

  useEffect(() => {
    if (!selectedThreadId) {
      setDetail(null);
      setDeliveries(null);
      setDeliveryError(false);
      setReplyAttachments([]);
      setHtmlBodies({});
      setLoadedHtmlKinds({});
      setRenderedHtml({});
      return;
    }
    setDetail(null);
    setDeliveries(null);
    setDeliveryError(false);
    setReplyAttachments([]);
    setHtmlBodies({});
    setLoadedHtmlKinds({});
    setRenderedHtml({});
    let active = true;
    api<ThreadDetail>(`/api/threads/${selectedThreadId}`)
      .then((thread) => {
        if (!active) return;
        setDetail(thread);
        setExpandedMessages(
          Object.fromEntries(thread.messages.map((message, index) => [message.id, index === thread.messages.length - 1])),
        );
        // Marking read is a separate command; it must not block display.
        if (thread.unread) {
          void api(`/api/threads/${selectedThreadId}/read`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ read: true }),
          }).catch(() => undefined);
        }
      })
      .catch((error: Error) => {
        if (!active) return;
        setDetail(null);
        setNotice(error.message);
      });
    // Fetched concurrently but independently: a delivery failure must never
    // hide the thread — it only degrades the delivery status surface.
    api<DeliveryStatusResponse>(`/api/threads/${selectedThreadId}/deliveries`)
      .then((deliveryStatus) => {
        if (!active) return;
        setDeliveries(deliveryStatus);
      })
      .catch(() => {
        if (!active) return;
        setDeliveries(null);
        setDeliveryError(true);
      });
    return () => {
      active = false;
    };
  }, [selectedThreadId]);

  const deliveryByMessageId = useMemo(() => {
    const index = new Map<string, DeliveryStatusResponse["messages"][number]>();
    for (const delivery of deliveries?.messages ?? []) index.set(delivery.messageId, delivery);
    return index;
  }, [deliveries]);

  const searchingActive = query.trim().length > 0;
  const visibleThreads = searchingActive
    ? searchResults.map((result) => ({
        id: result.threadId,
        mailboxId: result.mailboxId,
        mailboxName: result.mailboxName,
        mailboxColor: result.mailboxColor,
        subject: result.subject,
        participantName: result.participantName,
        participantAddress: result.participantAddress,
        preview: result.snippet,
        unread: false,
        messageCount: result.messageCount,
        updatedAt: result.updatedAt,
      }))
    : threads;
  const unreadTotal = productDomains.reduce((total, item) => total + item.unreadCount, 0);

  async function createDraft(): Promise<void> {
    if (!detail) return;
    setDrafting(true);
    setNotice(null);
    try {
      const result = await api<DraftResponse>(`/api/threads/${detail.id}/draft`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ basedOnContentRevision: detail.contentRevision }),
      });
      setReply(result.draft);
      replyKey.current = null;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to create draft");
    } finally {
      setDrafting(false);
    }
  }

  function openPreview(attachment: AttachmentView): void {
    if (!detail || !attachment.canDownload) return;
    setPreview({
      url: `/api/threads/${detail.id}/attachments/${attachment.id}/preview`,
      name: attachment.filename,
      mimeType: attachment.mimeType,
    });
  }

  function closePreview(): void {
    setPreview(null);
  }

  /** Loads renderable HTML for a message (approved outbound or sanitized inbound). */
  async function loadMessageHtml(message: MessageView): Promise<void> {
    if (!detail || htmlBodies[message.id] !== undefined) return;
    try {
      const result = await api<{ html: string | null; htmlKind: string | null }>(
        `/api/threads/${detail.id}/messages/${message.id}/html`,
      );
      if (
        result.html &&
        (result.htmlKind === "approved_outbound" || result.htmlKind === "sanitized_inbound")
      ) {
        setHtmlBodies((prev) => ({ ...prev, [message.id]: result.html! }));
        setLoadedHtmlKinds((prev) => ({
          ...prev,
          [message.id]: result.htmlKind as "approved_outbound" | "sanitized_inbound",
        }));
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to load message HTML");
    }
  }

  async function sendReply(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail || !reply.trim()) return;
    setSending(true);
    setNotice(null);
    const idempotencyKey = replyKey.current ?? crypto.randomUUID();
    replyKey.current = idempotencyKey;
    try {
      const result = await api<SendIntentResult>(`/api/threads/${detail.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: reply,
          idempotencyKey,
          basedOnContentRevision: detail.contentRevision,
          latestMessageId: detail.messages[detail.messages.length - 1]?.id ?? null,
          attachments: replyAttachments
            .filter((a): a is PendingAttachment & { status: "done"; handle: AttachmentHandle } =>
              a.status === "done" && a.handle !== null && a.context === detail.id,
            )
            .map((a) => a.handle),
        } satisfies ReplyInput),
      });
      setReply("");
      setReplyAttachments([]);
      replyKey.current = null;
      setNotice("Reply sent");
      const updatedThread = await api<ThreadDetail>(`/api/threads/${detail.id}`);
      setDetail(updatedThread);
      setDeliveryError(false);
      setExpandedMessages(
        Object.fromEntries(updatedThread.messages.map((message, index) => [message.id, index === updatedThread.messages.length - 1])),
      );
      // Refreshed independently so a delivery refresh failure never makes the
      // accepted send look failed; it only surfaces the unavailable note.
      void api<DeliveryStatusResponse>(`/api/threads/${detail.id}/deliveries`)
        .then((deliveryStatus) => setDeliveries(deliveryStatus))
        .catch(() => setDeliveryError(true));
    } catch (error) {
      // 503 means the provider acceptance is uncertain: surface an explicit
      // "do not send again automatically" message and do NOT auto-retry.
      const message = error instanceof Error ? error.message : "Unable to send reply";
      setNotice(message);
    } finally {
      setSending(false);
    }
  }

  function composeChanged(): void {
    composeKey.current = null;
    setComposeNotice(null);
  }

  function closeCompose(): void {
    if (composeSending) return;
    setComposeOpen(false);
    setComposeNotice(null);
    setComposeAttachments([]);
  }

  async function sendNewEmail(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!composeMailboxId || !composeTo.trim() || !composeSubject.trim() || !composeBody.trim()) return;
    const idempotencyKey = composeKey.current ?? crypto.randomUUID();
    composeKey.current = idempotencyKey;
    setComposeSending(true);
    setComposeNotice(null);
    try {
      const result = await api<ComposeResult>("/api/compose", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mailboxId: composeMailboxId,
          to: composeTo,
          subject: composeSubject,
          body: composeBody,
          idempotencyKey,
          attachments: composeAttachments
            .filter((a): a is PendingAttachment & { status: "done"; handle: AttachmentHandle } =>
              a.status === "done" && a.handle !== null && a.context === composeMailboxId,
            )
            .map((a) => a.handle),
        } satisfies ComposeInput),
      });
      setComposeOpen(false);
      setComposeTo("");
      setComposeSubject("");
      setComposeBody("");
      setComposeAttachments([]);
      composeKey.current = null;
      const threadRows = await api<ThreadSummary[]>(
        `/api/threads${productDomain === "all" ? "" : `?productDomain=${productDomain}`}`,
      );
      setThreads(threadRows);
      await navigate({ to: "/thread/$threadId", params: { threadId: result.threadId } });
    } catch (error) {
      setComposeNotice(error instanceof Error ? error.message : "Unable to send email");
    } finally {
      setComposeSending(false);
    }
  }

  function createAttachmentFormData(file: File): FormData {
    const formData = new FormData();
    formData.append("file", file);
    return formData;
  }

  function handleReplyFileSelect(files: FileList | null): void {
    if (!files || files.length === 0) return;
    const { accepted, rejected } = selectAttachmentsForUpload(
      Array.from(files),
      replyAttachments.length,
      attachmentTotalBytes(replyAttachments),
    );
    if (rejected.length > 0) {
      setNotice(rejected.map((item) => `${item.file.name}: ${item.reason}`).join("; "));
    }
    if (accepted.length === 0 || !detail) return;
    replyKey.current = null;
    const newAttachments: PendingAttachment[] = accepted.map((file) => ({
      clientId: crypto.randomUUID(),
      file,
      handle: null,
      status: "pending",
      error: null,
      context: detail.id,
    }));
    setReplyAttachments((current) => [...current, ...newAttachments]);
    for (const attachment of newAttachments) {
      void uploadReplyAttachment(attachment.clientId, attachment.file);
    }
  }

  async function uploadReplyAttachment(clientId: string, file: File): Promise<void> {
    if (!detail) return;
    setReplyAttachments((current) =>
      current.map((a) => (a.clientId === clientId ? { ...a, status: "uploading" } : a)),
    );
    try {
      const handle = await api<AttachmentHandle>(`/api/threads/${detail.id}/attachments`, {
        method: "POST",
        body: createAttachmentFormData(file),
      });
      setReplyAttachments((current) =>
        current.map((a) => (a.clientId === clientId ? { ...a, status: "done", handle } : a)),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Upload failed";
      setReplyAttachments((current) =>
        current.map((a) => (a.clientId === clientId ? { ...a, status: "error", error: message } : a)),
      );
    }
  }

  function removeReplyAttachment(clientId: string): void {
    replyKey.current = null;
    setReplyAttachments((current) => current.filter((a) => a.clientId !== clientId));
  }

  function handleComposeFileSelect(files: FileList | null): void {
    if (!files || files.length === 0) return;
    const { accepted, rejected } = selectAttachmentsForUpload(
      Array.from(files),
      composeAttachments.length,
      attachmentTotalBytes(composeAttachments),
    );
    if (rejected.length > 0) {
      setComposeNotice(rejected.map((item) => `${item.file.name}: ${item.reason}`).join("; "));
    }
    if (accepted.length === 0) return;
    composeKey.current = null;
    const newAttachments: PendingAttachment[] = accepted.map((file) => ({
      clientId: crypto.randomUUID(),
      file,
      handle: null,
      status: "pending",
      error: null,
      context: composeMailboxId,
    }));
    setComposeAttachments((current) => [...current, ...newAttachments]);
    for (const attachment of newAttachments) {
      void uploadComposeAttachment(attachment.clientId, attachment.file);
    }
  }

  async function uploadComposeAttachment(clientId: string, file: File): Promise<void> {
    if (!composeMailboxId) return;
    setComposeAttachments((current) =>
      current.map((a) => (a.clientId === clientId ? { ...a, status: "uploading" } : a)),
    );
    try {
      const handle = await api<AttachmentHandle>(`/api/compose/${encodeURIComponent(composeMailboxId)}/attachments`, {
        method: "POST",
        body: createAttachmentFormData(file),
      });
      setComposeAttachments((current) =>
        current.map((a) => (a.clientId === clientId ? { ...a, status: "done", handle } : a)),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Upload failed";
      setComposeAttachments((current) =>
        current.map((a) => (a.clientId === clientId ? { ...a, status: "error", error: message } : a)),
      );
    }
  }

  function removeComposeAttachment(clientId: string): void {
    composeKey.current = null;
    setComposeAttachments((current) => current.filter((a) => a.clientId !== clientId));
  }

  return (
    <main className={`app-shell ${detail ? "has-detail" : ""}`}>
      <aside className="product-rail">
        <div className="brand-mark" aria-label="Relay home">
          <EnvelopeSimpleIcon size={21} weight="fill" />
        </div>
        <div className="rail-products">
          <button
            className={`rail-product all-products ${productDomain === "all" ? "active" : ""}`}
            onClick={() => setProductDomain("all")}
            aria-label="All products"
          >
            <CirclesThreePlusIcon size={20} />
          </button>
          {productDomains.map((item) => (
            <button
              key={item.id}
              className={`rail-product ${productDomain === item.id ? "active" : ""}`}
              style={{ "--mailbox-color": item.color } as React.CSSProperties}
              onClick={() => setProductDomain(item.id)}
              aria-label={item.name}
              title={item.name}
            >
              {item.name.slice(0, 1)}
              {item.unreadCount > 0 && <span className="rail-unread" />}
            </button>
          ))}
        </div>
        <Link className="rail-add" aria-label="Add product" to="/admin">
          <PlusIcon size={17} />
        </Link>
      </aside>

      <section className="inbox-column">
        <header className="inbox-header">
          <div>
            <p className="eyebrow">Unified workspace</p>
            <h1>Inbox</h1>
          </div>
          <div className="inbox-header-actions">
            <ThemeSwitcher />
            <Badge variant="secondary">{unreadTotal} unread</Badge>
            <Button size="sm" onClick={() => setComposeOpen(true)} disabled={mailboxes.length === 0}>
              <PlusIcon size={14} weight="bold" /> Compose
            </Button>
          </div>
        </header>

        <div className="inbox-controls">
          <div className="search-wrap">
            <MagnifyingGlassIcon size={16} />
            <Input
              aria-label="Search email"
              placeholder="Search people or subjects"
              value={query}
              onValueChange={setQuery}
            />
          </div>
          <button className="filter-button">
            Latest <CaretDownIcon size={13} />
          </button>
        </div>

        {searchingActive && !fullBodyAvailable && (
          <div className="search-notice">
            Full-body search is not available yet — showing metadata results only.
          </div>
        )}

        <div className="thread-list" aria-label="Email threads">
          {searching && searchingActive ? (
            <div className="loading-stack">
              <span />
              <span />
              <span />
            </div>
          ) : visibleThreads.length === 0 ? (
            <Empty
              title="Nothing here"
              description={searchingActive ? "No email matches this search." : "No email matches this view."}
            />
          ) : (
            visibleThreads.map((thread) => (
              <Link
                key={thread.id}
                to="/thread/$threadId"
                params={{ threadId: thread.id }}
                className={`thread-row ${thread.unread ? "unread" : ""} ${selectedThreadId === thread.id ? "selected" : ""}`}
              >
                <span className="sender-avatar">{initials(thread.participantName, thread.participantAddress)}</span>
                <span className="thread-copy">
                  <span className="thread-line">
                    <strong>{thread.participantName || thread.participantAddress}</strong>
                    <time>{relativeTime(thread.updatedAt)}</time>
                  </span>
                  <span className="thread-subject">{thread.subject}</span>
                  <span className="thread-preview">{thread.preview}</span>
                  <span className="mailbox-chip" style={{ "--mailbox-color": thread.mailboxColor } as React.CSSProperties}>
                    {thread.mailboxName}
                  </span>
                </span>
                {thread.unread && <span className="unread-dot" />}
              </Link>
            ))
          )}
        </div>

        <footer className="inbox-footer">
          <span>{visibleThreads.length} conversations</span>
          <span>Synced now <CheckIcon size={12} weight="bold" /></span>
        </footer>
      </section>

      <section className="conversation-column">
        {!detail ? (
          <div className="conversation-empty">
            <div className="empty-orbit">
              <EnvelopeSimpleIcon size={30} />
            </div>
            <p className="eyebrow">Ready when you are</p>
            <h2>Select a conversation</h2>
            <p>Read the complete thread, ask AI for a draft, then send from the right product address.</p>
          </div>
        ) : (
          <>
            <header className="conversation-header">
              <Button
                className="mobile-back"
                variant="ghost"
                shape="square"
                aria-label="Back to inbox"
                onClick={() => void navigate({ to: "/" })}
              >
                <ArrowLeftIcon size={18} />
              </Button>
              <div>
                <p className="eyebrow">Email thread · {detail.messages.length} {detail.messages.length === 1 ? "message" : "messages"}</p>
                <h2>{detail.subject}</h2>
                <div className="conversation-participants">
                  <span>{detail.participantName || detail.participantAddress}</span>
                  <span aria-hidden="true">↔</span>
                  <span className="mailbox-chip" style={{ "--mailbox-color": detail.mailboxColor } as React.CSSProperties}>
                    {detail.mailboxAddress}
                  </span>
                </div>
              </div>
              <Button variant="outline" size="sm">
                <ArrowUpRightIcon size={14} /> Open profile
              </Button>
            </header>

            <div className="conversation-scroll">
              <div className="ai-summary">
                <span className="summary-icon"><LightningIcon size={16} weight="fill" /></span>
                <div>
                  <p className="eyebrow">Thread signal</p>
                  <p>{detail.preview}</p>
                </div>
                <Badge variant="secondary">AI</Badge>
              </div>

              {deliveryError && (
                <p className="delivery-unavailable-note" role="note">
                  Delivery status is unavailable right now.
                </p>
              )}

              <div className="message-stack">
                {detail.messages.map((message) => {
                  const mine = message.direction === "outbound";
                  const delivery = mine ? deliveryByMessageId.get(message.id) : undefined;
                  const hasHtml = message.htmlKind === "approved_outbound" || message.htmlKind === "sanitized_inbound";
                  const showHtml = hasHtml && renderedHtml[message.id];
                  const expanded = expandedMessages[message.id] ?? true;
                  return (
                    <article key={message.id} className={`message-card ${mine ? "mine" : "theirs"} ${expanded ? "expanded" : "collapsed"}`}>
                      <button
                        type="button"
                        className="message-envelope-header"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? "Collapse" : "Expand"} message from ${message.fromAddress}`}
                        onClick={() => setExpandedMessages((current) => ({ ...current, [message.id]: !expanded }))}
                      >
                        <span className="message-avatar">
                          {mine ? detail.mailboxName.slice(0, 1) : initials(detail.participantName, detail.participantAddress)}
                        </span>
                        <div className="message-addresses">
                          <div className="message-sender-line">
                            <strong>{mine ? detail.mailboxName : detail.participantName || detail.participantAddress}</strong>
                            <span className="message-direction">{mine ? "Sent" : "Received"}</span>
                            {mine && delivery && <DeliveryBadge recipients={delivery.recipients} />}
                          </div>
                          {expanded ? (
                            <>
                              <span><b>From</b> {message.fromAddress}</span>
                              <span><b>To</b> {message.toAddress}</span>
                            </>
                          ) : (
                            <span className="message-snippet">{message.textBody.replace(/\s+/g, " ")}</span>
                          )}
                        </div>
                        <span className="message-header-meta">
                          <time dateTime={message.occurredAt}>
                            {new Date(message.occurredAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
                          </time>
                          <CaretDownIcon className="message-collapse-icon" size={14} aria-hidden="true" />
                        </span>
                      </button>
                      {expanded && <div className="message-content">
                        {showHtml && htmlBodies[message.id] ? (
                          loadedHtmlKinds[message.id] === "approved_outbound" ? (
                            <div
                              className="message-html"
                              // Only server-verified approved outbound HTML is rendered directly.
                              dangerouslySetInnerHTML={{ __html: htmlBodies[message.id] }}
                            />
                          ) : (
                            <SafeHtmlFrame
                              className="message-html-frame"
                              html={htmlBodies[message.id]}
                              title={`Sanitized HTML view for message ${message.id}`}
                            />
                          )
                        ) : (
                          <p>{message.textBody}</p>
                        )}
                        {hasHtml && (
                          <div className="message-html-toggle">
                            <button
                              type="button"
                              onClick={() => {
                                if (renderedHtml[message.id]) {
                                  setRenderedHtml((prev) => ({ ...prev, [message.id]: false }));
                                } else {
                                  void loadMessageHtml(message).then(() =>
                                    setRenderedHtml((prev) => ({ ...prev, [message.id]: true })),
                                  );
                                }
                              }}
                            >
                              {showHtml ? "Show plain text" : "Show HTML"}
                            </button>
                          </div>
                        )}
                        {message.attachments.length > 0 && (
                          <div className="attachment-strip">
                          {message.attachments.map((attachment) => {
                            const previewable = canPreview(attachment.mimeType) && attachment.canDownload;
                            return (
                              <div key={attachment.id} className="attachment-chip">
                                <PaperclipIcon size={13} weight="bold" />
                                <span className="attachment-name" title={attachment.filename ?? "attachment"}>
                                  {attachment.filename || "attachment"}
                                </span>
                                <span className="attachment-meta">{formatBytes(attachment.size)}</span>
                                {attachment.canDownload ? (
                                  <>
                                    <a
                                      className="attachment-action"
                                      href={`/api/threads/${detail.id}/attachments/${attachment.id}`}
                                      download={attachment.filename ?? undefined}
                                      aria-label={`Download ${attachment.filename ?? "attachment"}`}
                                    >
                                      <DownloadSimpleIcon size={13} />
                                    </a>
                                    {previewable && (
                                      <button
                                        className="attachment-action"
                                        type="button"
                                        onClick={() => openPreview(attachment)}
                                        aria-label={`Preview ${attachment.filename ?? "attachment"}`}
                                      >
                                        <EyeIcon size={13} />
                                      </button>
                                    )}
                                  </>
                                ) : (
                                  <span className="attachment-unavailable">
                                    {attachment.extractionError ? extractionErrorLabel(attachment.extractionError) : "Unavailable"}
                                  </span>
                                )}
                              </div>
                            );
                          })}
                          </div>
                        )}
                        {mine && delivery && <DeliveryBreakdown message={delivery} />}
                      </div>}
                    </article>
                  );
                })}
              </div>
            </div>

            {preview && (
              <div className="preview-overlay" role="dialog" aria-modal="true" aria-label="Attachment preview" onClick={closePreview}>
                <div className="preview-panel" onClick={(event) => event.stopPropagation()}>
                  <div className="preview-header">
                    <span className="preview-name">{preview.name || "Attachment"}</span>
                    <button type="button" className="preview-close" onClick={closePreview} aria-label="Close preview">
                      <XIcon size={16} />
                    </button>
                  </div>
                  <div className="preview-body">
                    {isImageType(preview.mimeType) ? (
                      <img src={preview.url} alt={preview.name ?? "attachment"} className="preview-image" />
                    ) : (
                      <iframe src={preview.url} title={preview.name ?? "preview"} className="preview-frame" sandbox="" />
                    )}
                  </div>
                </div>
              </div>
            )}

            <form className="composer" onSubmit={(event) => void sendReply(event)}>
              {notice && <div className="notice">{notice}</div>}
              <div className="reply-sheet">
                <div className="composer-topline">
                  <span className="reply-label">Reply</span>
                  <button type="button" onClick={() => void createDraft()} disabled={drafting}>
                    <SparkleIcon size={15} weight="fill" /> {drafting ? "Drafting..." : "Draft with AI"}
                  </button>
                </div>
                <div className="composer-envelope">
                  <span>From</span><strong>{detail.mailboxAddress}</strong>
                  <span>To</span>
                  <strong>
                    {detail.participantName ? `${detail.participantName} <${detail.participantAddress}>` : detail.participantAddress}
                  </strong>
                </div>
                <InputArea
                  aria-label="Reply"
                  placeholder="Write your reply…"
                  value={reply}
                  onValueChange={(value) => {
                    setReply(value);
                    replyKey.current = null;
                  }}
                  rows={4}
                />
                <div className="composer-attachments">
                  <AttachmentComposer
                    id="reply-attachments"
                    label="Attach files to reply"
                    attachments={replyAttachments}
                    disabled={sending}
                    onSelect={handleReplyFileSelect}
                    onRemove={removeReplyAttachment}
                  />
                </div>
                <div className="composer-actions">
                  <span><SparkleIcon size={13} /> AI suggestions require your approval</span>
                  <Button type="submit" disabled={!reply.trim() || sending || replyAttachments.some((a) => a.status !== "done")}>
                    <PaperPlaneTiltIcon size={15} weight="fill" /> {sending ? "Sending" : "Send reply"}
                  </Button>
                </div>
              </div>
            </form>
          </>
        )}
      </section>

      {composeOpen && (
        <div className="compose-overlay" role="dialog" aria-modal="true" aria-labelledby="compose-title" onClick={closeCompose}>
          <form className="compose-panel" onSubmit={(event) => void sendNewEmail(event)} onClick={(event) => event.stopPropagation()}>
            <header className="compose-header">
              <div>
                <p className="eyebrow">New conversation</p>
                <h2 id="compose-title">Compose email</h2>
              </div>
              <Button type="button" variant="ghost" shape="square" aria-label="Close composer" onClick={closeCompose}>
                <XIcon size={18} />
              </Button>
            </header>
            {composeNotice && <div className="notice compose-notice">{composeNotice}</div>}
            <div className="compose-fields">
              <label>
                <span>From</span>
                <select
                  value={composeMailboxId}
                  onChange={(event) => { setComposeMailboxId(event.target.value); composeChanged(); setComposeAttachments([]); }}
                  disabled={composeSending}
                >
                  {mailboxes.map((mailbox) => <option key={mailbox.id} value={mailbox.id}>{mailbox.name} — {mailbox.address}</option>)}
                </select>
              </label>
              <label>
                <span>To</span>
                <Input
                  type="email"
                  aria-label="Recipient email"
                  placeholder="name@example.com"
                  value={composeTo}
                  onValueChange={(value) => { setComposeTo(value); composeChanged(); }}
                  disabled={composeSending}
                />
              </label>
              <label>
                <span>Subject</span>
                <Input
                  aria-label="Email subject"
                  placeholder="What is this about?"
                  value={composeSubject}
                  onValueChange={(value) => { setComposeSubject(value); composeChanged(); }}
                  disabled={composeSending}
                />
              </label>
              <InputArea
                aria-label="Email body"
                placeholder="Write your message…"
                value={composeBody}
                onValueChange={(value) => { setComposeBody(value); composeChanged(); }}
                rows={12}
                disabled={composeSending}
              />
              <AttachmentComposer
                id="compose-attachments"
                label="Attach files to email"
                attachments={composeAttachments}
                disabled={composeSending}
                onSelect={handleComposeFileSelect}
                onRemove={removeComposeAttachment}
              />
            </div>
            <footer className="compose-actions">
              <span><EnvelopeSimpleIcon size={14} /> A new thread appears after the provider accepts the message.</span>
              <Button type="submit" disabled={composeSending || !composeMailboxId || !composeTo.trim() || !composeSubject.trim() || !composeBody.trim() || composeAttachments.some((a) => a.status !== "done")}>
                <PaperPlaneTiltIcon size={15} weight="fill" /> {composeSending ? "Sending" : "Send email"}
              </Button>
            </footer>
          </form>
        </div>
      )}
    </main>
  );
}

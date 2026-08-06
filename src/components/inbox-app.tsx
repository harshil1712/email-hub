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
import { useEffect, useRef, useState, type FormEvent } from "react";

import type { AttachmentView, ComposeInput, ComposeResult, DraftResponse, MailboxSummary, MessageView, ProductDomainSummary, ReplyInput, SearchResponse, SearchResult, SendIntentResult, ThreadDetail, ThreadSummary } from "../lib/api";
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

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
  const [renderedHtml, setRenderedHtml] = useState<Record<string, boolean>>({});
  const [expandedMessages, setExpandedMessages] = useState<Record<string, boolean>>({});
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeMailboxId, setComposeMailboxId] = useState("");
  const [composeTo, setComposeTo] = useState("");
  const [composeSubject, setComposeSubject] = useState("");
  const [composeBody, setComposeBody] = useState("");
  const [composeSending, setComposeSending] = useState(false);
  const [composeNotice, setComposeNotice] = useState<string | null>(null);
  const composeKey = useRef<string | null>(null);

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
      return;
    }
    setDetail(null);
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
    return () => {
      active = false;
    };
  }, [selectedThreadId]);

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

  /** Loads renderable (approved outbound) HTML for a message. Never inbound HTML. */
  async function loadMessageHtml(message: MessageView): Promise<void> {
    if (!detail || htmlBodies[message.id] !== undefined) return;
    try {
      const result = await api<{ html: string | null; htmlKind: string | null }>(
        `/api/threads/${detail.id}/messages/${message.id}/html`,
      );
      if (result.html && result.htmlKind === "approved_outbound") {
        setHtmlBodies((prev) => ({ ...prev, [message.id]: result.html! }));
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
        } satisfies ReplyInput),
      });
      setReply("");
      replyKey.current = null;
      setNotice("Reply sent");
      const updatedThread = await api<ThreadDetail>(`/api/threads/${detail.id}`);
      setDetail(updatedThread);
      setExpandedMessages(
        Object.fromEntries(updatedThread.messages.map((message, index) => [message.id, index === updatedThread.messages.length - 1])),
      );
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
        } satisfies ComposeInput),
      });
      setComposeOpen(false);
      setComposeTo("");
      setComposeSubject("");
      setComposeBody("");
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

              <div className="message-stack">
                {detail.messages.map((message) => {
                  const mine = message.direction === "outbound";
                  const hasHtml = message.htmlKind === "approved_outbound";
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
                          <div
                            className="message-html"
                            // Only server-verified approved outbound HTML is rendered.
                            dangerouslySetInnerHTML={{ __html: htmlBodies[message.id] }}
                          />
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
                <div className="composer-actions">
                  <span><SparkleIcon size={13} /> AI suggestions require your approval</span>
                  <Button type="submit" disabled={!reply.trim() || sending}>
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
                  onChange={(event) => { setComposeMailboxId(event.target.value); composeChanged(); }}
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
            </div>
            <footer className="compose-actions">
              <span><EnvelopeSimpleIcon size={14} /> A new thread appears after the provider accepts the message.</span>
              <Button type="submit" disabled={composeSending || !composeMailboxId || !composeTo.trim() || !composeSubject.trim() || !composeBody.trim()}>
                <PaperPlaneTiltIcon size={15} weight="fill" /> {composeSending ? "Sending" : "Send email"}
              </Button>
            </footer>
          </form>
        </div>
      )}
    </main>
  );
}

import { Badge, Button, Empty, Input, InputArea } from "@cloudflare/kumo";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CaretDownIcon,
  CheckIcon,
  CirclesThreePlusIcon,
  EnvelopeSimpleIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  PaperPlaneTiltIcon,
  PlusIcon,
  SparkleIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import type { DraftResponse, MailboxSummary, ThreadDetail, ThreadSummary } from "../lib/api";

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

export function InboxApp({ selectedThreadId }: InboxAppProps) {
  const navigate = useNavigate();
  const [mailboxes, setMailboxes] = useState<MailboxSummary[]>([]);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [mailbox, setMailbox] = useState("all");
  const [query, setQuery] = useState("");
  const [reply, setReply] = useState("");
  const [loading, setLoading] = useState(true);
  const [drafting, setDrafting] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const replyKey = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      api<MailboxSummary[]>("/api/mailboxes"),
      api<ThreadSummary[]>(`/api/threads${mailbox === "all" ? "" : `?mailbox=${mailbox}`}`),
    ])
      .then(([mailboxRows, threadRows]) => {
        if (!active) return;
        setMailboxes(mailboxRows);
        setThreads(threadRows);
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
  }, [mailbox]);

  useEffect(() => {
    if (!selectedThreadId) {
      setDetail(null);
      return;
    }
    setDetail(null);
    let active = true;
    api<ThreadDetail>(`/api/threads/${selectedThreadId}`)
      .then((thread) => {
        if (active) setDetail(thread);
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

  const visibleThreads = threads.filter((thread) => {
    const haystack = `${thread.subject} ${thread.participantName} ${thread.participantAddress} ${thread.preview}`.toLowerCase();
    return haystack.includes(query.toLowerCase());
  });
  const unreadTotal = mailboxes.reduce((total, item) => total + item.unreadCount, 0);

  async function createDraft(): Promise<void> {
    if (!detail) return;
    setDrafting(true);
    setNotice(null);
    try {
      const result = await api<DraftResponse>(`/api/threads/${detail.id}/draft`, { method: "POST" });
      setReply(result.draft);
      replyKey.current = null;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to create draft");
    } finally {
      setDrafting(false);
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
      await api(`/api/threads/${detail.id}/reply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: reply, idempotencyKey }),
      });
      setReply("");
      replyKey.current = null;
      setNotice("Reply sent");
      setDetail(await api<ThreadDetail>(`/api/threads/${detail.id}`));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to send reply");
    } finally {
      setSending(false);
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
            className={`rail-product all-products ${mailbox === "all" ? "active" : ""}`}
            onClick={() => setMailbox("all")}
            aria-label="All products"
          >
            <CirclesThreePlusIcon size={20} />
          </button>
          {mailboxes.map((item) => (
            <button
              key={item.id}
              className={`rail-product ${mailbox === item.id ? "active" : ""}`}
              style={{ "--mailbox-color": item.color } as React.CSSProperties}
              onClick={() => setMailbox(item.id)}
              aria-label={item.name}
              title={item.name}
            >
              {item.name.slice(0, 1)}
              {item.unreadCount > 0 && <span className="rail-unread" />}
            </button>
          ))}
        </div>
        <button className="rail-add" aria-label="Add mailbox">
          <PlusIcon size={17} />
        </button>
      </aside>

      <section className="inbox-column">
        <header className="inbox-header">
          <div>
            <p className="eyebrow">Unified workspace</p>
            <h1>Inbox</h1>
          </div>
          <Badge variant="secondary">{unreadTotal} unread</Badge>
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

        <div className="thread-list" aria-label="Email threads">
          {loading ? (
            <div className="loading-stack">
              <span />
              <span />
              <span />
            </div>
          ) : visibleThreads.length === 0 ? (
            <Empty title="Nothing here" description="No email matches this view." />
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
                <span className="mailbox-chip" style={{ "--mailbox-color": detail.mailboxColor } as React.CSSProperties}>
                  {detail.mailboxAddress}
                </span>
                <h2>{detail.subject}</h2>
                <p>
                  {detail.participantName || detail.participantAddress} <span>&lt;{detail.participantAddress}&gt;</span>
                </p>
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
                  return (
                    <article key={message.id} className={`message-card ${mine ? "mine" : "theirs"}`}>
                      <header>
                        <span className="message-avatar">
                          {mine ? detail.mailboxName.slice(0, 1) : initials(detail.participantName, detail.participantAddress)}
                        </span>
                        <div>
                          <strong>{mine ? detail.mailboxName : detail.participantName || detail.participantAddress}</strong>
                          <span>{mine ? detail.mailboxAddress : detail.participantAddress}</span>
                        </div>
                        <time>{new Date(message.occurredAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</time>
                      </header>
                      <p>{message.textBody}</p>
                    </article>
                  );
                })}
              </div>
            </div>

            <form className="composer" onSubmit={(event) => void sendReply(event)}>
              {notice && <div className="notice">{notice}</div>}
              <div className="composer-topline">
                <span>Reply from <strong>{detail.mailboxAddress}</strong></span>
                <button type="button" onClick={() => void createDraft()} disabled={drafting}>
                  <SparkleIcon size={15} weight="fill" /> {drafting ? "Drafting..." : "Draft with AI"}
                </button>
              </div>
              <InputArea
                aria-label="Reply"
                placeholder={`Reply to ${detail.participantName || detail.participantAddress}...`}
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
            </form>
          </>
        )}
      </section>
    </main>
  );
}

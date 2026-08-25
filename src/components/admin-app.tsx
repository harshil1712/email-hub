import { Badge, Button, Empty, Input, InputArea, Switch } from "@cloudflare/kumo";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  EnvelopeSimpleIcon,
  GearSixIcon,
  PlusIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import type {
  AdminDeliveryReadinessResponse,
  AdminMailbox,
  AdminProductDomain,
  AdminProductDomainDetail,
  MailboxInput,
  ProductDomainInput,
} from "../lib/api";
import { domainReadinessStatusLabel, mailboxDomain, type DomainReadinessStatus } from "./delivery-status";
import { ThemeSwitcher } from "./theme-switcher";

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(body.error || "Request failed");
  return body;
}

const EMPTY_PRODUCT: ProductDomainInput = {
  name: "",
  color: "#ef6c35",
  aiInstructions: "",
  aiTone: "",
  routingOnboarded: false,
  sendingOnboarded: false,
  spfVerified: false,
  dkimVerified: false,
  dmarcVerified: false,
  active: true,
};

const EMPTY_MAILBOX: MailboxInput = {
  address: "",
  name: "",
  color: "#2d6cdf",
  active: true,
};

function readinessBadgeVariant(status: DomainReadinessStatus): "success" | "warning" | "secondary" {
  switch (status) {
    case "events_received":
      return "success";
    case "awaiting_events":
      return "warning";
    default:
      return "secondary";
  }
}

export function AdminApp() {
  const navigate = useNavigate();
  const [domains, setDomains] = useState<AdminProductDomain[]>([]);
  const [selected, setSelected] = useState<AdminProductDomainDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<AdminDeliveryReadinessResponse | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [readinessError, setReadinessError] = useState<string | null>(null);

  // Create/edit form state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [product, setProduct] = useState<ProductDomainInput>(EMPTY_PRODUCT);

  // Child mailbox form state
  const [mailboxForm, setMailboxForm] = useState<MailboxInput>(EMPTY_MAILBOX);

  const selectedProductDomainId = selected?.id ?? null;
  const selectedReadinessKey = selected
    ? `${selected.active}:${selected.sendingOnboarded}:${selected.mailboxes
        .map((mailbox) => `${mailbox.id}:${mailbox.address}:${mailbox.active}`)
        .join("|")}`
    : "";

  const loadDomains = useMemo(
    () => async () => {
      try {
        const rows = await api<AdminProductDomain[]>("/api/admin/product-domains");
        setDomains(rows);
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Unable to load products");
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadDomains();
  }, [loadDomains]);

  const loadDetail = useMemo(
    () => async (id: string) => {
      try {
        const detail = await api<AdminProductDomainDetail>(`/api/admin/product-domains/${id}`);
        setSelected(detail);
        setEditingId(null);
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Unable to load product");
      }
    },
    [],
  );

  useEffect(() => {
    if (!selectedProductDomainId) {
      setReadiness(null);
      setReadinessError(null);
      setReadinessLoading(false);
      return;
    }
    let active = true;
    setReadinessLoading(true);
    setReadinessError(null);
    const readinessUrl = `/api/admin/delivery-readiness?productDomainId=${encodeURIComponent(selectedProductDomainId)}`;
    api<AdminDeliveryReadinessResponse>(readinessUrl)
      .then((response) => {
        if (!active) return;
        setReadiness(response);
      })
      .catch((error: Error) => {
        if (!active) return;
        setReadiness(null);
        setReadinessError(error.message);
      })
      .finally(() => {
        if (active) setReadinessLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedProductDomainId, selectedReadinessKey]);

  const relevantReadiness = useMemo(() => {
    if (!readiness || !selected || selected.mailboxes.length === 0) return [];
    return readiness.domains
      .filter((domain) => {
        const overlapsMailbox = domain.mailboxes.some((mailbox) =>
          selected.mailboxes.some((item) => item.id === mailbox.id),
        );
        const matchesDerivedDomain = selected.mailboxes.some((item) => mailboxDomain(item.address) === domain.domain);
        return overlapsMailbox || matchesDerivedDomain;
      })
      .map((domain) => ({
        domain,
        matchedMailboxes: domain.mailboxes.filter(
          (mailbox) =>
            selected.mailboxes.some((item) => item.id === mailbox.id) ||
            selected.mailboxes.some((item) => mailboxDomain(item.address) === mailboxDomain(mailbox.address)),
        ),
      }));
  }, [readiness, selected]);

  async function openProduct(domain: AdminProductDomain): Promise<void> {
    setSelected(null);
    setShowCreateForm(false);
    setEditingId(null);
    await loadDetail(domain.id);
  }

  function startCreate(): void {
    setEditingId(null);
    setShowCreateForm(true);
    setProduct(EMPTY_PRODUCT);
  }

  function startEdit(domain: AdminProductDomain): void {
    setEditingId(domain.id);
    setShowCreateForm(false);
    setProduct({
      name: domain.name,
      color: domain.color,
      aiInstructions: domain.aiInstructions,
      aiTone: domain.aiTone,
      docsSearchScope: domain.docsSearchScope ?? "",
      routingOnboarded: domain.routingOnboarded,
      sendingOnboarded: domain.sendingOnboarded,
      spfVerified: domain.spfVerified,
      dkimVerified: domain.dkimVerified,
      dmarcVerified: domain.dmarcVerified,
      active: domain.active,
    });
  }

  async function saveProduct(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      if (editingId) {
        await api(`/api/admin/product-domains/${editingId}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(product),
        });
        await Promise.all([loadDomains(), loadDetail(editingId)]);
      } else {
        const result = await api<{ id: string }>("/api/admin/product-domains", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(product),
        });
        setProduct(EMPTY_PRODUCT);
        setEditingId(null);
        setShowCreateForm(false);
        await Promise.all([loadDomains(), loadDetail(result.id)]);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to save product");
    } finally {
      setBusy(false);
    }
  }

  async function deleteProduct(domain: AdminProductDomain): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      await api(`/api/admin/product-domains/${domain.id}`, { method: "DELETE" });
      if (selected?.id === domain.id) setSelected(null);
      await loadDomains();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to delete product");
    } finally {
      setBusy(false);
    }
  }

  async function updateDomain(domainId: string, patch: Partial<Pick<ProductDomainInput, DomainToggleKey>>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setSelected((current) => current?.id === domainId ? { ...current, ...patch } : current);
    setDomains((current) => current.map((domain) => domain.id === domainId ? { ...domain, ...patch } : domain));
    try {
      await api(`/api/admin/product-domains/${domainId}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      await Promise.all([loadDomains(), loadDetail(domainId)]);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to update product");
      await Promise.all([loadDomains(), loadDetail(domainId)]);
    } finally {
      setBusy(false);
    }
  }

  type DomainToggleKey =
  | "active"
  | "routingOnboarded"
  | "sendingOnboarded";

  const domainAvailabilityToggles: Array<{ key: DomainToggleKey; label: string; description: string }> = [
    {
      key: "active",
      label: "Product enabled",
      description: "Make this product available to its configured mailboxes.",
    },
    {
      key: "routingOnboarded",
      label: "Receiving ready",
      description: "Allow enabled mailboxes to receive email after routing is configured.",
    },
    {
      key: "sendingOnboarded",
      label: "Sending ready",
      description: "Allow enabled mailboxes to send replies after Email Sending is configured.",
    },
  ];

  async function saveMailbox(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!selectedProductDomainId) return;
    setBusy(true);
    setNotice(null);
    try {
      await api("/api/admin/mailboxes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...mailboxForm, productDomainId: selectedProductDomainId }),
      });
      setMailboxForm(EMPTY_MAILBOX);
      await loadDetail(selectedProductDomainId);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to create mailbox");
    } finally {
      setBusy(false);
    }
  }

  async function setMailboxActive(mailbox: AdminMailbox, active: boolean): Promise<void> {
    if (!selectedProductDomainId || busy) return;
    setBusy(true);
    setNotice(null);
    setSelected((current) => current ? {
      ...current,
      mailboxes: current.mailboxes.map((item) => item.id === mailbox.id ? { ...item, active } : item),
    } : current);
    try {
      await api(`/api/admin/mailboxes/${mailbox.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ active }),
      });
      await loadDetail(selectedProductDomainId);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to update mailbox");
      await loadDetail(selectedProductDomainId);
    } finally {
      setBusy(false);
    }
  }

  async function deleteMailbox(mailbox: AdminMailbox): Promise<void> {
    if (!selectedProductDomainId) return;
    setBusy(true);
    setNotice(null);
    try {
      await api(`/api/admin/mailboxes/${mailbox.id}`, { method: "DELETE" });
      await loadDetail(selectedProductDomainId);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to delete mailbox");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="admin-shell">
      <header className="admin-header">
        <div className="admin-header-row">
          <Button
            variant="ghost"
            shape="square"
            aria-label="Back to inbox"
            onClick={() => void navigate({ to: "/" })}
          >
            <ArrowLeftIcon size={18} />
          </Button>
          <div className="admin-title">
            <p className="eyebrow">Unified workspace</p>
            <h1>Products &amp; mailboxes</h1>
          </div>
          <ThemeSwitcher />
        </div>
      </header>

      {notice && <div className="notice admin-notice">{notice}</div>}

      <div className="admin-layout">
        <section className="admin-list-pane">
          <div className="admin-pane-head">
            <h2>Product/Domain</h2>
            <Button size="sm" variant="primary" onClick={startCreate}>
              <PlusIcon size={14} /> New
            </Button>
          </div>

          {loading ? (
            <div className="loading-stack">
              <span />
              <span />
              <span />
            </div>
          ) : domains.length === 0 ? (
            <Empty title="No products yet" description="Create your first Product/Domain to start." />
          ) : (
            <ul className="admin-domain-list">
              {domains.map((domain) => (
                <li key={domain.id}>
                  <button
                    type="button"
                    className={`admin-domain-row ${selected?.id === domain.id ? "selected" : ""}`}
                    onClick={() => void openProduct(domain)}
                  >
                    <span className="admin-swatch" style={{ background: domain.color }} />
                    <span className="admin-domain-copy">
                      <strong>{domain.name}</strong>
                      <span className="admin-meta">
                        {domain.mailboxCount} {domain.mailboxCount === 1 ? "mailbox" : "mailboxes"} · {domain.unreadCount} unread
                      </span>
                    </span>
                    {!domain.active && <Badge variant="warning">Disabled</Badge>}
                    {domain.active && (!domain.routingOnboarded || !domain.sendingOnboarded) && (
                      <Badge variant="secondary">Setup needed</Badge>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={`admin-detail-pane ${selected ? "" : "empty"}`}>
          {selected ? (
            <div className="admin-detail">
              <div className="admin-detail-head">
                <div>
                  <span className="admin-swatch" style={{ background: selected.color }} />
                  <h2>{selected.name}</h2>
                  <span className="mailbox-chip" style={{ "--mailbox-color": selected.color } as React.CSSProperties}>
                    {selected.id.slice(0, 8)}
                  </span>
                </div>
                <div className="admin-detail-actions">
                  <Button variant="outline" size="sm" onClick={() => startEdit(selected)}>
                    <GearSixIcon size={14} /> Edit
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label="Delete product"
                    onClick={() => void deleteProduct(selected)}
                  >
                    <TrashIcon size={14} /> Delete
                  </Button>
                </div>
              </div>

              <section className="admin-setup-panel" aria-labelledby="email-availability-heading">
                <div className="admin-setup-head">
                  <h3 id="email-availability-heading">Email availability</h3>
                  <p>Turn these on only after the corresponding Cloudflare setup is complete.</p>
                </div>
                <div className="admin-status-grid">
                  {domainAvailabilityToggles.map(({ key, label, description }) => (
                    <div className="admin-status-control" key={key}>
                      <Switch
                        label={label}
                        checked={Boolean(selected[key])}
                        onCheckedChange={(checked) => void updateDomain(selected.id, { [key]: checked })}
                      />
                      <p>{description}</p>
                    </div>
                  ))}
                </div>
              </section>

              <section className="admin-delivery-panel" aria-labelledby="delivery-readiness-heading">
                <div className="admin-setup-head">
                  <h3 id="delivery-readiness-heading">Delivery events</h3>
                  <p>
                    Email Sending events are subscribed per sending domain in the Cloudflare dashboard. Email Hub
                    reads the subscribed queue; it can detect that events are not flowing but cannot verify the
                    subscription configuration itself.
                  </p>
                </div>

                {readinessLoading ? (
                  <div className="loading-stack">
                    <span />
                    <span />
                  </div>
                ) : readinessError ? (
                  <p className="admin-readiness-error">Delivery status is unavailable right now: {readinessError}</p>
                ) : readiness ? (
                  selected.mailboxes.length === 0 ? (
                    <div className="admin-readiness-empty">
                      <p>Add a mailbox to check delivery-event subscription status for its sending domain.</p>
                    </div>
                  ) : relevantReadiness.length === 0 ? (
                    <div className="admin-readiness-empty">
                      <p>
                        No delivery-event tracking was found for this Product/Domain's sending domains. Delivery
                        events are subscribed per sending domain in the Cloudflare dashboard.
                      </p>
                    </div>
                  ) : (
                    relevantReadiness.map(({ domain, matchedMailboxes: match }) => (
                      <article key={domain.domain} className="admin-domain-readiness">
                        <div className="admin-domain-readiness-head">
                          <strong>{domain.domain}</strong>
                          <Badge variant={readinessBadgeVariant(domain.status)}>
                            {domainReadinessStatusLabel(domain.status)}
                          </Badge>
                        </div>
                        <span className="admin-meta">
                          {match.length} {match.length === 1 ? "mailbox" : "mailboxes"} ·{" "}
                          {domain.outboundMessageCount} outbound · {domain.eventCount} event
                          {domain.eventCount === 1 ? "" : "s"}
                          {domain.lastEventAt
                            ? ` · last event ${new Date(domain.lastEventAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`
                            : ""}
                        </span>
                        {domain.status === "events_received" ? (
                          <p className="admin-readiness-ok">Events are flowing for this domain — no action needed.</p>
                        ) : (
                          <>
                            <ol className="admin-readiness-steps">
                              <li>
                                Open Queues in the Cloudflare dashboard and select the{" "}
                                <code>{readiness.queueName}</code> queue.
                              </li>
                              <li>
                                Subscribe an Email Sending source for <code>{domain.domain}</code>.
                              </li>
                              <li>
                                Select all six event types:{" "}
                                {readiness.requiredEventTypes.map((type) => (
                                  <span key={type} className="event-type-chip">
                                    {type}
                                  </span>
                                ))}
                              </li>
                            </ol>
                            <p className="admin-readiness-note">
                              Email Hub detects{" "}
                              {domain.status === "no_outbound"
                                ? "no outbound messages yet for this domain — events only arrive once email is sent"
                                : "that delivery events have not arrived for this domain"}
                              , but it cannot verify whether the queue subscription is configured.
                            </p>
                          </>
                        )}
                      </article>
                    ))
                  )
                ) : null}
              </section>

              <h3 className="admin-subhead">Mailboxes</h3>
              {selected.mailboxes.length === 0 ? (
                <Empty
                  title="No mailboxes"
                  description="Add a mailbox address for this Product/Domain."
                />
              ) : (
                <ul className="admin-mailbox-list">
                  {selected.mailboxes.map((mailbox) => (
                    <li key={mailbox.id} className={`admin-mailbox-row ${mailbox.active ? "" : "disabled"}`}>
                      <span className="admin-mailbox-addr">
                        <EnvelopeSimpleIcon size={15} />
                        <span>
                          <strong>{mailbox.address}</strong>
                          <span className="admin-meta">{mailbox.name}</span>
                        </span>
                      </span>
                      <Badge variant={mailbox.active ? "success" : "warning"}>
                        {mailbox.active ? "Active" : "Disabled"}
                      </Badge>
                      <Switch
                        aria-label={`Toggle ${mailbox.address}`}
                        checked={mailbox.active}
                        onCheckedChange={(checked) => void setMailboxActive(mailbox, checked)}
                      />
                      <Button
                        variant="ghost"
                        shape="square"
                        size="sm"
                        aria-label={`Delete ${mailbox.address}`}
                        onClick={() => void deleteMailbox(mailbox)}
                      >
                        <TrashIcon size={14} />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}

              <form className="admin-mailbox-form" onSubmit={(event) => void saveMailbox(event)}>
                <h3 className="admin-subhead">Add mailbox</h3>
                <Input
                  label="Address"
                  placeholder="support@example.com"
                  value={mailboxForm.address}
                  onValueChange={(value) => setMailboxForm({ ...mailboxForm, address: value })}
                />
                <Input
                  label="Display name"
                  placeholder="Support"
                  value={mailboxForm.name}
                  onValueChange={(value) => setMailboxForm({ ...mailboxForm, name: value })}
                />
                <Input
                  label="Color"
                  value={mailboxForm.color}
                  onValueChange={(value) => setMailboxForm({ ...mailboxForm, color: value })}
                />
                <Switch
                  label="Active"
                  checked={mailboxForm.active ?? true}
                  onCheckedChange={(checked) => setMailboxForm({ ...mailboxForm, active: checked })}
                />
                <Button type="submit" disabled={busy || !mailboxForm.address.trim() || !mailboxForm.name.trim()}>
                  <PlusIcon size={14} /> Add mailbox
                </Button>
              </form>
            </div>
          ) : (
            <div className="conversation-empty">
              <div className="empty-orbit">
                <EnvelopeSimpleIcon size={30} />
              </div>
              <p className="eyebrow">Administration</p>
              <h2>Select a product</h2>
              <p>Manage Product/Domain onboarding and child mailbox addresses.</p>
            </div>
          )}
        </section>
      </div>

      {(showCreateForm || editingId !== null) && (
        <form className="admin-edit-form" onSubmit={(event) => void saveProduct(event)}>
          <h3>{editingId ? "Edit Product/Domain" : "New Product/Domain"}</h3>
          <p className="admin-edit-intro">
            {editingId
              ? "Update the product identity and AI guidance here. Email availability is managed from its setup panel."
              : "Start with the product identity. You can add mailboxes and complete email setup next."}
          </p>
          <Input
            label="Name"
            value={product.name}
            onValueChange={(value) => setProduct({ ...product, name: value })}
            error={product.name.trim() ? undefined : "Name is required"}
          />
          <Input
            label="Color"
            value={product.color}
            onValueChange={(value) => setProduct({ ...product, color: value })}
          />
          <InputArea
            label="AI instructions"
            rows={3}
            value={product.aiInstructions}
            onValueChange={(value) => setProduct({ ...product, aiInstructions: value })}
          />
          <Input
            label="AI tone"
            value={product.aiTone}
            onValueChange={(value) => setProduct({ ...product, aiTone: value })}
          />
          <Input
            label="Docs search scope"
            value={product.docsSearchScope ?? ""}
            onValueChange={(value) => setProduct({ ...product, docsSearchScope: value })}
          />
          <div className="admin-edit-actions">
            <Button type="submit" disabled={busy || !product.name.trim()}>
              {editingId ? "Save changes" : "Create product"}
            </Button>
            <Button
              variant="outline"
              type="button"
              onClick={() => {
                setEditingId(null);
                setShowCreateForm(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </main>
  );
}

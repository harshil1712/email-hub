import { Badge, Button, Empty, Field, Input, InputArea, Switch } from "@cloudflare/kumo";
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
  AdminMailbox,
  AdminProductDomain,
  AdminProductDomainDetail,
  MailboxInput,
  ProductDomainInput,
} from "../lib/api";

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

function fieldError(message: string | null): string | undefined {
  return message && message.length ? message : undefined;
}

export function AdminApp() {
  const navigate = useNavigate();
  const [domains, setDomains] = useState<AdminProductDomain[]>([]);
  const [selected, setSelected] = useState<AdminProductDomainDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Create/edit form state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [product, setProduct] = useState<ProductDomainInput>(EMPTY_PRODUCT);

  // Child mailbox form state
  const [mailboxForm, setMailboxForm] = useState<MailboxInput>(EMPTY_MAILBOX);

  const selectedProductDomainId = selected?.id ?? null;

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
    setBusy(true);
    setNotice(null);
    try {
      await api(`/api/admin/product-domains/${domainId}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      await Promise.all([loadDomains(), loadDetail(domainId)]);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to update product");
    } finally {
      setBusy(false);
    }
  }

  type DomainToggleKey =
  | "active"
  | "routingOnboarded"
  | "sendingOnboarded"
  | "spfVerified"
  | "dkimVerified"
  | "dmarcVerified";

  const domainStatusToggles: Array<{ key: DomainToggleKey; label: string }> = [
    { key: "active", label: "Active" },
    { key: "routingOnboarded", label: "Routing onboarded" },
    { key: "sendingOnboarded", label: "Sending onboarded" },
    { key: "spfVerified", label: "SPF verified" },
    { key: "dkimVerified", label: "DKIM verified" },
    { key: "dmarcVerified", label: "DMARC verified" },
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

  async function toggleMailbox(mailbox: AdminMailbox): Promise<void> {
    if (!selectedProductDomainId) return;
    setBusy(true);
    setNotice(null);
    try {
      await api(`/api/admin/mailboxes/${mailbox.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ active: !mailbox.active }),
      });
      await loadDetail(selectedProductDomainId);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Unable to update mailbox");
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

  const onboardedCount = domains.filter((d) => d.active && d.routingOnboarded && d.sendingOnboarded).length;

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
          <Badge variant="secondary">{onboardedCount}/{domains.length} online</Badge>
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
                        {domain.mailboxCount} mailbox{domain.mailboxCount === 1 ? "" : "s"} · {domain.unreadCount} unread
                      </span>
                    </span>
                    {!domain.active && <Badge variant="warning">Disabled</Badge>}
                    {domain.active && (!domain.routingOnboarded || !domain.sendingOnboarded) && (
                      <Badge variant="secondary">Onboarding</Badge>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="admin-detail-pane">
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

              <div className="admin-status-grid">
                {domainStatusToggles.map(({ key, label }) => (
                  <Switch
                    key={key}
                    label={label}
                    checked={Boolean(selected[key])}
                    onCheckedChange={(checked) => void updateDomain(selected.id, { [key]: checked })}
                  />
                ))}
              </div>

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
                        onCheckedChange={() => void toggleMailbox(mailbox)}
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
                <Field label="Address">
                  <Input
                    aria-label="Mailbox address"
                    placeholder="support@example.com"
                    value={mailboxForm.address}
                    onValueChange={(value) => setMailboxForm({ ...mailboxForm, address: value })}
                  />
                </Field>
                <Field label="Display name">
                  <Input
                    aria-label="Display name"
                    placeholder="Support"
                    value={mailboxForm.name}
                    onValueChange={(value) => setMailboxForm({ ...mailboxForm, name: value })}
                  />
                </Field>
                <Field label="Color">
                  <Input
                    aria-label="Color"
                    value={mailboxForm.color}
                    onValueChange={(value) => setMailboxForm({ ...mailboxForm, color: value })}
                  />
                </Field>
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
          <Field label="Name">
            <Input
              aria-label="Name"
              value={product.name}
              onValueChange={(value) => setProduct({ ...product, name: value })}
              error={fieldError(product.name.trim() ? null : "Name is required")}
            />
          </Field>
          <Field label="Color">
            <Input
              aria-label="Color"
              value={product.color}
              onValueChange={(value) => setProduct({ ...product, color: value })}
            />
          </Field>
          <Field label="AI instructions">
            <InputArea
              aria-label="AI instructions"
              rows={3}
              value={product.aiInstructions}
              onValueChange={(value) => setProduct({ ...product, aiInstructions: value })}
            />
          </Field>
          <Field label="AI tone">
            <Input
              aria-label="AI tone"
              value={product.aiTone}
              onValueChange={(value) => setProduct({ ...product, aiTone: value })}
            />
          </Field>
          <Field label="Docs search scope">
            <Input
              aria-label="Docs search scope"
              value={product.docsSearchScope ?? ""}
              onValueChange={(value) => setProduct({ ...product, docsSearchScope: value })}
            />
          </Field>
          <div className="admin-edit-toggles">
            <Switch label="Active" checked={product.active ?? true} onCheckedChange={(checked) => setProduct({ ...product, active: checked })} />
            <Switch label="Routing onboarded" checked={product.routingOnboarded ?? false} onCheckedChange={(checked) => setProduct({ ...product, routingOnboarded: checked })} />
            <Switch label="Sending onboarded" checked={product.sendingOnboarded ?? false} onCheckedChange={(checked) => setProduct({ ...product, sendingOnboarded: checked })} />
          </div>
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
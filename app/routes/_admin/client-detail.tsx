import { Form, redirect, useActionData, useSearchParams } from "react-router";
import { PLATFORMS, parsePlatform, platformLabel, usesCarePlugin } from "~/lib/platform";
import { SiteCheckCard, expiryText, type SiteCheckView } from "~/components/admin/site-check-card";
import { checkClientSite } from "~/lib/site-checks.server";
import type { FormEvent as ReactFormEvent } from "react";
import { ConfirmButton } from "~/components/ui/confirm-button";
import { CARE_PAUSED_KEY } from "~/lib/agent/jobs.server";
import { BACKUP_ISSUE_LABEL, backupIssues } from "~/lib/agent/backup-health";
import { clientSupportExpired, isContractExpired } from "~/lib/contract";
import { ConnectedSitesSection, type ConnectedSite } from "~/components/admin/connected-sites";
import { generatePairCode, sha256hex } from "~/lib/agent/crypto";
import { z } from "zod";
import { useState } from "react";
import { requireCoAdminOrAdmin, startImpersonation, generateMagicToken, evictUserCache } from "~/lib/auth.server";
import { createDB } from "~/lib/db.server";
import { generateId } from "~/lib/utils";
import { useT } from "~/lib/i18n";
import { sendTelegramNotificationForClient } from "~/lib/telegram.server";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Button } from "~/components/ui/button";
import { NativeSelect } from "~/components/ui/native-select";
import {
  FaTrash,
  FaArrowLeft,
  FaFileLines,
  FaTicket,
  FaGlobe,
  FaHouse,
  FaEnvelope,
  FaUserSecret,
  FaPaperPlane,
  FaCircleCheck,
  FaUser,
} from "react-icons/fa6";
import {
  normalizeClientCcEmailsInput,
  parseClientCcEmails,
  stringifyClientCcEmails,
} from "~/lib/client-cc";

export function meta() {
  return [{ title: "รายละเอียดลูกค้า — Admin" }];
}

const UpdateSchema = z.object({
  name: z.string().min(1, "กรุณาระบุชื่อ"),
  company_name: z.string().min(1, "กรุณาระบุชื่อบริษัท"),
  website_url: z.string().url("URL ไม่ถูกต้อง").optional().or(z.literal("")),
  package: z.enum(["basic", "standard", "premium"]),
  contract_start: z.string().optional(),
  contract_end: z.string().optional(),
  notes: z.string().optional(),
  cc_emails: z.string().optional(),
});

export async function loader({ request, params, context }: any) {
  const env = context.cloudflare.env;
  const currentUser = await requireCoAdminOrAdmin(request, env.DB, env.SESSIONPORTAL);
  const db = createDB(env.DB);

  const client = await db.getClientById(params.clientId);
  if (!client) throw new Response("Not Found", { status: 404 });

  let canImpersonate = false;
  if (currentUser.role === "co-admin") {
    const assignments = await db.listCoAdminClients(currentUser.id);
    const assignedClientIds = assignments.map((a: any) => a.client_id);
    if (!assignedClientIds.includes(client.id)) {
      throw new Response("You don't have access to this client", { status: 403 });
    }
  } else if (currentUser.role === "admin") {
    canImpersonate = true;
  }

  const user = await db.getUserById(client.user_id);
  const [reports, tickets, notes] = await Promise.all([
    db.listReportsByClient(client.id),
    db.listTicketsByClient(client.id),
    db.listCustomerNotes(client.id),
  ]);

  const carePausedP = context.cloudflare.env.SESSIONPORTAL.get(CARE_PAUSED_KEY);
  const ssoLogP = env.DB.prepare(
    "SELECT l.wp_email, l.outcome, l.created_at, s.site_url FROM sso_logins l JOIN sites s ON s.id = l.site_id WHERE l.client_id = ? ORDER BY l.created_at DESC LIMIT 8"
  ).bind(client.id).all() as Promise<D1Result<{ wp_email: string; outcome: string; created_at: number; site_url: string }>>;
  const siteCheckP = env.DB.prepare(
    "SELECT url, checked_at, http_status, response_ms, error, ssl_expires_at, domain_expires_at FROM site_checks WHERE client_id = ?"
  ).bind(client.id).first() as Promise<SiteCheckView | null>;
  const siteRows = await db.listSitesWithInventoryByClient(client.id);
  const sites: ConnectedSite[] = siteRows.map(({ secret_enc: _s, inventory_json, inventory_updated_at: _u, client_id: _c, ...row }) => {
    let inventory = null;
    try { inventory = inventory_json ? JSON.parse(inventory_json) : null; } catch { inventory = null; }
    return { ...row, inventory };
  });

  const siteJobs = await db.listSiteJobs({ site_ids: sites.map((x) => x.id), since: Math.floor(Date.now() / 1000) - 30 * 86400 });
  const carePaused = Boolean(await carePausedP);
  const ssoLog = (await ssoLogP).results;

  const nowS = Math.floor(Date.now() / 1000);
  const openTickets = tickets.filter((tk) => ["open", "in_progress", "waiting"].includes(tk.status));
  const latestReport = reports.slice().sort((a, b) => b.year * 12 + b.month - (a.year * 12 + a.month))[0] ?? null;
  const overview = {
    openTickets: openTickets.length,
    ticketsToday: tickets.filter((tk) => tk.created_at > nowS - 86400).length,
    recentTickets: tickets
      .slice()
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, 4)
      .map((tk) => ({ id: tk.id, title: tk.title, status: tk.status, updated_at: tk.updated_at })),
    latestReport: latestReport && { id: latestReport.id, year: latestReport.year, month: latestReport.month, status: latestReport.status },
    sites: sites.filter((st) => !st.revoked_at).map((st) => ({
      host: new URL(st.site_url).host,
      online: st.last_seen_at != null && nowS - st.last_seen_at < 3 * 3600,
      updates: st.inventory ? st.inventory.plugins.filter((pl) => pl.update_version).length + st.inventory.themes.filter((th) => th.update_version).length + (st.inventory.core_update ? 1 : 0) : 0,
      backupIssues: backupIssues(st.inventory, nowS),
    })),
    siteCheck: await siteCheckP,
    carePlugin: usesCarePlugin(client),
  };

  return {
    overview,
    ssoLog,
    sites,
    siteJobs,
    carePaused,
    appUrl: (env.APP_URL as string | undefined) || new URL(request.url).origin,
    client,
    user,
    reportsCount: reports.length,
    ticketsCount: tickets.length,
    notes,
    currentUser,
    canImpersonate,
  };
}

export async function action({ request, params, context }: any) {
  const env = context.cloudflare.env;
  const currentUser = await requireCoAdminOrAdmin(request, env.DB, env.SESSIONPORTAL);
  const db = createDB(env.DB);
  const client = await db.getClientById(params.clientId);
  if (!client) throw new Response("Not Found", { status: 404 });

  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  if (currentUser.role === "co-admin" && intent !== "add_note" && intent !== "delete_note") {
    throw new Response("Forbidden", { status: 403 });
  }

  if (intent === "site_pair_create") {
    const code = generatePairCode();
    const expires_at = Math.floor(Date.now() / 1000) + 15 * 60;
    await db.createSitePairCode({
      code_hash: await sha256hex(code),
      client_id: client.id,
      created_by: currentUser.id,
      expires_at,
    });
    return { pairCode: { code, expires_at } };
  }

  if (intent === "site_check_now") {
    if (!client.website_url) return { errors: { site_check: ["ยังไม่ได้ระบุเว็บไซต์"] } };
    try {
      new URL(client.website_url);
    } catch {
      return { errors: { site_check: ["URL ไม่ถูกต้อง"] } };
    }
    await checkClientSite(env, { id: client.id, company_name: client.company_name, website_url: client.website_url }, { lookups: true, notify: false });
    return redirect(`/admin/clients/${params.clientId}?tab=sites`);
  }

  if (intent === "site_revoke") {
    const siteId = String(formData.get("site_id") ?? "");
    await db.revokeSite(siteId, client.id, Math.floor(Date.now() / 1000));
    return { success: { site_revoked: true } };
  }

  if (intent === "update_internal") {
    const company_name = String(formData.get("company_name") ?? "").trim();
    const website_url = String(formData.get("website_url") ?? "").trim();
    if (!company_name) return { errors: { company_name: ["กรุณาระบุชื่อ"] } };
    if (website_url && !/^https?:\/\/\S+$/.test(website_url)) return { errors: { website_url: ["URL ไม่ถูกต้อง"] } };
    await db.updateClient(client.id, {
      company_name,
      website_url: website_url || null,
      platform: parsePlatform(formData.get("platform")),
      notes: String(formData.get("notes") ?? "").trim() || null,
    });
    await db.updateUser(client.user_id, { name: company_name });
    return redirect(`/admin/clients/${params.clientId}`);
  }

  if (intent === "set_ticket_block") {
    await env.DB.prepare("UPDATE clients SET ticket_block = ? WHERE id = ?").bind(formData.get("blocked") === "1" ? 1 : 0, client.id).run();
    return redirect(`/admin/clients/${params.clientId}`);
  }

  if (intent === "set_sso") {
    await env.DB.prepare("UPDATE clients SET sso_enabled = ? WHERE id = ?").bind(formData.get("enabled") === "1" ? 1 : 0, client.id).run();
    return redirect(`/admin/clients/${params.clientId}`);
  }

  if (intent === "set_kind") {
    const kind = formData.get("kind") === "internal" ? "internal" : "client";
    if (kind === "client") {
      // Becoming a client needs a real contact who can sign in.
      const email = String(formData.get("email") ?? "").trim().toLowerCase();
      const name = String(formData.get("name") ?? "").trim();
      if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return { errors: { kind_email: ["กรุณาระบุชื่อผู้ติดต่อและอีเมลที่ถูกต้อง"] } };
      }
      const existing = await db.getUserByEmail(email);
      if (existing && existing.id !== client.user_id) return { errors: { kind_email: ["อีเมลนี้มีในระบบแล้ว"] } };
      await db.updateUser(client.user_id, { email, name });
      await evictUserCache(env.SESSIONPORTAL, client.user_id);
    }
    await db.setClientKind(client.id, kind);
    return redirect(`/admin/clients/${params.clientId}`);
  }

  if (intent === "update_client") {
    const parsed = UpdateSchema.safeParse(Object.fromEntries(formData));
    const noContractEnd = formData.get("no_contract_end") === "1";

    if (!parsed.success) {
      return {
        errors: parsed.error.flatten().fieldErrors,
        noContractEnd,
        values: {
          name: String(formData.get("name") ?? ""),
          company_name: String(formData.get("company_name") ?? ""),
          website_url: String(formData.get("website_url") ?? ""),
          package: String(formData.get("package") ?? "standard"),
          contract_start: String(formData.get("contract_start") ?? ""),
          contract_end: String(formData.get("contract_end") ?? ""),
          notes: String(formData.get("notes") ?? ""),
          cc_emails: String(formData.get("cc_emails") ?? ""),
        },
      };
    }

    const { name, company_name, website_url, package: pkg, contract_start, contract_end, notes, cc_emails } = parsed.data;
    const normalizedCcEmails = normalizeClientCcEmailsInput(cc_emails);
    if (normalizedCcEmails.error) {
      return {
        errors: { cc_emails: [normalizedCcEmails.error] },
        noContractEnd,
        values: {
          name, company_name,
          website_url: website_url ?? "",
          package: pkg,
          contract_start: contract_start ?? "",
          contract_end: contract_end ?? "",
          notes: notes ?? "",
          cc_emails: cc_emails ?? "",
        },
      };
    }
    const user = await db.getUserById(client.user_id);
    if (!user) throw new Response("Not Found", { status: 404 });

    await db.updateUser(client.user_id, { name });
    await evictUserCache(env.SESSIONPORTAL, client.user_id);
    await db.updateClient(client.id, {
      company_name,
      website_url: website_url || null,
      platform: parsePlatform(formData.get("platform")),
      package: pkg,
      contract_start: contract_start || null,
      contract_end: noContractEnd ? null : contract_end || null,
      notes: notes || null,
      cc_emails: stringifyClientCcEmails(normalizedCcEmails.emails),
    });

    return redirect(`/admin/clients/${params.clientId}`);
  }

  if (intent === "update_email") {
    const newEmail = String(formData.get("email") ?? "").trim().toLowerCase();
    if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      return { errors: { email: ["อีเมลไม่ถูกต้อง / Invalid email"] } };
    }
    const existing = await db.getUserByEmail(newEmail);
    if (existing && existing.id !== client.user_id) {
      return { errors: { email: ["admin_change_email_duplicate"] }, emailDuplicate: true };
    }
    await db.updateUser(client.user_id, { email: newEmail });
    await evictUserCache(env.SESSIONPORTAL, client.user_id);
    return { success: { email_changed: true, email: newEmail } };
  }

  if (intent === "send_magic_link") {
    const user = await db.getUserById(client.user_id);
    if (!user?.email) throw new Response("No email", { status: 400 });

    const { id, token, expires_at } = generateMagicToken();
    await db.createMagicLinkToken({ id, user_id: user.id, token, expires_at, used: 0 });

    const origin = env.APP_URL || new URL(request.url).origin;
    const magicUrl = `${origin}/magic-link?token=${token}`;

    if (env.SEND_EMAIL) {
      const { sendMagicLinkEmail } = await import("~/lib/email.server");
      const { parseClientCcEmails } = await import("~/lib/client-cc");
      const ccRecipients = parseClientCcEmails(client.cc_emails).map((ccEmail: string) => ({ email: ccEmail }));
      context.cloudflare.ctx.waitUntil(
        sendMagicLinkEmail({
          to: user.email,
          toName: user.name,
          cc: ccRecipients.length > 0 ? ccRecipients : undefined,
          magicUrl,
          sendEmail: env.SEND_EMAIL,
          db,
          source: "admin_send_magic_link",
          lang: user.language === "en" ? "en" : "th",
        }).catch(console.error)
      );
    }

    return { success: { magic_link: true, email: user.email } };
  }

  if (intent === "impersonate") {
    if (currentUser.role !== "admin") {
      return { errors: { general: ["You don't have permission to impersonate clients"] } };
    }
    const sessionCookie = await startImpersonation(request, env.DB, env.SESSIONPORTAL, client.user_id, currentUser.id);
    return redirect("/dashboard", { headers: { "Set-Cookie": sessionCookie.serialize() } });
  }

  if (intent === "delete_client") {
    await db.softDeleteClient(client.id);
    return redirect("/admin/clients");
  }

  if (intent === "add_note") {
    const note = String(formData.get("note") ?? "").trim();
    if (!note) return { errors: { note: ["กรุณาระบุข้อความ"] } };

    await db.createCustomerNote({ id: generateId(), client_id: client.id, user_id: currentUser.id, note });

    const appUrl = env.APP_URL || new URL(request.url).origin;
    context.cloudflare.ctx.waitUntil(
      sendTelegramNotificationForClient({
        db, appUrl,
        notification: {
          title: `Internal Note Added - ${client.company_name}`,
          body: `${currentUser.name} (${currentUser.role}) added a note:\n\n${note.substring(0, 200)}${note.length > 200 ? "..." : ""}`,
          link: `/admin/clients/${client.id}`,
        },
        clientId: client.id,
      }).catch(console.error)
    );

    return { success: { note_added: true } };
  }

  if (intent === "delete_note") {
    const noteId = String(formData.get("note_id") ?? "");
    const note = await db.getCustomerNoteById(noteId);
    if (!note) return { errors: { general: ["Note not found"] } };
    if (currentUser.role !== "admin" && currentUser.role !== "co-admin" && note.user_id !== currentUser.id) {
      return { errors: { general: ["You don't have permission to delete this note"] } };
    }
    await db.deleteCustomerNote(noteId);
    return { success: { note_deleted: true } };
  }

  throw new Response("Bad Request", { status: 400 });
}

type ActionData = {
  errors?: Record<string, string[] | undefined>;
  noContractEnd?: boolean;
  values?: {
    name: string; company_name: string; website_url: string;
    package: string; contract_start: string; contract_end: string;
    notes: string; cc_emails: string;
  };
  emailDuplicate?: boolean;
  pairCode?: { code: string; expires_at: number };
  success?:
    | { site_revoked: true }
    | { magic_link: true; email: string }
    | { email_changed: true; email: string }
    | { note_added: true }
    | { note_deleted: true };
};

const packageStyles: Record<string, { badge: string; dot: string; label: string }> = {
  basic:    { badge: "bg-white/10 text-white",            dot: "bg-white/60",       label: "Basic" },
  standard: { badge: "bg-white/10 text-white",            dot: "bg-sky-400",        label: "Standard" },
  premium:  { badge: "bg-brand-yellow text-ink",          dot: "bg-ink",            label: "Premium" },
};

function getInitials(name: string) {
  return name.split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
}

const TICKET_STATUS_TH: Record<string, string> = {
  open: "เปิด", in_progress: "กำลังดำเนินการ", waiting: "รอลูกค้า", resolved: "แก้ไขแล้ว", closed: "ปิดแล้ว",
};

type Overview = {
  openTickets: number;
  ticketsToday: number;
  recentTickets: { id: string; title: string; status: string; updated_at: number }[];
  latestReport: { id: string; year: number; month: number; status: string } | null;
  sites: { host: string; online: boolean; updates: number; backupIssues: (keyof typeof BACKUP_ISSUE_LABEL)[] }[];
  siteCheck: SiteCheckView | null;
  carePlugin: boolean;
};

function StatCard({ label, value, hint, tone = "default", onClick }: {
  label: string; value: string; hint?: string; tone?: "default" | "warn" | "ok"; onClick?: () => void;
}) {
  const toneCls = tone === "warn" ? "text-[#B4541A]" : tone === "ok" ? "text-emerald-700" : "text-ink";
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={`rounded-[20px] border border-line bg-white p-5 text-left ${onClick ? "transition-colors hover:border-ink/30" : ""}`}
    >
      <p className="text-xs font-medium text-muted-ink">{label}</p>
      <p className={`mt-2 font-display text-[26px] font-bold leading-none tracking-[-0.02em] tabular-nums ${toneCls}`}>{value}</p>
      {hint && <p className="mt-2 text-xs text-muted-ink">{hint}</p>}
    </Tag>
  );
}

function OverviewTab({ overview, client, internal, onTab }: {
  overview: Overview; client: { contract_end: string | null; website_url: string | null; ticket_block?: number }; internal: boolean; onTab: (id: string) => void;
}) {
  const days = client.contract_end ? Math.ceil((Date.parse(`${client.contract_end}T23:59:59+07:00`) - Date.now()) / 86400000) : null;
  const expired = isContractExpired(client.contract_end);
  const sitesOnline = overview.sites.filter((s) => s.online).length;
  const updates = overview.sites.reduce((n, s) => n + s.updates, 0);
  const backupBad = overview.sites.filter((s) => s.backupIssues.length > 0);
  const months = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
  return (
    <div className="space-y-5">
      {Boolean(client.ticket_block) && (
        <div className="rounded-[20px] border border-[#F6D3B0] bg-[#FFF7EE] px-5 py-3.5 text-sm text-[#7A3410]">
          ระงับการเปิด ticket ของลูกค้ารายนี้อยู่ — ปลดได้ที่แท็บ “การเข้าถึง”
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {overview.carePlugin ? (<>
        <StatCard
          label="เว็บไซต์ออนไลน์"
          value={overview.sites.length ? `${sitesOnline}/${overview.sites.length}` : "—"}
          hint={overview.sites.length ? (updates ? `รออัปเดต ${updates} รายการ` : "อัปเดตครบ") : "ยังไม่เชื่อมปลั๊กอิน"}
          tone={overview.sites.length && sitesOnline < overview.sites.length ? "warn" : "default"}
          onClick={() => onTab("sites")}
        />
        <StatCard
          label="Backup"
          value={!overview.sites.length ? "—" : backupBad.length ? `${backupBad.length} เว็บมีปัญหา` : "ปกติ"}
          hint={backupBad[0] ? BACKUP_ISSUE_LABEL[backupBad[0].backupIssues[0]] : undefined}
          tone={backupBad.length ? "warn" : overview.sites.length ? "ok" : "default"}
          onClick={() => onTab("sites")}
        />
        </>) : (<>
          <StatCard
            label="เว็บไซต์"
            value={!overview.siteCheck ? "—" : overview.siteCheck.http_status != null && overview.siteCheck.http_status < 400 ? "ปกติ" : "ไม่ตอบ"}
            hint={overview.siteCheck?.response_ms != null ? `${overview.siteCheck.response_ms} ms` : overview.siteCheck?.error ?? "ยังไม่ได้ตรวจ"}
            tone={!overview.siteCheck ? "default" : overview.siteCheck.http_status != null && overview.siteCheck.http_status < 400 ? "ok" : "warn"}
            onClick={() => onTab("sites")}
          />
          <StatCard
            label="SSL / โดเมน"
            value={(() => {
              const now = Math.floor(Date.now() / 1000);
              const d = [overview.siteCheck?.ssl_expires_at, overview.siteCheck?.domain_expires_at].filter((x): x is number => x != null).map((x) => Math.floor((x - now) / 86400));
              return d.length ? `${Math.min(...d)} วัน` : "—";
            })()}
            hint={overview.siteCheck ? `SSL ${expiryText(overview.siteCheck.ssl_expires_at, Math.floor(Date.now() / 1000)).text.split(" (")[0]}` : undefined}
            tone={(() => {
              const now = Math.floor(Date.now() / 1000);
              const d = [overview.siteCheck?.ssl_expires_at, overview.siteCheck?.domain_expires_at].filter((x): x is number => x != null);
              return d.some((x) => x - now < 14 * 86400) ? "warn" : d.length ? "ok" : "default";
            })()}
            onClick={() => onTab("sites")}
          />
        </>)}
        {!internal && (
          <StatCard
            label="Ticket ที่เปิดอยู่"
            value={String(overview.openTickets)}
            hint={overview.ticketsToday ? `ใหม่ 24 ชม. ${overview.ticketsToday} เรื่อง` : undefined}
            tone={overview.openTickets ? "warn" : "default"}
          />
        )}
        {!internal && (
          <StatCard
            label="สัญญา"
            value={!client.contract_end ? "รายเดือน" : expired ? "หมดอายุ" : `${days} วัน`}
            hint={client.contract_end ? `สิ้นสุด ${client.contract_end}` : "ไม่มีวันหมดอายุ"}
            tone={expired || (days !== null && days <= 30) ? "warn" : "default"}
          />
        )}
      </div>

      {!internal && (
        <div className="grid gap-5 lg:grid-cols-[1.4fr_1fr]">
          <section className="rounded-[20px] border border-line bg-white">
            <div className="flex items-center justify-between border-b border-line-soft px-5 py-3.5">
              <p className="text-sm font-semibold text-ink">Ticket ล่าสุด</p>
              <a href="/admin/tickets" className="text-xs font-semibold text-muted-ink hover:text-ink">ดูทั้งหมด</a>
            </div>
            {overview.recentTickets.length === 0 ? (
              <p className="px-5 py-6 text-sm text-muted-ink">ยังไม่มี ticket</p>
            ) : (
              <ul className="divide-y divide-line-soft">
                {overview.recentTickets.map((tk) => (
                  <li key={tk.id}>
                    <a href={`/admin/tickets/${tk.id}`} className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-paper/60">
                      <span className="min-w-0 truncate text-sm text-ink">{tk.title}</span>
                      <span className="shrink-0 rounded-full bg-paper px-2.5 py-0.5 text-[11px] font-semibold text-ink-soft">{TICKET_STATUS_TH[tk.status] ?? tk.status}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="rounded-[20px] border border-line bg-white p-5">
            <p className="text-sm font-semibold text-ink">รายงานล่าสุด</p>
            {overview.latestReport ? (
              <a href={`/admin/reports/${overview.latestReport.id}`} className="mt-3 block rounded-[14px] bg-paper px-4 py-3 hover:bg-paper-deep">
                <span className="block text-[15px] font-semibold text-ink">{months[overview.latestReport.month - 1]} {overview.latestReport.year + 543}</span>
                <span className="text-xs text-muted-ink">{overview.latestReport.status === "published" ? "เผยแพร่แล้ว" : "ร่าง"}</span>
              </a>
            ) : (
              <p className="mt-3 text-sm text-muted-ink">ยังไม่มีรายงาน</p>
            )}
            <a href="/admin/reports/new" className="mt-3 inline-flex h-9 items-center rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-black">สร้างรายงาน</a>
          </section>
        </div>
      )}

      {overview.sites.length > 0 && (
        <section className="rounded-[20px] border border-line bg-white">
          <div className="flex items-center justify-between border-b border-line-soft px-5 py-3.5">
            <p className="text-sm font-semibold text-ink">เว็บไซต์</p>
            <button type="button" onClick={() => onTab("sites")} className="text-xs font-semibold text-muted-ink hover:text-ink">จัดการ</button>
          </div>
          <ul className="divide-y divide-line-soft">
            {overview.sites.map((st) => (
              <li key={st.host} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-sm">
                <span className="flex items-center gap-2 text-ink">
                  <span className={`h-2 w-2 rounded-full ${st.online ? "bg-emerald-500" : "bg-[#E0622A]"}`} />
                  {st.host}
                </span>
                <span className="text-xs text-muted-ink">
                  {st.updates ? `รออัปเดต ${st.updates}` : "อัปเดตครบ"}
                  {st.backupIssues.length > 0 && <span className="text-[#B4541A]"> · {BACKUP_ISSUE_LABEL[st.backupIssues[0]]}</span>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function TicketBlockCard({ blocked, ticketsToday }: { blocked: boolean; ticketsToday: number }) {
  return (
    <SectionCard
      title="การเปิด ticket"
      subtitle={`ลูกค้าเปิด ticket ได้ไม่เกิน 5 เรื่องต่อชั่วโมง และ 15 เรื่องต่อวัน (ทั้งจาก portal และ wp-admin) · 24 ชม. ล่าสุด ${ticketsToday} เรื่อง`}
      action={
        <Form method="post">
          <input type="hidden" name="intent" value="set_ticket_block" />
          <input type="hidden" name="blocked" value={blocked ? "0" : "1"} />
          {blocked ? (
            <button type="submit" className="inline-flex h-8 items-center rounded-full bg-ink px-3.5 text-xs font-semibold text-white hover:bg-black">
              ปลดการระงับ
            </button>
          ) : (
            <ConfirmButton
              message="ระงับไม่ให้ลูกค้ารายนี้เปิด ticket ใหม่? ticket เดิมยังตอบกันได้ตามปกติ"
              confirmLabel="ระงับ"
              destructive
              className="inline-flex h-8 items-center rounded-full border border-line bg-white px-3.5 text-xs font-semibold text-destructive hover:bg-[#FFF7EE]"
            >
              ระงับการเปิด ticket
            </ConfirmButton>
          )}
        </Form>
      }
    >
      <p className={`text-sm ${blocked ? "text-[#B4541A] font-semibold" : "text-muted-ink"}`}>
        {blocked ? "ระงับอยู่ — ลูกค้าเปิด ticket ใหม่ไม่ได้ทั้งจาก portal และจากเว็บไซต์" : "เปิด ticket ได้ตามปกติ"}
      </p>
    </SectionCard>
  );
}

const SSO_OUTCOME: Record<string, string> = {
  issued: "ออกตั๋วแล้ว",
  used: "เข้าสู่ระบบสำเร็จ",
  email_mismatch: "อีเมลไม่ตรง — ปฏิเสธ",
  disabled: "ปิดอยู่ — ปฏิเสธ",
  not_client: "ไม่ใช่ลูกค้า — ปฏิเสธ",
  rate_limited: "ขอถี่เกิน — ปฏิเสธ",
  verify_sent: "ส่งอีเมลยืนยันครั้งแรกแล้ว",
  verified: "ยืนยันอีเมลแล้ว — เข้าสู่ระบบ",
};

function SsoCard({ enabled, log }: { enabled: boolean; log: Array<{ wp_email: string; outcome: string; created_at: number; site_url: string }> }) {
  return (
    <SectionCard
      title="เข้าสู่ระบบจาก wp-admin"
      subtitle="ลูกค้ากดปุ่มใน widget ของเว็บตัวเองแล้วเข้า portal ได้ทันที เฉพาะผู้ใช้ WordPress ที่อีเมลตรงกับบัญชีลูกค้าหรือ CC · session อยู่ได้ 8 ชม."
      action={
        <Form method="post">
          <input type="hidden" name="intent" value="set_sso" />
          <input type="hidden" name="enabled" value={enabled ? "0" : "1"} />
          <button type="submit" className={`inline-flex h-8 items-center rounded-full px-3.5 text-xs font-semibold transition-colors ${enabled ? "bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-600/20" : "border border-line bg-white text-muted-ink hover:text-ink"}`}>
            {enabled ? "เปิดอยู่ · กดเพื่อปิด" : "ปิดอยู่ · กดเพื่อเปิด"}
          </button>
        </Form>
      }
    >
      {log.length === 0 ? (
        <p className="text-xs text-muted-ink">ยังไม่มีการใช้งาน</p>
      ) : (
        <ul className="divide-y divide-line-soft text-xs">
          {log.map((l, i) => (
            <li key={i} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0 truncate text-ink">{l.wp_email} <span className="text-muted-ink">· {new URL(l.site_url).host}</span></span>
              <span className={["used", "issued", "verified", "verify_sent"].includes(l.outcome) ? "text-emerald-700" : "text-[#B4541A]"}>
                {SSO_OUTCOME[l.outcome] ?? l.outcome} · {new Date(l.created_at * 1000).toLocaleString("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function KindSwitch({ internal, error }: { internal: boolean; error?: string }) {
  const [open, setOpen] = useState(Boolean(error));
  return (
    <SectionCard
      title="ประเภท"
      subtitle={internal
        ? "เว็บในเครือ: แอดมินดูแลคนเดียว ไม่มีอีเมล บัญชีลูกค้า สัญญา หรือรายงานประจำเดือน"
        : "ลูกค้า: มีบัญชีเข้า portal สัญญา และรายงานประจำเดือน"}
    >
      {internal ? (
        open ? (
          <Form method="post" className="space-y-3">
            <input type="hidden" name="intent" value="set_kind" />
            <input type="hidden" name="kind" value="client" />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="kind_name">ชื่อผู้ติดต่อ</Label>
                <Input id="kind_name" name="name" required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="kind_email">อีเมลผู้ติดต่อ</Label>
                <Input id="kind_email" name="email" type="email" required />
              </div>
            </div>
            {error && <p className="text-[#B4541A] text-xs">{error}</p>}
            <p className="text-xs text-muted-ink">หลังเปลี่ยน ตั้งค่าแพ็กเกจ สัญญา และส่งลิงก์เข้าระบบได้ในหน้านี้ ระบบยังไม่ส่งอีเมลใด ๆ ทันที</p>
            <div className="flex gap-2">
              <Button type="submit" size="sm">เปลี่ยนเป็นลูกค้า</Button>
              <button type="button" onClick={() => setOpen(false)} className="text-xs font-semibold text-muted-ink hover:text-ink px-2">ยกเลิก</button>
            </div>
          </Form>
        ) : (
          <button type="button" onClick={() => setOpen(true)}
            className="inline-flex h-9 items-center rounded-full border border-line bg-white px-4 text-[13px] font-semibold text-ink hover:bg-paper transition-colors">
            เปลี่ยนเป็นลูกค้า
          </button>
        )
      ) : (
        <Form method="post">
          <input type="hidden" name="intent" value="set_kind" />
          <input type="hidden" name="kind" value="internal" />
          <ConfirmButton
            message="เปลี่ยนเป็นเว็บในเครือ? จะไม่นับเป็นลูกค้า ไม่ต้องทำรายงานประจำเดือน และไม่ส่งอีเมลแจ้งเตือนสัญญา บัญชีผู้ใช้เดิมยังอยู่ (เปลี่ยนกลับได้)"
            confirmLabel="เปลี่ยนเป็นเว็บในเครือ"
            className="inline-flex h-9 items-center rounded-full border border-line bg-white px-4 text-[13px] font-semibold text-ink hover:bg-paper transition-colors"
          >
            เปลี่ยนเป็นเว็บในเครือ
          </ConfirmButton>
        </Form>
      )}
    </SectionCard>
  );
}

function SectionCard({ title, subtitle, children, action }: {
  title: string; subtitle?: string; children: React.ReactNode; action?: React.ReactNode;
}) {
  return (
    <div className="rounded-[20px] border border-line bg-white overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-line-soft">
        <div className="min-w-0">
          <p className="text-[16px] font-semibold text-ink">{title}</p>
          {subtitle && <p className="text-xs text-muted-ink mt-0.5">{subtitle}</p>}
        </div>
        {action}
      </div>
      <div className="p-5">{children}</div>
    </div>
  );
}

function fieldCls(extra = "") {
  return `w-full h-10 rounded-xl border border-line bg-white px-3.5 text-sm focus:outline-none focus:ring-2 focus:ring-ink/10 focus:border-ink/40 transition ${extra}`;
}

export default function AdminClientDetailPage({ loaderData }: any) {
  const {
    client,
    user,
    reportsCount,
    ticketsCount,
    notes,
    currentUser,
    canImpersonate,
    sites = [],
    siteJobs = [],
    ssoLog = [],
    carePaused = false,
    overview,
    appUrl,
  } = loaderData;
  const { t } = useT();
  const actionData = useActionData() as ActionData | undefined;
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get("tab") ?? "overview";
  const activeTab = client.kind === "internal" && requestedTab === "access" ? "details" : requestedTab;
  const isViewOnly = currentUser.role === "co-admin";
  const isAdmin = currentUser.role === "admin";
  const { lang } = useT();

  const v = actionData?.values ?? {
    name: user?.name ?? "",
    company_name: client.company_name,
    website_url: client.website_url ?? "",
    package: client.package,
    contract_start: client.contract_start ?? "",
    contract_end: client.contract_end ?? "",
    notes: client.notes ?? "",
    cc_emails: parseClientCcEmails(client.cc_emails).join(", "),
  };

  const errors = actionData?.errors;
  const noContractEndInitial =
    actionData?.noContractEnd !== undefined ? actionData.noContractEnd : !client.contract_end;
  const [noContractEnd, setNoContractEnd] = useState(noContractEndInitial);
  const formKey = `${client.id}-${actionData?.errors ? "err" : "ok"}`;

  const emailChanged   = actionData?.success && "email_changed" in actionData.success;
  const magicLinkSent  = actionData?.success && "magic_link" in actionData.success;
  const noteAdded      = actionData?.success && "note_added" in actionData.success;
  const currentEmail   = emailChanged ? (actionData!.success as any).email : user?.email ?? "";

  const pkg = packageStyles[client.package] ?? packageStyles.standard;
  const initials = getInitials(client.company_name);

  const internal = client.kind === "internal";
  const tabs = [
    { id: "overview", label: lang === "th" ? "ภาพรวม" : "Overview", icon: <FaHouse className="text-[10px]" /> },
    { id: "sites", label: lang === "th" ? `เว็บไซต์ (${overview.sites.length})` : `Websites (${overview.sites.length})`, icon: <FaGlobe className="text-[10px]" /> },
    { id: "details", label: lang === "th" ? (internal ? "ข้อมูลเว็บ" : "ข้อมูลลูกค้า") : "Details", icon: <FaUser className="text-[10px]" /> },
    ...(internal ? [] : [{ id: "access", label: lang === "th" ? "การเข้าถึง" : "Access", icon: <FaUserSecret className="text-[10px]" /> }]),
    { id: "notes", label: lang === "th" ? `บันทึก${notes.length ? ` (${notes.length})` : ""}` : "Notes", icon: <FaFileLines className="text-[10px]" /> },
  ];

  return (
    <div className="space-y-6">
      {/* ── Breadcrumb ── */}
      <div>
        <a
          href="/admin/clients"
          className="inline-flex items-center gap-1.5 text-sm text-muted-ink hover:text-ink transition-colors mb-3"
        >
          <FaArrowLeft className="text-[10px]" />
          {t("admin_back_clients")}
        </a>

        {/* Hero header */}
        <div className="rounded-[24px] bg-ink text-white p-5 sm:p-7">
          <div className="flex flex-col sm:flex-row sm:items-start gap-4">
            {/* Avatar + identity */}
            <div className="flex items-center gap-4 flex-1 min-w-0">
              <span className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-[14px] bg-brand-yellow text-ink text-lg font-semibold`}>
                {initials}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h1 className="text-[24px] md:text-[30px] font-bold tracking-[-0.02em] text-white leading-tight">{client.company_name}</h1>
                  {internal ? (
                    <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-brand-yellow text-ink">เว็บในเครือ</span>
                  ) : (
                  <span className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-0.5 rounded-full ${pkg.badge}`}>
                    <span className={`h-1.5 w-1.5 rounded-full ${pkg.dot}`} />
                    {t(`admin_pkg_${client.package}` as any)}
                  </span>
                  )}
                  {isViewOnly && (
                    <span className="text-xs font-semibold text-[#6B5B00] bg-[#FFF6C2] px-2.5 py-0.5 rounded-full">
                      {t("view_only")}
                    </span>
                  )}
                </div>
                <div className="flex items-center flex-wrap gap-x-3 gap-y-1 mt-1.5">
                  {!internal && (<>
                  <span className="text-sm text-white/70">{user?.name ?? "—"}</span>
                  <span className="text-white/30 hidden sm:inline">·</span>
                  <span className="flex items-center gap-1 text-sm text-white/70 min-w-0 break-all">
                    <FaEnvelope className="text-[10px] text-white/50" />
                    {currentEmail || "—"}
                  </span>
                  </>)}
                  {client.website_url && (
                    <>
                      <span className="text-white/30 hidden sm:inline">·</span>
                      <a
                        href={client.website_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-1 text-sm text-brand-yellow hover:underline underline-offset-4 truncate max-w-[220px]"
                      >
                        <FaGlobe className="text-[10px]" />
                        {client.website_url.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                      </a>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Stats */}
            <div className="flex gap-3 shrink-0 w-full sm:w-auto">
              <div className="flex-1 sm:flex-none rounded-[16px] bg-white/[0.06] px-4 py-3 min-w-[120px] flex items-center gap-3">
                <span className="hidden">
                  <FaFileLines className="text-xs" />
                </span>
                <div>
                  <p className="font-display text-[34px] font-bold tracking-[-0.03em] tabular-nums text-brand-yellow leading-none">{reportsCount}</p>
                  <p className="text-xs text-white/60 mt-1.5">{t("admin_reports_total")}</p>
                </div>
              </div>
              <div className="flex-1 sm:flex-none rounded-[16px] bg-white/[0.06] px-4 py-3 min-w-[120px] flex items-center gap-3">
                <span className="hidden">
                  <FaTicket className="text-xs" />
                </span>
                <div>
                  <p className="font-display text-[34px] font-bold tracking-[-0.03em] tabular-nums text-brand-yellow leading-none">{ticketsCount}</p>
                  <p className="text-xs text-white/60 mt-1.5">{t("admin_tickets_total_label")}</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ── Tab Navigation ── */}
      <div className="inline-flex max-w-full overflow-x-auto rounded-full bg-[#ECEAE3] p-[3px]">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setSearchParams({ tab: tab.id })}
            className={`flex items-center gap-2 h-9 px-4 rounded-full text-[13px] font-medium whitespace-nowrap transition-all ${
              activeTab === tab.id
                ? "bg-white text-ink shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                : "text-muted-ink hover:text-ink"
            }`}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {/* ── Tab Content ── */}
      {activeTab === "overview" && (
        <OverviewTab overview={overview} client={client} internal={internal} onTab={(id) => setSearchParams({ tab: id })} />
      )}

      {activeTab === "sites" && (
        <SiteCheckCard
          check={overview.siteCheck}
          websiteUrl={client.website_url}
          platformLabel={platformLabel(client.platform)}
          carePlugin={overview.carePlugin}
          canCheck={!isViewOnly}
        />
      )}

      {(activeTab === "sites" || actionData?.pairCode) && (overview.carePlugin || sites.length > 0) && (
        <ConnectedSitesSection
          sites={sites}
          canManage={isAdmin}
          pairCode={actionData?.pairCode}
          appUrl={appUrl}
          jobs={siteJobs}
          paused={carePaused}
          supportExpired={clientSupportExpired(client)}
        />
      )}

      {activeTab === "details" && (
        <div className="space-y-5">
          {internal && (
            <Form method="post">
              <input type="hidden" name="intent" value="update_internal" />
              <SectionCard
                title="ข้อมูลเว็บในเครือ"
                action={!isViewOnly ? <Button type="submit" size="sm">{t("save")}</Button> : undefined}
              >
                <div className="grid grid-cols-1 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="company_name">ชื่อเว็บ / แบรนด์</Label>
                    <Input id="company_name" name="company_name" defaultValue={client.company_name} required disabled={isViewOnly} />
                    {errors?.company_name && <p className="text-[#B4541A] text-xs">{errors.company_name[0]}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="website_url">{t("admin_client_new_website")}</Label>
                    <Input id="website_url" name="website_url" type="url" defaultValue={client.website_url ?? ""} placeholder="https://example.com" disabled={isViewOnly} />
                    {errors?.website_url && <p className="text-[#B4541A] text-xs">{errors.website_url[0]}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="platform">แพลตฟอร์มเว็บไซต์</Label>
                    <NativeSelect id="platform" name="platform" defaultValue={client.platform ?? "wordpress"} disabled={isViewOnly}>
                      {PLATFORMS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                    </NativeSelect>
                    {!isViewOnly && <p className="text-xs text-muted-ink">ปลั๊กอินดูแลเว็บ อัปเดต และ backup ใช้กับ WordPress เท่านั้น แพลตฟอร์มอื่นจะเช็กเว็บล่ม SSL และโดเมนให้ทุกวัน</p>}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="notes">{t("admin_client_new_notes")}</Label>
                    <textarea id="notes" name="notes" rows={2} defaultValue={client.notes ?? ""} disabled={isViewOnly}
                      className="w-full rounded-[14px] border border-line bg-white px-3.5 py-2.5 text-sm text-ink placeholder:text-faint-ink focus:outline-none focus:ring-2 focus:ring-ink/10 focus:border-ink/40 resize-none transition" />
                  </div>
                </div>
              </SectionCard>
            </Form>
          )}

          {/* Edit form */}
          {!internal && (
          <Form method="post" key={formKey}>
            <input type="hidden" name="intent" value="update_client" />
            <SectionCard
              title={t("admin_client_edit_heading")}
              action={
                !isViewOnly ? (
                  <Button type="submit" size="sm">
                    {t("save")}
                  </Button>
                ) : undefined
              }
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="name">{t("admin_client_new_name")}</Label>
                  <Input id="name" name="name" defaultValue={v.name} required disabled={isViewOnly}
                    className={isViewOnly ? "bg-paper text-muted-ink" : ""} />
                  {errors?.name && <p className="text-[#B4541A] text-xs">{errors.name[0]}</p>}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="company_name">{t("admin_client_new_company_name")}</Label>
                  <Input id="company_name" name="company_name" defaultValue={v.company_name} required disabled={isViewOnly}
                    className={isViewOnly ? "bg-paper text-muted-ink" : ""} />
                  {errors?.company_name && <p className="text-[#B4541A] text-xs">{errors.company_name[0]}</p>}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="website_url">{t("admin_client_new_website")}</Label>
                  <Input id="website_url" name="website_url" type="url" defaultValue={v.website_url}
                    placeholder="https://example.com" disabled={isViewOnly}
                    className={isViewOnly ? "bg-paper text-muted-ink" : ""} />
                  {errors?.website_url && <p className="text-[#B4541A] text-xs">{errors.website_url[0]}</p>}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="platform">แพลตฟอร์มเว็บไซต์</Label>
                  <NativeSelect id="platform" name="platform" defaultValue={client.platform ?? "wordpress"} disabled={isViewOnly}>
                    {PLATFORMS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                  </NativeSelect>
                  {!isViewOnly && <p className="text-xs text-muted-ink">ปลั๊กอินดูแลเว็บ อัปเดต และ backup ใช้กับ WordPress เท่านั้น แพลตฟอร์มอื่นจะเช็กเว็บล่ม SSL และโดเมนให้ทุกวัน</p>}
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="cc_emails">CC Email <span className="text-muted-ink font-normal">(สูงสุด 5)</span></Label>
                  <textarea id="cc_emails" name="cc_emails" rows={2} defaultValue={v.cc_emails}
                    placeholder="cc1@example.com, cc2@example.com" disabled={isViewOnly}
                    className={`w-full rounded-[14px] border border-line bg-white px-3.5 py-2.5 text-sm text-ink placeholder:text-faint-ink focus:outline-none focus:ring-2 focus:ring-ink/10 focus:border-ink/40 resize-none transition ${isViewOnly ? "bg-paper text-muted-ink" : ""}`} />
                  <p className="text-xs text-muted-ink">คั่นด้วย comma หรือขึ้นบรรทัดใหม่</p>
                  {errors?.cc_emails && <p className="text-[#B4541A] text-xs">{errors.cc_emails[0]}</p>}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="package">{t("settings_package_label")}</Label>
                  <NativeSelect id="package" name="package" defaultValue={v.package} disabled={isViewOnly}
                    className={isViewOnly ? "bg-paper text-muted-ink" : ""}>
                    <option value="basic">{t("admin_pkg_basic")}</option>
                    <option value="standard">{t("admin_pkg_standard")}</option>
                    <option value="premium">{t("admin_pkg_premium")}</option>
                  </NativeSelect>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="contract_start">{t("admin_client_new_contract_start")}</Label>
                  <Input id="contract_start" name="contract_start" type="date" defaultValue={v.contract_start}
                    disabled={isViewOnly} className={isViewOnly ? "bg-paper text-muted-ink" : ""} />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="contract_end">{t("admin_client_new_contract_end")}</Label>
                  <Input id="contract_end" name="contract_end" type="date" defaultValue={v.contract_end}
                    disabled={noContractEnd || isViewOnly}
                    className={(noContractEnd || isViewOnly) ? "bg-paper text-muted-ink" : ""} />
                  <label className="mt-2 inline-flex items-center gap-2 text-xs text-ink-soft cursor-pointer select-none">
                    <input type="checkbox" name="no_contract_end" value="1"
                      checked={noContractEnd} onChange={(e) => setNoContractEnd(e.target.checked)}
                      disabled={isViewOnly} className="rounded accent-ink h-4 w-4" />
                    {t("admin_client_new_monthly_no_end")}
                  </label>
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="notes">{t("admin_client_new_notes")}</Label>
                  <textarea id="notes" name="notes" rows={2} defaultValue={v.notes} disabled={isViewOnly}
                    className={`w-full rounded-[14px] border border-line bg-white px-3.5 py-2.5 text-sm text-ink placeholder:text-faint-ink focus:outline-none focus:ring-2 focus:ring-ink/10 focus:border-ink/40 resize-none transition ${isViewOnly ? "bg-paper text-muted-ink" : ""}`} />
                </div>
              </div>
            </SectionCard>
          </Form>
          )}

          {isAdmin && <KindSwitch internal={internal} error={(errors as any)?.kind_email?.[0]} />}

          {/* Danger zone */}
          {!isViewOnly && (
            <div className="rounded-[20px] border border-[#F6D3B0] bg-[#FFF7EE] p-5 flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-sm font-semibold text-[#7A3410]">{t("admin_client_delete_title")}</p>
                <p className="text-xs text-[#B4541A] mt-0.5">{t("admin_client_delete_desc")}</p>
              </div>
              <Form method="post" className="shrink-0">
                <input type="hidden" name="intent" value="delete_client" />
                <ConfirmButton message={t("admin_client_delete_confirm")} confirmLabel={t("admin_client_delete_btn")} destructive
                  className="inline-flex h-10 items-center gap-1.5 rounded-full bg-destructive px-5 text-[13px] font-semibold text-white hover:bg-destructive/90 transition-colors">
                  <FaTrash className="text-xs" />
                  {t("admin_client_delete_btn")}
                </ConfirmButton>
              </Form>
            </div>
          )}
        </div>
      )}

      {activeTab === "access" && (
        <div className="space-y-5">
          {isAdmin && <TicketBlockCard blocked={Boolean(client.ticket_block)} ticketsToday={overview.ticketsToday} />}
          {isAdmin && <SsoCard enabled={Boolean(client.sso_enabled)} log={ssoLog} />}
          {/* Account access */}
          {!isViewOnly && (
            <SectionCard title={t("admin_change_email_title")} subtitle={t("admin_change_email_desc")}>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Change email */}
                <div className="space-y-3">
                  <p className="text-xs font-medium text-ink-soft">{t("admin_change_email_title")}</p>
                  {emailChanged && (
                    <p className="flex items-center gap-2 text-xs font-medium text-emerald-700 bg-emerald-50 rounded-xl px-3 py-2">
                      <FaCircleCheck />
                      {t("admin_change_email_success")} — {(actionData!.success as any).email}
                    </p>
                  )}
                  {errors?.email && (
                    <p className="text-xs font-medium text-[#B4541A] bg-[#FDE7DA] rounded-xl px-3 py-2">
                      {actionData?.emailDuplicate ? t("admin_change_email_duplicate") : errors.email[0]}
                    </p>
                  )}
                  <Form method="post" className="space-y-2">
                    <input type="hidden" name="intent" value="update_email" />
                    <Input name="email" type="email" defaultValue={currentEmail} required placeholder="email@example.com" />
                    <Button type="submit" className="w-full">
                      <FaEnvelope className="text-xs" />
                      {t("admin_change_email_btn")}
                    </Button>
                  </Form>
                </div>

                {/* Send magic link */}
                <div className="space-y-3">
                  <p className="text-xs font-medium text-ink-soft">{t("admin_send_magic_link_title")}</p>
                  <p className="text-xs text-muted-ink">{t("admin_send_magic_link_desc")}</p>
                  {magicLinkSent && (
                    <p className="flex items-center gap-2 text-xs font-medium text-emerald-700 bg-emerald-50 rounded-xl px-3 py-2">
                      <FaCircleCheck />
                      {t("admin_send_magic_link_success")} — {(actionData!.success as any).email}
                    </p>
                  )}
                  <Form method="post">
                    <input type="hidden" name="intent" value="send_magic_link" />
                    <Button type="submit" className="w-full">
                      <FaPaperPlane className="text-xs" />
                      {t("admin_send_magic_link_btn")}
                    </Button>
                  </Form>
                </div>
              </div>
            </SectionCard>
          )}

          {/* Impersonate */}
          {canImpersonate && (
            <div className="rounded-[20px] bg-brand-yellow text-ink p-5 sm:p-6 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-ink text-brand-yellow shrink-0">
                  <FaUserSecret />
                </span>
                <div>
                  <p className="text-[16px] font-semibold text-ink">{t("admin_impersonate_title")}</p>
                  <p className="text-xs text-ink/70 mt-0.5">{t("admin_impersonate_desc")}</p>
                </div>
              </div>
              <Form method="post" className="shrink-0">
                <input type="hidden" name="intent" value="impersonate" />
                <button type="submit"
                  className="inline-flex h-10 items-center rounded-full bg-ink px-5 text-[13px] font-semibold text-white hover:bg-black transition-colors whitespace-nowrap">
                  {t("admin_impersonate_btn")}
                </button>
              </Form>
            </div>
          )}
        </div>
      )}

      {activeTab === "notes" && (
        <div className="rounded-[20px] border border-line bg-white overflow-hidden">
          <div className="flex items-center justify-between px-5 py-4 border-b border-line-soft">
            <div>
              <p className="text-[16px] font-semibold text-ink">Internal Notes</p>
              <p className="text-xs text-muted-ink mt-0.5">บันทึกภายใน สำหรับ Admin และ Co-Admin</p>
            </div>
            <span className="text-xs font-bold text-ink bg-brand-yellow px-2 py-0.5 rounded-full tabular-nums">
              {notes.length}
            </span>
          </div>

          {/* Add note */}
          <div className="p-4 border-b border-line-soft bg-paper/50">
            <Form method="post" className="space-y-2" key={`note-${notes.length}`}>
              <input type="hidden" name="intent" value="add_note" />
              <textarea name="note" rows={3} placeholder="เพิ่มบันทึกใหม่..."
                className="rounded-[14px] border border-line bg-white w-full px-3.5 py-2.5 text-sm text-ink placeholder:text-faint-ink focus:outline-none focus:ring-2 focus:ring-ink/10 focus:border-ink/40 resize-none transition" />
              {actionData?.errors?.note && (
                <p className="text-xs text-[#B4541A]">{actionData.errors.note[0]}</p>
              )}
              {noteAdded && (
                <p className="flex items-center gap-1.5 text-xs text-emerald-700">
                  <FaCircleCheck className="text-[10px]" /> บันทึกเพิ่มแล้ว
                </p>
              )}
              <div className="flex justify-end">
                <Button type="submit" size="sm">
                  เพิ่มบันทึก
                </Button>
              </div>
            </Form>
          </div>

          {/* Notes list */}
          <div className="divide-y divide-[#F4F2EC] max-h-[500px] overflow-y-auto">
            {notes.length === 0 ? (
              <div className="py-10 text-center">
                <p className="text-xs text-muted-ink">ยังไม่มีบันทึก</p>
              </div>
            ) : (
              notes.map((note: any) => {
                const isAdmin = note.user_role === "admin";
                return (
                  <div key={note.id} className="p-4 hover:bg-paper/50 transition-colors">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 mb-1.5 flex-wrap">
                          <span className="text-xs font-medium text-ink-soft truncate">{note.user_name}</span>
                          <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-semibold ${
                            isAdmin ? "bg-ink text-white" : "bg-emerald-50 text-emerald-700"
                          }`}>
                            {isAdmin ? "Admin" : "Co-Admin"}
                          </span>
                        </div>
                        <p className="text-sm text-ink-soft whitespace-pre-wrap leading-relaxed">{note.note}</p>
                        <p className="text-[11px] text-muted-ink mt-1.5">
                          {new Date(note.created_at * 1000).toLocaleString("th-TH")}
                        </p>
                      </div>
                      {(currentUser.role === "admin" || currentUser.role === "co-admin" || note.user_id === currentUser.id) && (
                        <Form method="post" className="shrink-0">
                          <input type="hidden" name="intent" value="delete_note" />
                          <input type="hidden" name="note_id" value={note.id} />
                          <ConfirmButton message="ลบบันทึกนี้?" confirmLabel="ลบบันทึก" destructive
                            className="inline-flex h-10 w-10 items-center justify-center rounded-full text-faint-ink hover:text-[#B4541A] hover:bg-[#FDE7DA] transition-colors"
                            title="ลบบันทึก">
                            <FaTrash className="text-[10px]" />
                          </ConfirmButton>
                        </Form>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
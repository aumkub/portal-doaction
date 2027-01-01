import { redirect, Form, useSearchParams } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/clients-new";
import { generateId } from "~/lib/utils";
import { requireAdmin, generateMagicToken } from "~/lib/auth.server";
import { createDB } from "~/lib/db.server";
import { sendMagicLinkEmail } from "~/lib/email.server";
import { normalizeClientCcEmailsInput, stringifyClientCcEmails } from "~/lib/client-cc";
import PageHeader from "~/components/layout/PageHeader";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Button } from "~/components/ui/button";
import { NativeSelect } from "~/components/ui/native-select";
import { useT } from "~/lib/i18n";
import { useState } from "react";
import { PLATFORMS, parsePlatform } from "~/lib/platform";

export function meta() {
  return [{ title: "เพิ่มลูกค้าใหม่ — Admin" }];
}

const InternalSchema = z.object({
  company_name: z.string().trim().min(1, "กรุณาระบุชื่อ"),
  website_url:  z.string().url("URL ไม่ถูกต้อง").optional().or(z.literal("")),
  notes:        z.string().optional(),
});

const Schema = z.object({
  name:            z.string().min(1, "กรุณาระบุชื่อ"),
  email:           z.string().email("อีเมลไม่ถูกต้อง"),
  company_name:    z.string().min(1, "กรุณาระบุชื่อบริษัท"),
  website_url:     z.string().url("URL ไม่ถูกต้อง").optional().or(z.literal("")),
  package:         z.enum(["basic", "standard", "premium"]),
  contract_start:  z.string().optional(),
  contract_end:    z.string().optional(),
  notes:           z.string().optional(),
  cc_emails:       z.string().optional(),
  send_invite:     z.coerce.boolean().default(true),
});

export async function loader({ request, context }: Route.LoaderArgs) {
  await requireAdmin(request, context.cloudflare.env.DB, context.cloudflare.env.SESSIONPORTAL);
  return null;
}

export async function action({ request, context }: Route.ActionArgs) {
  const env = context.cloudflare.env;
  await requireAdmin(request, env.DB, env.SESSIONPORTAL);
  const db = createDB(env.DB);

  const formData = await request.formData();
  if (formData.get("kind") === "internal") {
    const parsedInternal = InternalSchema.safeParse(Object.fromEntries(formData));
    if (!parsedInternal.success) return { errors: parsedInternal.error.flatten().fieldErrors };
    const { company_name, website_url, notes } = parsedInternal.data;
    const clientId = generateId();
    const userId = generateId();
    // clients.user_id is required; internal sites get a placeholder user that
    // has no reachable email, so nobody can request a sign-in link for it.
    // One batch: either both rows exist or neither (no orphan user on failure).
    try {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO users (id, email, name, role, team_type, avatar_url, created_at, updated_at) VALUES (?, ?, ?, 'client', 'co-admin', NULL, unixepoch(), unixepoch())"
        ).bind(userId, `internal-${clientId}@internal.invalid`, company_name),
        env.DB.prepare(
          "INSERT INTO clients (id, user_id, company_name, website_url, package, notes, kind, platform) VALUES (?, ?, ?, ?, 'basic', ?, 'internal', ?)"
        ).bind(clientId, userId, company_name, website_url || null, notes || null, parsePlatform(formData.get("platform"))),
      ]);
    } catch (e) {
      console.error("[clients-new] internal create failed", e);
      return { errors: { company_name: ["บันทึกไม่สำเร็จ ลองอีกครั้ง"] } };
    }
    return redirect(`/admin/clients/${clientId}`);
  }
  const parsed = Schema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    return { errors: parsed.error.flatten().fieldErrors };
  }

  const { name, email, company_name, website_url, package: pkg,
          contract_start, contract_end, notes, cc_emails, send_invite } = parsed.data;
  const noContractEnd = formData.get("no_contract_end") === "1";
  const normalizedCcEmails = normalizeClientCcEmailsInput(cc_emails);
  if (normalizedCcEmails.error) {
    return { errors: { cc_emails: [normalizedCcEmails.error] } };
  }

  // Check existing email
  const existing = await db.getUserByEmail(email);
  if (existing) return { errors: { email: ["อีเมลนี้มีในระบบแล้ว"] } };

  const userId = generateId();
  const clientId = generateId();

  await db.createUser({ id: userId, email, name, role: "client", avatar_url: null, password_hash: null });
  await db.createClient({
    id: clientId,
    user_id: userId,
    company_name,
    website_url: website_url || null,
    cc_emails: stringifyClientCcEmails(normalizedCcEmails.emails),
    package: pkg,
    contract_start: contract_start || null,
    contract_end: noContractEnd ? null : (contract_end || null),
    notes: notes || null,
    kind: "client",
    platform: parsePlatform(formData.get("platform")),
  });

  // Send magic-link invite email
  if (send_invite) {
    if (!env.SEND_EMAIL) {
      console.error("[clients-new] SEND_EMAIL binding not configured");
    } else {
      try {
        const { id, token, expires_at } = generateMagicToken();
        await db.createMagicLinkToken({ id, user_id: userId, token, expires_at, used: 0 });
        const origin = env.APP_URL || new URL(request.url).origin;
        await sendMagicLinkEmail({
          to: email,
          toName: name,
          magicUrl: `${origin}/magic-link?token=${token}`,
          sendEmail: env.SEND_EMAIL,
          db,
          source: "admin_client_invite",
        });
      } catch (err) {
        console.error("[clients-new] invite email failed:", err);
      }
    }
  }

  return redirect(`/admin/clients`);
}

export default function AdminClientsNewPage({ actionData }: Route.ComponentProps) {
  const errors = (actionData as { errors?: Record<string, string[]> })?.errors;
  const { t } = useT();
  const [noContractEnd, setNoContractEnd] = useState(false);
  const [searchParams] = useSearchParams();
  const [kind, setKind] = useState<"client" | "internal">(searchParams.get("kind") === "internal" ? "internal" : "client");
  const internal = kind === "internal";

  return (
    <div className="space-y-6 max-w-2xl">
      <PageHeader
        title={internal ? "เพิ่มเว็บในเครือ" : t("admin_client_new_title")}
        breadcrumbs={[
          { label: t("admin_breadcrumb_admin"), href: "/admin/clients" },
          { label: t("admin_breadcrumb_clients"), href: "/admin/clients" },
          { label: t("admin_breadcrumb_new") },
        ]}
      />

      <Form method="post" className="space-y-6">
        <input type="hidden" name="kind" value={kind} />
        <div className="grid grid-cols-2 gap-3" role="radiogroup" aria-label="ประเภท">
          {([
            { v: "client" as const, title: "ลูกค้า", desc: "มีบัญชีเข้า portal, สัญญา, รายงานประจำเดือน" },
            { v: "internal" as const, title: "เว็บในเครือ", desc: "แอดมินดูแลคนเดียว ไม่มีอีเมล สัญญา หรือรายงาน" },
          ]).map((o) => (
            <button
              key={o.v}
              type="button"
              role="radio"
              aria-checked={kind === o.v}
              onClick={() => setKind(o.v)}
              className={`rounded-[18px] border bg-white p-4 text-left transition-colors ${
                kind === o.v ? "border-ink ring-1 ring-ink" : "border-line hover:border-ink/30"
              }`}
            >
              <span className="block text-sm font-semibold text-ink">{o.title}</span>
              <span className="mt-1 block text-xs text-muted-ink">{o.desc}</span>
            </button>
          ))}
        </div>

        {!internal && (
        <section className="rounded-[20px] border border-line bg-white p-5 sm:p-6 space-y-4">
          <h2 className="text-[16px] font-semibold text-ink">
            {t("admin_client_new_contact")}
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="name">{t("admin_client_new_name")}</Label>
              <Input id="name" name="name" placeholder="สมชาย ใจดี" required />
              {errors?.name && <p className="text-[#B4541A] text-xs">{errors.name[0]}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="email">{t("settings_email_label")}</Label>
              <Input id="email" name="email" type="email" placeholder="client@example.com" required />
              {errors?.email && <p className="text-[#B4541A] text-xs">{errors.email[0]}</p>}
            </div>
          </div>
        </section>
        )}

        <section className="rounded-[20px] border border-line bg-white p-5 sm:p-6 space-y-4">
          <h2 className="text-[16px] font-semibold text-ink">
            {internal ? "ข้อมูลเว็บในเครือ" : t("admin_client_new_company")}
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="company_name">{internal ? "ชื่อเว็บ / แบรนด์" : t("admin_client_new_company_name")}</Label>
              <Input id="company_name" name="company_name" placeholder={internal ? "เช่น do action Blog" : "บริษัท ตัวอย่าง จำกัด"} required />
              {errors?.company_name && <p className="text-[#B4541A] text-xs">{errors.company_name[0]}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="website_url">{t("admin_client_new_website")}</Label>
              <Input id="website_url" name="website_url" type="url" placeholder="https://example.com" />
              {errors?.website_url && <p className="text-[#B4541A] text-xs">{errors.website_url[0]}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="platform">แพลตฟอร์มเว็บไซต์</Label>
              <NativeSelect id="platform" name="platform" defaultValue="wordpress">
                {PLATFORMS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </NativeSelect>
            </div>
            {!internal && (<>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="cc_emails">CC Email (สูงสุด 5)</Label>
              <textarea
                id="cc_emails"
                name="cc_emails"
                rows={2}
                placeholder="cc1@example.com, cc2@example.com"
                className="w-full rounded-[14px] border border-line bg-white px-3.5 py-2.5 text-sm text-ink placeholder:text-faint-ink focus:outline-none focus:ring-2 focus:ring-ink/10 focus:border-ink/40 resize-none"
              />
              <p className="text-xs text-muted-ink">คั่นด้วย comma หรือขึ้นบรรทัดใหม่</p>
              {errors?.cc_emails && <p className="text-[#B4541A] text-xs">{errors.cc_emails[0]}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="package">{t("settings_package_label")}</Label>
              <NativeSelect id="package" name="package" defaultValue="standard">
                <option value="basic">{t("admin_pkg_basic")}</option>
                <option value="standard">{t("admin_pkg_standard")}</option>
                <option value="premium">{t("admin_pkg_premium")}</option>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="contract_start">{t("admin_client_new_contract_start")}</Label>
              <Input id="contract_start" name="contract_start" type="date" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="contract_end">{t("admin_client_new_contract_end")}</Label>
              <Input
                id="contract_end"
                name="contract_end"
                type="date"
                disabled={noContractEnd}
              />
              <label className="mt-2 inline-flex items-center gap-2 text-xs text-ink-soft">
                <input
                  type="checkbox"
                  name="no_contract_end"
                  value="1"
                  checked={noContractEnd}
                  onChange={(e) => setNoContractEnd(e.target.checked)}
                  className="rounded accent-ink h-4 w-4"
                />
                {t("admin_client_new_monthly_no_end")}
              </label>
            </div>
            </>)}
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="notes">{t("admin_client_new_notes")}</Label>
              <textarea id="notes" name="notes" rows={2}
                className="w-full rounded-[14px] border border-line bg-white px-3.5 py-2.5 text-sm text-ink placeholder:text-faint-ink focus:outline-none focus:ring-2 focus:ring-ink/10 focus:border-ink/40 resize-none" />
            </div>
          </div>
        </section>

        {!internal && (
        <div className="flex items-center gap-3 rounded-[20px] border border-line bg-white px-5 py-4 min-h-[56px]">
          <input id="send_invite" name="send_invite" type="checkbox" defaultChecked
            className="rounded accent-ink h-4 w-4" />
          <label htmlFor="send_invite" className="text-sm text-ink-soft">
            {t("admin_client_new_invite")}
          </label>
        </div>
        )}

        <div className="flex flex-wrap justify-end gap-3">
          <a href="/admin/clients"
            className="inline-flex h-10 items-center rounded-full border border-line bg-white px-5 text-[13px] font-semibold text-ink hover:bg-paper transition-colors">
            {t("cancel")}
          </a>
          <Button type="submit">
            {internal ? "เพิ่มเว็บในเครือ" : t("admin_client_new_submit")}
          </Button>
        </div>
      </Form>
    </div>
  );
}

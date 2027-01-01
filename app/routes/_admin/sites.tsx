import { useEffect, useState } from "react";
import { AutoSiteControls, AutoUpdatePanel, UpdateAllBar, type AutoUpdateRunView } from "~/components/admin/auto-update-panel";
import { getAutoUpdateConfig, saveAutoUpdateConfig, startAutoUpdateRun } from "~/lib/agent/auto-update.server";
import { levelAllowed, parseSkip, type AutoUpdateLevel } from "~/lib/agent/auto-update-rules";
import { jobReason } from "~/lib/agent/job-reason";
import { platformLabel } from "~/lib/platform";
import { Form, Link, useActionData, useLoaderData, useNavigation, useRevalidator, useSearchParams } from "react-router";
import { backupIssues } from "~/lib/agent/backup-health";
import { pendingUpdates as offeredUpdates } from "~/lib/agent/update-level";
import type { Route } from "./+types/sites";
import { requireAdmin, requireCoAdminOrAdmin } from "~/lib/auth.server";
import { createDB } from "~/lib/db.server";
import { ONLINE_WINDOW_S, SILENT_AFTER_S, SiteCard, type ConnectedSite } from "~/components/admin/connected-sites";
import { CARE_PAUSED_KEY, lastWake, nextNightWindow, queueJobs, wakeSite, type JobRequest, type WakeRecord } from "~/lib/agent/jobs.server";
import { InventorySchema } from "~/lib/agent/inventory";
import { clientSupportExpired } from "~/lib/contract";
import { ConfirmButton } from "~/components/ui/confirm-button";

export function meta() {
  return [{ title: "เว็บไซต์ — Admin" }];
}

type SiteWithClient = ConnectedSite & { client: { id: string; name: string }; internal: boolean; expired: boolean; auto_update?: number; auto_update_skip?: string | null };

export async function loader({ request, context }: Route.LoaderArgs) {
  const env = context.cloudflare.env;
  const user = await requireCoAdminOrAdmin(request, env.DB, env.SESSIONPORTAL);
  const db = createDB(env.DB);
  let rows = await db.listAllSitesWithInventory();
  // Co-admins see only the clients assigned to them, read-only.
  if (user.role !== "admin") {
    const assigned = new Set((await db.listCoAdminClients(user.id)).map((a) => a.client_id));
    rows = rows.filter((r) => assigned.has(r.client_id));
  }
  const sites: SiteWithClient[] = rows.map(
    ({ secret_enc: _s, inventory_json, client_id, client_company, client_kind, client_contract_end, ...row }) => {
      let inventory = null;
      try { inventory = inventory_json ? JSON.parse(inventory_json) : null; } catch { inventory = null; }
      return {
        ...row, inventory, client: { id: client_id, name: client_company }, internal: client_kind === "internal",
        expired: clientSupportExpired({ kind: client_kind, contract_end: client_contract_end }),
      };
    },
  );
  const now = Math.floor(Date.now() / 1000);
  const unconnectedP = env.DB.prepare(
    `SELECT c.id, c.company_name, c.website_url, c.kind, c.contract_end FROM clients c
     WHERE c.deleted_at IS NULL AND c.platform = 'wordpress' AND NOT EXISTS (SELECT 1 FROM sites s WHERE s.client_id = c.id AND s.revoked_at IS NULL)
     ORDER BY c.kind DESC, c.company_name`
  ).all<{ id: string; company_name: string; website_url: string | null; kind: string; contract_end: string | null }>();
  // Websites not on WordPress: no care plugin, only the hourly site check.
  const otherP = env.DB.prepare(
    `SELECT c.id, c.company_name, c.website_url, c.kind, c.platform, sc.http_status, sc.error, sc.checked_at, sc.ssl_expires_at, sc.domain_expires_at
     FROM clients c LEFT JOIN site_checks sc ON sc.client_id = c.id
     WHERE c.deleted_at IS NULL AND c.platform != 'wordpress'
     ORDER BY c.company_name`
  ).all<{ id: string; company_name: string; website_url: string | null; kind: string; platform: string; http_status: number | null; error: string | null; checked_at: number | null; ssl_expires_at: number | null; domain_expires_at: number | null }>();
  const [jobs, pausedRaw] = await Promise.all([
    db.listSiteJobs({ site_ids: sites.map((x) => x.id), since: now - 30 * 86400, limit: 300 }),
    env.SESSIONPORTAL.get(CARE_PAUSED_KEY),
  ]);
  const paused = Boolean(pausedRaw);
  // Why recent jobs failed or rolled back, shown on the board without opening each log.
  const badIds = jobs.filter((j) => (j.status === "failed" || j.status === "rolled_back") && (j.finished_at ?? 0) > now - 86400).slice(0, 60).map((j) => j.id);
  const reasons: Record<string, string> = {};
  if (badIds.length) {
    const { results } = await env.DB
      .prepare(`SELECT id, log FROM site_jobs WHERE id IN (${badIds.map(() => "?").join(",")})`)
      .bind(...badIds)
      .all<{ id: string; log: string | null }>();
    for (const r of results) reasons[r.id] = jobReason(r.log);
  }
  const waiting = [...new Set(jobs.filter((j) => j.status === "queued" && j.not_before <= now).map((j) => j.site_id))];
  const wakes = Object.fromEntries(await Promise.all(waiting.map(async (id) => [id, await lastWake(env, id)] as const)));
  // Clients and in-house records with no connected site yet (plugin not installed or paired).
  let unconnected = (await unconnectedP).results;
  let otherPlatforms = (await otherP).results;
  if (user.role !== "admin") {
    const assigned = new Set((await db.listCoAdminClients(user.id)).map((a) => a.client_id));
    unconnected = unconnected.filter((c) => assigned.has(c.id));
    otherPlatforms = otherPlatforms.filter((c) => assigned.has(c.id));
  }
  const [autoConfig, autoRuns] = await Promise.all([
    getAutoUpdateConfig(env),
    env.DB.prepare(
      "SELECT id, trigger, started_at, sites, queued, finished_at, summary, ai_analysis, skipped FROM auto_update_runs ORDER BY started_at DESC LIMIT 5"
    ).all<AutoUpdateRunView>().then((r) => r.results).catch(() => [] as AutoUpdateRunView[]),
  ]);
  return {
    autoConfig, autoRuns, aiEnabled: Boolean(env.ANTHROPIC_API_KEY),
    sites, jobs, paused, now, wakes, reasons, canManage: user.role === "admin",
    unconnected: unconnected.map((c) => ({ ...c, expired: clientSupportExpired(c) })),
    otherPlatforms,
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const env = context.cloudflare.env;
  // Remote updates, the fleet-wide stop switch and wakes are admin-only.
  const user = await requireAdmin(request, env.DB, env.SESSIONPORTAL);
  const db = createDB(env.DB);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  if (intent === "care_pause") {
    await env.SESSIONPORTAL.put(CARE_PAUSED_KEY, JSON.stringify({ by: user.id, at: Date.now() }));
    const cancelled = await db.cancelAllQueuedSiteJobs();
    return { ok: `หยุดทั้งหมดแล้ว ยกเลิกงานที่รออยู่ ${cancelled} รายการ (งานที่กำลังทำอยู่จะทำต่อจนจบและ rollback ถ้าพัง)` };
  }
  if (intent === "care_resume") {
    await env.SESSIONPORTAL.delete(CARE_PAUSED_KEY);
    return { ok: "เปิดการอัปเดตจากระยะไกลแล้ว" };
  }
  if (intent === "job_cancel") {
    await db.cancelSiteJob(String(form.get("job_id") ?? ""));
    return { ok: "ยกเลิกแล้ว" };
  }
  if (intent === "site_stop") {
    const site = await db.getSiteById(String(form.get("site_id") ?? ""));
    if (!site) return { error: "ไม่พบเว็บไซต์" };
    const n = await db.cancelQueuedSiteJobsForSite(site.id, "หยุดโดยแอดมิน");
    return { ok: `หยุด ${new URL(site.site_url).host} แล้ว ยกเลิกงานที่รอคิว ${n} รายการ` };
  }
  if (intent === "site_refresh") {
    const site = await db.getSiteById(String(form.get("site_id") ?? ""));
    if (!site || site.revoked_at) return { error: "ไม่พบเว็บไซต์" };
    // Each wake makes the client server do work; at most one per site per minute.
    const rlKey = `wake-rl:${site.id}`;
    if (await env.SESSIONPORTAL.get(rlKey)) return { error: "เพิ่งขอไป รอ 1 นาทีแล้วลองใหม่" };
    await env.SESSIONPORTAL.put(rlKey, "1", { expirationTtl: 60 });
    const invRow = await env.DB.prepare("SELECT json FROM site_inventory WHERE site_id = ?").bind(site.id).first<{ json: string }>();
    const home = invRow ? (JSON.parse(invRow.json) as { home_url?: string }).home_url : site.site_url;
    const ok = await wakeSite(env, site, home ?? site.site_url);
    return ok ? { ok: "ขอข้อมูลใหม่แล้ว" } : { error: "ติดต่อเว็บไม่ได้" };
  }
  if (intent === "wake_queued") {
    if (await env.SESSIONPORTAL.get(CARE_PAUSED_KEY)) return { error: "ระบบถูกหยุดอยู่ กด “เปิดการอัปเดต” ก่อน" };
    // Manual nudge for every site that has due jobs waiting; same 1-per-minute limit as a single refresh.
    const { results } = await env.DB
      .prepare(
        `SELECT DISTINCT s.id, s.secret_enc, s.site_url, i.json FROM site_jobs j
         JOIN sites s ON s.id = j.site_id LEFT JOIN site_inventory i ON i.site_id = s.id
         WHERE j.status = 'queued' AND j.not_before <= ? AND s.revoked_at IS NULL`
      )
      .bind(Math.floor(Date.now() / 1000))
      .all<{ id: string; secret_enc: string; site_url: string; json: string | null }>();
    if (results.length === 0) return { error: "ไม่มีเว็บที่มีงานรอคิว" };
    const outcome = await Promise.all(results.map(async (r) => {
      const rlKey = `wake-rl:${r.id}`;
      if (await env.SESSIONPORTAL.get(rlKey)) return "skipped";
      await env.SESSIONPORTAL.put(rlKey, "1", { expirationTtl: 60 });
      const home = r.json ? (JSON.parse(r.json) as { home_url?: string }).home_url : undefined;
      return (await wakeSite(env, r, home ?? r.site_url)) ? "ok" : "failed";
    }));
    const ok = outcome.filter((o) => o === "ok").length;
    const failed = outcome.filter((o) => o === "failed").length;
    const skipped = outcome.length - ok - failed;
    const msg = `ปลุกสำเร็จ ${ok} เว็บ${failed ? ` · ไม่สำเร็จ ${failed}` : ""}${skipped ? ` · ข้าม ${skipped} (เพิ่งปลุกไป)` : ""}`;
    return failed && !ok ? { error: msg } : { ok: msg };
  }
  if (intent === "auto_config") {
    const level = String(form.get("level") ?? "minor");
    await saveAutoUpdateConfig(env, {
      enabled: form.get("enabled") === "1",
      days: form.getAll("days").map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
      hour: Math.min(23, Math.max(0, Number(form.get("hour")) || 0)),
      level: (["patch", "minor", "all"].includes(level) ? level : "minor") as AutoUpdateLevel,
      core: form.get("core") === "1",
    });
    return { ok: "บันทึกการตั้งค่าอัปเดตอัตโนมัติแล้ว" };
  }
  if (intent === "auto_site_toggle") {
    const site = await db.getSiteById(String(form.get("site_id") ?? ""));
    if (!site || site.revoked_at) return { error: "ไม่พบเว็บไซต์" };
    const on = form.get("enabled") === "1";
    await env.DB.prepare("UPDATE sites SET auto_update = ? WHERE id = ?").bind(on ? 1 : 0, site.id).run();
    return { ok: `${new URL(site.site_url).host}: ${on ? "เปิด" : "ปิด"}อัปเดตอัตโนมัติแล้ว` };
  }
  if (intent === "auto_site_skip") {
    const site = await db.getSiteById(String(form.get("site_id") ?? ""));
    if (!site || site.revoked_at) return { error: "ไม่พบเว็บไซต์" };
    const skip = [...new Set(form.getAll("skip").map(String).filter((v) => /^(plugin|theme|core):[\w.@/-]{1,200}$/.test(v)))].slice(0, 200);
    await env.DB.prepare("UPDATE sites SET auto_update_skip = ? WHERE id = ?").bind(skip.length ? JSON.stringify(skip) : null, site.id).run();
    return { ok: `บันทึกรายการห้ามอัปอัตโนมัติของ ${new URL(site.site_url).host} แล้ว (${skip.length} รายการ)` };
  }
  if (intent === "update_all") {
    const r = await startAutoUpdateRun(env, {
      trigger: "manual", userId: user.id, allSites: true, ctx: context.cloudflare.ctx,
      rules: { level: form.get("level") === "all" ? "all" : "minor", core: form.get("core") === "1" },
    });
    if ("error" in r) return { error: r.error };
    const skippedNote = r.skipped.length ? ` · ข้าม ${r.skipped.length} เว็บ (${r.skipped.slice(0, 3).map((x) => `${x.host}: ${x.reason}`).join(", ")})` : "";
    return r.queued
      ? { ok: `เริ่มอัปเดต ${r.queued} รายการ ใน ${r.sites} เว็บ${skippedNote} · เสร็จแล้วจะสรุปทาง Telegram` }
      : { ok: `ไม่มีรายการที่ต้องอัปเดต${skippedNote}` };
  }
  if (intent === "auto_run_now" || intent === "auto_run_site") {
    const siteId = intent === "auto_run_site" ? String(form.get("site_id") ?? "") : undefined;
    const r = await startAutoUpdateRun(env, {
      trigger: "manual", userId: user.id, siteIds: siteId ? [siteId] : undefined, ctx: context.cloudflare.ctx,
    });
    if ("error" in r) return { error: r.error };
    const skippedNote = r.skipped.length ? ` · ข้าม ${r.skipped.length} เว็บ (${r.skipped.slice(0, 3).map((x) => `${x.host}: ${x.reason}`).join(", ")})` : "";
    return r.queued
      ? { ok: `เริ่มอัปเดต ${r.queued} รายการ ใน ${r.sites} เว็บ${skippedNote} · เสร็จแล้วจะสรุปทาง Telegram` }
      : { ok: `ไม่มีรายการที่ต้องอัปตามกฎ${skippedNote}` };
  }
  if (intent === "jobs_queue") {
    if (await env.SESSIONPORTAL.get(CARE_PAUSED_KEY)) return { error: "ระบบถูกหยุดอยู่ กด “เปิดการอัปเดต” ก่อน" };
    const siteId = String(form.get("site_id") ?? "");
    const site = await db.getSiteById(siteId);
    if (!site || site.revoked_at) return { error: "ไม่พบเว็บไซต์" };
    if (!site.last_seen_at || Math.floor(Date.now() / 1000) - site.last_seen_at > SILENT_AFTER_S) {
      return { error: "เว็บนี้ขาดการติดต่อเกิน 3 ชม. ยังสั่งอัปเดตไม่ได้" };
    }
    const invRow = await env.DB.prepare("SELECT json FROM site_inventory WHERE site_id = ?").bind(siteId).first<{ json: string }>();
    const inv = invRow ? InventorySchema.safeParse(JSON.parse(invRow.json)) : null;
    if (!inv?.success) return { error: "ยังไม่มีข้อมูลเว็บไซต์" };
    if (!inv.data.file_mods_allowed) return { error: "เว็บนี้ปิดการแก้ไขไฟล์ อัปเดตจากระยะไกลไม่ได้" };
    const owner = await db.getClientById(site.client_id);
    if (owner && clientSupportExpired(owner)) return { error: "สัญญาดูแลของลูกค้ารายนี้หมดอายุแล้ว — ต่ออายุก่อนจึงอัปเดตได้" };
    const items: JobRequest[] = form.getAll("item").flatMap((v) => {
      const [kind, ...rest] = String(v).split(":");
      const slug = rest.join(":");
      return (kind === "plugin" || kind === "theme" || kind === "core") && slug ? [{ kind, slug }] : [];
    });
    const now = Math.floor(Date.now() / 1000);
    const night = form.get("window") === "night";
    const queued = await queueJobs({
      env, siteId, inventory: inv.data, items, userId: user.id, notBefore: night ? nextNightWindow(now) : 0,
    });
    if (queued === 0) return { error: "ไม่มีรายการที่อัปเดตได้ (อาจอยู่ในคิวแล้ว)" };
    if (!night) context.cloudflare.ctx.waitUntil(wakeSite(env, site, inv.data.home_url));
    return { ok: night ? `ตั้งเวลา ${queued} รายการ ทำช่วง 01:00–05:00` : `เริ่มอัปเดต ${queued} รายการ` };
  }
  return { error: "unknown intent" };
}

type Filter = "all" | "updates" | "major" | "silent" | "backup" | "internal";
const FILTERS: Filter[] = ["all", "updates", "major", "silent", "backup", "internal"];

function pendingUpdates(site: ConnectedSite) {
  const inv = site.inventory;
  if (!inv) return 0;
  return (
    (inv.core_update ? 1 : 0) +
    inv.plugins.filter((p) => p.update_version).length +
    inv.themes.filter((t) => t.update_version).length
  );
}

function ago(seconds: number): string {
  if (seconds < 3600) return `${Math.max(1, Math.floor(seconds / 60))} นาที`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)} ชม.`;
  return `${Math.floor(seconds / 86400)} วัน`;
}

/** One compact line per site; the full card opens inline on click. */
type SiteActivity = { running: string | null; queued: number; done: number };

function Spinner() {
  return <span className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-ink/20 border-t-ink" aria-hidden="true" />;
}

function SiteRow({ site, now, activity, wake, oldestQueued, open, onToggle, children }: {
  site: SiteWithClient; now: number; activity: SiteActivity | null; wake: WakeRecord | null; oldestQueued: number;
  open: boolean; onToggle: () => void; children: React.ReactNode;
}) {
  const working = Boolean(activity && (activity.running || activity.queued));
  // Queued for a while with nothing running: say why, so nobody waits blind.
  const stalled = Boolean(activity && !activity.running && activity.queued && now - oldestQueued > 180);
  const stallText = !stalled
    ? null
    : wake && !wake.ok
      ? `ปลุกเว็บไม่สำเร็จ (${wake.detail}) — เว็บจะมารับงานเองเมื่อมีคนเข้าเว็บ หรือในรอบเช็กถัดไป ไม่เกิน 15 นาที`
      : "เว็บยังไม่มารับงาน — จะมารับเองเมื่อมีคนเข้าเว็บ หรือในรอบเช็กถัดไป ไม่เกิน 15 นาที";
  const inv = site.inventory;
  const offered = inv ? offeredUpdates(inv) : [];
  const majors = offered.filter((u) => u.level === "major").length;
  const silentFor = site.last_seen_at ? now - site.last_seen_at : null;
  const online = silentFor !== null && silentFor < SILENT_AFTER_S;
  const backup = backupIssues(inv, now);
  const lastBackup = inv?.backup?.last_at ? now - inv.backup.last_at : null;
  return (
    <li className={`relative transition-colors ${working ? "bg-brand-yellow/15" : open ? "bg-paper/40" : ""}`}>
      {working && <span className="absolute inset-y-0 left-0 w-1 animate-pulse bg-brand-yellow" aria-hidden="true" />}
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="group grid w-full grid-cols-[minmax(0,1fr)_24px] items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-paper/60 md:grid-cols-[minmax(0,1.9fr)_minmax(0,0.7fr)_minmax(0,2.1fr)_minmax(0,1.3fr)_minmax(0,0.8fr)_24px]"
      >
        <span className="flex min-w-0 items-center gap-3">
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            {working && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand-yellow opacity-80" />}
            <span className={`relative h-2.5 w-2.5 rounded-full ${working ? "bg-brand-yellow-deep" : online ? "bg-emerald-500" : "bg-[#E0622A]"}`} title={working ? "กำลังอัปเดต" : online ? "ออนไลน์" : "ขาดการติดต่อ"} />
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-ink">{new URL(site.site_url).host}</span>
            <span className="flex items-center gap-1.5 truncate text-xs text-muted-ink">
              {site.client.name}
              {site.internal && <span className="rounded-full bg-brand-yellow/40 px-1.5 text-[10px] font-semibold text-ink">ในเครือ</span>}
              {site.expired && <span className="rounded-full bg-[#FDE7DA] px-1.5 text-[10px] font-semibold text-[#B4541A]">หมดสัญญา</span>}
            </span>
            {/* Compact summary for phones, where the other columns are hidden. */}
            {working && (
              <span className="mt-1 flex items-center gap-1.5 text-[11px] font-semibold text-ink md:hidden">
                <Spinner /> {activity!.running ? `กำลังอัปเดต ${activity!.running}` : "รอคิวอัปเดต"}
              </span>
            )}
            <span className="mt-1 flex flex-wrap gap-1.5 text-[11px] md:hidden">
              {offered.length > 0 && <span className="text-ink-soft">อัปเดต {offered.length}</span>}
              {majors > 0 && <span className="font-semibold text-[#B4541A]">Major {majors}</span>}
              {backup.length > 0 && <span className="text-[#B4541A]">backup มีปัญหา</span>}
            </span>
          </span>
        </span>
        <span className="hidden text-xs tabular-nums text-ink-soft md:block">{site.wp_version ?? "—"} / {site.php_version?.split(".").slice(0, 2).join(".") ?? "—"}</span>
        <span className="hidden items-center gap-1.5 text-xs md:flex">
          {working ? (
            <span className="flex w-full min-w-0 flex-col gap-1">
              <span className="flex min-w-0 items-center gap-1.5 font-semibold text-ink">
                <Spinner />
                <span className="truncate" title={activity!.running ?? undefined}>{activity!.running ? activity!.running : "รอคิว"}</span>
              </span>
              {(() => {
                const left = activity!.queued + (activity!.running ? 1 : 0);
                const total = left + activity!.done;
                return (
                  <span className="flex items-center gap-2">
                    <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink/10">
                      <span className="block h-full rounded-full bg-brand-yellow-deep transition-[width] duration-500" style={{ width: `${total ? (activity!.done / total) * 100 : 0}%` }} />
                    </span>
                    <span className="shrink-0 tabular-nums text-[11px] text-muted-ink">{activity!.done}/{total}</span>
                  </span>
                );
              })()}
            </span>
          ) : offered.length === 0 ? (
            <span className="text-emerald-700">ล่าสุดแล้ว</span>
          ) : (
            <>
              <span className="tabular-nums text-ink">{offered.length} รายการ</span>
              {majors > 0 && <span className="rounded-full bg-[#FDE7DA] px-1.5 py-px text-[10px] font-bold text-[#B4541A]">MAJOR {majors}</span>}
            </>
          )}
        </span>
        <span className={`hidden truncate text-xs md:block ${backup.length ? "text-[#B4541A]" : "text-ink-soft"}`}>
          {!inv?.backup ? "—" : lastBackup === null ? "ไม่พบ backup" : `${ago(lastBackup)}ที่แล้ว`}
          {backup.includes("no_drive") && lastBackup !== null && " · ไม่ขึ้น Drive"}
          {backup.includes("failed") && " · ล้ม"}
        </span>
        <span className={`hidden text-xs md:block ${online ? "text-ink-soft" : "text-[#B4541A]"}`}>
          {silentFor === null ? "ยังไม่ส่งข้อมูล" : `${ago(silentFor)}ที่แล้ว`}
        </span>
        <span className={`grid h-6 w-6 place-items-center rounded-full text-faint-ink transition-[transform,background-color,color] duration-200 ease-out group-hover:bg-black/5 group-hover:text-ink ${open ? "rotate-90 bg-black/5 text-ink" : ""}`} aria-hidden="true">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 3.5 10.5 8 6 12.5" /></svg>
        </span>
      </button>
      {stallText && <p className="-mt-1 px-5 pb-2.5 pl-[42px] text-[11px] text-[#B4541A]">{stallText}</p>}
      {open && <div className="px-3 pb-4 sm:px-5">{children}</div>}
    </li>
  );
}

/** One short line saying why a job did not go through, taken from its log. */

export default function AdminSitesPage() {
  const { sites, jobs, paused, now, wakes, reasons, canManage, unconnected, otherPlatforms, autoConfig, autoRuns, aiEnabled } = useLoaderData<typeof loader>();
  const [searchParams] = useSearchParams();
  const initial = searchParams.get("filter") as Filter | null;
  const [filter, setFilter] = useState<Filter>(initial && FILTERS.includes(initial) ? initial : "all");
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  const isSilent = (s: ConnectedSite) => !s.last_seen_at || now - s.last_seen_at >= SILENT_AFTER_S;
  const silent = sites.filter(isSilent);
  const needUpdates = sites.filter((s) => pendingUpdates(s) > 0);
  const totalUpdates = sites.reduce((n, s) => n + pendingUpdates(s), 0);
  const backupBad = sites.filter((x) => backupIssues(x.inventory, now).length > 0);
  const majorSites = sites.filter((x) => x.inventory && offeredUpdates(x.inventory).some((u) => u.level === "major"));
  const byFilter = filter === "major" ? majorSites : filter === "backup" ? backupBad : filter === "updates" ? needUpdates : filter === "silent" ? silent : filter === "internal" ? sites.filter((x) => x.internal) : sites;
  const q = query.trim().toLowerCase();
  const matched = q ? byFilter.filter((x) => x.site_url.toLowerCase().includes(q) || x.client.name.toLowerCase().includes(q)) : byFilter;

  // Sites with work in progress go first: running, then queued.
  const activity = new Map<string, SiteActivity>();
  for (const j of jobs) {
    if (j.status !== "running" && j.status !== "queued") continue;
    const a = activity.get(j.site_id) ?? { running: null, queued: 0, done: 0 };
    if (j.status === "running") a.running = j.name;
    else if (j.not_before <= now) a.queued++;
    activity.set(j.site_id, a);
  }
  for (const j of jobs) {
    const a = activity.get(j.site_id);
    if (a && j.finished_at && j.finished_at > now - 1800) a.done++;
  }
  const rank = (id: string) => (activity.get(id)?.running ? 0 : activity.get(id)?.queued ? 1 : 2);
  const shown = matched.slice().sort((a, b) => rank(a.id) - rank(b.id));
  const busy = [...activity.values()].some((a) => a.running || a.queued);
  const waitingSites = [...activity.values()].filter((a) => a.queued && !a.running).length;
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const waking = navigation.state !== "idle" && navigation.formData?.get("intent") === "wake_queued";

  // While anything is updating, refresh every 8 s so progress shows live. Each
  // refresh is a Worker request and a few D1 reads, so a tab left open stops
  // polling after 30 minutes (any reload or click starts it again).
  const revalidator = useRevalidator();
  useEffect(() => {
    if (!busy) return;
    const started = Date.now();
    const t = setInterval(() => {
      if (Date.now() - started > 30 * 60_000) return clearInterval(t);
      if (revalidator.state === "idle" && document.visibilityState === "visible") revalidator.revalidate();
    }, 8000);
    return () => clearInterval(t);
  }, [busy, revalidator]);

  const chips: { key: Filter; label: string; count: number }[] = [
    { key: "all", label: "ทั้งหมด", count: sites.length },
    { key: "updates", label: "รออัปเดต", count: needUpdates.length },
    { key: "major", label: "มี Major", count: majorSites.length },
    { key: "silent", label: "ขาดการติดต่อ", count: silent.length },
    { key: "backup", label: "backup มีปัญหา", count: backupBad.length },
    { key: "internal", label: "เว็บในเครือ", count: sites.filter((x) => x.internal).length },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm text-muted-ink">เว็บไซต์ที่ดูแล</p>
          <h1 className="mt-1 text-[28px] md:text-[32px] font-bold tracking-[-0.02em] text-ink">
            {sites.length === 0 ? "ยังไม่มีเว็บไซต์ที่เชื่อมต่อ" : `${sites.length} เว็บไซต์`}
          </h1>
        </div>
        {canManage && (
          <Form method="post" className="flex flex-wrap items-center gap-2">
            {!paused && waitingSites > 0 && (
              <button
                name="intent" value="wake_queued" type="submit" disabled={waking}
                className="inline-flex h-9 items-center gap-2 rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-ink/90 disabled:opacity-60 transition-colors"
              >
                {waking && <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
                {waking ? "กำลังปลุก…" : `ปลุกเว็บที่รอคิว (${waitingSites})`}
              </button>
            )}
            {paused ? (
              <button
                name="intent" value="care_resume" type="submit"
                className="inline-flex h-9 items-center rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-ink/90 transition-colors"
              >
                เปิดการอัปเดต
              </button>
            ) : (
              <ConfirmButton
                name="intent" value="care_pause" destructive confirmLabel="หยุดทั้งหมด"
                message="หยุดการอัปเดตจากระยะไกลทุกเว็บ และยกเลิกงานที่รอคิวทั้งหมด?"
                className="inline-flex h-9 items-center rounded-full border border-line bg-white px-4 text-[13px] font-semibold text-destructive hover:bg-[#FFF7EE] transition-colors"
              >
                หยุดทั้งหมด
              </ConfirmButton>
            )}
          </Form>
        )}
      </div>

      {paused && (
        <div className="rounded-[16px] border border-[#F6D3B0] bg-[#FFF7EE] px-4 py-3 text-sm">
          <span className="font-semibold text-ink">หยุดการอัปเดตจากระยะไกลทั้งหมดอยู่</span>
          <span className="text-muted-ink"> · เว็บไซต์จะไม่รับงานใหม่จนกว่าจะกด “เปิดการอัปเดต”</span>
        </div>
      )}
      {result && (
        <p className={`px-1 text-sm ${"error" in result ? "text-destructive" : "text-ink-soft"}`}>
          {"error" in result ? result.error : result.ok}
        </p>
      )}

      {sites.length > 0 && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label="กำลังอัปเดต" value={[...activity.values()].filter((a) => a.running || a.queued).length} unit="เว็บ" live={busy} />
          <Stat label="รออัปเดต" value={totalUpdates} unit="รายการ" sub={`${needUpdates.length} เว็บ`} />
          <Stat label="backup มีปัญหา" value={backupBad.length} unit="เว็บ" warn={backupBad.length > 0} />
          <Stat label="ขาดการติดต่อ" value={silent.length} unit="เว็บ" warn={silent.length > 0} sub="เกิน 3 ชม." />
        </div>
      )}

      {canManage && sites.length > 0 && (
        <UpdateAllBar pending={totalUpdates} siteCount={needUpdates.length} paused={paused} />
      )}

      {canManage && sites.length > 0 && (
        <AutoUpdatePanel
          config={autoConfig} runs={autoRuns} paused={paused} aiEnabled={aiEnabled}
          optedIn={sites.filter((x) => x.auto_update === 1).length}
        />
      )}

      <UpdateBoard sites={sites} jobs={jobs} now={now} reasons={reasons} wakes={wakes} onOpen={(id) => { setFilter("all"); setQuery(""); setOpenId(id); }} />

      {sites.length === 0 ? (
        <div className="rounded-[20px] border border-line bg-white p-6 text-sm text-ink-soft">
          เชื่อมเว็บไซต์ได้จากหน้ารายละเอียดลูกค้า → การ์ด “เว็บไซต์ที่เชื่อมต่อ” → ปุ่ม “เชื่อมเว็บไซต์”{" "}
          <Link to="/admin/clients" className="font-semibold text-ink underline underline-offset-2">ไปที่รายชื่อลูกค้า</Link>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="ค้นหาเว็บหรือลูกค้า…"
              className="h-9 w-full rounded-full border border-line bg-white px-4 text-[13px] text-ink placeholder:text-faint-ink focus:outline-none focus:ring-2 focus:ring-ink/10 sm:w-56"
            />
            {chips.map((c) => (
              <button
                key={c.key}
                type="button"
                onClick={() => setFilter(c.key)}
                className={`h-9 rounded-full px-4 text-[13px] font-semibold transition-colors ${
                  filter === c.key ? "bg-ink text-white" : "border border-line bg-white text-ink-soft hover:text-ink"
                }`}
              >
                {c.label} <span className="tabular-nums opacity-70">{c.count}</span>
              </button>
            ))}
          </div>
          {shown.length === 0 && <p className="px-1 text-sm text-muted-ink">ไม่มีเว็บไซต์ในกลุ่มนี้</p>}
          {([
            { key: "client", title: "เว็บลูกค้า", group: shown.filter((x) => !x.internal) },
            { key: "internal", title: "เว็บในเครือ", group: shown.filter((x) => x.internal) },
          ]).filter((sec) => sec.group.length > 0).map(({ key, title, group }) => (
            <section key={key} className="space-y-2">
              <h2 className="flex items-center gap-2 px-1 text-[15px] font-bold text-ink">
                {title} <span className="rounded-full bg-paper px-2 py-0.5 text-xs font-semibold tabular-nums text-muted-ink">{group.length}</span>
              </h2>
              <div className="overflow-hidden rounded-[20px] border border-line bg-white">
                <div className="hidden grid-cols-[minmax(0,2.2fr)_minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,1.3fr)_minmax(0,0.9fr)_24px] gap-3 border-b border-line-soft bg-paper/60 px-5 py-2.5 text-[11px] font-semibold uppercase tracking-wide text-muted-ink md:grid">
                  <span>เว็บไซต์</span><span>WP / PHP</span><span>อัปเดต</span><span>Backup</span><span>ล่าสุด</span><span />
                </div>
                {group.length === 0 && <p className="px-5 py-6 text-sm text-muted-ink">ไม่มีเว็บไซต์ในกลุ่มนี้</p>}
                <ul className="divide-y divide-line-soft">
                  {group.map((s) => (
                    <SiteRow
                      key={s.id}
                      site={s}
                      now={now}
                      activity={activity.get(s.id) ?? null}
                      wake={wakes[s.id] ?? null}
                      oldestQueued={jobs.filter((j) => j.site_id === s.id && j.status === "queued").reduce((m, j) => Math.min(m, j.created_at), Infinity)}
                      open={openId === s.id}
                      onToggle={() => setOpenId(openId === s.id ? null : s.id)}
                    >
                      {canManage && (
                        <AutoSiteControls
                          siteId={s.id} enabled={s.auto_update === 1} skip={parseSkip(s.auto_update_skip)} paused={paused}
                          items={(s.inventory ? offeredUpdates(s.inventory) : []).map((u) => ({
                            key: `${u.kind}:${u.slug}`, name: u.name,
                            label: levelAllowed(autoConfig.level, u.level) ? ` ${u.to}` : ` ${u.to} · ${u.level} (เกินระดับที่ตั้ง)`,
                          }))}
                        />
                      )}
                      <SiteCard
                        site={s} client={s.client} canManage={false}
                        canUpdate={canManage} paused={paused} jobs={jobs.filter((j) => j.site_id === s.id)} supportExpired={s.expired}
                      />
                    </SiteRow>
                  ))}
                </ul>
              </div>
            </section>
          ))}
          <p className="text-xs text-muted-ink">
            เชื่อมเว็บใหม่หรือตัดการเชื่อมต่อได้ที่หน้ารายละเอียดลูกค้า
          </p>
        </>
      )}

      {otherPlatforms.length > 0 && (
        <section id="other-platforms" className="scroll-mt-4 overflow-hidden rounded-[20px] border border-line bg-white">
          <div className="border-b border-line-soft px-5 py-3.5">
            <p className="text-sm font-semibold text-ink">เว็บแพลตฟอร์มอื่น ({otherPlatforms.length})</p>
            <p className="mt-0.5 text-xs text-muted-ink">ไม่ใช่ WordPress จึงไม่มีปลั๊กอินดูแล ระบบเช็กเว็บล่ม SSL และโดเมนให้ทุกชั่วโมง</p>
          </div>
          <ul className="divide-y divide-line-soft">
            {otherPlatforms.map((c) => {
              const up = c.http_status != null && c.http_status < 400;
              const soon = [c.ssl_expires_at, c.domain_expires_at].filter((x): x is number => x != null).map((x) => Math.floor((x - now) / 86400));
              const minDays = soon.length ? Math.min(...soon) : null;
              return (
                <li key={c.id}>
                  <Link to={`/admin/clients/${c.id}?tab=sites`} className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-paper/60">
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 text-sm font-medium text-ink">
                        {c.checked_at != null && <span className={`h-2 w-2 shrink-0 rounded-full ${up ? "bg-emerald-500" : "bg-[#E0622A]"}`} />}
                        <span className="truncate">{c.company_name}</span>
                        <span className="shrink-0 rounded-full bg-paper px-1.5 text-[10px] font-semibold text-ink-soft">{platformLabel(c.platform)}</span>
                      </span>
                      <span className="block truncate text-xs text-muted-ink">{c.website_url?.replace(/^https?:\/\//, "").replace(/\/$/, "") || "ยังไม่ระบุเว็บไซต์"}</span>
                    </span>
                    <span className={`shrink-0 text-xs font-semibold ${c.checked_at != null && (!up || (minDays != null && minDays <= 14)) ? "text-[#B4541A]" : "text-ink-soft"}`}>
                      {c.checked_at == null ? "ยังไม่ได้ตรวจ" : !up ? c.error ?? "ไม่ตอบ" : minDays != null && minDays <= 14 ? `SSL/โดเมน เหลือ ${minDays} วัน` : "ปกติ"}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {unconnected.length > 0 && (
        <section id="unconnected" className="scroll-mt-4 overflow-hidden rounded-[20px] border border-dashed border-line bg-white">
          <div className="border-b border-line-soft px-5 py-3.5">
            <p className="text-sm font-semibold text-ink">ยังไม่ได้เชื่อมปลั๊กอิน ({unconnected.length})</p>
            <p className="mt-0.5 text-xs text-muted-ink">ติดตั้ง Do Action: Care บนเว็บ แล้วจับคู่จากหน้าลูกค้า → แท็บเว็บไซต์ → “เชื่อมเว็บไซต์”</p>
          </div>
          <ul className="divide-y divide-line-soft">
            {unconnected.map((c) => (
              <li key={c.id}>
                <Link to={`/admin/clients/${c.id}?tab=sites`} className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-paper/60">
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 text-sm font-medium text-ink">
                      <span className="truncate">{c.company_name}</span>
                      {c.kind === "internal" && <span className="shrink-0 rounded-full bg-brand-yellow/40 px-1.5 text-[10px] font-semibold text-ink">ในเครือ</span>}
                      {c.expired && <span className="shrink-0 rounded-full bg-[#FDE7DA] px-1.5 text-[10px] font-semibold text-[#B4541A]">หมดสัญญา</span>}
                    </span>
                    <span className="block truncate text-xs text-muted-ink">{c.website_url?.replace(/^https?:\/\//, "").replace(/\/$/, "") || "ยังไม่ระบุเว็บไซต์"}</span>
                  </span>
                  <span className="shrink-0 text-xs font-semibold text-ink-soft">เชื่อมเว็บไซต์ ›</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Stat({ label, value, unit, sub, warn, live }: { label: string; value: number; unit: string; sub?: string; warn?: boolean; live?: boolean }) {
  return (
    <div className="rounded-[16px] border border-line bg-white px-4 py-3">
      <p className="flex items-center gap-1.5 text-xs text-muted-ink">
        {live && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#C9A227]" aria-hidden="true" />}
        {label}
      </p>
      <p className={`mt-1 text-[22px] font-bold tabular-nums tracking-[-0.01em] ${warn ? "text-[#B4541A]" : "text-ink"}`}>
        {value} <span className="text-xs font-medium text-muted-ink">{unit}</span>
      </p>
      {sub && <p className="text-[11px] text-faint-ink">{sub}</p>}
    </div>
  );
}

type BoardJob = { id: string; site_id: string; name: string; status: string; from_version: string | null; to_version: string | null; result_version: string | null; created_at: number; finished_at: number | null; not_before: number };

const JOB_MARK: Record<string, { icon: string; cls: string; label: string }> = {
  running: { icon: "", cls: "text-ink", label: "กำลังอัปเดต" },
  queued: { icon: "○", cls: "text-muted-ink", label: "รอคิว" },
  succeeded: { icon: "✓", cls: "text-emerald-700", label: "สำเร็จ" },
  rolled_back: { icon: "↺", cls: "text-[#B4541A]", label: "พัง ย้อนกลับแล้ว" },
  failed: { icon: "✕", cls: "text-destructive", label: "ไม่สำเร็จ" },
  cancelled: { icon: "–", cls: "text-faint-ink", label: "ยกเลิก" },
};

function since(now: number, t: number): string {
  const d = Math.max(0, now - t);
  return d < 60 ? "เมื่อสักครู่" : d < 3600 ? `${Math.floor(d / 60)} นาทีที่แล้ว` : `${Math.floor(d / 3600)} ชม.ที่แล้ว`;
}

/**
 * What is being updated right now and what the last day's updates did, per
 * site, readable without opening each site's row.
 */
function UpdateBoard({ sites, jobs, now, reasons, wakes, onOpen }: {
  sites: { id: string; site_url: string }[]; jobs: BoardJob[]; now: number;
  reasons: Record<string, string>; wakes: Record<string, { ok: boolean; detail: string } | null>; onOpen: (id: string) => void;
}) {
  const blocks = sites.map((site) => {
    const mine = jobs.filter((j) => j.site_id === site.id && (j.status === "running" || j.status === "queued" || (j.finished_at ?? 0) > now - 86400));
    if (mine.length === 0) return null;
    const n = (st: string) => mine.filter((j) => j.status === st).length;
    const running = mine.find((j) => j.status === "running") ?? null;
    const queued = mine.filter((j) => j.status === "queued");
    const due = queued.filter((j) => j.not_before <= now).length;
    const finished = mine.filter((j) => j.finished_at).sort((a, b) => (b.finished_at ?? 0) - (a.finished_at ?? 0));
    const active = Boolean(running) || due > 0;
    const bad = n("failed") + n("rolled_back");
    return { site, mine, running, queued, due, finished, active, bad, ok: n("succeeded"), rolled: n("rolled_back"), failed: n("failed"), last: finished[0]?.finished_at ?? 0 };
  }).filter((b): b is NonNullable<typeof b> => b !== null)
    .sort((a, b) => Number(b.active) - Number(a.active) || b.last - a.last);
  if (blocks.length === 0) return null;

  return (
    <section className="space-y-2">
      <h2 className="flex items-center gap-2 px-1 text-[15px] font-bold text-ink">
        การอัปเดตล่าสุด <span className="text-xs font-normal text-muted-ink">24 ชม. ที่ผ่านมา</span>
      </h2>
      <div className="grid gap-3 lg:grid-cols-2">
        {blocks.map((b) => {
          const host = new URL(b.site.site_url).host;
          const total = b.mine.filter((j) => j.status !== "cancelled").length;
          const done = b.ok + b.rolled + b.failed;
          const wake = wakes[b.site.id];
          const waitingOnly = !b.running && b.due > 0;
          const order = ["running", "failed", "rolled_back", "queued", "succeeded", "cancelled"];
          const items = b.mine.slice().sort((x, y) => order.indexOf(x.status) - order.indexOf(y.status) || (y.finished_at ?? 0) - (x.finished_at ?? 0));
          return (
            <div key={b.site.id} className={`rounded-[16px] border bg-white ${b.active ? "border-brand-yellow-deep/60" : b.bad ? "border-[#F6D3B0]" : "border-line"}`}>
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
                <button type="button" onClick={() => onOpen(b.site.id)} className="min-w-0 truncate text-left text-sm font-semibold text-ink hover:underline">{host}</button>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${b.running ? "bg-brand-yellow text-ink" : waitingOnly ? "bg-[#ECEAE3] text-ink-soft" : b.bad ? "bg-[#FFF7EE] text-[#B4541A]" : "bg-emerald-50 text-emerald-700"}`}>
                  {b.running ? "กำลังอัปเดต" : waitingOnly ? "รอเว็บมารับงาน" : b.bad ? "เสร็จ มีรายการไม่ผ่าน" : "เสร็จแล้ว"}
                </span>
              </div>
              <div className="px-4 pb-1 pt-1.5 text-xs text-muted-ink">
                <span className="text-emerald-700">✓ {b.ok} สำเร็จ</span>
                {b.rolled > 0 && <span className="text-[#B4541A]"> · ↺ {b.rolled} ย้อนกลับ</span>}
                {b.failed > 0 && <span className="text-destructive"> · ✕ {b.failed} ไม่สำเร็จ</span>}
                {b.queued.length > 0 && <span> · ○ {b.queued.length} รอคิว</span>}
                {b.last > 0 && <span> · {since(now, b.last)}</span>}
              </div>
              {b.active && (
                <div className="flex items-center gap-2 px-4 pb-2">
                  <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink/10">
                    <span className="block h-full rounded-full bg-brand-yellow-deep transition-[width] duration-500" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
                  </span>
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-ink">{done}/{total}</span>
                </div>
              )}
              {waitingOnly && (
                <p className="px-4 pb-2 text-[11px] text-[#B4541A]">
                  {wake && !wake.ok ? `ปลุกไม่ถึงเว็บ (${wake.detail}) — ` : ""}เว็บจะมารับงานเองเมื่อมีคนเข้าเว็บ หรือไม่เกิน 15 นาที
                </p>
              )}
              <details className="group border-t border-line-soft" open={b.active || b.bad > 0}>
                <summary className="cursor-pointer list-none px-4 py-2 text-[11px] font-semibold text-muted-ink hover:text-ink">
                  <span className="group-open:hidden">ดูรายการ ({b.mine.length})</span>
                  <span className="hidden group-open:inline">ซ่อนรายการ</span>
                </summary>
                <ul className="max-h-64 divide-y divide-line-soft overflow-y-auto border-t border-line-soft">
                  {items.map((j) => {
                    const m = JOB_MARK[j.status] ?? JOB_MARK.queued;
                    const isBad = j.status === "failed" || j.status === "rolled_back";
                    return (
                      <li key={j.id} className="px-4 py-1.5 text-xs">
                        <div className="flex items-center gap-2">
                          <span className={`flex w-4 shrink-0 justify-center font-bold ${m.cls}`} title={m.label}>
                            {j.status === "running" ? <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-ink/20 border-t-ink" aria-hidden="true" /> : m.icon}
                          </span>
                          <span className={`min-w-0 flex-1 truncate ${j.status === "cancelled" ? "text-faint-ink line-through" : "text-ink"}`}>{j.name}</span>
                          <span className="shrink-0 tabular-nums text-muted-ink">
                            {j.from_version ?? ""}{j.status === "succeeded" ? <> → <b className="text-ink">{j.result_version ?? j.to_version}</b></> : j.to_version ? ` → ${j.to_version}` : ""}
                          </span>
                        </div>
                        {isBad && (
                          <p className={`ml-6 mt-0.5 ${m.cls}`}>{m.label}{reasons[j.id] ? `: ${reasons[j.id]}` : ""}</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </details>
            </div>
          );
        })}
      </div>
    </section>
  );
}

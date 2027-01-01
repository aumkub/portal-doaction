/**
 * Keeps paired WordPress sites checking in when their own WP-cron has stopped.
 *
 * The Care plugin sends its heartbeat from WP-cron. On some hosts WP-cron dies
 * quietly (object cache out of memory, loopback blocked, fully cached pages),
 * and the site then goes silent in the portal until someone opens wp-admin.
 * The wake call runs the heartbeat directly, without WP-cron, so the portal
 * wakes any site that has been quiet for a while. If waking fails too, the
 * admins get one Telegram message a day per site.
 */
import { createDB } from "~/lib/db.server";
import { sendTelegramNotification } from "~/lib/telegram.server";
import { wakeSite } from "./jobs.server";

/** A healthy site checks in hourly; wake it once it has missed one check-in. */
const QUIET_AFTER_S = 75 * 60;
/** Try each quiet site at most once an hour. */
const RETRY_EVERY_S = 3600;
/** Tell a person when a site is still silent after this long. */
const ALERT_AFTER_S = 6 * 3600;
/** Cap the work one cron tick does. */
const MAX_PER_RUN = 10;

type SiteRow = { id: string; secret_enc: string; site_url: string; last_seen_at: number | null; home_url: string | null };

export async function keepSitesAlive(env: CloudflareEnv): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.secret_enc, s.site_url, s.last_seen_at,
            json_extract(i.json, '$.home_url') AS home_url
       FROM sites s
       LEFT JOIN site_inventory i ON i.site_id = s.id
      WHERE s.revoked_at IS NULL AND (s.last_seen_at IS NULL OR s.last_seen_at < ?)
      ORDER BY s.last_seen_at ASC
      LIMIT 50`,
  ).bind(now - QUIET_AFTER_S).all<SiteRow>();

  const due: SiteRow[] = [];
  for (const r of results) {
    if (due.length >= MAX_PER_RUN) break;
    if (await env.SESSIONPORTAL.get(`keepalive:${r.id}`)) continue;
    due.push(r);
  }

  for (let i = 0; i < due.length; i += 4) {
    await Promise.all(due.slice(i, i + 4).map((r) => wakeOne(env, r, now)));
  }
}

async function wakeOne(env: CloudflareEnv, r: SiteRow, now: number) {
  await env.SESSIONPORTAL.put(`keepalive:${r.id}`, "1", { expirationTtl: RETRY_EVERY_S });
  const ok = await wakeSite(env, r, r.home_url ?? r.site_url).catch(() => false);
  if (ok) return;

  const silentFor = r.last_seen_at ? now - r.last_seen_at : Infinity;
  if (silentFor < ALERT_AFTER_S) return;
  const alertKey = `keepalive-alert:${r.id}`;
  if (await env.SESSIONPORTAL.get(alertKey)) return;
  await env.SESSIONPORTAL.put(alertKey, "1", { expirationTtl: 86400 });

  const host = (() => {
    try {
      return new URL(r.site_url).host;
    } catch {
      return r.site_url;
    }
  })();
  const hours = Number.isFinite(silentFor) ? Math.floor(silentFor / 3600) : null;
  await sendTelegramNotification({
    db: createDB(env.DB),
    appUrl: env.APP_URL,
    notification: {
      title: "เว็บขาดการติดต่อ ปลุกไม่สำเร็จ",
      body: `${host} ไม่ได้ส่งข้อมูลมา${hours !== null ? ` ${hours} ชม.` : ""} และปลุกจาก portal ไม่สำเร็จ ดูข้อความใต้แถวเว็บในหน้าเว็บไซต์`,
      link: "/admin/sites",
    },
  }).catch(() => {});
}

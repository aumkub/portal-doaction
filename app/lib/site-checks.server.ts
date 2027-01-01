/**
 * Platform-agnostic website checks, for every client with a website URL:
 * does the site answer, how fast, and when do its SSL certificate and domain
 * expire. WordPress sites get these too; non-WordPress sites get only these.
 *
 * - HTTP: once an hour (cron guard in KV).
 * - SSL expiry: the certificate the site serves, read by our relay server
 *   (relay/wake-relay.mjs, POST /tls); if the relay is not set up or fails,
 *   the newest certificate in certificate transparency logs (crt.sh).
 * - Domain expiry: from RDAP (rdap.org). Some registries (e.g. .th) have none.
 * SSL and domain are looked up at most once a day per site, a few per run.
 *
 * Alerts go to the team's Telegram once per event (`alerted` keys).
 */
import { sendTelegramNotificationForClient } from "~/lib/telegram.server";
import { createDB } from "~/lib/db.server";

export interface SiteCheck {
  client_id: string;
  url: string;
  checked_at: number;
  http_status: number | null;
  response_ms: number | null;
  error: string | null;
  ssl_expires_at: number | null;
  domain_expires_at: number | null;
  domain_checked_at: number | null;
  alerted: string | null;
}

const HOUR_KEY = "sitecheck:hour";
/** SSL/domain lookups per cron run, to stay well inside the subrequest budget. */
const LOOKUPS_PER_RUN = 8;
const SSL_WARN_DAYS = [14, 3];
const DOMAIN_WARN_DAYS = [30, 7];
/** Consecutive failed hourly checks before "site down" is sent. */
const DOWN_AFTER = 2;

export function daysLeft(expiresAt: number | null, now = Math.floor(Date.now() / 1000)): number | null {
  return expiresAt == null ? null : Math.floor((expiresAt - now) / 86400);
}

export function siteIsUp(c: Pick<SiteCheck, "http_status">): boolean {
  return c.http_status != null && c.http_status < 400;
}

/** Registrable domain, good enough for RDAP: handles the common two-level suffixes. */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  const twoLevel = /^(co|ac|or|in|go|mi|net|com|org|edu|gov)$/;
  const keep = labels.length >= 3 && twoLevel.test(labels[labels.length - 2]) && labels[labels.length - 1].length === 2 ? 3 : 2;
  return labels.slice(-keep).join(".");
}

export async function checkHttp(url: string): Promise<{ status: number | null; ms: number | null; error: string | null }> {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": "do-action-portal-sitecheck/1.0", Accept: "text/html" },
      signal: AbortSignal.timeout(15_000),
    });
    const ms = Date.now() - started;
    await res.body?.cancel();
    return { status: res.status, ms, error: res.status >= 400 ? `HTTP ${res.status}` : null };
  } catch (e) {
    const timeout = e instanceof Error && e.name === "TimeoutError";
    return { status: null, ms: null, error: timeout ? "ไม่ตอบภายใน 15 วินาที" : "เชื่อมต่อไม่ได้" };
  }
}

/**
 * Expiry of the certificate `host` actually serves, read by our relay server
 * (POST /tls next to /wake). Workers cannot see TLS certificates themselves.
 */
export async function lookupSslViaRelay(env: CloudflareEnv, host: string): Promise<number | null> {
  if (!env.WAKE_RELAY_URL || !env.WAKE_RELAY_SECRET) return null;
  try {
    const url = env.WAKE_RELAY_URL.replace(/\/wake\/?$/, "") + "/tls";
    const payload = JSON.stringify({ host });
    const ts = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.WAKE_RELAY_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${payload}`)));
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Relay-Ts": ts, "X-Relay-Signature": [...mac].map((b) => b.toString(16).padStart(2, "0")).join("") },
      body: payload,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null; // an older relay without /tls answers 404
    const j = (await res.json()) as { valid_to?: number };
    return typeof j.valid_to === "number" && Number.isFinite(j.valid_to) ? j.valid_to : null;
  } catch {
    return null;
  }
}

/** Fallback: latest certificate for `host` in certificate transparency logs (crt.sh can lag). */
export async function lookupSslExpiry(host: string): Promise<number | null> {
  try {
    const res = await fetch(`https://crt.sh/?q=${encodeURIComponent(host)}&output=json&exclude=expired`, {
      headers: { "User-Agent": "do-action-portal-sitecheck/1.0" },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ name_value?: string; not_after?: string; not_before?: string }>;
    const wildcard = `*.${host.split(".").slice(1).join(".")}`;
    // The most recently issued certificate is the one most likely served now.
    let best: { issued: number; expires: number } | null = null;
    const now = Date.now() / 1000;
    for (const r of rows) {
      const names = (r.name_value ?? "").toLowerCase().split("\n");
      if (!names.includes(host) && !names.includes(wildcard)) continue;
      const issued = r.not_before ? Date.parse(`${r.not_before}Z`) / 1000 : NaN;
      const expires = r.not_after ? Date.parse(`${r.not_after}Z`) / 1000 : NaN;
      // Public TLS certificates live at most ~13 months; anything longer is not a browser cert.
      if (!Number.isFinite(issued) || !Number.isFinite(expires) || issued > now || expires - issued > 400 * 86400) continue;
      if (!best || issued > best.issued) best = { issued, expires: Math.floor(expires) };
    }
    return best?.expires ?? null;
  } catch {
    return null;
  }
}

export async function lookupDomainExpiry(host: string): Promise<number | null> {
  try {
    const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(registrableDomain(host))}`, {
      headers: { Accept: "application/rdap+json", "User-Agent": "do-action-portal-sitecheck/1.0" },
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { events?: Array<{ eventAction?: string; eventDate?: string }> };
    const ev = data.events?.find((e) => e.eventAction === "expiration");
    const t = ev?.eventDate ? Date.parse(ev.eventDate) / 1000 : NaN;
    return Number.isFinite(t) ? Math.floor(t) : null;
  } catch {
    return null;
  }
}

/** Check one client now (used by the cron and the "check now" button). */
export async function checkClientSite(
  env: CloudflareEnv,
  client: { id: string; company_name: string; website_url: string },
  opts: { lookups: boolean; notify: boolean },
): Promise<SiteCheck> {
  const now = Math.floor(Date.now() / 1000);
  const prev = await env.DB.prepare("SELECT * FROM site_checks WHERE client_id = ?").bind(client.id).first<SiteCheck>();
  const url = client.website_url;
  const host = new URL(url).hostname;
  const http = await checkHttp(url);

  let ssl = prev?.url === url ? prev.ssl_expires_at : null;
  let domain = prev?.url === url ? prev.domain_expires_at : null;
  let domainCheckedAt = prev?.url === url ? prev.domain_checked_at : null;
  if (opts.lookups) {
    const [s, d] = await Promise.all([
      url.startsWith("https:")
        ? lookupSslViaRelay(env, host).then((v) => v ?? lookupSslExpiry(host))
        : Promise.resolve(null),
      lookupDomainExpiry(host),
    ]);
    // Keep the last known value when a lookup fails (crt.sh is often busy).
    ssl = s ?? ssl;
    domain = d ?? domain;
    domainCheckedAt = now;
  }

  const alerted = new Set<string>(safeJson(prev?.alerted));
  const messages: string[] = [];

  // Down / recovered. `down:N` counts consecutive failures.
  const downCount = [...alerted].find((k) => k.startsWith("fails:"));
  let fails = downCount ? Number(downCount.slice(6)) : 0;
  alerted.delete(`fails:${fails}`);
  if (http.error) {
    fails += 1;
    if (fails >= DOWN_AFTER && !alerted.has("down")) {
      alerted.add("down");
      messages.push(`🔴 เว็บไม่ตอบ: ${host} (${http.error})`);
    }
  } else {
    if (alerted.has("down")) messages.push(`🟢 เว็บกลับมาแล้ว: ${host}`);
    alerted.delete("down");
    fails = 0;
  }
  if (fails) alerted.add(`fails:${fails}`);

  const warn = (kind: "ssl" | "domain", at: number | null, steps: number[], label: string) => {
    const left = daysLeft(at, now);
    // A renewed certificate/domain clears old warnings for it.
    for (const k of [...alerted]) if (k.startsWith(`${kind}:`) && !k.endsWith(`:${at}`)) alerted.delete(k);
    if (left == null) return;
    const step = [...steps].sort((a, b) => a - b).find((d) => left <= d);
    if (step == null) return;
    const key = `${kind}:${step}:${at}`;
    if (alerted.has(key)) return;
    alerted.add(key);
    messages.push(left < 0 ? `⛔ ${label}หมดอายุแล้ว: ${host}` : `⚠️ ${label}จะหมดอายุในอีก ${left} วัน: ${host}`);
  };
  warn("ssl", ssl, SSL_WARN_DAYS, "SSL ");
  warn("domain", domain, DOMAIN_WARN_DAYS, "โดเมน ");

  const row: SiteCheck = {
    client_id: client.id, url, checked_at: now,
    http_status: http.status, response_ms: http.ms, error: http.error,
    ssl_expires_at: ssl, domain_expires_at: domain, domain_checked_at: domainCheckedAt,
    alerted: JSON.stringify([...alerted]),
  };
  await env.DB.prepare(
    `INSERT INTO site_checks (client_id, url, checked_at, http_status, response_ms, error, ssl_expires_at, domain_expires_at, domain_checked_at, alerted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(client_id) DO UPDATE SET url = excluded.url, checked_at = excluded.checked_at, http_status = excluded.http_status,
       response_ms = excluded.response_ms, error = excluded.error, ssl_expires_at = excluded.ssl_expires_at,
       domain_expires_at = excluded.domain_expires_at, domain_checked_at = excluded.domain_checked_at, alerted = excluded.alerted`,
  ).bind(row.client_id, row.url, row.checked_at, row.http_status, row.response_ms, row.error,
    row.ssl_expires_at, row.domain_expires_at, row.domain_checked_at, row.alerted).run();

  if (opts.notify && messages.length) {
    await sendTelegramNotificationForClient({
      db: createDB(env.DB),
      appUrl: env.APP_URL,
      clientId: client.id,
      notification: { title: `ตรวจเว็บ · ${client.company_name}`, body: messages.join("\n"), link: `/admin/clients/${client.id}?tab=sites` },
    });
  }
  return row;
}

/** Cron: at most once an hour, check every active client's website. */
export async function runSiteChecks(env: CloudflareEnv): Promise<void> {
  const hourSlot = String(Math.floor(Date.now() / 3_600_000));
  if ((await env.SESSIONPORTAL.get(HOUR_KEY)) === hourSlot) return;
  await env.SESSIONPORTAL.put(HOUR_KEY, hourSlot, { expirationTtl: 7200 });

  const { results } = await env.DB.prepare(
    `SELECT c.id, c.company_name, c.website_url, sc.domain_checked_at, sc.url AS checked_url
     FROM clients c LEFT JOIN site_checks sc ON sc.client_id = c.id
     WHERE c.deleted_at IS NULL AND c.website_url LIKE 'http%'
       AND (c.kind = 'internal' OR c.contract_end IS NULL OR c.contract_end >= date('now', '+7 hours'))`,
  ).all<{ id: string; company_name: string; website_url: string; domain_checked_at: number | null; checked_url: string | null }>();

  const now = Math.floor(Date.now() / 1000);
  // Oldest lookups first; a changed URL counts as never looked up.
  const due = results
    .filter((r) => r.checked_url !== r.website_url || !r.domain_checked_at || now - r.domain_checked_at >= 86400)
    .sort((a, b) => (a.domain_checked_at ?? 0) - (b.domain_checked_at ?? 0))
    .slice(0, LOOKUPS_PER_RUN)
    .map((r) => r.id);

  for (const r of results) {
    try {
      new URL(r.website_url);
    } catch {
      continue;
    }
    try {
      await checkClientSite(env, r, { lookups: due.includes(r.id), notify: true });
    } catch (e) {
      console.error("[site-checks]", r.id, e);
    }
  }
}

function safeJson(s: string | null | undefined): string[] {
  try {
    const v = s ? JSON.parse(s) : [];
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

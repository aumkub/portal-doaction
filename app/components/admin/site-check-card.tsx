import { Form, useNavigation } from "react-router";
import { Button } from "~/components/ui/button";

export type SiteCheckView = {
  url: string;
  checked_at: number;
  http_status: number | null;
  response_ms: number | null;
  error: string | null;
  ssl_expires_at: number | null;
  domain_expires_at: number | null;
};

const dateFmt = (unix: number) =>
  new Date(unix * 1000).toLocaleDateString("th-TH", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Bangkok" });
const timeFmt = (unix: number) =>
  new Date(unix * 1000).toLocaleString("th-TH", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Bangkok" });

export function expiryText(at: number | null, now: number): { text: string; tone: "ok" | "warn" | "bad" | "muted" } {
  if (at == null) return { text: "ไม่ทราบ", tone: "muted" };
  const days = Math.floor((at - now) / 86400);
  if (days < 0) return { text: `หมดอายุแล้ว (${dateFmt(at)})`, tone: "bad" };
  return { text: `อีก ${days} วัน (${dateFmt(at)})`, tone: days <= 14 ? "warn" : "ok" };
}

const toneCls = { ok: "text-emerald-700", warn: "text-[#B4541A]", bad: "text-[#B4541A] font-semibold", muted: "text-muted-ink" };

/**
 * Daily website check (any platform): answers or not, speed, SSL and domain
 * expiry. `platformLabel` is shown for non-WordPress sites, which have no
 * care plugin.
 */
export function SiteCheckCard({ check, websiteUrl, platformLabel, carePlugin, canCheck }: {
  check: SiteCheckView | null;
  websiteUrl: string | null;
  platformLabel: string;
  carePlugin: boolean;
  canCheck: boolean;
}) {
  const nav = useNavigation();
  const busy = nav.state !== "idle" && nav.formData?.get("intent") === "site_check_now";
  const now = Math.floor(Date.now() / 1000);
  const up = check ? check.http_status != null && check.http_status < 400 : null;
  const ssl = expiryText(check?.ssl_expires_at ?? null, now);
  const domain = expiryText(check?.domain_expires_at ?? null, now);

  return (
    <section className="rounded-[20px] border border-line bg-white overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-line-soft">
        <div className="min-w-0">
          <p className="text-[16px] font-semibold text-ink">ตรวจเว็บอัตโนมัติ</p>
          <p className="text-xs text-muted-ink mt-0.5">
            {carePlugin ? "เช็กทุกชั่วโมง ใช้ได้กับทุกแพลตฟอร์ม" : `${platformLabel} · ไม่ใช้ปลั๊กอินดูแลเว็บ ระบบเช็กเว็บล่ม SSL และโดเมนให้แทน`}
          </p>
        </div>
        {canCheck && websiteUrl && (
          <Form method="post">
            <input type="hidden" name="intent" value="site_check_now" />
            <Button type="submit" size="sm" variant="outline" disabled={busy}>{busy ? "กำลังตรวจ…" : "ตรวจตอนนี้"}</Button>
          </Form>
        )}
      </div>
      <div className="p-5">
        {!websiteUrl ? (
          <p className="text-sm text-muted-ink">ยังไม่ได้ระบุเว็บไซต์ ใส่ URL ในแท็บข้อมูลลูกค้าก่อน</p>
        ) : !check ? (
          <p className="text-sm text-muted-ink">ยังไม่ได้ตรวจ ระบบจะตรวจในรอบชั่วโมงถัดไป หรือกด “ตรวจตอนนี้”</p>
        ) : (
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3 text-sm">
            <div>
              <dt className="text-xs text-muted-ink">สถานะเว็บ</dt>
              <dd className={`mt-1 flex items-center gap-2 ${up ? "text-emerald-700" : "text-[#B4541A] font-semibold"}`}>
                <span className={`h-2 w-2 rounded-full ${up ? "bg-emerald-500" : "bg-[#E0622A]"}`} />
                {up ? `ปกติ · ${check.response_ms ?? "?"} ms` : check.error ?? "ไม่ตอบ"}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-ink">SSL หมดอายุ <span className="text-faint-ink">(โดยประมาณ)</span></dt>
              <dd className={`mt-1 ${toneCls[ssl.tone]}`}>{ssl.text}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-ink">โดเมนหมดอายุ</dt>
              <dd className={`mt-1 ${toneCls[domain.tone]}`}>
                {domain.text}
                {check.domain_expires_at == null && <span className="block text-xs text-faint-ink">บางโดเมน เช่น .th ระบบดึงวันหมดอายุไม่ได้</span>}
              </dd>
            </div>
            <p className="sm:col-span-3 text-xs text-faint-ink">ตรวจล่าสุด {timeFmt(check.checked_at)} · แจ้งเตือนทาง Telegram เมื่อเว็บล่ม หรือ SSL/โดเมนใกล้หมดอายุ</p>
          </dl>
        )}
      </div>
    </section>
  );
}

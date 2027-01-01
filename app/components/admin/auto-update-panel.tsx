import { Form, useNavigation } from "react-router";
import { useState } from "react";
import { NativeSelect } from "~/components/ui/native-select";
import { ConfirmButton } from "~/components/ui/confirm-button";

export type AutoUpdateConfigView = { enabled: boolean; days: number[]; hour: number; level: "patch" | "minor" | "all"; core: boolean };
export type AutoUpdateRunView = {
  id: string; trigger: "schedule" | "manual"; started_at: number; sites: number; queued: number;
  finished_at: number | null; summary: string | null; ai_analysis: string | null; skipped: string | null;
};

const DAYS = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."];
const LEVELS: { value: AutoUpdateConfigView["level"]; label: string }[] = [
  { value: "patch", label: "แพตช์เท่านั้น (x.y.Z) ปลอดภัยที่สุด" },
  { value: "minor", label: "รุ่นย่อย + แพตช์ (แนะนำ)" },
  { value: "all", label: "ทั้งหมด รวม Major" },
];
const fmt = (unix: number) =>
  new Date(unix * 1000).toLocaleString("th-TH", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Bangkok" });

/** Nightly/manual automatic updates: schedule, level, "run now", and recent runs. */
export function AutoUpdatePanel({ config, runs, optedIn, paused, aiEnabled }: {
  config: AutoUpdateConfigView; runs: AutoUpdateRunView[]; optedIn: number; paused: boolean; aiEnabled: boolean;
}) {
  const nav = useNavigation();
  const running = nav.state !== "idle" && nav.formData?.get("intent") === "auto_run_now";
  const [open, setOpen] = useState(false);

  return (
    <section id="auto-update" className="scroll-mt-4 overflow-hidden rounded-[20px] border border-line bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line-soft px-5 py-4">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-[16px] font-semibold text-ink">
            อัปเดตอัตโนมัติ
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${config.enabled ? "bg-emerald-50 text-emerald-700" : "bg-paper text-muted-ink"}`}>
              {config.enabled ? "เปิดอยู่" : "ปิดอยู่"}
            </span>
          </p>
          <p className="mt-0.5 text-xs text-muted-ink">
            {config.enabled
              ? `ทุก ${config.days.length === 7 ? "วัน" : config.days.map((d) => DAYS[d]).join(" ")} เวลา ${String(config.hour).padStart(2, "0")}:00 น. · ${LEVELS.find((l) => l.value === config.level)?.label.split(" (")[0]} · ${optedIn} เว็บที่เปิดไว้`
              : `${optedIn} เว็บที่เปิดไว้ · ยังไม่รันตามเวลา กดเริ่มเองได้`}
            {" · "}ปลั๊กอินสำรองก่อนอัป เช็กเว็บหลังอัป และย้อนกลับเองถ้าพัง
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setOpen(!open)}
            className="inline-flex h-9 items-center rounded-full border border-line bg-white px-4 text-[13px] font-semibold text-ink hover:bg-paper">
            {open ? "ปิดการตั้งค่า" : "ตั้งค่า"}
          </button>
          <Form method="post">
            <ConfirmButton
              name="intent" value="auto_run_now" disabled={paused || optedIn === 0 || running}
              confirmLabel="เริ่มเลย"
              message={`เริ่มอัปเดตตามกฎอัตโนมัติตอนนี้ กับ ${optedIn} เว็บที่เปิดไว้?`}
              className="inline-flex h-9 items-center gap-2 rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-ink/90 disabled:opacity-50"
            >
              {running ? "กำลังเริ่ม…" : "เริ่มอัปเดตตอนนี้"}
            </ConfirmButton>
          </Form>
        </div>
      </div>

      {open && (
        <Form method="post" className="grid grid-cols-1 gap-4 border-b border-line-soft px-5 py-4 text-sm sm:grid-cols-2">
          <input type="hidden" name="intent" value="auto_config" />
          <label className="flex items-center gap-2 sm:col-span-2">
            <input type="checkbox" name="enabled" value="1" defaultChecked={config.enabled} className="h-4 w-4" />
            <span className="font-medium text-ink">รันอัตโนมัติตามเวลา</span>
          </label>
          <fieldset className="space-y-1.5 sm:col-span-2">
            <legend className="text-xs font-medium text-muted-ink">วันที่รัน</legend>
            <div className="flex flex-wrap gap-2">
              {DAYS.map((d, i) => (
                <label key={d} className="inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5">
                  <input type="checkbox" name="days" value={i} defaultChecked={config.days.includes(i)} className="h-3.5 w-3.5" />
                  {d}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="space-y-1.5">
            <label htmlFor="auto-hour" className="text-xs font-medium text-muted-ink">เวลา (เวลาไทย)</label>
            <NativeSelect id="auto-hour" name="hour" defaultValue={String(config.hour)}>
              {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, "0")}:00{h >= 1 && h <= 5 ? " (ช่วงคนใช้น้อย)" : ""}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="auto-level" className="text-xs font-medium text-muted-ink">อัปได้ถึงระดับ</label>
            <NativeSelect id="auto-level" name="level" defaultValue={config.level}>
              {LEVELS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
            </NativeSelect>
          </div>
          <label className="flex items-center gap-2 sm:col-span-2">
            <input type="checkbox" name="core" value="1" defaultChecked={config.core} className="h-4 w-4" />
            <span className="text-ink">รวม WordPress core (ตามระดับเดียวกัน)</span>
          </label>
          <p className="text-xs text-muted-ink sm:col-span-2">
            เลือกเว็บที่จะอัปอัตโนมัติ และรายการที่ห้ามอัป ได้ในแถวของแต่ละเว็บด้านล่าง
            {aiEnabled ? " · ถ้ามีรายการพัง AI จะสรุปสาเหตุและวิธีแก้ส่งทาง Telegram (ไม่แก้เอง)" : " · ตั้ง ANTHROPIC_API_KEY เพื่อให้ AI ช่วยสรุปสาเหตุเมื่อมีรายการพัง"}
          </p>
          <div className="sm:col-span-2">
            <button type="submit" className="inline-flex h-9 items-center rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-ink/90">บันทึก</button>
          </div>
        </Form>
      )}

      {runs.length > 0 && (
        <ul className="divide-y divide-line-soft">
          {runs.map((r) => {
            const s = r.summary ? (JSON.parse(r.summary) as Record<string, number>) : null;
            return (
              <li key={r.id} className="px-5 py-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-ink">
                    {fmt(r.started_at)} · {r.trigger === "schedule" ? "ตามเวลา" : "กดเริ่มเอง"} · {r.sites} เว็บ {r.queued} รายการ
                  </span>
                  <span className="text-xs text-muted-ink">
                    {!r.finished_at ? "กำลังทำ…" : s ? `สำเร็จ ${s.succeeded ?? 0}${s.rolled_back ? ` · ย้อนกลับ ${s.rolled_back}` : ""}${s.failed ? ` · ล้มเหลว ${s.failed}` : ""}` : r.queued === 0 ? "ไม่มีอะไรต้องอัป" : "เสร็จแล้ว"}
                  </span>
                </div>
                {r.ai_analysis && (
                  <details className="mt-1.5">
                    <summary className="cursor-pointer text-xs font-semibold text-ink-soft">AI วิเคราะห์สาเหตุ (ยังไม่ได้แก้อะไร)</summary>
                    <p className="mt-1 whitespace-pre-line rounded-xl bg-paper px-3 py-2 text-xs text-ink-soft">{r.ai_analysis}</p>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Per-site controls: opt in, run now, and items never updated automatically. */
export function AutoSiteControls({ siteId, enabled, skip, items, paused }: {
  siteId: string; enabled: boolean; skip: string[]; paused: boolean;
  items: { key: string; name: string; label: string }[];
}) {
  const options = [...new Map([...items.map((i) => [i.key, i] as const), ...skip.filter((k) => !items.some((i) => i.key === k)).map((k) => [k, { key: k, name: k.split(":").slice(1).join(":"), label: "" }] as const)]).values()];
  return (
    <div className="mb-3 rounded-[14px] border border-line-soft bg-paper/50 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Form method="post" className="flex items-center gap-2">
          <input type="hidden" name="intent" value="auto_site_toggle" />
          <input type="hidden" name="site_id" value={siteId} />
          <input type="hidden" name="enabled" value={enabled ? "0" : "1"} />
          <button type="submit" role="switch" aria-checked={enabled}
            className={`relative h-5 w-9 rounded-full transition-colors ${enabled ? "bg-emerald-500" : "bg-line"}`}>
            <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${enabled ? "left-[18px]" : "left-0.5"}`} />
            <span className="sr-only">อัปเดตอัตโนมัติ</span>
          </button>
          <span className="font-medium text-ink">อัปเดตอัตโนมัติ{enabled ? "เปิดอยู่" : "ปิดอยู่"}</span>
        </Form>
        <Form method="post">
          <input type="hidden" name="intent" value="auto_run_site" />
          <input type="hidden" name="site_id" value={siteId} />
          <button type="submit" disabled={paused}
            className="inline-flex h-8 items-center rounded-full border border-line bg-white px-3 text-xs font-semibold text-ink hover:bg-paper disabled:opacity-50">
            อัปเดตตามกฎตอนนี้
          </button>
        </Form>
      </div>
      {options.length > 0 && (
        <Form method="post" className="mt-2.5">
          <input type="hidden" name="intent" value="auto_site_skip" />
          <input type="hidden" name="site_id" value={siteId} />
          <p className="text-xs text-muted-ink">ห้ามอัปอัตโนมัติ (ยังอัปเองได้ตามปกติ)</p>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {options.map((o) => (
              <label key={o.key} className="inline-flex items-center gap-1.5 rounded-full border border-line bg-white px-2.5 py-1 text-xs">
                <input type="checkbox" name="skip" value={o.key} defaultChecked={skip.includes(o.key)} className="h-3.5 w-3.5" />
                {o.name}{o.label && <span className="text-faint-ink">{o.label}</span>}
              </label>
            ))}
          </div>
          <button type="submit" className="mt-2 text-xs font-semibold text-ink underline underline-offset-2">บันทึกรายการห้ามอัป</button>
        </Form>
      )}
    </div>
  );
}

/**
 * One button that queues every pending update on every connected site, opted
 * in or not. Major versions are left out unless asked for. Each job still goes
 * through backup → update → site check → rollback on the site.
 */
export function UpdateAllBar({ pending, siteCount, paused }: { pending: number; siteCount: number; paused: boolean }) {
  const nav = useNavigation();
  const running = nav.state !== "idle" && nav.formData?.get("intent") === "update_all";
  const [level, setLevel] = useState<"minor" | "all">("minor");
  return (
    <Form method="post" className="flex flex-col gap-3 rounded-[20px] border border-line bg-white px-5 py-4 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <p className="text-[16px] font-semibold text-ink">อัปเดตทุกเว็บ</p>
        <p className="mt-0.5 text-xs text-muted-ink">
          รออัปเดต {pending} รายการ ใน {siteCount} เว็บ · ข้ามเว็บที่ขาดการติดต่อ ปิดการแก้ไขไฟล์ หรือหมดสัญญา และรายการที่ตั้งให้ข้ามไว้
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect name="level" value={level} onChange={(e) => setLevel(e.target.value === "all" ? "all" : "minor")} aria-label="ระดับการอัปเดต" className="h-9 text-[13px]">
          <option value="minor">ไม่รวม Major (แนะนำ)</option>
          <option value="all">รวม Major ด้วย</option>
        </NativeSelect>
        <label className="inline-flex items-center gap-1.5 text-[13px] text-ink">
          <input type="checkbox" name="core" value="1" defaultChecked className="h-4 w-4 accent-ink" />
          รวม WordPress core
        </label>
        <ConfirmButton
          name="intent" value="update_all" disabled={paused || pending === 0 || running}
          confirmLabel="อัปเดตทั้งหมด"
          destructive={level === "all"}
          message={
            level === "all"
              ? `อัปเดตทุกรายการในทุกเว็บ รวม Major ด้วย? Major มักเปลี่ยนการทำงานของปลั๊กอิน ระบบย้อนกลับได้เฉพาะไฟล์ ถ้าปลั๊กอินแก้ฐานข้อมูลไปแล้วอาจย้อนไม่หมด`
              : `อัปเดตทุกรายการที่ไม่ใช่ Major ในทุกเว็บตอนนี้? ทุกงานสำรองก่อนอัป เช็กเว็บหลังอัป และย้อนกลับเองถ้าพัง เสร็จแล้วสรุปทาง Telegram`
          }
          className="inline-flex h-9 items-center gap-2 rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-ink/90 disabled:opacity-50"
        >
          {running ? "กำลังเริ่ม…" : "อัปเดตทั้งหมด"}
        </ConfirmButton>
      </div>
    </Form>
  );
}

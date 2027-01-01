import { contractTone } from "~/lib/contract";

const TONE_CLASS = {
  expired: "bg-rose-50 text-rose-700",
  urgent: "bg-[#FDE7DA] text-[#B4541A]",
  soon: "bg-[#FFF6C2] text-[#6B5B00]",
  ok: "bg-emerald-50 text-emerald-700",
  none: "bg-paper text-ink-soft",
} as const;

/** "เหลือ 12 วัน" / "หมดแล้ว 3 วัน" pill, coloured by how close the end date is. */
export function ContractCountdown({ days, end, lang, showDate = true }: { days: number | null; end: string | null; lang: "th" | "en"; showDate?: boolean }) {
  const tone = contractTone(days);
  const th = lang !== "en";
  const label =
    days === null
      ? th ? "ไม่มีวันหมด" : "No end date"
      : days < 0
        ? th ? `หมดแล้ว ${-days} วัน` : `Ended ${-days}d ago`
        : days === 0
          ? th ? "หมดวันนี้" : "Ends today"
          : th ? `เหลือ ${days} วัน` : `${days}d left`;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${TONE_CLASS[tone]}`}>{label}</span>
      {showDate && end && <span className="tabular-nums text-[11px] text-muted-ink">{end}</span>}
    </span>
  );
}

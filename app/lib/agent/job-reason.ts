/** The one line of a job log that says why it failed or rolled back. */
export function jobReason(log: string | null): string {
  const lines = (log ?? "").split(/\r?\n|\\n/).map((l) => l.replace(/^\d\d:\d\d:\d\d\s+/, "").replace(/&#8230;/g, "…").trim()).filter(Boolean);
  const upgrader = lines.find((l) => l.startsWith("upgrader:"));
  if (upgrader) {
    const parts = upgrader.slice(9).split("|").map((x) => x.trim()).filter(Boolean);
    return (parts[parts.length - 1] ?? "").slice(0, 160);
  }
  const hit = lines.find((l) => /เว็บพังหลังอัปเดต|เว็บมีปัญหาอยู่แล้ว|ไม่อัปเดต:|สำรองไฟล์.*ไม่สำเร็จ|ไม่ได้รับผล|ข้อผิดพลาด|อัปเดตไม่สำเร็จ|ไม่พบ|หยุดคิว|ปิดการแก้ไขไฟล์/.test(l));
  return (hit ?? lines[lines.length - 1] ?? "").slice(0, 160);
}

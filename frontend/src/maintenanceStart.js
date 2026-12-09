// Can maintenance start on a PAST date? Only if the car was free for the whole
// of that calendar day — the date picker has no time, so a day the car was out
// for even part of it (handed over, or back at 3 PM) is refused. Today and
// future dates are not judged here. The server applies the same rule: keep
// this file and backend/src/utils/maintenanceDate.js in step.
//
// All times are compared as Singapore wall-clock text ("YYYY-MM-DDTHH:mm"),
// which sorts correctly as a string.

const SG = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export const singaporeToday = () => SG.format(new Date()).slice(0, 10);

const wall = (v) => {
  const raw = String(v ?? "").trim();
  if (!raw) return "";
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) && raw.length > 10) {
    const d = new Date(raw);
    if (isNaN(d)) return "";
    const p = Object.fromEntries(SG.formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  }
  return raw.replace(" ", "T").slice(0, 16);
};

const FOREVER = "9999-12-31T23:59";

// The stretches a booking held `plate`: [{ from, to, returned }], as wall-clock text.
export function plateWindows(b, plate) {
  const history = Array.isArray(b.carHistory) ? b.carHistory : [];
  const out = history
    .filter((s) => s.plate === plate)
    .map((s) => ({ from: wall(s.from), to: wall(s.to), returned: true }));
  if (b.plate !== plate) return out;
  const stillOut = !!b.handoverAt && !b.actualReturnAt && !b.forceCompleted && !b.mileageIn;
  out.push({
    // The car left at the actual handover (or the car change); a booking never
    // handed over holds it for its scheduled dates.
    from: wall(history.length ? (b.currentCarFrom || b.start) : (b.handoverAt || b.start)),
    to: stillOut ? FOREVER : wall(b.actualReturnAt || b.end),
    returned: !stillOut,
  });
  return out;
}

const show = (w) => {
  if (!w || w === FOREVER) return "";
  const [d, t] = w.split("T");
  return `${new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })} ${t}`;
};

// True when saving this expense would put the car into Maintenance.
export const startsMaintenance = (category, car) =>
  category === "Repairs & Maintenance" && !!car && car.status !== "Maintenance";

// The message to refuse with, or "" when the car was free all of `date`.
export function maintenanceStartBlock(bookings, plate, date) {
  const day = String(date || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= singaporeToday()) return "";
  const dayStart = `${day}T00:00`;
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const dayEnd = `${next.toISOString().slice(0, 10)}T00:00`;
  let hit = null;
  for (const b of bookings || []) {
    if (b.cancelled) continue;
    for (const w of plateWindows(b, plate)) {
      if (!w.from || !w.to || !(w.from < dayEnd && w.to > dayStart)) continue;
      if (!hit || w.from < hit.w.from) hit = { b, w };
    }
  }
  if (!hit) return "";
  const when = `${show(hit.w.from)} – ${hit.w.returned ? show(hit.w.to) : "not yet returned"}`;
  return `${plate} was rented on ${new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })} (booking ${hit.b.id}, ${when}), so maintenance can't start on that date.`;
}

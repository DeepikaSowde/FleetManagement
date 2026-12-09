import { useState, useEffect } from "react";
import { totalInv } from "./theme";
import { flowForType } from "./Investors";
import { forfeitedDepositIncome } from "./ledgerUtils";
import api from "./services/api";
import { startsMaintenance, singaporeToday, maintenanceStartBlock } from "./maintenanceStart";

// Desired profit margin layered on top of breakeven costs when deriving the monthly target.
// Breakeven = money needed just to recover the car and cover its maintenance; the target
// aims a bit higher so the business is actually profitable, not just breaking even.
const TARGET_MARGIN_PCT = 15;

// Normalizes any date-ish value (a plain "YYYY-MM-DD" or a full datetime
// string/timestamp) down to its calendar date. Needed because booking.start
// and booking.end carry a specific pickup/return time — comparing those
// directly against a plain todayStr as strings is unreliable (e.g. a booking
// starting today at 12:29 pm would string-compare as "later" than today's
// bare date and get misread as Upcoming instead of Active). Falls back to a
// straight slice if the value isn't parseable, rather than throwing.
const toDateStr = (v) => {
  const d = new Date(v);
  return isNaN(d) ? String(v).slice(0, 10) : d.toISOString().slice(0, 10);
};

// Adds `months` calendar months to a date, clamping the day-of-month so e.g.
// 31 Jan + 1 month lands on 28/29 Feb rather than rolling into March. Used by
// generateAlerts' auto-detected multi-month installment schedule below.
const addMonthsClamped = (date, months) => {
  const d = new Date(date);
  const day = d.getDate();
  const target = new Date(d.getFullYear(), d.getMonth() + months, 1);
  const lastDayOfTarget = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day, lastDayOfTarget));
  target.setHours(d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
  return target;
};

// Single source of truth for "what date/time does this booking actually
// block through" — used by computeCarAvailabilityTimeline (the calendar),
// findOverlappingBooking (the conflict check), and buildAvailabilityConflictMessage
// (the banner text), so all three can never disagree about a booking's
// effective end:
//   - Vehicle already returned (actualReturnAt is set — happens the moment
//     forceCompleted is set via Confirm Return / Mark Done, regardless of
//     whether the booking has since reached "Closed") → actualReturnAt wins,
//     even if that's earlier than the originally scheduled end. This is what
//     lets days immediately after an early return open back up right away,
//     without waiting for the booking to reach "Closed".
//   - Not yet returned → booking.end, i.e. the current scheduled drop-off.
//     This is also what makes an EXTENSION work with no special-casing: when
//     staff push booking.end from the 24th to the 26th, this helper simply
//     reflects that new date immediately, since actualReturnAt still isn't set.
export const getEffectiveBookingEnd = (booking) => booking.actualReturnAt || booking.end;

// ── RENTAL DURATION (billing units) ─────────────────────────────────────────
// The one rule for "how long is this rental" in billable units, from the
// pickup and return date-times: under 24 hours it bills per HOUR (rounded up,
// at least 1); from 24 hours on it bills per DAY, rounded UP — any part of a
// day counts as a full day (6 days 7.5 h = 7 days). The New Booking wizard
// (duration chip + suggested price) and the booking Overview / list both read
// this, so the days a booking was priced on are the days it shows.
export const computeRentalDuration = (from, to) => {
  const hoursExact = from && to ? Math.max(0, (new Date(to) - new Date(from)) / 3600000) : 0;
  if (!(hoursExact > 0)) return { hoursExact: 0, isHourly: false, units: 0, unit: "day" };
  if (hoursExact < 24) return { hoursExact, isHourly: true, units: Math.max(1, Math.ceil(hoursExact)), unit: "hour" };
  return { hoursExact, isHourly: false, units: Math.max(1, Math.ceil(hoursExact / 24)), unit: "day" };
};

// ── COE / INSURANCE VALIDITY FOR A RENTAL ───────────────────────────────────
// Why a car can't be rented for a period that ends on `returnDate`
// ("YYYY-MM-DD"), or "" if it can: its COE or insurance has already expired,
// or expires before the rental ends. The expiry date itself still counts as
// valid, so a rental returning on that day is fine. One rule for Car
// Availability and New Booking.
export const coeInsuranceIssue = (car, returnDate) => {
  if (!car) return "";
  const today = new Date().toLocaleDateString("en-CA");
  const until = returnDate && returnDate > today ? returnDate : today;
  const fmt = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
  const check = (expiry, what) => {
    if (!expiry || expiry >= until) return "";
    return expiry < today ? `${what} expired` : `${what} expires ${fmt(expiry)}`;
  };
  return check(car.coe, "COE") || check(car.insuranceExpiry, "Insurance");
};

// ── CHANGE CAR: a booking's cars over time ──────────────────────────────────
// A booking can change car mid-rental (Change Car, see carSwap.js). The cars
// it used before are closed segments in `carHistory` ({ plate, from, to, ... },
// oldest first); `plate` is always the car it has NOW, held from
// `currentCarFrom` (the last swap) — or `start` if it never changed — to the
// booking's effective end. A booking that never changed car is one segment,
// so everything below behaves exactly as before for it.
export const getBookingCarSegments = (b) => {
  const history = Array.isArray(b.carHistory) ? b.carHistory : [];
  return [
    ...history.map((s, i) => ({ ...s, index: i, start: s.from, end: s.to, closed: true })),
    { plate: b.plate, index: history.length, start: b.currentCarFrom || b.start, end: getEffectiveBookingEnd(b), closed: false },
  ];
};

export const hasChangedCar = (b) => Array.isArray(b.carHistory) && b.carHistory.length > 0;

// Whole calendar days between two date(-time) strings, by their date part
// only. This is the Change Car day rule: the old car isn't counted on the
// swap day and the new car is, so the cars' days add up to the booking's.
// Every per-car day count on a changed booking (Car History, earning rows,
// days rented) uses this, so it always matches what the swap was priced on.
export const calendarDaysBetween = (from, to) => {
  if (!from || !to) return 0;
  const utc = (v) => {
    const [y, m, d] = String(v).slice(0, 10).split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.max(0, Math.round((utc(to) - utc(from)) / 86400000));
};

// ── ACTUAL RENTAL START ─────────────────────────────────────────────────────
// When the car actually went to the customer, as local wall-clock time
// ("YYYY-MM-DDTHH:mm", the format booking times use): the Vehicle Handover,
// not the scheduled Pickup. Actual Rental Days, Change Car and Car History all
// count from here. A booking with no handover on record uses its Pickup, as
// does an older record whose handover was entered after its first car change
// (that segment's own start is kept, so the days never run backwards).
export const rentalStartOf = (b) => {
  const raw = String(b.handoverAt || "");
  if (!raw) return b.start;
  let local = raw.slice(0, 16);
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)) {
    const d = new Date(raw);
    if (isNaN(d)) return b.start;
    local = `${d.toLocaleDateString("en-CA")}T${d.toTimeString().slice(0, 5)}`;
  }
  const first = Array.isArray(b.carHistory) ? b.carHistory[0] : null;
  if (first?.to && local > String(first.to).slice(0, 16)) return first.from || b.start;
  return local;
};

// ── AGREED RATE ─────────────────────────────────────────────────────────────
// The rate the customer was actually given, per day (per hour under 24h). The
// stored `rate` is the car's suggested rate filled in by the wizard; the Total
// Rental Amount may have been typed differently, so it is what counts: that
// amount (plus any extension rental) over the booked duration — the same
// figure the Pricing step shows. Once a car change moved to a new rate, the
// stored rate IS the chosen one. Monthly contracts, and records with no rental
// amount, use the stored rate (`storedRate`).
export const agreedRateOf = (b, storedRate = b.rate) => {
  const stored = { rate: Number(storedRate) || 0, isHourly: false };
  const amount = Number(b.rentalAmount);
  if (b.rentalType === "monthly" || !(amount > 0)) return stored;
  const d = computeRentalDuration(b.start, b.end);
  if (!(d.units > 0)) return stored;
  const extended = (b.charges || [])
    .filter((c) => c.type === "extension_rental")
    .reduce((s, c) => s + (Number(c.amount) || 0), 0);
  return { rate: Math.round(((amount + extended) / d.units) * 100) / 100, exact: (amount + extended) / d.units, isHourly: d.isHourly };
};

// The agreed rate in force on car number `index` of a booking (0 = the first).
export const segmentRateOf = (b, index) => {
  const history = Array.isArray(b.carHistory) ? b.carHistory : [];
  const stored = index < history.length ? history[index].rate : b.rate;
  if (history.slice(0, index).some((s) => s.rateMode === "new")) return { rate: Number(stored) || 0, isHourly: false };
  return agreedRateOf(b, stored);
};

// Days one car segment of a CHANGED booking covers. A closed segment keeps
// the days fixed at its swap; the current car runs from the swap to the
// booking's return date.
export const segmentDays = (b, s) => {
  if (s.closed && s.days !== null && s.days !== undefined && Number.isFinite(Number(s.days))) return Number(s.days);
  return calendarDaysBetween(s.start, s.closed ? s.end : b.end);
};

// The bookings holding `plate`, each narrowed to just the stretch it held
// that car — so the availability timeline and the conflict check (written
// for one car per booking) see a changed booking correctly: the old car is
// "returned" at the swap time and free from then, and the new car is only
// taken from the swap onward. Bookings that never changed car pass through
// untouched.
export const bookingWindowsForPlate = (bookings, plate) => bookings.flatMap((b) => {
  if (!hasChangedCar(b)) return b.plate === plate ? [b] : [];
  return getBookingCarSegments(b)
    .filter((s) => s.plate === plate)
    .map((s) => (s.closed
      ? { ...b, plate, start: s.from, end: s.to, actualReturnAt: s.to }
      : { ...b, start: s.start }));
});

// Rental days a booking put on one car — the whole booking for an unchanged
// one, or just that car's segment(s). For per-car utilization figures.
export const bookingDaysOnPlate = (b, plate) => getBookingCarSegments(b)
  .filter((s) => s.plate === plate && s.start && s.end)
  .reduce((sum, s) => sum + (hasChangedCar(b)
    ? segmentDays(b, s)
    : Math.max(0, Math.round((new Date(s.end) - new Date(s.start)) / 86400000))), 0);

// ── INVOICE CALC ─────────────────────────────────────────────────────────────
// Single source of truth for a booking's full invoice picture — used by the
// Bookings table/detail view, and by computeBookingStatus below to decide
// whether a Completed booking has been fully paid off (→ Closed).
//
// Two totals matter here and they are deliberately different things:
//   - `agreementTotal`  — the signed quote: Rental Vehicle Charge + Delivery
//     + Collection + Additional Driver + Other Charges + any itemized
//     charges added in the New Booking wizard's Pricing & Charges step
//     (origin: "booking"), then VAT. This is what Pricing Details shows, and
//     it never changes after the booking is created — everything in it was
//     itemized before the agreement was signed.
//   - `finalInvoiceTotal` — the agreement total plus whatever's been added
//     afterward in Charges & Payment (origin: "return" — taxable charges
//     pushed back through VAT, non-taxable charges added flat on top). This
//     is the actual amount owed, and what Overview's Payment Summary and the
//     Payments section use for Balance Due.
// Security Deposit is intentionally excluded from both — it's refundable,
// not a rental charge, so it's tracked as its own figure.
export const computeBookingInvoice = (b) => {
  // Once a vehicle is actually returned, actualReturnAt reflects when it
  // really came back (early or late) — the invoice should bill for that,
  // not the originally planned end date/time.
  const effectiveEnd = b.actualReturnAt || b.end;
  const days = (b.start && effectiveEnd) ? Math.max(0, Math.round((new Date(effectiveEnd) - new Date(b.start)) / 86400000)) : 0;
  // Rental charge is the stored Total Rental Amount when present (entered in
  // Pricing & Charges — it already accounts for hourly/short rentals and any
  // agreed price); older bookings without it fall back to daily rate × days.
  // Kept in sync with Booking.jsx's copy of this function.
  const rentalRaw = b.rentalAmount;
  const hasRental = rentalRaw !== undefined && rentalRaw !== null && String(rentalRaw).trim() !== "" && !isNaN(Number(rentalRaw));
  const rateCharge = hasRental ? Number(rentalRaw) : (Number(b.rate) || 0) * days;
  const deliveryCharge = Number(b.deliveryCharge) || 0;
  const collectionCharge = Number(b.collectionCharge) || 0;
  const additionalDriverCharge = Number(b.additionalDriverCharge) || 0;
  const otherCharges = Number(b.otherCharges) || 0;
  const deposit = Number(b.deductible) || 0;
  const vatPct = Number(b.vatRate) || 0;

  // Charges are split by when they were itemized. `origin: "booking"` ones
  // came from the New Booking wizard's Pricing & Charges step — they're part
  // of what's signed, so they're baked into the Agreement Total below right
  // alongside the 4 fixed fields. Everything else (added later, in Charges &
  // Payment after return) keeps only ever affecting the Final Invoice Total,
  // never the Agreement Total — same behavior as before this split existed.
  // Kept in sync with Booking.jsx's copy of this function — see that file's
  // comment for the full rationale.
  const charges = b.charges || [];
  const bookingCharges = charges.filter(c => c.origin === "booking");
  const postCharges = charges.filter(c => c.origin !== "booking");

  const bookingChargesTaxableTotal = bookingCharges.filter(c => c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const bookingChargesNonTaxableTotal = bookingCharges.filter(c => !c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0);

  const fixedChargesSubtotal = rateCharge + deliveryCharge + collectionCharge + additionalDriverCharge + otherCharges;
  const agreementTaxableBase = fixedChargesSubtotal + bookingChargesTaxableTotal;
  const agreementVatAmount = agreementTaxableBase * (vatPct / 100);
  const agreementSubtotal = fixedChargesSubtotal + bookingChargesTaxableTotal + bookingChargesNonTaxableTotal;
  const agreementTotal = agreementTaxableBase + agreementVatAmount + bookingChargesNonTaxableTotal;

  const taxableChargesTotal = postCharges.filter(c => c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const nonTaxableChargesTotal = postCharges.filter(c => !c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const taxableSubtotal = agreementTaxableBase + taxableChargesTotal;
  const finalVatAmount = taxableSubtotal * (vatPct / 100);
  const finalInvoiceTotal = taxableSubtotal + finalVatAmount + bookingChargesNonTaxableTotal + nonTaxableChargesTotal;

  // Extend Booking's contribution to Balance Due is worked out separately
  // from finalInvoiceTotal above (unchanged) — see Booking.jsx's copy of this
  // function for the full rationale. In short: combining an extension into
  // one taxable subtotal then flooring once lets a pre-existing overpayment
  // silently discount the extension; an extension's own Grand Total must
  // always add in full on top of whatever was already owed.
  const extensionCharges = postCharges.filter(c => c.origin === "extension");
  const otherPostCharges = postCharges.filter(c => c.origin !== "extension");
  const otherTaxableChargesTotal = otherPostCharges.filter(c => c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const otherNonTaxableChargesTotal = otherPostCharges.filter(c => !c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const preExtensionTaxableSubtotal = agreementTaxableBase + otherTaxableChargesTotal;
  const preExtensionVatAmount = preExtensionTaxableSubtotal * (vatPct / 100);
  const preExtensionInvoiceTotal = preExtensionTaxableSubtotal + preExtensionVatAmount + bookingChargesNonTaxableTotal + otherNonTaxableChargesTotal;
  const extensionGrandTotal = extensionCharges.reduce((s, c) => {
    const amt = Number(c.amount) || 0;
    return s + (c.taxable ? amt * (1 + vatPct / 100) : amt);
  }, 0);

  // Older bookings only ever had a single amountCollected value from the
  // wizard's Payment step — surface that as the first "payment" if no
  // payments array has been recorded yet, so history is never empty when
  // money has actually changed hands.
  const payments = b.payments || (Number(b.amountCollected) > 0
    ? [{ id: "seed", amount: Number(b.amountCollected), method: b.paymentMethod || "Cash", reference: b.referenceCode || "", addedAt: b.createdAt || null }]
    : []);
  const totalPaid = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  // Every extension is its own mini-ledger — its own Total, its own Paid, its
  // own Balance. A payment counts toward an extension ONLY when it's
  // explicitly tagged origin: "extension" at the point it's recorded (the
  // Extend Booking wizard's own Payment step). Kept in sync with Booking.jsx's
  // copy of this same formula.
  const extensionPaid = payments.filter(p => p.origin === "extension").reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const originalPaid = totalPaid - extensionPaid;
  const extensionBalance = Math.max(0, extensionGrandTotal - extensionPaid);
  const preExtensionBalance = Math.max(0, preExtensionInvoiceTotal - originalPaid);
  const balanceDue = preExtensionBalance + extensionBalance;

  return {
    days, rateCharge, deliveryCharge, collectionCharge, additionalDriverCharge, otherCharges, deposit, vatPct,
    agreementSubtotal, agreementVatAmount, agreementTotal,
    charges, bookingCharges, postCharges,
    taxableChargesTotal, nonTaxableChargesTotal, taxableSubtotal, finalVatAmount, finalInvoiceTotal,
    payments, totalPaid, balanceDue, originalPaid,
    // Kept in sync with Booking.jsx's copy — see that file for why these are exposed.
    extensionCharges, otherPostCharges, extensionGrandTotal, preExtensionInvoiceTotal, preExtensionBalance,
    extensionPaid, extensionBalance,
  };
};

// Recognized rental income for ONE earning row — the same figure P&L →
// Earnings sums into its "Total Earnings" KPI. For a daily/hourly rental,
// that's the linked booking's current finalInvoiceTotal (already reflects
// any extension, since computeBookingInvoice recomputes it live from the
// booking's actual end date/charges, and already excludes the refundable
// security deposit). A monthly contract recognizes income per contract
// month — each month is its own earning row with nothing to recompute, so
// that row's own stored total is used instead. Any other screen that needs
// "how much rental income does this earning row represent" should call this
// rather than reading e.total directly, so it can never silently drift from
// what P&L shows for the same row.
export const computeEarningTotal = (e, bookingById) => {
  const b = bookingById[e.bookingId];
  if (b && b.rentalType !== "monthly") {
    const invoiceTotal = computeBookingInvoice(b).finalInvoiceTotal;
    // A changed booking has one earning row per car; each gets its share of
    // the invoice in proportion to its rental, so the rows still add up to
    // exactly the booking's invoice.
    const split = computeCarEarningSplit(b);
    if (!split) return invoiceTotal;
    const rental = split.reduce((s, r) => s + r.total, 0);
    return rental > 0 ? invoiceTotal * ((Number(e.total) || 0) / rental) : invoiceTotal / split.length;
  }
  return Number(e.total) || 0;
};

// How a DAILY booking that changed car splits its rental across the cars,
// one entry per car segment (oldest first) — what each car's earning row
// holds, so P&L and per-car profit credit each car with what it earned.
// A closed segment keeps the rental share fixed at the swap (rentalShare,
// worked out by carSwap.js); the current car gets the rest: the agreed
// rental plus any swap rate difference, less what the earlier cars took.
// Returns null for a booking that never changed car (or a monthly contract,
// whose earnings are per collected month instead).
export const computeCarEarningSplit = (b) => {
  if (!hasChangedCar(b) || b.rentalType === "monthly") return null;
  const inv = computeBookingInvoice(b);
  const rateAdjustments = (b.charges || [])
    .filter((c) => c.origin === "swap" && c.kind === "rate_adjustment")
    .reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const rental = inv.rateCharge + rateAdjustments;
  const segs = getBookingCarSegments(b);
  const closedTotal = segs.filter((s) => s.closed).reduce((s, seg) => s + (Number(seg.rentalShare) || 0), 0);
  return segs.map((s) => ({
    plate: s.plate,
    start: s.start,
    end: s.closed ? s.end : b.end,
    // Calendar days, the same rule the swap was priced on (see segmentDays).
    days: segmentDays(b, s),
    rate: Math.round((Number(s.closed ? s.rate : b.rate) || 0) * 100) / 100,
    total: Math.round((s.closed ? Number(s.rentalShare) || 0 : rental - closedTotal) * 100) / 100,
  }));
};

// A booking is "closed out" once it's reached either terminal status —
// Completed (returned, balance may still be pending) or Closed (returned AND
// fully paid). Anything that should react to a booking being done — earnings
// generation, releasing the car — needs both, not just a literal "Completed"
// check, since a booking that's paid in full at return time goes straight to
// Closed and would otherwise never match "Completed".
export const isBookingClosedOut = (status) => status === "Completed" || status === "Closed";

// ── STATUS DERIVATION ────────────────────────────────────────────────────────
// Booking status is derived from today's date vs start/end, instead of being a
// static field that only changes when someone clicks a button. "Cancelled" is
// one status nothing can infer from dates, so it stays a manual flag — and so
// does "forceCompleted", which lets staff close a booking early (car returned
// ahead of schedule) without needing every other status to become manual too.
// Exported so any screen that needs "what would this booking's status be on
// date X" (not just today) can reuse this exact logic — e.g. the Booking
// module's forward-looking availability timeline calls this once per day.
//
// Full lifecycle: Upcoming -> Vehicle Handover -> Active -> Completed -> Closed.
// A completed state is only ever reached through an actual Vehicle Return
// (booking.forceCompleted — set by Booking.jsx's "Confirm Return & Generate
// Invoice" action, or the manual "Mark Done" override), which is also the
// moment an invoice gets generated. The clock alone (todayStr passing endStr)
// never promotes a booking to Completed/Closed on its own — a booking whose
// return date has passed but hasn't actually been returned yet just stays
// "Ending Today" until staff act on it, so "Completed" always genuinely means
// "vehicle returned + invoice generated", never "we stopped tracking it".
// From there, a completed booking advances one step further, from
// "Completed" to "Closed", once it's fully paid (including any Fuel Charge or
// other charge added after return) — any pending balance keeps it in "Completed".
export const computeBookingStatus = (booking, todayStr) => {
  if (booking.cancelled) return "Cancelled";

  const resolveCompletion = () => {
    const { balanceDue } = computeBookingInvoice(booking);
    return balanceDue <= 0 ? "Closed" : "Completed";
  };

  // forceCompleted is the one true "this booking is done" signal — it's only
  // ever set alongside an actual return (Confirm Return, or Mark Done as its
  // manual equivalent) — so it always wins, regardless of dates.
  if (booking.forceCompleted) return resolveCompletion();
  if (!booking.start || !booking.end) return booking.status || "Active";

  const endStr = toDateStr(booking.end);

  // Vehicle Handover — capturing Starting Odometer, Starting Fuel, and
  // Vehicle Condition — is what actually starts the rental. Per the required
  // lifecycle, a booking can't become Active without Handover actually
  // completing, so it stays "Upcoming" until handoverAt is set (Booking.jsx's
  // "⏳ Awaiting Handover" flag surfaces this to staff) instead of silently
  // reporting Active with no Starting Mileage/Fuel/Condition on file. This is
  // checked BEFORE any startStr comparison so an early handover (staff hand
  // the car over ahead of the originally planned pickup date) correctly
  // moves the booking to Active right away, rather than staying "Upcoming"
  // until the calendar catches up to the planned start date. Once handover
  // has genuinely happened, it no longer matters whether today is before,
  // on, or after the originally planned start — only the end date decides
  // Ending Today / Overdue / Active from here.
  if (!booking.handoverAt) return "Upcoming";

  if (todayStr === endStr) return "Ending Today";
  // Past the return date without an actual Vehicle Return recorded — the car
  // is genuinely late, so it reads "Overdue" (distinct from a booking that is
  // legitimately ending today). It never completes itself off a date alone;
  // Completed must be earned by a real return (see forceCompleted above).
  if (todayStr > endStr) return "Overdue";
  return "Active"; // handed over, and (start <=) today < end
};

// A car's status is fully derived — Maintenance is the one state that can't
// be inferred from bookings (set by a Repairs & Maintenance expense, cleared
// only by Complete Maintenance), everything else follows directly from the
// car's own bookings:
//   Maintenance   → the stored flag, until Complete Maintenance
//   Ending Today  → has a booking whose derived status is "Ending Today"
//   On Rental     → has a booking whose derived status is "Active"
//   Upcoming      → has a future booking ("Upcoming") and nothing above applies
//   Available     → none of the above
const computeFleetStatus = (car, bookingsWithStatus) => {
  if (car.status === "Maintenance") return "Maintenance";
  const carBookings = bookingsWithStatus.filter(b => b.plate === car.plate);
  // An overdue booking (past its end date, not yet returned) still has the car
  // physically out, so it counts the same as "Ending Today" at the fleet level.
  if (carBookings.some(b => b.status === "Ending Today" || b.status === "Overdue")) return "Ending Today";
  if (carBookings.some(b => b.status === "Active")) return "On Rental";
  if (carBookings.some(b => b.status === "Upcoming")) return "Upcoming";
  return "Available";
};

// Collapse the 5 live fleet statuses (computeFleetStatus) into the 3 buckets the
// Fleet page and Dashboard actually count on — so every count agrees:
//   On Rental  = On Rental + Ending Today (+ Overdue) — car is physically out
//   Maintenance = Maintenance             — car is in the garage (its own bucket)
//   Available  = Available + Upcoming     — free to rent right now
// Option B: Maintenance is NOT folded into Available, so
//   Total = Available + On Rental + Maintenance.
export const fleetDisplayStatus = (status) => {
  if (status === "On Rental" || status === "Ending Today" || status === "Overdue") return "On Rental";
  if (status === "Maintenance") return "Maintenance";
  return "Available";
};

// Projects a car's availability forward day-by-day (used by the Booking
// module's 10-day timeline, and by the New Booking wizard's Pickup/Return
// calendars — both read this same projection, so neither can disagree with
// the other or with checkBookingConflict about what's actually available).
// It relies on the exact same logic "today" status already uses, just
// replayed once per day instead of once for today.
//   Maintenance   → every day while the car is under maintenance: there is no
//                   end date until Complete Maintenance is used in Fleet
//   Ending Today  → dateStr is exactly a booking's effective end date (see
//                   getEffectiveBookingEnd — the actual return date once
//                   returned, otherwise the current/latest scheduled end,
//                   which is also whatever an extension has pushed it to)
//   On Rental     → dateStr falls STRICTLY WITHIN a booking's (start, effective
//                   end) range, regardless of status — Active, Upcoming-awaiting-
//                   handover, Overdue-not-yet-returned, or even
//                   Completed/Closed all reserve their own date range the
//                   same way. Deliberately NOT derived from
//                   computeBookingStatus's per-day status here: once a
//                   booking's forceCompleted flag is set (Completed/Closed),
//                   computeBookingStatus reports that status for every date
//                   unconditionally, which made a completed booking
//                   invisible to this timeline entirely — a booking marked
//                   done still reserved real calendar days
//                   (its [start, effective end) range) that checkBookingConflict
//                   (a plain date-range overlap, independent of status) correctly
//                   flagged as booked, so the calendar showed those days as
//                   open only for a conflict message to appear right after
//                   selecting one.
//                   An overdue, not-yet-returned booking additionally blocks
//                   every projected day beyond its effective end too — since
//                   there's no actual return recorded yet, there's no known
//                   date to stop blocking at.
//   Available     → every other day, including the exact PICKUP day (car is
//                   free until that booking's own start time, then out —
//                   availableUntil carries that cutoff, symmetric to how the
//                   exact effective-end day carries availableFrom) and the
//                   exact effective-end day itself (free from the return
//                   time onward). A day can carry both availableFrom AND
//                   availableUntil if one booking returns and a different
//                   one begins that same calendar day.
// Exported so Booking.jsx renders from this, rather than re-deriving statuses itself.
export const computeCarAvailabilityTimeline = (car, bookings, days = 10, fromDateStr) => {
  const start = fromDateStr ? new Date(fromDateStr) : new Date();
  const carBookings = bookingWindowsForPlate(bookings.filter(b => !b.cancelled), car.plate);

  // "HH:MM" pulled straight from the stored naive datetime string, so the
  // return time shown to the user matches what was entered (no UTC shift).
  const timeOf = (v) => (typeof v === "string" && v.includes("T") ? v.slice(11, 16) : "");

  // Real "today" — used to tell a genuinely-overdue booking (its scheduled end
  // has already passed with no return recorded, so the car is still out) apart
  // from a booking that simply hasn't reached its scheduled end yet. Only the
  // overdue one should keep future projected days blocked indefinitely.
  const todayStr = new Date().toISOString().slice(0, 10);

  const timeline = [];
  for (let i = 0; i < days; i++) {
    const dateStr = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);

    let status = "Available"; // days before a future booking's start default here
    let availableFrom = null;  // set when a booking's effective end lands today: car is free FROM this time
    let availableUntil = null; // set when a booking's start lands today: car is free UNTIL this time

    if (car.status === "Maintenance") {
      status = "Maintenance";
    } else {
      let occupied = false;         // out all day (mid-rental, or overdue & not returned)
      let turnoverTime = null;      // latest return time if a booking's effective end lands today
      let startTurnoverTime = null; // earliest pickup time if a booking's start lands today
      for (const b of carBookings) {
        if (!b.start) continue;
        const returned = !!b.actualReturnAt;
        const effectiveEndSrc = getEffectiveBookingEnd(b);
        if (!effectiveEndSrc) continue;
        const bStart = toDateStr(b.start);
        const bEffEnd = toDateStr(effectiveEndSrc);
        // Genuinely overdue right now: not returned, and its (still
        // scheduled) end has already passed in real time. Distinct from a
        // booking whose scheduled end simply hasn't arrived yet — that one
        // frees up normally on its own effective end date, handled by the
        // turnover branch below.
        const isOverdueNow = !returned && todayStr > toDateStr(b.end);

        if (bStart === bEffEnd) {
          // Picked up and effectively ended within the same calendar day —
          // can't cleanly split into "available until"/"available from"
          // windows without knowing the exact order relative to any other
          // same-day booking, so keep this one simple: the whole day is out.
          if (dateStr === bStart) occupied = true;
          continue;
        }

        if (dateStr === bStart) {
          // Pickup day: car is free until this booking's own start time, then
          // out. If more than one booking starts today, take the EARLIEST
          // pickup time so availability never claims past the point any of
          // them begins.
          const t = timeOf(b.start);
          if (t && (startTurnoverTime === null || t < startTurnoverTime)) startTurnoverTime = t;
        } else if (dateStr > bStart && dateStr < bEffEnd) {
          occupied = true;
        } else if (dateStr === bEffEnd) {
          // The scheduled return day itself only turns into a "free from
          // this time" turnover when it actually could still happen on
          // schedule (or already did) — i.e. isOverdueNow is false. Once
          // isOverdueNow is true, real time has already passed this same
          // date with no return recorded, so this day never became a real
          // handback either — it stays fully occupied, exactly like every
          // day after it, instead of optimistically showing "available
          // from" a return that's already known (in hindsight) not to have
          // happened.
          if (isOverdueNow) {
            occupied = true;
          } else {
            const t = timeOf(effectiveEndSrc);
            if (t && (turnoverTime === null || t > turnoverTime)) turnoverTime = t;
          }
        } else if (isOverdueNow && dateStr > bEffEnd) {
          occupied = true;
        }
      }
      if (occupied) {
        status = "On Rental"; // a full-day rental (or another booking) wins over any turnover
      } else {
        status = "Available";
        if (turnoverTime) availableFrom = turnoverTime;   // e.g. "13:00" → UI shows "available from 1:00 PM"
        if (startTurnoverTime) availableUntil = startTurnoverTime; // e.g. "14:00" → UI shows "available until 2:00 PM"
      }
    }

    timeline.push({ date: dateStr, status, availableFrom, availableUntil });
  }
  return timeline;
};

// Overlap check for double-booking prevention: two rental periods for the
// same car clash if one starts before the other ends and ends after the
// other starts. End date is treated as a same-day turnover (checkout in the
// morning, new pickup that evening is allowed) — a common car-rental convention.
const rangesOverlap = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && aEnd > bStart;

// Checks every non-cancelled booking for the same plate for a date clash.
// Pass excludeBookingId when checking an edit to a booking against itself.
// When more than one existing booking overlaps the requested range, the
// NEAREST one (earliest start) is returned — that's the one that actually
// determines "the last available date" the validation message below needs,
// since it's the first thing blocking the requested range.
// Overlaps against getEffectiveBookingEnd, not the raw b.end — the same
// helper computeCarAvailabilityTimeline uses — so a booking returned early
// stops blocking new bookings the moment the return is recorded (no need to
// wait for it to reach "Closed"), and a booking whose drop-off was extended
// stays blocking through the new end date immediately.
// An Overdue booking (past its scheduled end, car not yet actually returned)
// must keep blocking new bookings indefinitely — not just up to the original
// end date it already missed — until a real return is recorded. Without
// this, getEffectiveBookingEnd falls back to the stale booking.end for a
// still-open booking, so a new booking starting after that missed date would
// see no overlap at all and let the car be double-booked while it's still
// physically out. Mirrors computeCarAvailabilityTimeline's own isOverdueNow
// check, which already treats these days as occupied on the calendar view.
const FAR_FUTURE_MS = new Date(8640000000000000).getTime();
export const conflictBlockingEnd = (b) => {
  const effectiveEnd = getEffectiveBookingEnd(b);
  if (!b.actualReturnAt && !b.cancelled && effectiveEnd) {
    const todayStr = new Date().toISOString().slice(0, 10);
    if (todayStr > toDateStr(effectiveEnd)) return FAR_FUTURE_MS;
  }
  return effectiveEnd ? new Date(effectiveEnd).getTime() : null;
};

const findOverlappingBooking = (bookings, plate, start, end, excludeBookingId) => {
  if (!start || !end) return null;
  const newStart = new Date(start).getTime();
  const newEnd = new Date(end).getTime();
  const holding = bookingWindowsForPlate(bookings.filter(b => b.id !== excludeBookingId && !b.cancelled), plate);
  const conflicts = holding.filter(b => {
    if (!b.start) return false;
    const blockingEnd = conflictBlockingEnd(b);
    return blockingEnd !== null && rangesOverlap(newStart, newEnd, new Date(b.start).getTime(), blockingEnd);
  });
  if (conflicts.length === 0) return null;
  return conflicts.reduce((nearest, b) =>
    new Date(b.start).getTime() < new Date(nearest.start).getTime() ? b : nearest
  );
};

// Adds/subtracts whole days to a "YYYY-MM-DD" string, staying in plain
// calendar-date land (no time-of-day/timezone drift). Built entirely in UTC via
// Date.UTC so it never touches the local timezone — the previous version parsed
// local midnight and read it back with toISOString (UTC), which shifted the
// result back a day in timezones ahead of UTC (e.g. SGT UTC+8), making the
// booking-conflict message off by one (e.g. "available until Aug 11" when the
// existing booking starts Aug 13, instead of Aug 12). Date.UTC also normalizes
// month/day overflow, so day 0 or 32 rolls into the neighbouring month.
const addDaysToDateStr = (dateStr, n) => {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

// Fixed en-US, no-year format ("Aug 1") so the validation message reads the
// same regardless of the browser's locale — matches the style used in the
// example the message is modeled on.
const formatShortDate = (dateStr) =>
  new Date(dateStr + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });

// Builds the specific, actionable conflict message for the booking form —
// built entirely from the nearest conflicting booking findOverlappingBooking
// already found, so this is presentation only, not a second source of truth
// for what conflicts. Reads getEffectiveBookingEnd (not conflict.end
// directly) so the printed date always matches whatever findOverlappingBooking
// actually blocked against — e.g. a booking returned early on the 22nd shows
// "available again from the 23rd", not the original scheduled the 25th.
// Two shapes:
//   - requested start is BEFORE the conflict's start (a partial overlap,
//     e.g. requesting Jul 22–Aug 3 against an Aug 1–Aug 12 booking): tell
//     the person the last date they can still book through.
//   - requested start is ON/AFTER the conflict's start (the car is already
//     out for the whole requested window): tell them when it frees up next.
export const buildAvailabilityConflictMessage = (conflict, requestedStart) => {
  const conflictStartStr = toDateStr(conflict.start);
  const conflictEndStr = toDateStr(getEffectiveBookingEnd(conflict));
  const requestedStartStr = toDateStr(requestedStart);
  const todayStr = new Date().toISOString().slice(0, 10);
  const isOverdueNow = !conflict.actualReturnAt && !conflict.cancelled && todayStr > conflictEndStr;

  if (requestedStartStr < conflictStartStr) {
    const lastAvailable = addDaysToDateStr(conflictStartStr, -1);
    return `This vehicle is available only until ${formatShortDate(lastAvailable)}. An existing booking starts on ${formatShortDate(conflictStartStr)}. Please select an end date on or before ${formatShortDate(lastAvailable)} or choose another vehicle.`;
  }

  // An overdue, not-yet-returned booking has no real "available again" date —
  // it stays blocked until the actual return is recorded, so the message
  // says that plainly instead of quoting the missed date as if it still holds.
  if (isOverdueNow) {
    return `This vehicle is Overdue — it was due back on ${formatShortDate(conflictEndStr)} and hasn't been returned yet. It isn't available for new bookings until the return is completed.`;
  }

  const nextAvailable = addDaysToDateStr(conflictEndStr, 1);
  return `This vehicle is booked from ${formatShortDate(conflictStartStr)} to ${formatShortDate(conflictEndStr)}. It will be available again from ${formatShortDate(nextAvailable)}. Please choose a different start date or another vehicle.`;
};

// IC/ID Number → most recent past customer record with that exact IC, if any.
// Booking history is the only "customer database" this app has (per product
// decision — no separate customers table), so this scans `bookings` rather
// than introducing a new data source. Matches on the normalized (uppercase,
// alphanumeric-only) IC the same way handleICChange in FleetOpzApp.jsx
// normalizes before calling this, so callers don't need to normalize twice.
// Returns null (not undefined) when nothing matches, so callers can rely on
// `match?.field` without worrying about the distinction.
export const findCustomerByIC = (bookings, ic) => {
  const normalized = (ic || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!normalized) return null;

  // Sort newest-first (by start date) so if the same IC appears on multiple
  // past bookings under slightly different details, the most recent one wins
  // — that's the version of the customer's info most likely still accurate.
  const matches = bookings
    .filter(b => (b.ic || "").toUpperCase().replace(/[^A-Z0-9]/g, "") === normalized)
    .sort((a, b) => new Date(b.start) - new Date(a.start));

  if (matches.length === 0) return null;

  const latest = matches[0];
  return {
    customer: latest.customer || "",
    contact: latest.contact || "",
    passport: latest.passport || "",
    license: latest.license || "",
    licenseExpiry: latest.licenseExpiry || "",
    address: latest.address || "",
  };
};

export const useFleetData = () => {
  const [fleet, setFleet] = useState([]);
  const [bookings, setBookings] = useState([]);
  const [earnings, setEarnings] = useState([]);
  const [expenses, setExpenses] = useState([]);
  const [restrictedLicenses, setRestrictedLicenses] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [employees, setEmployees] = useState([]);
  // User Management module data (admin users, role permission grid, audit log).
  const [users, setUsers] = useState([]);
  const [rolePermissions, setRolePermissions] = useState(null); // null → module uses its built-in default until loaded
  // Cell keys ("role|module|action") with a save in flight — lets the toggle
  // switch disable itself while pending, so a rapid double-click can't fire a
  // second, overlapping PUT for the same cell.
  const [pendingPermissionToggles, setPendingPermissionToggles] = useState(() => new Set());
  const [auditLogs, setAuditLogs] = useState([]);
  // Investors module data (investor profiles + their unified money ledger).
  const [investors, setInvestors] = useState([]);
  const [investorTx, setInvestorTx] = useState([]);
  // The cap table — kept apart from the money ledger above, because ownership
  // changes only through an agreed, dated event (see ownership_events on the
  // server). `ownershipMode` is the tenant's sign-off setting.
  const [ownershipEvents, setOwnershipEvents] = useState([]);
  const [ownershipMode, setOwnershipMode] = useState("admin_attest");
  // The Opening Ownership group and its status: "Open" (more Opening investors
  // may join) or "Confirmed" (frozen for good by Confirm Opening Ownership).
  const [openingOwnership, setOpeningOwnership] = useState({ status: "Open", investors: [] });
  // What the investors agreed the WHOLE business is worth. Each stake is that
  // percentage of it, so there is one figure, not one per investor.
  const [companyValuation, setCompanyValuation] = useState(null);
  const [valuationHistory, setValuationHistory] = useState([]);
  // Company Loans as the Ledger and Cash Flow see them: one entry per loan
  // received and per repayment. The loans themselves are managed (Admin only)
  // in Investors → Company Loans, which loads its own data.
  const [companyLoanEntries, setCompanyLoanEntries] = useState([]);
  const [loaded, setLoaded] = useState(false); // false until the first server fetch resolves

  // ── LOAD FROM BACKEND ──────────────────────────────────────────────────────
  // On mount, pull all four collections from the API. Everything downstream
  // (status derivation, KPIs, alerts, P&L) recomputes from these arrays exactly
  // as it did when the data came from localStorage — only the source changed.
  const reload = async () => {
    // Promise.allSettled, not .all: now that the API enforces the Role &
    // Permission grid per module, a role without view access to just one of
    // these (e.g. Staff with Earnings view off) rejects that single request
    // with 403 — that must not take every other module's data down with it,
    // so each endpoint is applied independently and a denied/unavailable one
    // just leaves that slice empty rather than aborting the whole batch.
    const CORE_ENDPOINTS = [
      ["/fleet", setFleet],
      ["/bookings", setBookings],
      ["/earnings", setEarnings],
      ["/expenses", setExpenses],
      ["/restricted-licenses", setRestrictedLicenses],
      ["/customers", setCustomers],
      ["/employees", setEmployees],
    ];
    try {
      const results = await Promise.allSettled(CORE_ENDPOINTS.map(([path]) => api.get(path)));
      results.forEach((result, i) => {
        const [path, setter] = CORE_ENDPOINTS[i];
        if (result.status === "fulfilled") setter(result.value);
        else console.warn(`FleetOpz: ${path} unavailable:`, result.reason?.message);
      });
    } catch (err) {
      console.error("FleetOpz: failed to load data from server", err);
    } finally {
      setLoaded(true);
    }

    // User Management data is fetched separately so a missing/older backend
    // (endpoints not deployed yet) can never break the core app load above.
    try {
      const [u, rp, al] = await Promise.all([
        api.get("/users"),
        api.get("/role-permissions"),
        api.get("/audit-logs"),
      ]);
      setUsers(u);
      setRolePermissions(rp);
      setAuditLogs(al);
    } catch (err) {
      console.warn("FleetOpz: User Management data unavailable:", err.message);
    }

    // Investors module — fetched separately for the same reason: a backend that
    // hasn't picked up the new endpoints yet must not break the core app load.
    try {
      const [inv, itx] = await Promise.all([
        api.get("/investors"),
        api.get("/investor-transactions"),
      ]);
      setInvestors(inv);
      setInvestorTx(itx);
    } catch (err) {
      console.warn("FleetOpz: Investors data unavailable:", err.message);
    }

    // Cap table — separately guarded again, so an older backend without the
    // /api/ownership routes still loads the rest of the Investors module.
    try {
      const [events, settings] = await Promise.all([
        api.get("/ownership"),
        api.get("/ownership/settings"),
      ]);
      setOwnershipEvents(events);
      setOwnershipMode(settings.approvalMode);
    } catch (err) {
      console.warn("FleetOpz: Ownership data unavailable:", err.message);
    }
    await refetchOpening();

    // Valuations are fetched on their own, NOT alongside the cap table above.
    // Grouped, a backend that predates /ownership/valuations would fail the
    // whole call and blank out the register too — which is a far worse failure
    // than simply not knowing what the business is worth.
    try {
      const valuations = await api.get("/ownership/valuations");
      setCompanyValuation(valuations.current);
      setValuationHistory(valuations.history);
    } catch (err) {
      console.warn("FleetOpz: Company valuation unavailable:", err.message);
    }

    await refreshCompanyLoanEntries();
  };

  // Guarded on its own: a role without Ledger / Cash Flow view (or a backend
  // without Company Loans) just has no loan entries, nothing else is affected.
  async function refreshCompanyLoanEntries() {
    try {
      setCompanyLoanEntries(await api.get("/company-loans/ledger"));
    } catch (err) {
      setCompanyLoanEntries([]);
      console.warn("FleetOpz: Company Loan ledger entries unavailable:", err.message);
    }
  }

  // Ownership writes do NOT use the optimistic pattern the rest of this hook
  // uses. The server enforces the rules that make the cap table trustworthy —
  // holdings totalling 100%, sign-off before publishing, no back-dating behind
  // the current table — and the admin has to SEE those refusals. So each of
  // these awaits the server, refetches the events, and lets the error through
  // to the page, which shows the server's message on the form.
  // Guarded on its own, like valuations: a backend without the Opening route
  // still loads the rest of the register.
  async function refetchOpening() {
    try {
      setOpeningOwnership(await api.get("/ownership/opening"));
    } catch (err) {
      console.warn("FleetOpz: Opening ownership unavailable:", err.message);
    }
  }

  // One-way: freezes the Opening group, its amounts and the business value.
  const confirmOpeningOwnership = async () => {
    const snap = await api.post("/ownership/opening/confirm");
    setOpeningOwnership(snap);
    await refetchOwnership();
    return snap;
  };

  const refetchOwnership = async () => {
    // A published round can itself set the company valuation (pre-money plus
    // the money that went in), so the two are always refetched together and
    // can never fall out of step.
    const events = await api.get("/ownership");
    setOwnershipEvents(events);
    // Publishing/discarding an Opening entry changes the Opening group.
    await refetchOpening();

    // Same reasoning as the initial load: a valuation that cannot be read must
    // not take the register down with it.
    try {
      const valuations = await api.get("/ownership/valuations");
      setCompanyValuation(valuations.current);
      setValuationHistory(valuations.history);
    } catch (err) {
      console.warn("FleetOpz: Company valuation unavailable:", err.message);
    }
    return events;
  };

  useEffect(() => { reload(); }, []);

  // When a write to the server fails, our optimistic local change is now out of
  // step with the database — pull the authoritative state back down.
  // A refusal the user needs to read — the car was just booked by someone
  // else (409), or a server-side rule the form missed (400) — is also kept in
  // writeError, which FleetOpzApp shows as a banner. Otherwise the optimistic
  // change would just silently disappear on the resync.
  const [writeError, setWriteError] = useState("");
  const onWriteError = (err) => {
    console.error("FleetOpz: server write failed, resyncing from server", err);
    if (err?.status === 400 || err?.status === 409) setWriteError(err.message);
    reload();
  };

  const todayStr = new Date().toISOString().split("T")[0];

  // Every consumer of this hook (Dashboard, Fleet, Booking, Alerts, P&L, ...)
  // reads `bookings` / `fleet` from its return value below — so deriving the
  // live status here, once, is what makes "add a booking" ripple everywhere:
  // the booking's own status, the car's status, KPI counts, alerts, and the
  // P&L all recompute from these same derived arrays on every render.
  const bookingsWithStatus = bookings.map(b => ({ ...b, status: computeBookingStatus(b, todayStr) }));
  const fleetWithStatus = fleet.map(c => ({ ...c, status: computeFleetStatus(c, bookingsWithStatus) }));

  // Once a booking's vehicle has been handed over (or it's been force-completed
  // without a handover on file), recognize its rental income: auto-create a
  // matching earning record (unlocked, pending review) if one doesn't exist yet
  // — locally for an instant UI update, and on the server so it persists. This
  // is deliberately at HANDOVER rather than "Completed", so the rental income
  // shows up in the Ledger / Earnings as soon as the car goes out, regardless of
  // the booking's later status. It later auto-locks when the booking completes.
  useEffect(() => {
    if (!loaded) return; // don't act until the initial fetch has populated state
    const recognized = bookings.filter(b => {
      if (b.cancelled) return false;
      const st = computeBookingStatus(b, todayStr);
      // Recognize the earning as soon as ANY rental payment is collected — a
      // partial payment is enough to surface the booking in Earnings — as well as
      // once the car is handed over or the booking is Completed/Closed.
      const hasPayment = (Array.isArray(b.payments) && b.payments.some(p => Number(p.amount) > 0)) || Number(b.amountCollected) > 0;
      return hasPayment || !!b.handoverAt || st === "Completed" || st === "Closed";
    });
    // Existence keys. A DAILY booking has one earning, keyed by bookingId. A
    // MONTHLY contract recognizes revenue per collected month, so each of its
    // earnings is keyed by bookingId + the earning's `start` (the collection
    // date, which is unique per month and persists across reloads — the `month`
    // field itself is frontend-only and would not survive a reload).
    const bkById = {};
    bookings.forEach(b => { bkById[b.id] = b; });
    const keyOfEarning = (e) => {
      const b = bkById[e.bookingId];
      return b && b.rentalType === "monthly" ? `${e.bookingId}#${e.start}` : `${e.bookingId}`;
    };
    const existingKeys = new Set(earnings.map(keyOfEarning));
    let nextNum = Math.max(...earnings.map(e => parseInt(e.id.slice(3)) || 0), 0);
    const newRecords = [];
    recognized.forEach(b => {
      if (b.rentalType === "monthly") {
        // Recognize each PAID month as revenue, dated on the day it was collected.
        (b.rentSchedule || []).forEach(row => {
          if (!row.paid) return;
          const when = row.paidAt || row.dueDate || b.start || "";
          const key = `${b.id}#${when}`;
          if (existingKeys.has(key)) return;
          existingKeys.add(key);
          nextNum += 1;
          newRecords.push({
            id: `ER-${String(nextNum).padStart(3, "0")}`,
            bookingId: b.id, month: row.month,
            plate: b.plate, customer: b.customer,
            start: when, end: when, days: 0, rate: b.rate,
            type: "Rental Earning", total: Number(row.amount) || 0, locked: false,
          });
        });
      } else if (hasChangedCar(b)) {
        // One row per car the booking used. Rows are matched to segments by
        // creation order (the first row is the one made before any swap), so
        // only the segments past the existing row count need a new row; their
        // figures are kept current by the sync effect below.
        const split = computeCarEarningSplit(b);
        const have = earnings.filter(e => e.bookingId === b.id).length;
        split.slice(have).forEach(seg => {
          nextNum += 1;
          newRecords.push({
            id: `ER-${String(nextNum).padStart(3, "0")}`,
            bookingId: b.id,
            plate: seg.plate, customer: b.customer,
            start: seg.start, end: seg.end, days: seg.days, rate: seg.rate,
            type: "Rental Earning", total: seg.total, locked: false,
          });
        });
      } else {
        const key = `${b.id}`;
        if (existingKeys.has(key)) return;
        existingKeys.add(key);
        nextNum += 1;
        const inv = computeBookingInvoice(b);
        newRecords.push({
          id: `ER-${String(nextNum).padStart(3, "0")}`,
          bookingId: b.id,
          plate: b.plate, customer: b.customer,
          start: b.start, end: b.end, days: inv.days, rate: b.rate,
          // Rental revenue = the actual rental charge (stored Total Rental Amount
          // when set, else rate × days).
          type: "Rental Earning", total: inv.rateCharge, locked: false,
        });
      }
    });
    if (newRecords.length === 0) return;
    setEarnings(prev => [...prev, ...newRecords]);
    newRecords.forEach(r => api.post("/earnings", r).catch(onWriteError));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookings, loaded]);

  // Keep UNLOCKED earnings in sync with their booking's current invoice, so:
  //  • older rows that stored the stale `rate × days` get corrected, and
  //  • a rental EXTENSION (which just edits the booking's dates/total) is
  //    reflected in Earnings automatically — the row's total grows to include it.
  // Also backfills the "Rental Earning" type on older rows. Locked/manually
  // adjusted rows are never touched, and only rows that actually changed are
  // written — so once totals match it stops (no write loop).
  useEffect(() => {
    if (!loaded || earnings.length === 0) return;
    const bookingById = {};
    bookings.forEach(b => { bookingById[b.id] = b; });
    const corrected = [];
    // A changed booking's rows line up with its car segments in creation
    // order (see the effect above) — each is kept in step with its own car's
    // plate, dates and share of the rental.
    const segmentOf = new Map();
    const byBooking = {};
    earnings.forEach(e => { (byBooking[e.bookingId] = byBooking[e.bookingId] || []).push(e); });
    Object.entries(byBooking).forEach(([bookingId, rows]) => {
      const split = bookingById[bookingId] && computeCarEarningSplit(bookingById[bookingId]);
      if (!split) return;
      [...rows].sort((a, c) => (parseInt(a.id.slice(3)) || 0) - (parseInt(c.id.slice(3)) || 0))
        .forEach((e, i) => { if (split[i]) segmentOf.set(e.id, split[i]); });
    });
    earnings.forEach(e => {
      if (e.locked) return;
      const b = bookingById[e.bookingId];
      if (!b) return;
      const seg = segmentOf.get(e.id);
      if (seg) {
        const patch = {};
        if (Math.abs((Number(e.total) || 0) - seg.total) > 0.01) patch.total = seg.total;
        const differs = (a, want) => (typeof want === "number" ? Number(a) !== want : (a || "") !== (want || ""));
        ["plate", "start", "end", "days", "rate"].forEach(f => { if (differs(e[f], seg[f])) patch[f] = seg[f]; });
        if (!e.type) patch.type = "Rental Earning";
        if (Object.keys(patch).length) corrected.push({ id: e.id, patch });
        return;
      }
      // Monthly-contract earnings are fixed per-month rows — never resync them to
      // the booking's daily rateCharge (that would collapse the whole contract's
      // recognized rent back to a single month's charge). Still backfill `type`.
      if (b.rentalType === "monthly") {
        if (!e.type) corrected.push({ id: e.id, patch: { type: "Rental Earning" } });
        return;
      }
      const correctTotal = computeBookingInvoice(b).rateCharge;
      const patch = {};
      if (Math.abs((Number(e.total) || 0) - correctTotal) > 0.01) patch.total = correctTotal;
      if (!e.type) patch.type = "Rental Earning";
      if (Object.keys(patch).length) corrected.push({ id: e.id, patch });
    });
    if (corrected.length === 0) return;
    const changed = new Map(corrected.map(c => [c.id, c.patch]));
    setEarnings(prev => prev.map(e => (changed.has(e.id) ? { ...e, ...changed.get(e.id) } : e)));
    corrected.forEach(c => api.put(`/earnings/${c.id}`, c.patch).catch(onWriteError));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, earnings, bookings]);

  // Marks each booking once when its derived status first becomes "Completed"
  // (maintenanceTriggered — Booking.jsx then no longer lets it be set back to
  // Active). It never writes to the car: "On Rental" is worked out from the
  // bookings themselves, and only Complete Maintenance releases a car from
  // Maintenance.
  useEffect(() => {
    if (!loaded) return;
    const newlyCompleted = bookings.filter(
      b => computeBookingStatus(b, todayStr) === "Completed" && !b.maintenanceTriggered
    );
    if (newlyCompleted.length === 0) return;

    setBookings(prev => prev.map(b =>
      newlyCompleted.some(nb => nb.id === b.id) ? { ...b, maintenanceTriggered: true } : b
    ));
    newlyCompleted.forEach(b =>
      api.put(`/bookings/${b.id}`, { maintenanceTriggered: true }).catch(onWriteError)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookings, loaded]);

  // ── FLEET OPERATIONS ──────────────────────────────────────────────────────
  // Every mutation follows the same pattern: update local state immediately
  // (optimistic — the UI feels instant), then persist to the backend; if the
  // write fails, onWriteError reloads authoritative state from the server.
  // Each car's all-in acquisition cost is recorded as one "Vehicle Purchase"
  // expense. The SERVER writes it in the same transaction as the car (see
  // backend fleetModel / expenseModel.syncVehiclePurchase), so it can't go
  // missing when the second request fails or the user lacks the Expenses
  // permission. The client just pulls the resulting expense list back down.
  // A user without Expenses access can't read the list either — that's fine.
  const refreshExpenses = () =>
    api.get("/expenses").then(setExpenses).catch(() => {});
  const PURCHASE_FIELDS = ["purchase", "purchaseAdvance", "insurance", "reg", "otherCharges", "purchaseDate"];

  const addFleet = (car) => {
    const newCar = {
      ...car,
      purchase: parseFloat(car.purchase),
      purchaseAdvance: parseFloat(car.purchaseAdvance || 0),
      insurance: parseFloat(car.insurance),
      reg: parseFloat(car.reg),
      otherCharges: parseFloat(car.otherCharges || 0),
      maint: parseFloat(car.maint),
    };
    setFleet(prev => [...prev, newCar]);
    api.post("/fleet", newCar).then(refreshExpenses).catch(onWriteError);
  };

  const updateFleet = (plate, updates) => {
    setFleet(prev => prev.map(c => c.plate === plate ? { ...c, ...updates } : c));
    const req = api.put(`/fleet/${encodeURIComponent(plate)}`, updates);
    // A cost/date change re-syncs the purchase expense server-side.
    (PURCHASE_FIELDS.some(f => f in updates) ? req.then(refreshExpenses) : req).catch(onWriteError);
  };

  const deleteFleet = (plate) => {
    setFleet(prev => prev.filter(c => c.plate !== plate));
    // The server deletes the car's purchase expense with it; mirror that locally.
    setExpenses(prev => prev.filter(e => !(e.plate === plate && e.category === "Vehicle Purchase")));
    api.del(`/fleet/${encodeURIComponent(plate)}`).catch(onWriteError);
  };

  // Exposed to the booking form so it can block double-bookings before
  // calling addBooking. Returns the clashing booking, or null if the dates
  // are free for that car. Pass excludeBookingId when validating an edit.
  // A booking that changed car only holds its current car from the swap
  // onward, so editing/extending it checks the car from there, not from the
  // original pickup (when the car may well have been out with someone else).
  const checkBookingConflict = (plate, start, end, excludeBookingId) => {
    const own = excludeBookingId ? bookings.find(b => b.id === excludeBookingId) : null;
    const from = own && own.currentCarFrom && own.plate === plate && new Date(own.currentCarFrom) > new Date(start)
      ? own.currentCarFrom : start;
    return findOverlappingBooking(bookings, plate, from, end, excludeBookingId);
  };

  // ── BOOKING OPERATIONS ────────────────────────────────────────────────────
  const nextBookingId = (list) =>
    `BK-${String(Math.max(...list.map(b => parseInt(b.id.slice(3)) || 0), 0) + 1).padStart(3, "0")}`;

  // Persists a booking, retrying with a freshly-computed ID if the server
  // rejects it as a duplicate — this happens when two sessions submit a new
  // booking at nearly the same moment and both compute the same "next" ID
  // from their own (equally stale) local state. The customer directory is
  // synced ONLY once the booking write is actually confirmed, so a booking
  // that ultimately fails never leaves behind an orphan customer record.
  const persistBooking = (toSave, attempt = 0) => {
    api.post("/bookings", toSave)
      .then(() => {
        saveCustomer(toSave);
      })
      .catch((err) => {
        // Only a duplicate ID is retried — the server also answers 409 when
        // the car itself was just booked by someone else, and a new ID
        // doesn't fix that one (onWriteError shows its message instead).
        const isDuplicateId = /duplicate|already exists/i.test(err?.message || "");
        if (isDuplicateId && attempt < 3) {
          // Another session's booking landed on the same ID first. Re-check
          // the server's current bookings, compute the real next-free ID,
          // swap this booking over to it locally, and retry the write.
          api.get("/bookings").then(serverBookings => {
            const retried = { ...toSave, id: nextBookingId(serverBookings) };
            setBookings(prev => prev.map(b => b.id === toSave.id ? retried : b));
            persistBooking(retried, attempt + 1);
          }).catch(() => onWriteError(err));
          return;
        }
        onWriteError(err);
      });
  };

  const addBooking = (booking) => {
    // Built synchronously (not inside a setState updater) so it's ready to
    // return immediately — FleetOpzApp.jsx passes the returned booking straight
    // into generateRentalAgreementPdf. The server POST happens in the background;
    // persistBooking above resolves an ID collision (and retries) if one occurs.
    const newBooking = {
      ...booking,
      id: nextBookingId(bookings),
      rate: parseFloat(booking.rate),
      status: booking.status || "Active",
    };
    setBookings(prev => [...prev, newBooking]);
    persistBooking(newBooking);
    return newBooking;
  };

  const updateBooking = (bookingId, updates) => {
    setBookings(prev => prev.map(b => b.id === bookingId ? { ...b, ...updates } : b));
    api.put(`/bookings/${bookingId}`, updates).catch(onWriteError);
  };

  // Vehicle Handover is NOT optimistic: the server may refuse it (the car has
  // gone into Maintenance), and nothing may change — and no Rental Agreement be
  // produced — until it has accepted. Throws the server's error to the caller.
  const handoverBooking = async (bookingId, updates) => {
    try {
      const saved = await api.put(`/bookings/${bookingId}`, updates);
      setBookings(prev => prev.map(b => (b.id === bookingId ? saved : b)));
      return saved;
    } catch (err) {
      reload();
      throw err;
    }
  };

  const deleteBooking = (bookingId) => {
    setBookings(prev => prev.filter(b => b.id !== bookingId));
    api.del(`/bookings/${bookingId}`).catch(onWriteError);
  };

  // Change Car is NOT optimistic: the server re-checks the new car's
  // availability under a lock and may refuse, and the Change Car screen must
  // show that refusal — so this waits for the saved booking and only then
  // replaces the local copy. Throws the server's error to the caller.
  const changeCar = async (bookingId, payload) => {
    const saved = await api.post(`/bookings/${bookingId}/change-car`, payload);
    setBookings(prev => prev.map(b => (b.id === bookingId ? saved : b)));
    return saved;
  };

  // ── EARNINGS OPERATIONS ───────────────────────────────────────────────────
  const addEarning = (earning) => {
    const nextId = `ER-${String(Math.max(...earnings.map(e => parseInt(e.id.slice(3))), 0) + 1).padStart(3, "0")}`;
    const newEarning = { ...earning, id: nextId, total: parseFloat(earning.total) };
    setEarnings(prev => [...prev, newEarning]);
    api.post("/earnings", newEarning).catch(onWriteError);
  };

  const updateEarning = (earningId, updates) => {
    setEarnings(prev => prev.map(e => e.id === earningId ? { ...e, ...updates } : e));
    api.put(`/earnings/${earningId}`, updates).catch(onWriteError);
  };

  const deleteEarning = (earningId) => {
    setEarnings(prev => prev.filter(e => e.id !== earningId));
    api.del(`/earnings/${earningId}`).catch(onWriteError);
  };

  // Auto-lock earnings when booking is completed
  // (A booking that changed car has one earning row per car — lock them all.)
  const lockEarning = (bookingId) => {
    earnings.filter(e => e.bookingId === bookingId && !e.locked)
      .forEach(e => updateEarning(e.id, { locked: true }));
  };

  // ── EXPENSE OPERATIONS ────────────────────────────────────────────────────
  // Amount is normally required, but a "Repairs & Maintenance" expense may be
  // logged with the cost still unknown (the car's just gone into the shop) —
  // blank/unset stays `null` rather than being forced through parseFloat into
  // NaN, so every consumer's `e.amount || 0` fallback treats it as "not yet
  // billed" instead of silently becoming a real 0.
  const addExpense = (expense) => {
    const nextId = `EX-${String(Math.max(...expenses.map(e => parseInt(e.id.slice(3))), 0) + 1).padStart(3, "0")}`;
    const amt = expense.amount === "" || expense.amount === null || expense.amount === undefined
      ? null : parseFloat(expense.amount);
    const newExpense = { ...expense, id: nextId, amount: amt };
    const opensMaintenance = newExpense.category === "Repairs & Maintenance" && !!newExpense.plate;
    // Not allowed while the car is out with a customer. Returned to the form,
    // which shows it and keeps what was typed.
    if (opensMaintenance) {
      const rental = bookings.find(b => b.plate === newExpense.plate && !b.cancelled && !b.forceCompleted && b.handoverAt && !b.mileageIn);
      if (rental) return { error: `${newExpense.plate} is on rental (booking ${rental.id}), so a Repairs & Maintenance expense can't be added until it is returned.` };
      const car = fleet.find(c => c.plate === newExpense.plate);
      // A past start date is allowed only if the car was free all that day
      // (today and future dates are not judged — see maintenanceStart.js).
      if (startsMaintenance(newExpense.category, car)) {
        const blocked = maintenanceStartBlock(bookings, newExpense.plate, newExpense.date);
        if (blocked) return { error: blocked };
      }
    }
    setExpenses(prev => [...prev, newExpense]);
    api.post("/expenses", newExpense).catch(onWriteError);

    // Logging a "Repairs & Maintenance" expense against a car opens a
    // maintenance issue on it: the car goes to "Maintenance" using the
    // expense's own date as the record date. The SERVER makes that change in
    // the same transaction as the expense (expenseModel.create), so here it is
    // only mirrored on screen. If the car is ALREADY under an open issue, this
    // is just another cost against it — the start date (and the linked
    // expense) must not be reset. `maintenanceExpenseId` remembers which
    // expense IS this issue's cost, so completeMaintenance() below knows which
    // record to update once the actual amount is confirmed.
    if (opensMaintenance) {
      setFleet(prev => prev.map(c => (c.plate === newExpense.plate && c.status !== "Maintenance" ? {
        ...c,
        status: "Maintenance",
        maintenanceStartDate: newExpense.date || singaporeToday(),
        maintenanceExpenseId: newExpense.id,
      } : c)));
    }
  };

  // Manually closes an active maintenance issue: the car returns to Available
  // and the exact completion moment is stamped. A car placed into Maintenance
  // never clears itself — this is the only path back to Available for it.
  // `amount`, when given, is the actual final cost confirmed at completion —
  // it overwrites the linked Repairs & Maintenance expense (see addExpense's
  // maintenanceExpenseId above) so Expense Management's totals/charts/reports
  // pick it up the same way any other expense edit would.
  const completeMaintenance = (plate, amount) => {
    if (amount !== undefined && amount !== null && amount !== "") {
      const car = fleet.find(c => c.plate === plate);
      if (car?.maintenanceExpenseId) {
        updateExpense(car.maintenanceExpenseId, { amount: Number(amount) });
      }
    }
    const released = {
      status: "Available",
      maintenanceStartDate: null,
      maintenanceExpenseId: null,
      maintenanceCompletedAt: new Date().toISOString(),
      maintenanceAutoReleased: false,
    };
    setFleet(prev => prev.map(c => c.plate === plate ? { ...c, ...released } : c));
    // completeMaintenance tells the server this is the deliberate release.
    api.put(`/fleet/${encodeURIComponent(plate)}`, { ...released, completeMaintenance: true }).catch(onWriteError);
  };

  const updateExpense = (expenseId, updates) => {
    setExpenses(prev => prev.map(e => e.id === expenseId ? { ...e, ...updates } : e));
    api.put(`/expenses/${expenseId}`, updates).catch(onWriteError);
  };

  const deleteExpense = (expenseId) => {
    setExpenses(prev => prev.filter(e => e.id !== expenseId));
    api.del(`/expenses/${expenseId}`).catch(onWriteError);
  };

  // ── INVESTOR OPERATIONS ───────────────────────────────────────────────────
  // Optimistic like the rest: the frontend generates the id (INV-nnn / ITX-nnn),
  // updates local state immediately, then persists; a failed write resyncs via
  // onWriteError. The Investors page works in an investor-with-embedded-
  // transactions shape (see investorsWithTx below); these handlers translate
  // that shape to the two flat backend resources. `flow` (IN/OUT) is derived
  // from the transaction type, and the UI's display id maps to investor_code.
  const nextSeqId = (prefix, list) =>
    `${prefix}-${String(list.reduce((mx, r) => Math.max(mx, parseInt(r.id.slice(prefix.length + 1)) || 0), 0) + 1).padStart(3, "0")}`;

  // Build a transaction object (id + derived flow) without persisting it. Used
  // both to post immediately (existing investor) and to defer the post until a
  // brand-new investor row exists (see createInvestor).
  const buildInvestorTx = (investorId, list, data) => ({
    id: nextSeqId("ITX", list),
    investorId,
    type: data.type,
    date: data.date,
    flow: flowForType(data.type),
    amount: parseFloat(data.amount) || 0,
    description: data.description || "",
  });

  const persistInvestorTx = (investorId, list, data) => {
    const tx = buildInvestorTx(investorId, list, data);
    api.post("/investor-transactions", tx).catch(onWriteError);
    return tx;
  };

  // Create an investor (+ its initial/first transactions) from the page's shape:
  // { name, investorId, status, since, transactions:[{type,date,amount,description}] }.
  // Returns a promise resolving to the created investor once the server has
  // confirmed the row exists — callers that need to reference the investor's
  // id in a follow-up write (e.g. an ownership event's holdings, which has its
  // own FK to investors) must await this rather than assume it landed.
  //
  // The Investor ID (INV-001, INV-002, ...) is assigned by the SERVER when the
  // row is saved — never generated here — so it can't collide, is never reused,
  // and isn't consumed by a draft that gets cancelled. Nothing is added locally
  // until the server has confirmed the investor and told us what it's called.
  const createInvestor = async (data) => {
    let investor;
    try {
      investor = await api.post("/investors", {
        name: data.name,
        status: data.status || "Active",
        investorSince: data.since || null,
      });
    } catch (err) { onWriteError(err); throw err; }
    setInvestors(prev => [...prev, investor]);

    // The first transactions can only be posted now: investor_transactions has a
    // foreign key to investors(id), so they need the investor row (and its real
    // id) to exist first.
    let txList = investorTx;
    const newTxs = (data.transactions || []).map((t) => {
      const tx = buildInvestorTx(investor.id, txList, t);
      txList = [...txList, tx];
      return tx;
    });
    if (newTxs.length) setInvestorTx(prev => [...prev, ...newTxs]);
    newTxs.forEach((tx) => api.post("/investor-transactions", tx).catch(onWriteError));
    return investor;
  };

  // Partial update from the edit modal: { name, status }. The Investor ID is
  // permanent, so it's never part of an update.
  const updateInvestor = (investorId, fields) => {
    const mapped = { ...fields };
    delete mapped.investorId;
    delete mapped.investorCode;
    if ("since" in mapped) { mapped.investorSince = mapped.since; delete mapped.since; }
    setInvestors(prev => prev.map(i => i.id === investorId ? { ...i, ...mapped } : i));
    api.put(`/investors/${investorId}`, mapped).catch(onWriteError);
  };

  const deleteInvestor = (investorId) => {
    // The server cascade-deletes this investor's transactions; mirror that locally.
    setInvestors(prev => prev.filter(i => i.id !== investorId));
    setInvestorTx(prev => prev.filter(t => t.investorId !== investorId));
    api.del(`/investors/${investorId}`).catch(onWriteError);
  };

  // Add one transaction to an existing investor: (investorId, {type,date,amount,description}).
  const createInvestorTransaction = (investorId, data) => {
    const tx = persistInvestorTx(investorId, investorTx, data);
    setInvestorTx(prev => [...prev, tx]);
    return tx;
  };

  // ── CAP TABLE OPERATIONS ──────────────────────────────────────────────────
  // Each returns the server's answer and throws on refusal; the Ownership page
  // awaits them and renders err.message beside the offending field.
  const createOwnershipEvent = async (payload) => {
    const event = await api.post("/ownership", { id: nextSeqId("OWN", ownershipEvents), ...payload });
    await refetchOwnership();
    return event;
  };

  const updateOwnershipEvent = async (id, payload) => {
    const event = await api.put(`/ownership/${id}`, payload);
    await refetchOwnership();
    return event;
  };

  // Draft → Pending; the server seeds the approval list with the holders as
  // they stood before this event.
  const submitOwnershipEvent = async (id) => {
    const event = await api.post(`/ownership/${id}/submit`);
    await refetchOwnership();
    return event;
  };

  // One investor's Accepted/Rejected answer on a pending change.
  const decideOwnershipEvent = async (id, investorId, decision, note) => {
    const event = await api.post(`/ownership/${id}/decide`, { investorId, decision, note });
    await refetchOwnership();
    return event;
  };

  // → Effective. From here the table is history and can only be superseded.
  // Publishing a Reinvestment/Exit also writes to the investors' own records
  // on the server (the payout/contribution in their ledger, an Exit's Inactive
  // status), so the investor list and ledger are refetched with the cap table.
  // That keeps Total Invested, the detail history, the charts and the cap table
  // reading the same, just-published state.
  const publishOwnershipEvent = async (id, attestation) => {
    const event = await api.post(`/ownership/${id}/publish`, { attestation });
    await refetchOwnership();
    try {
      const [inv, itx] = await Promise.all([api.get("/investors"), api.get("/investor-transactions")]);
      setInvestors(inv);
      setInvestorTx(itx);
    } catch (err) {
      console.warn("FleetOpz: could not refresh investors after publish:", err.message);
    }
    return event;
  };

  const deleteOwnershipEvent = async (id) => {
    await api.del(`/ownership/${id}`);
    await refetchOwnership();
  };

  const createValuation = async (payload) => {
    const saved = await api.post("/ownership/valuations", { id: nextSeqId("VAL", valuationHistory), ...payload });
    await refetchOwnership();
    return saved;
  };

  const deleteValuation = async (id) => {
    await api.del(`/ownership/valuations/${id}`);
    await refetchOwnership();
  };

  const setOwnershipApprovalMode = async (approvalMode) => {
    const saved = await api.put("/ownership/settings", { approvalMode });
    setOwnershipMode(saved.approvalMode);
    return saved.approvalMode;
  };

  // Investors reshaped for the Investors page: display id + since + embedded txns.
  const investorsWithTx = investors.map((inv) => ({
    id: inv.id,
    name: inv.name,
    status: inv.status,
    investorId: inv.investorCode || "",
    since: inv.investorSince || "",
    transactions: investorTx
      .filter((t) => t.investorId === inv.id)
      .map((t) => ({ id: t.id, type: t.type, date: t.date, amount: Number(t.amount) || 0, description: t.description || "" })),
  }));

  // ── RESTRICTED LICENSE (blocklist) OPERATIONS ─────────────────────────────
  // Same optimistic pattern. Writes are admin-only on the server; a non-admin's
  // write would 403 and onWriteError resyncs. The frontend generates the id so
  // the new row is usable immediately.
  const addRestrictedLicense = (entry) => {
    const newEntry = {
      id: `RL-${Date.now()}`,
      addedDate: new Date().toISOString().slice(0, 10),
      ...entry,
    };
    setRestrictedLicenses(prev => [...prev, newEntry]);
    api.post("/restricted-licenses", newEntry).catch(onWriteError);
  };

  const updateRestrictedLicense = (id, updates) => {
    setRestrictedLicenses(prev => prev.map(r => r.id === id ? { ...r, ...updates } : r));
    api.put(`/restricted-licenses/${id}`, updates).catch(onWriteError);
  };

  const deleteRestrictedLicense = (id) => {
    setRestrictedLicenses(prev => prev.filter(r => r.id !== id));
    api.del(`/restricted-licenses/${id}`).catch(onWriteError);
  };

  // ── CUSTOMER OPERATIONS ───────────────────────────────────────────────────
  // saveCustomer upserts by IC — used by "Add New Customer" AND automatically
  // by addBooking, so the customer directory always stays current. Accepts
  // either a raw customer object or a booking (customer name may be under
  // `customer` or `name`). Numeric fields are coerced.
  const saveCustomer = (data) => {
    if (!data || !data.ic) return;
    const payload = {
      ic: data.ic,
      name: data.customer ?? data.name ?? "",
      contact: data.contact ?? null,
      email: data.email ?? null,
      license: data.license ?? null,
      licenseExpiry: data.licenseExpiry ?? null,
      customerType: data.customerType ?? null,
      age: data.age === "" || data.age == null ? null : Number(data.age),
      dob: data.dob ?? null,
      nationality: data.nationality ?? null,
      drivingExperience: data.drivingExperience === "" || data.drivingExperience == null ? null : Number(data.drivingExperience),
      address: data.address ?? null,
    };
    const sameIc = (a, b) => (a || "").toUpperCase() === (b || "").toUpperCase();
    // Optimistic: replace by IC if present, else prepend.
    setCustomers(prev => {
      const idx = prev.findIndex(c => sameIc(c.ic, payload.ic));
      if (idx === -1) return [{ ...payload }, ...prev];
      const next = [...prev]; next[idx] = { ...next[idx], ...payload }; return next;
    });
    api.post("/customers", payload)
      .then(saved => setCustomers(prev => {
        const idx = prev.findIndex(c => sameIc(c.ic, saved.ic));
        if (idx === -1) return [saved, ...prev];
        const next = [...prev]; next[idx] = saved; return next;
      }))
      .catch(onWriteError);
  };

  const updateCustomer = (id, updates) => {
    setCustomers(prev => prev.map(c => c.id === id ? { ...c, ...updates } : c));
    api.put(`/customers/${id}`, updates).catch(onWriteError);
  };

  const deleteCustomer = (id) => {
    setCustomers(prev => prev.filter(c => c.id !== id));
    api.del(`/customers/${id}`).catch(onWriteError);
  };

  // ── USER MANAGEMENT OPERATIONS ────────────────────────────────────────────
  // The server assigns the id and returns the fully-shaped user (role/status/
  // lastLogin), so create/update use the response rather than an optimistic
  // guess. It also appends an audit-log entry — pull the fresh log after writes.
  const refreshAuditLogs = () => api.get("/audit-logs").then(setAuditLogs).catch(() => {});

  // addUser/updateUser deliberately do NOT swallow errors: User Management
  // awaits them so a rejected save (validation, duplicate username) keeps the
  // modal open with the user's input and shows the server's actual message.
  const addUser = (u) =>
    api.post("/users", u)
      .then(created => { setUsers(prev => [...prev, created]); refreshAuditLogs(); });

  const updateUser = (id, updates) =>
    api.put(`/users/${id}`, updates)
      .then(updated => { setUsers(prev => prev.map(x => x.id === id ? updated : x)); refreshAuditLogs(); });

  const deleteUser = (id) => {
    setUsers(prev => prev.filter(u => u.id !== id)); // optimistic
    api.del(`/users/${id}`).then(refreshAuditLogs).catch(onWriteError);
  };

  // Optimistically flip the permission cell (snappy checkbox), then persist.
  // Guards against rapid double-clicks on the same cell (ignored while a save
  // for it is already in flight), applies the server's actual saved values on
  // success (not just the local flip, so a concurrent change elsewhere can
  // never leave this cell showing something that wasn't really saved), and
  // reverts the cell immediately with an error message if the save fails.
  const toggleRolePermission = (role, module, action) => {
    const cellKey = `${role}|${module}|${action}`;
    if (pendingPermissionToggles.has(cellKey)) return;
    const prevValue = !!rolePermissions?.[role]?.[module]?.[action];

    setPendingPermissionToggles(prev => new Set(prev).add(cellKey));
    setRolePermissions(prev => ({
      ...prev,
      [role]: { ...prev?.[role], [module]: { ...prev?.[role]?.[module], [action]: !prevValue } },
    }));

    api.put("/role-permissions/toggle", { role, module, action })
      .then((saved) => {
        setRolePermissions(prev => ({
          ...prev,
          [role]: { ...prev?.[role], [module]: { ...prev?.[role]?.[module], ...saved } },
        }));
        refreshAuditLogs();
      })
      .catch((err) => {
        setRolePermissions(prev => ({
          ...prev,
          [role]: { ...prev?.[role], [module]: { ...prev?.[role]?.[module], [action]: prevValue } },
        }));
        console.error("FleetOpz: failed to save permission change, reverted", err);
        alert(`Couldn't save this permission change — it has been reverted. ${err?.message || "Please try again."}`);
      })
      .finally(() => {
        setPendingPermissionToggles(prev => { const next = new Set(prev); next.delete(cellKey); return next; });
      });
  };

  // ── CALCULATIONS ──────────────────────────────────────────────────────────
  const calculateMetrics = () => {
    const totalFleet = fleetWithStatus.length;
    const activeFleet = fleetWithStatus.filter(c => c.status === "On Rental").length;
    const availableFleet = fleetWithStatus.filter(c => c.status === "Available").length;
    const bookedCars = new Set(bookingsWithStatus.filter(b => b.status === "Active" || b.status === "Upcoming").map(b => b.plate)).size;

    const totalBookings = bookings.length;
    const uniqueCustomers = new Set(bookings.map(b => b.customer)).size;

    const totalEarnings = earnings.reduce((sum, e) => sum + (e.total || 0), 0) + forfeitedDepositIncome(bookings);
    const lockedEarnings = earnings.filter(e => e.locked).reduce((sum, e) => sum + (e.total || 0), 0);
    const pendingEarnings = earnings.filter(e => !e.locked).reduce((sum, e) => sum + (e.total || 0), 0);

    const totalExpenses = expenses.reduce((sum, e) => sum + (e.amount || 0), 0);

    const netProfit = totalEarnings - totalExpenses;

    // The 6 automatic fleet/booking buckets for the dashboard — every one of
    // these is re-derived from fleetWithStatus / bookingsWithStatus above, so
    // they always reflect today's date with no manual bookkeeping.
    const fleetStatusCounts = {
      Available: fleetWithStatus.filter(c => c.status === "Available").length,
      Upcoming: fleetWithStatus.filter(c => c.status === "Upcoming").length,
      "On Rental": fleetWithStatus.filter(c => c.status === "On Rental").length,
      "Ending Today": fleetWithStatus.filter(c => c.status === "Ending Today").length,
      Maintenance: fleetWithStatus.filter(c => c.status === "Maintenance").length,
    };
    const bookingStatusCounts = {
      Upcoming: bookingsWithStatus.filter(b => b.status === "Upcoming").length,
      Active: bookingsWithStatus.filter(b => b.status === "Active").length,
      "Ending Today": bookingsWithStatus.filter(b => b.status === "Ending Today").length,
      Overdue: bookingsWithStatus.filter(b => b.status === "Overdue").length,
      Completed: bookingsWithStatus.filter(b => b.status === "Completed").length,
      Cancelled: bookingsWithStatus.filter(b => b.status === "Cancelled").length,
    };
    // Collapsed 3-bucket counts — the single source the Fleet page tiles/tabs
    // and Dashboard KPIs all use, so they always agree (Option B: Maintenance
    // is its own bucket). Available + On Rental + Maintenance = totalFleet.
    const fleetDisplayCounts = { Available: 0, "On Rental": 0, Maintenance: 0 };
    fleetWithStatus.forEach(c => {
      const b = fleetDisplayStatus(c.status);
      fleetDisplayCounts[b] = (fleetDisplayCounts[b] || 0) + 1;
    });

    return {
      totalFleet,
      activeFleet,
      availableFleet,
      bookedCars,
      totalBookings,
      uniqueCustomers,
      totalEarnings,
      lockedEarnings,
      pendingEarnings,
      totalExpenses,
      netProfit,
      // Dashboard/Fleet KPI buckets — use the collapsed 3-bucket counts so the
      // tiles match the Fleet page tabs (available = Available + Upcoming;
      // on-rental = On Rental + Ending Today; maintenance = its own bucket).
      // upcomingCount / endingTodayCount stay available for sub-labels.
      availableCount: fleetDisplayCounts.Available,
      upcomingCount: fleetStatusCounts.Upcoming,
      onRentalCount: fleetDisplayCounts["On Rental"],
      endingTodayCount: fleetStatusCounts["Ending Today"],
      completedCount: bookingStatusCounts.Completed,
      maintenanceCount: fleetDisplayCounts.Maintenance,
      fleetStatusCounts,
      fleetDisplayCounts,
      bookingStatusCounts,
    };
  };

  const calculateMonthlyMetrics = (month) => {
    const monthEarnings = earnings.filter(e => e.start?.startsWith(month)).reduce((sum, e) => sum + (e.total || 0), 0) + forfeitedDepositIncome(bookings, { prefix: month });
    const monthExpenses = expenses.filter(e => e.date?.startsWith(month)).reduce((sum, e) => sum + (e.amount || 0), 0);
    const monthBookings = bookings.filter(b => b.start?.startsWith(month)).length;
    const monthCustomers = new Set(bookings.filter(b => b.start?.startsWith(month)).map(b => b.customer)).size;

    return {
      monthlyEarnings: monthEarnings,
      monthlyExpenses: monthExpenses,
      monthlyProfit: monthEarnings - monthExpenses,
      monthlyBookings: monthBookings,
      monthlyCustomers: monthCustomers,
    };
  };

  // `month` ("YYYY-MM") is optional and backward-compatible — every existing
  // caller that omits it keeps getting the exact same lifetime figures as
  // before. When passed (e.g. by the Ledger dashboard's Period filter), only
  // earnings/expenses/bookings actually falling in that month are counted,
  // so a per-car figure can be scoped to a period without changing the
  // underlying formula at all.
  const calculateCarMetrics = (plate, month) => {
    const inMonth = (dateStr) => !month || (dateStr || "").startsWith(month);
    const carEarnings = earnings.filter(e => e.plate === plate && inMonth(e.end || e.start)).reduce((sum, e) => sum + (e.total || 0), 0);
    const carExpenses = expenses.filter(e => e.plate === plate && inMonth(e.date)).reduce((sum, e) => sum + (e.amount || 0), 0);
    const carBookings = bookings.filter(b => b.plate === plate && inMonth(b.start)).length;
    const car = fleet.find(c => c.plate === plate);
    const totalInv = car
      ? ((car.purchase || 0) + (car.purchaseAdvance || 0) + (car.insurance || 0) + (car.reg || 0) + (car.otherCharges || 0))
      : 0;
    const recoveryPct = totalInv > 0 ? Math.round((carEarnings / totalInv) * 100) : 0;

    return {
      earnings: carEarnings,
      expenses: carExpenses,
      profit: carEarnings - carExpenses,
      bookings: carBookings,
      investment: totalInv,
      recoveryPct: recoveryPct,
    };
  };

  // Per-car monthly revenue TARGET for a given month — derived from:
  //  1) how much of its purchase+insurance+reg cost was still unrecovered as of that month,
  //     spread over the months it had left before its COE expiry at that point in time
  //  2) its own maintenance-budget-per-month (annual maint % of investment, ÷ 12)
  //  3) a profit margin on top, so "target" means "profitable", not just "breakeven"
  const carMonthlyTarget = (car, month) => {
    const refDate = `${month}-28`; // a stable "as-of" day within the given month
    const inv = totalInv(car);
    const carEarningsToDate = earnings
      .filter(e => e.plate === car.plate && e.start && e.start.slice(0, 7) <= month)
      .reduce((s, e) => s + (e.total || 0), 0);
    const remainingInv = Math.max(inv - carEarningsToDate, 0);
    const daysLeft = Math.ceil((new Date(car.coe) - new Date(refDate)) / 86400000);
    const monthsLeft = Math.max(daysLeft / 30, 1); // never divide by 0 or a negative
    const monthlyDepreciation = remainingInv / monthsLeft;
    const monthlyMaint = (inv * (car.maint || 0) / 100) / 12;
    const breakeven = monthlyDepreciation + monthlyMaint;
    return breakeven * (1 + TARGET_MARGIN_PCT / 100);
  };

  // Fleet-wide monthly target for a given month (e.g. "2026-06") — sum of every car's own target.
  const calculateMonthlyTarget = (month) => {
    const total = fleet.reduce((sum, car) => sum + carMonthlyTarget(car, month), 0);
    return Math.round(total);
  };

  // A single car's monthly target, rounded — used by the Target vs Actual card.
  const calculateCarMonthlyTarget = (plate, month) => {
    const car = fleet.find(c => c.plate === plate);
    if (!car) return 0;
    return Math.round(carMonthlyTarget(car, month));
  };

  // Monthly operating BUDGET for a given month — the expected running cost baseline for the
  // whole fleet, built from each car's own annual maintenance % of its investment, ÷ 12.
  // Maintenance % doesn't change month to month, but the parameter is kept so this has the
  // same shape as calculateMonthlyTarget and can be extended later (e.g. once fleet records
  // track when a car joined, to exclude cars not yet owned in a given month).
  const calculateMonthlyBudget = (month) => {
    const total = fleet.reduce((sum, car) => sum + (totalInv(car) * (car.maint || 0) / 100) / 12, 0);
    return Math.round(total);
  };

  const getExpensesByCategory = (month) => {
    const monthExpenses = expenses.filter(e => e.date?.startsWith(month));
    const byCategory = {};

    monthExpenses.forEach(e => {
      byCategory[e.category] = (byCategory[e.category] || 0) + (e.amount || 0);
    });

    return byCategory;
  };

  const generateAlerts = () => {
    const alerts = [];
    const today = new Date().toISOString().split("T")[0];
    let alertId = 1;

    // Vehicle registration renewal alerts (car.coe holds the renewal/expiry
    // date field name — kept for data compatibility, relabeled everywhere in the UI)
    fleet.forEach(car => {
      const coeDate = new Date(car.coe);
      const today_date = new Date(today);
      const daysUntil = Math.ceil((coeDate - today_date) / (1000 * 60 * 60 * 24));

      if (daysUntil <= 90) {
        alerts.push({
          id: alertId++,
          type: "coe",
          plate: car.plate,
          car: `${car.make} ${car.model}`,
          msg: `Registration renewal for ${car.plate} is due soon.`,
          dueDate: car.coe,
          days: Math.max(0, daysUntil),
          urgent: daysUntil <= 30,
        });
      }
    });

    // Monthly rental payment alerts — one per unpaid rent-schedule row on an
    // active monthly contract, subtyped by how the due date compares to today
    // (overdue / due today / due soon / upcoming) so the Alerts page can group
    // and colour them without re-deriving this logic itself.
    bookings.forEach(b => {
      if (b.rentalType !== "monthly" || b.cancelled) return;
      const car = fleet.find(c => c.plate === b.plate);
      (b.rentSchedule || []).forEach(row => {
        if (row.paid || !row.dueDate) return;
        const daysUntilDue = Math.ceil((new Date(row.dueDate) - new Date(today)) / (1000 * 60 * 60 * 24));
        const subtype = daysUntilDue < 0 ? "overdue" : daysUntilDue === 0 ? "due_today" : daysUntilDue <= 3 ? "due_soon" : "upcoming";
        const subtypeLabel = { overdue: "is overdue", due_today: "is due today", due_soon: "is due soon", upcoming: "is upcoming" }[subtype];
        alerts.push({
          id: alertId++,
          type: "monthly_rent",
          subtype,
          bookingId: b.id,
          plate: b.plate,
          car: car ? `${car.make} ${car.model}` : b.plate,
          customer: b.customer,
          msg: `Month ${row.month} rental for booking ${b.id} ${subtypeLabel}.`,
          dueDate: row.dueDate,
          amount: Number(row.amount) || 0,
          days: Math.abs(daysUntilDue),
          urgent: subtype === "overdue" || subtype === "due_today",
        });
      });
    });

    // Automatic multi-month payment alerts — no separate "monthly contract"
    // has to be created for this: ANY ordinary booking whose Pickup → Return
    // span crosses a real calendar-month boundary is automatically treated as
    // a multi-month rental. Its Total Rental Amount is split evenly into
    // monthly installments due on the same day-of-month as pickup — Month 1
    // covers the pickup month and is billed through the existing deposit /
    // rent-at-pickup collection, so it's never itself a reminder. Payments
    // actually received (booking.payments) are applied against installments
    // in order to find the ONE next unpaid month; that's the single live
    // alert for this booking, so a 12-month booking never floods the list
    // with 11 future reminders at once — as each month is paid, the alert
    // automatically rolls forward to the next unpaid one.
    bookings.forEach(b => {
      if (b.cancelled || b.rentalType === "monthly") return; // legacy explicit-schedule bookings are handled above
      if (!b.start || !b.end) return;
      const start = new Date(b.start);
      const end = new Date(b.end);
      if (isNaN(start) || isNaN(end) || end <= start) return;

      // Month 1's due date is the pickup date itself; month 2, 3, ... are
      // pickup + k calendar months, for every boundary on/before the return.
      const dueDates = [start];
      for (let k = 1; ; k++) {
        const d = addMonthsClamped(start, k);
        if (d > end) break;
        dueDates.push(d);
      }
      const totalMonths = dueDates.length;
      if (totalMonths < 2) return; // doesn't span a real month boundary — an ordinary short rental

      const inv = computeBookingInvoice(b);
      const amountPerMonth = inv.rateCharge / totalMonths;
      if (amountPerMonth <= 0) return;
      const totalPaid = (b.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0);

      // Walk installments in due-date order, consuming totalPaid, to find the
      // first one NOT fully covered by what's actually been paid so far.
      let remaining = totalPaid;
      let nextDue = null, monthIndex = 0;
      for (let i = 0; i < dueDates.length; i++) {
        if (remaining >= amountPerMonth - 0.01) { remaining -= amountPerMonth; continue; }
        nextDue = dueDates[i];
        monthIndex = i + 1;
        break;
      }
      // Every installment through month 1 is covered (nothing left unpaid
      // yet), or the only thing outstanding is month 1 itself (that's the
      // upfront pickup collection, not a "reminder" case) — nothing to alert.
      if (!nextDue || monthIndex <= 1) return;

      const dueStr = toDateStr(nextDue);
      const daysUntilDue = Math.ceil((nextDue - new Date(today)) / (1000 * 60 * 60 * 24));
      const subtype = daysUntilDue < 0 ? "overdue" : daysUntilDue === 0 ? "due_today" : daysUntilDue <= 3 ? "due_soon" : "upcoming";
      const subtypeLabel = { overdue: "is overdue", due_today: "is due today", due_soon: "is due soon", upcoming: "is upcoming" }[subtype];
      const car = fleet.find(c => c.plate === b.plate);
      alerts.push({
        id: alertId++,
        type: "monthly_rent",
        subtype,
        bookingId: b.id,
        plate: b.plate,
        car: car ? `${car.make} ${car.model}` : b.plate,
        customer: b.customer,
        msg: `Month ${monthIndex} rental for booking ${b.id} ${subtypeLabel}.`,
        dueDate: dueStr,
        amount: Math.round(amountPerMonth),
        days: Math.abs(daysUntilDue),
        urgent: subtype === "overdue" || subtype === "due_today",
      });
    });

    // Maintenance pending alerts — a car that's been sitting in "Maintenance"
    // for 2+ days without being completed. It will auto-release at day 3
    // regardless (see the effect above), but this flags it before that happens.
    fleet.forEach(car => {
      if (car.status !== "Maintenance" || !car.maintenanceStartDate) return;
      const daysIn = Math.floor((new Date(today) - new Date(car.maintenanceStartDate)) / (1000 * 60 * 60 * 24));
      if (daysIn >= 2) {
        alerts.push({
          id: alertId++,
          type: "maintenance",
          plate: car.plate,
          car: `${car.make} ${car.model}`,
          msg: `In maintenance for ${daysIn} day${daysIn === 1 ? "" : "s"} — update or complete maintenance`,
          days: daysIn,
          urgent: daysIn >= 3,
        });
      }
    });

    // Booking return today alerts
    bookingsWithStatus.forEach(b => {
      const endDate = new Date(b.end).toISOString().split("T")[0];
      if (endDate === today && (b.status === "Active" || b.status === "Ending Today")) {
        alerts.push({
          id: alertId++,
          type: "return",
          bookingId: b.id,
          plate: b.plate,
          car: fleet.find(c => c.plate === b.plate)?.make + " " + fleet.find(c => c.plate === b.plate)?.model,
          customer: b.customer,
          msg: `Vehicle ${b.plate} is scheduled to return today by 6 PM.`,
          dueDate: endDate,
          days: 0,
          urgent: true,
        });
      }
    });

    // Overdue Return alerts — a booking whose scheduled return date/time has
    // passed without the vehicle actually being returned yet.
    // computeBookingStatus already derives "Overdue" the moment today passes
    // booking.end with no real return recorded (see its own comment on why
    // that's never inferred from the clock alone) — this alert just surfaces
    // that same derived state, so it can never disagree with what the
    // booking list/Fleet screen already show as Overdue.
    bookingsWithStatus.forEach(b => {
      if (b.status !== "Overdue") return;
      const endDate = new Date(b.end).toISOString().split("T")[0];
      const daysOverdue = Math.max(0, Math.floor((new Date(today) - new Date(endDate)) / 86400000));
      alerts.push({
        id: alertId++,
        type: "overdue_return",
        bookingId: b.id,
        plate: b.plate,
        car: fleet.find(c => c.plate === b.plate)?.make + " " + fleet.find(c => c.plate === b.plate)?.model,
        customer: b.customer,
        msg: `Vehicle ${b.plate} was due back on ${endDate} and hasn't been returned yet — ${daysOverdue} day${daysOverdue === 1 ? "" : "s"} overdue.`,
        dueDate: endDate,
        days: daysOverdue,
        urgent: true,
      });
    });

    // Upcoming booking alerts
    const tomorrow = new Date(new Date().getTime() + 86400000).toISOString().split("T")[0];
    bookings.forEach(b => {
      const startDate = new Date(b.start).toISOString().split("T")[0];
      if (startDate === tomorrow && (b.status === "Upcoming" || b.status === "Active")) {
        alerts.push({
          id: alertId++,
          type: "booking",
          bookingId: b.id,
          plate: b.plate,
          car: fleet.find(c => c.plate === b.plate)?.make + " " + fleet.find(c => c.plate === b.plate)?.model,
          customer: b.customer,
          msg: `Booking ${b.id} is scheduled to start tomorrow.`,
          dueDate: startDate,
          days: 1,
          urgent: false,
        });
      }
    });

    return alerts;
  };

  // Reloads all data fresh from the server — used to discard local optimistic
  // state and resync. The database is the source of truth now, so there's no
  // "restore sample data" anymore; that lives in the DB seed (schema.sql).
  const resetData = () => {
    reload();
  };

  return {
    // Data
    fleet: fleetWithStatus,
    bookings: bookingsWithStatus,
    earnings,
    expenses,
    alerts: generateAlerts(),
    resetData,

    // Fleet operations
    addFleet,
    updateFleet,
    deleteFleet,

    // Booking operations
    addBooking,
    updateBooking,
    deleteBooking,
    checkBookingConflict,
    changeCar,
    handoverBooking,
    writeError,
    clearWriteError: () => setWriteError(""),

    // Earnings operations
    addEarning,
    updateEarning,
    deleteEarning,
    lockEarning,

    // Expense operations
    addExpense,
    updateExpense,
    deleteExpense,
    completeMaintenance,

    // Company Loans (Ledger / Cash Flow entries; refresh after a change)
    companyLoanEntries,
    refreshCompanyLoanEntries,

    // Investor operations (persisted profiles + money ledger, reshaped for the page)
    investorsWithTx,
    createInvestor,
    updateInvestor,
    deleteInvestor,
    createInvestorTransaction,

    // Cap table (ownership events + sign-off) and the agreed company valuation
    ownershipEvents,
    ownershipMode,
    openingOwnership,
    confirmOpeningOwnership,
    companyValuation,
    valuationHistory,
    createValuation,
    deleteValuation,
    createOwnershipEvent,
    updateOwnershipEvent,
    submitOwnershipEvent,
    decideOwnershipEvent,
    publishOwnershipEvent,
    deleteOwnershipEvent,
    setOwnershipApprovalMode,

    // Restricted-license (blocklist) operations
    restrictedLicenses,
    addRestrictedLicense,
    updateRestrictedLicense,
    deleteRestrictedLicense,

    // Employees (staff for operation assignment)
    employees,

    // Customer operations
    customers,
    saveCustomer,
    updateCustomer,
    deleteCustomer,

    // User Management (users, role permissions, audit logs)
    users,
    addUser,
    updateUser,
    deleteUser,
    rolePermissions,
    toggleRolePermission,
    pendingPermissionToggles,
    auditLogs,

    // Calculations
    calculateMetrics,
    calculateMonthlyMetrics,
    calculateCarMetrics,
    calculateMonthlyTarget,
    calculateCarMonthlyTarget,
    calculateMonthlyBudget,
    getExpensesByCategory,
  };
};
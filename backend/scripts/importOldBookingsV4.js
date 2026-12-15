// One-time migration: import historical bookings from the client's filled
// "FleetOpz_Old_Booking_Data_Template_v4" Excel file.
//
//   node scripts/importOldBookingsV4.js "<file.xlsx>"            dry run: prints every booking + every problem, writes nothing
//   node scripts/importOldBookingsV4.js "<file.xlsx>" --commit   inserts, only if the dry run is clean
//   add --json to the dry run to also print each booking exactly as it would be stored
//   add --only 4,5 to import just those S.No(s) (the other rows are ignored, errors in them too)
//   add --day-first when Excel has read the file's dates as MONTH/DAY (see "Dates" below)
//
// Sheets read: "Bookings" (one row per booking; extensions, payments and
// additional drivers are numbered column blocks on the same row) and
// "Car Changes" (checked only — see below). Columns are found by HEADER TEXT,
// so a moved column cannot shift values into the wrong field.
//
// Rules (same defaults as the older importer):
//   - Date-only fields with no time of their own use the Pickup Time.
//   - Handover defaults to the Pickup date/time (none for an Upcoming booking).
//   - Actual Return, if blank, = the last extension's return, else the original.
//   - Completed -> forceCompleted; Cancelled -> cancelled; Upcoming / On Rental
//     stay open. Deposit collected = Deposit Amount Collected, else the full
//     Security Deposit. Refund = Deposit Refund Amount, else the full amount held.
//   - Delivery / Collection / Additional Driver / Other charges and VAT go on
//     the booking itself (like the New Booking wizard); Fuel Charge and
//     Fines/Damage become return charges; each extension becomes an
//     "extension" charge + (if collected) an "extension" payment.
//   - Car changes are NOT imported (they need the live Change Car flow): a
//     booking marked "Was Car Changed? = Yes", or any row in the Car Changes
//     sheet, is reported as an error so nothing is silently dropped.
// Car changes ARE imported: each row of the "Car Changes" sheet becomes a closed
// car-history segment on the booking, exactly as Change Car stores it (old car
// closed off at the change time, the booking's plate becomes the new car, the
// price difference becomes a "rate_adjustment" swap charge, the old car's share
// of the rental is worked out with the same day rule as frontend/src/carSwap.js).
// The Bookings sheet's Vehicle Registration Number is the FIRST car.
//
// Dates: real Excel dates are read as they are stored. When a file was typed in
// day/month/year but Excel stored it as month/day (so 01/10/2026 became 10 Jan),
// run with --day-first: every date whose day part is 12 or less has its day and
// month swapped back (a day above 12 cannot have been misread, so it is kept).
// The dry run prints the dates it read for each booking so they can be checked.
// Nothing is written unless every row is error-free and --commit is given.

const path = require("path");
const ExcelJS = require("exceljs");

const METHODS = ["Cash", "Card", "PayNow", "Bank Transfer", "Payment Gateway"];
const FUEL = ["Full", "3/4", "1/2", "1/4", "Empty"];
const N_EXT = 4, N_PAY = 4, N_DRV = 2;

const isBlank = (v) => v === undefined || v === null || String(v).trim() === "";
const cellText = (v) => {
  if (v && typeof v === "object" && !(v instanceof Date)) {
    if (v.richText) return v.richText.map((t) => t.text).join("");
    if (v.result !== undefined) return v.result;
    if (v.text !== undefined) return v.text;
  }
  return v;
};
const pad = (n) => String(n).padStart(2, "0");

let DAY_FIRST = false; // set by --day-first
const setDayFirst = (on) => { DAY_FIRST = !!on; };
function ymd(v) {
  if (isBlank(v)) return null;
  if (v instanceof Date) {
    const y = v.getUTCFullYear(), m = v.getUTCMonth() + 1, d = v.getUTCDate();
    if (y === 1899 && m === 12 && d === 30) return null; // a time-only cell
    if (DAY_FIRST && d <= 12 && d !== m) return `${y}-${pad(d)}-${pad(m)}`; // Excel read day/month as month/day
    return `${y}-${pad(m)}-${pad(d)}`;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/); // day first, as the template says
  if (m && +m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31) return `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function hm(v) {
  if (isBlank(v)) return null;
  if (v instanceof Date) return `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}`;
  const m = String(v).trim().match(/^(\d{1,2}):(\d{2})/);
  return m && +m[1] < 24 && +m[2] < 60 ? `${pad(+m[1])}:${m[2]}` : null;
}
const yes = (v) => !isBlank(v) && String(v).trim().toLowerCase() === "yes";
function num(v) {
  if (isBlank(v)) return NaN;
  if (typeof v === "number") return v;
  const c = String(v).replace(/[^0-9.\-]/g, "");
  const n = c === "" || c === "-" || c === "." ? NaN : Number(c);
  return Number.isFinite(n) ? n : NaN;
}
const numOr0 = (v) => (Number.isFinite(num(v)) ? num(v) : 0);
const numOrNull = (v) => (Number.isFinite(num(v)) ? num(v) : null);
const days = (a, b) => Math.max(1, Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000));
const norm = (h) => String(cellText(h) ?? "").replace(/\([^)]*\)/g, "").replace(/\?/g, "").replace(/\s+/g, " ").trim().toLowerCase();
const text = (v) => String(v ?? "").trim();

function method(v, label, errors) {
  if (isBlank(v)) return null;
  const hit = METHODS.find((m) => m.toLowerCase() === text(v).toLowerCase());
  if (!hit) errors.push(`${label}: "${v}" is not one of ${METHODS.join(", ")}`);
  return hit || null;
}
function fuel(v, label, errors) {
  if (isBlank(v)) return undefined;
  const hit = FUEL.find((f) => f === text(v));
  if (!hit) errors.push(`${label}: "${v}" is not one of ${FUEL.join(", ")}`);
  return hit;
}

// Contact: "+60 123456789" keeps its country code; anything else is +65.
const CODES = ["+971", "+966", "+974", "+965", "+968", "+973", "+91", "+44", "+61", "+60", "+65", "+1"];
function parseContact(raw, warnings) {
  const s = text(raw);
  let code = "+65", rest = s;
  if (s.startsWith("+")) {
    const hit = CODES.find((c) => s.startsWith(c));
    if (hit) { code = hit; rest = s.slice(hit.length); }
  }
  const digits = rest.replace(/\D/g, "");
  if (code === "+65" && digits.length !== 8) warnings.push(`Contact Number has ${digits.length} digits, expected 8 (raw: "${s}")`);
  return { code, digits };
}

// One sheet -> rows as { "normalised header": value }.
function readRows(ws) {
  const heads = ws.getRow(1).values.slice(1).map(norm);
  const rows = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const raw = ws.getRow(r).values.slice(1).map(cellText);
    if (raw.every(isBlank)) continue;
    const o = { __row: r };
    heads.forEach((h, i) => { if (h && o[h] === undefined) o[h] = raw[i]; });
    rows.push(o);
  }
  return rows;
}

function mapRow(row, seq, changeRows = []) {
  const g = (h) => row[h];
  const errors = [], warnings = [];
  const customer = text(g("customer name"));
  const ic = text(g("driving license no. / ic / passport"));
  const customerType = isBlank(g("customer type")) ? "Local" : text(g("customer type"));
  const licence = text(g("driving licence number")) || ic;
  const plate = text(g("vehicle registration number"));
  const sno = g("s.no");

  if (isBlank(sno)) errors.push("S.No is required");
  if (!customer) errors.push("Customer Name is required");
  if (!ic) errors.push("Driving License No. / IC / Passport is required");
  if (!["Local", "Foreigner"].includes(customerType)) errors.push(`Customer Type "${customerType}" must be Local or Foreigner`);
  if (customerType === "Local" && ic && licence !== ic) errors.push("For a Local customer the Driving Licence Number must equal the IC number");
  if (!plate) errors.push("Vehicle Registration Number is required");
  const { code, digits } = parseContact(g("contact number"), warnings);
  if (!digits) errors.push("Contact Number is required");

  const pickupDate = ymd(g("pickup date")), pickupTime = hm(g("pickup time"));
  const origDate = ymd(g("original return date"));
  const origTime = hm(g("original return time")) || pickupTime;
  if (!pickupDate) errors.push("Pickup Date is required");
  if (!pickupTime) errors.push("Pickup Time is required");
  if (!origDate) errors.push("Original Return Date is required");
  if (pickupDate && origDate && origDate < pickupDate) errors.push("Original Return Date is before the Pickup Date");
  const pt = pickupTime || "12:00";

  const statusRaw = text(g("booking status")).toLowerCase();
  const cancelled = statusRaw === "cancelled", completed = statusRaw === "completed", upcoming = statusRaw === "upcoming";
  if (!["completed", "cancelled", "on rental", "upcoming"].includes(statusRaw)) errors.push(`Booking Status "${text(g("booking status"))}" must be Completed, On Rental, Upcoming or Cancelled`);

  // ── extensions (columns "Extension n …") ──
  const extended = yes(g("was it extended"));
  if (isBlank(g("was it extended"))) errors.push("Was It Extended? (Yes/No) is required");
  const ext = [];
  let priorDate = origDate;
  for (let n = 1; n <= N_EXT; n++) {
    const p = `extension ${n} `;
    const rd = ymd(g(p + "return date"));
    const charged = numOr0(g(p + "amount charged")), coll = numOr0(g(p + "amount collected"));
    const any = ["return date", "amount charged", "amount collected", "payment date", "payment method", "reference number"].some((f) => !isBlank(g(p + f)));
    if (!any) continue;
    if (!extended) { errors.push(`Extension ${n} has data but Was It Extended? is not Yes`); continue; }
    if (!rd) { errors.push(`Extension ${n}: Return Date is required`); continue; }
    if (priorDate && rd <= priorDate) errors.push(`Extension ${n}: Return Date (${rd}) must be after ${priorDate}`);
    const pm = method(g(p + "payment method"), `Extension ${n} Payment Method`, errors);
    if (coll > 0 && !pm) errors.push(`Extension ${n}: Payment Method is required because an amount was collected`);
    if (charged <= 0) warnings.push(`Extension ${n}: Amount Charged is 0`);
    if (coll > charged) warnings.push(`Extension ${n}: collected (${coll}) is more than charged (${charged})`);
    ext.push({
      n, returnDate: rd, returnTime: hm(g(p + "return time")) || origTime, charged, collected: coll,
      payDate: ymd(g(p + "payment date")) || rd, method: pm, reference: text(g(p + "reference number")),
      extraDays: priorDate ? days(priorDate, rd) : null,
    });
    priorDate = rd;
  }
  if (extended && ext.length === 0 && !errors.some((e) => e.startsWith("Extension"))) errors.push("Was It Extended? is Yes but no Extension 1 details were given");
  const last = ext[ext.length - 1];
  const endDate = last ? last.returnDate : origDate, endTime = last ? last.returnTime : origTime;

  // ── car changes (rows of the Car Changes sheet for this S.No) ──
  const wasChanged = yes(g("was car changed"));
  if (isBlank(g("was car changed"))) errors.push("Was Car Changed? (Yes/No) is required");
  if (wasChanged && !changeRows.length) errors.push("Was Car Changed? is Yes but the Car Changes sheet has no row for this S.No");
  if (!wasChanged && changeRows.length) errors.push("The Car Changes sheet has a row for this S.No but Was Car Changed? is not Yes");
  if (changeRows.length && (cancelled || upcoming)) errors.push("A cancelled or upcoming booking cannot have a car change (the car must have been handed over)");

  // ── money ──
  const rental = num(g("total rental amount"));
  if (!(rental > 0)) errors.push("Total Rental Amount must be a positive number");
  let rate = numOrNull(g("daily rate"));
  if (rate === null) {
    rate = origDate && pickupDate && rental > 0 ? Math.round((rental / days(pickupDate, origDate)) * 100) / 100 : 0;
    warnings.push(`Daily Rate blank — used ${rate} (Total Rental Amount ÷ days)`);
  }
  const delivery = numOr0(g("delivery charge")), collection = numOr0(g("collection charge"));
  const driverCharge = numOr0(g("additional driver charge")), other = numOr0(g("other charges at booking"));
  const vat = numOrNull(g("vat / gst"));
  const fuelCharge = numOr0(g("fuel charge")), fines = numOr0(g("fines / damage / other charges after return"));
  const finesNote = text(g("fines / damage / other charges details"));
  if (fines > 0 && !finesNote) warnings.push("Fines / Damage amount has no Details");

  // ── deposit ──
  const deposit = numOr0(g("security deposit"));
  const depCollected = yes(g("deposit collected"));
  if (isBlank(g("deposit collected"))) errors.push("Deposit Collected? (Yes/No) is required");
  if (isBlank(g("deposit refunded"))) errors.push("Deposit Refunded? (Yes/No) is required");
  const depPaidExplicit = numOrNull(g("deposit amount collected"));
  const depositPaid = depCollected ? (depPaidExplicit ?? deposit) : 0;
  if (depositPaid > deposit) errors.push(`Deposit Amount Collected (${depositPaid}) is more than the Security Deposit (${deposit})`);
  const depMethod = method(g("deposit payment method"), "Deposit Payment Method", errors);
  if (depCollected && depositPaid > 0 && !depMethod) errors.push("Deposit Payment Method is required because a deposit was collected");
  const depCollectedDate = ymd(g("deposit collected date")) || pickupDate;
  const refunded = yes(g("deposit refunded"));
  let refundAmt = 0;
  if (refunded) {
    const x = numOrNull(g("deposit refund amount"));
    if (x === null) { refundAmt = depositPaid; warnings.push(`Deposit Refund Amount blank — assumed the full ${depositPaid}`); }
    else if (x > depositPaid) errors.push(`Deposit Refund Amount (${x}) is more than the deposit collected (${depositPaid})`);
    else refundAmt = x;
  }
  const refundMethod = method(g("deposit refund method"), "Deposit Refund Method", errors);
  if (refunded && refundAmt > 0 && !refundMethod) errors.push("Deposit Refund Method is required because a refund was made");
  const refundDate = ymd(g("deposit refund date"));
  if (refunded && !refundDate) warnings.push("Deposit Refund Date blank");
  if (refundDate && pickupDate && refundDate < pickupDate) errors.push(`Deposit Refund Date (${refundDate}) is before the Pickup Date`);

  // ── payments (columns "Payment n …") ──
  const payments = [];
  for (let n = 1; n <= N_PAY; n++) {
    const p = `payment ${n} `;
    const any = ["date", "amount", "method", "reference number"].some((f) => !isBlank(g(p + f)));
    if (!any) continue;
    const amt = numOr0(g(p + "amount"));
    if (!(amt > 0)) { errors.push(`Payment ${n}: Amount must be more than 0`); continue; }
    const pm = method(g(p + "method"), `Payment ${n} Method`, errors);
    if (!pm && isBlank(g(p + "method"))) errors.push(`Payment ${n}: Payment Method is required`);
    const pd = ymd(g(p + "date"));
    if (!pd) errors.push(`Payment ${n}: Payment Date is required`);
    payments.push({ n, amount: amt, method: pm, date: pd, reference: text(g(p + "reference number")) });
  }

  // ── additional drivers ──
  const drivers = [];
  for (let n = 1; n <= N_DRV; n++) {
    const p = `additional driver ${n} `;
    const name = text(g(p + "name")), lic = text(g(p + "licence number"));
    if (!["name", "licence number", "contact number", "licence expiry date"].some((f) => !isBlank(g(p + f)))) continue;
    if (!name) errors.push(`Additional Driver ${n}: Name is required`);
    if (!lic) errors.push(`Additional Driver ${n}: Licence Number is required`);
    const c = parseContact(g(p + "contact number"), []);
    drivers.push({ id: `drv-import-${seq}-${n}`, name, license: lic, licenseExpiry: ymd(g(p + "licence expiry date")) || "", contact: c.digits, contactCountryCode: c.code });
  }
  if (drivers.length && driverCharge === 0) warnings.push("Additional driver(s) listed but Additional Driver Charge is 0");

  // ── handover / return ──
  const handoverGiven = ymd(g("vehicle handover date"));
  const handoverDate = upcoming ? null : handoverGiven || (cancelled ? null : pickupDate);
  const handoverTime = hm(g("vehicle handover time")) || pt;
  const explicitReturn = ymd(g("actual return date"));
  const actualDate = explicitReturn || endDate, actualTime = hm(g("actual return time")) || endTime;
  if (completed && !explicitReturn) warnings.push(`Actual Return Date blank — used ${endDate}`);
  if (handoverDate && actualDate && completed && actualDate < handoverDate) errors.push("Actual Return Date is before the Vehicle Handover Date");

  const by = text(g("cancelled by")).toLowerCase();
  const cancelledBy = by === "company" ? "company" : by === "customer" ? "customer" : undefined;
  if (cancelled && !cancelledBy) errors.push("Cancelled By (Customer / Company) is required for a cancelled booking");
  const cancelDate = ymd(g("cancellation date"));
  if (cancelled && !cancelDate) warnings.push("Cancellation Date blank — used the Deposit Refund / Pickup Date");

  const at = (d, t) => `${d}T${t || pt}`;
  const actualAt = actualDate ? at(actualDate, actualTime) : null;
  const charges = [];
  if (fuelCharge > 0) charges.push({ id: `fuel-import-${seq}`, type: "fuel_shortfall", label: "Fuel Charge", amount: fuelCharge, taxable: true, origin: "return", addedAt: actualAt, by: "Import" });
  if (fines > 0) charges.push({ id: `fine-import-${seq}`, type: "other_non_taxable", label: finesNote || "Fines / Damage", amount: fines, taxable: false, origin: "return", addedAt: actualAt, by: "Import" });
  ext.forEach((e) => {
    if (e.charged > 0) charges.push({ id: `ext-import-${seq}-${e.n}`, type: "extension_rental", label: `Extension Rental${e.extraDays ? ` (${e.extraDays} day${e.extraDays === 1 ? "" : "s"})` : ""}`, amount: e.charged, taxable: true, origin: "extension", addedAt: at(e.payDate), by: "Import" });
  });
  const pays = payments.map((p) => ({ id: `pay-import-${seq}-${p.n}`, amount: p.amount, method: p.method || "Cash", reference: p.reference, addedAt: at(p.date), by: "Import" }));
  ext.forEach((e) => {
    if (e.collected > 0) pays.push({ id: `pay-import-ext-${seq}-${e.n}`, amount: e.collected, method: e.method || "Cash", reference: e.reference, addedAt: at(e.payDate), by: "Import", origin: "extension" });
  });

  const start = pickupDate ? at(pickupDate, pt) : null;
  const end = endDate ? at(endDate, endTime) : null;
  const fuelOut = fuel(g("fuel level at handover"), "Fuel Level at Handover", errors), fuelIn = fuel(g("fuel level at return"), "Fuel Level at Return", errors);

  const booking = {
    id: `BK-IMPORT-${pad(seq)}`, plate, customer, ic, license: licence, customerType, contact: digits, contactCountryCode: code,
    start, end, rate, status: cancelled ? "Cancelled" : completed ? "Completed" : "Active", cancelled, forceCompleted: completed,
    pickup: text(g("pickup location")), drop: text(g("drop location")),
    ...(handoverDate ? { handoverAt: at(handoverDate, handoverTime) } : {}),
    ...(completed ? { actualReturnAt: actualAt, returnedAt: actualAt } : {}),
    ...(cancelled ? {
      cancelledAt: cancelDate || refundDate || pickupDate, cancelledBy, cancelReason: text(g("cancellation reason")) || undefined,
      ...(explicitReturn ? { actualReturnAt: actualAt, returnedAt: actualAt } : {}),
    } : {}),
    startingMileage: numOrNull(g("starting mileage")) ?? undefined, staffToCustomerKm: numOrNull(g("staff delivery distance")) ?? undefined,
    fuelLevel: fuelOut, mileageIn: numOrNull(g("final odometer")) ?? undefined, customerReturnMileage: numOrNull(g("customer return mileage")) ?? undefined, fuelIn,
    rentalAmount: String(rental), deliveryCharge: delivery, collectionCharge: collection, additionalDriverCharge: driverCharge, otherCharges: other,
    ...(vat !== null ? { vatRate: vat } : {}),
    additionalDrivers: drivers,
    deductible: deposit, depositPaid, depositCollectedDate: depCollectedDate, depositCollectedTime: pt, depositCollectedMethod: depMethod || undefined,
    depositReference: text(g("deposit reference number")) || undefined,
    depositRefunded: refunded, depositRefundedAmount: refundAmt, depositRefundMethod: refundMethod || undefined,
    ...(refundDate ? { depositRefundedAt: at(refundDate) } : {}),
    charges, payments: pays, comments: isBlank(g("remarks")) ? undefined : text(g("remarks")), createdAt: new Date().toISOString(),
  };

  const swap = changeRows.length && !cancelled && !upcoming
    ? applyCarChanges({ booking, changeRows, seq, rental, extRental: ext.reduce((a, e) => a + e.charged, 0), errors, warnings })
    : { total: 0, refunded: 0 };
  const swapAdjustments = swap.total;

  // Charged vs collected — a warning only: the client may carry real balances.
  const charged = rental + delivery + collection + driverCharge + other + fuelCharge + fines + swapAdjustments + ext.reduce((a, e) => a + e.charged, 0);
  const paid = pays.reduce((a, p) => a + p.amount, 0) + swap.refunded;
  const note = `charged ${charged.toFixed(2)}${vat ? " (before VAT)" : ""} · collected ${paid.toFixed(2)}`;
  if (completed && !vat && Math.abs(charged - paid) > 0.01) warnings.push(`Completed booking is not fully settled: ${note}`);

  return {
    seq, sno, customer, plate, booking, note, warnings, errors, row: row.__row,
    customerRecord: { ic, name: customer, contact: digits, license: licence, customerType },
    windows: cancelled ? [] : carWindows(booking),
    plates: [plate, ...(booking.carHistory || []).map((s) => s.plate), booking.plate],
    dates: [["Pickup", pickupDate], ["Handover", handoverDate], ["Return", origDate], ["Final return", endDate], ["Actual return", completed ? actualDate : null],
      ...changeRows.map((c, i) => [`Car change ${i + 1}`, ymd(c["change date"])])]
      .filter(([, d]) => d).map(([k, d]) => `${k} ${d.split("-").reverse().join("/")}`).join(" · "),
  };
}

// The stretches of time each car holds on a booking (closed segments, then the current car).
function carWindows(b) {
  const hist = (b.carHistory || []).map((s) => ({ plate: s.plate, from: s.from, to: s.to }));
  return [...hist, { plate: b.plate, from: b.currentCarFrom || b.start, to: b.end }].filter((w) => w.plate && w.from && w.to);
}

// Whole calendar days by date part (frontend calendarDaysBetween).
const calDays = (a, b) => {
  const u = (v) => { const [y, m, d] = String(v).slice(0, 10).split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return a && b ? Math.max(0, Math.round((u(b) - u(a)) / 86400000)) : 0;
};
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Turns the Car Changes rows into what Change Car stores: carHistory segments,
// rate_adjustment charges, history entries, and the booking's new current car.
// Returns the total of the price differences (for the charged-vs-collected note).
function applyCarChanges({ booking, changeRows, seq, rental, extRental, errors, warnings }) {
  const T = (v) => text(v);
  const parsed = changeRows.map((c) => ({ c, date: ymd(c["change date"]), time: hm(c["change time"]) }));
  parsed.forEach((p, i) => {
    if (!p.date) errors.push(`Car Change ${i + 1}: Change Date is required`);
    if (!p.time) errors.push(`Car Change ${i + 1}: Change Time is required`);
  });
  if (parsed.some((p) => !p.date || !p.time)) return { total: 0, refunded: 0 };
  parsed.sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`));

  const end = booking.end;
  const hours = (new Date(end) - new Date(booking.start)) / 3600000;
  const isHourly = hours > 0 && hours < 24;
  const units = isHourly ? Math.max(1, Math.ceil(hours)) : Math.max(1, Math.ceil(hours / 24));
  const exactDaily = (rental + extRental) / units;

  let curPlate = booking.plate, curFrom = booking.handoverAt, curRate = Number(booking.rate) || 0;
  let remaining = rental, anyNew = false, total = 0;
  let curOdo = booking.startingMileage ?? null, curFuel = booking.fuelLevel ?? null, curStaffKm = Number(booking.staffToCustomerKm) || 0;
  const segs = [], charges = [], history = [], refunds = [];
  if (!curFrom) { errors.push("A booking with a car change needs a Vehicle Handover (or Pickup) date"); return { total: 0, refunded: 0 }; }

  parsed.forEach(({ c, date, time }, i) => {
    const label = `Car Change ${i + 1}`;
    const swapAt = `${date}T${time}`;
    const oldPlate = T(c["old car registration number"]), newPlate = T(c["new car registration number"]);
    if (!oldPlate || !newPlate) { errors.push(`${label}: Old and New Car Registration Number are required`); return; }
    if (oldPlate !== curPlate) errors.push(`${label}: Old Car "${oldPlate}" is not the car the booking had at that time (${curPlate})`);
    if (newPlate === oldPlate) errors.push(`${label}: the New Car must be different from the Old Car`);
    if (swapAt < curFrom) errors.push(`${label}: Change Date/Time (${swapAt.replace("T", " ")}) is before the car was handed over (${curFrom.replace("T", " ")})`);
    if (swapAt >= end) errors.push(`${label}: Change Date/Time (${swapAt.replace("T", " ")}) must be before the booking's return (${end.replace("T", " ")})`);
    if (booking.actualReturnAt && swapAt > booking.actualReturnAt) errors.push(`${label}: Change Date/Time is after the Actual Return`);

    const oldKm = numOrNull(c["old car return mileage"]), newKm = numOrNull(c["new car starting mileage"]);
    const oldFuel = fuel(c["old car return fuel level"], `${label} Old Car Return Fuel Level`, errors);
    const newFuel = fuel(c["new car fuel level"], `${label} New Car Fuel Level`, errors);
    if (oldKm !== null && curOdo !== null && oldKm < curOdo + curStaffKm) errors.push(`${label}: Old Car Return Mileage (${oldKm}) is less than its mileage at handover (${curOdo + curStaffKm})`);

    const newRate = numOrNull(c["new daily rate"]);
    const rateMode = newRate !== null ? "new" : "same";
    const oldDays = calDays(curFrom, swapAt), newDays = calDays(swapAt, end);
    const perDay = isHourly ? curRate : anyNew ? curRate : exactDaily;
    let share = round2(!isHourly ? Math.min(oldDays * perDay, remaining) : oldDays + newDays > 0 ? (remaining * oldDays) / (oldDays + newDays) : 0);
    const computedAdj = rateMode === "new" ? round2(Math.max((newRate - perDay) * newDays, -remaining)) : 0;
    const given = numOrNull(c["price difference"]);
    const adj = given !== null ? round2(given) : computedAdj;
    if (given !== null && Math.abs(given - computedAdj) > 0.01) {
      warnings.push(`${label}: Price Difference ${given} differs from what Change Car would calculate (${computedAdj}: (new rate ${newRate ?? "—"} − ${round2(perDay)}) × ${newDays} day(s)). The sheet's ${given} is used.`);
    }
    if (!isHourly && remaining + adj < share) share = round2(Math.max(0, remaining - newDays * perDay));

    segs.push({
      swapId: `SW-import-${seq}-${i + 1}`, plate: oldPlate, from: curFrom, to: swapAt,
      startOdo: curOdo, staffKm: curStaffKm, endOdo: oldKm, startFuel: curFuel, endFuel: oldFuel ?? null,
      rate: curRate, days: oldDays, rentalShare: share, rateMode,
      reason: T(c["reason"]) || null, approvedBy: null, depositTopUp: null, depositTopUpMethod: null, depositTopUpReference: null,
      changedBy: "Import", changedAt: new Date().toISOString(),
    });
    if (adj !== 0) {
      charges.push({
        id: `swap-import-${seq}-${i + 1}`, swapId: `SW-import-${seq}-${i + 1}`, type: adj > 0 ? "upgrade" : "downgrade", kind: "rate_adjustment",
        label: `Vehicle change ${adj > 0 ? "upgrade" : "downgrade"} (${oldPlate} to ${newPlate}, ${newDays} day${newDays === 1 ? "" : "s"} at ${round2(newRate ?? perDay)}/day)`,
        amount: adj, taxable: false, origin: "swap", addedAt: swapAt, by: "Import",
      });
    }
    // A negative Price Difference means money was given back at the swap: recorded as a
    // cash refund (a negative payment, like Change Car's refund), so no overpaid balance is left.
    if (adj < 0) {
      refunds.push({ id: `SW-import-${seq}-${i + 1}-refund`, swapId: `SW-import-${seq}-${i + 1}`, amount: adj, method: "Cash", reference: "", addedAt: swapAt, origin: "swap-refund", by: "Import" });
      warnings.push(`${label}: the ${Math.abs(adj)} refund is recorded as paid in Cash on ${date} at ${time} (the sheet has no refund method)`);
    }
    history.push({ id: `h-import-${seq}-swap-${i + 1}`, type: "car_changed", at: swapAt, by: "Import",
      detail: [`${oldPlate} → ${newPlate}`, `${oldDays} day(s) on ${oldPlate}, ${newDays} on ${newPlate}`, rateMode === "new" ? `New car's rate ${newRate}` : "Same rate", adj ? `Price difference ${adj}` : null, T(c["reason"]) ? `Reason: ${T(c["reason"])}` : null].filter(Boolean).join(" · ") });

    total += adj; remaining = round2(remaining - share + adj);
    if (rateMode === "new") { curRate = newRate; anyNew = true; }
    curPlate = newPlate; curFrom = swapAt; curOdo = newKm; curFuel = newFuel ?? null; curStaffKm = 0;
  });

  booking.plate = curPlate;
  booking.currentCarFrom = curFrom;
  booking.carHistory = segs;
  booking.rate = curRate;
  booking.startingMileage = curOdo ?? undefined;
  booking.staffToCustomerKm = 0;
  booking.fuelLevel = curFuel ?? undefined;
  booking.charges = [...booking.charges, ...charges];
  booking.payments = [...(booking.payments || []), ...refunds];
  booking.history = [...(booking.history || []), ...history];
  return { total, refunded: refunds.reduce((a, r) => a + r.amount, 0) };
}

async function analyse(filePath, knownPlates) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path.resolve(filePath));
  const ws = wb.getWorksheet("Bookings");
  if (!ws) throw new Error('Sheet "Bookings" not found');
  const changesBySno = new Map();
  const cc = wb.getWorksheet("Car Changes");
  if (cc) readRows(cc).forEach((r) => {
    const s = r["booking s.no"] ?? r["s.no"];
    if (!isBlank(s)) changesBySno.set(String(s), [...(changesBySno.get(String(s)) || []), r]);
  });
  const mapped = readRows(ws).map((r, i) => mapRow(r, i + 1, changesBySno.get(String(r["s.no"])) || []));
  for (const s of changesBySno.keys()) {
    if (!mapped.some((m) => String(m.sno) === s)) throw new Error(`Car Changes sheet refers to Booking S.No ${s}, which is not in the Bookings sheet`);
  }

  const seen = new Map();
  mapped.forEach((m) => {
    const k = String(m.sno);
    if (seen.has(k)) m.errors.push(`S.No ${k} is used more than once (rows ${seen.get(k)} and ${m.row})`); else seen.set(k, m.row);
    if (knownPlates) [...new Set(m.plates)].filter((p) => p && !knownPlates.has(p)).forEach((p) => m.errors.push(`Vehicle "${p}" is not in the Fleet — add the car first`));
  });
  // The server refuses two bookings on one car at the same time (even old ones).
  mapped.forEach((a, i) => mapped.slice(i + 1).forEach((b) => {
    for (const wa of a.windows) for (const wb2 of b.windows) {
      if (wa.plate === wb2.plate && wa.from < wb2.to && wb2.from < wa.to) {
        const msg = (w) => `Overlaps S.No ${w === wb2 ? b.sno : a.sno} on ${wa.plate} (${w.from.replace("T", " ")} to ${w.to.replace("T", " ")})`;
        a.errors.push(msg(wb2)); b.errors.push(msg(wa));
      }
    }
  }));
  return mapped;
}

function report(mapped, verbose) {
  let ok = true;
  for (const m of mapped) {
    console.log(`--- Row ${m.row} · S.No ${m.sno}: ${m.customer || "(no name)"} / ${m.plate || "(no plate)"} — ${m.note}`);
    if (m.dates) console.log(`  Dates read: ${m.dates}  (day/month/year)`);
    if (m.booking.carHistory) m.booking.carHistory.forEach((sg, k) => console.log(`  Car change ${k + 1}: ${sg.plate} (${sg.from.replace("T", " ")} → ${sg.to.replace("T", " ")}, ${sg.days} day(s), share ${sg.rentalShare}) → next car`));
    if (m.booking.carHistory) console.log(`  Current car: ${m.booking.plate} from ${m.booking.currentCarFrom.replace("T", " ")}`);
    if (verbose) console.log(JSON.stringify(m.booking, null, 2));
    m.warnings.forEach((w) => console.log(`  WARNING: ${w}`));
    m.errors.forEach((e) => { ok = false; console.log(`  ERROR: ${e}`); });
  }
  return ok;
}

async function main() {
  const file = process.argv[2], commit = process.argv.includes("--commit");
  if (!file) { console.error('Usage: node scripts/importOldBookingsV4.js "<file.xlsx>" [--commit] [--json] [--day-first] [--only 1,2]'); process.exit(1); }
  setDayFirst(process.argv.includes("--day-first"));
  if (DAY_FIRST) console.log("--day-first: dates stored by Excel as month/day are being swapped back to day/month.\n");
  const db = require("../src/config/db");
  const bookingModel = require("../src/models/bookingModel");
  const customerModel = require("../src/models/customerModel");
  const { rows: cars } = await db.query("SELECT plate FROM cars");
  const onlyArg = process.argv.indexOf("--only");
  const only = onlyArg > -1 ? new Set(String(process.argv[onlyArg + 1]).split(",").map((x) => x.trim())) : null;
  let mapped = await analyse(file, new Set(cars.map((c) => c.plate)));
  if (only) {
    mapped = mapped.filter((m) => only.has(String(m.sno)));
    if (mapped.length !== only.size) { console.error(`--only: S.No(s) not found in the file: ${[...only].filter((x) => !mapped.some((m) => String(m.sno) === x)).join(", ")}`); process.exit(1); }
  }
  // Each car's time on a booking must not overlap a booking already in the system.
  const existingBookings = await bookingModel.getAll();
  const winsOf = (b) => (b.cancelled ? [] : carWindows({ ...b, end: b.actualReturnAt && b.actualReturnAt < b.end ? b.actualReturnAt : b.end }));
  for (const m of mapped) for (const w of m.windows) for (const ex of existingBookings) for (const ew of winsOf(ex)) {
    if (ew.plate === w.plate && w.from < ew.to && ew.from < w.to) m.errors.push(`${w.plate} (${w.from.replace("T", " ")} to ${w.to.replace("T", " ")}) overlaps existing booking ${ex.id} (${ex.customer || "—"})`);
  }
  console.log(`Read ${mapped.length} booking row(s). Fleet has ${cars.length} car(s).\n`);
  if (!report(mapped, process.argv.includes("--json"))) { console.log("\nErrors found — fix the Excel file and re-run. NOTHING was written."); process.exit(1); }
  if (!commit) { console.log(`\nDry run only — all ${mapped.length} booking(s) look valid. Re-run with --commit to insert them.`); process.exit(0); }

  const { rows: existing } = await db.query("SELECT id FROM bookings");
  let next = Math.max(0, ...existing.map((b) => parseInt(String(b.id).replace(/\D/g, ""), 10) || 0)) + 1;
  for (const m of mapped) {
    m.booking.id = `BK-${String(next++).padStart(3, "0")}`;
    await customerModel.upsert(m.customerRecord);
    const c = await bookingModel.create(m.booking);
    console.log(`Inserted ${c.id} — ${c.customer} / ${c.plate}`);
  }
  console.log(`\nDone — ${mapped.length} booking(s) inserted.`);
}

module.exports = { analyse, mapRow, report, main, setDayFirst };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

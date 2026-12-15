// One-time migration: import historical bookings from the client's filled
// "FleetOpz_Old_Booking_Data_Template_v4" Excel file.
//
//   node scripts/importOldBookingsV4.js "<file.xlsx>"            dry run: prints every booking + every problem, writes nothing
//   node scripts/importOldBookingsV4.js "<file.xlsx>" --commit   inserts, only if the dry run is clean
//   add --json to the dry run to also print each booking exactly as it would be stored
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

function ymd(v) {
  if (isBlank(v)) return null;
  if (v instanceof Date) {
    const y = v.getUTCFullYear(), m = v.getUTCMonth() + 1, d = v.getUTCDate();
    if (y === 1899 && m === 12 && d === 30) return null; // a time-only cell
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

function mapRow(row, seq, carChangeSnos) {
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

  // ── car changes: checked, not imported ──
  if (isBlank(g("was car changed"))) errors.push("Was Car Changed? (Yes/No) is required");
  if (yes(g("was car changed")) || carChangeSnos.has(String(sno))) errors.push("Car changes are not imported by this script — enter this booking's Change Car manually after the import");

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

  // Charged vs collected — a warning only: the client may carry real balances.
  const charged = rental + delivery + collection + driverCharge + other + fuelCharge + fines + ext.reduce((a, e) => a + e.charged, 0);
  const paid = pays.reduce((a, p) => a + p.amount, 0);
  const note = `charged ${charged.toFixed(2)}${vat ? " (before VAT)" : ""} · collected ${paid.toFixed(2)}`;
  if (completed && !vat && Math.abs(charged - paid) > 0.01) warnings.push(`Completed booking is not fully settled: ${note}`);

  return {
    seq, sno, customer, plate, booking, note, warnings, errors, row: row.__row,
    customerRecord: { ic, name: customer, contact: digits, license: licence, customerType },
    span: !cancelled && start && end ? [start, end] : null,
  };
}

async function analyse(filePath, knownPlates) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path.resolve(filePath));
  const ws = wb.getWorksheet("Bookings");
  if (!ws) throw new Error('Sheet "Bookings" not found');
  const carChangeSnos = new Set();
  const cc = wb.getWorksheet("Car Changes");
  if (cc) readRows(cc).forEach((r) => { const s = r["booking s.no"] ?? r["s.no"]; if (!isBlank(s)) carChangeSnos.add(String(s)); });
  const mapped = readRows(ws).map((r, i) => mapRow(r, i + 1, carChangeSnos));

  const seen = new Map();
  mapped.forEach((m) => {
    const k = String(m.sno);
    if (seen.has(k)) m.errors.push(`S.No ${k} is used more than once (rows ${seen.get(k)} and ${m.row})`); else seen.set(k, m.row);
    if (m.plate && knownPlates && !knownPlates.has(m.plate)) m.errors.push(`Vehicle "${m.plate}" is not in the Fleet — add the car first`);
  });
  // The server refuses two bookings on one car at the same time (even old ones).
  mapped.forEach((a, i) => mapped.slice(i + 1).forEach((b) => {
    if (a.plate && a.plate === b.plate && a.span && b.span && a.span[0] < b.span[1] && b.span[0] < a.span[1]) {
      const msg = (o) => `Overlaps S.No ${o.sno} on ${a.plate} (${o.span[0].replace("T", " ")} to ${o.span[1].replace("T", " ")})`;
      a.errors.push(msg(b)); b.errors.push(msg(a));
    }
  }));
  return mapped;
}

function report(mapped, verbose) {
  let ok = true;
  for (const m of mapped) {
    console.log(`--- Row ${m.row} · S.No ${m.sno}: ${m.customer || "(no name)"} / ${m.plate || "(no plate)"} — ${m.note}`);
    if (verbose) console.log(JSON.stringify(m.booking, null, 2));
    m.warnings.forEach((w) => console.log(`  WARNING: ${w}`));
    m.errors.forEach((e) => { ok = false; console.log(`  ERROR: ${e}`); });
  }
  return ok;
}

async function main() {
  const file = process.argv[2], commit = process.argv.includes("--commit");
  if (!file) { console.error('Usage: node scripts/importOldBookingsV4.js "<file.xlsx>" [--commit] [--json]'); process.exit(1); }
  const db = require("../src/config/db");
  const bookingModel = require("../src/models/bookingModel");
  const customerModel = require("../src/models/customerModel");
  const { rows: cars } = await db.query("SELECT plate FROM cars");
  const mapped = await analyse(file, new Set(cars.map((c) => c.plate)));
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

module.exports = { analyse, mapRow, report, main };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

// Generates the downloadable Invoice PDF for a booking, laid out to match
// the reference receipt design (header/logo block, RECEIPT title, Vehicle
// Details, Rental Schedule, Customer Details, Charges table, payment
// footer). Called from Booking.jsx's "🧾 Invoice" button, which is only
// enabled once the vehicle has been marked as returned.
//
// Requires the `jspdf` package: npm install jspdf

import { jsPDF } from "jspdf";
import { INVOICE_LOGO_DATA_URI, INVOICE_LOGO_ASPECT } from "./invoiceLogo";
import { computeMileageSplit } from "./mileage";

// Letterhead shown on every generated Invoice — this is YOUR company's
// details, not read from booking data. Update to match your business before
// shipping; nothing else in this file needs to change.
export const COMPANY_INFO = {
  name: "Demo Fleet Rentals Pte Ltd",
  legalName: "Demo Fleet Rentals Pte. Ltd.",
  addressLines: ["1 Sample Road, #01-01, Singapore 000000"],
  uen: "000000000X",
  email: "demo@example.com",
  phone: "80000000",
  bank: "Sample Bank Current: 000-000000-0",
  paynow: "PayNow UEN: 000000000X",
};

const pad2 = (n) => String(n).padStart(2, "0");

// Rental Schedule dates use DD/MM/YYYY (slashes), matching the reference.
const fmtDateSlash = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso + "T00:00:00");
  if (isNaN(d)) return "—";
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
};

const pad3 = (n) => String(n).padStart(3, "0");

const fmtTime12h = (hhmm) => {
  if (!hhmm) return "—";
  const [h, m] = hhmm.split(":").map(Number);
  const period = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${pad2(m)} ${period}`;
};

// Any stored timestamp → local ["YYYY-MM-DD", "HH:MM"]. handoverAt is saved as
// a UTC ISO string ("…T11:07:00.000Z"), so slicing its text printed UTC time
// (5h30 early in India); parsing through Date shows the local time the app
// shows. Naive "YYYY-MM-DDTHH:MM" values already parse as local — unchanged.
const localParts = (v) => {
  if (!v) return [null, null];
  const d = new Date(v);
  if (isNaN(d)) return String(v).split("T");
  return [`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`, `${pad2(d.getHours())}:${pad2(d.getMinutes())}`];
};

const money = (n) => `SGD ${(Number(n) || 0).toFixed(2)}`;

// Auto Receipt/Reference Number in the shape "20260829001" — the issue date
// (YYYYMMDD) plus a 3-digit sequence that resets to 001 each day. The next
// sequence is derived by scanning the receipt numbers already assigned to
// other bookings for the same day, so numbers stay contiguous and never
// collide. Callers persist the returned value onto the booking so it becomes
// permanent (see ensureReceiptNumber in Booking.jsx) — this must be called
// only when actually issuing a new number, not on every re-render.
export const nextReceiptNumber = (bookings = [], when = new Date()) => {
  const prefix = `${when.getFullYear()}${pad2(when.getMonth() + 1)}${pad2(when.getDate())}`;
  let maxSeq = 0;
  for (const b of bookings) {
    const rn = b && b.receiptNumber;
    if (typeof rn === "string" && rn.length === 11 && rn.startsWith(prefix)) {
      const seq = parseInt(rn.slice(8), 10);
      if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
    }
  }
  return `${prefix}${pad3(maxSeq + 1)}`;
};

export const generateInvoicePdf = (booking, car, inv) => {
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageWidth = 210;
  const pageHeight = 297;
  const marginX = 15;
  const contentWidth = pageWidth - marginX * 2;
  // A4 printable bottom edge. Any row/header that would cross this starts a new
  // page and continues at the top margin, so nothing is clipped off the page.
  const bottomLimit = pageHeight - 14;
  const topY = 16;
  const navy = [15, 23, 42];
  const slate = [71, 85, 105];
  const blue = [37, 99, 235];

  // Draws one bordered row split into the given cells, returns the y just
  // below the row so callers can chain `y = cellRow(...)`.
  const cellRow = (y, cells, height = 7) => {
    // If this row can't fit on the current page, continue on the next one so the
    // Charges table (and its Subtotal/Total rows) is never cut off at the bottom.
    if (y + height > bottomLimit) { doc.addPage(); y = topY; }
    let x = marginX;
    cells.forEach((cell) => {
      doc.setDrawColor(15, 23, 42);
      doc.rect(x, y, cell.w, height);
      doc.setFont("helvetica", cell.bold ? "bold" : "normal");
      doc.setFontSize(cell.size || 9);
      const [r, g, b] = cell.color || navy;
      doc.setTextColor(r, g, b);
      const align = cell.align || "left";
      const tx = align === "center" ? x + cell.w / 2 : x + 3;
      doc.text(String(cell.text ?? ""), tx, y + height / 2 + 1.3, { align, maxWidth: cell.w - 4 });
      x += cell.w;
    });
    return y + height;
  };

  const sectionHeader = (y, title) => {
    // Keep a section title with the row(s) that follow — don't strand it at the
    // very bottom of a page.
    if (y + 16 > bottomLimit) { doc.addPage(); y = topY; }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.setTextColor(...navy);
    doc.text(title, pageWidth / 2, y, { align: "center" });
    return y + 7;
  };

  let y = 16;

  // --- Header: company logo (left) + company address/contact (right) ---
  // The logo is embedded as a base64 PNG (invoiceLogo.js) so this synchronous
  // generator can draw it directly, with no async image loading. It already
  // carries the company name, so no separate name line is printed. Height
  // follows the logo's real aspect ratio to avoid distortion.
  const logoW = 38;
  const logoH = logoW / INVOICE_LOGO_ASPECT;
  doc.addImage(INVOICE_LOGO_DATA_URI, "PNG", marginX, y - 4, logoW, logoH);

  const textX = marginX + logoW + 6;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(...slate);
  let ay = y;

  // First address line is merged with the legal name on one line.
  doc.text(`${COMPANY_INFO.legalName}, ${COMPANY_INFO.addressLines[0]}`, textX, ay);
  ay += 4;

  // Any additional address lines (index 1+) render automatically here.
  COMPANY_INFO.addressLines.slice(1).forEach((line) => {
    doc.text(line, textX, ay);
    ay += 4;
  });

  doc.text(`UEN: ${COMPANY_INFO.uen}`, textX, ay); ay += 4;
  doc.setTextColor(...blue);
  doc.text(`Email: ${COMPANY_INFO.email}`, textX, ay); ay += 4;
  doc.setTextColor(...slate);
  doc.text(`Mobile/Whatsapp: ${COMPANY_INFO.phone}`, textX, ay);

  // Advance past whichever is taller — the logo or the contact block.
  y = Math.max(y - 4 + logoH, ay) + 6;

  // --- RECEIPT title ---
  y = sectionHeader(y, "RECEIPT");
  y += 1;

  // The invoice never shows the generated/downloaded date & time — only the
  // Receipt Number is printed (dates come from the booking lifecycle: the
  // frozen pickup and the actual return recorded at Vehicle Return). The
  // number is the permanent one assigned to the booking; nextReceiptNumber is
  // the last-resort fallback for any legacy booking that never got one.
  const receiptNo = booking.receiptNumber || nextReceiptNumber([], new Date());
  y = cellRow(y, [
    { w: contentWidth * 0.22, text: "Receipt Number", bold: true },
    { w: contentWidth * 0.78, text: receiptNo },
  ]);
  y += 4;

  // --- Vehicle Details ---
  y = sectionHeader(y, "Vehicle Details");
  y += 1;
  y = cellRow(y, [
    { w: contentWidth * 0.4, text: "Vehicle Registration Number", bold: true },
    { w: contentWidth * 0.6, text: booking.plate || "—" },
  ]);
  // Brand and Model together, joined with "&" (e.g. "Toyota & Vios") — not a
  // space, and not split into separate fields. Falls back to whichever one is
  // present if the other is missing, so a partial record never prints a
  // dangling "&".
  const brandModel = [car?.make, car?.model].filter(Boolean).join(" & ") || "—";
  y = cellRow(y, [
    { w: contentWidth * 0.4, text: "Vehicle Brand & Model", bold: true },
    { w: contentWidth * 0.6, text: brandModel },
  ]);
  const startMileage = booking.startingMileage;
  const returnMileage = booking.mileageIn;
  const has = (v) => v !== undefined && v !== null && v !== "";
  // The odometer moved further than the customer drove: staff put km on it
  // delivering the car out and driving it back. Break the three figures out
  // rather than printing one total, so the customer can see that the internal
  // km are accounted for and not being charged to them.
  const split = has(startMileage) && has(returnMileage) ? computeMileageSplit(booking) : null;
  y = cellRow(y, [
    { w: contentWidth * 0.4, text: "Starting Mileage", bold: true },
    { w: contentWidth * 0.6, text: has(startMileage) ? `${startMileage} km` : "—" },
  ]);
  y = cellRow(y, [
    { w: contentWidth * 0.4, text: "Return Mileage", bold: true },
    { w: contentWidth * 0.6, text: has(returnMileage) ? `${returnMileage} km` : "—" },
  ]);
  y = cellRow(y, [
    { w: contentWidth * 0.4, text: "Total KMs", bold: true },
    { w: contentWidth * 0.6, text: split ? `${split.totalKm} km` : "—" },
  ]);
  // A booking that changed car: the plate and mileage above are the car it
  // ended on; list every car it used, each with its own dates and distance.
  const carHistory = Array.isArray(booking.carHistory) ? booking.carHistory : [];
  if (carHistory.length > 0) {
    y += 3;
    y = cellRow(y, [{ w: contentWidth, text: "Vehicle Changes During This Rental", bold: true }]);
    const dt = (v) => { const [d, t] = localParts(v); return v ? `${fmtDateSlash(d)} ${fmtTime12h(t)}` : "—"; };
    carHistory.forEach((s) => {
      const startKm = (Number(s.startOdo) || 0) + (Number(s.staffKm) || 0);
      const driven = has(s.startOdo) && has(s.endOdo) ? ` · ${Math.max(0, Number(s.endOdo) - startKm)} km` : "";
      y = cellRow(y, [
        { w: contentWidth * 0.4, text: s.plate, bold: true },
        { w: contentWidth * 0.6, text: `${dt(s.from)} to ${dt(s.to)}${driven}` },
      ]);
    });
    y = cellRow(y, [
      { w: contentWidth * 0.4, text: `${booking.plate} (final car)`, bold: true },
      { w: contentWidth * 0.6, text: `${dt(booking.currentCarFrom)} to ${dt(booking.actualReturnAt || booking.end)}` },
    ]);
  }
  y += 4;

  // --- Rental Schedule ---
  y = sectionHeader(y, "Rental Schedule");
  y += 1;
  // Pick-up Date & Time reflect the ACTUAL Vehicle Handover (booking.handoverAt,
  // saved when the car is handed over) — not the originally scheduled pickup —
  // same rule the Rental Agreement PDF already uses. Falls back to the frozen
  // original pickup / current pickup / start date-time for a booking that
  // hasn't been handed over yet, so the invoice never shows a blank Pick-up.
  const [startDatePart, startTimePart] = (booking.start || "").split("T");
  const [handoverDatePart, handoverTimePart] = localParts(booking.handoverAt);
  const pickupDateEffective = handoverDatePart || booking.originalPickupDate || booking.pickupDate || startDatePart || "";
  const pickupTimeEffective = (handoverTimePart ? handoverTimePart.slice(0, 5) : null) || booking.originalPickupTime || booking.pickupTime || (startTimePart ? startTimePart.slice(0, 5) : "");

  // Once the vehicle has actually been returned, actualReturnAt ("YYYY-MM-DDTHH:MM")
  // reflects the real return date/time — possibly edited for an early or late
  // return — and takes over the Drop-off column from the originally planned
  // returnDate/returnTime.
  const [actualReturnDatePart, actualReturnTimePart] = localParts(booking.actualReturnAt);
  const dropDate = actualReturnDatePart || booking.returnDate;
  const dropTime = actualReturnTimePart || booking.returnTime;
  const col0 = contentWidth * 0.25, col1 = contentWidth * 0.375, col2 = contentWidth * 0.375;
  y = cellRow(y, [
    { w: col0, text: "" },
    { w: col1, text: "Pick-up Details", bold: true, align: "center" },
    { w: col2, text: "Drop-off Details", bold: true, align: "center" },
  ]);
  y = cellRow(y, [
    { w: col0, text: "Date", bold: true },
    { w: col1, text: fmtDateSlash(pickupDateEffective), align: "center" },
    { w: col2, text: fmtDateSlash(dropDate), align: "center" },
  ]);
  y = cellRow(y, [
    { w: col0, text: "Time", bold: true },
    { w: col1, text: fmtTime12h(pickupTimeEffective), align: "center" },
    { w: col2, text: fmtTime12h(dropTime), align: "center" },
  ]);
  y = cellRow(y, [
    { w: col0, text: "Location", bold: true },
    { w: col1, text: booking.originalPickup || booking.pickup || "—", align: "center" },
    { w: col2, text: booking.drop || "—", align: "center" },
  ]);
  y += 4;

  // --- Customer Details ---
  y = sectionHeader(y, "Customer Details");
  y += 1;
  y = cellRow(y, [
    { w: contentWidth * 0.4, text: "Name", bold: true },
    { w: contentWidth * 0.6, text: booking.customer || "—" },
  ]);
  y = cellRow(y, [
    { w: contentWidth * 0.4, text: "Contact Number", bold: true },
    { w: contentWidth * 0.6, text: booking.contact || "—" },
  ]);
  y = cellRow(y, [
    { w: contentWidth * 0.4, text: "NRIC/Passport", bold: true },
    { w: contentWidth * 0.6, text: booking.passport || booking.ic || "—" },
  ]);
  y += 4;

  // --- Charges ---
  // Original charges (what was signed at booking), an Extension block (if
  // this booking was ever extended), Security Deposit (informational only —
  // never summed into what's owed), then Payments and the final Balance Due.
  // Keeping these as separate, clearly labeled blocks — rather than one flat
  // list — is what stops an extension from reading as if it were merged into
  // the original rental or taxed a second time: it has its own rental line,
  // its own VAT line, and its own total, all sourced from the SAME fields
  // computeBookingInvoice already computed for exactly this purpose.
  y = sectionHeader(y, "Charges");
  y += 1;
  const chargeRows = [
    ["Rental Vehicle Charges for Rental Period", inv.rateCharge],
    ["Delivery Charge", inv.deliveryCharge],
    ["Collection Charge", inv.collectionCharge],
    ["Additional Named Driver", inv.additionalDriverCharge],
    ["Others", inv.otherCharges],
  ];
  // Charges itemized at booking time (origin: "booking") are part of what was
  // signed — they belong here, alongside the 4 fixed fields above, never in
  // the Extension block below.
  (inv.bookingCharges || []).forEach((c) => chargeRows.push([c.label, Number(c.amount) || 0]));

  chargeRows.forEach(([label, amt]) => {
    y = cellRow(y, [
      { w: contentWidth * 0.7, text: label },
      { w: contentWidth * 0.3, text: amt > 0 ? money(amt) : "", align: "center" },
    ]);
  });
  // Subtotal → VAT → Agreement Total, for the ORIGINAL charges only — this is
  // exactly agreementTotal, the figure that's frozen the moment the booking
  // is signed and never changes afterward, extension or not.
  y = cellRow(y, [
    { w: contentWidth * 0.7, text: "Subtotal", bold: true },
    { w: contentWidth * 0.3, text: money(inv.agreementSubtotal), align: "center" },
  ]);
  y = cellRow(y, [
    { w: contentWidth * 0.7, text: `VAT (${inv.vatPct || 0}%)` },
    { w: contentWidth * 0.3, text: money(inv.agreementVatAmount), align: "center" },
  ]);
  y = cellRow(y, [
    { w: contentWidth * 0.7, text: "Agreement Total", bold: true },
    { w: contentWidth * 0.3, text: money(inv.agreementTotal), bold: true, align: "center" },
  ], 8);
  y += 3;

  // --- Extension charges — their own block, only when the booking was
  // actually extended. Each extension charge gets its rental line, its own
  // VAT (never folded into the Agreement's VAT above, never re-taxed inside
  // Total Rental Due below), and its own total — extensionGrandTotal is
  // exactly amount + amount*vatPct%, computed independently of any other
  // charge or credit on the booking (see computeBookingInvoice).
  const extensionCharges = inv.extensionCharges || [];
  if (extensionCharges.length > 0) {
    y = cellRow(y, [{ w: contentWidth, text: "Extension Charges", bold: true }]);
    extensionCharges.forEach((c) => {
      const amt = Number(c.amount) || 0;
      const chargeVat = c.taxable ? amt * ((Number(inv.vatPct) || 0) / 100) : 0;
      // The stored label already carries the day count, e.g.
      // "Extension Rental (2 days)" — reworded to the requested phrasing
      // rather than adding a second, differently-worded line for the same fact.
      const dayMatch = /\((\d+)\s*day/i.exec(c.label || "");
      const rentalLabel = dayMatch
        ? `Extension Rental Charges – ${dayMatch[1]} Day${dayMatch[1] === "1" ? "" : "s"}`
        : (c.label || "Extension Rental Charges");
      y = cellRow(y, [
        { w: contentWidth * 0.7, text: rentalLabel },
        { w: contentWidth * 0.3, text: money(amt), align: "center" },
      ]);
      if (c.taxable) {
        y = cellRow(y, [
          { w: contentWidth * 0.7, text: `Extension VAT (${inv.vatPct || 0}%)` },
          { w: contentWidth * 0.3, text: money(chargeVat), align: "center" },
        ]);
      }
      y = cellRow(y, [
        { w: contentWidth * 0.7, text: "Extension Total", bold: true },
        { w: contentWidth * 0.3, text: money(amt + chargeVat), bold: true, align: "center" },
      ]);
    });
    y += 3;
  }

  // --- Any other post-charges (e.g. a Fuel Charge added at Vehicle Return) —
  // unrelated to an extension: flat rows, plus one VAT line for the taxable
  // ones (when the booking has VAT) so the block adds up to the total below.
  const otherPostCharges = inv.otherPostCharges || [];
  if (otherPostCharges.length > 0) {
    y = cellRow(y, [{ w: contentWidth, text: "Additional Charges", bold: true }]);
    otherPostCharges.forEach((c) => {
      y = cellRow(y, [
        { w: contentWidth * 0.7, text: c.label },
        { w: contentWidth * 0.3, text: money(Number(c.amount) || 0), align: "center" },
      ]);
    });
    const otherVat = otherPostCharges.filter((c) => c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0) * ((Number(inv.vatPct) || 0) / 100);
    if (otherVat !== 0) {
      y = cellRow(y, [
        { w: contentWidth * 0.7, text: `Additional Charges VAT (${inv.vatPct}%)` },
        { w: contentWidth * 0.3, text: money(otherVat), align: "center" },
      ]);
    }
    y += 3;
  }

  // Security Deposit (Refundable) — shown for reference only. It is
  // deliberately NOT added into Total Rental Due or Balance Due below: it's
  // refundable, not a rental charge, and excluding it here is what keeps the
  // amount actually owed from ever being inflated by a deposit that will be
  // returned.
  const deposit = Number(inv.deposit) || 0;
  if (deposit > 0) {
    y = cellRow(y, [
      { w: contentWidth * 0.7, text: "Security Deposit (Refundable)" },
      { w: contentWidth * 0.3, text: money(deposit), align: "center" },
    ]);
    y += 3;
  }

  // Total Rental Due = Agreement Total + every Extension Total + any other
  // post-charges, excluding the deposit — exactly inv.finalInvoiceTotal,
  // unchanged by this update; VAT is never combined a second time to reach
  // it, since agreementVatAmount and each extension's own VAT were already
  // computed independently above and this total is algebraically their sum.
  y = cellRow(y, [
    { w: contentWidth * 0.7, text: "Total Rental Due (excl. Deposit)", bold: true },
    { w: contentWidth * 0.3, text: money(inv.finalInvoiceTotal), bold: true, align: "center" },
  ], 8);
  y += 3;

  // --- Payments received ---
  const payments = inv.payments || [];
  if (payments.length > 0) {
    y = cellRow(y, [{ w: contentWidth, text: "Payments Received", bold: true }]);
    payments.forEach((p) => {
      const when = p.addedAt ? fmtDateSlash(String(p.addedAt).slice(0, 10)) : "—";
      const ref = p.reference ? ` · Ref ${p.reference}` : "";
      y = cellRow(y, [
        { w: contentWidth * 0.7, text: `${when} — ${p.method || "Cash"}${ref}` },
        { w: contentWidth * 0.3, text: money(Number(p.amount) || 0), align: "center" },
      ]);
    });
    y = cellRow(y, [
      { w: contentWidth * 0.7, text: "Total Paid", bold: true },
      { w: contentWidth * 0.3, text: money(inv.totalPaid), bold: true, align: "center" },
    ]);
    y += 3;
  }

  // --- Balance Due — the final outstanding amount, excluding the Security
  // Deposit. This is inv.balanceDue: the pre-extension balance floored at 0
  // on its own, plus every extension's own Grand Total added in full, so a
  // credit that predates an extension can never quietly discount it.
  y = cellRow(y, [
    { w: contentWidth * 0.7, text: "Balance Due", bold: true },
    { w: contentWidth * 0.3, text: money(inv.balanceDue), bold: true, align: "center" },
  ], 8);
  y += 6;

  // --- Payment footer ---
  // Keep the whole footer block together on the page rather than clipping it —
  // but allow it to use the page's lower margin (it's the last, short block) so a
  // one-page invoice isn't pushed onto a second page just for the footer.
  if (y + 12 > pageHeight - 8) { doc.addPage(); y = topY; }
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.setTextColor(...navy);
  doc.text("Make Payment to:", marginX, y);
  y += 5;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(...slate);
  doc.text(COMPANY_INFO.bank, marginX, y);
  doc.text(COMPANY_INFO.paynow, marginX + contentWidth * 0.5, y);

  doc.save(`Invoice_${booking.id || "booking"}.pdf`);
};
import { useState, useRef, useEffect } from "react";
import {
  LayoutDashboard, Car, CalendarCheck, CalendarDays, Users, ClipboardList,
  BookOpen, Briefcase, TrendingUp, ArrowLeftRight,
  UserCog, Bell,
} from "lucide-react";
import { C, TRANSACTION_METHODS, mono, FONT_FAMILY } from "./theme";
import { validatePaymentReference, REFERENCE_LABEL, referencePlaceholder, referenceMaxLength, referenceRequired } from "./paymentReference";
import PaymentRefError from "./PaymentRefError";
import { DATE_MIN, DATE_MAX } from "./validation";
import { Btn, Badge, Modal, Input, Select, StatusTag } from "./components";
import { useFleetData, buildAvailabilityConflictMessage, findCustomerByIC, computeCarAvailabilityTimeline, computeRentalDuration, coeInsuranceIssue } from "./useFleetData";
import { useViewport } from "./useViewport";
import { CONTACT_COUNTRY_CODES, contactDigitsRequired } from "./contactCodes";
import { useAuth } from "./context/AuthContext";
import api from "./services/api";
import { shrinkImage, MAX_UPLOAD_SIZE } from "./shrinkImage";
import AttachmentList, { attachmentRef } from "./Attachments";

import AddCarWizard from "./AddCarWizard";
import { generateRentalAgreementPdf } from "./rentalAgreement";

import Dashboard from "./Dashboard";
import Fleet from "./Fleet";
import CarAvailability from "./CarAvailability";
import Investors from "./Investors";
import Booking, { CHARGE_TYPES, isEditLocked } from "./Booking";
import { computeMileageSplit, MAX_ODOMETER_KM } from "./mileage";
import Customers from "./Customers";
import TodayOperations from "./TodayOperations";
import UserManagement from "./UserManagement";
import PLModule from "./PLModule";
import Ledger from "./Ledger";
import CashFlow from "./CashFlow";
import Alert from "./Alert";
import { totalFleetInvestment, totalInvestorInvestment } from "./InvestmentLimitWarning";

// Shared styling for the New Booking wizard's Step 1 (Customer Details)
// fields. These are plain <input>s rather than the shared <Input> component
// because they need guaranteed native `readOnly`/`disabled` behavior when a
// field is locked after an existing-customer match — <Input>'s prop surface
// isn't available to confirm it forwards those through.
// Extend Booking: days are counted ONE way — the app-wide billing rule
// (computeRentalDuration: pickup → return, rounded UP to whole days) — for the
// original period and the new one alike. Extra days = new days − original
// days, never below 0, so an untouched drop-off is exactly 0 extra days and
// the label, the amount, the Payment step and the saved line always agree.
const billableDays = (from, to) => {
  const { hoursExact } = computeRentalDuration(from, to);
  return hoursExact > 0 ? Math.ceil(hoursExact / 24) : 0;
};
const extensionExtraDays = (baseline, start, end) =>
  baseline && start && end ? Math.max(0, billableDays(start, end) - baseline.origDays) : 0;

const bookingFieldLabelStyle = { fontSize: 11, fontWeight: 600, color: C.textSec, display: "block", marginBottom: 6 };
const bookingFieldInputStyle = (readOnly, hasError) => ({
  width: "100%", padding: "10px 12px", borderRadius: 8,
  border: `1px solid ${hasError ? C.red : C.border}`,
  fontSize: 12.5, fontFamily: "inherit", outline: "none", boxSizing: "border-box",
  background: readOnly ? C.bg : C.surface, color: readOnly ? C.textMuted : C.textPri,
  cursor: readOnly ? "not-allowed" : "text",
});

// Inline validation message shown directly under a field — replaces the old
// alert()-based validation. Every booking-wizard field error renders with
// this same look so Step 1–5 stay visually consistent.
const FieldErr = ({ msg }) =>
  msg ? <div style={{ fontSize: 10.5, color: C.red, marginTop: 5, fontWeight: 600 }}>{msg}</div> : null;

// A person's name: letters (incl. accented), spaces, and the handful of
// punctuation marks real names actually use (O'Brien, Al-Amin, Mary Ann).
// No digits and no other symbols — rejects "43433" and stray special
// characters alike. Used for Customer Name.
const NAME_REGEX = /^[A-Za-zÀ-ɏ][A-Za-zÀ-ɏ .'-]*$/;
const isValidPersonName = (v) => NAME_REGEX.test((v || "").trim());
const NAME_ERROR = "Please enter a valid customer name.";

// Additional Driver Name — deliberately stricter than Customer Name above:
// letters and spaces only, no digits and no punctuation at all (so
// "John Smith" passes but "John123" and "John@Smith" don't).
const DRIVER_NAME_REGEX = /^[A-Za-z]+(?: [A-Za-z]+)*$/;
const isValidDriverName = (v) => DRIVER_NAME_REGEX.test((v || "").trim());
const DRIVER_NAME_ERROR = "Please enter a valid driver name.";

// Additional Driver's Driving License No. — letters and numbers only, no
// spaces and no special characters ("S1234567A" passes; "S123 4567A" and
// "S123@567A" don't).
const DRIVER_LICENSE_ALNUM_RE = /^[A-Za-z0-9]+$/;
const isValidDriverLicenseChars = (v) => DRIVER_LICENSE_ALNUM_RE.test((v || "").trim());
const DRIVER_LICENSE_CHARS_ERROR = "Driving License No. must contain only letters and numbers.";

// Rental/Home Address cap — enforced only in validation (never via a hard
// maxLength on the input), so a long paste is never silently truncated;
// the user sees an error and must shorten it themselves before proceeding.
const ADDRESS_MAX_LENGTH = 200;

// New Booking's message for a coeInsuranceIssue ("COE expired" /
// "Insurance expires 25 Nov").
const coeInsuranceMessage = (issue) => (/expired$/.test(issue)
  ? `Vehicle cannot be booked because its ${issue}.`
  : `Vehicle cannot be booked: its ${issue}, before this rental ends. Choose an earlier return date or another vehicle.`);

// Current date ("YYYY-MM-DD") and time ("HH:MM") on the device's own clock,
// in its own time zone — the default stamp for a deposit/advance collected in
// the booking wizard. Built from the local getters, never toISOString() (UTC),
// which would show the wrong date/time in any zone ahead of or behind UTC.
const pad2 = (n) => String(n).padStart(2, "0");
const nowStamp = () => {
  const d = new Date();
  return {
    date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
  };
};

// Contact / Phone Number country codes + validation helpers now live in the
// shared contactCodes module so the New Booking wizard and the Add / Edit
// Customer form stay identical. (CONTACT_COUNTRY_CODES, contactDigitsRequired,
// etc. are imported at the top of this file.)

const CALENDAR_STATUS_BG = { Available: "#dcfce7", "On Rental": "#ffedd5", "Ending Today": "#ffedd5", Maintenance: "#fef3c7" };
const CALENDAR_STATUS_TEXT = { Available: "#166534", "On Rental": "#9a3412", "Ending Today": "#9a3412", Maintenance: "#92400e" };
const CALENDAR_WEEKDAYS = ["S", "M", "T", "W", "T", "F", "S"];
const toISODate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// Step 1 (Customer Details) option lists for Customer Type and Driving
// Experience — both plain selects, same field style as everything else on
// that step.
const CUSTOMER_TYPES = ["Local", "Foreigner"];

// Age band shown as a read-only indicator next to the Age input on Step 1 —
// Under 24 / 24–59 / 60+. Purely informational for now (e.g. flags a young
// or senior driver for staff attention); it doesn't gate submission or alter
// pricing, since no specific rule for each band was provided.
const getAgeGroup = (age) => {
  const n = Number(age);
  if (age === "" || age === null || age === undefined || isNaN(n)) return "";
  if (n < 24) return "Under 24";
  if (n <= 59) return "24–59";
  return "60+";
};

const HOUR_OPTIONS_12 = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, "0"));
const MINUTE_OPTIONS_60 = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0"));

// "HH:MM" (24h) <-> { hour: "01".."12", minute: "00".."59", ampm } — every
// other consumer of pickupTime/returnTime (combineDateTime, booking.start/end,
// conflict checks, PDF generation) keeps reading/writing the same 24h string;
// only the on-screen control changes to 12-hour AM/PM.
const to12h = (hhmm) => {
  if (!hhmm) return { hour: "12", minute: "00", ampm: "AM" };
  const [hStr, mStr] = hhmm.split(":");
  const h24 = parseInt(hStr, 10) || 0;
  const ampm = h24 >= 12 ? "PM" : "AM";
  let h12 = h24 % 12;
  if (h12 === 0) h12 = 12;
  return { hour: String(h12).padStart(2, "0"), minute: mStr || "00", ampm };
};
const to24h = (hour12, minute, ampm) => {
  let h = parseInt(hour12, 10) % 12;
  if (ampm === "PM") h += 12;
  return `${String(h).padStart(2, "0")}:${minute}`;
};

// 12-hour Pickup/Return Time control — three selects (Hour/Minute/AM-PM) in
// place of the browser's native <input type="time">, whose AM/PM-vs-24h
// display depends on OS/browser locale rather than anything HTML lets us
// force. Same label, same grid cell, same field width as before — only the
// control itself changes.
const TimeInput12h = ({ value, onChange, style, disabled }) => {
  const { hour, minute, ampm } = to12h(value);
  const set = (nextHour, nextMinute, nextAmpm) => onChange(to24h(nextHour, nextMinute, nextAmpm));
  // Tighter horizontal padding + centered text so the selected Hour / Minute /
  // AM-PM stays fully visible in the narrow time cell (the wider text-input
  // padding used to clip the 2-char value behind the native dropdown arrow).
  const cell = {
    ...style, width: "auto", minWidth: 0, padding: "10px 6px",
    textAlign: "center", textAlignLast: "center",
    cursor: disabled ? "not-allowed" : "pointer", ...(disabled ? { opacity: 0.55 } : {}),
  };
  return (
    <div style={{ display: "flex", gap: 6 }}>
      {/* 54px floor so a 2-digit hour/minute never clips behind the arrow. */}
      <select disabled={disabled} value={hour} onChange={(e) => set(e.target.value, minute, ampm)} style={{ ...cell, flex: "1 0 54px" }}>
        {HOUR_OPTIONS_12.map(h => <option key={h} value={h}>{h}</option>)}
      </select>
      <select disabled={disabled} value={minute} onChange={(e) => set(hour, e.target.value, ampm)} style={{ ...cell, flex: "1 0 54px" }}>
        {MINUTE_OPTIONS_60.map(m => <option key={m} value={m}>{m}</option>)}
      </select>
      <select disabled={disabled} value={ampm} onChange={(e) => set(hour, minute, e.target.value)} style={{ ...cell, flex: "0 0 62px" }}>
        <option value="AM">AM</option>
        <option value="PM">PM</option>
      </select>
    </div>
  );
};

// Compact month calendar for the New Booking wizard's Step 2 — one instance
// each for Pickup Date and Return Date (rather than one shared range-select
// calendar), so both show the car's status colors independently. Status per
// day (Available/On Rental/Maintenance) comes from computeCarAvailabilityTimeline
// (useFleetData.js), the same source AvailabilityTimeline's 10-day strip
// uses, just requested over a wider window (120 days) and read into a
// year-month grid instead of a horizontal strip. Status is shown as each
// cell's background color.
// - Pickup calendar: any "Available" day is selectable.
// - Return calendar: takes `minDate` (the chosen pickup date) — days before
//   it are disabled, and every day from minDate through the clicked day must
//   be Available for the click to be accepted (a real bookable range can't
//   cross an On Rental/Maintenance day).
// "2026-08-23" → { day: "23", mon: "Aug'26", weekday: "Sunday" } for the
// (weekday is no longer shown on the cards — it squeezed the time selects)
// MakeMyTrip-style pickup/return summary cards above the calendars.
const formatTravelDate = (iso) => {
  if (!iso) return null;
  const d = new Date(iso + "T00:00:00");
  if (isNaN(d)) return null;
  return {
    day: String(d.getDate()),
    mon: `${d.toLocaleDateString(undefined, { month: "short" })}'${String(d.getFullYear()).slice(2)}`,
    weekday: d.toLocaleDateString(undefined, { weekday: "long" }),
  };
};

// A single MakeMyTrip-style date card: small caption on top, big day + month,
// weekday underneath. Shows a muted placeholder until a date is chosen.
// Compact date + time card: the date area (left) opens the calendar on click,
// while the inline time selects (right) sit in the same row so date and time
// share one line — no separate "Pickup/Return Time" row underneath. The time
// controls stop click propagation so changing the time doesn't toggle the
// calendar. When no onTimeChange is given it renders date-only (legacy use).
const TravelDateCard = ({ caption, iso, active, onClick, timeValue, onTimeChange, timeStyle, locked }) => {
  const f = formatTravelDate(iso);
  return (
    <div style={{ flex: 1, border: `1.5px solid ${active ? C.teal : C.border}`, borderRadius: 12, padding: "10px 14px", background: locked ? C.bg : active ? C.tealFaint : C.surface, minWidth: 0, transition: "border-color 0.12s, background 0.12s", boxShadow: active ? `0 0 0 3px ${C.teal}22` : "none" }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: C.textMuted, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>
        {caption}{locked && <span style={{ marginLeft: 6, fontWeight: 600, color: C.textMuted }}>🔒 Fixed</span>}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <div onClick={locked ? undefined : onClick} role="button" tabIndex={locked ? -1 : 0} title={locked ? "Pickup date is fixed while extending" : undefined} style={{ cursor: locked ? "default" : "pointer", flexShrink: 0 }}>
          {f ? (
            <div style={{ display: "flex", alignItems: "baseline", gap: 5 }}>
              <span style={{ fontSize: 22, fontWeight: 800, color: C.navy, lineHeight: 1 }}>{f.day}</span>
              <span style={{ fontSize: 13, fontWeight: 700, color: C.navy }}>{f.mon}</span>
            </div>
          ) : (
            <div style={{ fontSize: 13, fontWeight: 700, color: C.textMuted }}>{locked ? "— —" : "Select date ▾"}</div>
          )}
        </div>
        {onTimeChange && (
          <div onClick={(e) => e.stopPropagation()} style={{ flex: 1, minWidth: 0 }}>
            <TimeInput12h value={timeValue} onChange={onTimeChange} style={timeStyle} disabled={locked} />
          </div>
        )}
      </div>
    </div>
  );
};

// `allowPast` (default true, the old behavior) — false for a NEW booking:
// days before today are disabled and the month nav can't go back past today.
const SingleDateCalendar = ({ car, bookings, label, selectedDate, minDate, onSelect, onClear, rangeStart, rangeEnd, allowPast = true }) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const initial = selectedDate ? new Date(selectedDate + "T00:00:00")
    : minDate ? new Date(minDate + "T00:00:00")
    : today;
  const [viewYear, setViewYear] = useState(initial.getFullYear());
  const [viewMonth, setViewMonth] = useState(initial.getMonth()); // 0-indexed
  const [dayError, setDayError] = useState("");

  if (!car) return null;

  const timeline = computeCarAvailabilityTimeline(car, bookings, 120);
  const statusByDate = {};
  const availableFromByDate = {};  // date -> "HH:MM" the car frees up on a same-day turnover (a prior booking ends today)
  const availableUntilByDate = {}; // date -> "HH:MM" the car is free until (a different booking's pickup starts today)
  timeline.forEach(({ date, status, availableFrom, availableUntil }) => {
    statusByDate[date] = status;
    if (availableFrom) availableFromByDate[date] = availableFrom;
    if (availableUntil) availableUntilByDate[date] = availableUntil;
  });
  // "13:00" → "1:00 PM", for the turnover "available from"/"available until" hints.
  const fmtTime = (hhmm) => {
    if (!hhmm) return "";
    let [h, m] = hhmm.split(":").map(Number);
    const ap = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${h}:${String(m).padStart(2, "0")} ${ap}`;
  };

  const isPast = (d) => d < today;
  // A car under maintenance is unavailable on every day from today on, however
  // far ahead (the timeline only projects 120 days) — until it is completed.
  const getStatus = (d) => {
    if (isPast(d)) return "Past";
    if (car.status === "Maintenance") return "Maintenance";
    return statusByDate[toISODate(d)] || "Available";
  };
  const isAvailableDay = (d) => !isPast(d) && getStatus(d) === "Available";
  const isBeforeMin = (d) => minDate && toISODate(d) < minDate;

  // Backdated dates are allowed only when allowPast (editing an existing
  // booking); a new booking can't go back before the current month.
  const canGoPrev = allowPast || viewYear > today.getFullYear() || (viewYear === today.getFullYear() && viewMonth > today.getMonth());

  const goPrev = () => {
    if (!canGoPrev) return;
    const m = viewMonth === 0 ? 11 : viewMonth - 1;
    setViewYear(viewMonth === 0 ? viewYear - 1 : viewYear);
    setViewMonth(m);
  };
  const goNext = () => {
    const m = viewMonth === 11 ? 0 : viewMonth + 1;
    setViewYear(viewMonth === 11 ? viewYear + 1 : viewYear);
    setViewMonth(m);
  };
  const goToday = () => {
    setViewYear(today.getFullYear());
    setViewMonth(today.getMonth());
  };

  const firstOfMonth = new Date(viewYear, viewMonth, 1);
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const leadingBlanks = firstOfMonth.getDay(); // 0 = Sunday
  const cells = [...Array(leadingBlanks).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];

  const monthLabel = `${firstOfMonth.toLocaleDateString(undefined, { month: "long" })}, ${viewYear}`;

  const handleDayClick = (day) => {
    const d = new Date(viewYear, viewMonth, day);
    if (isBeforeMin(d)) return;
    if (!allowPast && isPast(d)) return;
    const iso = toISODate(d);

    if (minDate) {
      // Return calendar: every FUTURE day from minDate through iso must be
      // Available. Past days have no forward-availability data (the timeline is
      // projected from today), so they're accepted here and the real overlap
      // guard is the conflict check on Next/Submit.
      let cursor = new Date(minDate + "T00:00:00");
      const end = new Date(iso + "T00:00:00");
      let allAvailable = true;
      while (cursor <= end) {
        if (!isAvailableDay(cursor) && !isPast(cursor)) { allAvailable = false; break; }
        cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1);
      }
      if (!allAvailable) {
        setDayError("That range crosses an unavailable date — pick an earlier return date.");
        return;
      }
    } else if (!isAvailableDay(d) && !isPast(d)) {
      return;
    }
    setDayError("");
    // Pass the day's turnover times so the caller can react: availableFrom
    // (car returns from a prior booking earlier today) is used to default the
    // pickup time forward; availableUntil (a different booking's pickup
    // starts later today) is informational — Next/Submit's checkBookingConflict
    // is what actually enforces it, at full timestamp precision.
    onSelect(iso, availableFromByDate[iso] || null, availableUntilByDate[iso] || null);
  };

  return (
    <div style={{ border: `1px solid ${C.border}`, borderRadius: 14, padding: "10px 14px", marginTop: 4, marginBottom: 4, background: C.surface, boxShadow: "0 2px 10px rgba(15,23,42,0.05)" }}>
      <div style={{ fontSize: 10.5, fontWeight: 700, color: C.textMuted, marginBottom: 6, textTransform: "uppercase", letterSpacing: 0.6 }}>{label}</div>

      {/* Header: month/year + ‹ › chevron nav (MakeMyTrip style) */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
        <button type="button" disabled={!canGoPrev} onClick={goPrev} aria-label="Previous month"
          style={{ width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center", borderRadius: "50%", background: C.bg, border: `1px solid ${C.border}`, cursor: canGoPrev ? "pointer" : "default", opacity: canGoPrev ? 1 : 0.3, fontSize: 15, lineHeight: 1, color: C.navy, fontWeight: 700 }}>‹</button>
        <div style={{ fontSize: 14, fontWeight: 700, color: C.navy }}>{monthLabel}</div>
        <button type="button" onClick={goNext} aria-label="Next month"
          style={{ width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center", borderRadius: "50%", background: C.bg, border: `1px solid ${C.border}`, cursor: "pointer", fontSize: 15, lineHeight: 1, color: C.navy, fontWeight: 700 }}>›</button>
      </div>

      {/* Weekday header */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", marginBottom: 4 }}>
        {CALENDAR_WEEKDAYS.map((w, i) => (
          <div key={i} style={{ textAlign: "center", fontSize: 10, fontWeight: 700, color: C.textMuted, padding: "2px 0" }}>{w}</div>
        ))}
      </div>

      {/* Day grid */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: "2px 0" }}>
        {cells.map((day, i) => {
          if (day === null) return <div key={`b${i}`} />;
          const d = new Date(viewYear, viewMonth, day);
          const iso = toISODate(d);
          const status = getStatus(d);
          const isSelected = iso === selectedDate;
          const isToday = iso === toISODate(today);
          const belowMin = isBeforeMin(d);
          // Endpoints of the chosen pickup→return range (shown in BOTH calendars
          // so the range reads consistently); inRange = the nights strictly
          // between them, shaded as a connected band like MakeMyTrip.
          const isEndpoint = (rangeStart && iso === rangeStart) || (rangeEnd && iso === rangeEnd);
          const inRange = rangeStart && rangeEnd && iso > rangeStart && iso < rangeEnd;
          const isRangeLeft = rangeStart && iso === rangeStart && rangeEnd;
          const isRangeRight = rangeEnd && iso === rangeEnd && rangeStart;
          // Return calendar (minDate set): any day from minDate onward is
          // clickable — handleDayClick validates the whole range. Pickup
          // calendar (no minDate): Available days, plus past days (backdated
          // bookings) whose real overlap is caught by the conflict check.
          // A new booking (allowPast false) can't pick any day before today.
          const clickable = (allowPast || !isPast(d)) && (minDate ? !belowMin : (isAvailableDay(d) || isPast(d)));
          const dimmed = !clickable && !isSelected && !isEndpoint;
          const af = availableFromByDate[iso];  // turnover: car returns from a prior booking this day, free after
          const au = availableUntilByDate[iso]; // turnover: a different booking picks up this day, free until then
          const titleParts = [];
          if (af) titleParts.push(`Available from ${fmtTime(af)} — car returns this day`);
          if (au) titleParts.push(`Available until ${fmtTime(au)} — next pickup this day`);
          // Pill fill: endpoints solid teal; nights in between get a pale band.
          const cellBg = isEndpoint ? C.teal : inRange ? C.tealFaint : status !== "Past" ? CALENDAR_STATUS_BG[status] : "transparent";
          const cellColor = isEndpoint ? "#fff" : status === "Past" ? C.textMuted : CALENDAR_STATUS_TEXT[status];
          // Connect the band to the endpoints by squaring the inner corners.
          const radius = inRange ? 0
            : isRangeLeft ? "18px 0 0 18px"
            : isRangeRight ? "0 18px 18px 0"
            : isEndpoint ? 18 : 9;
          return (
            <div key={iso} style={{ background: inRange || isRangeLeft || isRangeRight ? C.tealFaint : "transparent", padding: "2px 0", display: "flex", justifyContent: "center" }}>
              <button
                type="button"
                disabled={!clickable && !isSelected && !isEndpoint}
                onClick={() => handleDayClick(day)}
                title={titleParts.length ? titleParts.join(" · ") : status}
                style={{
                  position: "relative",
                  width: "100%", height: 28, fontSize: 12.5, borderRadius: radius,
                  border: isToday && !isEndpoint ? `1.5px solid ${C.teal}` : "1.5px solid transparent",
                  fontFamily: "inherit", cursor: clickable ? "pointer" : "default", boxSizing: "border-box",
                  background: cellBg,
                  color: cellColor,
                  fontWeight: isEndpoint ? 700 : 500,
                  opacity: dimmed ? 0.35 : 1,
                  boxShadow: isEndpoint ? "0 2px 6px rgba(41,106,99,0.35)" : "none",
                  transition: "background 0.12s",
                }}
              >
                {day}
                {af && !isEndpoint && <span style={{ position: "absolute", top: 3, right: 3, width: 5, height: 5, borderRadius: "50%", background: C.amber }} />}
                {au && !isEndpoint && <span style={{ position: "absolute", bottom: 3, right: 3, width: 5, height: 5, borderRadius: "50%", background: C.teal }} />}
              </button>
            </div>
          );
        })}
      </div>

      {/* Legend — kept for the availability meaning, condensed */}
      <div style={{ display: "flex", gap: 10, marginTop: 10, flexWrap: "wrap" }}>
        {["Available", "On Rental", ...(car.status === "Maintenance" ? ["Maintenance"] : [])].map(s => (
          <div key={s} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 9, color: C.textSec }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: CALENDAR_STATUS_BG[s], border: `1px solid ${CALENDAR_STATUS_TEXT[s]}22`, display: "inline-block" }} />
            {s}
          </div>
        ))}
        <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 9, color: C.textSec }}>
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: C.amber, display: "inline-block" }} />
          Free after return time
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 9, color: C.textSec }}>
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: C.teal, display: "inline-block" }} />
          Free until next pickup
        </div>
      </div>

      {dayError && <div style={{ fontSize: 10.5, color: C.red, marginTop: 8 }}>{dayError}</div>}

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10, paddingTop: 10, borderTop: `1px solid ${C.border}` }}>
        <div style={{ fontSize: 10.5, color: C.textMuted }}>
          {selectedDate ? (
            <>
              {availableFromByDate[selectedDate] && (
                <span style={{ color: C.amber, fontWeight: 700 }}>Available from {fmtTime(availableFromByDate[selectedDate])}</span>
              )}
              {availableUntilByDate[selectedDate] && (
                <span style={{ color: C.teal, fontWeight: 700 }}>{availableFromByDate[selectedDate] ? " · " : ""}Available until {fmtTime(availableUntilByDate[selectedDate])}</span>
              )}
              {!availableFromByDate[selectedDate] && !availableUntilByDate[selectedDate] && (
                <span>Selected: <strong style={{ color: C.navy }}>{selectedDate}</strong></span>
              )}
            </>
          ) : "No date selected"}
        </div>
        <div style={{ display: "flex", gap: 12 }}>
          <button type="button" onClick={() => { onClear(); setDayError(""); }}
            style={{ background: "none", border: "none", cursor: "pointer", fontSize: 11, fontWeight: 600, color: C.teal, padding: 0 }}>Clear</button>
          <button type="button" onClick={goToday}
            style={{ background: "none", border: "none", cursor: "pointer", fontSize: 11, fontWeight: 600, color: C.teal, padding: 0 }}>Today</button>
        </div>
      </div>
    </div>
  );
};

export default function FleetOpzApp() {
  const [active, setActive] = useState("dashboard");
  // Optional deep-link target tab for the P&L page (e.g. Dashboard → Vehicle
  // Performance opens the Utilization tab). Reset to "fleet" once consumed.
  const [plInitialView, setPlInitialView] = useState("fleet");
  // Which Level 1 tab the consolidated P&L module opens on — a plain sidebar
  // click defaults to Earnings; a Dashboard quick-link into "earnings" or
  // "expenses" (now folded into this one module) opens straight to that tab.
  const [plModuleInitialTab, setPlModuleInitialTab] = useState("earnings");
  // Dashboard Quick Actions that open a form/modal directly on arrival,
  // instead of just switching pages — one-shot flags, reset back to false
  // once each destination page has actually opened its form.
  const [fleetOpenAddOnEntry, setFleetOpenAddOnEntry] = useState(false);
  const [customerOpenAddOnEntry, setCustomerOpenAddOnEntry] = useState(false);
  const [expenseOpenAddOnEntry, setExpenseOpenAddOnEntry] = useState(false);
  const { isMobile } = useViewport();
  const [drawerOpen, setDrawerOpen] = useState(false); // mobile sidebar drawer
  const [showNewBooking, setShowNewBooking] = useState(false);
  const [showNewFleet, setShowNewFleet] = useState(false);
  // Set to the booking's id while the New Booking wizard is reused to edit
  // an existing booking (opened via Booking.jsx's Edit button) — null means
  // the wizard is in normal create mode. Read throughout the wizard to swap
  // labels/behavior (title, submit label, skip the Payment step, update
  // instead of create on submit) without forking into a second component.
  const [editingBookingId, setEditingBookingId] = useState(null);
  // Extend mode is the same edit flow, but opened straight on the dates step with
  // a banner making clear the already-collected deposit is NOT charged again.
  const [extendMode, setExtendMode] = useState(false);
  // An Active booking (car out with the customer) is edited for Customer Details
  // only. Set when the editor opens; Extend keeps its own full wizard.
  const [activeEditOpen, setActiveEditOpen] = useState(false);
  const customerOnlyEdit = activeEditOpen && !extendMode;
  // Baseline captured when Extend opens, so the rental can auto-reprice as
  // New Rental = Original Rental + (extra days × daily rate) — preserving the
  // originally agreed price and adding only the extension at the daily rate.
  const [extendBaseline, setExtendBaseline] = useState(null);
  // In-app replacement for window.alert() on the few New/Edit/Extend Booking
  // submit-time checks that don't map to one on-screen field (car no longer
  // exists, a date conflict, a missing Transaction ID/deposit date-time) — a
  // dialog styled like the rest of the app, not the browser's own
  // "<site> says" chrome. Most field errors already render inline via
  // FieldErr; this covers only the handful that can't.
  const [wizardNotice, setWizardNotice] = useState("");
  // Set to a booking id right after Create Booking succeeds, so the
  // Bookings screen auto-opens that booking's Detail view (Overview tab).
  // Booking.jsx consumes it once and calls back to clear it — see
  // onDetailBookingIdHandled below — so it never re-triggers.
  const [detailBookingId, setDetailBookingId] = useState(null);
  // Same "consume once" pattern, for the Alerts page's deep links into Fleet:
  // "Renew Now" (COE) opens Edit Vehicle since renewing IS an edit; "View
  // Vehicle" (maintenance) opens the read-only details.
  const [renewPlate, setRenewPlate] = useState(null);
  const [viewVehiclePlate, setViewVehiclePlate] = useState(null);

  // Real auth: the logged-in user comes from AuthContext (JWT-backed). Role
  // gates (like who can see Restricted Driving Licenses) read currentUserRole,
  // which we map from the backend role ("admin"/"staff") to the label the UI
  // already uses ("Admin"/"Staff"/"Investor"). An investor never reaches this
  // component — main.jsx routes them to InvestorPortal — but the map stays
  // exhaustive so a new role can never silently land on Staff.
  const { user, logout } = useAuth();
  const ROLE_LABELS = { admin: "Admin", investor: "Investor", staff: "Staff" };
  const currentUserRole = ROLE_LABELS[String(user?.role).toLowerCase()] || "Staff";
  // Attribution for the per-booking audit log — the real logged-in user.
  const actorName = `${user?.name || user?.username || "System"} (${currentUserRole})`;
  const auditEntry = (type, detail) => ({ id: `h-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, type, at: new Date().toISOString(), by: actorName, detail });

  // Initialize fleet data management hook
  const fleetData = useFleetData();

  // ── ROLE & PERMISSION ENFORCEMENT ─────────────────────────────────────────
  // Single source of truth for "can this role do X on module Y" — reads the
  // same rolePermissions grid User Management → Role & Permission edits, so a
  // toggle there takes effect here on the very next render (no separate
  // fetch/cache to go stale). Used below to filter the sidebar, block page
  // access, and guard every Create/Edit/Delete action, so a permission change
  // applies everywhere at once instead of each surface needing its own check.
  // Defaults OPEN while rolePermissions hasn't loaded yet (null) — the very
  // first render, before the initial fetch resolves — rather than flashing
  // every module as denied for an instant.
  const can = (moduleName, action = "view") => {
    const rp = fleetData.rolePermissions;
    if (!rp) return true;
    return !!rp[currentUserRole]?.[moduleName]?.[action];
  };

  // A sidebar item/page can be reached if ANY permission that gates it is
  // granted — some pages bundle more than one Role & Permission row: Ledger
  // hosts the Deposit Refunds sub-tab, P&L hosts the Earnings/Expenses
  // sub-tabs. "usermgmt"/"alerts" are deliberately outside the
  // permission grid (see UserManagement.jsx) and stay unconditionally visible.
  const NAV_VIEW_CHECK = {
    dashboard: () => can("Dashboard"),
    fleet: () => can("Fleet"),
    "car-availability": () => can("Car Availability"),
    bookings: () => can("Bookings"),
    customers: () => can("Customers"),
    "today-ops": () => can("Today's Operations"),
    ledger: () => can("Ledger") || can("Deposit Refunds"),
    investors: () => can("Investors"),
    pl: () => can("P&L") || can("Earnings") || can("Expenses"),
    "cash-flow": () => can("Cash Flow"),
  };
  const canViewNav = (id) => (NAV_VIEW_CHECK[id] ? NAV_VIEW_CHECK[id]() : true);

  // Wraps a mutation so it only runs when the current role actually has that
  // permission — the real enforcement point for Create/Edit/Delete, since it
  // sits under every button that can trigger the action (including ones
  // reached from more than one screen, e.g. Fleet's onUpdateCar is also used
  // from Ledger/Cash Flow). The backend enforces the same rule independently
  // (see backend/src/middleware/permission.js) — this is what gives the user
  // an immediate, friendly message instead of a failed network request.
  const guarded = (moduleName, action, fn) => (...args) => {
    if (!can(moduleName, action)) {
      alert(`Your role does not have ${action} access to ${moduleName}.`);
      return undefined;
    }
    return fn(...args);
  };
  const gAddFleet = guarded("Fleet", "create", fleetData.addFleet);
  // Fleet ↔ Investor investment cross-check (warning only). The investor
  // total is null for a role without Investors access — its data can't load,
  // so there is nothing to compare against.
  const fleetInvestmentTotal = totalFleetInvestment(fleetData.fleet);
  const investorInvestmentTotal = can("Investors")
    ? totalInvestorInvestment(fleetData.investorsWithTx.flatMap((i) => i.transactions))
    : null;
  const gUpdateFleet = guarded("Fleet", "edit", fleetData.updateFleet);
  const gDeleteFleet = guarded("Fleet", "delete", fleetData.deleteFleet);
  const gAddBooking = guarded("Bookings", "create", fleetData.addBooking);
  const gUpdateBooking = guarded("Bookings", "edit", fleetData.updateBooking);
  const gHandoverBooking = guarded("Bookings", "edit", fleetData.handoverBooking);
  const gDeleteBooking = guarded("Bookings", "delete", fleetData.deleteBooking);
  const gSaveCustomer = guarded("Customers", "create", fleetData.saveCustomer);
  const gUpdateCustomer = guarded("Customers", "edit", fleetData.updateCustomer);
  const gDeleteCustomer = guarded("Customers", "delete", fleetData.deleteCustomer);
  // Recording an expense is gated by the "Expenses" permission regardless of
  // which screen triggers it (Fleet's vehicle expense form, Today's
  // Operations) — matches backend/src/routes/expenseRoutes.js, which guards
  // POST /api/expenses the same way no matter the caller.
  const gAddExpense = guarded("Expenses", "create", fleetData.addExpense);
  const gUpdateExpense = guarded("Expenses", "edit", fleetData.updateExpense);
  const gDeleteExpense = guarded("Expenses", "delete", fleetData.deleteExpense);
  const gAddEarning = guarded("Earnings", "create", fleetData.addEarning);
  const gUpdateEarning = guarded("Earnings", "edit", fleetData.updateEarning);
  const gDeleteEarning = guarded("Earnings", "delete", fleetData.deleteEarning);
  const gCreateInvestor = guarded("Investors", "create", fleetData.createInvestor);
  const gUpdateInvestor = guarded("Investors", "edit", fleetData.updateInvestor);
  const gDeleteInvestor = guarded("Investors", "delete", fleetData.deleteInvestor);

  // Driving-license blocklist now lives in the backend (persisted), served
  // through useFleetData like every other entity. Booking creation reads it to
  // block restricted licenses; Customers (admin) manages it.
  const { restrictedLicenses, addRestrictedLicense, updateRestrictedLicense, deleteRestrictedLicense } = fleetData;

  // Bookings fed into the New/Edit Booking wizard's availability calendars —
  // excludes the booking currently being edited (if any), so re-opening a
  // booking for edits doesn't show its own already-booked dates as
  // unavailable/conflicting with itself. Real conflicts against every OTHER
  // booking still show normally.
  const calendarBookings = editingBookingId
    ? fleetData.bookings.filter(b => b.id !== editingBookingId)
    : fleetData.bookings;

  const [newBookingData, setNewBookingData] = useState({
    plate: "",
    customer: "",
    ic: "",
    contact: "",
    // Dial code for the main Customer Contact Number only (Step 1). `contact`
    // holds just the local digits; the required digit count is looked up
    // dynamically from CONTACT_COUNTRY_CODES based on this value.
    contactCountryCode: "+65",
    passport: "",
    address: "",
    // Step 1 additions: Customer Type, Age, Driving Experience. Age drives
    // no other logic yet (see the Age input's own comment) — it's just
    // captured on the booking, same as everything else on this step.
    customerType: "Local",
    age: "",
    drivingExperience: "",
    // start/end stay as combined "YYYY-MM-DDTHH:MM" strings — every existing
    // consumer (submit validation, conflict check, availability timeline,
    // PDF generation) reads these, so Step 2 shows separate Date/Time inputs
    // per the Rental Period design but keeps writing into these same two
    // fields underneath rather than forking the data model.
    start: "",
    end: "",
    pickupDate: "",
    pickupTime: "",
    returnDate: "",
    returnTime: "",
    pickup: "",
    drop: "",
    rate: "",
    // Total Rental Amount — the editable, authoritative rental charge (Pricing &
    // Charges). Blank = use the suggested total (rate × units). See derived vars.
    rentalAmount: "",
    deductible: "",
    vatRate: "",
    // New Pricing Details charge fields — separate optional line items beyond
    // the base daily rate. deductible (Security Deposit) stays a distinct
    // field: it's refundable, not a rental charge, so it's intentionally
    // excluded from the subtotal/VAT/total math below.
    deliveryCharge: "",
    collectionCharge: "",
    // Additional Driver Charge — a plain fixed field, same shape as Delivery/
    // Collection/Other Charges. Only shown once at least one Additional
    // Driver has been added (see Step 3 below), so adding a driver is what
    // surfaces this field for staff to fill in.
    additionalDriverCharge: "",
    otherCharges: "",
    // Kept only for backward compatibility with bookings that already carry
    // itemized charges from before this field existed — there's no UI in
    // this wizard to add to it anymore. computeBookingInvoice (Booking.jsx)
    // still reads it, e.g. when editing an older booking.
    charges: [],
    additionalDrivers: [], // [{ id, name, license, licenseExpiry, contact }] — optional
    license: "",
    licenseExpiry: "",
    attachments: [],    // [{ name, type, size, url }, ...] — one or more files, already uploaded to object storage
    comments: "",
    // Payment (Step 4) fields — collected at booking time, separate from the
    // pricing breakdown computed in Step 3. amountCollected defaults to "0"
    // (nothing paid yet) rather than the full total, since staff enter what
    // was actually handed over right now.
    amountCollected: "0",
    paymentMethod: "Cash",
    referenceCode: "",
    // Payment Date/Time for the Advance — defaults to right now
    // (still fully editable) so this money's place in Payment History is
    // accurate even if entered/backdated later.
    amountCollectedDate: nowStamp().date,
    amountCollectedTime: nowStamp().time,
    // Security Deposit collection (Step 4) — in the deposit-first flow the
    // refundable deposit is what's collected to confirm a booking (the rental
    // amount is collected later, at Vehicle Handover on the pickup day).
    // Defaults to "received now"; unticking marks it pending so a booking can
    // still be confirmed without it. These are collection metadata only — the
    // deposit figure itself stays on `deductible`.
    depositCollected: true,
    // Amount of the deposit actually taken now — blank means "the full deposit"
    // (the common case). A smaller number records a partial deposit (e.g. 100 of
    // 200 agreed); the remainder shows as still owed in the Grand Total math.
    depositPaid: "",
    depositCollectedMethod: "Cash",
    depositReference: "",
    depositCollectedDate: nowStamp().date,
    depositCollectedTime: nowStamp().time,
    // Vehicle Handover fields — captured from Step 5 (Review) while editing
    // an existing booking, not at creation time. startingMileage/fuelLevel
    // are auto-filled (see openEditBookingModal) from the same car's most
    // recent completed booking's Mileage In/Fuel In, but stay editable.
    startingMileage: "",
    // Km staff drives delivering the car to the customer — company/internal
    // mileage, captured at handover next to the starting reading.
    staffToCustomerKm: "",
    fuelLevel: "",
    vehicleCondition: "",
    // Vehicle Return fields — only used when creating a backdated booking whose
    // rental period has already ended, to record it as a completed rental.
    mileageIn: "",
    customerReturnMileage: "",
    fuelIn: "Full",
  });
  const [attachmentError, setAttachmentError] = useState("");
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  // Bumped each time the booking form is closed. An upload remembers the number
  // it started under, so a file that finishes after its form was closed is never
  // added to the next booking's form.
  const uploadSessionRef = useRef(0);
  // Inline error for the Contact Number field (Step 1) only — deliberately
  // never surfaced via alert() or in the Review & Confirm step, so the
  // indication always stays right next to the field that's actually wrong.
  const [contactError, setContactError] = useState("");

  // All other booking-wizard field errors, keyed by field name, across every
  // step (1–5). Populated by the validateStepN() functions below on Next /
  // Submit and rendered inline via <FieldErr msg={fieldErrors.xyz} />. Kept as
  // one flat object (rather than per-step state) so handleNewBookingSubmit
  // can validate every step in one pass and jump straight to the first step
  // that still has a problem.
  const [fieldErrors, setFieldErrors] = useState({});
  const clearFieldError = (key) => {
    setFieldErrors(prev => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  // The New Booking modal is now a 2-step wizard: Step 1 is Customer Details
  // (IC-driven auto-fill), Step 2 is Booking Details (unchanged submit logic,
  // reorganized fields). Reset to 1 whenever the modal is opened or closed
  // so it never reopens mid-wizard.
  const [bookingStep, setBookingStep] = useState(1);
  // Which Rental Period calendar popover is open ("pickup" | "return" | null).
  // The calendars are shown as dropdowns under the summary cards so the wizard
  // doesn't need to scroll; opened by clicking a card, closed on select/outside.
  const [openCalendar, setOpenCalendar] = useState(null);
  // Close the open date popover when clicking anywhere outside the cards/popover.
  const calendarWrapRef = useRef(null);
  // True once the user has manually edited the Total Rental Amount — until then
  // the field is auto-kept equal to the suggested total (pre-filled, not a
  // placeholder). Reset when starting a new booking; set when editing an existing
  // one so its saved amount isn't overwritten.
  const rentalPrefillEditedRef = useRef(false);
  // Set once staff change a Payment step Date/Time by hand (e.g. backdating),
  // so refreshPaymentStamps below stops overwriting it. Reset per new booking.
  const paymentStampEditedRef = useRef({ deposit: false, advance: false });
  useEffect(() => {
    if (!openCalendar) return;
    const onDown = (e) => {
      if (calendarWrapRef.current && !calendarWrapRef.current.contains(e.target)) setOpenCalendar(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openCalendar]);
  const BOOKING_STEP_COUNT = 5;
  const BOOKING_STEP_LABELS = ["Customer Details", "Booking Details", "Pricing & Charges", "Payment", "Review & Confirm"];

  // Combines a separate date + time pair into the single "YYYY-MM-DDTHH:MM"
  // string start/end already use everywhere else. Defaults the time to
  // midnight if only a date has been picked so far, rather than leaving a
  // half-built value that new Date(...) would choke on downstream.
  const combineDateTime = (date, time) => (date ? `${date}T${time || "00:00"}` : "");

  // Result of the last IC lookup against booking history — null means "no
  // match found yet" (either the IC is incomplete, or this really is a new
  // customer). Drives the "existing customer" banner and decides whether the
  // new-customer license fields need to be filled in from scratch.
  const [matchedCustomer, setMatchedCustomer] = useState(null);

  // IC Number typing — just normalizes the value as the user types (existing
  // behavior). The lookup itself is deliberately NOT run on every keystroke;
  // see handleICBlur. Capped at 15 chars rather than 9 so a full 15-digit
  // Emirates ID (784-YYYY-NNNNNNN-N) can actually be entered — the old
  // 9-char cap silently truncated Emirates IDs before they could ever match
  // isValidEmiratesIdOrPassport's 15-digit check.
  // Older customer/booking records store the contact number as a single
  // "65XXXXXXXX"-style string (no separate dial code). When auto-filling
  // from one of those, split off the Singapore "65" prefix if present so
  // the new dropdown + local-digits split still shows something sane;
  // otherwise fall back to Singapore with the raw digits as typed.
  const splitLegacyContact = (raw) => {
    const digits = (raw || "").replace(/\D/g, "");
    // Strip a leading "65" country code when what's left is a full 8-digit
    // Singapore number (stored as "65XXXXXXXX" = 10 digits).
    if (digits.length === 10 && digits.startsWith("65")) {
      return { contactCountryCode: "+65", contact: digits.slice(2) };
    }
    return { contactCountryCode: "+65", contact: digits };
  };

  const handleICInputChange = (e) => {
    let v = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (v.length > 15) v = v.slice(0, 15);
    // IC Number and Driving License Number are the same value for a Local
    // (Singapore) customer, so mirror the IC into the license field as it's
    // typed — but only while the license is still empty or tracking the IC. A
    // license typed separately (e.g. a Foreigner's foreign licence) is kept.
    clearFieldError("license");
    setNewBookingData(prev => {
      const tracking = !prev.license || normalizeLicense(prev.license) === normalizeLicense(prev.ic);
      return { ...prev, ic: v, ...(tracking ? { license: v } : {}) };
    });
  };

  // IC Number → check booking history for an existing customer once the
  // staff member finishes typing it (on blur), not on every keystroke.
  //   - Match found: auto-fill customer/contact/passport/license/expiry/
  //     address from the most recent booking with that IC, and lock every
  //     field except Customer Name (which stays editable in case the name
  //     needs correcting) so the rest can't be accidentally overwritten.
  //   - No match: unlock the fields for manual entry. If a previous match
  //     had locked them (e.g. the IC was just corrected to a different,
  //     unmatched number), clear the stale auto-filled values rather than
  //     leaving the last customer's details sitting in an unlocked field.
  const handleICBlur = () => {
    // Primary source is the real customers table (master records). Booking
    // history is a fallback for fields the customers table doesn't store
    // (passport, licenseExpiry).
    const normIC = (v) => (v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const key = normIC(newBookingData.ic);
    const cust = key ? (fleetData.customers || []).find(c => normIC(c.ic) === key) : null;
    const bookingMatch = findCustomerByIC(fleetData.bookings, newBookingData.ic);
    const match = cust || bookingMatch;
    setMatchedCustomer(match || null);
    setNewBookingData(prev => {
      if (match) {
        return {
          ...prev,
          customer: prev.customer || cust?.name || bookingMatch?.customer || "",
          ...splitLegacyContact(cust?.contact ?? bookingMatch?.contact ?? ""),
          passport: bookingMatch?.passport ?? prev.passport ?? "",
          // Fall back to the IC when the matched record has no stored license —
          // they're the same number (see handleICInputChange).
          license: cust?.license ?? bookingMatch?.license ?? prev.ic ?? "",
          licenseExpiry: bookingMatch?.licenseExpiry ?? prev.licenseExpiry ?? "",
          address: cust?.address ?? bookingMatch?.address ?? "",
          customerType: cust?.customerType ?? prev.customerType,
          age: cust?.age ?? prev.age ?? "",
          drivingExperience: cust?.drivingExperience ?? prev.drivingExperience ?? "",
        };
      }
      if (matchedCustomer) {
        // Clearing a stale match, but keep license mirrored to the current IC
        // (they're the same number) rather than blanking it.
        return { ...prev, contact: "", contactCountryCode: "+65", passport: "", license: prev.ic || "", licenseExpiry: "", address: "", customerType: "Local", age: "", drivingExperience: "" };
      }
      return prev;
    });
  };

  // Currency for the New Booking wizard's pricing step is SGD.
  const formatSGD = (n) => `SGD ${Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // ── Per-step validators ────────────────────────────────────────────────
  // Every alert() that used to fire on Next/Submit now runs through one of
  // these instead. Each returns a { fieldKey: message } object — empty means
  // the step is clean. handleBookingStepNNext calls its own step's validator
  // and blocks on any result; handleNewBookingSubmit calls all five in one
  // pass so a problem left behind on an earlier step is caught (and shown
  // exactly where it lives) even if the user jumped straight to Review.
  // Strips ALL whitespace (leading, trailing, and internal) before comparing
  // against the Restricted Licences list — "ABC 123" and "ABC123" must match
  // the same restricted entry, not slip past it as two different strings.
  // Hyphens, dots and other separators are stripped too, so a restricted entry
  // saved as "S1234567-A" still matches the IC field (which only keeps A-Z/0-9).
  const normalizeLicense = (v) => (v || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();

  const findRestrictedLicense = (v) => {
    const key = normalizeLicense(v);
    return key ? restrictedLicenses.find(r => normalizeLicense(r.licenseNumber) === key) : undefined;
  };
  const RESTRICTED_LICENSE_ERROR = "This driving license has an active criminal case. Booking cannot be created.";
  // Step 1's IC Number format message — also used for an Additional Driver's
  // Driving License No., which follows the same IC rule.
  const IC_FORMAT_ERROR = "Enter a valid Emirates ID (15 digits, e.g. 784-1990-1234567-1) or a passport number (6-9 characters)";
  const RESTRICTED_IC_ERROR = "This IC number is on the Restricted Licences list (active criminal case). Booking cannot be created.";

  // Singapore rule: a Singapore driving licence number IS the holder's NRIC/FIN,
  // so for a Local customer the two must be the same number. Foreigners usually
  // drive on a foreign licence or international permit, whose number differs
  // from their passport/FIN, so they are not held to this.
  // When editing or extending, an existing booking whose IC, licence and
  // Customer Type are all unchanged is left alone, so older records stay editable.
  const LOCAL_LICENSE_MISMATCH_ERROR = "For a Local customer, the Driving License Number must be the same as the IC Number (a Singapore licence number is the NRIC/FIN).";
  const localLicenseMismatch = () => {
    if (newBookingData.customerType !== "Local") return false;
    const ic = normalizeLicense(newBookingData.ic);
    const lic = normalizeLicense(newBookingData.license);
    if (!ic || !lic || ic === lic) return false;
    const original = editingBookingId ? fleetData.bookings.find(b => b.id === editingBookingId) : null;
    if (original
      && normalizeLicense(original.ic) === ic
      && normalizeLicense(original.license) === lic
      && (original.customerType || "Local") === newBookingData.customerType) return false;
    return true;
  };

  const validateStep1 = () => {
    const errors = {};
    if (!newBookingData.customer.trim()) errors.customer = "Customer Name is required";
    else if (!isValidPersonName(newBookingData.customer)) errors.customer = NAME_ERROR;
    if (!isValidEmiratesIdOrPassport(newBookingData.ic)) {
      errors.ic = IC_FORMAT_ERROR;
    } else if (findRestrictedLicense(newBookingData.ic)) {
      // A restricted number must be caught whichever field it is typed into.
      errors.ic = RESTRICTED_IC_ERROR;
    }
    {
      const requiredDigits = contactDigitsRequired(newBookingData.contactCountryCode);
      if (newBookingData.contact.length !== requiredDigits) {
        errors.contact = `Contact number must be exactly ${requiredDigits} digits`;
      }
    }
    if (!newBookingData.license.trim()) {
      errors.license = "Driving License Number is required";
    } else if (!isValidEmiratesIdOrPassport(newBookingData.license)) {
      // Driving License Number is the same value as the IC, so it's valid
      // whenever the IC is (Emirates ID / passport format) — not the stricter
      // Singapore driving-licence pattern, which would reject valid IC numbers.
      errors.license = "Enter a valid Driving License Number (same as the IC Number)";
    } else if (findRestrictedLicense(newBookingData.license)) {
      errors.license = RESTRICTED_LICENSE_ERROR;
    } else if (localLicenseMismatch()) {
      errors.license = LOCAL_LICENSE_MISMATCH_ERROR;
    }
    // Age is mandatory and must be a realistic adult driver age: 18-100
    // inclusive. The upper bound also catches an excessively long typed
    // value (e.g. "9999") without a separate length check, since anything
    // past 100 already fails this range.
    if (String(newBookingData.age).trim() === "") {
      errors.age = "Age is required";
    } else if (!/^\d+$/.test(String(newBookingData.age).trim()) || Number(newBookingData.age) < 18 || Number(newBookingData.age) > 100) {
      errors.age = "Please enter a valid age between 18 and 100.";
    }
    // Driving Experience (years) is mandatory, non-negative, and must be
    // logically possible for the entered age — Singapore's minimum driving
    // age is 18, so experience can never exceed age - 18 (e.g. a 20-year-old
    // can't have 5 years of driving experience). Only checked once age
    // itself is valid, so the two errors never contradict each other.
    if (String(newBookingData.drivingExperience).trim() === "") {
      errors.drivingExperience = "Driving Experience is required";
    } else if (isNaN(Number(newBookingData.drivingExperience)) || Number(newBookingData.drivingExperience) < 0) {
      errors.drivingExperience = "Enter valid years of driving experience";
    } else if (!errors.age) {
      const maxPossibleExperience = Number(newBookingData.age) - 18;
      if (Number(newBookingData.drivingExperience) > maxPossibleExperience) {
        errors.drivingExperience = `Driving Experience can't exceed ${maxPossibleExperience} year${maxPossibleExperience === 1 ? "" : "s"} for age ${newBookingData.age} (minimum driving age is 18).`;
      }
    }
    // Rental/Home Address is optional, but capped at 200 characters — enforced
    // here (not via a maxLength on the input) so a long paste is never
    // silently truncated; the user sees this error and must shorten it.
    if (newBookingData.address.length > ADDRESS_MAX_LENGTH) {
      errors.address = `Address must be ${ADDRESS_MAX_LENGTH} characters or fewer (currently ${newBookingData.address.length}).`;
    }
    // (Additional Drivers are entered on Step 2, so they are validated there —
    // see validateAdditionalDrivers, called from validateStep2.)
    return errors;
  };

  // ── Additional Drivers ────────────────────────────────────────────────────
  // The section lives on Step 2 (Booking Details), so its checks run with
  // Step 2: on Step 2's Next, and again on final submit, which then returns to
  // Step 2 (never Step 1) and scrolls to the first invalid field. The section
  // is optional, but every driver that has been added must be complete.
  // Errors are keyed `driver_<id>_<field>`, which is also each input's DOM id.
  const DRIVER_FIELDS = ["name", "license", "licenseExpiry", "contact"];
  const driverErrorKey = (id, field) => `driver_${id}_${field}`;

  // One field's error for one driver ("" when it's fine). Single source of
  // truth for the Next/submit checks and the as-you-type checks below.
  const driverFieldError = (d, field) => {
    if (field === "name") {
      const v = (d.name || "").trim();
      if (!v) return "Driver name is required.";
      if (!isValidDriverName(v)) return DRIVER_NAME_ERROR;
      return "";
    }
    if (field === "license") {
      const v = (d.license || "").trim();
      if (!v) return "Driving License No. is required.";
      if (!isValidDriverLicenseChars(v)) return DRIVER_LICENSE_CHARS_ERROR;
      // The same rule as Step 1's IC Number (isValidEmiratesIdOrPassport) —
      // a driver's licence number is their IC/NRIC (or passport) number.
      // A driver already saved on the booking being edited/extended keeps the
      // number it was saved with, so older records stay editable.
      const original = editingBookingId ? fleetData.bookings.find(b => b.id === editingBookingId) : null;
      const savedSame = (original?.additionalDrivers || []).some(od => od.id === d.id && normalizeLicense(od.license) === normalizeLicense(v));
      if (!savedSame && !isValidEmiratesIdOrPassport(v)) return IC_FORMAT_ERROR;
      if (findRestrictedLicense(v)) return RESTRICTED_LICENSE_ERROR;
      return "";
    }
    if (field === "licenseExpiry") {
      if (!d.licenseExpiry) return "License Expiry Date is required.";
      if (d.licenseExpiry <= new Date().toLocaleDateString("en-CA")) return "License expiry date must be a future date.";
      return "";
    }
    if (field === "contact") {
      const reqDigits = contactDigitsRequired(d.contactCountryCode || "+65");
      if ((d.contact || "").trim().length !== reqDigits) return `Contact number must be exactly ${reqDigits} digits.`;
      return "";
    }
    return "";
  };

  const validateAdditionalDrivers = () => {
    const errors = {};
    newBookingData.additionalDrivers.forEach((d) => {
      DRIVER_FIELDS.forEach((field) => {
        const msg = driverFieldError(d, field);
        if (msg) errors[driverErrorKey(d.id, field)] = msg;
      });
    });
    return errors;
  };

  // Drops every driver_* error, so a fresh check (or a removed driver) never
  // leaves a stale message behind.
  const withoutDriverErrors = (errs) =>
    Object.fromEntries(Object.entries(errs).filter(([k]) => !k.startsWith("driver_")));

  // The first invalid driver field, in on-screen order, or null.
  const firstDriverErrorKey = (errors) => {
    for (const d of newBookingData.additionalDrivers) {
      for (const field of DRIVER_FIELDS) {
        const key = driverErrorKey(d.id, field);
        if (errors[key]) return key;
      }
    }
    return null;
  };

  // Set to an invalid driver field's key to bring it into view once Step 2 is
  // on screen (after Next on Step 2, or a final-submit jump back to Step 2).
  const [driverFocusKey, setDriverFocusKey] = useState(null);
  useEffect(() => {
    if (!driverFocusKey || bookingStep !== 2) return;
    const el = document.getElementById(driverFocusKey);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.focus({ preventScroll: true });
    }
    setDriverFocusKey(null);
  }, [driverFocusKey, bookingStep]);

  // Update one field of one driver. If that field is already showing an
  // error, it is re-checked against the new value — the message clears as
  // soon as the value is fixed (or changes to the new reason).
  // Checked straight away, without waiting for the field to be left:
  //   • a licence on the Restricted Licences list — shown as it's typed, the
  //     same as Step 1's Driving License Number;
  //   • a picked expiry date (a calendar pick is a whole value, never half-typed).
  const updateDriverField = (driverId, patch, field) => {
    const nextDrivers = newBookingData.additionalDrivers.map(d => (d.id === driverId ? { ...d, ...patch } : d));
    setNewBookingData({ ...newBookingData, additionalDrivers: nextDrivers });
    const key = driverErrorKey(driverId, field);
    const updated = nextDrivers.find(d => d.id === driverId);
    const checkNow = fieldErrors[key]
      || (field === "license" && !!findRestrictedLicense(updated.license))
      || (field === "licenseExpiry" && !!updated.licenseExpiry);
    if (checkNow) {
      const msg = driverFieldError(updated, field);
      setFieldErrors(prev => {
        const next = { ...prev };
        if (msg) next[key] = msg; else delete next[key];
        return next;
      });
    }
  };

  // On leaving a field that has something typed in it, show its error right
  // away. Empty fields are reported on Next, so tabbing through a new driver
  // doesn't flag every box at once.
  const checkDriverFieldOnBlur = (driver, field) => {
    if (!String(driver[field] || "").trim()) return;
    const msg = driverFieldError(driver, field);
    const key = driverErrorKey(driver.id, field);
    setFieldErrors(prev => {
      const next = { ...prev };
      if (msg) next[key] = msg; else delete next[key];
      return next;
    });
  };

  const removeDriver = (driverId) => {
    const remaining = newBookingData.additionalDrivers.filter(d => d.id !== driverId);
    setNewBookingData({
      ...newBookingData,
      additionalDrivers: remaining,
      // No drivers left — clear the charge too, since the field itself
      // disappears in Step 3.
      additionalDriverCharge: remaining.length === 0 ? "" : newBookingData.additionalDriverCharge,
    });
    // The removed driver's errors go with it.
    setFieldErrors(prev => Object.fromEntries(Object.entries(prev).filter(([k]) => !k.startsWith(`driver_${driverId}_`))));
  };

  const validateStep2 = () => {
    const errors = {};
    if (!newBookingData.plate) errors.plate = "Please select a car";
    // A car with an active maintenance issue is blocked from NEW bookings
    // regardless of the dates chosen — it only clears via Complete
    // Maintenance in Fleet, never by picking a date far enough out. Editing
    // or extending an existing booking on the plate is unaffected; this only
    // gates starting a brand-new one.
    else if (!editingBookingId) {
      const selectedCar = fleetData.fleet.find(c => c.plate === newBookingData.plate);
      if (selectedCar?.status === "Maintenance") {
        errors.plate = "This vehicle is currently under maintenance and unavailable for booking.";
      } else if (selectedCar) {
        // A car can't legally be on the road with an expired COE or Insurance,
        // so it's blocked if either has expired or expires before the rental
        // ends — coeInsuranceIssue, the same rule Car Availability uses.
        const issue = coeInsuranceIssue(selectedCar, newBookingData.returnDate);
        if (issue) errors.plate = coeInsuranceMessage(issue);
      }
    }
    if (!newBookingData.start || !newBookingData.end) {
      errors.dates = "Pickup Date and Return Date are required";
    } else if (!editingBookingId && newBookingData.pickupDate < new Date().toLocaleDateString("en-CA")) {
      // Same rule as the calendar, checked again here so a past pickup can't
      // slip through (this also re-runs on final submit). Today is allowed.
      errors.dates = "Pickup Date can't be in the past — choose today or a later date.";
    } else if (!editingBookingId && newBookingData.pickupDate === new Date().toLocaleDateString("en-CA")
      && new Date(newBookingData.start) < new Date(new Date().setSeconds(0, 0))) {
      // Pickup today: the time can't already have passed (same rule as Car Availability).
      errors.dates = "Pickup Time can't be earlier than the current time.";
    } else if (newBookingData.returnDate < newBookingData.pickupDate) {
      errors.dates = "Return Date can't be earlier than the Pickup Date.";
    } else if (new Date(newBookingData.end) <= new Date(newBookingData.start)) {
      errors.returnTime = "Return Date & Time must be after the Pickup Date & Time";
    } else if (extendMode && extendBaseline) {
      // Extending must actually add a day: an untouched (or earlier) drop-off
      // stops here, so nothing is added and the booking stays as it was.
      if (new Date(newBookingData.end) <= new Date(extendBaseline.origEnd)) {
        errors.dates = "Choose a later drop-off date to extend this booking.";
      } else if (extensionExtraDays(extendBaseline, newBookingData.start, newBookingData.end) < 1) {
        errors.dates = "That drop-off is still within the days already booked, so no extra day is added. Choose a later drop-off date.";
      }
    }
    // Pickup Location is required for a new/edited booking, but NOT when
    // extending — the pickup already happened, so extending only changes the
    // drop-off date and shouldn't be blocked on the pickup location.
    if (!extendMode && !newBookingData.pickup.trim()) errors.pickup = "Pickup Location is required";
    // Drop / Return Location is optional at booking — it's confirmed (and made
    // mandatory) later, at Vehicle Handover.
    if (Number(newBookingData.rate) < 0) errors.rate = "Daily rate cannot be negative";
    // Instant availability check — same for New and Edit Booking
    // (editingBookingId is undefined when creating new, so nothing is
    // excluded there). Detail is already shown by the always-on inline
    // banner in Step 2, so this just blocks Next/Submit without repeating it.
    if (!errors.dates && !errors.returnTime && newBookingData.plate) {
      const conflict = fleetData.checkBookingConflict(newBookingData.plate, newBookingData.start, newBookingData.end, editingBookingId);
      if (conflict) errors.conflict = "conflict";
    }
    // The Additional Drivers section is on this step.
    Object.assign(errors, validateAdditionalDrivers());
    return errors;
  };

  const validateStep3 = () => {
    const errors = {};
    // Total Rental Amount is mandatory — it must be entered and greater than 0.
    // (When blank it's normally pre-filled with the suggested total; this guards
    // against it being cleared.)
    if (String(newBookingData.rentalAmount).trim() === "") {
      errors.rentalAmount = "Total Rental Amount is required. Enter an amount greater than 0.";
    } else if (isNaN(Number(newBookingData.rentalAmount)) || Number(newBookingData.rentalAmount) <= 0) {
      errors.rentalAmount = "Total Rental Amount must be greater than 0.";
    }
    // Security Deposit is mandatory and must be greater than zero — every
    // booking has to collect a refundable deposit. It may be any amount,
    // including more than the Rate Charge (a high-value car can warrant a
    // deposit larger than the rental itself).
    if (!editingBookingId && newBookingData.deductible === "") {
      errors.deductible = "Security Deposit is required. Enter an amount greater than 0.";
    } else if (!editingBookingId && Number(newBookingData.deductible) <= 0) {
      errors.deductible = "Security Deposit must be greater than 0.";
    }
    // Additional Driver Charge becomes mandatory the moment at least one
    // Additional Driver has been added on Step 1 — a driver was added but
    // never priced otherwise slips through silently.
    // When extending, the Additional Driver Charge is not required even if a
    // driver is on the booking — it was priced (or intentionally left free) at
    // the original booking, so it must never block an extension.
    if (!extendMode && newBookingData.additionalDrivers.length > 0 && Number(newBookingData.additionalDriverCharge) <= 0) {
      errors.additionalDriverCharge = "Additional Driver Charge is required when an additional driver has been added.";
    }
    return errors;
  };

  const validateStep4 = () => {
    const errors = {};
    // Extend: Step 4 only collects the extension rent. A non-cash payment
    // needs its Transaction ID / Reference Number, checked here so Next (and
    // a submit jump back) stops on Step 4 with the error under the field,
    // instead of only failing later on Review & Confirm.
    if (extendMode) {
      if ((Number(newBookingData.amountCollected) || 0) > 0) {
        const refErr = validatePaymentReference(newBookingData.paymentMethod, newBookingData.referenceCode);
        if (refErr) errors.referenceCode = refErr;
      }
      return errors;
    }
    if (editingBookingId) return errors; // Step 4 is read-only while editing
    const amountCollectedNow = Number(newBookingData.amountCollected) || 0;
    if (amountCollectedNow > bookingTotal) {
      errors.amountCollected = `Advance exceeds the Grand Total (${formatSGD(bookingTotal)}). Enter ${formatSGD(bookingTotal)} or less.`;
    }
    if (amountCollectedNow > 0 && (!newBookingData.amountCollectedDate || !newBookingData.amountCollectedTime)) {
      errors.amountCollectedDateTime = "Enter the Payment Date & Time for the Advance";
    }
    const depositAmount = Number(newBookingData.deductible) || 0;
    // Deposit collection details are always required when there's a deposit
    // to collect — the amount field itself allows a partial figure (or 0,
    // deferring collection), but its date/time/method are still needed to
    // record whatever was actually taken.
    if (depositAmount > 0 && (!newBookingData.depositCollectedDate || !newBookingData.depositCollectedTime)) {
      errors.depositDateTime = "Enter the Deposit Date & Time.";
    }
    // Transaction ID is mandatory for non-cash payments — the rental advance and
    // the deposit are each only checked when money is actually being collected.
    if (amountCollectedNow > 0) {
      const refErr = validatePaymentReference(newBookingData.paymentMethod, newBookingData.referenceCode);
      if (refErr) errors.referenceCode = refErr;
    }
    if (depositAmount > 0) {
      const refErr = validatePaymentReference(newBookingData.depositCollectedMethod, newBookingData.depositReference);
      if (refErr) errors.depositReference = refErr;
    }
    return errors;
  };

  // staffToCustomerKm is stored (and read everywhere else in the app — see
  // mileage.js) as a DISTANCE, never an odometer reading. But asking staff to
  // do that subtraction in their head is exactly what corrupted BK-111: they
  // typed what the odometer showed (10025) straight into a field meant to
  // hold the delivery leg's own distance (25). So the input itself now shows
  // and accepts the READING at customer handover — these two helpers convert
  // between that reading and the stored distance, so staffToCustomerKm's
  // meaning (and everything downstream of it) never has to change.
  // Deliberately NOT clamped to 0 — typing a multi-digit reading passes
  // through values below Starting Mileage one digit at a time (1, 10, 100...
  // before reaching 10025), each of which would go negative before the real
  // value is reached. Clamping here fed a rounded-up value straight back
  // into the same controlled input on every keystroke, which overwrote
  // whatever was being typed back to Starting Mileage — the field looked
  // like it flatly refused any reading below it. The negative case is
  // instead caught once, as a real validation error, in
  // validateHandoverFields below.
  const handoverReadingToDistance = (reading, startingMileage) =>
    reading === "" ? "" : String(Number(reading) - (Number(startingMileage) || 0));
  const distanceToHandoverReading = (distanceKm, startingMileage) =>
    distanceKm === "" ? "" : (Number(startingMileage) || 0) + Number(distanceKm);

  // A converted distance this large means the reading typed above doesn't
  // add up — most likely a typo (an extra digit, or Starting Mileage itself
  // is off) rather than a genuine cross-emirate delivery leg.
  const MAX_SANE_STAFF_KM = 500;

  // Shared by the create-flow's Step 5 handover block and the Edit Booking
  // "Complete Handover" action — same two required fields either way.
  const validateHandoverFields = () => {
    const errors = {};
    if (newBookingData.startingMileage === "" || Number(newBookingData.startingMileage) < 0) {
      errors.startingMileage = "Enter a valid Kilometer Out (Starting Mileage) to complete the handover";
    } else if (Number(newBookingData.startingMileage) > MAX_ODOMETER_KM) {
      errors.startingMileage = `Starting Mileage can't exceed ${MAX_ODOMETER_KM.toLocaleString()} km — check the reading.`;
    }
    const staffKm = Number(newBookingData.staffToCustomerKm);
    if (newBookingData.staffToCustomerKm === "") {
      errors.staffToCustomerKm = "Enter the odometer reading when the car reached the customer (equal to Starting Mileage if the customer collected it themselves)";
    } else if (staffKm < 0) {
      errors.staffToCustomerKm = `Odometer at Customer Handover can't be less than Starting Mileage (${newBookingData.startingMileage} km) — enter the actual reading.`;
    } else if (staffKm > MAX_SANE_STAFF_KM) {
      errors.staffToCustomerKm = `That works out to a ${staffKm.toLocaleString()} km delivery leg — please check the odometer reading you entered.`;
    }
    if (!newBookingData.fuelLevel) errors.fuelLevel = "Select the Fuel Level to complete the handover";
    return errors;
  };

  const validateStep5 = () => {
    if (editingBookingId) return {}; // handled by handleCompleteHandover instead
    const errors = {};
    const startMs = newBookingData.start ? new Date(newBookingData.start).getTime() : NaN;
    const endMs = newBookingData.end ? new Date(newBookingData.end).getTime() : NaN;
    const hasStarted = !isNaN(startMs) && startMs <= Date.now();
    const hasEnded = !isNaN(endMs) && endMs < Date.now();
    const wantsImmediateHandover = hasStarted && (newBookingData.startingMileage !== "" || !!newBookingData.fuelLevel);
    if (wantsImmediateHandover) Object.assign(errors, validateHandoverFields());
    const wantsCompleted = wantsImmediateHandover && hasEnded && newBookingData.mileageIn !== "" && !errors.startingMileage;
    if (wantsCompleted) {
      const startKm = Number(newBookingData.startingMileage) || 0;
      const finalKm = Number(newBookingData.mileageIn);
      if (isNaN(finalKm) || finalKm < startKm) {
        errors.mileageIn = `Final Odometer must be at least the Starting Mileage (${startKm}).`;
      } else if (finalKm > MAX_ODOMETER_KM) {
        errors.mileageIn = `Final Odometer can't exceed ${MAX_ODOMETER_KM.toLocaleString()} km — check the reading.`;
      }
      if (newBookingData.customerReturnMileage !== "") {
        const b = Number(newBookingData.customerReturnMileage);
        // The Customer Handover Odometer is Starting Mileage + the staff
        // delivery leg — a single addition, done once. staffToCustomerKm is
        // already that leg's own distance (e.g. 25), never itself a reading
        // to be added again on top of the floor.
        const handoverOdo = startKm + (Number(newBookingData.staffToCustomerKm) || 0);
        if (b < handoverOdo) {
          errors.customerReturnMileage = `Customer Return ODO must be at least ${handoverOdo} km, which is the Customer Handover ODO (Starting Mileage ${startKm} km + Staff → Customer ${Number(newBookingData.staffToCustomerKm) || 0} km).`;
        } else if (!isNaN(finalKm) && b > finalKm) {
          errors.customerReturnMileage = `Customer Return ODO can't exceed the Final Odometer (${finalKm} km).`;
        } else if (b > MAX_ODOMETER_KM) {
          errors.customerReturnMileage = `Customer Return ODO can't exceed ${MAX_ODOMETER_KM.toLocaleString()} km — check the reading.`;
        }
      }
    }
    return errors;
  };

  // Step 1 → Step 2.
  const handleBookingStep1Next = () => {
    const errors = validateStep1();
    setFieldErrors(prev => ({ ...prev, customer: undefined, ic: undefined, license: undefined, age: undefined, drivingExperience: undefined, address: undefined, driverLicense: undefined, driverContact: undefined, ...errors }));
    if (errors.contact) setContactError(errors.contact); else setContactError("");
    if (Object.keys(errors).length) return;
    setBookingStep(2);
  };

  // Active booking: Save Changes on Step 1 saves the Customer Details and
  // nothing else (car, dates, pricing, payments and drivers are not sent).
  const handleCustomerOnlySave = () => {
    if (!editingBookingId) return;
    if (!can("Bookings", "edit")) {
      setWizardNotice("Your role does not have edit access to Bookings.");
      return;
    }
    const errors = validateStep1();
    setFieldErrors(prev => ({ ...prev, customer: undefined, ic: undefined, license: undefined, age: undefined, drivingExperience: undefined, address: undefined, ...errors }));
    if (errors.contact) setContactError(errors.contact); else setContactError("");
    if (Object.keys(errors).length) return;
    const original = fleetData.bookings.find(b => b.id === editingBookingId);
    const d = newBookingData;
    const updates = {
      customer: d.customer, ic: d.ic, contact: d.contact, contactCountryCode: d.contactCountryCode,
      passport: d.passport, address: d.address, customerType: d.customerType,
      age: d.age, ageGroup: getAgeGroup(d.age), drivingExperience: d.drivingExperience,
      license: d.license, licenseExpiry: d.licenseExpiry,
    };
    const labels = { customer: "name", ic: "IC", contact: "contact", contactCountryCode: "contact", address: "address", customerType: "customer type", age: "age", drivingExperience: "driving experience", license: "licence" };
    const changed = original ? [...new Set(Object.keys(labels).filter(k => String(original[k] ?? "") !== String(updates[k] ?? "")).map(k => labels[k]))] : [];
    fleetData.updateBooking(editingBookingId, {
      ...updates,
      history: [...(original?.history || []), auditEntry("updated", `Customer details changed${changed.length ? `: ${changed.join(", ")}` : ""}`)],
    });
    closeNewBookingModal();
    setActive("bookings");
    setDetailBookingId(editingBookingId);
  };

  // Step 2 → Step 3.
  const handleBookingStep2Next = () => {
    const errors = validateStep2();
    setFieldErrors(prev => ({ ...withoutDriverErrors(prev), plate: undefined, dates: undefined, returnTime: undefined, pickup: undefined, drop: undefined, rate: undefined, conflict: undefined, ...errors }));
    if (Object.keys(errors).length) {
      // Bring the first invalid driver field into view (the section sits
      // below the dates and locations, often off screen).
      const key = firstDriverErrorKey(errors);
      if (key) setDriverFocusKey(key);
      return;
    }
    setBookingStep(3);
  };

  // Step 3 → Step 4.
  const handleBookingStep3Next = () => {
    const errors = validateStep3();
    setFieldErrors(prev => ({ ...prev, rentalAmount: undefined, deductible: undefined, additionalDriverCharge: undefined, ...errors }));
    if (Object.keys(errors).length) return;
    refreshPaymentStamps();
    setBookingStep(4);
  };

  // The deposit/advance Date & Time default to the moment staff reach the
  // Payment step, on the device's local clock — not to whenever the form state
  // happened to be created (page load, or when the previous booking's wizard
  // was closed), which left a stale time on screen and on the saved booking. A
  // value staff set by hand is kept. An extension's "Collect Now" payment is
  // stamped the same way; a plain edit leaves Step 4 read-only, so it's skipped.
  const refreshPaymentStamps = () => {
    if (editingBookingId && !extendMode) return;
    const { date, time } = nowStamp();
    setNewBookingData(prev => {
      const deposit = !(paymentStampEditedRef.current.deposit || extendMode);
      const advance = !paymentStampEditedRef.current.advance;
      const unchanged =
        (!deposit || (prev.depositCollectedDate === date && prev.depositCollectedTime === time)) &&
        (!advance || (prev.amountCollectedDate === date && prev.amountCollectedTime === time));
      if (unchanged) return prev; // same minute: skip a needless re-render
      return {
        ...prev,
        ...(deposit ? { depositCollectedDate: date, depositCollectedTime: time } : {}),
        ...(advance ? { amountCollectedDate: date, amountCollectedTime: time } : {}),
      };
    });
  };

  // Re-stamp every time Step 4 opens, however it was reached — Next from
  // Step 3, Back from Step 5, or a final-submit jump back to Step 4 — and
  // keep the untouched stamps live while Step 4 stays open, so staff who wait
  // a few minutes before taking the payment see the current time, not the
  // moment the step opened. Checked every few seconds (it only re-renders when
  // the minute changes) and again when the window regains focus, since
  // browsers slow timers in background tabs.
  useEffect(() => {
    if (!(showNewBooking && bookingStep === 4)) return;
    refreshPaymentStamps();
    const timer = setInterval(refreshPaymentStamps, 5000);
    const onWake = () => { if (document.visibilityState !== "hidden") refreshPaymentStamps(); };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingStep, showNewBooking, editingBookingId, extendMode]);

  // Step 4's errors, in on-screen order: the Security Deposit fields, then the
  // optional "collect rent now" section. Each key is also its input's DOM id
  // (prefixed "pay-"), so Next can bring the first one into view.
  const STEP4_ERROR_ORDER = ["depositReference", "depositDateTime", "amountCollected", "amountCollectedDateTime", "referenceCode"];
  const RENT_NOW_ERRORS = ["amountCollected", "amountCollectedDateTime", "referenceCode"];
  // The "also collect rent now" section folds away; it is opened whenever one
  // of its own fields has an error, so that error is never hidden inside it.
  const [rentNowOpen, setRentNowOpen] = useState(false);
  const [paymentFocusId, setPaymentFocusId] = useState(null);
  useEffect(() => {
    if (!paymentFocusId || bookingStep !== 4) return;
    const el = document.getElementById(paymentFocusId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.focus({ preventScroll: true });
    }
    setPaymentFocusId(null);
  }, [paymentFocusId, bookingStep, rentNowOpen]);

  // Step 4 → Step 5.
  const handleBookingStep4Next = () => {
    const errors = validateStep4();
    setFieldErrors(prev => ({ ...prev, amountCollected: undefined, amountCollectedDateTime: undefined, depositDateTime: undefined, referenceCode: undefined, depositReference: undefined, ...errors }));
    if (Object.keys(errors).length) {
      if (RENT_NOW_ERRORS.some(k => errors[k])) setRentNowOpen(true);
      const first = STEP4_ERROR_ORDER.find(k => errors[k]);
      if (first) setPaymentFocusId(`pay-${first}`);
      return;
    }
    setBookingStep(5);
  };

  // Set only once handleNewBookingSubmit succeeds (holds the created booking
  // + its car). The Review step's "Agreement" button stays disabled while
  // this is null and only becomes clickable once it's populated — the modal
  // stays open on Review after a successful save so the enabled button is
  // visible in the same form, instead of auto-closing/auto-downloading.
  const [createdBookingInfo, setCreatedBookingInfo] = useState(null);

  const openNewBookingModal = () => {
    rentalPrefillEditedRef.current = false;
    paymentStampEditedRef.current = { deposit: false, advance: false };
    setRentNowOpen(false);
    setBookingStep(1);
    setShowNewBooking(true);
  };

  // From Car Availability: open the New Booking wizard prefilled with the
  // chosen car and (optionally) the searched pickup/return window.
  const openBookingForCar = (plate, start, end) => {
    rentalPrefillEditedRef.current = false;
    paymentStampEditedRef.current = { deposit: false, advance: false };
    setRentNowOpen(false);
    setEditingBookingId(null);
    // Prefill the Daily Rate from the car's target rate, exactly as the Car
    // (Plate) dropdown does — otherwise arriving here from Car Availability
    // leaves the rate blank even though the car is already chosen.
    // No-target-rate warning is shown inline under the Car (Plate) field in
    // Step 2 (derived live from the selected car), not alerted here.
    const car = fleetData.fleet.find(c => c.plate === plate);
    setNewBookingData(prev => ({
      ...prev,
      plate: plate || "",
      rate: car?.targetRate ?? "",
      start: start || "",
      end: end || "",
      pickupDate: start ? start.slice(0, 10) : "",
      pickupTime: start ? start.slice(11, 16) : "",
      returnDate: end ? end.slice(0, 10) : "",
      returnTime: end ? end.slice(11, 16) : "",
    }));
    setBookingStep(1);
    setShowNewBooking(true);
  };

  // Finds the given car's most recent returned booking (any booking with a
  // Mileage In on file, excluding the one currently being edited) and hands
  // back its Mileage In / Fuel In — used to auto-fill the next booking's
  // Starting Mileage / Fuel Level in the Vehicle Handover section below.
  // "Most recent" is by actual return time (falling back to when it was
  // marked returned) so a car with several past rentals always pulls from
  // the latest one, not just whichever happens to sort first in the array.
  const getPreviousMileageFuel = (plate, excludeBookingId) => {
    const candidates = fleetData.bookings.filter(b =>
      b.plate === plate && b.id !== excludeBookingId && b.mileageIn
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) =>
      new Date(b.actualReturnAt || b.returnedAt || 0) - new Date(a.actualReturnAt || a.returnedAt || 0)
    );
    return { mileage: candidates[0].mileageIn, fuel: candidates[0].fuelIn || "" };
  };

  // Opens the same wizard pre-filled with an existing booking's data, for
  // editing — reverses the New Booking mapping (pickupDate/pickupTime/
  // returnDate/returnTime are split back out of start/end, same fields the
  // wizard's date/time pickers write into). Payment fields stay at their
  // defaults since Step 4 is read-only in edit mode — see BOOKING_STEP_COUNT
  // usages below — actual payments are recorded from Booking.jsx instead.
  //
  // Starting Mileage / Fuel Level for the Vehicle Handover section (Step 5):
  // if this booking already has its own values saved (e.g. re-opening Edit
  // after a Complete Handover attempt failed validation), those win; otherwise
  // they're auto-filled from the same car's last returned booking via
  // getPreviousMileageFuel — either way they stay fully editable.
  const openEditBookingModal = (booking) => {
    if (isEditLocked(booking)) return;
    setActiveEditOpen(booking.status === "Active");
    // Editing an existing booking loads its saved Total Rental Amount — treat it
    // as user-set so the pre-fill sync never overwrites it with the suggested total.
    rentalPrefillEditedRef.current = true;
    const previous = booking.startingMileage
      ? null
      : getPreviousMileageFuel(booking.plate, booking.id);
    setEditingBookingId(booking.id);
    setNewBookingData({
      plate: booking.plate || "",
      customer: booking.customer || "",
      ic: booking.ic || "",
      ...splitLegacyContact(booking.contact || ""),
      passport: booking.passport || "",
      address: booking.address || "",
      customerType: booking.customerType || "Local",
      age: booking.age || "",
      drivingExperience: booking.drivingExperience ?? "",
      start: booking.start || "",
      end: booking.end || "",
      pickupDate: booking.start ? booking.start.slice(0, 10) : "",
      pickupTime: booking.start ? booking.start.slice(11, 16) : "",
      returnDate: booking.end ? booking.end.slice(0, 10) : "",
      returnTime: booking.end ? booking.end.slice(11, 16) : "",
      pickup: booking.pickup || "",
      drop: booking.drop || "",
      rate: booking.rate ?? "",
      rentalAmount: booking.rentalAmount ?? "",
      deductible: booking.deductible ?? "",
      vatRate: booking.vatRate ?? "",
      deliveryCharge: booking.deliveryCharge ?? "",
      collectionCharge: booking.collectionCharge ?? "",
      additionalDriverCharge: booking.additionalDriverCharge ?? "",
      otherCharges: booking.otherCharges ?? "",
      charges: booking.charges || [],
      additionalDrivers: booking.additionalDrivers || [],
      license: booking.license || "",
      licenseExpiry: booking.licenseExpiry || "",
      // Older bookings saved a single `attachment` object before multi-file
      // upload existed — folded into the array here so editing one of those
      // still shows its file instead of appearing empty.
      attachments: booking.attachments || (booking.attachment ? [booking.attachment] : []),
      comments: booking.comments || "",
      amountCollected: "0",
      paymentMethod: "Cash",
      referenceCode: "",
      amountCollectedDate: nowStamp().date,
      amountCollectedTime: nowStamp().time,
      // Deposit collection isn't edited here (Step 4 is read-only while editing);
      // seeded from defaults and excluded from the update in handleSubmitBooking.
      depositCollected: true,
      depositPaid: booking.depositPaid ?? "",
      depositCollectedMethod: "Cash",
      depositReference: "",
      depositCollectedDate: nowStamp().date,
      depositCollectedTime: nowStamp().time,
      startingMileage: booking.startingMileage || previous?.mileage || "",
      staffToCustomerKm: booking.staffToCustomerKm ?? "",
      fuelLevel: booking.fuelLevel || previous?.fuel || "",
      vehicleCondition: booking.vehicleCondition || "",
    });
    setMatchedCustomer(null);
    // A fresh form: no payment time has been set by hand yet (same as the
    // New Booking and Car Availability openers).
    paymentStampEditedRef.current = { deposit: false, advance: false };
    setRentNowOpen(false);
    setBookingStep(1);
    setContactError("");
    setExtendMode(false);
    setShowNewBooking(true);
  };

  // Extend an existing booking: reuse the edit flow (which already locks the
  // deposit and never re-collects it), but jump straight to Booking Details so
  // staff only touch the drop-off date, and flag extend mode for the banner.
  const openExtendBookingModal = (booking) => {
    openEditBookingModal(booking);
    setExtendMode(true);
    setBookingStep(2);
    // Capture the original period so the effect below can add only the extra
    // days' rent at the daily rate, keeping the original agreed price intact.
    const origDays = billableDays(booking.start, booking.end);
    const rate = Number(booking.rate) || 0;
    const rr = booking.rentalAmount;
    const origRental = (rr !== undefined && rr !== null && String(rr).trim() !== "" && !isNaN(Number(rr)))
      ? Number(rr)
      : rate * origDays;
    // origEnd is the booking's return date as it stood before extending —
    // the floor for the Return calendar below, so extending can only ever
    // push the date later, never pull it earlier than what was agreed.
    setExtendBaseline({ origDays, origRental, rate, origEnd: booking.end });
  };

  const closeNewBookingModal = () => {
    setActiveEditOpen(false);
    setExtendMode(false);
    setExtendBaseline(null);
    setWizardNotice("");
    setShowNewBooking(false);
    setBookingStep(1);
    setEditingBookingId(null);
    setNewBookingData({ plate: "", customer: "", ic: "", contact: "", passport: "", address: "", customerType: "Local", age: "", drivingExperience: "", start: "", end: "", pickupDate: "", pickupTime: "", returnDate: "", returnTime: "", pickup: "", drop: "", rate: "", rentalAmount: "", deductible: "", vatRate: "", deliveryCharge: "", collectionCharge: "", additionalDriverCharge: "", otherCharges: "", charges: [], additionalDrivers: [], license: "", licenseExpiry: "", attachments: [], comments: "", amountCollected: "0", paymentMethod: "Cash", referenceCode: "", amountCollectedDate: nowStamp().date, amountCollectedTime: nowStamp().time, depositCollected: true, depositCollectedMethod: "Cash", depositReference: "", depositCollectedDate: nowStamp().date, depositCollectedTime: nowStamp().time, startingMileage: "", staffToCustomerKm: "", fuelLevel: "", vehicleCondition: "", mileageIn: "", customerReturnMileage: "", fuelIn: "Full" });
    uploadSessionRef.current += 1;
    setUploadingAttachments(false);
    setAttachmentError("");
    setContactError("");
    setMatchedCustomer(null);
    setCreatedBookingInfo(null);
  };

  // Auto-suggest the EXTENSION rental while extending: as the drop-off date
  // moves, set the (extension) rental to only the extra days × daily rate — the
  // original booking days / previously agreed rental are NOT included. On save
  // this becomes a separate "Extension Rental" charge line (see the edit branch
  // of handleNewBookingSubmit), so the original rental stays intact and the
  // invoice remains cumulative. Skips when there's no stored daily rate.
  useEffect(() => {
    if (!extendMode || !extendBaseline || extendBaseline.rate <= 0) return;
    const { start, end } = newBookingData;
    const extension = Math.max(0, Math.round(extensionExtraDays(extendBaseline, start, end) * extendBaseline.rate));
    setNewBookingData(prev => (String(extension) === String(prev.rentalAmount) ? prev : { ...prev, rentalAmount: String(extension) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extendMode, extendBaseline, newBookingData.start, newBookingData.end]);

  // Order matters: the sidebar groups by index — Operations = slice(0,6),
  // Finance = slice(6,10), System = slice(10).
  // Nav icons are lucide-react components (rendered as <n.icon />), giving the
  // sidebar a clean, consistent line-icon set instead of mixed emoji.
  // Earnings and Expenses no longer have their own sidebar item — both are
  // now Level 1 tabs inside the consolidated P&L module (see PLModule.jsx).
  const NAV = [
    // Operations
    { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
    { id: "fleet", label: "Fleet", icon: Car },
    { id: "car-availability", label: "Car Availability", icon: CalendarCheck },
    { id: "bookings", label: "Bookings", icon: CalendarDays },
    { id: "customers", label: "Customers", icon: Users },
    { id: "today-ops", label: "Today's Operations", icon: ClipboardList },
    // Finance
    { id: "ledger", label: "Ledger", icon: BookOpen },
    { id: "investors", label: "Investors", icon: Briefcase },
    { id: "pl", label: "P&L", icon: TrendingUp },
    { id: "cash-flow", label: "Cash Flow", icon: ArrowLeftRight },
    // System
    { id: "alerts", label: "Alerts & Notifications", icon: Bell, badge: fleetData.alerts.length },
    { id: "usermgmt", label: "User Management", icon: UserCog },
  ];

  // Today's Operations "Assigned To" dropdown is populated from active Staff
  // accounts in User Management — not the separate (unused) employees table —
  // so creating a Staff user makes them assignable immediately, Admins never
  // appear, and a user disappears the moment they're deactivated or deleted
  // (both just filter them out of fleetData.users, which this recomputes from).
  const activeStaffAssignees = fleetData.users
    .filter(u => u.role === "Staff" && u.status === "Active")
    .map(u => ({ id: u.id, name: u.name }));

  const TAB_CONTENT = {
    dashboard: (
      <Dashboard
        fleet={fleetData.fleet}
        bookings={fleetData.bookings}
        earnings={fleetData.earnings}
        expenses={fleetData.expenses}
        alerts={fleetData.alerts}
        calculateMetrics={fleetData.calculateMetrics}
        calculateMonthlyMetrics={fleetData.calculateMonthlyMetrics}
        calculateCarMetrics={fleetData.calculateCarMetrics}
        calculateMonthlyTarget={fleetData.calculateMonthlyTarget}
        calculateCarMonthlyTarget={fleetData.calculateCarMonthlyTarget}
        calculateMonthlyBudget={fleetData.calculateMonthlyBudget}
        getExpensesByCategory={fleetData.getExpensesByCategory}
        onNewBooking={openNewBookingModal}
        onNavigate={(page, view) => {
          // Earnings and Expenses are now Level 1 tabs of the consolidated P&L
          // module rather than their own pages, so a dashboard link into
          // either one opens that module on the matching tab.
          if (page === "earnings") { setPlModuleInitialTab("earnings"); setActive("pl"); return; }
          if (page === "expenses") { setPlModuleInitialTab("expenses"); setActive("pl"); return; }
          if (page === "pl") { setPlModuleInitialTab("pl"); setPlInitialView(view || "fleet"); setActive("pl"); return; }
          setActive(page);
        }}
        quickActionAccess={{
          booking: can("Bookings", "create"),
          vehicle: can("Fleet", "view") && can("Fleet", "create"),
          customer: can("Customers", "view") && can("Customers", "create"),
          // The Record Expense form lives in the P&L page's Expenses tab.
          expense: can("Expenses", "view") && can("Expenses", "create"),
          calendar: can("Car Availability", "view"),
        }}
        onAddVehicle={() => { setFleetOpenAddOnEntry(true); setActive("fleet"); }}
        onAddCustomer={() => { setCustomerOpenAddOnEntry(true); setActive("customers"); }}
        onRecordExpense={() => { setExpenseOpenAddOnEntry(true); setPlModuleInitialTab("expenses"); setActive("pl"); }}
      />
    ),
    fleet: (
      <Fleet
        fleet={fleetData.fleet}
        investorInvestmentTotal={investorInvestmentTotal}
        onAddFleet={gAddFleet}  // ✅ CRITICAL FIX: Pass the actual handler that will be called by AddCarWizard
        onUpdateCar={gUpdateFleet}
        onDeleteCar={gDeleteFleet}
        canCreate={can("Fleet", "create")}
        canEdit={can("Fleet", "edit")}
        canDelete={can("Fleet", "delete")}
        calculateCarMetrics={fleetData.calculateCarMetrics}
        bookings={fleetData.bookings}
        expenses={fleetData.expenses}
        onAddExpense={gAddExpense}
        onCompleteMaintenanceCar={fleetData.completeMaintenance}
        customers={fleetData.customers}
        initialEditPlate={renewPlate}
        onInitialEditPlateHandled={() => setRenewPlate(null)}
        initialViewPlate={viewVehiclePlate}
        onInitialViewPlateHandled={() => setViewVehiclePlate(null)}
        openAddOnEntry={fleetOpenAddOnEntry}
        onOpenAddOnEntryHandled={() => setFleetOpenAddOnEntry(false)}
      />
    ),
    "car-availability": (
      <CarAvailability
        fleet={fleetData.fleet}
        bookings={fleetData.bookings}
        checkBookingConflict={fleetData.checkBookingConflict}
        onBookCar={openBookingForCar}
      />
    ),
    bookings: (
      <Booking
        bookings={fleetData.bookings}
        fleet={fleetData.fleet}
        onNewBooking={openNewBookingModal}
        onAddBooking={gAddBooking}
        onUpdateBooking={gUpdateBooking}
        onHandover={gHandoverBooking}
        onDeleteBooking={gDeleteBooking}
        canCreate={can("Bookings", "create")}
        canEdit={can("Bookings", "edit")}
        canDelete={can("Bookings", "delete")}
        detailBookingId={detailBookingId}
        onDetailBookingIdHandled={() => setDetailBookingId(null)}
        onEditBooking={openEditBookingModal}
        onExtendBooking={openExtendBookingModal}
        onChangeCar={fleetData.changeCar}
        checkBookingConflict={fleetData.checkBookingConflict}
        actor={actorName}
      />
    ),
    customers: (
      <Customers
        customers={fleetData.customers}
        bookings={fleetData.bookings}
        onSaveCustomer={gSaveCustomer}
        onUpdateCustomer={gUpdateCustomer}
        onDeleteCustomer={gDeleteCustomer}
        canCreate={can("Customers", "create")}
        canEdit={can("Customers", "edit")}
        canDelete={can("Customers", "delete")}
        currentUserRole={currentUserRole}
        restrictedLicenses={restrictedLicenses}
        onAddRestrictedLicense={addRestrictedLicense}
        onUpdateRestrictedLicense={updateRestrictedLicense}
        onDeleteRestrictedLicense={deleteRestrictedLicense}
        openAddOnEntry={customerOpenAddOnEntry}
        onOpenAddOnEntryHandled={() => setCustomerOpenAddOnEntry(false)}
      />
    ),
    "today-ops": (
      <TodayOperations
        bookings={fleetData.bookings}
        fleet={fleetData.fleet}
        employees={activeStaffAssignees}
        onUpdateBooking={gUpdateBooking}
        onAddExpense={gAddExpense}
        onNewBooking={openNewBookingModal}
        onOpenBooking={(id) => { setDetailBookingId(id); setActive("bookings"); }}
      />
    ),
    ledger: (
      <Ledger
        earnings={fleetData.earnings}
        expenses={fleetData.expenses}
        bookings={fleetData.bookings}
        fleet={fleetData.fleet}
        customers={fleetData.customers}
        investors={fleetData.investorsWithTx}
        companyLoanEntries={fleetData.companyLoanEntries}
        calculateMetrics={fleetData.calculateMetrics}
        calculateMonthlyMetrics={fleetData.calculateMonthlyMetrics}
        calculateCarMetrics={fleetData.calculateCarMetrics}
        getExpensesByCategory={fleetData.getExpensesByCategory}
        onUpdateCar={gUpdateFleet}
        onOpenBooking={(id) => { setDetailBookingId(id); setActive("bookings"); }}
        canViewLedger={can("Ledger")}
        canViewDepositRefunds={can("Deposit Refunds")}
      />
    ),
    investors: (
      <Investors
        investors={fleetData.investorsWithTx}
        fleetInvestmentTotal={fleetInvestmentTotal}
        investorInvestmentTotal={investorInvestmentTotal}
        onCreateInvestor={gCreateInvestor}
        onUpdateInvestor={gUpdateInvestor}
        onDeleteInvestor={gDeleteInvestor}
        onCreateTransaction={fleetData.createInvestorTransaction}
        ownershipEvents={fleetData.ownershipEvents}
        ownershipMode={fleetData.ownershipMode}
        openingOwnership={fleetData.openingOwnership}
        onConfirmOpening={fleetData.confirmOpeningOwnership}
        canConfirmOpening={String(user?.role).toLowerCase() === "admin"}
        onCreateOwnershipEvent={fleetData.createOwnershipEvent}
        onSubmitOwnershipEvent={fleetData.submitOwnershipEvent}
        onDecideOwnershipEvent={fleetData.decideOwnershipEvent}
        onPublishOwnershipEvent={fleetData.publishOwnershipEvent}
        onDeleteOwnershipEvent={fleetData.deleteOwnershipEvent}
        onChangeOwnershipMode={fleetData.setOwnershipApprovalMode}
        companyValuation={fleetData.companyValuation}
        valuationHistory={fleetData.valuationHistory}
        onCreateValuation={fleetData.createValuation}
        onDeleteValuation={fleetData.deleteValuation}
        // Company Loans tab: Admin only, whatever the Investors permission says.
        canManageCompanyLoans={String(user?.role).toLowerCase() === "admin"}
        onCompanyLoansChanged={fleetData.refreshCompanyLoanEntries}
      />
    ),
    "cash-flow": (
      <CashFlow
        fleet={fleetData.fleet}
        earnings={fleetData.earnings}
        expenses={fleetData.expenses}
        bookings={fleetData.bookings}
        investors={fleetData.investorsWithTx}
        companyLoanEntries={fleetData.companyLoanEntries}
        onUpdateCar={gUpdateFleet}
        calculateCarMonthlyTarget={fleetData.calculateCarMonthlyTarget}
        calculateMonthlyBudget={fleetData.calculateMonthlyBudget}
      />
    ),
    pl: (
      <PLModule
        initialTab={plModuleInitialTab}
        onInitialTabConsumed={() => setPlModuleInitialTab("earnings")}
        earnings={fleetData.earnings}
        fleet={fleetData.fleet}
        bookings={fleetData.bookings}
        onAddEarning={gAddEarning}
        onUpdateEarning={gUpdateEarning}
        onDeleteEarning={gDeleteEarning}
        onLockEarning={fleetData.lockEarning}
        expenses={fleetData.expenses}
        onAddExpense={gAddExpense}
        onUpdateExpense={gUpdateExpense}
        onDeleteExpense={gDeleteExpense}
        canViewEarnings={can("Earnings")}
        canViewExpenses={can("Expenses")}
        canViewPl={can("P&L")}
        calculateMetrics={fleetData.calculateMetrics}
        calculateMonthlyMetrics={fleetData.calculateMonthlyMetrics}
        calculateCarMetrics={fleetData.calculateCarMetrics}
        plInitialView={plInitialView}
        onPlInitialViewConsumed={() => setPlInitialView("fleet")}
        expenseOpenAddOnEntry={expenseOpenAddOnEntry}
        onExpenseOpenAddOnEntryHandled={() => setExpenseOpenAddOnEntry(false)}
      />
    ),
    alerts: (
      <Alert
        alerts={fleetData.alerts}
        fleet={fleetData.fleet}
        onOpenBooking={(id) => { setDetailBookingId(id); setActive("bookings"); }}
        onRenewVehicle={(plate) => { setRenewPlate(plate); setActive("fleet"); }}
        onViewVehicle={(plate) => { setViewVehiclePlate(plate); setActive("fleet"); }}
      />
    ),
    usermgmt: (
      <UserManagement
        users={fleetData.users}
        investors={fleetData.investorsWithTx}
        onAddUser={fleetData.addUser}
        onUpdateUser={fleetData.updateUser}
        onDeleteUser={fleetData.deleteUser}
        currentUserRole={currentUserRole}
        rolePermissions={fleetData.rolePermissions || undefined}
        onToggleRolePermission={fleetData.toggleRolePermission}
        pendingPermissionToggles={fleetData.pendingPermissionToggles}
        auditLogs={fleetData.auditLogs}
      />
    ),
  };

  const ALLOWED_ATTACHMENT_EXTENSIONS = ["jpg", "jpeg", "png", "pdf", "doc", "docx", "xls", "xlsx"];
  const MAX_ATTACHMENT_SIZE = MAX_UPLOAD_SIZE; // 2MB — photos are auto-shrunk to fit

  // Validates one file, then uploads it to object storage — resolving to its
  // attachment record ({ name, type, size, key }, key naming the file in the
  // private bucket) or rejecting with the same per-file validation message
  // handleAttachmentChange showed before multiple files were supported.
  // Every file is still checked individually against the same type/size
  // rules (nothing loosened for a multi-file selection); the backend
  // re-checks both too, since this is a network call a request can bypass.
  const readAttachmentFile = async (original) => {
    const ext = original.name.split(".").pop().toLowerCase();
    if (!ALLOWED_ATTACHMENT_EXTENSIONS.includes(ext)) {
      throw `Unsupported file type ".${ext}". Allowed: JPG, JPEG, PNG, PDF, DOC, DOCX, XLS, XLSX.`;
    }
    // Large phone photos are shrunk automatically so staff never see a size
    // error for a picture; only documents (which can't be shrunk) can fail.
    const file = await shrinkImage(original, MAX_ATTACHMENT_SIZE);
    if (file.size > MAX_ATTACHMENT_SIZE) {
      const mb = (file.size / (1024 * 1024)).toFixed(1);
      throw ["jpg", "jpeg", "png"].includes(ext)
        ? `"${original.name}" (${mb}MB) couldn't be reduced below 2MB. Please choose a different photo.`
        : `"${original.name}" is too large (${mb}MB). Maximum size is 2MB — for a scanned document, upload a photo of it instead.`;
    }
    try {
      return await api.upload("/uploads/attachments", file);
    } catch (err) {
      // Say why when the server gave a reason (storage not set up, no access,
      // file refused); otherwise just ask to retry.
      throw `Couldn't upload "${original.name}". ${[400, 403, 503].includes(err.status) ? err.message : "Please try again."}`;
    }
  };

  // Asks the server to delete an uploaded file; it only does so if no saved
  // booking uses it. Best-effort: a failed delete never blocks the form.
  const discardUpload = (att) => {
    if (attachmentRef(att)) api.del(`/uploads/attachments?ref=${encodeURIComponent(attachmentRef(att))}`).catch(() => {});
  };

  // Multiple files can be selected at once (or the picker used repeatedly to
  // add more) — each accepted file is appended to the existing list rather
  // than replacing it. If any file in the batch fails validation/upload, the
  // whole batch is rejected and nothing is added, so a bad file never
  // silently drops the good ones next to it without explanation.
  const handleAttachmentChange = (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = ""; // reset so choosing the same file(s) again still fires onChange
    if (files.length === 0) return;

    setAttachmentError("");
    setUploadingAttachments(true);
    const session = uploadSessionRef.current;
    const formClosed = () => session !== uploadSessionRef.current;
    Promise.all(files.map(readAttachmentFile))
      .then((newAttachments) => {
        // The form these were chosen on is gone — don't hand them to another.
        if (formClosed()) { newAttachments.forEach(discardUpload); return; }
        setNewBookingData(prev => ({
          ...prev,
          attachments: [...(prev.attachments || []), ...newAttachments],
        }));
      })
      .catch((message) => { if (!formClosed()) setAttachmentError(message); })
      .finally(() => { if (!formClosed()) setUploadingAttachments(false); });
  };

  const removeAttachment = (index) => {
    setNewBookingData(prev => {
      const att = prev.attachments[index];
      // The server deletes the file now only if no saved booking uses it (one
      // added and removed before saving); a saved file goes when the booking
      // is saved without it, so closing without saving loses nothing.
      discardUpload(att);
      return { ...prev, attachments: prev.attachments.filter((_, i) => i !== index) };
    });
  };

  // Accepts either a 15-digit UAE Emirates ID (784-YYYY-NNNNNNN-N) or a
  // passport number (6-9 alphanumeric characters) — Dubai rentals commonly
  // serve both UAE residents and international tourists.
  const isValidEmiratesIdOrPassport = (v) => {
    const digitsOnly = v.replace(/[^0-9]/g, "");
    if (digitsOnly.length === 15) return digitsOnly.startsWith("784");
    const alnum = v.replace(/[^A-Z0-9]/gi, "");
    return /^[A-Z0-9]{6,9}$/i.test(alnum);
  };

  // Driving License Number format: 1 letter + 7 digits + 1 letter (e.g.
  // S1234567A). Applies to the main customer's Driving License Number and
  // to each Additional Driver's License No. — IC Number is unaffected and
  // keeps using isValidEmiratesIdOrPassport above.
  const isValidDrivingLicenseFormat = (v) => /^[A-Za-z]\d{7}[A-Za-z]$/.test((v || "").trim());
  const DRIVING_LICENSE_FORMAT_ERROR = "Enter a valid Driving License Number ";

  // Booking contact number: exactly 8 digits, starting with "65".
  const isValidContactNumber = (v) => /^65\d{8}$/.test(v);
  const CONTACT_ERROR_MSG = "Contact number must be the 65 country code followed by 8 digits (e.g. 6598765432)";

  // Booking/Return now capture date + time (datetime-local, e.g.
  // "2026-07-21T14:30"), so format them for anything shown back to the user.
  const formatDateTime = (v) => {
    if (!v) return "";
    const d = new Date(v);
    if (isNaN(d)) return v;
    return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  };

  const handleNewBookingSubmit = (e) => {
    e.preventDefault();

    // Guard before any of the step validation/creation logic below runs —
    // covers both branches this function ends in: the create path and the
    // edit/extend path (editingBookingId set).
    if (!can("Bookings", editingBookingId ? "edit" : "create")) {
      setWizardNotice(`Your role does not have ${editingBookingId ? "edit" : "create"} access to Bookings.`);
      return;
    }
    // Saving now would leave out the file still on its way up.
    if (uploadingAttachments) {
      setWizardNotice("A file is still uploading. Please wait for it to finish, then save.");
      return;
    }

    // Re-run every step's validation in one pass — not just whatever step
    // Review happens to be reached from. This catches anything left broken
    // on an earlier step, jumps straight to the first step that still has a
    // problem, and shows every error inline at its field rather than an
    // alert popped from Review.
    const stepErrors = [validateStep1(), validateStep2(), validateStep3(), validateStep4(), validateStep5()];
    const firstBadStep = stepErrors.findIndex(errs => Object.keys(errs).length > 0);
    if (firstBadStep !== -1) {
      // Nothing entered is cleared — only the error messages are refreshed.
      setFieldErrors(prev => ({ ...withoutDriverErrors(prev), ...stepErrors[0], ...stepErrors[1], ...stepErrors[2], ...stepErrors[3], ...stepErrors[4] }));
      if (stepErrors[0].contact) setContactError(stepErrors[0].contact); else setContactError("");
      setBookingStep(firstBadStep + 1);
      // Driver problems are on Step 2 — scroll to the first invalid field there.
      const driverKey = firstBadStep === 1 ? firstDriverErrorKey(stepErrors[1]) : null;
      if (driverKey) setDriverFocusKey(driverKey);
      // Payment problems: open the rent-now section if it holds one, and
      // scroll to the first invalid payment field.
      if (firstBadStep === 3) {
        if (RENT_NOW_ERRORS.some(k => stepErrors[3][k])) setRentNowOpen(true);
        const first = STEP4_ERROR_ORDER.find(k => stepErrors[3][k]);
        if (first) setPaymentFocusId(`pay-${first}`);
      }
      return;
    }

    // The selected car must actually exist (defends against a stale dropdown
    // — e.g. it was deleted from the fleet while this modal was open). Its
    // current fleet status (Available/Upcoming/On Rental/Maintenance) is
    // NOT checked here — a car with a future booking is still bookable for
    // any date range before that booking starts. The conflict check below,
    // driven entirely by the requested dates, is the single source of truth
    // for whether this specific range is actually free.
    const selectedCar = fleetData.fleet.find(c => c.plate === newBookingData.plate);
    if (!selectedCar) {
      setWizardNotice(`${newBookingData.plate} could not be found in the fleet. Please pick another car.`);
      return;
    }

    // Edit mode — update the existing booking instead of creating a new one.
    // Skips the conflict check entirely when car/dates are unchanged from
    // the original (the booking already legitimately owns that slot), and
    // re-runs it only when the car or dates were actually edited. Payment
    // fields are never touched here — Step 4 is read-only while editing, and
    // real payments are recorded from Booking.jsx's Pricing & Payment tab.
    if (editingBookingId) {
      const original = fleetData.bookings.find(b => b.id === editingBookingId);
      const carOrDatesChanged = !original
        || original.plate !== newBookingData.plate
        || original.start !== newBookingData.start
        || original.end !== newBookingData.end;
      if (carOrDatesChanged) {
        const conflict = fleetData.checkBookingConflict(newBookingData.plate, newBookingData.start, newBookingData.end, editingBookingId);
        if (conflict) {
          setWizardNotice(buildAvailabilityConflictMessage(conflict, newBookingData.start));
          return;
        }
      }
      const { amountCollected, paymentMethod, referenceCode, amountCollectedDate, amountCollectedTime, depositCollected, depositCollectedMethod, depositReference, depositCollectedDate, depositCollectedTime, ...editableFields } = newBookingData;
      // Summarize what actually changed for the audit log.
      const changed = [];
      if (original) {
        if (original.plate !== newBookingData.plate) changed.push("car");
        if (original.start !== newBookingData.start || original.end !== newBookingData.end) changed.push("dates");
        if (String(original.rate) !== String(newBookingData.rate)) changed.push("rate");
        if (original.customer !== newBookingData.customer) changed.push("customer");
        if ((original.pickup || "") !== (newBookingData.pickup || "") || (original.drop || "") !== (newBookingData.drop || "")) changed.push("locations");
      }
      // When the dates were changed via the Extend Booking action, log this as
      // "Booking Extended" instead of "Booking Edited". The description and
      // timestamp are identical — only the event type (and thus its label) differs.
      const datesChanged = original && (original.start !== newBookingData.start || original.end !== newBookingData.end);
      const historyEventType = extendMode && datesChanged ? "extended" : "updated";
      // Extend mode: the rental value entered on Pricing is the EXTENSION only.
      // Keep the original rentalAmount untouched and add the extension as its own
      // "Extension Rental" charge line — so the invoice stays cumulative
      // (original + extension) and the Balance Due grows by only the extension.
      const historyEntries = [auditEntry(historyEventType, changed.length ? `Changed: ${changed.join(", ")}` : "Details edited")];
      let extendUpdates = {};
      if (extendMode) {
        const extraDays = extensionExtraDays(extendBaseline, newBookingData.start, newBookingData.end);
        const extensionAmt = Number(newBookingData.rentalAmount) || 0;
        // Collection Charge / Other Charges are real, new fees tied to THIS
        // extension (not a re-charge of whatever the original booking already
        // carries) — each becomes its own origin: "extension" line, same
        // treatment as the extension rental itself, so both the live Grand
        // Total preview above and the persisted Balance Due agree.
        const extensionCollectionAmt = Number(newBookingData.collectionCharge) || 0;
        const extensionOtherAmt = Number(newBookingData.otherCharges) || 0;
        const extensionCharge = [
          ...(extensionAmt > 0 ? [{
            id: `ext-${Date.now()}`,
            type: "extension_rental",
            label: `Extension Rental (${extraDays} day${extraDays === 1 ? "" : "s"})`,
            amount: extensionAmt,
            taxable: true,
            origin: "extension",
            addedAt: new Date().toISOString(),
            by: actorName,
          }] : []),
          ...(extensionCollectionAmt > 0 ? [{
            id: `ext-coll-${Date.now()}`,
            type: "collection_charge",
            label: "Collection Charge (extension)",
            amount: extensionCollectionAmt,
            taxable: true,
            origin: "extension",
            addedAt: new Date().toISOString(),
            by: actorName,
          }] : []),
          ...(extensionOtherAmt > 0 ? [{
            id: `ext-other-${Date.now()}`,
            type: "other_charge",
            label: "Other Charges (extension)",
            amount: extensionOtherAmt,
            taxable: true,
            origin: "extension",
            addedAt: new Date().toISOString(),
            by: actorName,
          }] : []),
        ];
        extendUpdates = {
          rentalAmount: original?.rentalAmount ?? newBookingData.rentalAmount,
          // Delivery/Collection/Other/Additional-Driver Charge fields double as
          // this wizard's inputs for the EXTENSION's own new fees (see
          // extensionCollectionAmt/extensionOtherAmt above) — but they are also
          // the booking's own stored fields that computeBookingInvoice's
          // agreementTotal reads directly. Without restoring them here,
          // editableFields below would overwrite the original booking's
          // Agreement Total inputs with whatever was typed for the extension,
          // corrupting the signed Agreement Total after every extension.
          deliveryCharge: original?.deliveryCharge ?? newBookingData.deliveryCharge,
          collectionCharge: original?.collectionCharge ?? newBookingData.collectionCharge,
          otherCharges: original?.otherCharges ?? newBookingData.otherCharges,
          additionalDriverCharge: original?.additionalDriverCharge ?? newBookingData.additionalDriverCharge,
          charges: [...(original?.charges || []), ...extensionCharge],
        };
        // "Extended Rent — Collect Now": record any amount taken during the
        // extension as a payment on the SAME booking (no separate invoice), so
        // it appends to Payment History and reduces the overall Balance Due.
        const extRentCollected = Number(newBookingData.amountCollected) || 0;
        // Transaction ID is mandatory for non-cash extension payments.
        if (extRentCollected > 0) {
          const refErr = validatePaymentReference(newBookingData.paymentMethod, newBookingData.referenceCode);
          if (refErr) { setWizardNotice(refErr); return; }
        }
        if (extRentCollected > 0) {
          const addedAt = (newBookingData.amountCollectedDate && newBookingData.amountCollectedTime)
            ? `${newBookingData.amountCollectedDate}T${newBookingData.amountCollectedTime}`
            : new Date().toISOString();
          extendUpdates.payments = [
            ...(original?.payments || []),
            // origin: "extension" is what lets computeBookingInvoice credit
            // this against the extension's own Balance specifically, instead
            // of the original booking's — see extensionPaid/extensionBalance
            // there.
            { id: `pay-${Date.now()}`, amount: extRentCollected, method: newBookingData.paymentMethod || "Cash", reference: (newBookingData.referenceCode || "").trim(), addedAt, by: actorName, origin: "extension" },
          ];
          historyEntries.push(auditEntry("payment", `${formatSGD(extRentCollected)} · ${newBookingData.paymentMethod || "Cash"}${newBookingData.referenceCode ? ` · ${newBookingData.referenceCode}` : ""} (extension rent)`));
        }
      }
      fleetData.updateBooking(editingBookingId, {
        ...editableFields,
        ...extendUpdates,
        ageGroup: getAgeGroup(newBookingData.age),
        history: [...(original?.history || []), ...historyEntries],
      });
      closeNewBookingModal();
      setActive("bookings");
      setDetailBookingId(editingBookingId);
      return;
    }

    // (Double-booking already checked as part of validateStep2 above.)
    // Advance is the first payment on this booking — same rule
    // as Record Payment later (Booking.jsx): it can never exceed what's owed.
    // (Advance-vs-total and payment date/time already checked by validateStep4 above.)
    const amountCollectedNow = Number(newBookingData.amountCollected) || 0;
    // Security deposit collection (deposit-first flow): when the deposit was
    // received, stamp a single collection timestamp. It's kept entirely separate
    // from `payments`/Balance Due (the deposit is refundable, not rental income)
    // — the same separation computeBookingInvoice already enforces.
    const depositAmount = Number(newBookingData.deductible) || 0;
    let depositCollectedAt;
    // How much of the deposit was actually taken now: blank field → the full
    // deposit; a number → that amount (clamped to the deposit). 0 / not collected
    // → nothing held yet. Persisted as depositPaid so the Grand Total math and
    // the return/refund cap both use what was really received (partial allowed).
    let depositPaid = 0;
    if (depositAmount > 0) {
      if (!newBookingData.depositCollectedDate || !newBookingData.depositCollectedTime) {
        setWizardNotice("Enter the Deposit Date & Time.");
        return;
      }
      depositPaid = String(newBookingData.depositPaid).trim() === ""
        ? depositAmount
        : Math.max(0, Math.min(Number(newBookingData.depositPaid) || 0, depositAmount));
      depositCollectedAt = `${newBookingData.depositCollectedDate}T${newBookingData.depositCollectedTime}`;
    }
    // Built explicitly here, once, as the booking's first Payment History
    // entry — computeBookingInvoice (Booking.jsx) then treats `payments` as
    // the sole source of truth, so recording a later payment via Record
    // Payment only ever appends to this array and never re-derives or
    // duplicates this entry.
    const initialPayments = amountCollectedNow > 0
      ? [{
          id: "initial",
          amount: amountCollectedNow,
          method: newBookingData.paymentMethod,
          reference: (newBookingData.referenceCode || "").trim(),
          addedAt: `${newBookingData.amountCollectedDate}T${newBookingData.amountCollectedTime}`,
          by: actorName,
        }]
      : [];
    // A started booking (pickup today or backdated) can be handed over right at
    // creation when staff filled Kilometer Out + Fuel Level in Review — it's
    // created Active with the Rental Agreement generated. Future-dated bookings
    // stay Confirmed until handed over on the pickup day.
    const startMs = newBookingData.start ? new Date(newBookingData.start).getTime() : NaN;
    const endMs = newBookingData.end ? new Date(newBookingData.end).getTime() : NaN;
    const hasStarted = !isNaN(startMs) && startMs <= Date.now();
    const hasEnded = !isNaN(endMs) && endMs < Date.now();
    // (Handover and return-reading validation already checked by validateStep5 above.)
    const wantsImmediateHandover = hasStarted &&
      (newBookingData.startingMileage !== "" || !!newBookingData.fuelLevel);
    const wantsCompleted = wantsImmediateHandover && hasEnded && newBookingData.mileageIn !== "";
    // Seed the audit log: a "created" entry, a "handover" entry when handed over
    // at creation, and a "returned" entry when recorded as completed. Payment is
    // derived from initialPayments below.
    const createHistory = [auditEntry("created", `${newBookingData.plate} · ${newBookingData.customer || "—"}`)];
    if (depositCollectedAt) {
      createHistory.push({
        ...auditEntry("deposit_collected", `Deposit ${formatSGD(depositPaid)}${depositPaid < depositAmount ? ` of ${formatSGD(depositAmount)} (partial)` : ""} · ${newBookingData.depositCollectedMethod}${newBookingData.depositReference ? ` · ${newBookingData.depositReference}` : ""}`),
        at: depositCollectedAt,
      });
    }
    if (wantsImmediateHandover) {
      createHistory.push(auditEntry("handover", `Odometer ${newBookingData.startingMileage} km${newBookingData.staffToCustomerKm !== "" ? ` · Staff→customer ${Number(newBookingData.staffToCustomerKm) || 0} km (internal)` : ""} · Fuel ${newBookingData.fuelLevel}`));
    }
    if (wantsCompleted) {
      const split = computeMileageSplit(newBookingData);
      createHistory.push(auditEntry("returned", `Final odo ${split.c} km · ${split.customerKm} customer / ${split.staffKm} staff km · ${split.totalKm} km total · Fuel ${newBookingData.fuelIn}`));
    }
    // Long-term monthly contract: normalise the numbers and build the
    // month-by-month rent schedule. Month 1 is marked paid when rent was
    // collected up front at confirmation (Security Deposit + 1st Month Rent).
    const createdBooking = fleetData.addBooking({
      ...newBookingData,
      ageGroup: getAgeGroup(newBookingData.age),
      // Future-dated (or started with no handover details): Confirmed. Started
      // with handover: Active. Backdated + return recorded: forceCompleted so
      // computeBookingStatus derives Completed/Closed.
      status: wantsImmediateHandover ? "Active" : "Confirmed",
      handoverAt: wantsImmediateHandover ? new Date(newBookingData.start).toISOString() : undefined,
      ...(wantsCompleted ? {
        forceCompleted: true,
        actualReturnAt: newBookingData.end,
        returnedAt: new Date().toISOString(),
      } : {}),
      createdAt: new Date().toISOString(),
      // Freeze the initial booking's Pick-up date/time/location so the Invoice
      // always shows the ORIGINAL pickup even after the booking is edited or
      // extended. Never overwritten later (not part of the edit's editableFields).
      originalPickupDate: newBookingData.pickupDate,
      originalPickupTime: newBookingData.pickupTime,
      originalPickup: newBookingData.pickup,
      // Persist the resolved Total Rental Amount (blank input → suggested total)
      // so the booking's invoice bills exactly what Pricing & Charges showed.
      rentalAmount: String(bookingRateCharge),
      // Deposit collection metadata (separate from `payments`). depositCollectedAt
      // is set only when the deposit was actually received at confirmation;
      // depositPaid is the amount really held (partial allowed).
      depositCollectedAt,
      depositPaid: String(depositPaid),
      history: createHistory,
      payments: initialPayments,
    });
    // Handover generates the Rental Agreement right away (it needs the
    // mileage/fuel/condition just captured); otherwise it waits until Vehicle
    // Handover happens from the booking's detail view.
    if (wantsImmediateHandover) {
      generateRentalAgreementPdf(createdBooking, selectedCar);
    }
    setCreatedBookingInfo({ booking: createdBooking, car: selectedCar });
  };

  // Called from the "Done" button that replaces "Confirm & Create Booking"
  // once a booking has been created — closes the modal and lands the user
  // on the Bookings screen with the new booking's Detail view open.
  const handleFinishBookingFlow = () => {
    const bookingId = createdBookingInfo?.booking?.id;
    closeNewBookingModal();
    if (bookingId) {
      setActive("bookings");
      setDetailBookingId(bookingId);
    }
  };

  // Vehicle Handover — now lives inside Step 5 (Review) of the Edit Booking
  // flow itself, rather than a separate modal. Validates Starting Mileage /
  // Fuel Level, flips the booking to Active, and generates the Rental
  // Agreement immediately (no extra click needed) — same fields/behavior the
  // old standalone handover modal used, just triggered from here instead.
  // Completed/Closed status derivation and payment logic are untouched.
  const handoverSavingRef = useRef(false);
  const handleCompleteHandover = async () => {
    if (!editingBookingId || handoverSavingRef.current) return;
    if (!can("Bookings", "edit")) {
      setWizardNotice("Your role does not have edit access to Bookings.");
      return;
    }
    const errors = validateHandoverFields();
    setFieldErrors(prev => ({ ...prev, startingMileage: undefined, staffToCustomerKm: undefined, fuelLevel: undefined, ...errors }));
    if (Object.keys(errors).length) return;
    const original = fleetData.bookings.find(b => b.id === editingBookingId);
    const car = fleetData.fleet.find(c => c.plate === newBookingData.plate);
    // Handover records the SAVED booking's car — it doesn't save the wizard's
    // other fields. A car change must go through Save Changes (which checks the
    // new car's dates and price) first, or the booking would keep the old car
    // while the Agreement showed the new one.
    if (original && newBookingData.plate !== original.plate) {
      setWizardNotice(`The car change from ${original.plate} to ${newBookingData.plate} isn't saved yet. Press Save Changes first, then complete the handover.`);
      return;
    }
    if (car?.status === "Maintenance") {
      setWizardNotice(`${car.plate} is under maintenance, so it can't be handed over. Choose another car and Save Changes first, or use Complete Maintenance in Fleet.`);
      return;
    }
    const updates = {
      status: "Active",
      startingMileage: newBookingData.startingMileage,
      staffToCustomerKm: newBookingData.staffToCustomerKm,
      fuelLevel: newBookingData.fuelLevel,
      vehicleCondition: newBookingData.vehicleCondition,
      handoverAt: new Date().toISOString(),
    };
    handoverSavingRef.current = true;
    try {
      await fleetData.handoverBooking(editingBookingId, updates);
    } catch (err) {
      setWizardNotice(err.message);
      return;
    } finally {
      handoverSavingRef.current = false;
    }
    // The Rental Agreement is generated right here, for the first time —
    // never at booking creation — since it needs the mileage/fuel/condition
    // just captured above, and only once the server has accepted the handover.
    generateRentalAgreementPdf({ ...original, ...updates }, car);
    closeNewBookingModal();
    setActive("bookings");
    setDetailBookingId(editingBookingId);
  };

  // Derived pricing for Step 3 (Pricing & Charges) — recomputed from
  // newBookingData on every render since it's cheap arithmetic; nothing here
  // is written back into state until Create Booking actually submits.
  // Duration → billing units. Under 24h bills per HOUR; otherwise per DAY with
  // days rounded UP (any part of a day counts as a full day).
  // Shared with the booking Overview (computeRentalDuration in useFleetData.js).
  const bookingDuration = computeRentalDuration(newBookingData.start, newBookingData.end);
  const bookingIsHourly = bookingDuration.isHourly;
  const bookingUnits = bookingDuration.units;
  const bookingUnitLabel = bookingDuration.unit;
  const bookingDays = bookingIsHourly ? 0 : bookingUnits; // kept for day-only labels
  // Suggested rate = the car's daily rate (Step 2); per hour it's that ÷ 24.
  const bookingSuggestedDaily = Number(newBookingData.rate) || 0;
  const bookingSuggestedUnitRate = bookingIsHourly ? bookingSuggestedDaily / 24 : bookingSuggestedDaily;
  const bookingSuggestedTotal = bookingSuggestedUnitRate * bookingUnits;
  // Total Rental Amount is the stored source of truth. Left blank it falls back
  // to the suggested total (so an untouched booking bills the suggested rate).
  const bookingRentalEntered = newBookingData.rentalAmount !== "" && newBookingData.rentalAmount != null;
  const bookingRateCharge = bookingRentalEntered ? (Number(newBookingData.rentalAmount) || 0) : bookingSuggestedTotal;
  // Pre-fill Total Rental Amount with the suggested total as a real, editable
  // value (instead of leaving the field blank behind a placeholder), and keep it
  // synced as the car/dates/rate change — until the user edits it. Because the
  // filled value always equals the suggested total, bookingRateCharge and every
  // downstream figure are identical to the old blank→suggested fallback.
  useEffect(() => {
    if (extendMode || rentalPrefillEditedRef.current) return;
    if (!(bookingSuggestedTotal > 0)) return;
    const desired = String(bookingSuggestedTotal);
    setNewBookingData(prev => (prev.rentalAmount === desired ? prev : { ...prev, rentalAmount: desired }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingSuggestedTotal, extendMode]);
  // Implied per-unit rate from the total in effect, and how it compares to the
  // suggested rate (positive = gain, negative = loss).
  const bookingImpliedUnitRate = bookingUnits > 0 ? bookingRateCharge / bookingUnits : 0;
  const bookingRatePct = bookingSuggestedUnitRate > 0
    ? ((bookingImpliedUnitRate - bookingSuggestedUnitRate) / bookingSuggestedUnitRate) * 100
    : 0;
  // Delivery Charge never applies when extending a booking, so it's forced to 0
  // in extend mode (and its field is hidden below) — the car is already with the
  // customer, there's nothing to deliver.
  const bookingDeliveryCharge = extendMode ? 0 : (Number(newBookingData.deliveryCharge) || 0);
  // Collection Charge and Other Charges DO count while extending — a genuine
  // new fee tied to this extension (e.g. a later collection, an extra
  // service) flows into the extension's own Grand Total same as the rental
  // does. Persisted as their own origin: "extension" charge lines (see
  // handleNewBookingSubmit's extend branch), same treatment as the
  // extension rental itself, so Balance Due picks them up correctly.
  const bookingCollectionCharge = Number(newBookingData.collectionCharge) || 0;
  const bookingOtherCharges = Number(newBookingData.otherCharges) || 0;
  // Additional Driver Charge stays excluded — a driver added at booking is
  // already priced into the original agreement; extending doesn't add one.
  const bookingAdditionalDriverCharge = extendMode ? 0 : (Number(newBookingData.additionalDriverCharge) || 0);
  // Security Deposit is refundable, not a rental charge — kept out of the
  // subtotal/VAT/total math and shown only as an informational figure
  // (Step 4 Payment, and later the Charges & Payment tab).
  const bookingDeductible = Number(newBookingData.deductible) || 0;
  const bookingVatRatePct = Number(newBookingData.vatRate) || 0;
  // Itemized charges added via "+ Add Charge" below — taxable ones go
  // through VAT with everything else, non-taxable ones are added flat on
  // top, matching how computeBookingInvoice treats origin: "booking" charges
  // once the booking is actually created.
  const bookingCharges = extendMode ? [] : (newBookingData.charges || []);
  // Extension days (Extend mode) = current period − original period, for labels.
  const bookingExtensionDays = extendMode ? extensionExtraDays(extendBaseline, newBookingData.start, newBookingData.end) : 0;
  const bookingChargesTaxableTotal = bookingCharges.filter(c => c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const bookingChargesNonTaxableTotal = bookingCharges.filter(c => !c.taxable).reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const bookingFixedSubtotal = bookingRateCharge + bookingDeliveryCharge + bookingCollectionCharge + bookingAdditionalDriverCharge + bookingOtherCharges;
  const bookingTaxableBase = bookingFixedSubtotal + bookingChargesTaxableTotal;
  const bookingSubtotal = bookingFixedSubtotal + bookingChargesTaxableTotal + bookingChargesNonTaxableTotal;
  const bookingVatAmount = bookingTaxableBase * (bookingVatRatePct / 100);
  const bookingTotal = bookingTaxableBase + bookingVatAmount + bookingChargesNonTaxableTotal;
  // Derived for Step 4 (Payment) / Step 5 (Review) — how much is still owed
  // after whatever's being collected right now. Clamped at 0 to match
  // Balance Due everywhere else in the app (Booking.jsx); overpayment itself
  // is blocked at submit time (see handleSubmitBooking) rather than shown
  // here as a negative number.
  const bookingAmountCollected = Number(newBookingData.amountCollected) || 0;
  const bookingBalance = Math.max(0, bookingTotal - bookingAmountCollected);

  return (
    <div style={{ display: "flex", minHeight: "100vh", background: C.bg, fontFamily: FONT_FAMILY, fontSize: 13, color: C.textPri }}>

      {/* A save the server refused after the screen already showed it (e.g.
          the car was booked by someone else a moment earlier) — the change
          has been rolled back by the resync, so say why. */}
      {fleetData.writeError && (
        <div role="alert" style={{ position: "fixed", top: 14, left: "50%", transform: "translateX(-50%)", zIndex: 400, width: "min(560px, calc(100vw - 24px))", display: "flex", gap: 10, alignItems: "flex-start", padding: "12px 14px", borderRadius: 10, background: C.redFaint, border: `1px solid ${C.red}`, color: C.red, fontSize: 12.5, fontWeight: 600, boxShadow: "0 10px 30px rgba(15,23,42,0.18)" }}>
          <span style={{ flex: 1 }}>Not saved: {fleetData.writeError}</span>
          <button onClick={fleetData.clearWriteError} aria-label="Dismiss" style={{ background: "none", border: "none", color: C.red, fontSize: 16, cursor: "pointer", lineHeight: 1 }}>✕</button>
        </div>
      )}

      {/* Backdrop behind the mobile drawer */}
      {isMobile && drawerOpen && (
        <div onClick={() => setDrawerOpen(false)} style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.45)", zIndex: 150 }} />
      )}

      {/* SIDEBAR — fixed on tablet/desktop, off-canvas drawer on mobile */}
      <aside style={{
        width: 220, background: C.navy, minHeight: "100vh", display: "flex", flexDirection: "column",
        position: "fixed", top: 0, left: 0, bottom: 0,
        zIndex: isMobile ? 200 : 100,
        transform: isMobile && !drawerOpen ? "translateX(-100%)" : "translateX(0)",
        transition: "transform 0.22s ease",
        boxShadow: isMobile && drawerOpen ? "0 0 40px rgba(0,0,0,0.4)" : "none",
      }}>
        {/* Logo */}
        <div style={{ padding: "18px 20px 14px", borderBottom: "1px solid rgba(255,255,255,0.08)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <img src="/logo.png" alt="FleetOpz logo" style={{ width: 32, height: 32, borderRadius: 8, objectFit: "cover", flexShrink: 0 }} />
            <div>
              <div style={{ color: "#fff", fontWeight: 700, fontSize: 15, letterSpacing: -0.3 }}>FleetOpz</div>
              <div style={{ color: C.tealLight, fontSize: 10, fontWeight: 500, letterSpacing: 1.5, textTransform: "uppercase" }}>Car Rental SaaS</div>
            </div>
          </div>
        </div>

        {/* Nav */}
        <nav style={{ flex: 1, overflowY: "auto", paddingBottom: 10, marginTop: 6 }}>
          <div style={{ padding: "10px 20px 4px", fontSize: 9, fontWeight: 600, letterSpacing: 1.8, color: "rgba(255,255,255,0.3)", textTransform: "uppercase" }}>Operations</div>
          {NAV.slice(0, 6).filter(n => canViewNav(n.id)).map(n => (
            <div key={n.id} id={`nav-${n.id}`} data-testid={`nav-${n.id}`} onClick={() => { setActive(n.id); setDrawerOpen(false); }}
              style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 20px", cursor: "pointer", fontSize: 12.5, fontWeight: active === n.id ? 600 : 400, color: active === n.id ? "#fff" : "rgba(255,255,255,0.55)", background: active === n.id ? "rgba(10,140,126,0.2)" : "transparent", borderLeft: `3px solid ${active === n.id ? C.tealLight : "transparent"}`, transition: "all 0.15s" }}>
              <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, flexShrink: 0 }}><n.icon size={16} strokeWidth={2} /></span>
              {n.label}
            </div>
          ))}

          <div style={{ padding: "10px 20px 4px", marginTop: 10, fontSize: 9, fontWeight: 600, letterSpacing: 1.8, color: "rgba(255,255,255,0.3)", textTransform: "uppercase" }}>Finance</div>
          {NAV.slice(6, 10).filter(n => canViewNav(n.id)).map(n => (
            <div key={n.id} id={`nav-${n.id}`} data-testid={`nav-${n.id}`} onClick={() => { setActive(n.id); setDrawerOpen(false); }}
              style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 20px", cursor: "pointer", fontSize: 12.5, fontWeight: active === n.id ? 600 : 400, color: active === n.id ? "#fff" : "rgba(255,255,255,0.55)", background: active === n.id ? "rgba(10,140,126,0.2)" : "transparent", borderLeft: `3px solid ${active === n.id ? C.tealLight : "transparent"}`, transition: "all 0.15s" }}>
              <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, flexShrink: 0 }}><n.icon size={16} strokeWidth={2} /></span>
              {n.label}
            </div>
          ))}

          <div style={{ padding: "10px 20px 4px", marginTop: 10, fontSize: 9, fontWeight: 600, letterSpacing: 1.8, color: "rgba(255,255,255,0.3)", textTransform: "uppercase" }}>System</div>
          {NAV.slice(10).map(n => (
            <div key={n.id} id={`nav-${n.id}`} data-testid={`nav-${n.id}`} onClick={() => { setActive(n.id); setDrawerOpen(false); }}
              style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 20px", cursor: "pointer", fontSize: 12.5, fontWeight: active === n.id ? 600 : 400, color: active === n.id ? "#fff" : "rgba(255,255,255,0.55)", background: active === n.id ? "rgba(10,140,126,0.2)" : "transparent", borderLeft: `3px solid ${active === n.id ? C.tealLight : "transparent"}`, transition: "all 0.15s" }}>
              <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, flexShrink: 0 }}><n.icon size={16} strokeWidth={2} /></span>
              <span style={{ flex: 1 }}>{n.label}</span>
              {n.badge && <span style={{ background: C.red, color: "#fff", fontSize: 9, padding: "1px 6px", borderRadius: 10, fontWeight: 700 }}>{n.badge}</span>}
            </div>
          ))}
        </nav>

        {/* User footer — shows the real logged-in user + logout */}
        <div style={{ padding: "14px 20px", borderTop: "1px solid rgba(255,255,255,0.08)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ width: 30, height: 30, borderRadius: "50%", background: C.teal, color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700 }}>
              {(user?.name || "?").trim().split(/\s+/).map(w => w[0]).slice(0, 2).join("").toUpperCase()}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: "#fff", fontSize: 12, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{user?.name || "User"}</div>
              <div style={{ color: "rgba(255,255,255,0.4)", fontSize: 10 }}>{currentUserRole}</div>
            </div>
            <button onClick={logout} title="Sign out"
              style={{ background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.15)", color: "rgba(255,255,255,0.7)", fontSize: 10.5, fontWeight: 600, padding: "5px 9px", borderRadius: 7, cursor: "pointer" }}>
              Logout
            </button>
          </div>
        </div>
      </aside>

      {/* MAIN — the global top header bar was removed; each module renders its
          own content straight from the top. The car/month filters that lived in
          that bar went with it: the Dashboard now shows the current month and
          Bookings shows all cars / all months (its own status filters remain). */}
      <main style={{ marginLeft: isMobile ? 0 : 220, flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
        {/* Mobile top bar with hamburger — opens the sidebar drawer */}
        {isMobile && (
          <div style={{ position: "sticky", top: 0, zIndex: 90, display: "flex", alignItems: "center", gap: 12, padding: "10px 16px", background: C.navy, color: "#fff" }}>
            <button onClick={() => setDrawerOpen(true)} aria-label="Open menu"
              style={{ background: "rgba(255,255,255,0.1)", border: "1px solid rgba(255,255,255,0.2)", color: "#fff", fontSize: 18, lineHeight: 1, padding: "3px 10px", borderRadius: 8, cursor: "pointer" }}>☰</button>
            <div style={{ fontWeight: 700, fontSize: 15 }}>FleetOpz</div>
          </div>
        )}
        {/* Content — never scrolls horizontally (wide tables scroll in their
            own containers); prevents any stray element forcing a sideways page. */}
        <div style={{ flex: 1, overflowY: "auto", overflowX: "hidden", padding: isMobile ? "16px" : "24px", minWidth: 0 }}>
          {/* Page-level access guard — mirrors the sidebar filter above, so a
              tab reached any other way (a dashboard link, a deep-link left
              over from before a permission was revoked, etc.) can never show
              content the current role's View permission doesn't allow. */}
          {canViewNav(active) ? TAB_CONTENT[active] : (
            <div style={{ maxWidth: 420, margin: "60px auto", textAlign: "center" }}>
              <div style={{ width: 48, height: 48, borderRadius: "50%", background: C.redFaint, color: C.red, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, margin: "0 auto 14px" }}>🔒</div>
              <div style={{ fontSize: 15, fontWeight: 700, color: C.navy, marginBottom: 6 }}>Access restricted</div>
              <div style={{ fontSize: 12.5, color: C.textMuted, lineHeight: 1.5 }}>
                Your role ({currentUserRole}) doesn't have view access to this page. Ask an Admin to grant it under User Management → Role &amp; Permission.
              </div>
            </div>
          )}
        </div>
      </main>

      {/* NEW BOOKING MODAL — large, near-fullscreen 2-step wizard (custom
          overlay rather than the shared <Modal>, so it can be sized to match
          Fleet's large wizard-style modal instead of the small centered
          popup <Modal> renders elsewhere). */}
      {showNewBooking && (
        <>
          <style>{`
            @keyframes bookingWizardFade { from { opacity: 0; } to { opacity: 1; } }
            @keyframes bookingWizardPop { from { opacity: 0; transform: translate(-50%, -50%) scale(0.97); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
          `}</style>
          {/* Backdrop click no longer closes the wizard — close only via ✕ — so an
              accidental outside click never discards a half-entered booking. */}
          <div style={{ position: "fixed", inset: 0, background: "rgba(15, 23, 42, 0.35)", zIndex: 200, animation: "bookingWizardFade 0.15s ease" }} />
          <div style={{
            position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)",
            width: "94vw", maxWidth: 820, height: "90vh", maxHeight: 880,
            background: C.surface, zIndex: 201, display: "flex", flexDirection: "column",
            border: `1px solid ${C.border}`, borderRadius: 14,
            boxShadow: "0 24px 60px rgba(15, 23, 42, 0.25)", animation: "bookingWizardPop 0.18s cubic-bezier(.2,.8,.2,1)",
            overflow: "hidden",
          }}>
            {/* Submit-time notice — replaces window.alert() with a dialog
                styled like the rest of the app, not the browser's own
                "<site> says" chrome. */}
            {wizardNotice && (
              <>
                <div style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.45)", zIndex: 300 }} />
                <div role="dialog" aria-modal="true" style={{ position: "fixed", top: "50%", left: "50%", transform: "translate(-50%,-50%)", width: "min(420px, 92vw)", background: C.surface, borderRadius: 14, zIndex: 301, boxShadow: "0 20px 60px rgba(15,23,42,0.35)", padding: 24, textAlign: "center", boxSizing: "border-box" }}>
                  <div style={{ width: 44, height: 44, borderRadius: "50%", background: C.amberFaint, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, margin: "0 auto 14px" }}>⚠️</div>
                  <div style={{ fontSize: 13.5, color: C.textPri, lineHeight: 1.5, marginBottom: 20 }}>{wizardNotice}</div>
                  <Btn primary onClick={() => setWizardNotice("")} style={{ minWidth: 100 }}>OK</Btn>
                </div>
              </>
            )}
            {/* Header */}
            <div style={{ padding: "18px 24px 16px", borderBottom: `1px solid ${C.border}`, flexShrink: 0 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                <div style={{ fontSize: 17, fontWeight: 700, color: C.navy }}>{extendMode ? `Extend Booking — ${editingBookingId}` : editingBookingId ? `Edit Booking — ${editingBookingId}` : "New Booking"}</div>
                <button onClick={closeNewBookingModal} aria-label="Close" style={{ background: "none", border: "none", fontSize: 18, color: C.textMuted, cursor: "pointer", lineHeight: 1, padding: 4 }}>✕</button>
              </div>
              {extendMode && (
                <div style={{ marginTop: 12, padding: "10px 14px", borderRadius: 10, background: "#E7F3EC", border: "1px solid #10B98155", fontSize: 12.5, color: "#1B5E20", lineHeight: 1.55 }}>
                  🔁 <b>Extending this booking.</b> Change the drop-off date below — the <b>Total Rental Amount</b> recalculates automatically (original price + extra days at the daily rate) and the extra rent flows into the Balance Due. You can still fine-tune it on <b>Pricing &amp; Charges</b>. The security deposit was already collected and <b>will not be charged again</b>.
                </div>
              )}
              {/* Horizontally scrollable on narrow screens so the 5 step labels never
                  clip — the modal shell itself has overflow:hidden, so without this
                  the step row would be cut off on mobile instead of scrolling. */}
              {customerOnlyEdit && (
                <div style={{ marginTop: 12, padding: "9px 14px", borderRadius: 10, background: C.bg, border: `1px solid ${C.border}`, fontSize: 12, color: C.textSec }}>
                  🔒 This booking is Active. Only the Customer Details can be edited.
                </div>
              )}
              <div style={{ display: "flex", alignItems: "center", marginTop: 16, overflowX: "auto", paddingBottom: 2 }}>
                {BOOKING_STEP_LABELS.flatMap((label, i) => {
                  const stepNum = i + 1;
                  const isActive = stepNum === bookingStep;
                  const stepEl = (
                    <div key={`step-${stepNum}`} title={customerOnlyEdit && stepNum > 1 ? "Locked for Active bookings" : undefined} style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, opacity: customerOnlyEdit && stepNum > 1 ? 0.4 : 1 }}>
                      <div style={{
                        width: 26, height: 26, borderRadius: "50%", flexShrink: 0,
                        display: "flex", alignItems: "center", justifyContent: "center",
                        fontSize: 12, fontWeight: 700,
                        background: isActive ? C.teal : C.bg,
                        color: isActive ? "#fff" : C.textMuted,
                        border: isActive ? "none" : `1px solid ${C.border}`,
                      }}>
                        {stepNum}
                      </div>
                      <div style={{ fontSize: 13.5, fontWeight: isActive ? 700 : 500, color: isActive ? C.navy : C.textMuted, whiteSpace: "nowrap" }}>
                        {label}
                      </div>
                    </div>
                  );
                  const connectorEl = stepNum < BOOKING_STEP_COUNT
                    ? <div key={`connector-${stepNum}`} style={{ flex: 1, height: 2, background: C.border, margin: "0 10px", minWidth: 12 }} />
                    : null;
                  return connectorEl ? [stepEl, connectorEl] : [stepEl];
                })}
              </div>
            </div>

            {/* Body */}
            <div style={{ flex: 1, overflowY: "auto", padding: "22px 24px" }}>
              {bookingStep === 1 ? (
                <>
                  <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, marginBottom: 16 }}>👤 Customer Information</div>

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14, alignItems: "start" }}>
                  <div>
                    <label style={bookingFieldLabelStyle}>IC Number <span style={{ color: C.red }}>*</span></label>
                    <input
                      type="text"
                      value={newBookingData.ic}
                      onChange={(e) => { clearFieldError("ic"); handleICInputChange(e); }}
                      onBlur={handleICBlur}
                      placeholder=" S8901234A"
                      style={bookingFieldInputStyle(false, !!fieldErrors.ic || !!findRestrictedLicense(newBookingData.ic))}
                    />
                    {matchedCustomer && (
                      <div style={{ fontSize: 10.5, color: C.teal, marginTop: 5, fontWeight: 600 }}>
                        ✓ Existing customer found — details auto-filled below and stay editable, so you can update anything before continuing.
                      </div>
                    )}
                    <FieldErr msg={fieldErrors.ic || (findRestrictedLicense(newBookingData.ic) ? RESTRICTED_IC_ERROR : "")} />
                  </div>
                  <div>
                    <label style={bookingFieldLabelStyle}>Customer Name <span style={{ color: C.red }}>*</span></label>
                    <input
                      type="text"
                      value={newBookingData.customer}
                      onChange={(e) => {
                        clearFieldError("customer");
                        setNewBookingData({ ...newBookingData, customer: e.target.value });
                      }}
                      placeholder=" Ahmed Al Mansoori"
                      style={bookingFieldInputStyle(false, !!fieldErrors.customer)}
                    />
                    <FieldErr msg={fieldErrors.customer} />
                  </div>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14, alignItems: "start" }}>
                  <div>
                    <label style={bookingFieldLabelStyle}>Contact Number <span style={{ color: C.red }}>*</span></label>
                    <div style={{ display: "flex", gap: 8 }}>
                      <select
                        value={newBookingData.contactCountryCode}
                        onChange={(e) => {
                          const newCode = e.target.value;
                          const requiredDigits = contactDigitsRequired(newCode);
                          // Re-clamp whatever digits are already typed to the new
                          // country's length, and re-validate immediately against
                          // it rather than waiting for the next blur — switching
                          // country is itself a reason to re-check.
                          const clamped = newBookingData.contact.slice(0, requiredDigits);
                          setNewBookingData({ ...newBookingData, contactCountryCode: newCode, contact: clamped });
                          if (clamped && clamped.length !== requiredDigits) {
                            setContactError(`Contact number must be exactly ${requiredDigits} digits`);
                          } else {
                            setContactError("");
                          }
                        }}
                        style={{
                          ...bookingFieldInputStyle(false),
                          width: 120,
                          flex: "0 0 auto",
                          cursor: "pointer",
                        }}
                      >
                        {CONTACT_COUNTRY_CODES.map(c => (
                          <option key={c.code} value={c.code}>
                            {c.flag} {c.code}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        value={newBookingData.contact}
                        onChange={(e) => {
                          const requiredDigits = contactDigitsRequired(newBookingData.contactCountryCode);
                          const v = e.target.value.replace(/\D/g, "").slice(0, requiredDigits);
                          setNewBookingData({ ...newBookingData, contact: v });
                          // Clear a stale error as soon as the value looks valid again;
                          // don't nag mid-typing otherwise — full validation happens on
                          // blur and on Next, same as elsewhere in this form.
                          if (contactError && (v === "" || v.length === requiredDigits)) setContactError("");
                        }}
                        onBlur={() => {
                          const requiredDigits = contactDigitsRequired(newBookingData.contactCountryCode);
                          if (newBookingData.contact && newBookingData.contact.length !== requiredDigits) {
                            setContactError(`Contact number must be exactly ${requiredDigits} digits`);
                          }
                        }}
                        placeholder=" e.g. 98765432"
                        style={{
                          ...bookingFieldInputStyle(false),
                          flex: 1,
                          ...(contactError ? { border: `1px solid ${C.red}` } : {}),
                        }}
                      />
                    </div>
                    <div style={{ fontSize: 10.5, color: C.textMuted, marginTop: 5 }}>
                      {contactDigitsRequired(newBookingData.contactCountryCode)} digits required
                    </div>
                    {contactError && (
                      <div style={{ fontSize: 11, color: C.red, marginTop: 3 }}>{contactError}</div>
                    )}
                  </div>

                

                  <div>
                      <label style={bookingFieldLabelStyle}>Driving License Number <span style={{ color: C.red }}>*</span></label>
                      <input
                        type="text"
                        value={newBookingData.license}
                        onChange={(e) => { clearFieldError("license"); setNewBookingData({ ...newBookingData, license: e.target.value.toUpperCase() }); }}
                        placeholder="Same as IC Number"
                        style={bookingFieldInputStyle(false,
                          !!(newBookingData.license.trim() && !isValidEmiratesIdOrPassport(newBookingData.license))
                          || (!newBookingData.license.trim() && !!fieldErrors.license)
                          || !!findRestrictedLicense(newBookingData.license)
                          || localLicenseMismatch())}
                      />
                      {!newBookingData.license.trim() && fieldErrors.license ? (
                        <FieldErr msg={fieldErrors.license} />
                      ) : newBookingData.license.trim() && !isValidEmiratesIdOrPassport(newBookingData.license) ? (
                        <div style={{ fontSize: 10.5, color: C.red, marginTop: 5, fontWeight: 600 }}>
                          Enter a valid Driving License Number (same as the IC Number)
                        </div>
                      ) : findRestrictedLicense(newBookingData.license) ? (
                        <div style={{ fontSize: 10.5, color: C.red, marginTop: 5, fontWeight: 600 }}>
                          {RESTRICTED_LICENSE_ERROR}
                        </div>
                      ) : localLicenseMismatch() ? (
                        <div style={{ fontSize: 10.5, color: C.red, marginTop: 5, fontWeight: 600 }}>
                          {LOCAL_LICENSE_MISMATCH_ERROR}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14, alignItems: "start" }}>
                  <div>
                      <label style={bookingFieldLabelStyle}>Customer Type</label>
                      <select
                        value={newBookingData.customerType}
                        onChange={(e) => setNewBookingData({ ...newBookingData, customerType: e.target.value })}
                        style={bookingFieldInputStyle(false)}
                      >
                        {CUSTOMER_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </div>
                  <div>
                      <label style={bookingFieldLabelStyle}>Age <span style={{ color: C.red }}>*</span></label>
                      <input
                        type="number"
                        min="0"
                        value={newBookingData.age}
                        onChange={(e) => {
                          // Digits only, capped at 3 characters — the valid
                          // range (18-100) never needs more than 3 digits, so
                          // this also blocks an excessively long typed value.
                          const v = e.target.value.replace(/\D/g, "").slice(0, 3);
                          clearFieldError("age");
                          setNewBookingData({ ...newBookingData, age: v });
                        }}
                        placeholder="e.g., 32"
                        style={bookingFieldInputStyle(false, !!fieldErrors.age)}
                      />
                      {newBookingData.age !== "" && (
                        <div style={{ fontSize: 10.5, color: C.textMuted, marginTop: 5, fontWeight: 600 }}>
                          Age Group: {getAgeGroup(newBookingData.age)}
                        </div>
                      )}
                      <FieldErr msg={fieldErrors.age} />
                    </div>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14, alignItems: "start" }}>
                  <div>
                      <label style={bookingFieldLabelStyle}>Driving Experience (years) <span style={{ color: C.red }}>*</span></label>
                      <input
                        type="number"
                        min="0"
                        value={newBookingData.drivingExperience}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v !== "" && Number(v) < 0) return;
                          clearFieldError("drivingExperience");
                          setNewBookingData({ ...newBookingData, drivingExperience: v });
                        }}
                        placeholder="e.g., 5"
                        style={bookingFieldInputStyle(false, !!fieldErrors.drivingExperience)}
                      />
                      <FieldErr msg={fieldErrors.drivingExperience} />
                    </div>
                  <div>
                    <label style={bookingFieldLabelStyle}>Rental / Home Address</label>
                    <input
                      type="text"
                      value={newBookingData.address}
                      onChange={(e) => {
                        clearFieldError("address");
                        setNewBookingData({ ...newBookingData, address: e.target.value });
                      }}
                      placeholder=" 02-81 Pandan Gardens, Block 410, Singapore"
                      style={bookingFieldInputStyle(false, !!fieldErrors.address)}
                    />
                    {/* No maxLength on the input itself — typing past the limit
                        must show an error and block Next, not silently stop
                        accepting keystrokes or truncate a pasted address. */}
                    <div style={{ fontSize: 10, color: newBookingData.address.length > ADDRESS_MAX_LENGTH ? C.red : C.textMuted, marginTop: 4, textAlign: "right" }}>
                      {newBookingData.address.length}/{ADDRESS_MAX_LENGTH}
                    </div>
                    <FieldErr msg={fieldErrors.address} />
                  </div>
                  </div>
                </>
              ) : bookingStep === 2 ? (
                <>
                  <Select
                    label="Car (Plate)"
                    value={newBookingData.plate}
                    // Once handed over, the car is with the customer — swapping
                    // it is Change Car's job (it records both cars' readings).
                    disabled={!!editingBookingId && !!fleetData.bookings.find(b => b.id === editingBookingId)?.handoverAt}
                    title={editingBookingId && fleetData.bookings.find(b => b.id === editingBookingId)?.handoverAt ? "Handed over — use Change Car on the booking to swap the car" : undefined}
                    onChange={(e) => {
                      const plate = e.target.value;
                      const car = fleetData.fleet.find(c => c.plate === plate);
                      clearFieldError("plate");
                      setNewBookingData({ ...newBookingData, plate, rate: car && car.targetRate ? car.targetRate : "" });
                    }}
                    options={
                      fleetData.fleet.length > 0
                        // A car under maintenance can't be picked for a new booking.
                        ? fleetData.fleet.map(c => (!editingBookingId && c.status === "Maintenance"
                          ? { value: c.plate, label: `${c.plate} — under maintenance`, disabled: true }
                          : { value: c.plate, label: c.plate }))
                        : [{ value: "", label: "No cars in fleet" }]
                    }
                  />
                  <FieldErr msg={fieldErrors.plate} />

                  {/* Derived directly from fleetData.fleet + the currently selected
                      plate on every render (no separate state to fall out of sync) —
                      so it always reflects the live status and swaps instantly when
                      a different car is picked. Also carries the "no target rate"
                      note (moved inline from an alert on selection) whenever the
                      selected car has none set. */}
                  {newBookingData.plate && (() => {
                    const car = fleetData.fleet.find(c => c.plate === newBookingData.plate);
                    if (!car) return null;
                    return (
                      <>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "-8px 0 8px" }}>
                          <span style={{ fontSize: 11, color: C.textMuted }}>Current Status:</span>
                          <StatusTag status={car.status} />
                        </div>
                        {!car.targetRate && (
                          <div style={{ fontSize: 10.5, color: C.red, fontWeight: 600, margin: "-4px 0 16px" }}>
                            No target rental rate set for {car.plate}. Please set a target rate in Fleet before booking this car.
                          </div>
                        )}
                        {/* Editing/extending an existing booking on this plate is
                            never blocked here — only starting a new one is. */}
                        {!editingBookingId && car.status === "Maintenance" && (
                          <div style={{ fontSize: 10.5, color: C.red, fontWeight: 600, margin: "-4px 0 16px" }}>
                            🔧 {car.plate} is currently under maintenance and unavailable for booking. Use Complete Maintenance in Fleet once it's ready.
                          </div>
                        )}
                        {!editingBookingId && car.status !== "Maintenance" && (() => {
                          const issue = coeInsuranceIssue(car, newBookingData.returnDate);
                          return issue && (
                            <div style={{ fontSize: 10.5, color: C.red, fontWeight: 600, margin: "-4px 0 16px" }}>
                              ⚠️ {coeInsuranceMessage(issue)}
                            </div>
                          );
                        })()}
                      </>
                    );
                  })()}

                  <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, margin: "18px 0 14px" }}>📅 Rental Period</div>

                  {newBookingData.plate ? (
                    <div ref={calendarWrapRef} style={{ position: "relative" }}>
                    {/* MakeMyTrip-style summary cards: click a card to open its
                        calendar as a dropdown (no scrolling); nights chip between. */}
                    <div style={{ display: "flex", alignItems: "stretch", gap: 10 }}>
                      <TravelDateCard caption="Pickup" iso={newBookingData.pickupDate}
                        locked={extendMode}
                        active={openCalendar === "pickup"}
                        onClick={() => setOpenCalendar(openCalendar === "pickup" ? null : "pickup")}
                        timeValue={newBookingData.pickupTime}
                        onTimeChange={(pickupTime) => setNewBookingData(prev => ({ ...prev, pickupTime, start: combineDateTime(prev.pickupDate, pickupTime) }))}
                        timeStyle={bookingFieldInputStyle(false)} />
                      {(() => {
                        // Duration from the exact selected pickup/return date+time
                        // (bookingUnits/bookingUnitLabel are derived from start/end,
                        // which include the times) — shows real hours/days rather
                        // than the old date-only "nights" that read 0 for same-day
                        // and sub-24h rentals. This is the same figure pricing uses.
                        const hasDuration = !!newBookingData.start && !!newBookingData.end && bookingUnits > 0;
                        const durLabel = hasDuration ? `${bookingUnits} ${bookingUnitLabel}${bookingUnits === 1 ? "" : "s"}` : "→";
                        return (
                          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "0 4px", minWidth: 56 }}>
                            <div style={{ fontSize: 11, fontWeight: 700, color: hasDuration ? C.teal : C.textMuted, background: hasDuration ? C.tealFaint : "transparent", borderRadius: 20, padding: "3px 10px", whiteSpace: "nowrap" }}>
                              {durLabel}
                            </div>
                          </div>
                        );
                      })()}
                      <TravelDateCard caption="Return" iso={newBookingData.returnDate}
                        active={openCalendar === "return"}
                        onClick={() => setOpenCalendar(openCalendar === "return" ? null : "return")}
                        timeValue={newBookingData.returnTime}
                        onTimeChange={(returnTime) => { clearFieldError("returnTime"); setNewBookingData(prev => ({ ...prev, returnTime, end: combineDateTime(prev.returnDate, returnTime) })); }}
                        timeStyle={bookingFieldInputStyle(false, !!fieldErrors.returnTime)} />
                    </div>

                    {/* Calendar popover — only the clicked card's calendar shows,
                        as a dropdown that closes on select or outside click. */}
                    {openCalendar && (
                      <div style={{ position: "absolute", top: "100%", marginTop: 8, zIndex: 50, width: "min(360px, 100%)", maxHeight: "min(58vh, 380px)", overflowY: "auto", overflowX: "hidden", ...(openCalendar === "return" ? { right: 0 } : { left: 0 }) }}>
                        {openCalendar === "pickup" ? (
                          <SingleDateCalendar
                            label="Pickup Date"
                            car={fleetData.fleet.find(c => c.plate === newBookingData.plate)}
                            bookings={calendarBookings}
                            // A new booking can't start in the past; an existing one
                            // being edited keeps its own (possibly past) pickup.
                            allowPast={!!editingBookingId}
                            selectedDate={newBookingData.pickupDate}
                            rangeStart={newBookingData.pickupDate}
                            rangeEnd={newBookingData.returnDate}
                            onSelect={(iso, availableFrom) => {
                              setNewBookingData(prev => {
                                // If the existing return date is now before the new
                                // pickup date, clear it — it's no longer valid.
                                const returnDate = prev.returnDate && prev.returnDate < iso ? "" : prev.returnDate;
                                // On a turnover pickup day the car only frees up at
                                // availableFrom (e.g. 10:00) — default the pickup time
                                // to that so the booking doesn't overlap the returning
                                // rental. Leave a time the user already set that's at
                                // or after the return time untouched.
                                let pickupTime = prev.pickupTime;
                                if (availableFrom && (!pickupTime || pickupTime < availableFrom)) pickupTime = availableFrom;
                                return {
                                  ...prev,
                                  pickupDate: iso,
                                  returnDate,
                                  pickupTime,
                                  start: combineDateTime(iso, pickupTime),
                                  end: combineDateTime(returnDate, prev.returnTime),
                                };
                              });
                              // If a valid return date remains, close; otherwise jump
                              // straight to the return calendar (MakeMyTrip flow).
                              const keepsReturn = newBookingData.returnDate && !(newBookingData.returnDate < iso);
                              setOpenCalendar(keepsReturn ? null : "return");
                            }}
                            onClear={() => {
                              setNewBookingData(prev => ({ ...prev, pickupDate: "", returnDate: "", start: "", end: "" }));
                            }}
                          />
                        ) : (
                          <SingleDateCalendar
                            label="Return Date"
                            // Extend carries no Maintenance restriction.
                            car={(() => {
                              const c = fleetData.fleet.find(x => x.plate === newBookingData.plate);
                              return extendMode && c?.status === "Maintenance" ? { ...c, status: "Available" } : c;
                            })()}
                            bookings={calendarBookings}
                            allowPast={!!editingBookingId}
                            selectedDate={newBookingData.returnDate}
                            // Extending can only move the return date later —
                            // never before the date already agreed — so the
                            // floor is the booking's original return date, not
                            // the (now-locked) pickup date used for a new booking.
                            minDate={extendMode && extendBaseline?.origEnd ? extendBaseline.origEnd.slice(0, 10) : newBookingData.pickupDate}
                            rangeStart={newBookingData.pickupDate}
                            rangeEnd={newBookingData.returnDate}
                            onSelect={(iso) => {
                              setNewBookingData(prev => ({
                                ...prev,
                                returnDate: iso,
                                end: combineDateTime(iso, prev.returnTime),
                              }));
                              setOpenCalendar(null);
                            }}
                            onClear={() => {
                              setNewBookingData(prev => ({ ...prev, returnDate: "", end: "" }));
                            }}
                          />
                        )}
                      </div>
                    )}
                    </div>
                  ) : (
                    <div style={{ fontSize: 12, color: C.textMuted, padding: "10px 0" }}>Select a car above to see its availability and pick rental dates.</div>
                  )}
                  {/* While extending, Pickup is locked, so the date message belongs
                      to the Return card: show it directly under that card (the
                      right half of the row, past the duration chip). */}
                  {extendMode ? (
                    <div style={{ display: "flex", justifyContent: "flex-end" }}>
                      <div style={{ width: "calc(50% - 42px)", minWidth: 0 }}><FieldErr msg={fieldErrors.dates} /></div>
                    </div>
                  ) : (
                    <FieldErr msg={fieldErrors.dates} />
                  )}

                  {/* Instant availability check — re-evaluates on every
                      render, so it reacts immediately to a plate or date
                      change rather than waiting for Next/Submit. excludeBookingId
                      is editingBookingId (undefined when creating new), so a
                      booking never conflicts with its own current dates. */}
                  {(() => {
                    if (!newBookingData.plate || !newBookingData.start || !newBookingData.end) return null;
                    if (new Date(newBookingData.end) <= new Date(newBookingData.start)) return null;
                    const conflict = fleetData.checkBookingConflict(newBookingData.plate, newBookingData.start, newBookingData.end, editingBookingId);
                    if (!conflict) return null;
                    return (
                      <div style={{ marginTop: 12, padding: "10px 12px", borderRadius: 8, border: `1px solid ${C.red}55`, background: `${C.red}0f`, fontSize: 11.5, color: C.red, fontWeight: 600 }}>
                        ⚠️ {buildAvailabilityConflictMessage(conflict, newBookingData.start)}
                      </div>
                    );
                  })()}

                  <FieldErr msg={fieldErrors.returnTime} />

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginTop: 14 }}>
                    <div>
                      <Input
                        label={extendMode ? "Pickup Location 🔒 Fixed" : "Pickup Location"}
                        value={newBookingData.pickup}
                        onChange={(e) => {
                          if (extendMode) return; // pickup location is frozen while extending
                          clearFieldError("pickup");
                          setNewBookingData({ ...newBookingData, pickup: e.target.value });
                        }}
                        placeholder="Dubai Marina"
                        readOnly={extendMode}
                        title={extendMode ? "Pickup location is fixed while extending" : undefined}
                        style={extendMode ? { background: C.bg, color: C.textMuted, cursor: "not-allowed" } : undefined}
                      />
                      <FieldErr msg={fieldErrors.pickup} />
                    </div>
                    <div>
                      <Input
                        label="Drop Location (optional)"
                        value={newBookingData.drop}
                        onChange={(e) => {
                          clearFieldError("drop");
                          setNewBookingData({ ...newBookingData, drop: e.target.value });
                        }}
                        placeholder="Downtown Dubai"
                      />
                      <FieldErr msg={fieldErrors.drop} />
                    </div>
                  </div>

                  {/* Daily Rate input removed from Booking Details — the car's
                      suggested daily rate (targetRate) is still auto-filled into
                      `rate` on car select and used as the baseline for the
                      Total Rental Amount's gain/loss in Pricing & Charges. */}

                  {/* Additional Drivers — optional, one or more people besides the
                      main customer who are permitted to drive during this rental.
                      Adding at least one driver here surfaces the Additional
                      Driver Charge field further down in Step 3 (Pricing &
                      Charges) — a single manual fee amount, not per-driver. */}
                  <div style={{ marginTop: 10, marginBottom: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: C.navy }}>🧑‍🤝‍🧑 Additional Drivers <span style={{ fontWeight: 400, color: C.textMuted, fontSize: 11 }}>(optional)</span></div>
                      <button
                        type="button"
                        onClick={() => setNewBookingData({
                          ...newBookingData,
                          additionalDrivers: [...newBookingData.additionalDrivers, { id: `${Date.now()}`, name: "", license: "", licenseExpiry: "", contact: "", contactCountryCode: newBookingData.contactCountryCode || "+65" }],
                        })}
                        style={{ fontSize: 11.5, fontWeight: 600, color: C.teal, background: "none", border: `1px solid ${C.teal}`, borderRadius: 7, padding: "5px 10px", cursor: "pointer" }}
                      >
                        + Add Driver
                      </button>
                    </div>

                    {newBookingData.additionalDrivers.map((driver, idx) => (
                      <div key={driver.id} style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "12px 14px", marginBottom: 10, background: C.bg }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                          <div style={{ fontSize: 11.5, fontWeight: 700, color: C.textSec }}>Driver {idx + 1}</div>
                          <button
                            type="button"
                            onClick={() => removeDriver(driver.id)}
                            style={{ fontSize: 10.5, fontWeight: 600, color: C.red, background: "none", border: "none", cursor: "pointer" }}
                          >
                            Remove
                          </button>
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
                          <div>
                            <label style={bookingFieldLabelStyle}>Name <span style={{ color: C.red }}>*</span></label>
                            <input
                              id={driverErrorKey(driver.id, "name")}
                              type="text"
                              value={driver.name}
                              onChange={(e) => updateDriverField(driver.id, { name: e.target.value }, "name")}
                              onBlur={() => checkDriverFieldOnBlur(driver, "name")}
                              placeholder="Driver's full name"
                              style={bookingFieldInputStyle(false, !!fieldErrors[driverErrorKey(driver.id, "name")])}
                            />
                            <FieldErr msg={fieldErrors[driverErrorKey(driver.id, "name")]} />
                          </div>
                          <div>
                            <label style={bookingFieldLabelStyle}>Driving License No. <span style={{ color: C.red }}>*</span></label>
                            <input
                              id={driverErrorKey(driver.id, "license")}
                              type="text"
                              value={driver.license}
                              onChange={(e) => updateDriverField(driver.id, { license: e.target.value.toUpperCase() }, "license")}
                              onBlur={() => checkDriverFieldOnBlur(driver, "license")}
                              placeholder="Same format as IC, e.g. S1234567A"
                              style={bookingFieldInputStyle(false, !!fieldErrors[driverErrorKey(driver.id, "license")])}
                            />
                            <FieldErr msg={fieldErrors[driverErrorKey(driver.id, "license")]} />
                          </div>
                          <div>
                            <label style={bookingFieldLabelStyle}>License Expiry Date <span style={{ color: C.red }}>*</span></label>
                            <input
                              id={driverErrorKey(driver.id, "licenseExpiry")}
                              type="date"
                              value={driver.licenseExpiry}
                              onChange={(e) => updateDriverField(driver.id, { licenseExpiry: e.target.value }, "licenseExpiry")}
                              onBlur={() => checkDriverFieldOnBlur(driver, "licenseExpiry")}
                              min={DATE_MIN} max={DATE_MAX}
                              style={bookingFieldInputStyle(false, !!fieldErrors[driverErrorKey(driver.id, "licenseExpiry")])}
                            />
                            <FieldErr msg={fieldErrors[driverErrorKey(driver.id, "licenseExpiry")]} />
                          </div>
                          <div>
                            <label style={bookingFieldLabelStyle}>Contact Number <span style={{ color: C.red }}>*</span></label>
                            {(() => {
                              // Same country-code dropdown + local-digits input as the
                              // Customer Contact Number (Step 1) — each driver keeps its
                              // own code (defaulted from the customer's) and can change it.
                              const dCode = driver.contactCountryCode || "+65";
                              const reqDigits = contactDigitsRequired(dCode);
                              const driverContactErr = fieldErrors[driverErrorKey(driver.id, "contact")];
                              const badLen = !!driverContactErr || !!(driver.contact.trim() && driver.contact.length !== reqDigits);
                              return (
                                <>
                                  <div style={{ display: "flex", gap: 8 }}>
                                    <select
                                      value={dCode}
                                      onChange={(e) => {
                                        const newCode = e.target.value;
                                        const clamped = (driver.contact || "").slice(0, contactDigitsRequired(newCode));
                                        // Re-checked against the new country's digit count.
                                        updateDriverField(driver.id, { contactCountryCode: newCode, contact: clamped }, "contact");
                                      }}
                                      style={{ ...bookingFieldInputStyle(false), width: 96, flex: "0 0 auto", cursor: "pointer" }}
                                    >
                                      {CONTACT_COUNTRY_CODES.map(c => (
                                        <option key={c.code} value={c.code}>{c.flag} {c.code}</option>
                                      ))}
                                    </select>
                                    <input
                                      id={driverErrorKey(driver.id, "contact")}
                                      type="text"
                                      value={driver.contact}
                                      onChange={(e) => {
                                        const v = e.target.value.replace(/\D/g, "").slice(0, reqDigits);
                                        updateDriverField(driver.id, { contact: v }, "contact");
                                      }}
                                      onBlur={() => checkDriverFieldOnBlur(driver, "contact")}
                                      placeholder={`${reqDigits}-digit number`}
                                      style={{ ...bookingFieldInputStyle(false, badLen), flex: 1 }}
                                    />
                                  </div>
                                  {driverContactErr ? (
                                    <FieldErr msg={driverContactErr} />
                                  ) : (
                                    <div style={{ fontSize: 10, color: badLen ? C.red : C.textMuted, marginTop: 3 }}>
                                      {reqDigits} digits required
                                    </div>
                                  )}
                                </>
                              );
                            })()}
                          </div>
                        </div>
                      </div>
                    ))}

                    {newBookingData.additionalDrivers.length === 0 && (
                      <div style={{ fontSize: 11.5, color: C.textMuted }}>No additional drivers added.</div>
                    )}
                  </div>

                  {/* File Attachment + Comments — paired into two columns to keep
                      the step compact. */}
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, alignItems: "start" }}>
                  <div>
                    <label style={{ fontSize: 11, fontWeight: 600, color: C.textSec, display: "block", marginBottom: 6 }}>
                      File Attachment <span style={{ fontWeight: 400, color: C.textMuted }}>( image or document, max 2MB — photos are reduced automatically)</span>
                    </label>

                    {/* Always shown (not just when empty) so more files can be
                        added to whatever's already attached — multiple can
                        also be selected in one go via the native picker. */}
                    <input
                      type="file"
                      accept=".jpg,.jpeg,.png,.pdf,.doc,.docx,.xls,.xlsx"
                      multiple
                      onChange={handleAttachmentChange}
                      disabled={uploadingAttachments}
                      style={{ fontSize: 12, fontFamily: "inherit", width: "100%" }}
                    />

                    {uploadingAttachments && (
                      <div style={{ fontSize: 11, color: C.textMuted, marginTop: 6 }}>Uploading…</div>
                    )}

                    {newBookingData.attachments.length > 0 && (
                      <div style={{ marginTop: 8 }}>
                        <AttachmentList attachments={newBookingData.attachments} onRemove={removeAttachment} />
                      </div>
                    )}

                    {attachmentError && (
                      <div style={{ fontSize: 11, color: C.red, marginTop: 6 }}>{attachmentError}</div>
                    )}
                  </div>

                  {/* Comments */}
                  <div>
                    <label style={{ fontSize: 11, fontWeight: 600, color: C.textSec, display: "block", marginBottom: 6 }}>Comments</label>
                    <textarea
                      value={newBookingData.comments}
                      onChange={(e) => setNewBookingData({ ...newBookingData, comments: e.target.value })}
                      placeholder="Any notes about the attachment "
                      rows={3}
                      style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 12, fontFamily: "inherit", outline: "none", resize: "vertical", boxSizing: "border-box" }}
                    />
                  </div>
                  </div>
                </>
              ) : bookingStep === 3 ? (
                <>
                  <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, marginBottom: 12 }}>🧾 Pricing & Charges</div>

                  {extendMode && (
                    <div style={{ marginBottom: 10, padding: "8px 12px", borderRadius: 8, background: C.linen, fontSize: 11, color: C.textSec }}>
                      Extension only — enter the rental for the <b>{bookingExtensionDays} extra {bookingUnitLabel}{bookingExtensionDays === 1 ? "" : "s"}</b> at {formatSGD(Number(newBookingData.rate) || 0)}/{bookingUnitLabel}. The original booking rental is unchanged; this is added as a separate line and grows the Balance Due.
                    </div>
                  )}
                  <div style={{ marginBottom: 10 }}>
                    <label style={bookingFieldLabelStyle}>
                      {extendMode
                        ? `Extension Rental Amount${bookingExtensionDays > 0 ? ` — ${bookingExtensionDays} extra ${bookingUnitLabel}${bookingExtensionDays === 1 ? "" : "s"}` : ""}`
                        : `Total Rental Amount${bookingUnits > 0 ? ` — ${bookingUnits} ${bookingUnitLabel}${bookingUnits === 1 ? "" : "s"}` : ""}`}
                      {" "}<span style={{ color: C.red }}>*</span>
                    </label>
                    <input
                      type="number"
                      min="0"
                      value={newBookingData.rentalAmount}
                      onChange={(e) => { const v = e.target.value; if (v !== "" && Number(v) < 0) return; clearFieldError("rentalAmount"); rentalPrefillEditedRef.current = true; setNewBookingData({ ...newBookingData, rentalAmount: v }); }}
                      placeholder={bookingSuggestedTotal ? String(bookingSuggestedTotal) : "0"}
                      style={bookingFieldInputStyle(false, !!fieldErrors.rentalAmount)}
                    />
                    <FieldErr msg={fieldErrors.rentalAmount} />
                    {/* Derived per-unit rate + how it compares to the car's suggested rate */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 6 }}>
                      <span style={{ fontSize: 11, color: C.textMuted }}>
                        {bookingUnits > 0 ? (
                          <>
                            Rate <b style={{ color: C.navy }}>{formatSGD(bookingImpliedUnitRate)}</b>/{bookingUnitLabel}
                            {bookingSuggestedUnitRate > 0 && <> · suggested {formatSGD(bookingSuggestedUnitRate)}/{bookingUnitLabel}</>}
                          </>
                        ) : "Set pickup & return date/time to see the rate."}
                      </span>
                      {bookingUnits > 0 && bookingSuggestedUnitRate > 0 && Math.abs(bookingRatePct) >= 0.05 && (
                        <span style={{ fontSize: 11, fontWeight: 700, color: bookingRatePct >= 0 ? "#16a34a" : C.red }}>
                          {bookingRatePct >= 0
                            ? `▲ You gain ${bookingRatePct.toFixed(1)}%`
                            : `▼ You lose ${Math.abs(bookingRatePct).toFixed(1)}%`}
                        </span>
                      )}
                    </div>
                    {bookingSuggestedTotal > 0 && bookingRentalEntered && Number(newBookingData.rentalAmount) !== bookingSuggestedTotal && (
                      <button
                        type="button"
                        onClick={() => { rentalPrefillEditedRef.current = false; setNewBookingData({ ...newBookingData, rentalAmount: String(bookingSuggestedTotal) }); }}
                        style={{ marginTop: 6, fontSize: 11, color: C.teal, background: "none", border: "none", padding: 0, cursor: "pointer", textDecoration: "underline" }}
                      >
                        Use suggested {formatSGD(bookingSuggestedTotal)}
                      </button>
                    )}
                  </div>

                  {/* All the small numeric charge fields packed into one dense
                      3-column grid — each only ever holds a short value, so giving
                      them a full row apiece just wasted space. Additional Driver
                      Charge only appears once a driver was added in Step 2. */}
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10, marginBottom: 6 }}>
                    {/* Delivery Charge doesn't apply when extending — the car is
                        already with the customer — so the field is hidden in extend mode. */}
                    {!extendMode && (
                    <div>
                      <label style={bookingFieldLabelStyle}>Delivery Charge</label>
                      <input type="number" min="0" value={newBookingData.deliveryCharge}
                        onChange={(e) => { const v = e.target.value; if (v !== "" && Number(v) < 0) return; setNewBookingData({ ...newBookingData, deliveryCharge: v }); }}
                        placeholder="0" style={bookingFieldInputStyle(false)} />
                    </div>
                    )}
                    <div>
                      <label style={bookingFieldLabelStyle}>Collection Charge{extendMode ? " (optional)" : ""}</label>
                      <input type="number" min="0" value={newBookingData.collectionCharge}
                        onChange={(e) => { const v = e.target.value; if (v !== "" && Number(v) < 0) return; setNewBookingData({ ...newBookingData, collectionCharge: v }); }}
                        placeholder="0" style={bookingFieldInputStyle(false)} />
                    </div>
                    <div>
                      <label style={bookingFieldLabelStyle}>Other Charges</label>
                      <input type="number" min="0" value={newBookingData.otherCharges}
                        onChange={(e) => { const v = e.target.value; if (v !== "" && Number(v) < 0) return; setNewBookingData({ ...newBookingData, otherCharges: v }); }}
                        placeholder="0" style={bookingFieldInputStyle(false)} />
                    </div>
                     <div>
                                          <label style={bookingFieldLabelStyle}>Security Deposit <span style={{ color: C.red }}>*</span></label>
                                          {editingBookingId ? (
                                            // Locked while editing an existing booking — the deposit was
                                            // already collected at creation and must stay exactly as-is,
                                            // regardless of how Rate Charge moves (e.g. on extension).
                                            <input type="text" readOnly value={formatSGD(Number(newBookingData.deductible) || 0)} style={bookingFieldInputStyle(true)} />
                                          ) : (
                                            <input type="number" min="1" value={newBookingData.deductible}
                                              onChange={(e) => {
                                                const v = e.target.value;
                                                if (v === "") { clearFieldError("deductible"); setNewBookingData({ ...newBookingData, deductible: v }); return; }
                                                const n = Number(v);
                                                if (n < 0) return;
                                                // Security Deposit is not capped by the Rate Charge — it can be any
                                                // positive amount, including more than the total rental.
                                                clearFieldError("deductible");
                                                setNewBookingData({ ...newBookingData, deductible: String(n) });
                                              }}
                                              placeholder="e.g. 200" style={bookingFieldInputStyle(false, !!fieldErrors.deductible)} />
                                          )}
                                          {editingBookingId && (
                                            <div style={{ fontSize: 10, color: C.textMuted, marginTop: 3 }}>
                                              Locked — set at booking creation
                                            </div>
                                          )}
                                          <FieldErr msg={fieldErrors.deductible} />
                                        </div>
                      {newBookingData.additionalDrivers.length > 0 && (
                      <div>
                        <label style={bookingFieldLabelStyle}>Additional Driver Charge {!extendMode && <span style={{ color: C.red }}>*</span>}{extendMode && <span style={{ color: C.textMuted, fontWeight: 400 }}>(optional)</span>}</label>
                        <input type="number" min="0" value={newBookingData.additionalDriverCharge}
                          onChange={(e) => { const v = e.target.value; if (v !== "" && Number(v) < 0) return; clearFieldError("additionalDriverCharge"); setNewBookingData({ ...newBookingData, additionalDriverCharge: v }); }}
                          placeholder="0" style={bookingFieldInputStyle(false, !!fieldErrors.additionalDriverCharge)} />
                        <FieldErr msg={fieldErrors.additionalDriverCharge} />
                      </div>
                    )}
                    <div>
                      <label style={bookingFieldLabelStyle}>VAT Rate (%)</label>
                      <input type="number" min="0" step="0.1" value={newBookingData.vatRate}
                        onChange={(e) => { const v = e.target.value; if (v !== "" && Number(v) < 0) return; setNewBookingData({ ...newBookingData, vatRate: v }); }}
                        placeholder="e.g., 9" style={bookingFieldInputStyle(false)} />
                    </div>
                  </div>
                  <div style={{ marginBottom: 12, fontSize: 10.5, color: C.textMuted }}>
                    Security Deposit is refundable — collected upfront and included in the Grand Total, returned at the end of the rental.
                  </div>

                  {/* Calculated amount summary — Security Deposit is refundable but
                      shown here and folded into the Grand Total, so it reflects the
                      full amount collected across the booking (deposit upfront + rent
                      at pickup). NOTE: bookingTotal itself stays rental-only for the
                      rent / Balance Due math; only this displayed total adds the deposit. */}
                  <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "16px 18px", background: C.bg }}>
                    {[
                      { label: extendMode ? "Extension Rental" : "Rental Vehicle Charge", value: bookingRateCharge },
                      { label: "Delivery Charge", value: bookingDeliveryCharge },
                      { label: "Collection Charge", value: bookingCollectionCharge },
                      { label: "Additional Driver Charge", value: bookingAdditionalDriverCharge },
                      { label: "Other Charges", value: bookingOtherCharges },
                    ].filter(row => row.value > 0 || row.label === "Rental Vehicle Charge" || row.label === "Extension Rental").map(row => (
                      <div key={row.label} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", fontSize: 12.5, color: C.textSec }}>
                        <span>{row.label}</span>
                        <span style={mono}>{formatSGD(row.value)}</span>
                      </div>
                    ))}
                    <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", marginTop: 4, paddingTop: 10, borderTop: `1px solid ${C.border}`, fontSize: 12.5, color: C.textSec }}>
                      <span>Subtotal</span>
                      <span style={mono}>{formatSGD(bookingSubtotal)}</span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", fontSize: 12.5, color: C.textSec }}>
                      <span>VAT ({bookingVatRatePct || 0}%)</span>
                      <span style={mono}>{formatSGD(bookingVatAmount)}</span>
                    </div>
                    {/* Security Deposit is excluded entirely on Extend — it was
                        collected at the original booking, so it's neither shown in this
                        breakdown nor added to the Grand Total. New bookings include it
                        (refundable, folded into the Grand Total). The locked deposit
                        field above still shows the amount for reference. */}
                    {bookingDeductible > 0 && !extendMode && (
                      <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", fontSize: 12.5, color: C.textSec }}>
                        <span>Security Deposit <span style={{ color: C.textMuted }}>(refundable)</span></span>
                        <span style={mono}>{formatSGD(bookingDeductible)}</span>
                      </div>
                    )}
                    <div style={{ display: "flex", justifyContent: "space-between", marginTop: 8, paddingTop: 10, borderTop: `1px solid ${C.border}` }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700, color: C.navy }}>Grand Total</span>
                      <span style={{ fontSize: 13.5, fontWeight: 700, color: C.teal, ...mono }}>{formatSGD(bookingTotal + (extendMode ? 0 : bookingDeductible))}</span>
                    </div>
                    {extendMode && bookingDeductible > 0 && (
                      <div style={{ fontSize: 10.5, color: C.textMuted, marginTop: 6 }}>
                        Deposit already held from the original booking — not charged again on extension.
                      </div>
                    )}
                  </div>
                </>
              ) : bookingStep === 4 ? (
                extendMode ? (
                  <>
                    {/* EXTEND: the deposit was already collected at the original
                        booking and is never charged again — this step only
                        collects payment for the newly added rental days. */}
                    <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, marginBottom: 6 }}>📅 Extended Rent — Collect Now</div>
                    <div style={{ fontSize: 11.5, color: C.textMuted, marginBottom: 12 }}>
                      The security deposit was already collected at the original booking and is <b>not charged again</b>. Collect payment for the extra rental days below — it's recorded against this same booking and reduces the Balance Due. Optional: you can also collect it later from <b>Pricing &amp; Payment</b>.
                    </div>

                    {(() => {
                      const extraDays = extensionExtraDays(extendBaseline, newBookingData.start, newBookingData.end);
                      return (
                        <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "14px 16px", background: C.bg, marginBottom: 14 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
                            <span style={{ fontSize: 12.5, color: C.textSec }}>Extension period</span>
                            <span style={{ fontSize: 12.5, color: C.textSec, ...mono }}>{extraDays} day{extraDays === 1 ? "" : "s"}</span>
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
                            <span style={{ fontSize: 13, fontWeight: 700, color: C.navy }}>Extension charge <span style={{ fontWeight: 400, color: C.textMuted }}>· added to this booking</span></span>
                            <span style={{ fontSize: 13, fontWeight: 700, color: C.navy, ...mono }}>{formatSGD(bookingTotal)}</span>
                          </div>
                        </div>
                      );
                    })()}

                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14 }}>
                      <div style={{ gridColumn: "1 / -1", display: "flex", alignItems: "flex-end", gap: 10, flexWrap: "wrap" }}>
                        <div style={{ flex: "1 1 160px" }}>
                          <label style={bookingFieldLabelStyle}>Extended Rent — Collect Now</label>
                          <input type="number" min="0" max={bookingTotal || undefined} value={newBookingData.amountCollected}
                            onChange={(e) => { const v = e.target.value; if (v !== "" && Number(v) < 0) return; setNewBookingData({ ...newBookingData, amountCollected: v }); }}
                            placeholder="0" style={bookingFieldInputStyle(false)} />
                        </div>
                        <button type="button" onClick={() => setNewBookingData({ ...newBookingData, amountCollected: String(bookingTotal) })}
                          style={{ fontSize: 11, fontWeight: 600, color: C.teal, background: "none", border: `1px solid ${C.teal}`, borderRadius: 8, padding: "8px 10px", cursor: "pointer", whiteSpace: "nowrap" }}>
                          Full {formatSGD(bookingTotal)}
                        </button>
                      </div>
                      <div>
                        <label style={bookingFieldLabelStyle}>Payment Method</label>
                        <select value={newBookingData.paymentMethod} onChange={(e) => { clearFieldError("referenceCode"); setNewBookingData({ ...newBookingData, paymentMethod: e.target.value }); }} style={bookingFieldInputStyle(false)}>
                          {TRANSACTION_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                      </div>
                      <div>
                        <label style={bookingFieldLabelStyle}>{REFERENCE_LABEL}{referenceRequired(newBookingData.paymentMethod) ? " *" : ""}</label>
                        <input id="pay-referenceCode" type="text" value={newBookingData.referenceCode} onChange={(e) => { clearFieldError("referenceCode"); setNewBookingData({ ...newBookingData, referenceCode: e.target.value }); }} placeholder={referencePlaceholder(newBookingData.paymentMethod)} maxLength={referenceMaxLength(newBookingData.paymentMethod)} style={bookingFieldInputStyle(false, !!fieldErrors.referenceCode)} />
                        <FieldErr msg={fieldErrors.referenceCode} />
                      </div>
                      <div>
                        <label style={bookingFieldLabelStyle}>Payment Date</label>
                        <input type="date" value={newBookingData.amountCollectedDate} onChange={(e) => { paymentStampEditedRef.current.advance = true; setNewBookingData({ ...newBookingData, amountCollectedDate: e.target.value }); }} min={DATE_MIN} max={DATE_MAX} style={bookingFieldInputStyle(false)} />
                      </div>
                      <div>
                        <label style={bookingFieldLabelStyle}>Payment Time</label>
                        <input type="time" value={newBookingData.amountCollectedTime} onChange={(e) => { paymentStampEditedRef.current.advance = true; setNewBookingData({ ...newBookingData, amountCollectedTime: e.target.value }); }} style={bookingFieldInputStyle(false)} />
                      </div>
                    </div>

                    <div style={{ border: `1px solid ${C.tealFaint}`, borderRadius: 10, padding: "14px 16px", background: C.tealFaint, display: "flex", justifyContent: "space-between" }}>
                      <span style={{ fontSize: 13, fontWeight: 600, color: C.navy }}>Extension balance after this</span>
                      <span style={{ fontSize: 13, fontWeight: 700, color: C.teal, ...mono }}>{formatSGD(bookingBalance)}</span>
                    </div>
                  </>
                ) : (
                <>
                  <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, marginBottom: 6 }}>💰 Security Deposit</div>
                  <div style={{ fontSize: 11.5, color: C.textMuted, marginBottom: 12 }}>
                    Collect the refundable security deposit to confirm this booking. The rental amount is collected later, at Vehicle Handover on the pickup day.
                  </div>

                  {/* Rental amount (collected at pickup) + Security Deposit (collected now) */}
                  <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "14px 16px", background: C.bg, marginBottom: 14 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
                      <span style={{ fontSize: 12.5, color: C.textSec }}>Total Rental Amount <span style={{ color: C.textMuted }}>· collected at pickup</span></span>
                      <span style={{ fontSize: 12.5, color: C.textSec, ...mono }}>{formatSGD(bookingTotal)}</span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: C.navy }}>Security Deposit <span style={{ fontWeight: 400, color: C.textMuted }}>· collect now</span></span>
                      <span style={{ fontSize: 13, fontWeight: 700, color: C.navy, ...mono }}>{formatSGD(bookingDeductible)}</span>
                    </div>
                  </div>

                  {editingBookingId ? (
                    <div style={{ fontSize: 12, color: C.textMuted, border: `1px solid ${C.border}`, borderRadius: 10, padding: "14px 16px", background: C.bg }}>
                      Payments aren't recorded here while editing — record or view the deposit and rent from the booking's <b>Pricing & Payment</b> tab instead.
                    </div>
                  ) : (
                    <>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14 }}>
                          <div style={{ gridColumn: "1 / -1" }}>
                            <label style={bookingFieldLabelStyle}>Amount Collected Now</label>
                            <input
                              type="number"
                              min="0"
                              max={bookingDeductible || undefined}
                              value={newBookingData.depositPaid}
                              onChange={(e) => {
                                const v = e.target.value;
                                if (v !== "" && Number(v) < 0) return;
                                // Cap at the agreed deposit — you can't collect more than the deposit.
                                const capped = v !== "" && bookingDeductible > 0 ? String(Math.min(Number(v), bookingDeductible)) : v;
                                setNewBookingData({ ...newBookingData, depositPaid: capped });
                              }}
                              placeholder={`Full deposit (${formatSGD(bookingDeductible)})`}
                              style={bookingFieldInputStyle(false)}
                            />
                            <div style={{ fontSize: 10, color: C.textMuted, marginTop: 3 }}>
                              {(() => {
                                const paidNow = String(newBookingData.depositPaid).trim() === "" ? bookingDeductible : Math.min(Number(newBookingData.depositPaid) || 0, bookingDeductible);
                                const remaining = bookingDeductible - paidNow;
                                return remaining > 0
                                  ? `Partial deposit — ${formatSGD(remaining)} still owed (folds into Balance Due). Leave blank to collect the full ${formatSGD(bookingDeductible)}.`
                                  : `Full deposit. Leave blank for the full amount, or enter less to collect a partial deposit now.`;
                              })()}
                            </div>
                          </div>
                          <div>
                            <label style={bookingFieldLabelStyle}>Deposit Method</label>
                            <select
                              value={newBookingData.depositCollectedMethod}
                              onChange={(e) => {
                                // A new method has its own reference rule (none for Cash).
                                clearFieldError("depositReference");
                                setNewBookingData({ ...newBookingData, depositCollectedMethod: e.target.value });
                              }}
                              style={bookingFieldInputStyle(false)}
                            >
                              {TRANSACTION_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                            </select>
                          </div>
                          <div>
                            <label style={bookingFieldLabelStyle}>{REFERENCE_LABEL}{referenceRequired(newBookingData.depositCollectedMethod) ? " *" : ""}</label>
                            <input
                              id="pay-depositReference"
                              type="text"
                              value={newBookingData.depositReference}
                              onChange={(e) => { clearFieldError("depositReference"); setNewBookingData({ ...newBookingData, depositReference: e.target.value }); }}
                              placeholder={referencePlaceholder(newBookingData.depositCollectedMethod)}
                              maxLength={referenceMaxLength(newBookingData.depositCollectedMethod)}
                              style={bookingFieldInputStyle(false, !!fieldErrors.depositReference)}
                            />
                            {fieldErrors.depositReference
                              ? <FieldErr msg={fieldErrors.depositReference} />
                              : <PaymentRefError method={newBookingData.depositCollectedMethod} value={newBookingData.depositReference} />}
                          </div>
                          <div>
                            <label style={bookingFieldLabelStyle}>Deposit Date</label>
                            <input
                              id="pay-depositDateTime"
                              type="date"
                              value={newBookingData.depositCollectedDate}
                              onChange={(e) => { paymentStampEditedRef.current.deposit = true; clearFieldError("depositDateTime"); setNewBookingData({ ...newBookingData, depositCollectedDate: e.target.value }); }}
                              min={DATE_MIN} max={DATE_MAX}
                              style={bookingFieldInputStyle(false, !!fieldErrors.depositDateTime && !newBookingData.depositCollectedDate)}
                            />
                          </div>
                          <div>
                            <label style={bookingFieldLabelStyle}>Deposit Time</label>
                            <input
                              type="time"
                              value={newBookingData.depositCollectedTime}
                              onChange={(e) => { paymentStampEditedRef.current.deposit = true; clearFieldError("depositDateTime"); setNewBookingData({ ...newBookingData, depositCollectedTime: e.target.value }); }}
                              style={bookingFieldInputStyle(false, !!fieldErrors.depositDateTime && !newBookingData.depositCollectedTime)}
                            />
                          </div>
                          {fieldErrors.depositDateTime && (
                            <div style={{ gridColumn: "1 / -1", marginTop: -6 }}><FieldErr msg={fieldErrors.depositDateTime} /></div>
                          )}
                        </div>

                      {/* Optional: collect rent now — e.g. same-day or backdated
                          rentals. The normal flow collects rent at pickup. */}
                      <details style={{ marginTop: 4 }} open={rentNowOpen} onToggle={(e) => setRentNowOpen(e.currentTarget.open)}>
                        <summary style={{ fontSize: 12, color: C.textSec, cursor: "pointer", userSelect: "none" }}>
                          Optional: also collect rent now (same-day / backdated rentals)
                        </summary>
                        <div style={{ marginTop: 12 }}>
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14 }}>
                            <div>
                              <label style={bookingFieldLabelStyle}>Rent Collected Now</label>
                              <input
                                id="pay-amountCollected"
                                type="number"
                                min="0"
                                value={newBookingData.amountCollected}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  if (v !== "" && Number(v) < 0) return;
                                  // Amount 0 needs no reference or time, so their errors go too.
                                  clearFieldError("amountCollected");
                                  if (!(Number(v) > 0)) { clearFieldError("referenceCode"); clearFieldError("amountCollectedDateTime"); }
                                  setNewBookingData({ ...newBookingData, amountCollected: v });
                                }}
                                placeholder="0"
                                style={bookingFieldInputStyle(false, !!fieldErrors.amountCollected)}
                              />
                              <FieldErr msg={fieldErrors.amountCollected} />
                            </div>
                            <div>
                              <label style={bookingFieldLabelStyle}>Payment Method</label>
                              <select
                                value={newBookingData.paymentMethod}
                                onChange={(e) => {
                                  // A new method has its own reference rule (none for Cash).
                                  clearFieldError("referenceCode");
                                  setNewBookingData({ ...newBookingData, paymentMethod: e.target.value });
                                }}
                                style={bookingFieldInputStyle(false)}
                              >
                                {TRANSACTION_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                              </select>
                            </div>
                            <div>
                              <label style={bookingFieldLabelStyle}>Payment Date</label>
                              <input
                                id="pay-amountCollectedDateTime"
                                type="date"
                                value={newBookingData.amountCollectedDate}
                                onChange={(e) => { paymentStampEditedRef.current.advance = true; clearFieldError("amountCollectedDateTime"); setNewBookingData({ ...newBookingData, amountCollectedDate: e.target.value }); }}
                                min={DATE_MIN} max={DATE_MAX}
                                style={bookingFieldInputStyle(false, !!fieldErrors.amountCollectedDateTime && !newBookingData.amountCollectedDate)}
                              />
                            </div>
                            <div>
                              <label style={bookingFieldLabelStyle}>Payment Time</label>
                              <input
                                type="time"
                                value={newBookingData.amountCollectedTime}
                                onChange={(e) => { paymentStampEditedRef.current.advance = true; clearFieldError("amountCollectedDateTime"); setNewBookingData({ ...newBookingData, amountCollectedTime: e.target.value }); }}
                                style={bookingFieldInputStyle(false, !!fieldErrors.amountCollectedDateTime && !newBookingData.amountCollectedTime)}
                              />
                            </div>
                            {fieldErrors.amountCollectedDateTime && (
                              <div style={{ gridColumn: "1 / -1", marginTop: -6 }}><FieldErr msg={fieldErrors.amountCollectedDateTime} /></div>
                            )}
                          </div>
                          <div style={{ marginBottom: 16 }}>
                            <label style={bookingFieldLabelStyle}>{REFERENCE_LABEL}{referenceRequired(newBookingData.paymentMethod) ? " *" : ""}</label>
                            <input
                              id="pay-referenceCode"
                              type="text"
                              value={newBookingData.referenceCode}
                              onChange={(e) => { clearFieldError("referenceCode"); setNewBookingData({ ...newBookingData, referenceCode: e.target.value }); }}
                              placeholder={referencePlaceholder(newBookingData.paymentMethod)}
                              maxLength={referenceMaxLength(newBookingData.paymentMethod)}
                              style={bookingFieldInputStyle(false, !!fieldErrors.referenceCode)}
                            />
                            {fieldErrors.referenceCode
                              ? <FieldErr msg={fieldErrors.referenceCode} />
                              : <PaymentRefError method={newBookingData.paymentMethod} value={newBookingData.referenceCode} />}
                          </div>
                          <div style={{ border: `1px solid ${C.tealFaint}`, borderRadius: 10, padding: "14px 16px", background: C.tealFaint, display: "flex", justifyContent: "space-between" }}>
                            <span style={{ fontSize: 13, fontWeight: 600, color: C.navy }}>Rent balance after this</span>
                            <span style={{ fontSize: 13, fontWeight: 700, color: C.teal, ...mono }}>{formatSGD(bookingBalance)}</span>
                          </div>
                        </div>
                      </details>
                    </>
                  )}
                </>
                )
              ) : (
                <>
                  {createdBookingInfo ? (
                    <div style={{ border: `1px solid ${C.tealFaint}`, borderRadius: 10, padding: "14px 16px", background: C.tealFaint, marginBottom: 16 }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, marginBottom: 4 }}>✅ Booking Confirmed</div>
                      <div style={{ fontSize: 11.5, color: C.textSec }}>
                        This booking is saved as <b>Confirmed</b> and every detail stays editable until the rental starts.
                        On the pickup day, open <b>Edit</b> on this booking and complete <b>Vehicle Handover</b> in the Review
                        step to record mileage, fuel, and condition — that's what generates the Rental Agreement and moves
                        this booking to Active.
                      </div>
                    </div>
                  ) : (
                    <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, marginBottom: 16 }}>{editingBookingId ? "✅ Review & Save Changes" : "✅ Review & Confirm"}</div>
                  )}

                  {(() => {
                    const reviewCar = fleetData.fleet.find(c => c.plate === newBookingData.plate);
                    return (
                      <>
                        <div style={{ marginBottom: 14 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: C.textSec, marginBottom: 4 }}>👤 Customer</div>
                          <div style={{ fontSize: 13, fontWeight: 700, color: C.navy }}>{newBookingData.customer || "—"}</div>
                          <div style={{ fontSize: 12, color: C.textMuted }}>{newBookingData.contact || "—"}</div>
                        </div>

                        <div style={{ marginBottom: 14 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: C.textSec, marginBottom: 4 }}>🚗 Vehicle</div>
                          <div style={{ fontSize: 13, fontWeight: 700, color: C.navy }}>{newBookingData.plate || "—"}</div>
                          <div style={{ fontSize: 12, color: C.textMuted }}>
                            {[reviewCar?.model, reviewCar?.color].filter(Boolean).join(" · ") || "—"}
                          </div>
                        </div>

                        <div style={{ marginBottom: 18 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: C.textSec, marginBottom: 4 }}>📅 Rental</div>
                          <div style={{ fontSize: 12.5, color: C.navy }}>{formatDateTime(newBookingData.start) || "—"}</div>
                          <div style={{ fontSize: 12.5, color: C.textMuted, margin: "2px 0" }}>↓</div>
                          <div style={{ fontSize: 12.5, color: C.navy }}>{formatDateTime(newBookingData.end) || "—"}</div>
                          <div style={{ fontSize: 11.5, color: C.textMuted, marginTop: 4 }}>{bookingUnits} {bookingUnitLabel === "hour" ? "Hour" : "Day"}{bookingUnits === 1 ? "" : "s"} · {bookingIsHourly ? "Hourly" : "Daily"}</div>
                        </div>

                        {extendMode ? (
                          // Extend mode: bookingTotal here is the EXTENSION's own
                          // total only (rental + collection/other charges + VAT —
                          // see bookingCollectionCharge/bookingOtherCharges above),
                          // never the original Agreement Total. Shown as its own
                          // Extended Rental Total, with Paid/Balance from whatever's
                          // entered on the Payment step, so this stays a genuinely
                          // separate mini-ledger, not a replacement for the
                          // original booking's own figures.
                          (() => {
                            const extPaid = Math.min(Number(newBookingData.amountCollected) || 0, bookingTotal);
                            const extBalance = Math.max(0, bookingTotal - extPaid);
                            return (
                              <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "16px 18px", background: C.bg }}>
                                <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0", fontSize: 12.5, color: C.textSec }}>
                                  <span>Extended Rental Total</span>
                                  <span style={mono}>{formatSGD(bookingTotal)}</span>
                                </div>
                                <div style={{ display: "flex", justifyContent: "space-between", padding: "3px 0", fontSize: 12.5, color: C.textSec }}>
                                  <span>Extension Paid</span>
                                  <span style={mono}>{formatSGD(extPaid)}</span>
                                </div>
                                <div style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", marginTop: 4, paddingTop: 8, borderTop: `1px solid ${C.border}` }}>
                                  <span style={{ fontSize: 13.5, fontWeight: 700, color: C.navy }}>Extension Balance Due</span>
                                  <span style={{ fontSize: 13.5, fontWeight: 700, color: extBalance <= 0 ? C.teal : C.red, ...mono }}>
                                    {formatSGD(extBalance)}{extBalance <= 0 ? " — Fully Collected" : ""}
                                  </span>
                                </div>
                                <div style={{ fontSize: 10.5, color: C.textMuted, marginTop: 8 }}>
                                  The original booking's Agreement Total, Grand Total and Balance Due stay unchanged — this is only the extension.
                                </div>
                              </div>
                            );
                          })()
                        ) : editingBookingId ? (
                          <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "16px 18px", background: C.bg, display: "flex", justifyContent: "space-between" }}>
                            <span style={{ fontSize: 13.5, fontWeight: 700, color: C.navy }}>Agreement Total</span>
                            <span style={{ fontSize: 13.5, fontWeight: 700, color: C.teal, ...mono }}>{formatSGD(bookingTotal)}</span>
                          </div>
                        ) : (
                          // Rental-only breakdown. The Security Deposit is collected in
                          // Step 4 and is NOT part of bookingTotal, so it never appears
                          // here. Grand Total = rent + charges + VAT; Balance Due =
                          // Grand Total − rent already collected now.
                          <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "16px 18px", background: C.bg }}>
                            {[
                              { label: "Rental Vehicle Charge", value: bookingRateCharge },
                              { label: "Delivery Charge", value: bookingDeliveryCharge },
                              { label: "Collection Charge", value: bookingCollectionCharge },
                              { label: "Additional Driver Charge", value: bookingAdditionalDriverCharge },
                              { label: "Other Charges", value: bookingOtherCharges },
                            ].filter(row => row.value > 0 || row.label === "Rental Vehicle Charge").map(row => (
                              <div key={row.label} style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", fontSize: 12.5, color: C.textSec }}>
                                <span>{row.label}</span>
                                <span style={mono}>{formatSGD(row.value)}</span>
                              </div>
                            ))}
                            <div style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", marginTop: 4, paddingTop: 8, borderTop: `1px solid ${C.border}`, fontSize: 12.5, color: C.textSec }}>
                              <span>Subtotal</span>
                              <span style={mono}>{formatSGD(bookingSubtotal)}</span>
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", fontSize: 12.5, color: C.textSec }}>
                              <span>VAT ({bookingVatRatePct || 0}%)</span>
                              <span style={mono}>{formatSGD(bookingVatAmount)}</span>
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, paddingTop: 10, borderTop: `1px solid ${C.border}`, fontSize: 13.5, fontWeight: 700, color: C.navy }}>
                              <span>Grand Total</span>
                              <span style={mono}>{formatSGD(bookingTotal)}</span>
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0 0", fontSize: 12.5, color: C.textSec }}>
                              <span>Amount Collected Now</span>
                              <span style={mono}>{bookingAmountCollected > 0 ? `− ${formatSGD(bookingAmountCollected)}` : formatSGD(0)}</span>
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6, paddingTop: 10, borderTop: `1px solid ${C.border}` }}>
                              <span style={{ fontSize: 13.5, fontWeight: 700, color: C.navy }}>Balance Due</span>
                              <span style={{ fontSize: 13.5, fontWeight: 700, color: C.teal, ...mono }}>{formatSGD(bookingBalance)}</span>
                            </div>
                          </div>
                        )}

                        {/* Vehicle Handover — lives in Step 5 (Review) of the Edit
                            Booking flow, above the Save Changes footer. Only shown
                            while editing an existing booking that hasn't been handed
                            over yet; once handoverAt is set, this collapses to a
                            simple confirmation line instead (booking is already
                            Active and the Agreement already generated). Completing
                            this doesn't use the Save Changes button below — it's
                            its own action (handleCompleteHandover) that updates the
                            booking, flips it to Active, and immediately generates
                            the Rental Agreement. */}
                        {editingBookingId && (() => {
                          const editingBooking = fleetData.bookings.find(b => b.id === editingBookingId);
                          const alreadyHandedOver = !!editingBooking?.handoverAt;
                          return alreadyHandedOver ? (
                            <div style={{ marginTop: 18, border: `1px solid ${C.tealFaint}`, borderRadius: 10, padding: "14px 16px", background: C.tealFaint }}>
                              <div style={{ fontSize: 13, fontWeight: 700, color: C.navy }}>✅ Vehicle Handover completed</div>
                              <div style={{ fontSize: 11.5, color: C.textSec, marginTop: 2 }}>
                                {formatDateTime(editingBooking.handoverAt)} — booking is Active and the Rental Agreement has been generated.
                              </div>
                            </div>
                          ) : (
                            <div style={{ marginTop: 18, border: `1px solid ${C.border}`, borderRadius: 10, padding: "16px 18px" }}>
                              <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, marginBottom: 4 }}>🔑 Vehicle Handover</div>
                              <div style={{ fontSize: 11.5, color: C.textMuted, marginBottom: 16 }}>
                                When the customer arrives for pickup, record the starting mileage, the staff → customer delivery km, fuel, and condition below.
                                Completing this moves the booking to Active and generates the Rental Agreement.
                              </div>
                              <div style={{ marginBottom: 14 }}>
                                <label style={bookingFieldLabelStyle}>Starting Mileage (km) <span style={{ color: C.red }}>*</span></label>
                                <input
                                  type="number"
                                  min="0"
                                  max={MAX_ODOMETER_KM}
                                  value={newBookingData.startingMileage}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    if (v !== "" && (Number(v) < 0 || Number(v) > MAX_ODOMETER_KM)) return;
                                    clearFieldError("startingMileage");
                                    setNewBookingData({ ...newBookingData, startingMileage: v });
                                  }}
                                  placeholder="9210"
                                  style={bookingFieldInputStyle(false, !!fieldErrors.startingMileage)}
                                />
                                <FieldErr msg={fieldErrors.startingMileage} />
                              </div>
                              {/* Staff to Customer delivery leg. Internal km: it
                                  moves the odometer but is never billed, so the
                                  customer's own distance is measured from
                                  Starting Mileage + this. Staff type the reading
                                  they actually see on the odometer — not a
                                  distance they'd have to work out themselves —
                                  and handoverReadingToDistance derives the
                                  distance staffToCustomerKm actually stores. */}
                              <div style={{ marginBottom: 14 }}>
                                <label style={bookingFieldLabelStyle}>Odometer at Customer Handover (km) <span style={{ color: C.red }}>*</span></label>
                                <input
                                  type="number"
                                  min={Number(newBookingData.startingMileage) || 0}
                                  max={MAX_ODOMETER_KM}
                                  value={distanceToHandoverReading(newBookingData.staffToCustomerKm, newBookingData.startingMileage)}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    if (v !== "" && (Number(v) < 0 || Number(v) > MAX_ODOMETER_KM)) return;
                                    clearFieldError("staffToCustomerKm");
                                    setNewBookingData({ ...newBookingData, staffToCustomerKm: handoverReadingToDistance(v, newBookingData.startingMileage) });
                                  }}
                                  placeholder="e.g., 10025"
                                  style={bookingFieldInputStyle(false, !!fieldErrors.staffToCustomerKm)}
                                />
                                <div style={{ fontSize: 11, color: C.textMuted, marginTop: 4 }}>
                                  Reading on the odometer when the car reaches the customer — the app works out the distance by subtracting Starting Mileage. Company/internal mileage, not charged to the customer.
                                </div>
                                {newBookingData.staffToCustomerKm !== "" && Number(newBookingData.staffToCustomerKm) >= 0 && (
                                  <div style={{ fontSize: 10.5, color: C.teal, fontWeight: 600, marginTop: 2 }}>= {newBookingData.staffToCustomerKm} km driven by staff</div>
                                )}
                                <FieldErr msg={fieldErrors.staffToCustomerKm} />
                              </div>
                              <div style={{ marginBottom: 14 }}>
                                <label style={bookingFieldLabelStyle}>Fuel Level <span style={{ color: C.red }}>*</span></label>
                                <select
                                  value={newBookingData.fuelLevel}
                                  onChange={(e) => {
                                    clearFieldError("fuelLevel");
                                    setNewBookingData({ ...newBookingData, fuelLevel: e.target.value });
                                  }}
                                  style={bookingFieldInputStyle(false, !!fieldErrors.fuelLevel)}
                                >
                                  <option value="">Select fuel level</option>
                                  <option value="Empty">Empty</option>
                                  <option value="1/4">1/4</option>
                                  <option value="1/2">1/2</option>
                                  <option value="3/4">3/4</option>
                                  <option value="Full">Full</option>
                                </select>
                                <FieldErr msg={fieldErrors.fuelLevel} />
                              </div>
                              <div style={{ marginBottom: 16 }}>
                                <label style={bookingFieldLabelStyle}>Vehicle Condition</label>
                                <textarea
                                  value={newBookingData.vehicleCondition}
                                  onChange={(e) => setNewBookingData({ ...newBookingData, vehicleCondition: e.target.value })}
                                  placeholder="Note any existing scratches, dents, or issues before handing over the keys"
                                  rows={3}
                                  style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 12, fontFamily: "inherit", outline: "none", resize: "vertical", boxSizing: "border-box" }}
                                />
                              </div>
                              <Btn primary onClick={handleCompleteHandover}>✅ Complete Handover</Btn>
                            </div>
                          );
                        })()}

                        {/* Backdated, already-ENDED rental only: surface Vehicle
                            Handover + Return here so a completed past rental can be
                            logged in one go (fill both → created Completed; leave
                            blank → saved as-is). For a normal booking whose pickup is
                            today/future but hasn't ended yet, handover is deliberately
                            NOT shown here — mileage/fuel/condition are captured at the
                            actual Vehicle Handover step in the booking detail view,
                            where the rent is collected too (deposit-first flow). */}
                        {!editingBookingId && !createdBookingInfo && newBookingData.start && newBookingData.end
                          && new Date(newBookingData.start).getTime() <= Date.now()
                          && new Date(newBookingData.end).getTime() < Date.now() && (() => {
                          const hasEnded = true; // gated above: this block renders only for already-ended rentals
                          return (
                          <div style={{ marginTop: 18, border: `1px solid ${C.border}`, borderRadius: 10, padding: "16px 18px" }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: C.navy, marginBottom: 4 }}>🔑 Vehicle Handover{hasEnded ? " & Return" : ""}</div>
                            <div style={{ fontSize: 11.5, color: C.textMuted, marginBottom: 16 }}>
                              {hasEnded
                                ? "This rental period is already in the past. Fill in the handover and return readings to record it as a completed rental — or leave them blank to save it and record them later."
                                : "Pickup has arrived. Record Kilometer Out & Fuel Level to hand the car over now — the booking becomes Active and the Rental Agreement is generated on create. Leave blank to hand over later."}
                            </div>
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 14 }}>
                              <div>
                                <label style={bookingFieldLabelStyle}>Kilometer Out (Starting Mileage, km)</label>
                                <input type="number" min="0" max={MAX_ODOMETER_KM} value={newBookingData.startingMileage}
                                  onChange={(e) => { const v = e.target.value; if (v !== "" && (Number(v) < 0 || Number(v) > MAX_ODOMETER_KM)) return; setNewBookingData({ ...newBookingData, startingMileage: v }); }}
                                  placeholder="9210" style={bookingFieldInputStyle(false)} />
                              </div>
                              <div>
                                <label style={bookingFieldLabelStyle}>Odometer at Handover (km) · internal</label>
                                <input type="number" min={Number(newBookingData.startingMileage) || 0} max={MAX_ODOMETER_KM}
                                  value={distanceToHandoverReading(newBookingData.staffToCustomerKm, newBookingData.startingMileage)}
                                  onChange={(e) => { const v = e.target.value; if (v !== "" && (Number(v) < 0 || Number(v) > MAX_ODOMETER_KM)) return; setNewBookingData({ ...newBookingData, staffToCustomerKm: handoverReadingToDistance(v, newBookingData.startingMileage) }); }}
                                  placeholder="e.g., 9235" style={bookingFieldInputStyle(false)} />
                              </div>
                              <div>
                                <label style={bookingFieldLabelStyle}>Fuel Level (at handover)</label>
                                <select value={newBookingData.fuelLevel} onChange={(e) => setNewBookingData({ ...newBookingData, fuelLevel: e.target.value })} style={bookingFieldInputStyle(false)}>
                                  <option value="">Select fuel level</option>
                                  <option value="Empty">Empty</option>
                                  <option value="1/4">1/4</option>
                                  <option value="1/2">1/2</option>
                                  <option value="3/4">3/4</option>
                                  <option value="Full">Full</option>
                                </select>
                              </div>
                            </div>
                            {hasEnded && (
                              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12, marginBottom: 14 }}>
                                <div>
                                  <label style={bookingFieldLabelStyle}>Customer Return Odo (km) · optional</label>
                                  <input type="number" min="0" max={MAX_ODOMETER_KM} value={newBookingData.customerReturnMileage}
                                    onChange={(e) => {
                                      const v = e.target.value;
                                      if (v !== "" && (Number(v) < 0 || Number(v) > MAX_ODOMETER_KM)) return;
                                      clearFieldError("customerReturnMileage");
                                      setNewBookingData({ ...newBookingData, customerReturnMileage: v });
                                    }}
                                    placeholder="only if staff drove it back" style={bookingFieldInputStyle(false, !!fieldErrors.customerReturnMileage)} />
                                  <FieldErr msg={fieldErrors.customerReturnMileage} />
                                </div>
                                <div>
                                  <label style={bookingFieldLabelStyle}>Final Odometer (km) · after staff returns it</label>
                                  <input type="number" min="0" max={MAX_ODOMETER_KM} value={newBookingData.mileageIn}
                                    onChange={(e) => {
                                      const v = e.target.value;
                                      if (v !== "" && (Number(v) < 0 || Number(v) > MAX_ODOMETER_KM)) return;
                                      clearFieldError("mileageIn");
                                      setNewBookingData({ ...newBookingData, mileageIn: v });
                                    }}
                                    placeholder="9450" style={bookingFieldInputStyle(false, !!fieldErrors.mileageIn)} />
                                  <FieldErr msg={fieldErrors.mileageIn} />
                                </div>
                                <div>
                                  <label style={bookingFieldLabelStyle}>Fuel In (at return)</label>
                                  <select value={newBookingData.fuelIn} onChange={(e) => setNewBookingData({ ...newBookingData, fuelIn: e.target.value })} style={bookingFieldInputStyle(false)}>
                                    <option value="Empty">Empty</option>
                                    <option value="1/4">1/4</option>
                                    <option value="1/2">1/2</option>
                                    <option value="3/4">3/4</option>
                                    <option value="Full">Full</option>
                                  </select>
                                </div>
                                {newBookingData.mileageIn !== "" && (() => {
                                  const split = computeMileageSplit(newBookingData);
                                  return (
                                    <div style={{ gridColumn: "1 / -1", display: "flex", gap: 16, flexWrap: "wrap", background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 12px" }}>
                                      {[
                                        { label: "Customer KM", value: split.customerKm, color: C.teal },
                                        { label: "Staff / Company KM", value: split.staffKm, color: C.amber },
                                        { label: "Total KM", value: split.totalKm, color: C.navy },
                                      ].map((cell) => (
                                        <div key={cell.label} style={{ flex: "1 1 120px" }}>
                                          <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.4, textTransform: "uppercase", color: cell.color }}>{cell.label}</div>
                                          <div style={{ fontSize: 16, fontWeight: 800, color: C.navy }}>{cell.value.toLocaleString()} km</div>
                                        </div>
                                      ))}
                                    </div>
                                  );
                                })()}
                              </div>
                            )}
                            <div>
                              <label style={bookingFieldLabelStyle}>Vehicle Condition</label>
                              <textarea value={newBookingData.vehicleCondition} onChange={(e) => setNewBookingData({ ...newBookingData, vehicleCondition: e.target.value })}
                                placeholder="Note any existing scratches, dents, or issues" rows={2}
                                style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 12, fontFamily: "inherit", outline: "none", resize: "vertical", boxSizing: "border-box" }} />
                            </div>
                          </div>
                          );
                        })()}
                      </>
                    );
                  })()}
                </>
              )}
            </div>

            {/* Footer */}
            <div style={{ padding: "14px 24px", borderTop: `1px solid ${C.border}`, display: "flex", justifyContent: "space-between", gap: 10, flexShrink: 0 }}>
              <Btn onClick={bookingStep === 1 ? closeNewBookingModal : () => setBookingStep(bookingStep - 1)}>
                {createdBookingInfo ? "Cancel" : (bookingStep === 1 ? "Cancel" : "← Back")}
              </Btn>
              {createdBookingInfo && bookingStep === 5 ? (
                <Btn primary onClick={handleFinishBookingFlow}>Done</Btn>
              ) : uploadingAttachments ? (
                // No moving on or saving until the chosen files have arrived.
                <Btn primary disabled style={{ opacity: 0.6, cursor: "wait" }}>Uploading file…</Btn>
              ) : bookingStep === 1 && customerOnlyEdit ? (
                <Btn primary onClick={handleCustomerOnlySave}>Save Changes</Btn>
              ) : bookingStep === 1 ? (
                <Btn primary onClick={handleBookingStep1Next}>Next →</Btn>
              ) : bookingStep === 2 ? (
                <Btn primary onClick={handleBookingStep2Next}>Next →</Btn>
              ) : bookingStep === 3 ? (
                <Btn primary onClick={handleBookingStep3Next}>Next →</Btn>
              ) : bookingStep === 4 ? (
                <Btn primary onClick={handleBookingStep4Next}>Next →</Btn>
              ) : (
                <Btn primary onClick={handleNewBookingSubmit}>{editingBookingId ? "Save Changes" : "Confirm & Create Booking"}</Btn>
              )}
            </div>
          </div>
        </>
      )}

    </div>
  );
}
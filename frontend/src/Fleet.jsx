import { useState, useMemo, useEffect } from "react";
import { C, mono, fmt, totalInv, daysUntil, generateTargetOptions, purchaseAfterCoe, PURCHASE_AFTER_COE_MESSAGE } from "./theme";
import { DATE_MIN, DATE_MAX } from "./validation";
import { singaporeToday } from "./maintenanceStart";
import { fleetDisplayStatus } from "./useFleetData";
import { Card, CardHeader, Btn, StatusTag, PlateBadge, SectionTitle } from "./components";
import AddCarWizard from "./AddCarWizard";
import EditVehicleForm from "./EditVehicleForm";
import InvestmentLimitWarning, { totalFleetInvestment } from "./InvestmentLimitWarning";


// ─────────────────────────────────────────────────────────────────────────
// Expense taxonomy — shared between the Add Vehicle Expense form and Expense History
// ─────────────────────────────────────────────────────────────────────────
// "Repairs & Maintenance" matches the category name used on the Expense
// Management page exactly — selecting it for a car (from either surface)
// opens a maintenance issue on that vehicle; see addExpense in useFleetData.js.
const EXPENSE_CATEGORIES = ["Repairs & Maintenance", "Insurance", "Road Tax", "Fuel", "Cleaning", "Parking", "Tyres", "Accessories", "Other"];

const CATEGORY_META = {
  "Repairs & Maintenance": { icon: "🔧", color: C.red },
  Insurance: { icon: "🛡", color: C.teal },
  "Road Tax": { icon: "📋", color: C.navy },
  Fuel: { icon: "⛽", color: C.amber },
  Cleaning: { icon: "🧽", color: C.teal },
  Parking: { icon: "🅿", color: C.navy },
  Tyres: { icon: "🛞", color: C.red },
  Accessories: { icon: "✨", color: C.amber },
  Other: { icon: "📎", color: C.textMuted },
};

// ─────────────────────────────────────────────────────────────────────────
// Financial math — kept in one place so every consumer (summary tiles,
// pulse strip, status pill) reads from the same numbers.
// ─────────────────────────────────────────────────────────────────────────
const parseDateSafe = (s) => {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
};

const getBookingDays = (b) => {
  if (b.days != null && !isNaN(Number(b.days))) return Number(b.days);
  const s = parseDateSafe(b.start || b.startDate || b.from);
  const e = parseDateSafe(b.end || b.endDate || b.to);
  if (!s || !e) return 0;
  const diff = Math.round((e - s) / 86400000);
  return diff > 0 ? diff : diff === 0 ? 1 : 0;
};

const getBookingRevenue = (b) => {
  if (b.amount != null && !isNaN(Number(b.amount))) return Number(b.amount);
  if (b.total != null && !isNaN(Number(b.total))) return Number(b.total);
  return (Number(b.rate) || 0) * getBookingDays(b);
};

const isCancelled = (b) => ["cancelled", "canceled"].includes(String(b.status || "").toLowerCase());

function computeCarFinancials(car, bookings, expenses) {
  const inv = totalInv(car);

  const carBookings = bookings.filter((b) => b.plate === car.plate && !isCancelled(b));
  const bookingRevenue = carBookings.reduce((sum, b) => sum + getBookingRevenue(b), 0);
  const totalBookings = carBookings.length;
  const rentalDays = carBookings.reduce((sum, b) => sum + getBookingDays(b), 0);

  const carExpenses = expenses
    .filter((e) => e.plate === car.plate)
    .sort((a, b) => (parseDateSafe(b.date) || 0) - (parseDateSafe(a.date) || 0));
 const vehicleExpense = carExpenses.reduce(
  (sum, e) => sum + (Number(e.amount) || 0),
  0
);
 const netProfit = bookingRevenue - vehicleExpense;
 const roi = inv > 0 ? (netProfit / inv) * 100 : 0;

  return { inv, bookingRevenue, totalBookings, rentalDays,  vehicleExpense, netProfit, roi, carExpenses };
}

// ─────────────────────────────────────────────────────────────────────────
// Shared bits of the details page UI
// ─────────────────────────────────────────────────────────────────────────

const fieldStyle = {
  width: "100%", padding: "7px 9px", borderRadius: 7, border: `1px solid ${C.border}`,
  fontFamily: "inherit", fontSize: 12, outline: "none", boxSizing: "border-box", background: C.surface, color: C.textPri,
};

// Compact row for details modal
const CompactRow = ({ label, value, valueColor, bold, useMono = true }) => (
  <div style={{
    display: "flex", justifyContent: "space-between", alignItems: "center",
    padding: "10px 0",
    borderBottom: `1px solid ${C.border}`,
    fontSize: 12,
  }}>
    <span style={{ color: C.textMuted, fontWeight: 500, fontSize: 11.5 }}>{label}</span>
    <span style={{ ...(useMono ? mono : {}), fontWeight: bold ? 700 : 600, color: valueColor || C.textPri, fontSize: 12.5 }}>
      {value}
    </span>
  </div>
);

// Status derived from days-remaining for any compliance/validity date —
// shared between this view and the Add New Car wizard's Compliance step so
// "Expiring" / "Expired" never mean different things in the two places.
const complianceStatus = (days) => {
  if (days == null || isNaN(days)) return { label: "—", color: C.textMuted };
  if (days < 0) return { label: "Expired", color: C.red };
  if (days <= 30) return { label: "Expiring Soon", color: C.red };
  if (days <= 90) return { label: "Expiring", color: C.amber };
  return { label: "Active", color: C.green };
};

// Read-only row for a single compliance/validity date — shows the date plus
// an auto-computed days-remaining / status readout underneath, matching the
// wizard's Compliance step.
const ComplianceRow = ({ label, date }) => {
  const days = date ? daysUntil(date) : null;
  const st = complianceStatus(days);
  return (
    <div style={{
      display: "flex", justifyContent: "space-between", alignItems: "center",
      padding: "8px 0", borderBottom: `1px solid ${C.border}`, fontSize: 12,
    }}>
      <span style={{ color: C.textMuted, fontWeight: 500, fontSize: 11 }}>{label}</span>
      <div style={{ textAlign: "right" }}>
        <div style={{ ...mono, fontWeight: 600, fontSize: 12 }}>{date || "—"}</div>
        {date && (
          <div style={{ fontSize: 9.5, fontWeight: 700, color: st.color }}>
            {st.label}{days != null ? ` · ${days >= 0 ? `${days}d left` : `${Math.abs(days)}d overdue`}` : ""}
          </div>
        )}
      </div>
    </div>
  );
};

// Right-side slide-over drawer for logging a new expense. Rendered via a fixed
// backdrop + panel so opening/closing it never navigates away from the details page.
const ExpenseDrawer = ({ car, onAddExpense, onClose }) => {
  const [category, setCategory] = useState(EXPENSE_CATEGORIES[0]);
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(singaporeToday);
  const [error, setError] = useState("");

  // Repairs & Maintenance may be logged with the cost still unknown — the
  // actual amount gets confirmed later, on Complete Maintenance. Every other
  // category still needs a real amount up front.
  const isMaintenance = category === "Repairs & Maintenance";

  const handleSave = () => {
    const amt = amount === "" ? null : parseFloat(amount);
    if (!description.trim()) { setError("Add a short description for this expense."); return; }
    if (!isMaintenance && (!amt || amt <= 0)) { setError("Enter an amount greater than 0."); return; }
    if (isMaintenance && amt !== null && amt <= 0) { setError("Enter an amount greater than 0, or leave it blank until the cost is known."); return; }
    if (!date) { setError("Pick a date for this expense."); return; }
    if (typeof onAddExpense !== "function") { setError("Expense saving isn't wired up yet."); return; }

    const result = onAddExpense({ plate: car.plate, category, desc: description.trim(), amount: amt, date });
    if (result?.error) { setError(result.error); return; }
    onClose(); // save closes the drawer immediately; the page re-renders with fresh totals from props
  };

  return (
    <>
      <style>{`
        @keyframes fleetModalFade { from { opacity: 0; } to { opacity: 1; } }
        @keyframes fleetModalPop { from { opacity: 0; transform: translate(-50%, -50%) scale(0.96); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
      `}</style>
      {/* Light backdrop — keeps the Fleet Details page visible behind the modal */}
      {/* Backdrop click no longer closes the modal — close only via ✕. */}
      <div style={{ position: "fixed", inset: 0, background: "rgba(15, 23, 42, 0.22)", zIndex: 60, animation: "fleetModalFade 0.15s ease" }} />
      <div style={{
        position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)",
        width: "100%", maxWidth: 380, margin: "0 14px", maxHeight: "85vh",
        background: C.surface, zIndex: 61, display: "flex", flexDirection: "column",
        border: `1px solid ${C.border}`, borderRadius: 12,
        boxShadow: "0 16px 40px rgba(15, 23, 42, 0.18)", animation: "fleetModalPop 0.18s cubic-bezier(.2,.8,.2,1)",
        overflow: "hidden",
      }}>
        <div style={{ padding: "10px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: `1px solid ${C.border}` }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: C.navy }}>Add Vehicle Expense</div>
          <button onClick={onClose} aria-label="Close" style={{ background: "none", border: "none", fontSize: 14, color: C.textMuted, cursor: "pointer", lineHeight: 1, padding: 4 }}>✕</button>
        </div>

        <div style={{ padding: 12, overflowY: "auto", flex: 1 }}>
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 10, color: C.textMuted, fontWeight: 600, marginBottom: 3 }}>Category</div>
            <select value={category} onChange={(e) => setCategory(e.target.value)} style={{ ...fieldStyle, cursor: "pointer" }}>
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c} value={c}>{CATEGORY_META[c].icon} {c}</option>
              ))}
            </select>
          </div>
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 10, color: C.textMuted, fontWeight: 600, marginBottom: 3 }}>Description</div>
            <input type="text" value={description} onChange={(e) => setDescription(e.target.value)}
              placeholder="Enter description" style={fieldStyle} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8, marginBottom: 8 }}>
            <div>
              <div style={{ fontSize: 10, color: C.textMuted, fontWeight: 600, marginBottom: 3 }}>
                Amount (SGD){isMaintenance && <span style={{ color: C.textMuted, fontWeight: 400 }}> — optional</span>}
              </div>
              <input type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)}
                placeholder={isMaintenance ? "Leave blank if not yet known" : "0.00"} style={{ ...fieldStyle, fontFamily: mono.fontFamily }} />
            </div>
            <div>
              <div style={{ fontSize: 10, color: C.textMuted, fontWeight: 600, marginBottom: 3 }}>Date</div>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} min={DATE_MIN} max={DATE_MAX} style={fieldStyle} />
            </div>
          </div>

          {error && <div style={{ fontSize: 10.5, color: C.red, marginBottom: 8 }}>{error}</div>}

          <Btn primary small onClick={handleSave} style={{ width: "100%" }}>Save Expense</Btn>
        </div>
      </div>
    </>
  );
};

// ─────────────────────────────────────────────────────────────────────────
// Compact Vehicle Details Modal — overlays on top of Fleet list
// ─────────────────────────────────────────────────────────────────────────
// One cell in the Vehicle Details / Compliance & Validation grids — muted
// label above, bold value below, with hairline dividers on the right/bottom
// edges (skipped on the last column/row) so the grid reads as one card
// instead of loose text. Compliance cells additionally carry a small icon
// and a coloured "Active · Nd left" status line, reusing the exact same
// complianceStatus()/daysUntil() the rest of the app already uses, so the
// wording and thresholds can never disagree with anywhere else it appears.
const DetailGridCell = ({ label, value, icon, iconBg, iconColor, statusDate, lastCol, lastRow }) => {
  const days = statusDate ? daysUntil(statusDate) : null;
  const st = statusDate ? complianceStatus(days) : null;
  return (
    <div style={{
      padding: "14px 16px",
      borderRight: lastCol ? "none" : `1px solid ${C.border}`,
      borderBottom: lastRow ? "none" : `1px solid ${C.border}`,
      display: "flex", gap: icon ? 10 : 0, alignItems: icon ? "flex-start" : undefined,
    }}>
      {icon && (
        <span style={{ width: 32, height: 32, borderRadius: 10, background: iconBg || C.bg, color: iconColor || C.textMuted, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, flexShrink: 0 }}>
          {icon}
        </span>
      )}
      <div>
        <div style={{ fontSize: 11, color: C.textMuted, marginBottom: 4 }}>{label}</div>
        <div style={{ fontSize: 13.5, fontWeight: 700, color: C.textPri }}>{value}</div>
        {st && (
          <div style={{ fontSize: 10.5, fontWeight: 700, color: st.color, marginTop: 3 }}>
            {st.label}{days != null ? ` · ${days >= 0 ? `${days}d left` : `${Math.abs(days)}d overdue`}` : ""}
          </div>
        )}
      </div>
    </div>
  );
};

// Section header used above both grid cards on the Vehicle Overview tab —
// small icon in a tinted circle + bold title, same visual weight for both
// sections so neither reads as more or less important than the other.
const CardSectionHeading = ({ icon, tint, title }) => (
  <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "15px 18px", borderBottom: `1px solid ${C.border}`, background: C.surface }}>
    <span style={{ width: 32, height: 32, borderRadius: "50%", background: tint, color: C.teal, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 14, flexShrink: 0 }}>{icon}</span>
    <span style={{ fontSize: 14, fontWeight: 700, color: C.navy }}>{title}</span>
  </div>
);

const DETAIL_TABS = [
  { key: "overview", label: "Vehicle Overview", icon: "🚗" },
  { key: "investment", label: "Investment", icon: "🪙" },
  { key: "target", label: "Target", icon: "🎯" },
  { key: "financial", label: "Financial Summary", icon: "📄" },
  { key: "performance", label: "Performance", icon: "📈" },
];

const VehicleDetailsModal = ({ car, bookings, expenses, onAddExpense, onDelete, onCompleteMaintenance, onClose }) => {
  const fin = useMemo(() => computeCarFinancials(car, bookings, expenses), [car, bookings, expenses]);
  const d = daysUntil(car.coe);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState("overview");
  // Details is read-only — editing happens on the Edit Vehicle screen, so
  // there is one vehicle form and one set of validation rules, not two.
  const recoveryPct = fin.inv > 0 ? Math.min((fin.bookingRevenue / fin.inv) * 100, 100) : 0;
  const profitColor = fin.netProfit > 0 ? C.green : fin.netProfit < 0 ? C.red : C.amber;
  const regExpiryColor = d < 30 ? C.red : d < 90 ? C.amber : C.green;
  const regExpiryFaint = d < 30 ? C.redFaint : d < 90 ? C.amberFaint : C.greenFaint;

  return (
    <>
      <style>{`
        @keyframes detailsFade { from { opacity: 0; } to { opacity: 1; } }
        @keyframes detailsSlide { from { opacity: 0; transform: translateY(-20px); } to { opacity: 1; transform: translateY(0); } }
      `}</style>
      {/* Backdrop */}
      {/* Backdrop click no longer closes the details panel — close only via ✕. */}
      <div style={{ position: "fixed", inset: 0, background: "rgba(15, 23, 42, 0.3)", zIndex: 40, animation: "detailsFade 0.15s ease" }} />

      {/* Modal — widened from the old single-column layout so 5 tabs of
          content each fit without their own scrollbar in the common case;
          overflowY on the content area below is a safety net only. */}
      <div style={{
        position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)",
        width: "100%", maxWidth: 920, margin: "0 14px", maxHeight: "90vh",
        background: C.surface, zIndex: 41, display: "flex", flexDirection: "column",
        border: `1px solid ${C.border}`, borderRadius: 16,
        boxShadow: "0 24px 60px rgba(15, 23, 42, 0.25)", animation: "detailsSlide 0.2s cubic-bezier(.2,.8,.2,1)",
        overflow: "hidden",
      }}>
        {/* Header — vehicle identity on the left; live status, registration
            expiry and close on the right, all in one row. */}
        <div style={{ padding: "18px 22px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10, borderBottom: `1px solid ${C.border}`, flexShrink: 0 }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 800, color: C.navy }}>{car.make} {car.model}</div>
            <div style={{ fontSize: 12, color: C.textMuted, marginTop: 2 }}>{car.plate}</div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <StatusTag status={toFleetPageStatus(car.status)} />
            <div style={{ fontSize: 11, fontWeight: 700, padding: "6px 12px", borderRadius: 20, background: regExpiryFaint, color: regExpiryColor, whiteSpace: "nowrap" }}>
              {d < 30 ? "⚠" : d < 90 ? "⚡" : "✓"} Reg Expiry: {car.coe}
            </div>
            <button onClick={onClose} aria-label="Close" style={{ background: "none", border: "none", fontSize: 18, color: C.textMuted, cursor: "pointer", lineHeight: 1, padding: 4 }}>✕</button>
          </div>
        </div>

        {/* Active maintenance issue — visible regardless of which tab is open,
            since it's a state of the vehicle itself, not one tab's content.
            The only way this clears is the Complete Maintenance button below;
            nothing here does it automatically. */}
        {car.status === "Maintenance" && (
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start", background: C.amberFaint, borderBottom: `1px solid ${C.amber}55`, padding: "10px 22px", flexShrink: 0 }}>
            <span style={{ fontSize: 12 }}>🔧</span>
            <div style={{ fontSize: 11, color: C.amber, fontWeight: 600, lineHeight: 1.5 }}>
              Under maintenance{car.maintenanceStartDate ? ` since ${car.maintenanceStartDate}` : ""} — unavailable for new bookings until Complete Maintenance is used below.
            </div>
          </div>
        )}
        {car.status !== "Maintenance" && car.maintenanceCompletedAt && (
          <div style={{ fontSize: 10, color: C.textMuted, padding: "6px 22px 0", flexShrink: 0 }}>
            Last maintenance completed {new Date(car.maintenanceCompletedAt).toLocaleString()}
          </div>
        )}

        {/* Tab bar — same bordered/segmented look as the Booking View's
            sub-tab row: one continuous card divided by hairlines, the
            active segment picked out with a tinted fill + underline. */}
        <div style={{ display: "flex", border: `1px solid ${C.border}`, borderRadius: 12, overflow: "hidden", background: C.surface, margin: "18px 22px 0" }}>
          {DETAIL_TABS.map((t, i) => {
            const isActive = activeTab === t.key;
            return (
              <button key={t.key} onClick={() => setActiveTab(t.key)} style={{
                flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 7,
                padding: "11px 8px", border: "none", cursor: "pointer", fontFamily: "inherit",
                background: isActive ? C.tealFaint : C.surface,
                borderBottom: isActive ? `2px solid ${C.teal}` : "2px solid transparent",
                borderRight: i < DETAIL_TABS.length - 1 ? `1px solid ${C.border}` : "none",
                color: isActive ? C.teal : C.textSec,
                fontSize: 12.5, fontWeight: isActive ? 700 : 600, whiteSpace: "nowrap",
                transition: "background 0.15s, color 0.15s",
              }}>
                <span style={{ fontSize: 13 }}>{t.icon}</span>
                {t.label}
              </button>
            );
          })}
        </div>

        {/* Tab content */}
        <div style={{ padding: "18px 22px 6px", overflowY: "auto", flex: 1 }}>

          {activeTab === "overview" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ border: `1px solid ${C.border}`, borderRadius: 14, overflow: "hidden" }}>
                <CardSectionHeading icon="🚗" tint={C.tealFaint} title="Vehicle Details" />
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)" }}>
                  <DetailGridCell label="Make" value={car.make} />
                  <DetailGridCell label="Model" value={car.model} />
                  <DetailGridCell label="Year" value={car.year} lastCol />
                  <DetailGridCell label="Colour" value={car.color} lastRow />
                  <DetailGridCell label="Fuel Type" value={car.fuelType || "—"} lastRow />
                  <DetailGridCell label="Transmission" value={car.transmission || "—"} lastCol lastRow />
                </div>
              </div>

              <div style={{ border: `1px solid ${C.border}`, borderRadius: 14, overflow: "hidden" }}>
                <CardSectionHeading icon="🛡️" tint={C.tealFaint} title="Compliance & Validation" />
                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)" }}>
                  <DetailGridCell icon="🛡️" iconBg={C.blueFaint} iconColor={C.blue} label="Insurance Expiry" value={car.insuranceExpiry || "—"} statusDate={car.insuranceExpiry} />
                  <DetailGridCell icon="📄" iconBg={C.purpleFaint} iconColor={C.purple} label="LTA Transfer Validity" value={car.ltaTransferDate || "—"} statusDate={car.ltaTransferDate} lastCol />
                  <DetailGridCell icon="⚠️" iconBg={C.amberFaint} iconColor={C.amber} label="Road Tax Expiry" value={car.roadTaxExpiry || "—"} statusDate={car.roadTaxExpiry} lastRow />
                  <DetailGridCell icon="🔧" iconBg={C.purpleFaint} iconColor={C.purple} label="Inspection Due" value={car.inspectionExpiry || "—"} statusDate={car.inspectionExpiry} lastCol lastRow />
                </div>
              </div>
            </div>
          )}

          {activeTab === "investment" && (
            <div style={{ border: `1px solid ${C.border}`, borderRadius: 14, overflow: "hidden" }}>
              <CardSectionHeading icon="🪙" tint={C.tealFaint} title="Investment" />
              <div style={{ padding: "4px 18px 6px" }}>
                <CompactRow label="Purchase" value={fmt(car.purchase)} />
                <CompactRow label="Purchase Advance" value={fmt(car.purchaseAdvance || 0)} />
                <CompactRow label="Insurance" value={fmt(car.insurance)} />
                <CompactRow label="Registration" value={fmt(car.reg)} />
                <CompactRow label="Other Charges" value={fmt(car.otherCharges || 0)} />
                <CompactRow label="Total" value={fmt(fin.inv)} valueColor={C.green} bold />
              </div>
            </div>
          )}

          {activeTab === "target" && (
            <div style={{ border: `1px solid ${C.border}`, borderRadius: 14, overflow: "hidden" }}>
              <CardSectionHeading icon="🎯" tint={C.tealFaint} title="Target" />
              <div style={{ padding: "4px 18px 6px" }}>
                <CompactRow label="Target Rate" value={car.targetRate != null ? `SGD ${car.targetRate}/day` : "—"} useMono={false} />
                <CompactRow label="Running Days Target" value={car.runningDaysTarget != null ? `${car.runningDaysTarget} days/mo` : "—"} useMono={false} />
                <CompactRow label="Target Profit %" value={car.profitPctTarget != null ? `${car.profitPctTarget}%` : "—"} useMono={false} />
              </div>
            </div>
          )}

          {activeTab === "financial" && (
            <div style={{ border: `1px solid ${C.border}`, borderRadius: 14, overflow: "hidden" }}>
              <CardSectionHeading icon="📄" tint={C.tealFaint} title="Financial Summary" />
              <div style={{ padding: "4px 18px 6px" }}>
                <CompactRow label="Total Investment" value={fmt(fin.inv)} valueColor={C.navy} bold />
                <CompactRow label="Booking Revenue" value={fmt(fin.bookingRevenue)} valueColor={C.green} />
                <CompactRow label="Vehicle Expense" value={fmt(fin.vehicleExpense)} valueColor={C.amber} />
                <CompactRow label="Net Profit" value={fmt(fin.netProfit)} valueColor={profitColor} bold />
                <CompactRow label="ROI" value={`${fin.roi.toFixed(2)}%`} valueColor={profitColor} bold />
              </div>
            </div>
          )}

          {activeTab === "performance" && (
            <div style={{ border: `1px solid ${C.border}`, borderRadius: 14, overflow: "hidden" }}>
              <CardSectionHeading icon="📈" tint={C.tealFaint} title="Performance" />
              <div style={{ padding: "4px 18px 16px" }}>
                <CompactRow label="Rental Days" value={`${fin.rentalDays}d`} useMono={false} />
                <CompactRow label="Total Bookings" value={fin.totalBookings} useMono={false} />
                <CompactRow label="Recovery %" value={`${recoveryPct.toFixed(0)}%`} useMono={false} />
                <div style={{ marginTop: 12 }}>
                  <div style={{ position: "relative", height: 6, background: C.bg, borderRadius: 3, overflow: "hidden" }}>
                    <div style={{ width: `${recoveryPct}%`, height: "100%", background: C.teal, borderRadius: 3 }} />
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9, color: C.textMuted, marginTop: 4 }}>
                    <span>{fmt(fin.bookingRevenue)}</span>
                    <span>Target: {fmt(fin.inv)}</span>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Action Buttons — unchanged: one row, every button flex:1 so they
            land at the same height and share the width evenly regardless of
            how many are showing (Edit Vehicle lives on its own screen now,
            reachable from the table's pencil icon, so it isn't repeated here). */}
        <div style={{ display: "flex", gap: 8, padding: "18px 22px", borderTop: `1px solid ${C.border}`, flexShrink: 0 }}>
          <Btn small onClick={() => setDrawerOpen(true)} style={{ flex: 1, background: C.greenFaint, color: C.green, border: `1px solid ${C.green}` }}>
            + Add Vehicle Expense
          </Btn>
          {car.status === "Maintenance" && (
            <Btn small onClick={onCompleteMaintenance} style={{ flex: 1, background: C.tealFaint, color: C.teal, border: `1px solid ${C.teal}` }}>
              ✓ Complete Maintenance
            </Btn>
          )}
          <Btn small onClick={onDelete} style={{ flex: 1, background: C.redFaint, color: C.red, border: `1px solid ${C.red}` }}>Delete</Btn>
        </div>
      </div>

      {drawerOpen && (
        <ExpenseDrawer car={car} onAddExpense={onAddExpense} onClose={() => setDrawerOpen(false)} />
      )}
    </>
  );
};

// Helper function to categorize COE status
const getCOEStatus = (daysRemaining) => {
  if (daysRemaining < 0) return "Expired";
  if (daysRemaining <= 30) return "Expiring in 30 Days";
  if (daysRemaining <= 90) return "Expiring in 90 Days";
  if (daysRemaining <= 180) return "Expiring in 180 Days";
  return "Active";
};

// Accent color for each fleet status, used by the status filter pills.
// Exported so other screens (e.g. the Booking module's availability timeline)
// render the same four statuses with the exact same colors instead of
// maintaining a second color mapping that could drift out of sync.
export const STATUS_PILL_COLORS = {
  Available: C.green,
  Maintenance: C.amber,
  Upcoming: C.blue,
  "On Rental": C.blue,
  "Ending Today": C.red,
  Rented: C.blue,
  Booked: C.blue,
  Inactive: C.textMuted,
};
export const STATUS_PILL_FAINT = {
  Available: C.greenFaint,
  Maintenance: C.amberFaint,
  Upcoming: C.blueFaint,
  "On Rental": C.blueFaint,
  "Ending Today": C.redFaint,
  Rented: C.blueFaint,
  Booked: C.blueFaint,
  Inactive: C.bg,
};
const getStatusPillColor = (status) => STATUS_PILL_COLORS[status] || C.navy;
const getStatusPillFaint = (status) => STATUS_PILL_FAINT[status] || C.tealFaint;

// The Fleet page collapses the 5 live statuses into 3 buckets, using the SAME
// shared rule (fleetDisplayStatus) the Dashboard and metrics use, so every count
// agrees. Option B: Maintenance is its own bucket (a garaged car isn't
// "available"), so the pills read Available / On Rental / Maintenance and
// Total = Available + On Rental + Maintenance.
//   Upcoming      → Available    (car is free until the future booking starts)
//   Ending Today  → On Rental    (still out until the day ends)
//   Maintenance   → Maintenance  (its own bucket)
//   everything else passes through unchanged
const toFleetPageStatus = (status) => fleetDisplayStatus(status);

// Common rental-fleet colour names mapped to an accurate swatch — covers the
// descriptive names staff actually type (e.g. "Pearl White", "Jet Black")
// that a plain CSS colour keyword wouldn't recognize on its own. Keys are
// matched case-insensitively.
const COLOR_ALIASES = {
  silver: "#C0C0C0", white: "#F5F5F5", "pearl white": "#F5F5F5", ivory: "#F5F0E6",
  black: "#1A1A1A", "jet black": "#1A1A1A",
  blue: "#4472C4", "dark blue": "#1F3A66", navy: "#0F172A", "sky blue": "#7EC8E3",
  red: "#D64045", maroon: "#7C1D2E", wine: "#722F37",
  grey: "#8A8A8A", gray: "#8A8A8A", "dark grey": "#555555", "dark gray": "#555555",
  green: "#3E8E5A", "dark green": "#2F5D3A",
  gold: "#C9A15A", champagne: "#D9C6A5", beige: "#D8CDB8", brown: "#6B4226", bronze: "#8C5E32",
  orange: "#E0792C", yellow: "#E6C64A", purple: "#6C4FA1", pink: "#E38AAE",
};

// Resolves any free-typed vehicle colour to an accurate swatch: the alias
// table above first, then the browser's own CSS colour parser (covers any
// standard CSS keyword, hex, or rgb() typed directly), and only a neutral
// grey when the text genuinely isn't a recognizable colour.
const resolveColorSwatch = (name) => {
  const key = String(name || "").trim().toLowerCase();
  if (!key) return "#ccc";
  if (COLOR_ALIASES[key]) return COLOR_ALIASES[key];
  if (typeof document !== "undefined") {
    const probe = document.createElement("span").style;
    probe.color = "";
    probe.color = key;
    if (probe.color) return key;
  }
  return "#aaa";
};

// In-app replacement for window.confirm() on Delete — a real dialog styled
// like the rest of the app, with no browser chrome or "<site> says" text.
const DeleteConfirmModal = ({ car, onConfirm, onCancel }) => (
  <>
    <div style={{ position: "fixed", inset: 0, background: "rgba(15, 23, 42, 0.45)", zIndex: 300 }} />
    <div style={{
      position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)",
      background: C.surface, borderRadius: 14, boxShadow: "0 20px 60px rgba(15, 23, 42, 0.25)",
      zIndex: 301, width: "min(400px, calc(100vw - 32px))", padding: 24, textAlign: "center",
      boxSizing: "border-box",
    }}>
      <div style={{ width: 48, height: 48, borderRadius: "50%", background: C.redFaint, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, margin: "0 auto 14px" }}>🗑</div>
      <div style={{ fontSize: 15, fontWeight: 700, color: C.navy, marginBottom: 6 }}>Delete this vehicle?</div>
      <div style={{ fontSize: 12.5, color: C.textMuted, lineHeight: 1.5, marginBottom: 20 }}>
        <strong style={{ color: C.textPri }}>{car.make} {car.model} ({car.plate})</strong> will be permanently removed. This action cannot be undone.
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <Btn secondary onClick={onCancel} style={{ flex: 1 }}>Cancel</Btn>
        <Btn onClick={onConfirm} style={{ flex: 1, background: C.red, color: "#fff" }}>Delete</Btn>
      </div>
    </div>
  </>
);

// Confirms closing an active maintenance issue — the one deliberate step
// between "under maintenance" and "back on the road," since nothing else in
// the app is allowed to make that move for the user. Also collects the
// actual Maintenance Amount here — required, since this is the moment the
// real cost is known — which overwrites the linked Repairs & Maintenance
// expense (see addExpense/completeMaintenance in useFleetData.js) rather
// than being logged as some separate figure.
const CompleteMaintenanceConfirmModal = ({ car, expenses = [], onConfirm, onCancel }) => {
  // Pre-fill from whatever's already on the linked expense (e.g. an amount
  // entered upfront, or a partial estimate) — still fully editable, since the
  // number confirmed here is what actually gets saved.
  const linkedExpense = expenses.find((e) => e.id === car.maintenanceExpenseId);
  const [amount, setAmount] = useState(linkedExpense?.amount != null ? String(linkedExpense.amount) : "");
  const [error, setError] = useState("");

  const handleConfirm = () => {
    const amt = parseFloat(amount);
    if (!amt || amt <= 0) { setError("Enter the actual maintenance amount to complete this."); return; }
    onConfirm(amt);
  };

  return (
    <>
      <div style={{ position: "fixed", inset: 0, background: "rgba(15, 23, 42, 0.45)", zIndex: 300 }} />
      <div style={{
        position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)",
        background: C.surface, borderRadius: 14, boxShadow: "0 20px 60px rgba(15, 23, 42, 0.25)",
        zIndex: 301, width: "min(400px, calc(100vw - 32px))", padding: 24, textAlign: "center",
        boxSizing: "border-box",
      }}>
        <div style={{ width: 48, height: 48, borderRadius: "50%", background: C.tealFaint, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, margin: "0 auto 14px" }}>✓</div>
        <div style={{ fontSize: 15, fontWeight: 700, color: C.navy, marginBottom: 6 }}>Complete maintenance on this vehicle?</div>
        <div style={{ fontSize: 12.5, color: C.textMuted, lineHeight: 1.5, marginBottom: 16 }}>
          <strong style={{ color: C.textPri }}>{car.make} {car.model} ({car.plate})</strong> will be marked Available again and open for new bookings. This closes the active maintenance issue and records the completion date and time.
        </div>
        <div style={{ textAlign: "left", marginBottom: 20 }}>
          <div style={{ fontSize: 10, color: C.textMuted, fontWeight: 600, marginBottom: 3 }}>
            Maintenance Amount (SGD) <span style={{ color: C.red }}>*</span>
          </div>
          <input type="number" min="0" step="0.01" autoFocus value={amount}
            onChange={(e) => { setAmount(e.target.value); setError(""); }}
            placeholder="0.00" style={{ ...fieldStyle, fontFamily: mono.fontFamily }} />
          <div style={{ fontSize: 10, color: C.textMuted, marginTop: 4 }}>
            Updates the Repairs &amp; Maintenance expense for this issue — reflected everywhere in Expense Management.
          </div>
          {error && <div style={{ fontSize: 10.5, color: C.red, marginTop: 6 }}>{error}</div>}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Btn secondary onClick={onCancel} style={{ flex: 1 }}>Cancel</Btn>
          <Btn onClick={handleConfirm} style={{ flex: 1, background: C.teal, color: "#fff" }}>Complete Maintenance</Btn>
        </div>
      </div>
    </>
  );
};

// Compact rounded-square icon action button used in the Fleet table rows —
// same visual language as the Bookings list's row actions.
const IconBtn = ({ children, title, color, testid, onClick }) => (
  <button data-testid={testid} title={title} onClick={onClick} style={{
    width: 32, height: 32, display: "inline-flex", alignItems: "center", justifyContent: "center",
    borderRadius: 8, cursor: "pointer", fontSize: 13, lineHeight: 1,
    background: `${color}14`, border: `1px solid ${color}33`, color,
  }}>{children}</button>
);

// Pagination button for the Fleet table footer.
const FlPageBtn = ({ children, active, disabled, onClick }) => (
  <button onClick={onClick} disabled={disabled} style={{
    minWidth: 28, height: 28, padding: "0 8px", borderRadius: 6,
    border: `1px solid ${active ? C.teal : C.border}`,
    background: active ? C.teal : C.surface,
    color: active ? "#fff" : disabled ? C.textMuted : C.textSec,
    fontSize: 12, fontWeight: 600, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.5 : 1,
  }}>{children}</button>
);

// ─────────────────────────────────────────────────────────────────────────
// Fleet — table/filter list + modal details overlay
// ─────────────────────────────────────────────────────────────────────────
const Fleet = ({
  fleet = [], onAddFleet, onUpdateCar, onDeleteCar, calculateCarMetrics, bookings = [], expenses = [], onAddExpense,
  onCompleteMaintenanceCar,
  initialEditPlate, onInitialEditPlateHandled, initialViewPlate, onInitialViewPlateHandled,
  openAddOnEntry, onOpenAddOnEntryHandled,
  // Role & Permission (User Management → Role & Permission → Fleet). The
  // actual add/update/delete calls are already blocked centrally in
  // FleetOpzApp regardless of this prop — canCreate/canEdit/canDelete just
  // hide the corresponding buttons so the UI doesn't offer actions the
  // current role can't actually perform.
  canCreate = true, canEdit = true, canDelete = true,
  // Total Investor Investment, for the Fleet ↔ Investor warning (null when
  // the role can't see investor data).
  investorInvestmentTotal = null,
}) => {
  // Which car's details modal is open, keyed by plate (not a row index) so it
  // stays correct across pagination/filtering/sorting.
  const [openPlate, setOpenPlate] = useState(null);
  // Which car the Edit Vehicle screen is open for, again keyed by plate. The
  // table's Edit icon opens it directly; View opens the read-only details,
  // which has its own Edit Vehicle button.
  const [editPlate, setEditPlate] = useState(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [confirmDeleteCar, setConfirmDeleteCar] = useState(null);
  const [confirmMaintenanceCar, setConfirmMaintenanceCar] = useState(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedPlate, setSelectedPlate] = useState("All Plates");
  const [coeFilter, setCoeFilter] = useState("All Registration");
  const [statusPillFilter, setStatusPillFilter] = useState("All");
  const [sortField, setSortField] = useState(null);   // 'plate' | 'purchaseDate' | 'coe'
  const [sortDir, setSortDir] = useState("asc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Deep-link support from the Alerts page. Two separate entry points, because
  // the two alert types mean different things: a COE alert's "Renew Now" IS an
  // edit (the expiry date needs changing), while a maintenance alert's "View
  // Vehicle" is informational and should land on the read-only details.
  // Same "consume once" pattern as Booking.jsx's detailBookingId: the parent
  // hands off a plate, this opens it, then immediately clears it via the
  // handler so the same plate doesn't re-trigger on the next render.
  useEffect(() => {
    if (!initialEditPlate) return;
    setEditPlate(initialEditPlate);
    onInitialEditPlateHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialEditPlate]);

  useEffect(() => {
    if (!initialViewPlate) return;
    setOpenPlate(initialViewPlate);
    onInitialViewPlateHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialViewPlate]);

  // Dashboard's "Add Vehicle" Quick Action opens the Add New Car wizard
  // directly, rather than just landing on the Fleet page — same one-shot
  // hand-off pattern as initialEditPlate/initialViewPlate above.
  useEffect(() => {
    if (!openAddOnEntry) return;
    setWizardOpen(true);
    onOpenAddOnEntryHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openAddOnEntry]);

  // Generate unique plates from fleet (automatically updates when fleet changes)
  const uniquePlates = useMemo(() => {
    return fleet.map(c => c.plate).sort();
  }, [fleet]);

  // Status pill counts (Available / On Rental / etc.) — computed from the
  // full fleet so the numbers on the pills don't shift as other filters change.
  const statusCounts = useMemo(() => {
    const counts = {};
    fleet.forEach(c => { const s = toFleetPageStatus(c.status); counts[s] = (counts[s] || 0) + 1; });
    return counts;
  }, [fleet]);
  const statusPillOptions = useMemo(() => {
    return Object.keys(statusCounts).sort();
  }, [statusCounts]);

  // The "All Plates (N)" dropdown label tracks whichever status tab is active
  // — the total fleet size under "All", or that status's own count under
  // "Available" / "On Rental" / etc. — so the two filters read as one scope
  // instead of the label silently disagreeing with the pill just clicked.
  const allPlatesCount = statusPillFilter === "All" ? fleet.length : (statusCounts[statusPillFilter] || 0);

  // Combined filtering logic
  const filteredFleet = useMemo(() => {
    return fleet.filter(car => {
      // Search filter across 6 fields
      const searchLower = searchTerm.toLowerCase();
      const matchesSearch =
        car.plate.toLowerCase().includes(searchLower) ||
        car.make.toLowerCase().includes(searchLower) ||
        car.model.toLowerCase().includes(searchLower) ||
        car.year.toString().includes(searchLower) ||
        car.color.toLowerCase().includes(searchLower) ||
        toFleetPageStatus(car.status).toLowerCase().includes(searchLower);

      // Plate filter
      const matchesPlate = selectedPlate === "All Plates" || car.plate === selectedPlate;

      // Status pill filter (All / Available / On Rental / ...)
      const matchesStatusPill = statusPillFilter === "All" || toFleetPageStatus(car.status) === statusPillFilter;

      // Registration expiry filter (car.coe field kept for data compatibility)
      let matchesCOE = true;
      if (coeFilter !== "All Registration") {
        const daysRemaining = daysUntil(car.coe);
        const coeStatus = getCOEStatus(daysRemaining);
        matchesCOE = coeStatus === coeFilter;
      }

      return matchesSearch && matchesPlate && matchesStatusPill && matchesCOE;
    });
  }, [fleet, searchTerm, selectedPlate, statusPillFilter, coeFilter]);

  // Sort layered on top of the filter — sorts whatever filteredFleet currently
  // contains, so filter + sort compose cleanly instead of fighting each other.
  const sortedFleet = useMemo(() => {
    if (!sortField) return filteredFleet;
    const dir = sortDir === "asc" ? 1 : -1;
    const arr = [...filteredFleet];
    arr.sort((a, b) => {
      if (sortField === "plate") return a.plate.localeCompare(b.plate) * dir;
      // purchaseDate / coe are 'YYYY-MM-DD' strings — Date works, but missing
      // purchaseDate on older records shouldn't crash the sort, just sink to one end.
      const aVal = new Date(a[sortField] || 0).getTime();
      const bVal = new Date(b[sortField] || 0).getTime();
      return (aVal - bVal) * dir;
    });
    return arr;
  }, [filteredFleet, sortField, sortDir]);

  // Car whose details modal is open, resolved by plate against the current
  // sorted/filtered list (falls back to null if it's since been filtered out).
  const car = openPlate ? sortedFleet.find(c => c.plate === openPlate) : null;
  // Resolved against the whole fleet, not the filtered list, so the form stays
  // open even if an edit moves the vehicle out of the current filter.
  const editCar = editPlate ? fleet.find(c => c.plate === editPlate) : null;

  const handleSort = (field) => {
    if (sortField === field) {
      setSortDir(d => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir("asc");
    }
  };

  // Pagination — over the filtered + sorted list, so it always reflects
  // whatever Search/Filters/Sorting currently produced. Any change to those
  // (including the page size itself) resets back to page 1, so a search or
  // filter change never leaves the user stranded on a now-empty later page.
  const totalPages = Math.max(1, Math.ceil(sortedFleet.length / pageSize));
  const curPage = Math.min(page, totalPages);
  const pageRows = sortedFleet.slice((curPage - 1) * pageSize, curPage * pageSize);
  useEffect(() => { setPage(1); }, [searchTerm, selectedPlate, coeFilter, statusPillFilter, sortField, sortDir, pageSize]);

  const handleWizardComplete = (carData) => {
    onAddFleet(carData);
    setWizardOpen(false);
  };

  const handleDelete = (targetCar) => setConfirmDeleteCar(targetCar);

  const handleConfirmDelete = () => {
    onDeleteCar(confirmDeleteCar.plate);
    setConfirmDeleteCar(null);
    setOpenPlate(null);
  };

  const handleCompleteMaintenance = (targetCar) => setConfirmMaintenanceCar(targetCar);

  // The car stays open in the details modal afterwards (unlike Delete, it
  // still exists) — the status flips to Available and the banner disappears
  // in place, which is the clearest possible confirmation the flow worked.
  const handleConfirmCompleteMaintenance = (amount) => {
    onCompleteMaintenanceCar(confirmMaintenanceCar.plate, amount);
    setConfirmMaintenanceCar(null);
  };

  return (
    <div>
      {/* Page header — icon + title + subtitle, with the primary action on the right */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 16, marginBottom: 18, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ width: 44, height: 44, borderRadius: 12, background: C.tealFaint, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, flexShrink: 0 }}>🚗</div>
          <div>
            <div style={{ fontSize: 22, fontWeight: 700, color: C.navy, lineHeight: 1.1 }}>Fleet</div>
            <div style={{ fontSize: 12.5, color: C.textMuted, marginTop: 2 }}>Manage your vehicles, investment, and registration status</div>
          </div>
        </div>
        {canCreate && <Btn primary id="fleet-add-car" onClick={() => setWizardOpen(true)}>＋ Add New Car</Btn>}
      </div>

      <InvestmentLimitWarning fleetTotal={totalFleetInvestment(fleet)} investorTotal={investorInvestmentTotal} />

      {/* Add Car Wizard Modal */}
      {wizardOpen && (
        <AddCarWizard onComplete={handleWizardComplete} onClose={() => setWizardOpen(false)} fleet={fleet} investorInvestmentTotal={investorInvestmentTotal} />
      )}

      {/* Toolbar — search + plate filter + registration filter, same compact
          style as the Bookings page toolbar. */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 16, flexWrap: "wrap" }}>
        <div style={{ position: "relative", flex: 1, minWidth: 220 }}>
          <span style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", color: C.textMuted, fontSize: 13, pointerEvents: "none" }}>🔍</span>
          <input
            id="fleet-search"
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search by plate, make, model, year, colour, or status…"
            style={{ width: "100%", padding: "9px 12px 9px 34px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, fontSize: 12.5, color: C.textPri, outline: "none", fontFamily: "inherit", boxSizing: "border-box" }}
          />
        </div>
        <select
          id="fleet-filter-plate"
          value={selectedPlate}
          onChange={(e) => setSelectedPlate(e.target.value)}
          style={{ padding: "9px 12px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, fontSize: 12.5, fontWeight: 600, color: C.textSec, cursor: "pointer", fontFamily: "inherit", outline: "none" }}
        >
          <option value="All Plates">All Plates ({allPlatesCount})</option>
          {uniquePlates.map((plate) => <option key={plate} value={plate}>{plate}</option>)}
        </select>
        <select
          id="fleet-filter-status"
          value={coeFilter}
          onChange={(e) => setCoeFilter(e.target.value)}
          style={{ padding: "9px 12px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, fontSize: 12.5, fontWeight: 600, color: C.textSec, cursor: "pointer", fontFamily: "inherit", outline: "none" }}
        >
          <option value="All Registration">Registration: All</option>
          <option value="Active">Active</option>
          <option value="Expiring in 180 Days">Expiring in 180 Days</option>
          <option value="Expiring in 90 Days">Expiring in 90 Days</option>
          <option value="Expiring in 30 Days">Expiring in 30 Days</option>
          <option value="Expired">Expired</option>
        </select>
        {(searchTerm || selectedPlate !== "All Plates" || coeFilter !== "All Registration") && (
          <button id="fleet-clear-filters" onClick={() => { setSearchTerm(""); setSelectedPlate("All Plates"); setCoeFilter("All Registration"); }}
            style={{ padding: "9px 14px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, fontSize: 12.5, fontWeight: 600, color: C.textSec, cursor: "pointer", fontFamily: "inherit" }}>
            Clear filters
          </button>
        )}
      </div>

      {/* Status filter tabs — click a status to show only that status, click All to reset */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 16 }}>
        {[["All", fleet.length], ...statusPillOptions.map(s => [s, statusCounts[s]])].map(([label, count]) => {
          const isActive = statusPillFilter === label;
          const dotColor = label === "All" ? C.navy : getStatusPillColor(label);
          return (
            <button key={label} data-testid="fleet-status-filter" data-filter={label} onClick={() => setStatusPillFilter(label)} style={{
              display: "flex", alignItems: "center", gap: 7, padding: "7px 14px", borderRadius: 999,
              border: `1.5px solid ${isActive ? dotColor : C.border}`,
              background: isActive ? `${dotColor}14` : C.surface,
              color: isActive ? dotColor : C.textSec,
              fontSize: 12.5, fontWeight: 700, cursor: "pointer", transition: "all 0.12s",
            }}>
              {label !== "All" && <span style={{ width: 7, height: 7, borderRadius: "50%", background: dotColor, flexShrink: 0 }} />}
              {label}
              <span style={{
                fontSize: 11, fontWeight: 700, padding: "1px 7px", borderRadius: 999,
                background: isActive ? C.surface : C.bg, color: isActive ? dotColor : C.textMuted,
              }}>
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Fleet Table — full-width, compact rows, same shell as the Bookings list */}
      <Card>
        <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", minWidth: 780, borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ background: C.bg }}>
              {[
                { label: "Plate", field: "plate" },
                { label: "Vehicle", field: null },
                { label: "Investment", field: null },
                { label: "Purchase Date", field: "purchaseDate" },
                { label: "Reg. Expiry", field: "coe" },
                { label: "Status", field: null },
                { label: "Actions", field: null },
              ].map(({ label, field }) => {
                const isActive = field && sortField === field;
                const centered = label === "Actions";
                return (
                  <th key={label}
                    onClick={field ? () => handleSort(field) : undefined}
                    style={{
                      textAlign: centered ? "center" : "left", padding: "11px 14px", fontSize: 10, fontWeight: 700,
                      color: isActive ? C.navy : C.textMuted, textTransform: "uppercase", letterSpacing: 0.5,
                      borderBottom: `1px solid ${C.border}`, whiteSpace: "nowrap",
                      cursor: field ? "pointer" : "default", userSelect: "none",
                    }}>
                    {label}
                    {field && (
                      <span style={{ marginLeft: 4, opacity: isActive ? 1 : 0.35 }}>
                        {isActive ? (sortDir === "asc" ? "▲" : "▼") : "⇅"}
                      </span>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((c) => {
              const inv = totalInv(c);
              const d = daysUntil(c.coe);
              return (
                <tr key={c.plate} data-testid="fleet-row" data-plate={c.plate}
                  onClick={() => setOpenPlate(c.plate)}
                  onMouseEnter={(e) => { e.currentTarget.style.background = C.bg; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                  style={{ borderBottom: `1px solid ${C.border}`, cursor: "pointer", background: "transparent", transition: "background 0.12s" }}>
                  <td style={{ padding: "12px 14px", borderLeft: `3px solid ${C.green}`, whiteSpace: "nowrap" }}>
                    <PlateBadge plate={c.plate} small />
                  </td>
                  <td style={{ padding: "12px 14px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                      <div style={{ width: 10, height: 10, borderRadius: "50%", flexShrink: 0, background: resolveColorSwatch(c.color), border: `1px solid ${C.border}` }} />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: C.navy, whiteSpace: "nowrap" }}>{c.make} {c.model}</div>
                        <div style={{ fontSize: 10, color: C.textMuted, whiteSpace: "nowrap" }}>{c.year} · {c.color}</div>
                      </div>
                    </div>
                  </td>
                  <td style={{ padding: "12px 14px", ...mono, fontSize: 12, fontWeight: 700, color: C.navy, whiteSpace: "nowrap" }}>{fmt(inv)}</td>
                  <td style={{ padding: "12px 14px", fontSize: 11, color: C.textSec, whiteSpace: "nowrap" }}>{c.purchaseDate || "—"}</td>
                  <td style={{ padding: "12px 14px", fontSize: 11, whiteSpace: "nowrap", color: d < 30 ? C.red : d < 90 ? C.amber : C.textMuted, fontWeight: d < 90 ? 700 : 400 }}>
                    {c.coe || "—"} {d < 30 ? "⚠" : d < 90 ? "⚡" : ""}
                  </td>
                  <td style={{ padding: "12px 14px" }}><StatusTag status={toFleetPageStatus(c.status)} /></td>
                  <td style={{ padding: "9px 14px" }} onClick={(e) => e.stopPropagation()}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
                      <IconBtn testid="fleet-row-details" title="View Vehicle" color={C.green} onClick={() => setOpenPlate(c.plate)}>👁</IconBtn>
                      <IconBtn testid="fleet-row-edit" title="Edit Vehicle" color={C.green} onClick={() => setEditPlate(c.plate)}>✏️</IconBtn>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>

        {sortedFleet.length === 0 && (
          <div style={{ padding: 40, textAlign: "center", color: C.textMuted, fontSize: 13 }}>
            {fleet.length === 0 ? "No cars registered yet" : "No vehicles match your filters"}
          </div>
        )}

        {/* Pagination */}
        {sortedFleet.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 18px", borderTop: `1px solid ${C.border}`, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 11, color: C.textMuted }}>
              Showing {(curPage - 1) * pageSize + 1} to {Math.min(curPage * pageSize, sortedFleet.length)} of {sortedFleet.length} vehicles
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <FlPageBtn disabled={curPage === 1} onClick={() => setPage(curPage - 1)}>‹ Previous</FlPageBtn>
              {Array.from({ length: totalPages }, (_, i) => i + 1).map(p => (
                <FlPageBtn key={p} active={p === curPage} onClick={() => setPage(p)}>{p}</FlPageBtn>
              ))}
              <FlPageBtn disabled={curPage === totalPages} onClick={() => setPage(curPage + 1)}>Next ›</FlPageBtn>
              <select
                id="fleet-page-size"
                value={pageSize}
                onChange={(e) => setPageSize(Number(e.target.value))}
                style={{ marginLeft: 6, fontSize: 11.5, fontWeight: 600, color: C.textPri, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 6, padding: "5px 8px", cursor: "pointer", outline: "none", fontFamily: "inherit" }}
              >
                {[10, 20, 50].map(n => <option key={n} value={n}>{n} / page</option>)}
              </select>
            </div>
          </div>
        )}
      </Card>

      {confirmDeleteCar && (
        <DeleteConfirmModal car={confirmDeleteCar} onConfirm={handleConfirmDelete} onCancel={() => setConfirmDeleteCar(null)} />
      )}

      {confirmMaintenanceCar && (
        <CompleteMaintenanceConfirmModal car={confirmMaintenanceCar} expenses={expenses} onConfirm={handleConfirmCompleteMaintenance} onCancel={() => setConfirmMaintenanceCar(null)} />
      )}

      {/* Vehicle Details Modal Overlay */}
      {car && (
        <VehicleDetailsModal
          car={car}
          bookings={bookings}
          expenses={expenses}
          onAddExpense={onAddExpense}
          onDelete={() => handleDelete(car)}
          onCompleteMaintenance={() => handleCompleteMaintenance(car)}
          onClose={() => setOpenPlate(null)}
        />
      )}

      {/* Edit Vehicle — the Add Car form, pre-filled with this vehicle */}
      {editCar && (
        <EditVehicleForm
          car={editCar}
          fleet={fleet}
          investorInvestmentTotal={investorInvestmentTotal}
          onSave={(plate, updates) => { onUpdateCar(plate, updates); setEditPlate(null); }}
          onCancel={() => setEditPlate(null)}
        />
      )}
    </div>
  );
};

export default Fleet;
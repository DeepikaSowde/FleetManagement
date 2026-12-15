// One-time migration: import the client's cars from the filled
// "FleetOpz_Old_Fleet_Data_Template" Excel file.
//
//   node scripts/importOldFleet.js "<file.xlsx>"            dry run: prints every car + every problem, writes nothing
//   node scripts/importOldFleet.js "<file.xlsx>" --commit   inserts, only if the dry run is clean
//
// Sheet read: "Fleet" (one row per car). Columns are found by HEADER TEXT.
//
// Rules (the same ones the Add Car screen and /api/fleet enforce):
//   - Plate: 1-3 letters, 1-4 digits, optional last letter; must be new (spaces/case ignored).
//   - Year 4 digits; Fuel Type Petrol/Diesel/EV; Transmission Automatic/Manual (EV = Automatic).
//   - Purchase Price > 0; Purchase Advance <= Purchase Price; Purchase Date <= COE Expiry Date.
//   - An expired COE is allowed (the car is saved; it just cannot be booked until renewed).
//   - Maintenance %, min/max rate are the Add Car defaults (7.5 / 70 / 110). Target rate,
//     running days and profit target use the "Balanced" option of the Add Car wizard
//     (same formula as generateTargetOptions in frontend/src/theme.js).
//   - Fleet.create also writes the car's "Vehicle Purchase" expense, like Add Car does.
// Nothing is written unless every row is error-free and --commit is given.

const ExcelJS = require("exceljs");

const FUELS = ["Petrol", "Diesel", "EV"];
const GEARS = ["Automatic", "Manual"];
const PLATE_RE = /^[A-Za-z]{1,3}\s?\d{1,4}\s?[A-Za-z]?$/;
const normPlate = (p) => String(p).replace(/\s+/g, "").toUpperCase();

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
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
  if (m && +m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31) return `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
const amount = (v) => {
  if (isBlank(v)) return null;
  const n = Number(String(v).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : NaN;
};

// Balanced tier of generateTargetOptions (frontend/src/theme.js): 11% CAGR, 22 running days.
function balancedTarget({ investment, purchaseDate, coe }) {
  const days = (new Date(coe) - new Date(purchaseDate)) / 86400000;
  const daysToExpiry = Number.isFinite(days) && days > 30 ? days : 30;
  const years = daysToExpiry / 365;
  const fv = investment * Math.pow(1.11, years);
  return {
    targetRate: Math.round(fv / (years * 12) / 22),
    runningDaysTarget: 22,
    profitPctTarget: Math.round((fv / investment - 1) * 1000) / 10,
  };
}

async function analyse(file, existingPlates) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet("Fleet");
  if (!ws) throw new Error('No "Fleet" sheet in this file');
  const col = {};
  ws.getRow(1).eachCell((c, n) => { col[String(cellText(c.value)).replace(/\s*\*\s*$/, "").trim()] = n; });
  const need = ["Car Plate", "Brand", "Model", "Year", "Colour", "Fuel Type", "Transmission", "Purchase Price (SGD)",
    "Purchase Advance (SGD)", "Insurance (SGD)", "Registration (SGD)", "Other Charges (SGD)", "Purchase Date",
    "COE Expiry Date", "Insurance Expiry", "LTA Transfer Validity", "Road Tax Expiry", "Inspection Due"];
  const missing = need.filter((h) => !col[h]);
  if (missing.length) throw new Error(`Column(s) not found in the Fleet sheet: ${missing.join(", ")}`);
  const get = (r, h) => cellText(ws.getRow(r).getCell(col[h]).value);

  const seen = new Set(), out = [];
  const known = new Set([...existingPlates].map(normPlate));
  for (let r = 2; r <= ws.rowCount; r++) {
    if (need.every((h) => isBlank(get(r, h)))) continue;
    const errors = [], warnings = [];
    const plateRaw = String(get(r, "Car Plate") ?? "").trim();
    const need1 = (h) => { if (isBlank(get(r, h))) errors.push(`${h} is required`); };
    ["Car Plate", "Brand", "Model", "Year", "Colour", "Fuel Type", "Transmission", "Purchase Price (SGD)", "Purchase Date", "COE Expiry Date"].forEach(need1);

    if (plateRaw) {
      if (!PLATE_RE.test(plateRaw)) errors.push(`Car Plate "${plateRaw}" is not a valid Singapore plate`);
      const n = normPlate(plateRaw);
      if (known.has(n)) errors.push(`Car Plate ${plateRaw} is already in the Fleet`);
      if (seen.has(n)) errors.push(`Car Plate ${plateRaw} appears twice in this file`);
      seen.add(n);
    }
    const year = String(get(r, "Year") ?? "").trim();
    if (year && !/^\d{4}$/.test(year)) errors.push(`Year "${year}" must be exactly 4 digits`);
    const fuel = String(get(r, "Fuel Type") ?? "").trim();
    if (fuel && !FUELS.includes(fuel)) errors.push(`Fuel Type "${fuel}" must be one of ${FUELS.join(", ")}`);
    let gear = String(get(r, "Transmission") ?? "").trim();
    if (gear && !GEARS.includes(gear)) errors.push(`Transmission "${gear}" must be Automatic or Manual`);
    if (fuel === "EV" && gear === "Manual") errors.push("An EV is always Automatic");

    const money = {};
    for (const [h, k] of [["Purchase Price (SGD)", "purchase"], ["Purchase Advance (SGD)", "purchaseAdvance"], ["Insurance (SGD)", "insurance"],
      ["Registration (SGD)", "reg"], ["Other Charges (SGD)", "otherCharges"]]) {
      const n = amount(get(r, h));
      if (Number.isNaN(n)) errors.push(`${h} "${get(r, h)}" is not a number`);
      else if (n !== null && n < 0) errors.push(`${h} can't be negative`);
      money[k] = n ?? 0;
    }
    if (money.purchase <= 0 && !isBlank(get(r, "Purchase Price (SGD)"))) errors.push("Purchase Price must be more than 0");
    if (money.purchaseAdvance > money.purchase) errors.push("Purchase Advance can't be more than the Purchase Price");

    const dates = {};
    for (const [h, k] of [["Purchase Date", "purchaseDate"], ["COE Expiry Date", "coe"], ["Insurance Expiry", "insuranceExpiry"],
      ["LTA Transfer Validity", "ltaTransferDate"], ["Road Tax Expiry", "roadTaxExpiry"], ["Inspection Due", "inspectionExpiry"]]) {
      const raw = get(r, h);
      dates[k] = ymd(raw);
      if (!isBlank(raw) && !dates[k]) errors.push(`${h} "${raw}" is not a valid date (use day/month/year)`);
    }
    if (dates.purchaseDate && dates.coe && dates.purchaseDate > dates.coe) errors.push("Purchase Date can't be later than the COE Expiry Date");
    const today = new Date().toISOString().slice(0, 10);
    if (dates.coe && dates.coe < today) warnings.push(`COE expired on ${dates.coe} — saved, but the car cannot be booked until the COE is renewed`);

    let car = null;
    if (!errors.length) {
      const investment = money.purchase + money.purchaseAdvance + money.insurance + money.reg + money.otherCharges;
      car = {
        plate: plateRaw.replace(/\s+/g, "").toUpperCase(),
        make: String(get(r, "Brand")).trim(), model: String(get(r, "Model")).trim(),
        year: parseInt(year, 10), color: String(get(r, "Colour")).trim(),
        fuelType: fuel, transmission: fuel === "EV" ? "Automatic" : gear,
        ...money,
        purchaseDate: dates.purchaseDate, coe: dates.coe,
        insuranceExpiry: dates.insuranceExpiry || "", ltaTransferDate: dates.ltaTransferDate || "",
        roadTaxExpiry: dates.roadTaxExpiry || "", inspectionExpiry: dates.inspectionExpiry || "",
        maint: 7.5, minRate: 70, maxRate: 110, status: "Available",
        ...balancedTarget({ investment, purchaseDate: dates.purchaseDate, coe: dates.coe }),
      };
    }
    out.push({ row: r, plate: plateRaw, errors, warnings, car });
  }
  return out;
}

function report(items, json) {
  let ok = true;
  for (const it of items) {
    const c = it.car;
    console.log(`--- Row ${it.row}: ${it.plate}${c ? ` — ${c.make} ${c.model} ${c.year}, ${c.color}, ${c.fuelType}/${c.transmission}, cost ${c.purchase + c.purchaseAdvance + c.insurance + c.reg + c.otherCharges} · target ${c.targetRate}/day, ${c.runningDaysTarget} days, profit ${c.profitPctTarget}%` : ""}`);
    it.warnings.forEach((w) => console.log(`  WARNING: ${w}`));
    it.errors.forEach((e) => { console.log(`  ERROR: ${e}`); ok = false; });
    if (json && c) console.log(JSON.stringify(c, null, 1));
  }
  return ok;
}

async function main() {
  const file = process.argv[2], commit = process.argv.includes("--commit");
  if (!file) { console.error('Usage: node scripts/importOldFleet.js "<file.xlsx>" [--commit]'); process.exit(1); }
  const db = require("../src/config/db");
  const Fleet = require("../src/models/fleetModel");
  const { rows: cars } = await db.query("SELECT plate FROM cars");
  const items = await analyse(file, new Set(cars.map((c) => c.plate)));
  console.log(`Read ${items.length} car row(s). Fleet already has ${cars.length} car(s).\n`);
  if (!report(items, process.argv.includes("--json"))) { console.log("\nErrors found — fix the Excel file and re-run. NOTHING was written."); process.exit(1); }
  if (!commit) { console.log(`\nDry run only — all ${items.length} car(s) look valid. Re-run with --commit to insert them.`); process.exit(0); }
  for (const it of items) { const c = await Fleet.create(it.car); console.log(`Inserted ${c.plate}`); }
  console.log(`\nDone — ${items.length} car(s) inserted.`);
}

module.exports = { analyse, report, main };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

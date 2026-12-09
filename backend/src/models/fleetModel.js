// Data-access layer for cars (the fleet). Maps between the snake_case DB
// columns and the camelCase field names the React frontend expects, so the
// rest of the app works with clean JS objects.
const db = require("../config/db");
const Expense = require("./expenseModel");
const { checkMaintenanceStartDate } = require("../utils/maintenanceDate");
const Booking = require("./bookingModel");

// Fields that feed the car's Vehicle Purchase expense (amount and date).
const PURCHASE_FIELDS = ["purchase", "purchaseAdvance", "insurance", "reg", "otherCharges", "purchaseDate"];

// DB row (snake_case) -> frontend car object (camelCase).
function toCar(r) {
  if (!r) return null;
  return {
    plate: r.plate,
    make: r.make,
    model: r.model,
    year: r.year,
    color: r.color,
    fuelType: r.fuel_type,
    transmission: r.transmission,
    purchase: r.purchase === null ? null : Number(r.purchase),
    purchaseAdvance: r.purchase_advance === null ? null : Number(r.purchase_advance),
    insurance: r.insurance === null ? null : Number(r.insurance),
    reg: r.reg === null ? null : Number(r.reg),
    otherCharges: r.other_charges === null ? null : Number(r.other_charges),
    purchaseDate: r.purchase_date,
    insuranceExpiry: r.insurance_expiry,
    ltaTransferDate: r.lta_transfer_date,
    roadTaxExpiry: r.road_tax_expiry,
    inspectionExpiry: r.inspection_expiry,
    maint: r.maint === null ? null : Number(r.maint),
    coe: r.coe,
    status: r.status,
    minRate: r.min_rate === null ? null : Number(r.min_rate),
    maxRate: r.max_rate === null ? null : Number(r.max_rate),
    targetRate: r.target_rate === null ? null : Number(r.target_rate),
    runningDaysTarget: r.running_days_target === null ? null : Number(r.running_days_target),
    profitPctTarget: r.profit_pct_target === null ? null : Number(r.profit_pct_target),
    monthlyForecast: r.monthly_forecast === null ? null : Number(r.monthly_forecast),
    manualValue: r.manual_value === null ? null : Number(r.manual_value),
    maintenanceStartDate: r.maintenance_start_date,
    maintenanceCompletedAt: r.maintenance_completed_at,
    maintenanceAutoReleased: r.maintenance_auto_released,
    maintenanceExpenseId: r.maintenance_expense_id,
  };
}

async function getAll() {
  const { rows } = await db.query("SELECT * FROM cars ORDER BY created_at DESC");
  return rows.map(toCar);
}

async function getByPlate(plate) {
  const { rows } = await db.query("SELECT * FROM cars WHERE plate = $1", [plate]);
  return toCar(rows[0]);
}

// Case/space-insensitive lookup used to reject duplicate plates on create —
// the plate column itself is a case/space-sensitive PRIMARY KEY, so "SBA1234A"
// and "sba 1234 a" wouldn't collide there even though they're the same plate.
async function findByNormalizedPlate(plate) {
  const { rows } = await db.query(
    "SELECT * FROM cars WHERE LOWER(REPLACE(plate, ' ', '')) = LOWER(REPLACE($1, ' ', ''))",
    [plate]
  );
  return toCar(rows[0]);
}

// The car and its Vehicle Purchase expense are inserted together.
async function create(car) {
  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO cars (
         plate, make, model, year, color, fuel_type, transmission, purchase, purchase_advance, insurance,
         reg, other_charges, purchase_date, insurance_expiry, lta_transfer_date,
         road_tax_expiry, inspection_expiry, maint, coe, status, min_rate, max_rate,
         target_rate, running_days_target, profit_pct_target, monthly_forecast, maintenance_start_date,
         maintenance_completed_at, maintenance_auto_released, manual_value, maintenance_expense_id
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31
       )
       RETURNING *`,
      [
        car.plate, car.make, car.model, car.year, car.color, car.fuelType ?? null,
        car.transmission ?? null, car.purchase, car.purchaseAdvance ?? 0, car.insurance, car.reg,
        car.otherCharges ?? 0, car.purchaseDate, car.insuranceExpiry ?? null,
        car.ltaTransferDate ?? null, car.roadTaxExpiry ?? null, car.inspectionExpiry ?? null,
        car.maint, car.coe, car.status || "Available", car.minRate ?? null, car.maxRate ?? null,
        car.targetRate ?? null, car.runningDaysTarget ?? null, car.profitPctTarget ?? null,
        car.monthlyForecast ?? null,
        car.maintenanceStartDate ?? null, car.maintenanceCompletedAt ?? null,
        car.maintenanceAutoReleased ?? false, car.manualValue ?? null, car.maintenanceExpenseId ?? null,
      ]
    );
    const saved = toCar(rows[0]);
    await Expense.syncVehiclePurchase(client, saved);
    return saved;
  });
}

// Only Complete Maintenance (which sends completeMaintenance: true) releases a
// car from Maintenance, and a car out on rental can't be put into it.
async function checkMaintenanceChange(client, current, updates) {
  // A new or changed start date must pass the same check as an expense that
  // starts maintenance; resending the stored one is fine.
  const start = updates.maintenanceStartDate;
  if (start && start !== current.maintenanceStartDate) {
    checkMaintenanceStartDate(await Booking.forPlate(client, current.plate), current.plate, start);
  }
  if (updates.status === undefined) return;
  const was = current.status === "Maintenance";
  const will = updates.status === "Maintenance";
  let message = "";
  if (was && !will && updates.completeMaintenance !== true) {
    message = `${current.plate} is under maintenance. Use Complete Maintenance in Fleet to release it.`;
  } else if (!was && will) {
    const rental = await Booking.findRentalOn(client, current.plate);
    if (rental) message = `${current.plate} is on rental (booking ${rental.id}), so it can't be moved to Maintenance.`;
  }
  if (!message) return;
  const err = new Error(message);
  err.status = 409;
  throw err;
}

// Partial update via read-merge-write: fetch the current car, overlay only the
// fields the caller sent, and write the whole row back. This means an update
// like { targetRate: 50 } changes ONLY that field and leaves maintenance dates
// etc. intact — while an explicit { maintenanceStartDate: null } can still
// clear a field on purpose. (A COALESCE-per-column approach can't do both.)
async function update(plate, updates) {
  // Only a cost/date change touches the purchase expense — frequent status
  // updates must not overwrite a manual edit to that expense.
  const purchaseChanged = PURCHASE_FIELDS.some((f) => f in updates);
  return db.withTransaction(async (client) => {
    // Read under a row lock, so this write can't undo a status change (e.g. a
    // maintenance expense) saved between the read and the write.
    const { rows: found } = await client.query("SELECT * FROM cars WHERE plate = $1 FOR UPDATE", [plate]);
    const current = toCar(found[0]);
    if (!current) return null;
    await checkMaintenanceChange(client, current, updates);
    const c = { ...current, ...updates };
    const { rows } = await client.query(
      `UPDATE cars SET
         make = $2, model = $3, year = $4, color = $5, fuel_type = $6, transmission = $7,
         purchase = $8, purchase_advance = $9, insurance = $10, reg = $11, other_charges = $12,
         purchase_date = $13, insurance_expiry = $14, lta_transfer_date = $15, road_tax_expiry = $16,
         inspection_expiry = $17, maint = $18, coe = $19, status = $20, min_rate = $21,
         max_rate = $22, target_rate = $23, running_days_target = $24, profit_pct_target = $25,
         monthly_forecast = $26, maintenance_start_date = $27, maintenance_completed_at = $28,
         maintenance_auto_released = $29, manual_value = $30, maintenance_expense_id = $31
       WHERE plate = $1
       RETURNING *`,
      [
        plate, c.make, c.model, c.year, c.color, c.fuelType ?? null, c.transmission ?? null,
        c.purchase, c.purchaseAdvance ?? 0, c.insurance, c.reg, c.otherCharges ?? 0, c.purchaseDate,
        c.insuranceExpiry ?? null, c.ltaTransferDate ?? null, c.roadTaxExpiry ?? null,
        c.inspectionExpiry ?? null, c.maint, c.coe, c.status ?? "Available",
        c.minRate ?? null, c.maxRate ?? null, c.targetRate ?? null,
        c.runningDaysTarget ?? null, c.profitPctTarget ?? null, c.monthlyForecast ?? null,
        c.maintenanceStartDate ?? null, c.maintenanceCompletedAt ?? null,
        c.maintenanceAutoReleased ?? false, c.manualValue ?? null, c.maintenanceExpenseId ?? null,
      ]
    );
    const saved = toCar(rows[0]);
    if (purchaseChanged) await Expense.syncVehiclePurchase(client, saved);
    return saved;
  });
}

// Removing a car removes its Vehicle Purchase expense with it.
async function remove(plate) {
  return db.withTransaction(async (client) => {
    // bookings.plate cascades on delete, so deleting a car that was ever
    // rented would silently erase those bookings (and a changed booking's
    // record of this car). Refuse instead.
    if (await Booking.plateHasBookings(client, plate)) {
      const err = new Error(`${plate} can't be deleted because it has bookings on record.`);
      err.status = 409;
      throw err;
    }
    const { rowCount } = await client.query("DELETE FROM cars WHERE plate = $1", [plate]);
    if (rowCount > 0) await Expense.removeVehiclePurchase(client, plate);
    return rowCount > 0;
  });
}

module.exports = { getAll, getByPlate, findByNormalizedPlate, create, update, remove, toCar };

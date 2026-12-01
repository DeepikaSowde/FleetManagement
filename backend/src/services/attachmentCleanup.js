// Decides when an attachment's file may be deleted from storage: only once no
// saved booking refers to it. Removing a file in the booking form therefore
// changes nothing until that booking is actually saved.
const db = require("../config/db");
const storage = require("./storageService");

// Every storage key a booking refers to (including the older single
// `attachment` field and records that saved a full URL).
const keysOf = (booking) => [...(booking?.attachments || []), booking?.attachment]
  .map((a) => storage.keyFromRef(a?.key || a?.url))
  .filter(Boolean);

async function isReferenced(key) {
  const { rows } = await db.query("SELECT 1 FROM bookings WHERE details::text LIKE $1 LIMIT 1", [`%${key}%`]);
  return rows.length > 0;
}

async function deleteIfUnused(key) {
  if (!(await isReferenced(key))) await storage.deleteAttachment(key);
}

// After a booking save: delete the files that this save removed from it. Never
// throws — the booking is already saved, so a cleanup problem is only logged.
async function deleteRemoved(before, after) {
  try {
    const kept = new Set(keysOf(after));
    for (const key of new Set(keysOf(before))) {
      if (!kept.has(key)) await deleteIfUnused(key);
    }
  } catch (err) {
    console.error("Attachment cleanup failed for booking", before?.id, err.message);
  }
}

module.exports = { keysOf, deleteIfUnused, deleteRemoved };

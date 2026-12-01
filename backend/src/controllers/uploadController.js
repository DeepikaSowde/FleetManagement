// Request handling for /api/uploads/attachments.
const storage = require("../services/storageService");
const cleanup = require("../services/attachmentCleanup");

async function uploadAttachment(req, res, next) {
  try {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });
    const key = await storage.uploadAttachment(req.file.buffer, req.file.originalname);
    res.status(201).json({
      name: req.file.originalname,
      type: storage.contentTypeFor(req.file.originalname),
      size: req.file.size,
      key,
    });
  } catch (err) {
    next(err);
  }
}

// GET /link?ref=<key>&name=<file name>&download=1 — a temporary link to one file.
async function getAttachmentLink(req, res, next) {
  try {
    const key = storage.keyFromRef(req.query.ref);
    if (!key) return res.status(400).json({ message: "Unknown attachment" });
    const url = await storage.signedLink(key, {
      download: req.query.download === "1",
      name: String(req.query.name || ""),
    });
    res.set("Cache-Control", "no-store");
    res.json({ url });
  } catch (err) {
    next(err);
  }
}

// Deletes a file that no saved booking uses (one uploaded and then removed
// before saving). A file still on a booking is left alone; saving the booking
// without it is what deletes it.
async function removeAttachment(req, res, next) {
  try {
    const key = storage.keyFromRef(req.query.ref);
    if (!key) return res.status(400).json({ message: "Unknown attachment" });
    await cleanup.deleteIfUnused(key);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}

module.exports = { uploadAttachment, getAttachmentLink, removeAttachment };

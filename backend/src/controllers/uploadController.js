// Request handling for /api/uploads/attachments.
const storage = require("../services/storageService");

async function uploadAttachment(req, res, next) {
  try {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });
    const url = await storage.uploadAttachment(req.file.buffer, req.file.originalname, req.file.mimetype);
    res.status(201).json({ name: req.file.originalname, type: req.file.mimetype, size: req.file.size, url });
  } catch (err) {
    next(err);
  }
}

async function removeAttachment(req, res, next) {
  try {
    const { url } = req.query;
    if (!url) return res.status(400).json({ message: "url is required" });
    await storage.deleteAttachment(url);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
}

module.exports = { uploadAttachment, removeAttachment };

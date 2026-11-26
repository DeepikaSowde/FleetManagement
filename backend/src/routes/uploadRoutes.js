const express = require("express");
const ctrl = require("../controllers/uploadController");
const upload = require("../middleware/upload");
const { requireAuth } = require("../middleware/auth");
const { requirePermission } = require("../middleware/permission");

const router = express.Router();
router.use(requireAuth);
// Gated on the same Bookings module as the form these attachments belong to
// — anyone who can edit a booking can attach or remove its files, whether
// that edit happens while creating the booking or later.
router.use(requirePermission("Bookings", "edit"));

router.post("/", upload.single("file"), ctrl.uploadAttachment); // POST   /api/uploads/attachments
router.delete("/", ctrl.removeAttachment);                      // DELETE /api/uploads/attachments?url=...

// Multer's own errors (bad extension from fileFilter, file over the 5MB
// limit) land here instead of the controller — surfaced as 400s rather than
// falling through to the generic 500 in the app-level error handler.
router.use((err, req, res, next) => {
  if (err.name === "MulterError" || err.status === 400) {
    return res.status(400).json({ message: err.message });
  }
  next(err);
});

module.exports = router;

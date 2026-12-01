const express = require("express");
const ctrl = require("../controllers/uploadController");
const upload = require("../middleware/upload");
const { requireAuth } = require("../middleware/auth");
const { hasPermission } = require("../middleware/permission");

const router = express.Router();
router.use(requireAuth);

// Gated on the same Bookings module as the form these attachments belong to.
// Opening a file needs Bookings view; adding or removing one needs create or
// edit, since files are attached both while creating and while editing.
const allow = (...actions) => async (req, res, next) => {
  try {
    for (const action of actions) {
      if (await hasPermission(req.user.role, "Bookings", action)) return next();
    }
    res.status(403).json({ message: `Your role does not have ${actions.join(" or ")} access to Bookings.` });
  } catch (err) { next(err); }
};

router.get("/link", allow("view"), ctrl.getAttachmentLink);                              // GET    /api/uploads/attachments/link?ref=...
router.post("/", allow("create", "edit"), upload.single("file"), ctrl.uploadAttachment); // POST   /api/uploads/attachments
router.delete("/", allow("create", "edit"), ctrl.removeAttachment);                      // DELETE /api/uploads/attachments?ref=...

// Multer's own errors (bad extension from fileFilter, file over the 2MB
// limit) land here instead of the controller — surfaced as 400s rather than
// falling through to the generic 500 in the app-level error handler.
router.use((err, req, res, next) => {
  if (err.name === "MulterError" || err.status === 400) {
    return res.status(400).json({ message: err.message });
  }
  next(err);
});

module.exports = router;

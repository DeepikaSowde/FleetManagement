// Multer config for attachment uploads — memory storage (the file buffer goes
// straight to R2 in the controller, never touches local disk) with the same
// type/size rules the frontend already shows, re-checked here since a
// request can bypass the UI entirely.
const multer = require("multer");

const ALLOWED_EXTENSIONS = ["jpg", "jpeg", "png", "pdf", "doc", "docx", "xls", "xlsx"];
const MAX_ATTACHMENT_SIZE = 2 * 1024 * 1024; // 2MB — frontend auto-shrinks photos to fit

const upload = multer({
  storage: multer.memoryStorage(),
  // Browsers send file names as UTF-8; the default (latin1) garbles Chinese,
  // Tamil and accented names.
  defParamCharset: "utf8",
  limits: { fileSize: MAX_ATTACHMENT_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = file.originalname.includes(".") ? file.originalname.split(".").pop().toLowerCase() : "";
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      const err = new Error(`Unsupported file type ".${ext}". Allowed: JPG, JPEG, PNG, PDF, DOC, DOCX, XLS, XLSX.`);
      err.status = 400;
      return cb(err);
    }
    cb(null, true);
  },
});

module.exports = upload;

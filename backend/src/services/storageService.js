// Booking attachments live in a PRIVATE Cloudflare R2 bucket (S3-compatible
// object storage). They can include IC, passport and licence copies, so the
// bucket has no public URL: Postgres stores only each file's object key, and a
// file is opened through a short-lived signed link handed out to a logged-in
// user with Bookings access.
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const crypto = require("crypto");

const LINK_TTL_SECONDS = 5 * 60;

const CONTENT_TYPES = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const extensionOf = (name) => (String(name).includes(".") ? String(name).split(".").pop().toLowerCase() : "");
// Decided from the extension, never taken from the browser, so a file can't be
// stored (and later served) as some other kind of content.
const contentTypeFor = (name) => CONTENT_TYPES[extensionOf(name)] || "application/octet-stream";

// Matches only keys this app creates. Also finds the key at the end of a full
// URL, which is how attachments saved while the bucket was public are stored.
const KEY_RE = /(?:^|\/)(attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|jpeg|png|pdf|doc|docx|xls|xlsx))$/;
const keyFromRef = (ref) => KEY_RE.exec(String(ref || ""))?.[1] || null;

const REQUIRED_ENV = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME"];

let client = null;
function storage() {
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (missing.length) {
    console.error("File storage is not configured. Missing:", missing.join(", "));
    throw Object.assign(new Error("File storage isn't set up on the server yet."), { status: 503 });
  }
  client = client || new S3Client({
    region: "auto",
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
    // R2 doesn't need the SDK's newer default checksums.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return { client, bucket: process.env.R2_BUCKET_NAME };
}

// Returns the new object's key.
async function uploadAttachment(buffer, originalName) {
  const { client: s3, bucket } = storage();
  const key = `attachments/${crypto.randomUUID()}.${extensionOf(originalName)}`;
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: buffer,
    ContentType: contentTypeFor(originalName),
  }));
  return key;
}

// A link that opens (or downloads) one file and stops working after a few
// minutes.
async function signedLink(key, { download = false, name = "" } = {}) {
  const { client: s3, bucket } = storage();
  const fileName = encodeURIComponent(name || key.split("/").pop()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return getSignedUrl(s3, new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ResponseContentType: contentTypeFor(key),
    ResponseContentDisposition: `${download ? "attachment" : "inline"}; filename*=UTF-8''${fileName}`,
  }), { expiresIn: LINK_TTL_SECONDS });
}

// Best-effort: a bucket delete that fails (already gone, storage hiccup) should
// never block the booking change that led to it, so this never throws.
async function deleteAttachment(key) {
  try {
    const { client: s3, bucket } = storage();
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } catch (err) {
    console.error("R2 delete failed for", key, err.message);
  }
}

module.exports = { uploadAttachment, signedLink, deleteAttachment, keyFromRef, contentTypeFor };

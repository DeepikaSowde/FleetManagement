// Uploads/deletes booking attachments in Cloudflare R2 (S3-compatible object
// storage). Only the resulting public URL is ever persisted in Postgres —
// the file bytes themselves live entirely in the bucket, never in the DB.
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const crypto = require("crypto");

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

const BUCKET = process.env.R2_BUCKET_NAME;
const PUBLIC_URL = (process.env.R2_PUBLIC_URL || "").replace(/\/$/, "");

// Reverses uploadAttachment's URL so a later delete can find the same
// object a previous upload created. Anything that isn't one of ours (wrong
// prefix, already-deleted, hand-edited) resolves to null rather than
// guessing a key from arbitrary input.
function keyFromUrl(url) {
  if (!url || !PUBLIC_URL || !url.startsWith(`${PUBLIC_URL}/`)) return null;
  return decodeURIComponent(url.slice(PUBLIC_URL.length + 1));
}

async function uploadAttachment(buffer, originalName, contentType) {
  const ext = originalName.includes(".") ? originalName.split(".").pop().toLowerCase() : "";
  const key = `attachments/${crypto.randomUUID()}${ext ? `.${ext}` : ""}`;
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType || "application/octet-stream",
  }));
  return `${PUBLIC_URL}/${key}`;
}

// Best-effort: a bucket delete that fails (bad url, already gone, storage
// hiccup) should never block removing the attachment from the booking
// itself, so this never throws.
async function deleteAttachment(url) {
  const key = keyFromUrl(url);
  if (!key) return;
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
  } catch (err) {
    console.error("R2 delete failed for", url, err.message);
  }
}

module.exports = { uploadAttachment, deleteAttachment };

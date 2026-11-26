// Automatically shrinks a photo in the browser so it fits under the upload
// limit — staff never have to resize a phone photo themselves. Only JPG/PNG
// are touched; PDFs and Office files can't be re-encoded here, so they're
// returned as-is and the caller's size check decides whether they're allowed.

export const MAX_UPLOAD_SIZE = 2 * 1024 * 1024; // 2MB — same limit the backend enforces

const SHRINKABLE = ["image/jpeg", "image/png"];
const MAX_SIDE = 2560;           // starting long-edge in px; still sharp for ID cards
const MIN_SIDE = 800;            // never go smaller than this (text must stay readable)
const QUALITIES = [0.85, 0.75, 0.65, 0.55];

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("unreadable image")); };
    img.src = url;
  });
}

function encode(img, side, quality) {
  const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  const ctx = canvas.getContext("2d");
  // White background so a transparent PNG doesn't turn black as a JPEG.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

// Resolves to a File no larger than `limit` when possible. Files that are
// already small enough, or aren't JPG/PNG, come back unchanged. If even the
// smallest attempt is still too big, the original is returned and the
// caller's size check rejects it with its normal message.
export async function shrinkImage(file, limit = MAX_UPLOAD_SIZE) {
  if (file.size <= limit || !SHRINKABLE.includes(file.type)) return file;

  let img;
  try { img = await loadImage(file); } catch { return file; }

  for (let side = MAX_SIDE; side >= MIN_SIDE; side = Math.round(side * 0.8)) {
    for (const q of QUALITIES) {
      const blob = await encode(img, side, q);
      if (blob && blob.size <= limit) {
        const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
        return new File([blob], name, { type: "image/jpeg", lastModified: Date.now() });
      }
    }
  }
  return file;
}

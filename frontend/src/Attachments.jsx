// A booking's attachments, listed with View / Download. The files are private:
// each open asks the server for a temporary link, which it only gives to a
// logged-in user with Bookings access.
import { useEffect, useState } from "react";
import { C } from "./theme";
import api from "./services/api";

// What identifies a stored file: its key, or the full URL saved by an earlier
// build. (Even older records carry the file itself in `dataUrl`.)
export const attachmentRef = (att) => att?.key || att?.url || "";

const extensionOf = (att) => String(att?.name || "").split(".").pop().toLowerCase();
const isImage = (att) => String(att?.type || "").startsWith("image/") || ["jpg", "jpeg", "png"].includes(extensionOf(att));
// Word and Excel files can't be shown inside the browser — Download only.
const canView = (att) => isImage(att) || extensionOf(att) === "pdf";

async function attachmentLink(att, download = false) {
  const query = new URLSearchParams({ ref: attachmentRef(att), name: att.name || "", ...(download ? { download: "1" } : {}) });
  return (await api.get(`/uploads/attachments/link?${query}`)).url;
}

function clickLink(href, fileName) {
  const a = document.createElement("a");
  a.href = href;
  a.download = fileName || "attachment";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function viewAttachment(att) {
  // Opened before the request, while this is still the user's click, so the
  // browser doesn't block it as a pop-up.
  const tab = window.open("", "_blank");
  if (!tab) throw new Error("Allow pop-ups for this site to view files, or use Download.");
  tab.opener = null;
  try {
    if (attachmentRef(att)) {
      tab.location.href = await attachmentLink(att);
    } else {
      // Browsers refuse to navigate to a data: URL, so hand them a blob.
      const blob = await (await fetch(att.dataUrl)).blob();
      tab.location.href = URL.createObjectURL(blob);
    }
  } catch (err) {
    tab.close();
    throw err;
  }
}

async function downloadAttachment(att) {
  clickLink(attachmentRef(att) ? await attachmentLink(att, true) : att.dataUrl, att.name);
}

const thumbBox = { width: 40, height: 40, borderRadius: 6, flexShrink: 0 };

const Thumb = ({ att }) => {
  const ref = attachmentRef(att);
  const [src, setSrc] = useState("");
  useEffect(() => {
    let alive = true;
    setSrc("");
    if (isImage(att) && ref) attachmentLink(att).then((url) => { if (alive) setSrc(url); }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref]);
  const shown = isImage(att) ? src || (!ref ? att.dataUrl : "") : "";
  if (shown) return <img src={shown} alt="attachment preview" style={{ ...thumbBox, objectFit: "cover", border: `1px solid ${C.border}` }} />;
  return <div style={{ ...thumbBox, background: C.tealFaint, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18 }}>{isImage(att) ? "🖼️" : "📄"}</div>;
};

const actionStyle = { background: "none", border: "none", cursor: "pointer", fontSize: 11, fontWeight: 600, fontFamily: "inherit", flexShrink: 0, padding: 0 };

// `onRemove(index)` is passed only where the list can be edited.
export default function AttachmentList({ attachments = [], onRemove }) {
  const [error, setError] = useState("");
  const run = (action, att) => {
    setError("");
    action(att).catch((err) => setError(`Couldn't open "${att.name}". ${err.message}`));
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {attachments.map((att, idx) => (
        <div key={`${attachmentRef(att) || att.name}-${idx}`} style={{ display: "flex", alignItems: "center", gap: 10, padding: 8, border: `1px solid ${C.border}`, borderRadius: 8, background: C.bg }}>
          <Thumb att={att} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div title={att.name} style={{ fontSize: 12, fontWeight: 600, color: C.navy, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{att.name}</div>
            {att.size > 0 && <div style={{ fontSize: 10, color: C.textMuted }}>{(att.size / 1024).toFixed(0)} KB</div>}
          </div>
          {canView(att) && (
            <button type="button" onClick={() => run(viewAttachment, att)} style={{ ...actionStyle, color: C.teal }}>View</button>
          )}
          <button type="button" onClick={() => run(downloadAttachment, att)} style={{ ...actionStyle, color: C.teal }}>Download</button>
          {onRemove && (
            <button type="button" onClick={() => onRemove(idx)} style={{ ...actionStyle, color: C.red }}>Remove</button>
          )}
        </div>
      ))}
      {error && <div style={{ fontSize: 11, color: C.red }}>{error}</div>}
    </div>
  );
}

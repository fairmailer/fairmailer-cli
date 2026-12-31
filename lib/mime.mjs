import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";

export const MAX_ATTACHMENTS = 5;
export const MAX_ATTACHMENT_BYTES = 1_572_864; // 1.5 MiB decoded total

// Matches src/mail.rs BLOCKED_EXTENSIONS.
const BLOCKED_EXTENSIONS = new Set([
  "ade", "adp", "bat", "chm", "cmd", "com", "cpl", "dll", "exe", "hta", "ins", "isp", "jar",
  "js", "jse", "lib", "lnk", "mde", "msc", "msi", "msp", "mst", "pif", "ps1", "scr", "sct", "sh",
  "shb", "sys", "vb", "vbe", "vbs", "vxd", "wsc", "wsf", "wsh", "reg",
]);

const EXTENSION_MIME = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".md": "text/markdown",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ics": "text/calendar",
  ".zip": "application/zip",
};

export function inferContentType(filename) {
  const ext = extname(filename).toLowerCase();
  return EXTENSION_MIME[ext] || "application/octet-stream";
}

/**
 * Parse `<path>` or `<path>:<mime/type>` safely (preserving Windows drive prefixes like `C:\...`).
 */
export function splitAttachmentSpec(spec) {
  const raw = String(spec ?? "").trim();
  if (!raw) {
    throw new Error("Attachment path cannot be empty.");
  }
  const colon = raw.lastIndexOf(":");
  if (colon > 1) {
    const maybeMime = raw.slice(colon + 1);
    if (/^[a-z0-9.+-]+\/[a-z0-9.+_-]+$/i.test(maybeMime)) {
      return { filePath: raw.slice(0, colon), contentType: maybeMime };
    }
  }
  return { filePath: raw, contentType: null };
}

export function loadAttachments(specs = []) {
  if (specs.length > MAX_ATTACHMENTS) {
    throw new Error(`Too many attachments (${specs.length}). Maximum is ${MAX_ATTACHMENTS}.`);
  }
  let totalBytes = 0;
  return specs.map((spec) => {
    const { filePath, contentType } = splitAttachmentSpec(spec);
    const filename = basename(filePath);
    const ext = extname(filename).replace(/^\./, "").toLowerCase();
    if (ext && BLOCKED_EXTENSIONS.has(ext)) {
      throw new Error(`Blocked attachment extension ".${ext}" for "${filename}".`);
    }
    const bytes = readFileSync(filePath);
    if (bytes.length === 0) {
      throw new Error(`Attachment "${filePath}" is empty.`);
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `Total decoded attachment size (${totalBytes} bytes) exceeds 1.5 MiB (${MAX_ATTACHMENT_BYTES} bytes).`,
      );
    }
    return {
      filename,
      content: bytes.toString("base64"),
      content_type: contentType || inferContentType(filename),
    };
  });
}

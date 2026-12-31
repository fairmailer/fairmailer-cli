/**
 * TTY-aware terminal formatting, tables, and JSON output helpers.
 */

export function createPrinter({ json = false, quiet = false, noColor = false } = {}) {
  const color =
    !json &&
    !noColor &&
    !process.env.NO_COLOR &&
    Boolean(process.stdout.isTTY);

  const wrap = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  const bold = (s) => wrap("1", s);
  const dim = (s) => wrap("2", s);
  const green = (s) => wrap("32", s);
  const yellow = (s) => wrap("33", s);
  const red = (s) => wrap("31", s);
  const cyan = (s) => wrap("36", s);

  const statusTone = (value) => {
    const v = String(value ?? "").toLowerCase();
    if (["delivered", "verified", "operational", "pass", "active", "confirmed", "true", "a", "b"].includes(v)) {
      return green(value);
    }
    if (["queued", "sending", "sent", "pending", "delayed", "retrying", "soft_bounced", "warn", "c"].includes(v)) {
      return yellow(value);
    }
    if (["bounced", "complained", "failed", "rejected", "cancelled", "suppressed", "lost", "paused", "fail", "d", "f", "false"].includes(v)) {
      return red(value);
    }
    return String(value ?? "");
  };

  return {
    json,
    quiet,
    bold,
    dim,
    green,
    yellow,
    red,
    cyan,
    statusTone,
    out(data, renderHuman) {
      if (json) {
        process.stdout.write(JSON.stringify(data, null, 2) + "\n");
        return;
      }
      if (quiet) {
        return;
      }
      renderHuman();
    },
    line(text = "") {
      process.stdout.write(text + "\n");
    },
    err(text) {
      process.stderr.write(text + "\n");
    },
    kv(rows) {
      const width = rows.reduce((m, [k]) => Math.max(m, k.length), 0);
      for (const [k, v] of rows) {
        process.stdout.write(`${dim(k.padEnd(width))}  ${v ?? ""}\n`);
      }
    },
    table(headers, rows) {
      if (rows.length === 0) {
        process.stdout.write(dim("(none)") + "\n");
        return;
      }
      const stripAnsi = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*m/g, "");
      const widths = headers.map((h, i) =>
        Math.max(
          h.length,
          ...rows.map((r) => stripAnsi(r[i]).length),
        ),
      );
      const pad = (val, width) => {
        const s = String(val ?? "");
        const gap = Math.max(0, width - stripAnsi(s).length);
        return s + " ".repeat(gap);
      };
      process.stdout.write(headers.map((h, i) => bold(pad(h, widths[i]))).join("  ") + "\n");
      process.stdout.write(widths.map((w) => dim("-".repeat(w))).join("  ") + "\n");
      for (const row of rows) {
        process.stdout.write(row.map((cell, i) => pad(cell, widths[i])).join("  ") + "\n");
      }
    },
  };
}

export function formatTime(unixSec) {
  if (!unixSec) return "-";
  const n = Number(unixSec);
  if (!Number.isFinite(n) || n <= 0) return "-";
  return new Date(n * 1000).toISOString().replace(".000Z", "Z");
}

export function truncate(str, max = 48) {
  const s = String(str ?? "");
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}

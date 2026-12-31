import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

/**
 * Verify a FairMailer webhook signature on raw request bytes.
 * Matches `sdk/node/index.cjs` `verifyWebhook`.
 */
export function verifyWebhookSignature(secret, headers, body, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!secret) return { valid: false, reason: "missing_secret" };
  const normalized = {};
  for (const [k, v] of Object.entries(headers || {})) {
    normalized[k.toLowerCase()] = Array.isArray(v) ? v[0] : String(v ?? "");
  }
  const id = normalized["webhook-id"] || "";
  const ts = normalized["webhook-timestamp"] || "";
  const sig = normalized["webhook-signature"] || "";
  if (!id) return { valid: false, reason: "missing_webhook_id" };
  if (!/^\d+$/.test(ts)) return { valid: false, reason: "invalid_timestamp" };
  if (Math.abs(nowSeconds - Number(ts)) > 300) {
    return { valid: false, reason: "timestamp_expired" };
  }
  const expected = createHmac("sha256", secret)
    .update(`${id}.${ts}.`)
    .update(body)
    .digest();
  const given = Buffer.from(sig, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { valid: false, reason: "signature_mismatch" };
  }
  return { valid: true, reason: "ok", id, timestamp: Number(ts) };
}

/**
 * Start a lightweight local HTTP server to inspect incoming webhook requests.
 */
export function startWebhookListener({ host = "127.0.0.1", port = 3456, secret = "", onEvent }) {
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" });
      res.end("Method Not Allowed\n");
      return;
    }
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      const verification = secret
        ? verifyWebhookSignature(secret, req.headers, rawBody)
        : null;
      if (verification && !verification.valid) {
        onEvent?.({
          method: req.method,
          url: req.url,
          headers: req.headers,
          rawBody: rawBody.toString("utf8"),
          parsed: null,
          verification,
        });
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, reason: verification.reason }));
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        parsed = null;
      }
      onEvent?.({
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawBody: rawBody.toString("utf8"),
        parsed,
        verification,
      });
      res.writeHead(204);
      res.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        host: addr.address,
        port: addr.port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

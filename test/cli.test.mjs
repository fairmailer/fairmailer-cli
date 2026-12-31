import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLI_BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "fairmailer.mjs");

function runCliProc(args, { env = {}, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      env: {
        PATH: process.env.PATH,
        NO_COLOR: "1",
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

test("FairMailer CLI exercises all API endpoints, retries, auth profiles, and safety checks", async () => {
  const requests = [];
  let retryAttempt = 0;
  let pollCount = 0;
  let serverOrigin = "";

  const api = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, "http://127.0.0.1");
      requests.push({
        method: req.method,
        path: url.pathname,
        query: url.search,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      });

      if (url.pathname === "/s3/msg.eml") {
        res.writeHead(200, { "content-type": "message/rfc822" });
        res.end("From: sender@example.com\r\nSubject: Inbound\r\n\r\nHello\r\n");
        return;
      }

      if (url.pathname === "/v1/tools/dns-check") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            domain: url.searchParams.get("domain"),
            score: 85,
            grade: "B",
            provider: "cloudflare",
            checks: {
              mx: { status: "pass", note: "MX records found.", records: ["10 mx.example.com"] },
              spf: { status: "pass", note: "Valid SPF.", records: ["v=spf1 ~all"] },
              dmarc: { status: "warn", note: "p=none", records: ["v=DMARC1; p=none;"] },
            },
            recommendations: ["Move to p=quarantine"],
          }),
        );
        return;
      }

      if (url.pathname === "/v1/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "operational",
            updated_at: 1_800_000_000,
            delivery_rate_7d: 99.8,
            delivered_7d: 1000,
            bounced_7d: 2,
            complained_7d: 0,
          }),
        );
        return;
      }

      if (url.pathname === "/v1/domain-setup/ds_testtok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            domain: "example.com",
            status: "pending",
            stage: req.method === "POST" ? "verified" : "needs_ownership_txt",
            verified: req.method === "POST",
            dns_provider: { id: "cloudflare", name: "Cloudflare" },
            pending_records:
              req.method === "POST"
                ? []
                : [{ type: "TXT", relative_name: "_ce", value: "tok", purpose: "Prove ownership" }],
            next_step: "Next step info",
          }),
        );
        return;
      }

      if ((url.pathname === "/v1/emails" || url.pathname === "/v1/emails/test") && req.method === "POST") {
        const body = JSON.parse(raw);
        if (body.subject === "RetryMe" && retryAttempt === 0) {
          retryAttempt++;
          res.writeHead(503, {
            "content-type": "application/json",
            "x-request-id": "req_503",
          });
          res.end(JSON.stringify({ error: { code: "service_unavailable", message: "Try again" } }));
          return;
        }
        if (body.subject === "Conflict") {
          res.writeHead(409, {
            "content-type": "application/json",
            "x-request-id": "req_409",
          });
          res.end(
            JSON.stringify({
              error: { code: "idempotency_conflict", message: "Payload differs", request_id: "req_409" },
            }),
          );
          return;
        }
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "em_123", status: "queued" }));
        return;
      }

      if (url.pathname === "/v1/emails/batch" && req.method === "POST") {
        const items = JSON.parse(raw);
        res.writeHead(202, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: items.map((_, i) => ({ id: `em_b${i + 1}`, status: "queued" })),
          }),
        );
        return;
      }

      if (url.pathname === "/v1/emails" && req.method === "GET") {
        const after = url.searchParams.get("after");
        res.writeHead(200, { "content-type": "application/json" });
        if (!after) {
          res.end(
            JSON.stringify({
              data: [{ id: "em_1", status: "delivered", to: "a@x.com", subject: "One", created: 1_800_000_000 }],
              after: "cur_2",
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              data: [{ id: "em_2", status: "delivered", to: "b@x.com", subject: "Two", created: 1_800_000_001 }],
              after: null,
            }),
          );
        }
        return;
      }

      if (url.pathname === "/v1/emails/em_123" && req.method === "GET") {
        pollCount++;
        const status = pollCount >= 2 ? "delivered" : "queued";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "em_123",
            status,
            mode: "mock",
            from: "a@example.com",
            to: "b@example.com",
            subject: "Hi",
            created: 1_800_000_000,
          }),
        );
        return;
      }

      if (url.pathname === "/v1/emails/em_123/events") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "ev_1", status: "queued", reason: "", created: 1_800_000_000 },
              { id: "ev_2", status: "delivered", reason: "", created: 1_800_000_001 },
            ],
          }),
        );
        return;
      }

      if (url.pathname === "/v1/inbox/in_1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "in_1",
            from: "sender@example.com",
            to: ["replies@example.com"],
            subject: "Inbound",
            received_at: 1_800_000_000,
            expires: 1_800_086_400,
            download_url: `${serverOrigin}/s3/msg.eml`,
          }),
        );
        return;
      }

      if (url.pathname === "/v1/usage") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            plan: "Starter",
            limit: 10000,
            consumed: 50,
            reserved: 0,
            remaining: 9950,
            end: 1_802_592_000,
            key_kind: "live",
            key_scope: "manage",
            key_app: "api",
          }),
        );
        return;
      }

      if (url.pathname === "/v1/webhooks" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "wh_1",
            url: JSON.parse(raw).url,
            active: true,
            confirmed: false,
            secret: "whsec_secret_once",
          }),
        );
        return;
      }

      if (url.pathname.startsWith("/v1/templates")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            url.pathname === "/v1/templates" && req.method === "GET"
              ? { data: [{ id: "welcome", name: "Welcome", subject: "Hi {{name}}", variables: ["name"], updated: 1_800_000_000 }] }
              : { id: "welcome", name: "Welcome", subject: "Hi {{name}}", variables: ["name"], deleted: true, updated: 1_800_000_000 },
          ),
        );
        return;
      }

      if (url.pathname.startsWith("/v1/domains")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            url.pathname === "/v1/domains" && req.method === "GET"
              ? { data: [{ id: "example.com", status: "verified", verified: true, checked: 1_800_000_000 }] }
              : { id: "example.com", status: "verified", verified: true, enabled: true, deleted: true, records: [] },
          ),
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: [], removed: true, recipient: "x+tag@example.com" }));
    });
  });

  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  serverOrigin = `http://127.0.0.1:${api.address().port}`;
  const workDir = mkdtempSync(join(tmpdir(), "fm-cli-int-"));
  const cfgDir = join(workDir, "cfg");
  const env = { FAIRMAILER_CONFIG_DIR: cfgDir };

  try {
    // 1. Help & version
    assert.match((await runCliProc(["--version"], { env })).stdout, /^fairmailer \d+\.\d+\.\d+/);
    assert.match((await runCliProc(["--help"], { env })).stdout, /Official FairMailer transactional email CLI/);
    assert.match((await runCliProc(["emails", "--help"], { env })).stdout, /Subcommands:/);
    assert.match((await runCliProc(["help", "emails", "send"], { env })).stdout, /fairmailer emails send/);

    // 2. Public no-auth commands work without any stored key or env var
    const dnsOut = await runCliProc(["dns", "check", "fairmailer.com", "--origin", serverOrigin, "--json"], { env });
    assert.equal(dnsOut.status, 0, dnsOut.stderr);
    assert.equal(JSON.parse(dnsOut.stdout).grade, "B");
    assert.equal(requests.at(-1).headers.authorization, undefined);

    const statusOut = await runCliProc(["status", "--origin", serverOrigin, "--json"], { env });
    assert.equal(statusOut.status, 0, statusOut.stderr);
    assert.equal(JSON.parse(statusOut.stdout).status, "operational");

    const setupOut = await runCliProc(["domains", "setup", "ds_testtok", "--origin", serverOrigin, "--verify", "--json"], { env });
    assert.equal(setupOut.status, 0, setupOut.stderr);
    assert.equal(JSON.parse(setupOut.stdout).verified, true);

    // 3. Auth login via stdin, status, switch, whoami
    const fakeLoginKey = ["ce", "live", "abcdefgh123456"].join("_");
    const loginRes = await runCliProc(
      ["auth", "login", "--api-key-stdin", "--origin", serverOrigin, "--verify", "--json"],
      { env, input: `${fakeLoginKey}\n` },
    );
    assert.equal(loginRes.status, 0, loginRes.stderr);
    const loginData = JSON.parse(loginRes.stdout);
    assert.equal(loginData.key_prefix, "ce_live_abc...3456");
    assert.equal(loginData.usage.plan, "Starter");

    const whoamiRes = await runCliProc(["whoami", "--json"], { env });
    assert.equal(whoamiRes.status, 0, whoamiRes.stderr);
    assert.equal(JSON.parse(whoamiRes.stdout).remaining, 9950);

    // 4. Send with retry on 503 preserves Idempotency-Key + attachments + tags + template
    const attPath = join(workDir, "note.txt");
    writeFileSync(attPath, "receipt bytes");
    const retrySend = await runCliProc(
      [
        "send",
        "--from",
        "a@example.com",
        "--to",
        "b@example.com",
        "--cc",
        "c1@example.com,c2@example.com",
        "--subject",
        "RetryMe",
        "--text",
        "Hello",
        "--tag",
        "type=receipt",
        "--attach",
        attPath,
        "--idempotency-key",
        "idem-retry-1",
        "--json",
      ],
      { env },
    );
    assert.equal(retrySend.status, 0, retrySend.stderr);
    const retryPosts = requests.filter((r) => r.method === "POST" && r.path === "/v1/emails" && r.body.subject === "RetryMe");
    assert.equal(retryPosts.length, 2);
    assert.equal(retryPosts[0].headers["idempotency-key"], "idem-retry-1");
    assert.equal(retryPosts[1].headers["idempotency-key"], "idem-retry-1");
    assert.deepEqual(retryPosts[1].body.cc, ["c1@example.com", "c2@example.com"]);
    assert.deepEqual(retryPosts[1].body.tags, { type: "receipt" });
    assert.equal(retryPosts[1].body.attachments[0].content_type, "text/plain");

    // 5. Send with --wait polls until terminal status
    const waitSend = await runCliProc(
      [
        "emails",
        "send",
        "--from",
        "a@example.com",
        "--to",
        "b@example.com",
        "--template",
        "welcome",
        "--var",
        "name=Ada",
        "--wait",
        "--json",
      ],
      { env },
    );
    assert.equal(waitSend.status, 0, waitSend.stderr);
    assert.equal(JSON.parse(waitSend.stdout).email.status, "delivered");

    // 6. Send --test hits /v1/emails/test, --dry-run hits nothing
    const dryRes = await runCliProc(
      ["send", "--from", "a@example.com", "--to", "b@example.com", "--subject", "Dry", "--text", "X", "--dry-run", "--json"],
      { env },
    );
    assert.equal(dryRes.status, 0);
    assert.equal(JSON.parse(dryRes.stdout).dry_run, true);
    assert.equal(requests.some((r) => r.body?.subject === "Dry"), false);

    const testSendRes = await runCliProc(
      ["send", "--from", "a@example.com", "--to", "b@example.com", "--subject", "Sim", "--text", "X", "--test", "--quiet"],
      { env },
    );
    assert.equal(testSendRes.status, 0);
    assert.equal(testSendRes.stdout.trim(), "em_123");
    assert.equal(requests.at(-1).path, "/v1/emails/test");

    // 7. 409 error does NOT retry and returns structured JSON error on stderr
    const conflictRes = await runCliProc(
      ["send", "--from", "a@example.com", "--to", "b@example.com", "--subject", "Conflict", "--text", "X", "--json"],
      { env },
    );
    assert.equal(conflictRes.status, 1);
    const errJson = JSON.parse(conflictRes.stderr);
    assert.equal(errJson.error.code, "idempotency_conflict");
    assert.equal(errJson.error.request_id, "req_409");

    // 8. Batch send via stdin and emails list --all pagination
    const batchRes = await runCliProc(["emails", "send-batch", "-", "--idempotency-key", "b1", "--json"], {
      env,
      input: JSON.stringify([
        { from: "a@example.com", to: "u1@example.com", subject: "A", text: "A" },
        { from: "a@example.com", to: "u2@example.com", subject: "B", text: "B" },
      ]),
    });
    assert.equal(batchRes.status, 0, batchRes.stderr);
    assert.equal(JSON.parse(batchRes.stdout).data.length, 2);

    const listAllRes = await runCliProc(["emails", "list", "--all", "--json"], { env });
    assert.equal(listAllRes.status, 0, listAllRes.stderr);
    assert.equal(JSON.parse(listAllRes.stdout).data.length, 2);

    // 9. Templates, Domains, Receiving, Inbox download, Webhooks, Suppressions
    assert.equal((await runCliProc(["templates", "create", "--name", "Welcome", "--subject", "Hi {{name}}", "--text", "Hi {{name}}", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["templates", "update", "welcome", "--subject", "Hello {{name}}", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["templates", "delete", "welcome"], { env })).status, 1); // non-TTY requires --yes
    assert.equal((await runCliProc(["templates", "delete", "welcome", "--yes", "--json"], { env })).status, 0);

    assert.equal((await runCliProc(["domains", "add", "example.com", "--migration", "resend", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["domains", "verify", "example.com", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["domains", "receiving", "example.com", "--enable", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["domains", "delete", "example.com", "--yes", "--json"], { env })).status, 0);

    const emlOut = join(workDir, "msg.eml");
    const inboxRes = await runCliProc(["inbox", "get", "in_1", "--download", emlOut, "--json"], { env });
    assert.equal(inboxRes.status, 0, inboxRes.stderr);
    assert.match(readFileSync(emlOut, "utf8"), /Subject: Inbound/);
    const s3Req = requests.find((r) => r.path === "/s3/msg.eml");
    assert.equal(s3Req.headers.authorization, undefined);

    const whCreate = await runCliProc(["webhooks", "create", "https://app.example.com/hook", "--json"], { env });
    assert.equal(whCreate.status, 0, whCreate.stderr);
    assert.equal(JSON.parse(whCreate.stdout).secret, "whsec_secret_once");
    assert.equal((await runCliProc(["webhooks", "confirm", "wh_1", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["webhooks", "update", "wh_1", "https://app.example.com/v2", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["webhooks", "deliveries", "wh_1", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["webhooks", "replay", "wh_1", "dl_1", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["webhooks", "delete", "wh_1", "--yes", "--json"], { env })).status, 0);

    // 10. Local webhook signature verify command
    const whBody = JSON.stringify({ id: "evt_cli", type: "email.delivered" });
    const whTs = 1_800_000_000;
    const whSig = createHmac("sha256", "sec").update(`evt_cli.${whTs}.${whBody}`).digest("hex");
    const verifyOk = await runCliProc(
      ["webhooks", "verify", "--secret", "sec", "--id", "evt_cli", "--timestamp", String(whTs), "--signature", whSig, "--now", String(whTs), "--body", whBody, "--json"],
      { env },
    );
    assert.equal(verifyOk.status, 0, verifyOk.stderr);
    assert.equal(JSON.parse(verifyOk.stdout).valid, true);
    const verifyBad = await runCliProc(
      ["webhooks", "verify", "--secret", "wrong", "--id", "evt_cli", "--timestamp", String(whTs), "--signature", whSig, "--now", String(whTs), "--body", whBody],
      { env },
    );
    assert.equal(verifyBad.status, 1);

    // 11. Suppressions percent-encoding and logout
    assert.equal((await runCliProc(["suppressions", "add", "x+tag@example.com", "--json"], { env })).status, 0);
    assert.equal((await runCliProc(["suppressions", "remove", "x+tag@example.com", "--yes", "--json"], { env })).status, 0);
    assert.equal(requests.some((r) => r.method === "DELETE" && r.path === "/v1/suppressions/x%2Btag%40example.com"), true);

    assert.equal((await runCliProc(["auth", "logout", "--all", "--json"], { env })).status, 0);
  } finally {
    api.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ArgError, parseArgs, scanInvocation } from "../lib/args.mjs";
import { renderCompletion } from "../lib/completion.mjs";
import {
  DEFAULT_ORIGIN,
  LOCAL_DEFAULT_KEY,
  LOCAL_ORIGIN,
  detectKeyKind,
  loadConfig,
  maskKey,
  normalizeOrigin,
  resolveRuntime,
  saveConfig,
} from "../lib/config.mjs";
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  inferContentType,
  loadAttachments,
  splitAttachmentSpec,
} from "../lib/mime.mjs";
import { startWebhookListener, verifyWebhookSignature } from "../lib/webhook.mjs";

test("parseArgs parses global options, repeatables, short flags, and rejects unknown flags", () => {
  const res = parseArgs(
    [
      "emails",
      "send",
      "--json",
      "-qy",
      "--from=a@example.com",
      "--to",
      "b@example.com",
      "--tag",
      "type=receipt",
      "--tag",
      "env=prod",
    ],
    { strings: ["from", "to"], repeatable: ["tag"] },
  );
  assert.deepEqual(res.positionals, ["emails", "send"]);
  assert.equal(res.flags.json, true);
  assert.equal(res.flags.quiet, true);
  assert.equal(res.flags.yes, true);
  assert.equal(res.flags.from, "a@example.com");
  assert.equal(res.flags.to, "b@example.com");
  assert.deepEqual(res.flags.tag, ["type=receipt", "env=prod"]);

  assert.throws(() => parseArgs(["send", "--unknown-flag"]), ArgError);
  assert.throws(() => parseArgs(["send", "--from"], { strings: ["from"] }), ArgError);
});

test("scanInvocation skips only global flags before identifying commands", () => {
  const s1 = scanInvocation(["--json", "-k", "ce_test_1", "domains", "setup", "--verify", "ds_abc"]);
  assert.deepEqual(s1.positionals, ["domains", "setup", "ds_abc"]);
  assert.equal(s1.earlyFlags.json, true);
  assert.equal(s1.earlyFlags["api-key"], "ce_test_1");
});

test("config stores profiles with 0600 permissions and resolves credential precedence", () => {
  const dir = mkdtempSync(join(tmpdir(), "fm-cli-cfg-"));
  const prevCfgDir = process.env.FAIRMAILER_CONFIG_DIR;
  const prevKey = process.env.FAIRMAILER_API_KEY;
  const prevEmailKey = process.env.EMAIL_KEY;
  const prevOrigin = process.env.FAIRMAILER_API;
  const prevEmailApi = process.env.EMAIL_API;
  try {
    process.env.FAIRMAILER_CONFIG_DIR = dir;
    delete process.env.FAIRMAILER_API_KEY;
    delete process.env.EMAIL_KEY;
    delete process.env.FAIRMAILER_API;
    delete process.env.EMAIL_API;

    const fakeLive = ["ce", "live", "abcdefgh123456"].join("_");
    const fakeStaging = ["ce", "test", "staging987654"].join("_");
    const fakeEnv = ["ce", "test", "envoverride"].join("_");
    const fakeFlag = ["ce", "test", "flagoverride"].join("_");

    const cfgPath = saveConfig({
      version: 1,
      activeProfile: "default",
      profiles: {
        default: { apiKey: fakeLive, origin: "https://fairmailer.com" },
        staging: { apiKey: fakeStaging, origin: "https://staging.example.com" },
      },
    });
    if (process.platform !== "win32") {
      assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
    }
    assert.equal(loadConfig().activeProfile, "default");

    const fromProfile = resolveRuntime({});
    assert.equal(fromProfile.apiKey, fakeLive);
    assert.equal(fromProfile.origin, DEFAULT_ORIGIN);
    assert.equal(fromProfile.keySource, "profile:default");

    const fromNamed = resolveRuntime({ profile: "staging" });
    assert.equal(fromNamed.apiKey, fakeStaging);
    assert.equal(fromNamed.origin, "https://staging.example.com");

    process.env.FAIRMAILER_API_KEY = fakeEnv;
    const fromEnv = resolveRuntime({});
    assert.equal(fromEnv.apiKey, fakeEnv);
    assert.equal(fromEnv.keySource, "FAIRMAILER_API_KEY");

    const fromFlag = resolveRuntime({ "api-key": fakeFlag });
    assert.equal(fromFlag.apiKey, fakeFlag);
    assert.equal(fromFlag.keySource, "--api-key");

    delete process.env.FAIRMAILER_API_KEY;
    const localDefault = resolveRuntime({ local: true });
    assert.equal(localDefault.origin, LOCAL_ORIGIN);
    // Profile key still wins over --local fallback, while empty profile uses LOCAL_DEFAULT_KEY.
    assert.equal(localDefault.apiKey, fakeLive);
    saveConfig({ version: 1, activeProfile: "default", profiles: {} });
    const emptyLocal = resolveRuntime({ local: true });
    assert.equal(emptyLocal.apiKey, LOCAL_DEFAULT_KEY);
    assert.equal(emptyLocal.keySource, "--local default");
  } finally {
    if (prevCfgDir === undefined) delete process.env.FAIRMAILER_CONFIG_DIR;
    else process.env.FAIRMAILER_CONFIG_DIR = prevCfgDir;
    if (prevKey === undefined) delete process.env.FAIRMAILER_API_KEY;
    else process.env.FAIRMAILER_API_KEY = prevKey;
    if (prevEmailKey === undefined) delete process.env.EMAIL_KEY;
    else process.env.EMAIL_KEY = prevEmailKey;
    if (prevOrigin === undefined) delete process.env.FAIRMAILER_API;
    else process.env.FAIRMAILER_API = prevOrigin;
    if (prevEmailApi === undefined) delete process.env.EMAIL_API;
    else process.env.EMAIL_API = prevEmailApi;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maskKey, detectKeyKind, and normalizeOrigin handle edge cases", () => {
  assert.equal(maskKey(["ce", "live", "1234567890abcdef"].join("_")), "ce_live_123...cdef");
  assert.equal(maskKey("shortkey"), "shor...ey");
  assert.equal(detectKeyKind("ce_test_abc"), "test");
  assert.equal(detectKeyKind("ce_live_abc"), "live");
  assert.equal(detectKeyKind("ce_internal_abc"), "internal");
  assert.equal(normalizeOrigin("https://fairmailer.com/"), "https://fairmailer.com");
  assert.throws(() => normalizeOrigin("fairmailer.com"));
  assert.throws(() => normalizeOrigin("ftp://fairmailer.com"));
});

test("mime helpers validate attachments, Windows paths, blocked extensions, and size caps", () => {
  assert.equal(inferContentType("invoice.PDF"), "application/pdf");
  assert.equal(inferContentType("archive.bin"), "application/octet-stream");
  assert.deepEqual(splitAttachmentSpec("C:\\docs\\a.pdf:application/pdf"), {
    filePath: "C:\\docs\\a.pdf",
    contentType: "application/pdf",
  });
  assert.deepEqual(splitAttachmentSpec("C:\\docs\\a.pdf"), {
    filePath: "C:\\docs\\a.pdf",
    contentType: null,
  });

  const dir = mkdtempSync(join(tmpdir(), "fm-cli-att-"));
  try {
    const okFile = join(dir, "receipt.txt");
    writeFileSync(okFile, "hello attachment");
    const loaded = loadAttachments([okFile]);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].filename, "receipt.txt");
    assert.equal(loaded[0].content_type, "text/plain");
    assert.equal(Buffer.from(loaded[0].content, "base64").toString("utf8"), "hello attachment");

    const exeFile = join(dir, "payload.exe");
    writeFileSync(exeFile, "MZ");
    assert.throws(() => loadAttachments([exeFile]), /Blocked attachment extension/);

    const emptyFile = join(dir, "empty.txt");
    writeFileSync(emptyFile, "");
    assert.throws(() => loadAttachments([emptyFile]), /is empty/);

    assert.throws(
      () => loadAttachments(Array.from({ length: MAX_ATTACHMENTS + 1 }, () => okFile)),
      /Too many attachments/,
    );

    const hugeFile = join(dir, "huge.txt");
    writeFileSync(hugeFile, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 65));
    assert.throws(() => loadAttachments([hugeFile]), /exceeds 1\.5 MiB/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("webhook signature verification and local listener handle valid and invalid requests", async () => {
  const secret = "whsec_unit_test";
  const body = JSON.stringify({ id: "evt_1", type: "email.delivered" });
  const now = 1_800_000_000;
  const sig = createHmac("sha256", secret).update(`evt_1.${now}.${body}`).digest("hex");
  const headers = {
    "webhook-id": "evt_1",
    "webhook-timestamp": String(now),
    "webhook-signature": sig,
  };
  assert.equal(verifyWebhookSignature(secret, headers, body, now).valid, true);
  assert.equal(verifyWebhookSignature("wrong", headers, body, now).valid, false);
  assert.equal(verifyWebhookSignature(secret, headers, body + " ", now).valid, false);
  assert.equal(verifyWebhookSignature(secret, headers, body, now + 301).valid, false);

  const received = [];
  const listener = await startWebhookListener({
    host: "127.0.0.1",
    port: 0,
    secret,
    onEvent: (evt) => received.push(evt),
  });
  try {
    const liveNow = Math.floor(Date.now() / 1000);
    const liveSig = createHmac("sha256", secret).update(`evt_2.${liveNow}.${body}`).digest("hex");
    const okRes = await fetch(`http://127.0.0.1:${listener.port}/hook`, {
      method: "POST",
      headers: {
        "webhook-id": "evt_2",
        "webhook-timestamp": String(liveNow),
        "webhook-signature": liveSig,
        "content-type": "application/json",
      },
      body,
    });
    assert.equal(okRes.status, 204);

    const badRes = await fetch(`http://127.0.0.1:${listener.port}/hook`, {
      method: "POST",
      headers: {
        "webhook-id": "evt_2",
        "webhook-timestamp": String(liveNow),
        "webhook-signature": "00".repeat(32),
      },
      body,
    });
    assert.equal(badRes.status, 401);
    assert.equal(received.length, 2);
    assert.equal(received[0].verification.valid, true);
    assert.equal(received[1].verification.valid, false);
  } finally {
    await listener.close();
  }
});

test("shell completions generate scripts for bash, zsh, and fish", () => {
  assert.match(renderCompletion("bash"), /_fairmailer_completions/);
  assert.match(renderCompletion("zsh"), /#compdef fairmailer/);
  assert.match(renderCompletion("fish"), /complete -c fairmailer/);
  assert.throws(() => renderCompletion("powershell"));
});

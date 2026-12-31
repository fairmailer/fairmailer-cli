import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ArgError, parseArgs, scanInvocation } from "./args.mjs";
import { FairMailerApiError, FairMailerClient } from "./client.mjs";
import { renderCompletion } from "./completion.mjs";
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
  validateProfileName,
} from "./config.mjs";
import { loadAttachments } from "./mime.mjs";
import { createPrinter, formatTime, truncate } from "./output.mjs";
import { startWebhookListener, verifyWebhookSignature } from "./webhook.mjs";

const PKG_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
export const CLI_VERSION = JSON.parse(readFileSync(PKG_PATH, "utf8")).version;

const TERMINAL_EMAIL_STATUSES = new Set([
  "delivered",
  "bounced",
  "complained",
  "rejected",
  "failed",
  "cancelled",
  "suppressed",
  "quarantined",
]);

function readInputText(inlineValue, filePath, label) {
  if (inlineValue !== undefined && filePath !== undefined) {
    throw new ArgError(`Pass either --${label} or --${label}-file, not both.`);
  }
  if (inlineValue !== undefined) return inlineValue;
  if (filePath === undefined) return undefined;
  if (filePath === "-") return readFileSync(0, "utf8");
  return readFileSync(filePath, "utf8");
}

function readJsonInput(inlineValue, filePath, label) {
  const raw = readInputText(inlineValue, filePath, label);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new ArgError(`Invalid JSON for --${label}: ${err.message}`);
  }
}

function splitCommaAddresses(values = []) {
  const out = [];
  for (const raw of values) {
    for (const part of String(raw).split(",")) {
      const addr = part.trim();
      if (addr) out.push(addr);
    }
  }
  return out;
}

function parseKeyValList(items = [], allowColon = false) {
  const out = {};
  for (const item of items) {
    const raw = String(item);
    const eq = raw.indexOf("=");
    const colon = allowColon ? raw.indexOf(":") : -1;
    const idx =
      eq >= 0 && colon >= 0 ? Math.min(eq, colon) : eq >= 0 ? eq : colon;
    if (idx <= 0) {
      throw new ArgError(
        `Invalid key/value "${item}". Expected ${allowColon ? "key=value or key:value" : "key=value"}.`,
      );
    }
    const key = raw.slice(0, idx).trim();
    const val = raw.slice(idx + 1);
    if (!key) {
      throw new ArgError(`Empty key in "${item}".`);
    }
    out[key] = val;
  }
  return out;
}

function needArg(positionals, index, name) {
  const val = String(positionals[index] ?? "").trim();
  if (!val) {
    throw new ArgError(`Missing required argument: <${name}>`);
  }
  return val;
}

function clientFromRuntime(runtime) {
  return new FairMailerClient({
    origin: runtime.origin,
    apiKey: runtime.apiKey,
    timeoutMs: runtime.timeoutMs,
    userAgent: `fairmailer-cli/${CLI_VERSION}`,
  });
}

async function promptSecret(label) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new ArgError("Missing --api-key in non-interactive mode (pass --api-key or --api-key-stdin).");
  }
  process.stderr.write(label);
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const finish = (err, out) => {
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(out.trim());
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          finish(new Error("Aborted."));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          finish(null, value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function confirmDestructive(promptText, flags) {
  if (flags["dry-run"]) return "dry-run";
  if (flags.yes) return "proceed";
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new ArgError(
      "Refusing destructive action without confirmation. Re-run with --yes (-y) to confirm.",
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${promptText} Continue? [y/N] `);
    if (!/^(y|yes)$/i.test(answer.trim())) {
      throw new Error("Aborted.");
    }
    return "proceed";
  } finally {
    rl.close();
  }
}

function buildSendPayload(flags) {
  const from = String(flags.from ?? "").trim();
  const to = String(flags.to ?? "").trim();
  if (!from) throw new ArgError("Missing required option: --from");
  if (!to) throw new ArgError("Missing required option: --to");
  if (to.includes(",")) {
    throw new ArgError(
      "FairMailer accepts one --to address. Use --cc/--bcc for extra recipients or `emails send-batch` for separate emails.",
    );
  }

  const payload = { from, to };
  const cc = splitCommaAddresses(flags.cc);
  const bcc = splitCommaAddresses(flags.bcc);
  if (cc.length) payload.cc = cc;
  if (bcc.length) payload.bcc = bcc;
  if (flags["reply-to"]) payload.reply_to = String(flags["reply-to"]).trim();
  if (flags.subject !== undefined) payload.subject = flags.subject;

  const text = readInputText(flags.text, flags["text-file"], "text");
  const html = readInputText(flags.html, flags["html-file"], "html");
  if (text !== undefined) payload.text = text;
  if (html !== undefined) payload.html = html;

  const templateId = flags.template || flags["template-id"];
  if (templateId) {
    payload.template_id = String(templateId).trim();
    const varsObj = readJsonInput(flags.vars, flags["vars-file"], "vars") || {};
    if (typeof varsObj !== "object" || Array.isArray(varsObj)) {
      throw new ArgError("--vars must be a JSON object.");
    }
    const cliVars = parseKeyValList(flags.var, false);
    const merged = { ...varsObj, ...cliVars };
    if (Object.keys(merged).length > 0) {
      payload.variables = merged;
    }
  } else {
    if (flags.var?.length || flags.vars !== undefined || flags["vars-file"] !== undefined) {
      throw new ArgError("--var, --vars, and --vars-file require --template <id>.");
    }
    if (!payload.subject) {
      throw new ArgError("Missing required option: --subject (or use --template <id>).");
    }
    if (payload.text === undefined && payload.html === undefined) {
      throw new ArgError("Provide --text/--text-file, --html/--html-file, or --template <id>.");
    }
  }

  if (flags.tag?.length) {
    payload.tags = parseKeyValList(flags.tag, true);
  }
  if (flags.attach?.length) {
    payload.attachments = loadAttachments(flags.attach);
  }
  if (flags["scheduled-at"]) {
    const raw = String(flags["scheduled-at"]).trim();
    payload.scheduled_at = /^\d+$/.test(raw) ? Number(raw) : raw;
  }
  return payload;
}

function renderEmailSummary(printer, email) {
  printer.kv([
    ["ID", email.id],
    ["Status", printer.statusTone(email.status)],
    ["Mode", email.mode || "-"],
    ["From", email.from],
    ["To", email.to],
    ["CC", Array.isArray(email.cc) && email.cc.length ? email.cc.join(", ") : "-"],
    ["BCC", Array.isArray(email.bcc) && email.bcc.length ? email.bcc.join(", ") : "-"],
    ["Subject", email.subject],
    ["Reason", email.reason || "-"],
    ["Created", formatTime(email.created)],
  ]);
}

function renderDomainView(printer, dom) {
  printer.kv([
    ["Domain", dom.id],
    ["Status", printer.statusTone(dom.status)],
    ["Verified", printer.statusTone(String(Boolean(dom.verified)))],
    ["Checked", formatTime(dom.checked)],
    ...(dom.check_error ? [["Check error", printer.red(dom.check_error)]] : []),
    ...(dom.help ? [["Help", dom.help]] : []),
  ]);
  if (Array.isArray(dom.records) && dom.records.length > 0) {
    printer.line("");
    printer.table(
      ["OK", "Type", "Name", "Value", "Purpose"],
      dom.records.map((r) => [
        r.ok ? printer.green("yes") : printer.yellow("no"),
        r.type || "-",
        r.name || "-",
        r.value || "-",
        r.purpose || "-",
      ]),
    );
  }
}

async function pollEmailUntilSettled(client, emailId, waitTimeoutSec = 30) {
  const deadline = Date.now() + waitTimeoutSec * 1000;
  let email = await client.request("GET", `emails/${encodeURIComponent(emailId)}`);
  while (!TERMINAL_EMAIL_STATUSES.has(email.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    email = await client.request("GET", `emails/${encodeURIComponent(emailId)}`);
  }
  const eventsRes = await client.request("GET", `emails/${encodeURIComponent(emailId)}/events`);
  return { email, events: eventsRes.data || [] };
}

// ============================================================================
// Command Handlers
// ============================================================================

async function cmdAuthLogin(ctx) {
  const { flags, printer } = ctx;
  const profileName = validateProfileName(flags.profile || process.env.FAIRMAILER_PROFILE || "default");
  let apiKey = flags["api-key"] ? String(flags["api-key"]).trim() : "";
  if (!apiKey && flags["api-key-stdin"]) {
    apiKey = readFileSync(0, "utf8").trim();
  }
  if (!apiKey && flags.local) {
    apiKey = LOCAL_DEFAULT_KEY;
  }
  if (!apiKey) {
    apiKey = await promptSecret(`Enter FairMailer API key for profile "${profileName}": `);
  }
  if (!apiKey) {
    throw new ArgError("API key cannot be empty.");
  }

  const origin = flags.origin || flags.api
    ? normalizeOrigin(flags.origin || flags.api)
    : flags.local
      ? LOCAL_ORIGIN
      : DEFAULT_ORIGIN;

  let usage = null;
  if (flags.verify) {
    const client = new FairMailerClient({
      origin,
      apiKey,
      timeoutMs: ctx.runtime.timeoutMs,
      userAgent: `fairmailer-cli/${CLI_VERSION}`,
    });
    usage = await client.request("GET", "usage");
  }

  const cfg = loadConfig();
  cfg.activeProfile = profileName;
  cfg.profiles[profileName] = {
    apiKey,
    origin,
    updatedAt: new Date().toISOString(),
  };
  const savedPath = saveConfig(cfg);

  const result = {
    saved: true,
    profile: profileName,
    origin,
    key_prefix: maskKey(apiKey),
    key_kind: detectKeyKind(apiKey),
    config_path: savedPath,
    ...(usage ? { usage } : {}),
  };
  printer.out(result, () => {
    printer.line(printer.green(`Saved profile "${profileName}" (${maskKey(apiKey)}) -> ${origin}`));
    printer.line(printer.dim(`Config: ${savedPath}`));
    if (usage) {
      printer.line(
        `Verified: plan=${usage.plan}, kind=${usage.key_kind}, scope=${usage.key_scope}, remaining=${usage.remaining}/${usage.limit}`,
      );
    }
  });
}

async function cmdAuthStatus(ctx) {
  const { flags, runtime, printer } = ctx;
  const base = {
    profile: runtime.profileName,
    origin: runtime.origin,
    origin_source: runtime.originSource,
    configured: Boolean(runtime.apiKey),
    key_prefix: maskKey(runtime.apiKey),
    key_kind: detectKeyKind(runtime.apiKey),
    key_source: runtime.keySource,
    config_path: runtime.configPath,
  };
  let usage = null;
  let verifyError = null;
  if (!flags.offline && runtime.apiKey) {
    try {
      usage = await clientFromRuntime(runtime).request("GET", "usage");
    } catch (err) {
      verifyError = err.message;
    }
  }
  const out = { ...base, ...(usage ? { usage } : {}), ...(verifyError ? { verify_error: verifyError } : {}) };
  printer.out(out, () => {
    printer.kv([
      ["Profile", runtime.profileName],
      ["Origin", `${runtime.origin} (${runtime.originSource})`],
      ["API key", runtime.apiKey ? `${maskKey(runtime.apiKey)} (${runtime.keySource})` : printer.yellow("not configured")],
      ["Config file", runtime.configPath],
      ...(usage
        ? [
            ["Plan", usage.plan],
            ["Key scope", `${usage.key_kind} / ${usage.key_scope} / app=${usage.key_app || "api"}`],
            ["Remaining", `${usage.remaining} / ${usage.limit}`],
          ]
        : []),
      ...(verifyError ? [["Verify error", printer.red(verifyError)]] : []),
    ]);
  });
}

async function cmdAuthList(ctx) {
  const { runtime, printer } = ctx;
  const cfg = runtime.config;
  const names = Object.keys(cfg.profiles).sort();
  const list = names.map((name) => ({
    profile: name,
    active: name === cfg.activeProfile,
    origin: cfg.profiles[name]?.origin || DEFAULT_ORIGIN,
    key_prefix: maskKey(cfg.profiles[name]?.apiKey),
    key_kind: detectKeyKind(cfg.profiles[name]?.apiKey),
    updated_at: cfg.profiles[name]?.updatedAt || null,
  }));
  printer.out({ active_profile: cfg.activeProfile, profiles: list }, () => {
    printer.table(
      ["Active", "Profile", "Key", "Kind", "Origin"],
      list.map((p) => [
        p.active ? printer.green("*") : "",
        p.profile,
        p.key_prefix || "-",
        p.key_kind,
        p.origin,
      ]),
    );
  });
}

async function cmdAuthSwitch(ctx) {
  const name = validateProfileName(needArg(ctx.positionals, 0, "profile"));
  const cfg = loadConfig();
  if (!cfg.profiles[name]) {
    throw new Error(`Profile "${name}" does not exist. Run \`fairmailer auth login --profile ${name}\` first.`);
  }
  cfg.activeProfile = name;
  saveConfig(cfg);
  ctx.printer.out({ active_profile: name }, () => {
    ctx.printer.line(ctx.printer.green(`Switched active profile to "${name}".`));
  });
}

async function cmdAuthLogout(ctx) {
  const { flags, runtime, printer } = ctx;
  const cfg = loadConfig();
  if (flags.all) {
    const count = Object.keys(cfg.profiles).length;
    cfg.profiles = {};
    cfg.activeProfile = "default";
    saveConfig(cfg);
    printer.out({ removed_all: true, count }, () => {
      printer.line(`Removed ${count} stored profile(s).`);
    });
    return;
  }
  const target = validateProfileName(flags.profile || runtime.profileName);
  const existed = Boolean(cfg.profiles[target]);
  delete cfg.profiles[target];
  if (cfg.activeProfile === target) {
    cfg.activeProfile = Object.keys(cfg.profiles)[0] || "default";
  }
  saveConfig(cfg);
  printer.out({ removed: existed, profile: target }, () => {
    printer.line(
      existed
        ? `Removed profile "${target}".`
        : `Profile "${target}" was not stored.`,
    );
  });
}

async function cmdEmailsSend(ctx) {
  const { flags, runtime, printer } = ctx;
  const payload = buildSendPayload(flags);
  const endpoint = flags.test ? "emails/test" : "emails";
  const client = clientFromRuntime(runtime);
  const idem = flags["idempotency-key"]
    ? String(flags["idempotency-key"]).trim()
    : client.newIdempotencyKey();

  if (flags["dry-run"]) {
    const preview = { dry_run: true, endpoint: `/v1/${endpoint}`, idempotency_key: idem, body: payload };
    printer.out(preview, () => {
      printer.line(printer.yellow(`Dry run: POST /v1/${endpoint}`));
      printer.line(JSON.stringify(preview, null, 2));
    });
    return;
  }

  const queued = await client.request("POST", endpoint, {
    body: payload,
    idempotencyKey: idem,
  });

  if (flags.wait) {
    const waitSec = flags["wait-timeout"] ? Number(flags["wait-timeout"]) : 30;
    if (!Number.isFinite(waitSec) || waitSec <= 0) {
      throw new ArgError(`Invalid --wait-timeout "${flags["wait-timeout"]}".`);
    }
    const settled = await pollEmailUntilSettled(client, queued.id, waitSec);
    if (printer.quiet) {
      printer.line(settled.email.id);
      return;
    }
    printer.out(settled, () => {
      renderEmailSummary(printer, settled.email);
      if (settled.events.length) {
        printer.line("");
        printer.table(
          ["Time", "Status", "Reason"],
          settled.events.map((e) => [
            formatTime(e.created),
            printer.statusTone(e.status),
            e.reason || "-",
          ]),
        );
      }
    });
    return;
  }

  if (printer.quiet) {
    printer.line(queued.id);
    return;
  }
  printer.out({ ...queued, idempotency_key: idem }, () => {
    printer.line(`${printer.green("Queued")} ${queued.id} (status: ${queued.status}, idempotency-key: ${idem})`);
  });
}

async function cmdEmailsSendBatch(ctx) {
  const { flags, positionals, runtime, printer } = ctx;
  const source = needArg(positionals, 0, "file.json|-");
  const raw = source === "-" ? readFileSync(0, "utf8") : readFileSync(source, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ArgError(`Invalid JSON in ${source}: ${err.message}`);
  }
  const messages = Array.isArray(parsed) ? parsed : parsed?.messages;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 100) {
    throw new ArgError("Batch input must be a JSON array (or { messages: [...] }) of 1 to 100 email objects.");
  }

  const client = clientFromRuntime(runtime);
  const idem = flags["idempotency-key"]
    ? String(flags["idempotency-key"]).trim()
    : client.newIdempotencyKey();

  if (flags["dry-run"]) {
    printer.out({ dry_run: true, count: messages.length, idempotency_key: idem }, () => {
      printer.line(printer.yellow(`Dry run: POST /v1/emails/batch (${messages.length} messages, Idempotency-Key: ${idem})`));
    });
    return;
  }

  const res = await client.request("POST", "emails/batch", {
    body: messages,
    idempotencyKey: idem,
  });

  if (printer.quiet) {
    for (const item of res.data || []) printer.line(item.id);
    return;
  }
  printer.out({ ...res, idempotency_key: idem }, () => {
    printer.table(
      ["#", "ID", "Status"],
      (res.data || []).map((item, idx) => [
        String(idx + 1),
        item.id,
        printer.statusTone(item.status),
      ]),
    );
    printer.line(printer.dim(`Idempotency-Key: ${idem}`));
  });
}

async function cmdEmailsList(ctx) {
  const { flags, runtime, printer } = ctx;
  const client = clientFromRuntime(runtime);
  const maxPages = flags.limit ? Math.max(1, Number(flags.limit)) : 20;
  const items = [];
  let after = flags.after;
  let lastPage = null;

  for (let page = 0; page < (flags.all ? maxPages : 1); page++) {
    const res = await client.request("GET", "emails", {
      query: {
        after,
        status: flags.status,
        to: flags.to,
        tag: flags.tag,
      },
    });
    lastPage = res;
    items.push(...(res.data || []));
    after = res.after;
    if (!after) break;
  }

  const out = flags.all ? { data: items, after: after || null } : lastPage;
  printer.out(out, () => {
    printer.table(
      ["ID", "Status", "To", "Subject", "Mode", "Created"],
      items.map((e) => [
        e.id,
        printer.statusTone(e.status),
        truncate(e.to, 32),
        truncate(e.subject, 36),
        e.mode || "-",
        formatTime(e.created),
      ]),
    );
    if (out.after) {
      printer.line(printer.dim(`Next cursor: --after ${out.after}`));
    }
  });
}

async function cmdEmailsGet(ctx) {
  const id = needArg(ctx.positionals, 0, "email-id");
  const email = await clientFromRuntime(ctx.runtime).request("GET", `emails/${encodeURIComponent(id)}`);
  ctx.printer.out(email, () => renderEmailSummary(ctx.printer, email));
}

async function cmdEmailsEvents(ctx) {
  const id = needArg(ctx.positionals, 0, "email-id");
  const client = clientFromRuntime(ctx.runtime);
  const [email, eventsRes] = await Promise.all([
    client.request("GET", `emails/${encodeURIComponent(id)}`),
    client.request("GET", `emails/${encodeURIComponent(id)}/events`),
  ]);
  const out = { email, events: eventsRes.data || [] };
  ctx.printer.out(out, () => {
    renderEmailSummary(ctx.printer, email);
    ctx.printer.line("");
    ctx.printer.table(
      ["Time", "Status", "Reason"],
      out.events.map((ev) => [
        formatTime(ev.created),
        ctx.printer.statusTone(ev.status),
        ev.reason || "-",
      ]),
    );
  });
}

async function cmdContactsImport({ flags, positionals, runtime, printer }) {
  const path = needArg(positionals, 0, "file");
  const body = /[.]json$/i.test(path)
    ? { contacts: readJsonInput(undefined, path, "contacts") }
    : { csv: readInputText(undefined, path, "csv") };
  body.preview = Boolean(flags.preview);
  if (flags["dry-run"]) {
    return printer.out({ path, preview: body.preview }, () => printer.line("Dry run: POST /v1/contacts/import"));
  }
  const result = await clientFromRuntime(runtime).request("POST", "contacts/import", { body });
  printer.out(result, () => {
    printer.line(`${result.valid} valid, ${result.duplicates.length} duplicates, ${result.written} written`);
    if (result.invalid.length) printer.line("Invalid data rows: " + result.invalid.join(", "));
  });
  if (result.invalid.length) process.exitCode = 1;
}

async function cmdTemplatesList(ctx) {
  const res = await clientFromRuntime(ctx.runtime).request("GET", "templates");
  const rows = res.data || [];
  ctx.printer.out(res, () => {
    ctx.printer.table(
      ["ID", "Name", "Subject", "Variables", "Updated"],
      rows.map((t) => [
        t.id,
        truncate(t.name, 26),
        truncate(t.subject, 34),
        (t.variables || []).join(", ") || "-",
        formatTime(t.updated),
      ]),
    );
  });
}

async function cmdTemplatesGet(ctx) {
  const id = needArg(ctx.positionals, 0, "template-id");
  const tpl = await clientFromRuntime(ctx.runtime).request("GET", `templates/${encodeURIComponent(id)}`);
  ctx.printer.out(tpl, () => {
    ctx.printer.kv([
      ["ID", tpl.id],
      ["Name", tpl.name],
      ["Subject", tpl.subject],
      ["Variables", (tpl.variables || []).join(", ") || "-"],
      ["Updated", formatTime(tpl.updated)],
    ]);
    if (tpl.text) {
      ctx.printer.line("\n--- Text ---\n" + tpl.text);
    }
    if (tpl.html) {
      ctx.printer.line("\n--- HTML ---\n" + tpl.html);
    }
  });
}

async function cmdTemplatesCreate(ctx) {
  const { flags, runtime, printer } = ctx;
  const name = String(flags.name ?? "").trim();
  const subject = String(flags.subject ?? "").trim();
  if (!name) throw new ArgError("Missing required option: --name");
  if (!subject) throw new ArgError("Missing required option: --subject");

  const body = { name, subject };
  if (flags.id) body.id = String(flags.id).trim();
  const text = readInputText(flags.text, flags["text-file"], "text");
  const html = readInputText(flags.html, flags["html-file"], "html");
  if (text !== undefined) body.text = text;
  if (html !== undefined) body.html = html;
  if (text === undefined && html === undefined) {
    throw new ArgError("Provide --text/--text-file or --html/--html-file.");
  }

  const created = await clientFromRuntime(runtime).request("POST", "templates", { body });
  printer.out(created, () => {
    printer.line(printer.green(`Created template "${created.id}"`));
    printer.kv([
      ["Name", created.name],
      ["Subject", created.subject],
      ["Variables", (created.variables || []).join(", ") || "-"],
    ]);
  });
}

async function cmdTemplatesUpdate(ctx) {
  const id = needArg(ctx.positionals, 0, "template-id");
  const { flags, runtime, printer } = ctx;
  const body = {};
  if (flags.name !== undefined) body.name = flags.name;
  if (flags.subject !== undefined) body.subject = flags.subject;
  const text = readInputText(flags.text, flags["text-file"], "text");
  const html = readInputText(flags.html, flags["html-file"], "html");
  if (text !== undefined) body.text = text;
  if (html !== undefined) body.html = html;
  if (Object.keys(body).length === 0) {
    throw new ArgError("Specify at least one field to update: --name, --subject, --text/--text-file, --html/--html-file.");
  }

  const updated = await clientFromRuntime(runtime).request(
    "PATCH",
    `templates/${encodeURIComponent(id)}`,
    { body },
  );
  printer.out(updated, () => {
    printer.line(printer.green(`Updated template "${updated.id}"`));
    printer.kv([
      ["Name", updated.name],
      ["Subject", updated.subject],
      ["Variables", (updated.variables || []).join(", ") || "-"],
    ]);
  });
}

async function cmdTemplatesDelete(ctx) {
  const id = needArg(ctx.positionals, 0, "template-id");
  const action = await confirmDestructive(`Delete template "${id}"? Emails referencing it will fail.`, ctx.flags);
  if (action === "dry-run") {
    ctx.printer.out({ dry_run: true, delete_template: id }, () =>
      ctx.printer.line(ctx.printer.yellow(`Dry run: DELETE /v1/templates/${id}`)),
    );
    return;
  }
  const res = await clientFromRuntime(ctx.runtime).request("DELETE", `templates/${encodeURIComponent(id)}`);
  ctx.printer.out(res, () => ctx.printer.line(ctx.printer.green(`Deleted template "${id}".`)));
}

async function cmdDomainsList(ctx) {
  const res = await clientFromRuntime(ctx.runtime).request("GET", "domains");
  const rows = res.data || [];
  ctx.printer.out(res, () => {
    ctx.printer.table(
      ["Domain", "Status", "Verified", "Checked", "Error"],
      rows.map((d) => [
        d.id,
        ctx.printer.statusTone(d.status),
        ctx.printer.statusTone(String(Boolean(d.verified))),
        formatTime(d.checked),
        d.check_error || "-",
      ]),
    );
  });
}

async function cmdDomainsGet(ctx) {
  const id = needArg(ctx.positionals, 0, "domain");
  const dom = await clientFromRuntime(ctx.runtime).request("GET", `domains/${encodeURIComponent(id)}`);
  ctx.printer.out(dom, () => renderDomainView(ctx.printer, dom));
}

async function cmdDomainsAdd(ctx) {
  const name = needArg(ctx.positionals, 0, "domain");
  const body = { name };
  if (ctx.flags.migration) {
    body.migration = String(ctx.flags.migration).trim().toLowerCase();
  }
  const dom = await clientFromRuntime(ctx.runtime).request("POST", "domains", { body });
  ctx.printer.out(dom, () => renderDomainView(ctx.printer, dom));
}

async function cmdDomainsVerify(ctx) {
  const id = needArg(ctx.positionals, 0, "domain");
  const client = clientFromRuntime(ctx.runtime);
  let dom = await client.request("POST", `domains/${encodeURIComponent(id)}/verify`);
  if (ctx.flags.watch && !dom.verified && dom.check_error !== "owned_elsewhere") {
    const waitSec = ctx.flags["wait-timeout"] ? Number(ctx.flags["wait-timeout"]) : 120;
    const deadline = Date.now() + waitSec * 1000;
    while (!dom.verified && dom.check_error !== "owned_elsewhere" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 11_000));
      dom = await client.request("POST", `domains/${encodeURIComponent(id)}/verify`);
    }
  }
  ctx.printer.out(dom, () => renderDomainView(ctx.printer, dom));
}

async function cmdDomainsDelete(ctx) {
  const id = needArg(ctx.positionals, 0, "domain");
  const action = await confirmDestructive(`Delete domain "${id}"? Sending from it will stop immediately.`, ctx.flags);
  if (action === "dry-run") {
    ctx.printer.out({ dry_run: true, delete_domain: id }, () =>
      ctx.printer.line(ctx.printer.yellow(`Dry run: DELETE /v1/domains/${id}`)),
    );
    return;
  }
  const res = await clientFromRuntime(ctx.runtime).request("DELETE", `domains/${encodeURIComponent(id)}`);
  ctx.printer.out(res, () => ctx.printer.line(ctx.printer.green(`Deleted domain "${id}".`)));
}

async function cmdDomainsReceiving(ctx) {
  const id = needArg(ctx.positionals, 0, "domain");
  const { flags, runtime, printer } = ctx;
  if (Boolean(flags.enable) === Boolean(flags.disable)) {
    throw new ArgError("Pass exactly one of --enable or --disable.");
  }
  const enabled = Boolean(flags.enable);
  const res = await clientFromRuntime(runtime).request(
    "POST",
    `domains/${encodeURIComponent(id)}/receiving`,
    { body: { enabled } },
  );
  printer.out(res, () => {
    printer.line(
      printer.green(`Receiving ${enabled ? "enabled" : "disabled"} for ${id}.`),
    );
  });
}

async function cmdDomainsSetup(ctx) {
  const raw = needArg(ctx.positionals, 0, "setup-url-or-token");
  const targetUrl = /^https?:\/\//i.test(raw)
    ? raw
    : `${ctx.runtime.origin}/v1/domain-setup/${encodeURIComponent(raw)}`;
  const method = ctx.flags.verify ? "POST" : "GET";
  const res = await clientFromRuntime(ctx.runtime).requestAbsolute(method, targetUrl);
  ctx.printer.out(res, () => {
    ctx.printer.kv([
      ["Domain", res.domain],
      ["Stage", ctx.printer.statusTone(res.stage)],
      ["Status", ctx.printer.statusTone(res.status)],
      ["Verified", String(Boolean(res.verified))],
      ["DNS Provider", res.dns_provider?.name || res.dns_provider?.id || "-"],
      ["Next step", res.next_step || "-"],
    ]);
    if (Array.isArray(res.pending_records) && res.pending_records.length > 0) {
      ctx.printer.line("");
      ctx.printer.table(
        ["Type", "Host / Name", "Value", "Purpose"],
        res.pending_records.map((r) => [
          r.type,
          r.relative_name || r.full_name,
          r.provider_value || r.value,
          r.purpose || "-",
        ]),
      );
    }
  });
}

async function cmdInboxList(ctx) {
  const { flags, runtime, printer } = ctx;
  const client = clientFromRuntime(runtime);
  const items = [];
  let after = flags.after;
  let last = null;
  const maxPages = flags.limit ? Math.max(1, Number(flags.limit)) : 20;
  for (let p = 0; p < (flags.all ? maxPages : 1); p++) {
    const res = await client.request("GET", "inbox", { query: { after } });
    last = res;
    items.push(...(res.data || []));
    after = res.after;
    if (!after) break;
  }
  const out = flags.all ? { data: items, after: after || null } : last;
  printer.out(out, () => {
    printer.table(
      ["ID", "From", "To", "Subject", "Received", "Expires"],
      items.map((m) => [
        m.id,
        truncate(m.from, 26),
        truncate(Array.isArray(m.to) ? m.to.join(", ") : m.to, 24),
        truncate(m.subject, 30),
        formatTime(m.received_at),
        formatTime(m.expires),
      ]),
    );
    if (out.after) printer.line(printer.dim(`Next cursor: --after ${out.after}`));
  });
}

async function cmdInboxGet(ctx) {
  const id = needArg(ctx.positionals, 0, "inbox-id");
  const client = clientFromRuntime(ctx.runtime);
  const msg = await client.request("GET", `inbox/${encodeURIComponent(id)}`);
  if (ctx.flags.download) {
    if (!msg.download_url) {
      throw new Error("Response did not include a download_url.");
    }
    const bytes = await client.downloadBytes(msg.download_url);
    writeFileSync(ctx.flags.download, bytes);
  }
  ctx.printer.out(msg, () => {
    ctx.printer.kv([
      ["ID", msg.id],
      ["From", msg.from],
      ["To", Array.isArray(msg.to) ? msg.to.join(", ") : msg.to],
      ["Subject", msg.subject || "(no subject)"],
      ["Spam", msg.spam || "-"],
      ["Virus", msg.virus || "-"],
      ["Received", formatTime(msg.received_at)],
      ["Expires", formatTime(msg.expires)],
      ...(ctx.flags.download ? [["Saved EML", ctx.flags.download]] : [["Download URL", msg.download_url || "-"]]),
    ]);
  });
}

async function cmdWebhooksList(ctx) {
  const res = await clientFromRuntime(ctx.runtime).request("GET", "webhooks");
  const rows = res.data || [];
  ctx.printer.out(res, () => {
    ctx.printer.table(
      ["ID", "URL", "Active", "Confirmed"],
      rows.map((w) => [
        w.id,
        truncate(w.url, 48),
        ctx.printer.statusTone(String(Boolean(w.active))),
        ctx.printer.statusTone(String(Boolean(w.confirmed))),
      ]),
    );
  });
}

async function cmdWebhooksCreate(ctx) {
  const url = needArg(ctx.positionals, 0, "https-url");
  const res = await clientFromRuntime(ctx.runtime).request("POST", "webhooks", {
    body: { url },
  });
  ctx.printer.out(res, () => {
    ctx.printer.line(ctx.printer.green(`Created webhook ${res.id}`));
    ctx.printer.kv([
      ["URL", res.url],
      ["Confirmed", String(Boolean(res.confirmed))],
      ["Secret", res.secret],
    ]);
    ctx.printer.line(
      ctx.printer.yellow(
        "Store this signing secret in your secret manager now; it is shown once.",
      ),
    );
    ctx.printer.line(
      ctx.printer.dim(`Next: run \`fairmailer webhooks confirm ${res.id}\` once your endpoint returns 2xx.`),
    );
  });
}

async function cmdWebhooksUpdate(ctx) {
  const id = needArg(ctx.positionals, 0, "webhook-id");
  const url = needArg(ctx.positionals, 1, "https-url");
  const res = await clientFromRuntime(ctx.runtime).request(
    "PATCH",
    `webhooks/${encodeURIComponent(id)}`,
    { body: { url } },
  );
  ctx.printer.out(res, () => {
    ctx.printer.line(ctx.printer.green(`Updated webhook ${res.id} -> ${res.url}`));
    ctx.printer.line(ctx.printer.dim(`Run \`fairmailer webhooks confirm ${res.id}\` to confirm the new URL.`));
  });
}

async function cmdWebhooksConfirm(ctx) {
  const id = needArg(ctx.positionals, 0, "webhook-id");
  const res = await clientFromRuntime(ctx.runtime).request(
    "POST",
    `webhooks/${encodeURIComponent(id)}/confirm`,
  );
  ctx.printer.out(res, () => {
    ctx.printer.line(ctx.printer.green(`Webhook ${res.id} confirmed: ${res.confirmed}`));
  });
}

async function cmdWebhooksDelete(ctx) {
  const id = needArg(ctx.positionals, 0, "webhook-id");
  const action = await confirmDestructive(`Disable webhook "${id}"? It will stop receiving events.`, ctx.flags);
  if (action === "dry-run") {
    ctx.printer.out({ dry_run: true, delete_webhook: id }, () =>
      ctx.printer.line(ctx.printer.yellow(`Dry run: DELETE /v1/webhooks/${id}`)),
    );
    return;
  }
  const res = await clientFromRuntime(ctx.runtime).request("DELETE", `webhooks/${encodeURIComponent(id)}`);
  ctx.printer.out(res, () => ctx.printer.line(ctx.printer.green(`Disabled webhook "${id}".`)));
}

async function cmdWebhooksDeliveries(ctx) {
  const id = needArg(ctx.positionals, 0, "webhook-id");
  const res = await clientFromRuntime(ctx.runtime).request(
    "GET",
    `webhooks/${encodeURIComponent(id)}/deliveries`,
  );
  const rows = res.data || [];
  ctx.printer.out(res, () => {
    ctx.printer.table(
      ["Delivery ID", "Type", "Status", "Attempts", "Response", "Created"],
      rows.map((d) => [
        d.id,
        d.type || "-",
        ctx.printer.statusTone(d.status),
        String(d.attempts ?? "-"),
        d.response === undefined || d.response === null ? "-" : String(d.response),
        formatTime(d.created),
      ]),
    );
  });
}

async function cmdWebhooksReplay(ctx) {
  const id = needArg(ctx.positionals, 0, "webhook-id");
  const delivery = needArg(ctx.positionals, 1, "delivery-id");
  const res = await clientFromRuntime(ctx.runtime).request(
    "POST",
    `webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(delivery)}/replay`,
  );
  ctx.printer.out(res, () => {
    ctx.printer.line(ctx.printer.green(`Replayed delivery ${delivery}: ${res.status || "queued"}`));
  });
}

async function cmdWebhooksVerify(ctx) {
  const { flags, printer } = ctx;
  const secret = String(flags.secret ?? "").trim();
  const id = String(flags.id ?? "").trim();
  const timestamp = String(flags.timestamp ?? "").trim();
  const signature = String(flags.signature ?? "").trim();
  if (!secret || !id || !timestamp || !signature) {
    throw new ArgError("Required options: --secret, --id, --timestamp, --signature");
  }
  const rawBody = readInputText(flags.body, flags["body-file"], "body");
  if (rawBody === undefined) {
    throw new ArgError("Provide --body <json> or --body-file <path|->.");
  }
  const nowSec = flags.now ? Number(flags.now) : Math.floor(Date.now() / 1000);
  const res = verifyWebhookSignature(
    secret,
    {
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": signature,
    },
    rawBody,
    nowSec,
  );
  printer.out(res, () => {
    if (res.valid) {
      printer.line(printer.green(`VALID signature for ${res.id} (timestamp ${res.timestamp})`));
    } else {
      printer.line(printer.red(`INVALID signature (${res.reason})`));
    }
  });
  if (!res.valid) process.exitCode = 1;
}

async function cmdWebhooksListen(ctx) {
  const { flags, printer } = ctx;
  const host = flags.host || "127.0.0.1";
  const port = flags.port !== undefined ? Number(flags.port) : 3456;
  const secret = flags.secret || "";
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ArgError(`Invalid --port "${flags.port}".`);
  }
  const listener = await startWebhookListener({
    host,
    port,
    secret,
    onEvent(evt) {
      if (printer.json) {
        printer.line(JSON.stringify(evt));
        return;
      }
      const badge = evt.verification
        ? evt.verification.valid
          ? printer.green("[SIG OK]")
          : printer.red(`[SIG FAIL: ${evt.verification.reason}]`)
        : printer.dim("[UNVERIFIED]");
      printer.line(`${badge} ${evt.method} ${evt.url} type=${evt.parsed?.type || "unknown"} id=${evt.parsed?.id || evt.headers["webhook-id"] || "-"}`);
      printer.line(evt.parsed ? JSON.stringify(evt.parsed, null, 2) : evt.rawBody);
    },
  });
  printer.line(
    `Listening on http://${listener.host}:${listener.port} (${secret ? "HMAC verification enabled" : "no --secret set"})`,
  );
  printer.line(printer.dim("Tip: expose over HTTPS with a tunnel if testing FairMailer cloud webhooks."));
  await new Promise((resolve) => {
    const shutdown = () => {
      listener.close().then(resolve);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function cmdSuppressionsList(ctx) {
  const res = await clientFromRuntime(ctx.runtime).request("GET", "suppressions");
  const rows = res.data || [];
  ctx.printer.out(res, () => {
    ctx.printer.table(
      ["Recipient", "Reason", "Created"],
      rows.map((s) => [s.recipient, s.reason || "-", formatTime(s.created)]),
    );
  });
}

async function cmdSuppressionsAdd(ctx) {
  const email = needArg(ctx.positionals, 0, "email");
  const reason = ctx.flags.reason || "manual";
  const res = await clientFromRuntime(ctx.runtime).request("POST", "suppressions", {
    body: { email, reason },
  });
  ctx.printer.out(res, () => {
    ctx.printer.line(ctx.printer.green(`Suppressed ${res.recipient} (${res.reason})`));
  });
}

async function cmdSuppressionsRemove(ctx) {
  const email = needArg(ctx.positionals, 0, "email");
  const action = await confirmDestructive(
    `Remove "${email}" from the suppression list? Only do this if the recipient asked.`,
    ctx.flags,
  );
  if (action === "dry-run") {
    ctx.printer.out({ dry_run: true, remove_suppression: email }, () =>
      ctx.printer.line(ctx.printer.yellow(`Dry run: DELETE /v1/suppressions/${encodeURIComponent(email)}`)),
    );
    return;
  }
  const res = await clientFromRuntime(ctx.runtime).request(
    "DELETE",
    `suppressions/${encodeURIComponent(email)}`,
  );
  ctx.printer.out(res, () => {
    ctx.printer.line(ctx.printer.green(`Removed ${res.recipient} from suppressions.`));
  });
}

async function cmdDnsCheck(ctx) {
  const domain = needArg(ctx.positionals, 0, "domain");
  const res = await clientFromRuntime(ctx.runtime).request("GET", "tools/dns-check", {
    query: { domain },
    requireAuth: false,
  });
  ctx.printer.out(res, () => {
    ctx.printer.kv([
      ["Domain", res.domain],
      ["Grade", `${ctx.printer.statusTone(res.grade)} (${res.score}/100)`],
      ["DNS Provider", res.provider || "-"],
    ]);
    ctx.printer.line("");
    const checks = res.checks || {};
    ctx.printer.table(
      ["Check", "Status", "Note"],
      ["mx", "spf", "dmarc"].map((name) => [
        name.toUpperCase(),
        ctx.printer.statusTone(checks[name]?.status || "-"),
        checks[name]?.note || "-",
      ]),
    );
    if (Array.isArray(res.recommendations) && res.recommendations.length > 0) {
      ctx.printer.line("\nRecommendations:");
      for (const rec of res.recommendations) {
        ctx.printer.line(`  - ${rec}`);
      }
    }
  });
}

async function cmdUsage(ctx) {
  const u = await clientFromRuntime(ctx.runtime).request("GET", "usage");
  ctx.printer.out(u, () => {
    ctx.printer.kv([
      ["Plan", u.plan],
      ["Remaining", `${u.remaining} / ${u.limit}`],
      ["Consumed", String(u.consumed)],
      ["Reserved", String(u.reserved)],
      ["Period ends", formatTime(u.end)],
      ["Key kind", u.key_kind || "-"],
      ["Key scope", u.key_scope || "-"],
      ["Key app", u.key_app || "api"],
      ...(u.key_domain ? [["Key domain", u.key_domain]] : []),
      ...(u.free_ends_at ? [["Free tier ends", formatTime(u.free_ends_at)]] : []),
      ...(u.expired !== undefined ? [["Free expired", String(u.expired)]] : []),
    ]);
  });
}

async function cmdStatus(ctx) {
  const s = await clientFromRuntime(ctx.runtime).request("GET", "status", {
    requireAuth: false,
  });
  ctx.printer.out(s, () => {
    ctx.printer.kv([
      ["Status", ctx.printer.statusTone(s.status)],
      ["Updated", formatTime(s.updated_at)],
      ["7d Delivery Rate", s.delivery_rate_7d !== null && s.delivery_rate_7d !== undefined ? `${s.delivery_rate_7d}%` : "-"],
      ...(s.delivered_7d !== undefined ? [["7d Delivered", String(s.delivered_7d)]] : []),
      ...(s.bounced_7d !== undefined ? [["7d Bounced", String(s.bounced_7d)]] : []),
      ...(s.complained_7d !== undefined ? [["7d Complained", String(s.complained_7d)]] : []),
    ]);
  });
}

async function cmdWhoami(ctx) {
  const { runtime, printer } = ctx;
  const usage = await clientFromRuntime(runtime).request("GET", "usage");
  const out = {
    profile: runtime.profileName,
    origin: runtime.origin,
    key_prefix: maskKey(runtime.apiKey),
    key_source: runtime.keySource,
    ...usage,
  };
  printer.out(out, () => {
    printer.kv([
      ["Profile", runtime.profileName],
      ["Origin", runtime.origin],
      ["Key", `${maskKey(runtime.apiKey)} (${usage.key_kind} / ${usage.key_scope} / app=${usage.key_app || "api"})`],
      ["Plan", usage.plan],
      ["Remaining", `${usage.remaining} / ${usage.limit}`],
    ]);
  });
}

async function cmdCompletion(ctx) {
  const shell = needArg(ctx.positionals, 0, "bash|zsh|fish").toLowerCase();
  process.stdout.write(renderCompletion(shell));
}

// ============================================================================
// Command Registry (Single Source of Truth for Routing, Args, and Help)
// ============================================================================

const SEND_SPEC = {
  booleans: ["test", "wait"],
  strings: [
    "from", "to", "reply-to", "subject", "text", "text-file",
    "html", "html-file", "template", "template-id", "vars", "vars-file",
    "scheduled-at", "idempotency-key", "wait-timeout",
  ],
  repeatable: ["cc", "bcc", "var", "tag", "attach"],
};

export const COMMAND_GROUPS = {
  auth: {
    summary: "Manage saved FairMailer API key profiles",
    commands: {
      login: {
        summary: "Save an API key and origin into a local profile (0600 permissions)",
        usage: "fairmailer auth login [--api-key KEY | --api-key-stdin] [--origin URL | --local] [--profile NAME] [--verify]",
        spec: { booleans: ["verify", "api-key-stdin"], strings: [] },
        run: cmdAuthLogin,
      },
      status: {
        summary: "Show active credentials, origin, and optional live usage verification",
        usage: "fairmailer auth status [--offline] [--profile NAME]",
        spec: { booleans: ["offline"] },
        run: cmdAuthStatus,
      },
      list: {
        summary: "List saved CLI profiles",
        usage: "fairmailer auth list",
        run: cmdAuthList,
      },
      switch: {
        summary: "Switch active default profile",
        usage: "fairmailer auth switch <profile>",
        run: cmdAuthSwitch,
      },
      logout: {
        summary: "Remove a stored profile (or --all)",
        usage: "fairmailer auth logout [--profile NAME | --all]",
        spec: { booleans: ["all"] },
        run: cmdAuthLogout,
      },
    },
  },
  emails: {
    summary: "Send, batch, list, and inspect transactional emails",
    commands: {
      send: {
        summary: "Queue one transactional email (alias: `fairmailer send`)",
        usage: "fairmailer emails send --from ADDR --to ADDR [--subject S] [--text T | --html H | --template ID] [options]",
        spec: SEND_SPEC,
        examples: [
          "fairmailer emails send --from hi@yourdomain.com --to user@example.com --subject 'Welcome' --text 'Hello!' --idempotency-key welcome-1",
          "fairmailer send --local --from hello@example.com --to dev@example.org --subject 'Local test' --text 'Hi' --wait",
          "fairmailer send --from orders@yourdomain.com --to user@example.com --template receipt --var order_id=42 --attach ./receipt.pdf",
        ],
        run: cmdEmailsSend,
      },
      "send-batch": {
        summary: "Queue 1-100 emails from a JSON file or stdin (`-`)",
        usage: "fairmailer emails send-batch <file.json|-> [--idempotency-key KEY]",
        spec: { strings: ["idempotency-key"] },
        run: cmdEmailsSendBatch,
      },
      list: {
        summary: "List recent emails with optional filters and cursor pagination",
        usage: "fairmailer emails list [--status S] [--to ADDR] [--tag K:V] [--after CURSOR] [--all]",
        spec: { booleans: ["all"], strings: ["status", "to", "tag", "after", "limit"] },
        run: cmdEmailsList,
      },
      get: {
        summary: "Fetch one email by ID",
        usage: "fairmailer emails get <email-id>",
        run: cmdEmailsGet,
      },
      events: {
        summary: "Show an email and its full delivery timeline",
        usage: "fairmailer emails events <email-id>",
        run: cmdEmailsEvents,
      },
    },
  },
  contacts: {
    summary: "Import contacts and accounts",
    commands: {
      import: {
        summary: "Upload CSV or a JSON array. Preview validates without writing.",
        usage: "fairmailer contacts import <file.csv|file.json> [--preview]",
        spec: { booleans: ["preview"] },
        run: cmdContactsImport,
      },
    },
  },
  templates: {
    summary: "Create and manage hosted {{variable}} templates",
    commands: {
      list: { summary: "List hosted templates", usage: "fairmailer templates list", run: cmdTemplatesList },
      get: { summary: "Read a template and its variables", usage: "fairmailer templates get <template-id>", run: cmdTemplatesGet },
      create: {
        summary: "Create a hosted template",
        usage: "fairmailer templates create --name NAME --subject SUBJ [--id SLUG] [--text T | --text-file F] [--html H | --html-file F]",
        spec: { strings: ["id", "name", "subject", "text", "text-file", "html", "html-file"] },
        run: cmdTemplatesCreate,
      },
      update: {
        summary: "Update fields on a hosted template",
        usage: "fairmailer templates update <template-id> [--name NAME] [--subject SUBJ] [--text T | --html H]",
        spec: { strings: ["name", "subject", "text", "text-file", "html", "html-file"] },
        run: cmdTemplatesUpdate,
      },
      delete: {
        summary: "Delete a hosted template",
        usage: "fairmailer templates delete <template-id> [--yes]",
        run: cmdTemplatesDelete,
      },
    },
  },
  domains: {
    summary: "Manage verified sender domains and opt-in receiving",
    commands: {
      list: { summary: "List sender domains", usage: "fairmailer domains list", run: cmdDomainsList },
      get: { summary: "Inspect domain verification state and DNS records", usage: "fairmailer domains get <domain>", run: cmdDomainsGet },
      add: {
        summary: "Add a sender domain",
        usage: "fairmailer domains add <domain> [--migration resend|sendgrid|mailgun]",
        spec: { strings: ["migration"] },
        run: cmdDomainsAdd,
      },
      verify: {
        summary: "Run DNS verification now (or --watch until verified)",
        usage: "fairmailer domains verify <domain> [--watch] [--wait-timeout SEC]",
        spec: { booleans: ["watch"], strings: ["wait-timeout"] },
        run: cmdDomainsVerify,
      },
      delete: {
        summary: "Stop sending from a domain and remove it",
        usage: "fairmailer domains delete <domain> [--yes]",
        run: cmdDomainsDelete,
      },
      receiving: {
        summary: "Enable or disable inbound email receiving for a verified domain",
        usage: "fairmailer domains receiving <domain> --enable | --disable",
        spec: { booleans: ["enable", "disable"] },
        run: cmdDomainsReceiving,
      },
      setup: {
        summary: "Read or verify a temporary domain-setup link (no API key needed)",
        usage: "fairmailer domains setup <setup-url-or-token> [--verify]",
        spec: { booleans: ["verify"] },
        run: cmdDomainsSetup,
      },
    },
  },
  inbox: {
    summary: "Read inbound messages on opt-in receiving domains",
    commands: {
      list: {
        summary: "List received emails in the workspace inbox",
        usage: "fairmailer inbox list [--after CURSOR] [--all]",
        spec: { booleans: ["all"], strings: ["after", "limit"] },
        run: cmdInboxList,
      },
      get: {
        summary: "Read inbound message metadata and optionally download the .eml file",
        usage: "fairmailer inbox get <inbox-id> [--download path/to/message.eml]",
        spec: { strings: ["download"] },
        run: cmdInboxGet,
      },
    },
  },
  webhooks: {
    summary: "Manage webhook endpoints, inspect deliveries, verify HMAC signatures, or listen locally",
    commands: {
      list: { summary: "List webhook endpoints", usage: "fairmailer webhooks list", run: cmdWebhooksList },
      create: { summary: "Create an HTTPS webhook endpoint (prints secret once)", usage: "fairmailer webhooks create <https-url>", run: cmdWebhooksCreate },
      update: { summary: "Update a webhook URL (requires re-confirmation)", usage: "fairmailer webhooks update <webhook-id> <https-url>", run: cmdWebhooksUpdate },
      confirm: { summary: "Send endpoint.verification to confirm a webhook", usage: "fairmailer webhooks confirm <webhook-id>", run: cmdWebhooksConfirm },
      delete: { summary: "Disable a webhook endpoint", usage: "fairmailer webhooks delete <webhook-id> [--yes]", run: cmdWebhooksDelete },
      deliveries: { summary: "List delivery attempts for a webhook", usage: "fairmailer webhooks deliveries <webhook-id>", run: cmdWebhooksDeliveries },
      replay: { summary: "Replay a stored webhook delivery", usage: "fairmailer webhooks replay <webhook-id> <delivery-id>", run: cmdWebhooksReplay },
      verify: {
        summary: "Verify a webhook HMAC-SHA256 signature locally",
        usage: "fairmailer webhooks verify --secret S --id ID --timestamp TS --signature HEX (--body JSON | --body-file PATH)",
        spec: { strings: ["secret", "id", "timestamp", "signature", "body", "body-file", "now"] },
        run: cmdWebhooksVerify,
      },
      listen: {
        summary: "Start a local HTTP webhook receiver for development",
        usage: "fairmailer webhooks listen [--host 127.0.0.1] [--port 3456] [--secret SECRET]",
        spec: { strings: ["host", "port", "secret"] },
        run: cmdWebhooksListen,
      },
    },
  },
  suppressions: {
    summary: "Manage suppressed recipient addresses",
    commands: {
      list: { summary: "List suppressed recipients", usage: "fairmailer suppressions list", run: cmdSuppressionsList },
      add: {
        summary: "Suppress an email address",
        usage: "fairmailer suppressions add <email> [--reason manual|bounced|complained]",
        spec: { strings: ["reason"] },
        run: cmdSuppressionsAdd,
      },
      remove: {
        summary: "Remove an email address from suppressions",
        usage: "fairmailer suppressions remove <email> [--yes]",
        run: cmdSuppressionsRemove,
      },
    },
  },
  dns: {
    summary: "Public DNS / MX / SPF / DMARC deliverability diagnostics (no API key needed)",
    commands: {
      check: {
        summary: "Grade any domain's MX, SPF, and DMARC configuration",
        usage: "fairmailer dns check <domain>",
        run: cmdDnsCheck,
      },
    },
  },
};

export const TOP_LEVEL_COMMANDS = {
  send: COMMAND_GROUPS.emails.commands.send,
  usage: {
    summary: "Show current plan, allowance, and remaining quota",
    usage: "fairmailer usage",
    run: cmdUsage,
  },
  status: {
    summary: "Show FairMailer service status and 7-day delivery metrics (no API key needed)",
    usage: "fairmailer status",
    run: cmdStatus,
  },
  whoami: {
    summary: "Show active profile, key scope, and workspace usage",
    usage: "fairmailer whoami",
    run: cmdWhoami,
  },
  completion: {
    summary: "Generate shell completion script (bash, zsh, fish)",
    usage: "fairmailer completion <bash|zsh|fish>",
    run: cmdCompletion,
  },
};

export function renderTopHelp() {
  const lines = [
    `fairmailer ${CLI_VERSION} — Official FairMailer transactional email CLI`,
    "",
    "Usage:",
    "  fairmailer <command> [subcommand] [options]",
    "",
    "Commands:",
    "  send                     Queue a transactional email (shortcut for `emails send`)",
    "  emails <subcommand>      Send, batch, list, get, or inspect delivery events",
    "  contacts import         Upload contacts and accounts",
    "  templates <subcommand>   Manage hosted {{variable}} templates",
    "  domains <subcommand>     Add, verify, list, delete, or enable receiving on domains",
    "  inbox <subcommand>       List or download inbound emails",
    "  webhooks <subcommand>    Manage endpoints, deliveries, replay, verify, or listen",
    "  suppressions <subcmd>    List, add, or remove suppressed addresses",
    "  dns check <domain>       Check MX/SPF/DMARC deliverability (no API key needed)",
    "  usage                    Show workspace plan and monthly quota",
    "  status                   Show FairMailer public API status (no API key needed)",
    "  whoami                   Show active profile, key details, and quota",
    "  auth <subcommand>        Save, switch, inspect, or remove API key profiles",
    "  completion <shell>       Generate bash, zsh, or fish completions",
    "",
    "Global options:",
    "  --api-key, -k KEY        Override FAIRMAILER_API_KEY",
    "  --origin, -o URL         Override FAIRMAILER_API (default https://fairmailer.com)",
    "  --local                  Target local simulator (http://127.0.0.1:8787, key ce_test_local)",
    "  --profile, -p NAME       Use named auth profile",
    "  --json                   Print machine-readable JSON output",
    "  --quiet, -q              Minimal output (IDs only where applicable)",
    "  --yes, -y                Skip confirmation on destructive commands",
    "  --dry-run                Preview mutating requests without calling the API",
    "  --timeout MS             HTTP timeout in milliseconds (default 10000)",
    "  --no-color               Disable ANSI colors",
    "  --version, -v            Show CLI version",
    "  --help, -h               Show help",
    "",
    "Run `fairmailer <command> --help` for subcommands and examples.",
  ];
  return lines.join("\n") + "\n";
}

export function renderGroupHelp(groupName, group) {
  const rows = Object.entries(group.commands).map(
    ([name, def]) => `  ${name.padEnd(14)} ${def.summary}`,
  );
  return [
    `fairmailer ${groupName} — ${group.summary}`,
    "",
    `Usage: fairmailer ${groupName} <subcommand> [options]`,
    "",
    "Subcommands:",
    ...rows,
    "",
    `Run \`fairmailer ${groupName} <subcommand> --help\` for options.`,
  ].join("\n") + "\n";
}

export function renderCommandHelp(label, def) {
  const lines = [
    `fairmailer ${label} — ${def.summary}`,
    "",
    `Usage: ${def.usage}`,
  ];
  if (def.examples?.length) {
    lines.push("", "Examples:");
    for (const ex of def.examples) lines.push(`  ${ex}`);
  }
  return lines.join("\n") + "\n";
}

export async function runCli(argv) {
  const { positionals: scanPos, earlyFlags } = scanInvocation(argv);

  if (earlyFlags.version && scanPos.length === 0) {
    process.stdout.write(`fairmailer ${CLI_VERSION}\n`);
    return;
  }
  if (scanPos.length === 0 || (scanPos[0] === "help" && scanPos.length === 1)) {
    process.stdout.write(renderTopHelp());
    return;
  }

  let cmdTokens = scanPos;
  let forceHelp = Boolean(earlyFlags.help);
  if (scanPos[0] === "help") {
    cmdTokens = scanPos.slice(1);
    forceHelp = true;
  }

  const head = cmdTokens[0];
  let def;
  let label;
  let consumeCount = 1;

  if (TOP_LEVEL_COMMANDS[head]) {
    def = TOP_LEVEL_COMMANDS[head];
    label = head;
  } else if (COMMAND_GROUPS[head]) {
    const group = COMMAND_GROUPS[head];
    const sub = cmdTokens[1];
    if (!sub) {
      if (forceHelp) {
        process.stdout.write(renderGroupHelp(head, group));
        return;
      }
      throw new ArgError(`Missing subcommand for "${head}".\n\n${renderGroupHelp(head, group)}`);
    }
    if (!group.commands[sub]) {
      throw new ArgError(`Unknown subcommand "${head} ${sub}".\n\n${renderGroupHelp(head, group)}`);
    }
    def = group.commands[sub];
    label = `${head} ${sub}`;
    consumeCount = 2;
  } else {
    throw new ArgError(`Unknown command "${head}". Run \`fairmailer --help\` for usage.`);
  }

  if (forceHelp) {
    process.stdout.write(renderCommandHelp(label, def));
    return;
  }

  const parsed = parseArgs(argv, def.spec);
  if (parsed.flags.help) {
    process.stdout.write(renderCommandHelp(label, def));
    return;
  }

  const positionals = parsed.positionals.slice(consumeCount);
  const runtime = resolveRuntime(parsed.flags);
  const printer = createPrinter({
    json: Boolean(parsed.flags.json),
    quiet: Boolean(parsed.flags.quiet),
    noColor: Boolean(parsed.flags["no-color"]),
  });

  await def.run({
    flags: parsed.flags,
    positionals,
    runtime,
    printer,
  });
}

export function formatCliError(err, jsonMode = false) {
  if (err instanceof FairMailerApiError) {
    if (jsonMode) {
      return JSON.stringify(
        {
          error: {
            status: err.status,
            code: err.code,
            message: err.message,
            request_id: err.requestId,
            retry_after: err.retryAfter,
          },
        },
        null,
        2,
      );
    }
    const reqPart = err.requestId ? ` (request_id: ${err.requestId})` : "";
    const retryPart = err.retryAfter ? ` [retry after ${err.retryAfter}s]` : "";
    return `Error ${err.status} (${err.code}): ${err.message}${reqPart}${retryPart}`;
  }
  if (jsonMode) {
    return JSON.stringify({ error: { code: "cli_error", message: err.message } }, null, 2);
  }
  return `Error: ${err.message}`;
}

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_ORIGIN = "https://fairmailer.com";
export const LOCAL_ORIGIN = "http://127.0.0.1:8787";
export const LOCAL_DEFAULT_KEY = "ce_test_local";
const DEFAULT_TIMEOUT_MS = 10_000;

export function getConfigDir() {
  if (process.env.FAIRMAILER_CONFIG_DIR) {
    return process.env.FAIRMAILER_CONFIG_DIR;
  }
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "fairmailer");
}

export function getConfigPath() {
  return join(getConfigDir(), "config.json");
}

export function normalizeOrigin(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    throw new Error("Origin cannot be empty.");
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid origin URL "${trimmed}". Include https:// or http://.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported origin protocol "${url.protocol}". Use https:// or http://.`);
  }
  return url.origin;
}

export function maskKey(key) {
  const raw = String(key ?? "");
  if (!raw) return "";
  if (raw.length <= 12) {
    return `${raw.slice(0, 4)}...${raw.slice(-2)}`;
  }
  return `${raw.slice(0, 11)}...${raw.slice(-4)}`;
}

export function detectKeyKind(key) {
  const raw = String(key ?? "");
  if (raw.startsWith("ce_test_")) return "test";
  if (raw.startsWith("ce_live_")) return "live";
  if (raw.startsWith("ce_internal_")) return "internal";
  return raw ? "custom" : "none";
}

export function emptyConfig() {
  return {
    version: 1,
    activeProfile: "default",
    profiles: {},
  };
}

export function loadConfig() {
  const file = getConfigPath();
  if (!existsSync(file)) {
    return emptyConfig();
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`Cannot read FairMailer config at ${file}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return emptyConfig();
  }
  return {
    version: 1,
    activeProfile: typeof parsed.activeProfile === "string" && parsed.activeProfile
      ? parsed.activeProfile
      : "default",
    profiles: parsed.profiles && typeof parsed.profiles === "object" && !Array.isArray(parsed.profiles)
      ? parsed.profiles
      : {},
  };
}

export function saveConfig(cfg) {
  const dir = getConfigDir();
  const file = getConfigPath();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms/filesystems without POSIX chmod semantics.
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems.
  }
  renameSync(tmp, file);
  return file;
}

export function validateProfileName(name) {
  const value = String(name ?? "").trim();
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(value)) {
    throw new Error(
      `Invalid profile name "${name}". Use 1-64 letters, digits, '.', '_', or '-'.`,
    );
  }
  return value;
}

export function resolveRuntime(flags = {}) {
  const cfg = loadConfig();
  const rawProfile = flags.profile || process.env.FAIRMAILER_PROFILE || cfg.activeProfile || "default";
  const profileName = validateProfileName(rawProfile);
  const saved = cfg.profiles[profileName] || {};

  let origin = DEFAULT_ORIGIN;
  let originSource = "default";
  if (flags.origin || flags.api) {
    origin = normalizeOrigin(flags.origin || flags.api);
    originSource = flags.origin ? "--origin" : "--api";
  } else if (flags.local) {
    origin = LOCAL_ORIGIN;
    originSource = "--local";
  } else if (process.env.FAIRMAILER_API) {
    origin = normalizeOrigin(process.env.FAIRMAILER_API);
    originSource = "FAIRMAILER_API";
  } else if (process.env.EMAIL_API) {
    origin = normalizeOrigin(process.env.EMAIL_API);
    originSource = "EMAIL_API";
  } else if (saved.origin) {
    origin = normalizeOrigin(saved.origin);
    originSource = `profile:${profileName}`;
  }

  let apiKey = "";
  let keySource = "none";
  if (flags["api-key"]) {
    apiKey = String(flags["api-key"]).trim();
    keySource = "--api-key";
  } else if (process.env.FAIRMAILER_API_KEY) {
    apiKey = process.env.FAIRMAILER_API_KEY.trim();
    keySource = "FAIRMAILER_API_KEY";
  } else if (process.env.EMAIL_KEY) {
    apiKey = process.env.EMAIL_KEY.trim();
    keySource = "EMAIL_KEY";
  } else if (saved.apiKey) {
    apiKey = String(saved.apiKey).trim();
    keySource = `profile:${profileName}`;
  } else if (flags.local) {
    apiKey = LOCAL_DEFAULT_KEY;
    keySource = "--local default";
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (flags.timeout !== undefined) {
    const parsed = Number(flags.timeout);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 300_000) {
      throw new Error(`Invalid --timeout "${flags.timeout}". Expected milliseconds between 1 and 300000.`);
    }
    timeoutMs = Math.round(parsed);
  }

  return {
    configPath: getConfigPath(),
    profileName,
    origin,
    originSource,
    apiKey,
    keySource,
    timeoutMs,
    config: cfg,
  };
}

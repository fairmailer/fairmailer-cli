/**
 * Schema-driven CLI argument parser (zero dependencies).
 * Supports global options anywhere, `--key=val` or `--key val`, short flags,
 * repeatable options, `--`, and strict unknown-option rejection.
 */

const GLOBAL_SPEC = {
  booleans: new Set([
    "help",
    "version",
    "json",
    "quiet",
    "local",
    "yes",
    "dry-run",
    "no-color",
  ]),
  strings: new Set(["api-key", "origin", "api", "profile", "timeout"]),
  repeatable: new Set(),
  aliases: {
    h: "help",
    v: "version",
    q: "quiet",
    y: "yes",
    k: "api-key",
    o: "origin",
    p: "profile",
  },
};

/**
 * Parse raw argv according to merged global + command option specs.
 * @param {string[]} argv
 * @param {{ booleans?: string[], strings?: string[], repeatable?: string[], aliases?: Record<string, string> }} [spec]
 */
export function parseArgs(argv, spec = {}) {
  const booleans = new Set([...GLOBAL_SPEC.booleans, ...(spec.booleans ?? [])]);
  const strings = new Set([...GLOBAL_SPEC.strings, ...(spec.strings ?? [])]);
  const repeatable = new Set([...GLOBAL_SPEC.repeatable, ...(spec.repeatable ?? [])]);
  const aliases = { ...GLOBAL_SPEC.aliases, ...(spec.aliases ?? {}) };

  const flags = {};
  const positionals = [];
  let stopFlags = false;

  const setFlag = (name, value) => {
    if (repeatable.has(name)) {
      flags[name] ??= [];
      flags[name].push(value);
    } else {
      flags[name] = value;
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (stopFlags) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      stopFlags = true;
      continue;
    }
    if (token === "-" || !token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const rawName = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const name = aliases[rawName] ?? rawName;
      if (booleans.has(name)) {
        if (eq >= 0) {
          const val = token.slice(eq + 1);
          if (val !== "true" && val !== "false") {
            throw new ArgError(`Option --${name} does not take value "${val}".`);
          }
          setFlag(name, val === "true");
        } else {
          setFlag(name, true);
        }
        continue;
      }
      if (strings.has(name) || repeatable.has(name)) {
        if (eq >= 0) {
          setFlag(name, token.slice(eq + 1));
        } else {
          if (i + 1 >= argv.length) {
            throw new ArgError(`Option --${name} requires a value.`);
          }
          setFlag(name, argv[++i]);
        }
        continue;
      }
      throw new ArgError(`Unknown option: --${rawName}`);
    }

    // Short flags like -h, -y, -qy, or -k VALUE.
    const letters = token.slice(1);
    for (let j = 0; j < letters.length; j++) {
      const short = letters[j];
      const name = aliases[short];
      if (!name) {
        throw new ArgError(`Unknown option: -${short}`);
      }
      if (booleans.has(name)) {
        setFlag(name, true);
        continue;
      }
      if (strings.has(name) || repeatable.has(name)) {
        const rest = letters.slice(j + 1);
        if (rest) {
          setFlag(name, rest);
        } else {
          if (i + 1 >= argv.length) {
            throw new ArgError(`Option -${short} (--${name}) requires a value.`);
          }
          setFlag(name, argv[++i]);
        }
        break;
      }
    }
  }

  return { flags, positionals };
}

/**
 * Scan argv skipping only known global flags so command and subcommand tokens
 * are identified unambiguously before parsing command-specific options.
 */
export function scanInvocation(argv) {
  const positionals = [];
  const earlyFlags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") break;
    if (token === "-" || !token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const rawName = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const name = GLOBAL_SPEC.aliases[rawName] ?? rawName;
      if (GLOBAL_SPEC.booleans.has(name)) {
        earlyFlags[name] = eq >= 0 ? token.slice(eq + 1) !== "false" : true;
      } else if (GLOBAL_SPEC.strings.has(name)) {
        if (eq >= 0) {
          earlyFlags[name] = token.slice(eq + 1);
        } else if (i + 1 < argv.length) {
          earlyFlags[name] = argv[++i];
        }
      }
      continue;
    }
    for (let j = 1; j < token.length; j++) {
      const name = GLOBAL_SPEC.aliases[token[j]];
      if (!name) continue;
      if (GLOBAL_SPEC.booleans.has(name)) {
        earlyFlags[name] = true;
      } else if (GLOBAL_SPEC.strings.has(name)) {
        const rest = token.slice(j + 1);
        if (rest) {
          earlyFlags[name] = rest;
        } else if (i + 1 < argv.length) {
          earlyFlags[name] = argv[++i];
        }
        break;
      }
    }
  }
  return { positionals, earlyFlags };
}

export class ArgError extends Error {
  constructor(message) {
    super(message);
    this.name = "ArgError";
  }
}

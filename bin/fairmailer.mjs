#!/usr/bin/env node
import { scanInvocation } from "../lib/args.mjs";
import { formatCliError, runCli } from "../lib/commands.mjs";

const argv = process.argv.slice(2);
const { earlyFlags } = scanInvocation(argv);

try {
  await runCli(argv);
} catch (err) {
  process.stderr.write(formatCliError(err, Boolean(earlyFlags.json)) + "\n");
  process.exitCode = process.exitCode || 1;
}

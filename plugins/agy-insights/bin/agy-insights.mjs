#!/usr/bin/env node
import { executeInsightsCli } from '../src/cli.mjs';

executeInsightsCli(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`[agy-insights] error: ${err?.message || err}\n`);
  process.exit(1);
});

#!/usr/bin/env node
import { executeInsightsCli } from '../src/cli.mjs';

executeInsightsCli(process.argv.slice(2))
  .then((result) => {
    if (result && typeof result.exitCode === 'number' && result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  })
  .catch((err) => {
    process.stderr.write(`[agy-insights] error: ${err?.message || err}\n`);
    process.exit(1);
  });

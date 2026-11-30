import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAggregatedReport, buildExecutionEstimate } from './aggregate.mjs';
import { createAgyCliProvider, resolveEffectiveModels } from './agy-provider.mjs';
import { renderHtmlReport } from './html-report.mjs';
import {
  DEFAULT_FACET_BATCH_SIZE,
  inspectFacetCacheStatus,
  runInsightsLlmPipeline,
} from './llm-pipeline.mjs';
import { renderMarkdownReport } from './markdown-report.mjs';
import { getDefaultCacheRoot, scanLocalSessions } from './scanner.mjs';

function formatFileTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function buildCliProgressBar(completed, total, width = 10) {
  if (!total || total <= 0) return '█'.repeat(width);
  const ratio = Math.max(0, Math.min(1, completed / total));
  const filled = Math.round(ratio * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

export function parseCliArguments(argv) {
  const options = {
    days: 30,
    estimateOnly: false,
    noLlm: false,
    reportProfile: 'practical',
    lang: 'zh-CN',
    facetLimit: 30,
    batchSize: DEFAULT_FACET_BATCH_SIZE,
    concurrency: 3,
    facetEffort: 'low',
    insightEffort: 'medium',
    facetModel: '',
    insightModel: '',
    model: '',
    includeReportSelf: false,
    outDir: path.join(os.homedir(), '.agy-insights', 'reports'),
    noOpen: false,
    verbose: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readNextValue = () => {
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--estimate-only':
        options.estimateOnly = true;
        break;
      case '--no-llm':
        options.noLlm = true;
        break;
      case '--include-report-self':
        options.includeReportSelf = true;
        break;
      case '--no-open':
        options.noOpen = true;
        break;
      case '--verbose':
        options.verbose = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--days': {
        const val = readNextValue();
        options.days = val === 'all' ? 'all' : Number(val) || 30;
        break;
      }
      case '--profile':
      case '--report-profile':
        options.reportProfile = readNextValue() === 'full' ? 'full' : 'practical';
        break;
      case '--lang':
        options.lang = readNextValue() === 'en' ? 'en' : 'zh-CN';
        break;
      case '--facet-limit':
        options.facetLimit = Math.max(1, Number(readNextValue()) || 30);
        break;
      case '--batch-size':
        options.batchSize = Math.max(1, Math.min(10, Number(readNextValue()) || DEFAULT_FACET_BATCH_SIZE));
        break;
      case '--concurrency':
        options.concurrency = Math.max(1, Math.min(6, Number(readNextValue()) || 3));
        break;
      case '--facet-effort':
        options.facetEffort = readNextValue() || 'low';
        break;
      case '--insight-effort':
        options.insightEffort = readNextValue() || 'medium';
        break;
      case '--facet-model':
        options.facetModel = readNextValue() || '';
        break;
      case '--insight-model':
        options.insightModel = readNextValue() || '';
        break;
      case '--model':
        options.model = readNextValue() || '';
        break;
      case '--out-dir': {
        const val = readNextValue();
        if (val) options.outDir = path.resolve(val);
        break;
      }
      default:
        break;
    }
  }
  return options;
}

export function formatEstimateText(estimate) {
  const s = estimate.scope;
  const f = estimate.facets;
  const m = estimate.modelCalls;
  const lines = [
    'Antigravity Insights Estimate',
    `  Window:            last ${s.days} days (all=${s.totalDiscovered}, in-window=${s.inDateWindow})`,
    `  Filtered out:      short=${s.skippedShortCount}, report-self=${s.skippedReportSelfCount}`,
    `  Substantive:       ${s.substantiveCount} (selected=${s.selectedCount}, meta-cache-hits=${s.metaCacheHits})`,
    `  Facet cache:       cached=${f.cachedFacets}, uncached=${f.uncachedSessions}, planned-new=${f.plannedNewFacets} (limit=${f.facetLimit}, batch=${f.batchSize})`,
    `  Planned LLM calls: ${m.totalCalls} (${m.mode}; facet-batches=${m.stage1BatchCalls}@${m.facetModel}, synthesis=${m.stage2SynthesisCalls}@${m.insightModel})`,
  ];
  if (estimate.warnings.length > 0) {
    lines.push(`  Warnings:          ${estimate.warnings.length}`);
  }
  return `${lines.join('\n')}\n`;
}

function tryOpenReportInBrowser(htmlPath) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // ignore browser open failure
  }
}

export function printInsightsHelp() {
  process.stdout.write(
    [
      'agy-insights - Local-first session insights & HTML report for Google Antigravity CLI',
      '',
      'Usage:',
      '  agy-insights [options]',
      '',
      'Options:',
      '  --estimate-only            Scan history and estimate cached vs new LLM batch calls',
      '  --days <N|all>             Lookback window by session update time (default: 30)',
      '  --profile <practical|full> Default HTML view tab (default: practical)',
      '  --lang <zh-CN|en>          Report language (default: zh-CN)',
      '  --no-llm                   Generate offline stats HTML/JSON only (0 model calls)',
      '  --facet-limit <N>          Max new uncached facets to extract per run (default: 30)',
      `  --batch-size <N>           Sessions packed per facet call (default: ${DEFAULT_FACET_BATCH_SIZE})`,
      '  --concurrency <N>          Parallel agy -p batch calls (default: 3)',
      '  --facet-model <id>         Model for facet batches (default: auto-detect latest fast model from agy models)',
      '  --insight-model <id>       Model for final synthesis (default: auto-detect latest fast-high model)',
      '  --model <id>               Override model for all stages',
      '  --out-dir <path>           Output directory for report.html and report.json',
      '  --include-report-self      Include sessions about running agy-insights itself',
      '  --no-open                  Do not auto-open report.html in browser',
      '  --verbose                  Show detailed model IDs and cache/batch diagnostics',
      '  --json                     Print estimate or summary as JSON',
      '  -h, --help                 Show this help',
    ].join('\n') + '\n',
  );
}

export async function executeInsightsCli(argv, deps = {}) {
  const options = parseCliArguments(argv);
  if (options.help) {
    printInsightsHelp();
    return { exitCode: 0 };
  }

  const startedAt = Date.now();
  const cacheRoot = deps.cacheRoot || getDefaultCacheRoot();
  const emitProgress = (msg) => {
    if (!options.json && !options.estimateOnly) {
      process.stderr.write(`${msg}\n`);
    }
  };

  emitProgress('[1/4] Scanning local Antigravity sessions...');
  const scanResult = scanLocalSessions({
    brainRoots: deps.brainRoots,
    cacheRoot,
    days: options.days,
    includeReportSelf: options.includeReportSelf,
  });

  const resolvedModels = options.noLlm
    ? { facetModel: '', insightModel: '' }
    : resolveEffectiveModels({
        explicitModel: options.model,
        explicitFacetModel: options.facetModel,
        explicitInsightModel: options.insightModel,
        cacheRoot,
        availableModels: deps.availableModels,
      });

  const facetCacheStatus = inspectFacetCacheStatus(scanResult.selected, cacheRoot);
  const estimate = buildExecutionEstimate(scanResult, facetCacheStatus, {
    ...options,
    resolvedFacetModel: resolvedModels.facetModel,
    resolvedInsightModel: resolvedModels.insightModel,
  });

  if (options.estimateOnly) {
    process.stdout.write(options.json ? `${JSON.stringify(estimate, null, 2)}\n` : formatEstimateText(estimate));
    return { exitCode: 0, estimate };
  }

  if (options.verbose) {
    emitProgress(
      `[1/4] Found ${scanResult.stats.selectedCount} substantive sessions (filtered ${scanResult.stats.skippedShortCount} short, ${scanResult.stats.skippedReportSelfCount} self)`,
    );
  } else {
    emitProgress(`[1/4] Found ${scanResult.stats.selectedCount} sessions to analyze`);
  }

  const report = buildAggregatedReport(scanResult.selected, scanResult.stats, {
    reportProfile: options.reportProfile,
    lang: options.lang,
    subagentSessions: scanResult.subagentSessions,
  });

  if (!options.noLlm && scanResult.selected.length > 0) {
    const provider = deps.provider || createAgyCliProvider();
    report.llmInsights = await runInsightsLlmPipeline({
      sessions: scanResult.selected,
      report,
      provider,
      cacheRoot,
      facetLimit: options.facetLimit,
      batchSize: options.batchSize,
      concurrency: options.concurrency,
      lang: options.lang,
      facetEffort: options.facetEffort,
      insightEffort: options.insightEffort,
      facetModel: resolvedModels.facetModel,
      insightModel: resolvedModels.insightModel,
      model: options.model,
      onProgress: (evt) => {
        if (options.json) return;
        if (evt.stage === 'facets-start') {
          if (options.verbose) {
            emitProgress(
              `[2/4] Facets (${resolvedModels.facetModel || 'default'}): ${evt.cached} cached, ${evt.toExtract} to extract in ${evt.batches} batch(es)`,
            );
          } else {
            emitProgress('[2/4] Analyzing session history...');
          }
        } else if (evt.stage === 'facets-progress') {
          const bar = buildCliProgressBar(evt.completedBatches, evt.totalBatches, 10);
          if (options.verbose) {
            emitProgress(
              `[2/4] Facets ${bar} ${evt.completedBatches}/${evt.totalBatches} batch(es) (${evt.extractedTotal} total facets)`,
            );
          } else {
            emitProgress(`[2/4] Analyzing sessions ${bar} ${evt.completedBatches}/${evt.totalBatches}`);
          }
        } else if (evt.stage === 'synthesis-start') {
          if (options.verbose) {
            emitProgress(`[3/4] Synthesizing insights & At a Glance (${resolvedModels.insightModel || 'default'})...`);
          } else {
            emitProgress('[3/4] Synthesizing insights report...');
          }
        }
      },
    });
  }

  const firstExtractionError = report.llmInsights?.extractionErrors?.[0]?.error || '';
  const llmAllFailed =
    !options.noLlm &&
    scanResult.selected.length > 0 &&
    !report.llmInsights?.sections &&
    Boolean(firstExtractionError);

  emitProgress('[4/4] Writing report.html, report.md, and report.json...');
  fs.mkdirSync(options.outDir, { recursive: true });
  const stamp = formatFileTimestamp(new Date());
  const jsonPath = path.join(options.outDir, 'report.json');
  const htmlPath = path.join(options.outDir, 'report.html');
  const snapshotHtmlPath = path.join(options.outDir, `report-${stamp}.html`);
  const markdownPath = path.join(options.outDir, 'report.md');
  const renderedHtml = renderHtmlReport(report);
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(htmlPath, renderedHtml, 'utf8');
  fs.writeFileSync(snapshotHtmlPath, renderedHtml, 'utf8');
  fs.writeFileSync(markdownPath, renderMarkdownReport(report, { htmlPath: snapshotHtmlPath, jsonPath }), 'utf8');

  if (!llmAllFailed && !options.noOpen && !deps.disableOpen) {
    tryOpenReportInBrowser(htmlPath);
  }

  const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
  const environmentTip = report.llmInsights?.sections?.environment_tip || '';
  const outputSummary = {
    htmlPath,
    snapshotHtmlPath,
    markdownPath,
    jsonPath,
    elapsedSeconds,
    environmentTip,
    sessionsAnalyzed: report.summary.sessionsAnalyzed,
    facetsAnalyzed: report.llmInsights?.facetMetrics?.facetsAnalyzed || 0,
    extractionErrors: report.llmInsights?.extractionErrors?.length || 0,
    ...(llmAllFailed ? { failed: true, firstError: firstExtractionError } : {}),
  };

  if (llmAllFailed) {
    process.stderr.write(
      `[agy-insights] AI analysis failed (${outputSummary.extractionErrors} error(s)); first error: ${firstExtractionError}\n`,
    );
    process.stderr.write(
      `[agy-insights] Verify 'agy' is installed and authenticated, or re-run with --no-llm for offline stats mode.\n`,
    );
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(outputSummary, null, 2)}\n`);
  } else {
    process.stdout.write(`Report HTML:     ${htmlPath}\n`);
    process.stdout.write(`Snapshot HTML:   ${snapshotHtmlPath}\n`);
    process.stdout.write(`Report Markdown: ${markdownPath}\n`);
    process.stdout.write(`Report JSON:     ${jsonPath}\n`);
    if (environmentTip) {
      process.stdout.write(`Tip: ${environmentTip}\n`);
    }
    if (!llmAllFailed) {
      process.stdout.write(
        `Analyzed ${outputSummary.sessionsAnalyzed} substantive sessions` +
          (options.noLlm ? ` in ${elapsedSeconds}s (offline stats mode)\n` : ` (${outputSummary.facetsAnalyzed} facets) in ${elapsedSeconds}s\n`),
      );
    }
  }

  return { exitCode: llmAllFailed ? 1 : 0, report, outputSummary };
}

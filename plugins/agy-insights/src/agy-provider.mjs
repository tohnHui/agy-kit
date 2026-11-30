import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function extractJsonFromModelOutput(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    throw new Error('Model returned empty output');
  }

  const tryParse = (candidate) => {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      return { ok: false, value: null };
    }
  };

  const direct = tryParse(trimmed);
  if (direct.ok) {
    if (direct.value && typeof direct.value === 'object' && !Array.isArray(direct.value)) {
      if (direct.value.structured_output && typeof direct.value.structured_output === 'object') {
        return direct.value.structured_output;
      }
      for (const envelopeKey of ['response', 'result']) {
        if (typeof direct.value[envelopeKey] === 'string' && direct.value[envelopeKey].trim()) {
          const unwrapped = tryParse(direct.value[envelopeKey].trim());
          if (unwrapped.ok) return unwrapped.value;
        }
      }
    }
    return direct.value;
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    const fenced = tryParse(fenceMatch[1].trim());
    if (fenced.ok) return fenced.value;
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryParse(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliced.ok) return sliced.value;
  }

  throw new Error(`Failed to parse JSON from model output: ${trimmed.slice(0, 180)}`);
}

export function parseAgyModelsOutput(rawOutput) {
  const ids = [];
  for (const line of String(rawOutput ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching/i.test(trimmed)) continue;
    const firstCol = trimmed.split(/\s+/)[0];
    if (firstCol && /^[a-z0-9][a-z0-9._-]+$/i.test(firstCol)) {
      ids.push(firstCol);
    }
  }
  return [...new Set(ids)];
}

function parseGeminiVersionScore(modelId) {
  const match = String(modelId).toLowerCase().match(/gemini-(\d+)(?:\.(\d+))?/);
  if (!match) return 0;
  return Number(match[1]) * 100 + Number(match[2] || 0);
}

/**
 * Dynamically pick the best fast/balanced model from the live `agy models` list
 * so hardcoded version names never rot when models are renamed or upgraded.
 */
export function selectModelByTier(availableModels, tier = 'facet') {
  if (!Array.isArray(availableModels) || availableModels.length === 0) return '';

  const preferredFamilies = ['hydrogen', 'flash'];
  const preferredEfforts = tier === 'insight' ? ['high', 'medium', 'low'] : ['medium', 'low', 'high'];

  for (const family of preferredFamilies) {
    const familyModels = availableModels.filter((id) => {
      const lower = id.toLowerCase();
      return lower.includes(family) && !lower.includes('orchestrator');
    });
    if (familyModels.length === 0) continue;

    // Sort newest generation first (e.g. gemini-5 > gemini-4 > gemini-3.8)
    const maxVersion = Math.max(...familyModels.map(parseGeminiVersionScore));
    const latestGen = familyModels.filter((id) => parseGeminiVersionScore(id) === maxVersion);

    for (const effort of preferredEfforts) {
      const exact = latestGen.find((id) => id.toLowerCase().endsWith(`-${effort}`));
      if (exact) return exact;
    }
    return latestGen[0];
  }

  return '';
}

export function discoverAvailableAgyModels({ agyBin = process.env.AGY_BIN || 'agy', cacheRoot = '' } = {}) {
  const cacheFile = cacheRoot ? path.join(cacheRoot, 'models-cache.json') : '';
  if (cacheFile) {
    try {
      const stat = fs.statSync(cacheFile);
      if (Date.now() - stat.mtimeMs <= MODEL_CACHE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (Array.isArray(parsed?.models) && parsed.models.length > 0) {
          return parsed.models;
        }
      }
    } catch {
      // cache miss
    }
  }

  try {
    const stdout = execFileSync(agyBin, ['models'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const models = parseAgyModelsOutput(stdout);
    if (cacheFile && models.length > 0) {
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify({ updatedAt: new Date().toISOString(), models }, null, 2), 'utf8');
      } catch {
        // ignore cache write failure
      }
    }
    return models;
  } catch {
    return [];
  }
}

export function resolveEffectiveModels({
  explicitModel = '',
  explicitFacetModel = '',
  explicitInsightModel = '',
  cacheRoot = '',
  availableModels = null,
} = {}) {
  const envAll = (process.env.AGY_INSIGHTS_MODEL || '').trim();
  const envFacet = (process.env.AGY_INSIGHTS_FACET_MODEL || '').trim();
  const envInsight = (process.env.AGY_INSIGHTS_INSIGHT_MODEL || '').trim();

  let facetModel = explicitModel || explicitFacetModel || envAll || envFacet;
  let insightModel = explicitModel || explicitInsightModel || envAll || envInsight;

  if (!facetModel || !insightModel) {
    const models = Array.isArray(availableModels) ? availableModels : discoverAvailableAgyModels({ cacheRoot });
    if (!facetModel) facetModel = selectModelByTier(models, 'facet');
    if (!insightModel) insightModel = selectModelByTier(models, 'insight');
  }

  return {
    facetModel,
    insightModel,
  };
}

function ensureIsolatedWorkDir() {
  const isolatedDir = path.join(os.tmpdir(), 'agy-insights-isolated-cwd');
  try {
    fs.mkdirSync(isolatedDir, { recursive: true });
    return isolatedDir;
  } catch {
    return os.tmpdir();
  }
}

function isModelUnavailableError(message) {
  return /unknown model|invalid model|model .* not found|unsupported model|not available/i.test(String(message ?? ''));
}

export function createAgyCliProvider(options = {}) {
  const agyBin = options.agyBin || process.env.AGY_BIN || 'agy';
  const defaultTimeoutMs = Number(options.timeoutMs) || 240000;
  const isolatedCwd = ensureIsolatedWorkDir();

  async function runSingleAgyCall({ prompt, schemaPath, effort, model, timeoutMs }) {
    const safePrompt = prompt.length > 26000 ? `${prompt.slice(0, 26000)}\n[truncated]` : prompt;
    const args = [
      '-p',
      safePrompt,
      '--output-format',
      'json',
      '--json-schema',
      schemaPath,
      '--effort',
      effort,
      '--disable-slash-commands',
      '--print-timeout',
      `${Math.max(20, Math.ceil(timeoutMs / 1000))}s`,
    ];
    if (model) {
      args.push('--model', model);
    }

    return new Promise((resolve, reject) => {
      const child = spawn(agyBin, args, {
        cwd: isolatedCwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks = [];
      const stderrChunks = [];
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new Error(`agy -p timed out after ${timeoutMs}ms`));
      }, timeoutMs + 5000);

      child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (code !== 0) {
          reject(new Error(`agy -p exited with code ${code}: ${(stderr || stdout).trim().slice(0, 300)}`));
          return;
        }
        resolve(stdout);
      });
    });
  }

  return {
    name: 'agy-cli',
    async invokeStructured({
      prompt,
      schema,
      effort = 'low',
      model = '',
      allowModelFallback = true,
      timeoutMs = defaultTimeoutMs,
    }) {
      const schemaId = crypto.randomBytes(6).toString('hex');
      const schemaPath = path.join(os.tmpdir(), `agy-insights-schema-${schemaId}.json`);
      fs.writeFileSync(schemaPath, JSON.stringify(schema), 'utf8');

      try {
        try {
          const rawOut = await runSingleAgyCall({ prompt, schemaPath, effort, model, timeoutMs });
          return extractJsonFromModelOutput(rawOut);
        } catch (err) {
          if (model && allowModelFallback && isModelUnavailableError(err?.message)) {
            const fallbackOut = await runSingleAgyCall({ prompt, schemaPath, effort, model: '', timeoutMs });
            return extractJsonFromModelOutput(fallbackOut);
          }
          throw err;
        }
      } finally {
        try {
          fs.unlinkSync(schemaPath);
        } catch {
          // ignore cleanup failure
        }
      }
    },
  };
}

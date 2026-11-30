import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HUD_PRESETS = {
  compact: {
    lines: [['model', 'context', 'quota', 'git']],
    contextBarWidth: 6,
    quotaBarWidth: 4,
    showTokens: false,
    showFiveHourReset: false,
    showWeeklyReset: false,
  },
  standard: {
    lines: [
      ['model', 'context', 'quota', 'mode', 'state'],
      ['title', 'dir', 'git'],
    ],
    contextBarWidth: 8,
    quotaBarWidth: 5,
    showTokens: true,
    showFiveHourReset: true,
    showWeeklyReset: true,
  },
  full: {
    lines: [
      ['model', 'context', 'cache', 'quota', 'mode', 'state'],
      ['title', 'dir', 'git'],
      ['activity', 'todos', 'duration'],
    ],
    contextBarWidth: 8,
    quotaBarWidth: 5,
    showTokens: true,
    showFiveHourReset: true,
    showWeeklyReset: true,
  },
};

export const DEFAULT_HUD_CONFIG = {
  preset: 'standard',
  quotaMode: 'used',
  contextWarnPct: 60,
  contextDangerPct: 80,
  quotaWarnPct: 60,
  quotaDangerPct: 80,
  gitCacheTtlMs: 3000,
  gitExecTimeoutMs: 1200,
  noColor: false,
  separator: ' | ',
  lines: null,
};

export function getDefaultConfigFilePath() {
  if (process.env.AGY_HUD_CONFIG && process.env.AGY_HUD_CONFIG.trim()) {
    return path.resolve(process.env.AGY_HUD_CONFIG.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'agy-hud.json');
}

export function getAgySettingsFilePath() {
  if (process.env.AGY_SETTINGS_PATH && process.env.AGY_SETTINGS_PATH.trim()) {
    return path.resolve(process.env.AGY_SETTINGS_PATH.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
}

export function resolveHudConfig(userOverrides = {}) {
  const presetName = HUD_PRESETS[userOverrides?.preset]
    ? userOverrides.preset
    : DEFAULT_HUD_CONFIG.preset;
  const presetValues = HUD_PRESETS[presetName];

  const merged = {
    ...DEFAULT_HUD_CONFIG,
    ...presetValues,
    ...userOverrides,
    preset: presetName,
  };

  if (!Array.isArray(merged.lines) || merged.lines.length === 0) {
    merged.lines = presetValues.lines;
  }

  if (merged.quotaMode !== 'used' && merged.quotaMode !== 'remaining') {
    merged.quotaMode = 'used';
  }

  return merged;
}

export function loadUserHudConfig(configPath = getDefaultConfigFilePath()) {
  let fileOverrides = {};
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        fileOverrides = parsed;
      }
    }
  } catch {
    fileOverrides = {};
  }

  const envOverrides = {};
  if (process.env.AGY_HUD_PRESET && HUD_PRESETS[process.env.AGY_HUD_PRESET]) {
    envOverrides.preset = process.env.AGY_HUD_PRESET;
  }
  if (process.env.AGY_HUD_QUOTA_MODE === 'used' || process.env.AGY_HUD_QUOTA_MODE === 'remaining') {
    envOverrides.quotaMode = process.env.AGY_HUD_QUOTA_MODE;
  }

  return resolveHudConfig({ ...fileOverrides, ...envOverrides });
}

export function saveUserHudConfig(configPatch, configPath = getDefaultConfigFilePath()) {
  let existing = {};
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
  } catch {
    existing = {};
  }

  const next = { ...existing, ...configPatch };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return resolveHudConfig(next);
}

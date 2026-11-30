#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSI, colorizeText, isColorDisabled } from '../src/ansi.mjs';
import {
  getAgySettingsFilePath,
  getDefaultConfigFilePath,
  HUD_PRESETS,
  loadUserHudConfig,
  saveUserHudConfig,
} from '../src/config.mjs';
import { renderStatusLines } from '../src/render.mjs';

const BIN_PATH = fileURLToPath(import.meta.url);

function readStdinTextWithTimeout(timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    let idleTimer = null;

    const finishRead = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(idleTimer);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const hardTimer = setTimeout(finishRead, timeoutMs);

    process.stdin.on('data', (chunk) => {
      chunks.push(chunk);
      clearTimeout(idleTimer);
      idleTimer = setTimeout(finishRead, 100);
    });
    process.stdin.on('end', finishRead);
    process.stdin.on('error', finishRead);
    process.stdin.resume();
  });
}

function buildStatusLineCommandString() {
  const needsQuotes = /\s/.test(BIN_PATH);
  const quotedPath = needsQuotes ? `"${BIN_PATH}"` : BIN_PATH;
  return `node ${quotedPath}`;
}

function readJsonFileOrEmpty(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSettingsWithBackup(settingsPath, nextSettings) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  if (fs.existsSync(settingsPath)) {
    const backupPath = `${settingsPath}.bak`;
    fs.copyFileSync(settingsPath, backupPath);
  }
  fs.writeFileSync(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, 'utf8');
}

function handleInitCommand(args) {
  const presetArg = args[0] && HUD_PRESETS[args[0]] ? args[0] : 'standard';
  const settingsPath = getAgySettingsFilePath();
  const configPath = getDefaultConfigFilePath();

  const settings = readJsonFileOrEmpty(settingsPath);
  settings.statusLine = {
    type: 'command',
    command: buildStatusLineCommandString(),
    enabled: true,
    padding: 0,
    stack_with_default: false,
  };
  writeSettingsWithBackup(settingsPath, settings);

  if (!fs.existsSync(configPath) || args[0]) {
    saveUserHudConfig({ preset: presetArg }, configPath);
  }

  process.stdout.write(`Configured agy statusLine in: ${settingsPath}\n`);
  process.stdout.write(`HUD config file: ${configPath} (preset: ${presetArg})\n`);
  process.stdout.write(`Command: ${settings.statusLine.command}\n`);
}

function handleResetCommand() {
  const settingsPath = getAgySettingsFilePath();
  if (!fs.existsSync(settingsPath)) {
    process.stdout.write(`No settings file found at ${settingsPath}\n`);
    return;
  }
  const settings = readJsonFileOrEmpty(settingsPath);
  delete settings.statusLine;
  writeSettingsWithBackup(settingsPath, settings);
  process.stdout.write(`Removed custom statusLine from ${settingsPath} (backup saved as settings.json.bak)\n`);
}

function handlePresetCommand(args) {
  const presetName = args[0];
  if (!presetName || !HUD_PRESETS[presetName]) {
    const validNames = Object.keys(HUD_PRESETS).join(', ');
    process.stderr.write(`Usage: agy-hud preset <${validNames}>\n`);
    process.exitCode = 1;
    return;
  }
  const configPath = getDefaultConfigFilePath();
  saveUserHudConfig({ preset: presetName, lines: null }, configPath);
  process.stdout.write(`Switched agy-hud preset to "${presetName}" in ${configPath}\n`);
}

function handleQuotaModeCommand(args) {
  const mode = args[0];
  if (mode !== 'used' && mode !== 'remaining') {
    process.stderr.write('Usage: agy-hud quota <used|remaining>\n');
    process.exitCode = 1;
    return;
  }
  const configPath = getDefaultConfigFilePath();
  saveUserHudConfig({ quotaMode: mode }, configPath);
  process.stdout.write(`Switched quota display mode to "${mode}" in ${configPath}\n`);
}

function handlePreviewCommand(args) {
  const presetName = args[0] && HUD_PRESETS[args[0]] ? args[0] : loadUserHudConfig().preset;
  const widthArg = Number(args[1]) || 116;
  const samplePayload = {
    cwd: process.cwd(),
    conversation_title: 'Qt登录页重构',
    model: { id: 'Gemini 4 Neon (High)', display_name: 'Gemini 4 Neon (High)', effort: 'high' },
    workspace: { current_dir: process.cwd(), project_dir: process.cwd() },
    context_window: {
      context_window_size: 1048576,
      used_percentage: 24.5,
      current_usage: { input_tokens: 18000, cache_read_input_tokens: 238000, cache_creation_input_tokens: 0 },
    },
    quota: {
      'gemini-5h': { remaining_fraction: 0.82, reset_in_seconds: 12400 },
      'gemini-weekly': { remaining_fraction: 0.94, reset_in_seconds: 518400 },
    },
    agent_state: 'working',
    cycle_mode: 'auto',
    sandbox: { enabled: false },
    terminal_width: widthArg,
  };

  const config = loadUserHudConfig();
  const rendered = renderStatusLines(
    samplePayload,
    { ...config, preset: presetName, lines: null },
    {
      inspectTranscript: () => ({
        durationSeconds: 1620,
        lastToolName: 'edit_file',
        recentToolCount: 14,
        subagentCount: 1,
        steps: { done: 3, total: 5, activeTitle: '编写单元测试' },
      }),
    },
  );
  process.stdout.write(rendered);
}

function printHelpMessage() {
  process.stdout.write(
    [
      'agy-hud - Modular statusline HUD for Google Antigravity CLI',
      '',
      'Usage:',
      '  agy-hud                     Read agy JSON payload from stdin and render HUD',
      '  agy-hud init [preset]       Wire agy-hud into ~/.gemini/antigravity-cli/settings.json',
      '  agy-hud preset <name>       Switch layout preset (compact | standard | full)',
      '  agy-hud quota <mode>        Switch quota bar mode (used | remaining)',
      '  agy-hud preview [preset] [width]  Preview rendered HUD with sample data',
      '  agy-hud reset               Remove custom statusLine from settings.json',
      '  agy-hud help                Show this help',
    ].join('\n') + '\n',
  );
}

async function handleRenderCommand() {
  const config = loadUserHudConfig();
  const rawText = await readStdinTextWithTimeout(500);
  if (!rawText.trim()) {
    const noColor = isColorDisabled(config);
    process.stdout.write(`${colorizeText(ANSI.gray, '[agy-hud] waiting for session data...', noColor)}\n`);
    return;
  }

  try {
    const payload = JSON.parse(rawText);
    process.stdout.write(renderStatusLines(payload, config));
  } catch {
    const noColor = isColorDisabled(config);
    process.stdout.write(`${colorizeText(ANSI.gray, '[agy-hud] invalid payload', noColor)}\n`);
  }
}

async function runCliEntrypoint() {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case 'render':
      await handleRenderCommand();
      return;
    case 'init':
      handleInitCommand(rest);
      return;
    case 'reset':
      handleResetCommand();
      return;
    case 'preset':
      handlePresetCommand(rest);
      return;
    case 'quota':
      handleQuotaModeCommand(rest);
      return;
    case 'preview':
      handlePreviewCommand(rest);
      return;
    case 'help':
    case '--help':
    case '-h':
      printHelpMessage();
      return;
    default:
      process.stderr.write(`Unknown command: ${command}\n`);
      printHelpMessage();
      process.exitCode = 1;
  }
}

runCliEntrypoint()
  .catch((err) => {
    process.stdout.write(`[agy-hud] ${err?.message || 'unexpected error'}\n`);
  })
  .finally(() => {
    if (!process.exitCode) process.exit(0);
  });

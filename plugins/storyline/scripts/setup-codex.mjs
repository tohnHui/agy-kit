import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(scriptDir, '..');
const serverEntry = path.join(pluginRoot, 'dist', 'server.mjs');
const homeDir = os.homedir();
const codexConfigPath = path.join(homeDir, '.codex', 'config.toml');

function resolveSharedDataDir() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
  }
  const candidates = [
    path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'storyline'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'plugin_data', 'storyline'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'board-store.json'))) {
      return candidate;
    }
  }
  return candidates[0];
}

function resolveCodexNodeBinary() {
  const bundled = path.join(
    homeDir,
    '.cache',
    'codex-runtimes',
    'codex-primary-runtime',
    'dependencies',
    'node',
    'bin',
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
  return fs.existsSync(bundled) ? bundled : process.execPath;
}

function escapeTomlLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

if (!fs.existsSync(serverEntry)) {
  console.error(`Missing ${serverEntry}. Run "npm run build" in ${pluginRoot} first.`);
  process.exit(1);
}

const dataDir = resolveSharedDataDir();
const nodeBin = resolveCodexNodeBinary();
const block = [
  '[mcp_servers.storyline]',
  `command = ${escapeTomlLiteral(nodeBin)}`,
  `args = [${escapeTomlLiteral(serverEntry)}, ${escapeTomlLiteral(`--data-dir=${dataDir}`)}]`,
  `cwd = ${escapeTomlLiteral(homeDir)}`,
].join('\n');

fs.mkdirSync(path.dirname(codexConfigPath), { recursive: true });
const existing = fs.existsSync(codexConfigPath)
  ? fs.readFileSync(codexConfigPath, 'utf8')
  : '';

const sectionRegex = /\[mcp_servers\.storyline\][\s\S]*?(?=\r?\n\[|$)/;
let updated;
if (sectionRegex.test(existing)) {
  updated = existing.replace(sectionRegex, block);
} else {
  const sep = existing.endsWith('\n') || existing.length === 0 ? '\n' : '\n\n';
  updated = `${existing}${sep}${block}\n`;
}

fs.writeFileSync(codexConfigPath, updated, 'utf8');
console.log(`Configured [mcp_servers.storyline] in ${codexConfigPath}`);
console.log(`Shared data directory: ${dataDir}`);

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IBoardStore } from './storeInterface.js';

export interface IterationSummaryDraft {
  summary: string;
  commitHash: string;
  newDecisions: string[];
  newKeyFiles: string[];
}

export interface BackgroundSummaryResult {
  available: boolean;
  draft?: IterationSummaryDraft;
  usedConversationIds: string[];
  reason?: string;
}

interface TranscriptToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface TranscriptEntry {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  tool_calls?: TranscriptToolCall[];
}

interface ParsedConversationSignals {
  conversationId: string;
  initialUserMessage: string;
  recentUserMessages: string[];
  recentAssistantReplies: string[];
  editedFiles: string[];
  commitHashes: string[];
}

const MAX_TOTAL_DIGEST_CHARS = 14_000;
const MAX_SINGLE_MESSAGE_CHARS = 1_200;
const DEFAULT_AGY_TIMEOUT_MS = 90_000;

const FILE_EDIT_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const ITERATION_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'commitHash', 'newDecisions', 'newKeyFiles'],
  properties: {
    summary: {
      type: 'string',
      description: 'Concise summary of what was accomplished, verified, and changed in this iteration.',
    },
    commitHash: {
      type: 'string',
      description: 'Latest relevant git commit hash if found in the transcript or context, otherwise empty string.',
    },
    newDecisions: {
      type: 'array',
      items: { type: 'string' },
      description: 'New architectural or product design decisions introduced in this iteration (avoid duplicating existing decisions).',
    },
    newKeyFiles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Key source/config files created or modified in this iteration (relative or clean paths).',
    },
  },
} as const;

function resolveCandidateBrainRoots(dataDir?: string): string[] {
  const candidates: string[] = [];
  if (dataDir) {
    // Typical PLUGIN_DATA: <appDataDir>/plugin_data/storyline
    candidates.push(path.resolve(dataDir, '..', '..', 'brain'));
  }
  const home = os.homedir();
  candidates.push(path.join(home, '.gemini', 'antigravity', 'brain'));
  candidates.push(path.join(home, '.gemini', 'antigravity-cli', 'brain'));

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const candidate of candidates) {
    const normalized = path.normalize(candidate).toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        existing.push(candidate);
      }
    } catch {
      // Ignore inaccessible directories.
    }
  }
  return existing;
}

function findTranscriptFileForConversation(conversationId: string, brainRoots: string[]): string | null {
  let bestPath: string | null = null;
  let bestMtimeMs = -1;

  for (const root of brainRoots) {
    const candidate = path.join(root, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (!fs.existsSync(candidate)) continue;
      const stat = fs.statSync(candidate);
      if (stat.isFile() && stat.mtimeMs > bestMtimeMs) {
        bestPath = candidate;
        bestMtimeMs = stat.mtimeMs;
      }
    } catch {
      // Ignore unreadable candidate paths.
    }
  }
  return bestPath;
}

function unquoteToolArgValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function cleanUserMessageText(raw: string): string {
  let text = raw.trim();
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]) {
    text = reqMatch[1].trim();
  }
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  return text;
}

export function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 14)).trimEnd()}\n...[truncated]`;
}

function extractCommitHashesFromText(text: string): string[] {
  const hashes: string[] = [];
  const patterns = [
    // e.g. "[main 1a2b3c4] feat: ..." or "[detached HEAD 9f8e7d6] ..."
    /\[[^\]]+\s+([0-9a-f]{7,40})\]/gi,
    // e.g. "commit 1a2b3c4d5e6f7..."
    /\bcommit\s+([0-9a-f]{7,40})\b/gi,
  ];
  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const hash = match[1]?.toLowerCase();
      if (hash && /[a-f]/.test(hash) && /[0-9]/.test(hash)) {
        hashes.push(hash);
      }
    }
  }
  return hashes;
}

function parseTranscriptFile(conversationId: string, filePath: string): ParsedConversationSignals | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  const userMessages: string[] = [];
  const assistantReplies: string[] = [];
  const editedFilesSet = new Set<string>();
  const commitHashesSet = new Set<string>();

  const lines = raw.split(/\r?\n/);
  let pendingRunCommandOutputs = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(trimmed) as TranscriptEntry;
    } catch {
      // Ignore malformed JSON lines safely.
      continue;
    }

    const entryType = (entry.type ?? '').trim();
    const content = typeof entry.content === 'string' ? entry.content.trim() : '';

    if (entryType === 'USER_INPUT' && content) {
      const cleaned = cleanUserMessageText(content);
      if (cleaned) {
        userMessages.push(cleaned);
      }
      pendingRunCommandOutputs = 0;
      continue;
    }

    if (entryType === 'PLANNER_RESPONSE') {
      if (content) {
        assistantReplies.push(content);
      }
      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      let runCmdCount = 0;
      for (const tc of toolCalls) {
        const toolName = (tc?.name ?? '').trim();
        const args = tc?.args && typeof tc.args === 'object' ? tc.args : undefined;

        if (FILE_EDIT_TOOL_NAMES.has(toolName) && args) {
          const rawPath =
            args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path ?? args.filePath;
          const filePathVal = unquoteToolArgValue(rawPath);
          if (filePathVal) {
            editedFilesSet.add(filePathVal);
          }
        }
        if (toolName === 'run_command') {
          runCmdCount += 1;
        }
      }
      pendingRunCommandOutputs = runCmdCount;
      continue;
    }

    // Tool outputs appear as GENERIC (or COMMAND_OUTPUT) entries following PLANNER_RESPONSE.
    if (content && (pendingRunCommandOutputs > 0 || entryType === 'COMMAND_OUTPUT')) {
      if (pendingRunCommandOutputs > 0) {
        pendingRunCommandOutputs -= 1;
      }
      for (const hash of extractCommitHashesFromText(content)) {
        commitHashesSet.add(hash);
      }
    }
  }

  if (
    userMessages.length === 0 &&
    assistantReplies.length === 0 &&
    editedFilesSet.size === 0 &&
    commitHashesSet.size === 0
  ) {
    return null;
  }

  const initialUserMessage = userMessages[0] ?? '';
  const recentUserMessages = userMessages.length > 1 ? userMessages.slice(-4) : [];
  const recentAssistantReplies = assistantReplies.slice(-5);

  return {
    conversationId,
    initialUserMessage,
    recentUserMessages,
    recentAssistantReplies,
    editedFiles: Array.from(editedFilesSet),
    commitHashes: Array.from(commitHashesSet),
  };
}

function formatConversationDigestBlock(signals: ParsedConversationSignals, budgetChars: number): string {
  const sections: string[] = [`### Conversation ${signals.conversationId}`];

  if (signals.editedFiles.length > 0) {
    sections.push(
      `Edited/Written Files:\n${signals.editedFiles.slice(-30).map((f) => `- ${f}`).join('\n')}`,
    );
  }
  if (signals.commitHashes.length > 0) {
    sections.push(`Git Commit Hashes Seen:\n${signals.commitHashes.slice(-8).map((h) => `- ${h}`).join('\n')}`);
  }
  if (signals.initialUserMessage) {
    sections.push(`Initial User Goal:\n${clipText(signals.initialUserMessage, MAX_SINGLE_MESSAGE_CHARS)}`);
  }
  if (signals.recentUserMessages.length > 0) {
    const recentUsers = signals.recentUserMessages
      .map((msg, idx) => `User (recent #${idx + 1}): ${clipText(msg, 700)}`)
      .join('\n');
    sections.push(`Recent User Turns:\n${recentUsers}`);
  }
  if (signals.recentAssistantReplies.length > 0) {
    const recentReplies = signals.recentAssistantReplies
      .map((msg, idx) => `Assistant (recent #${idx + 1}): ${clipText(msg, MAX_SINGLE_MESSAGE_CHARS)}`)
      .join('\n\n');
    sections.push(`Recent/Final Assistant Replies:\n${recentReplies}`);
  }

  const combined = sections.join('\n\n');
  if (combined.length <= budgetChars) return combined;

  // Keep the header + edited files + commit hashes + tail (favoring newest turns) if over budget.
  const headParts: string[] = [`### Conversation ${signals.conversationId}`];
  if (signals.editedFiles.length > 0) {
    headParts.push(
      `Edited/Written Files:\n${signals.editedFiles.slice(-20).map((f) => `- ${f}`).join('\n')}`,
    );
  }
  if (signals.commitHashes.length > 0) {
    headParts.push(`Git Commit Hashes Seen: ${signals.commitHashes.slice(-5).join(', ')}`);
  }
  if (signals.initialUserMessage) {
    headParts.push(`Initial User Goal:\n${clipText(signals.initialUserMessage, 500)}`);
  }
  const head = headParts.join('\n\n');
  const remaining = budgetChars - head.length - 30;
  if (remaining <= 200) {
    return clipText(head, budgetChars);
  }

  const tailParts: string[] = [];
  if (signals.recentUserMessages.length > 0) {
    tailParts.push(
      signals.recentUserMessages
        .slice(-2)
        .map((m) => `User: ${clipText(m, 400)}`)
        .join('\n'),
    );
  }
  if (signals.recentAssistantReplies.length > 0) {
    tailParts.push(
      signals.recentAssistantReplies
        .slice(-3)
        .map((m) => `Assistant: ${clipText(m, 800)}`)
        .join('\n\n'),
    );
  }
  const tailText = tailParts.join('\n\n');
  const clippedTail =
    tailText.length > remaining ? `...[truncated]\n${tailText.slice(tailText.length - remaining)}` : tailText;

  return `${head}\n\n${clippedTail}`.slice(0, budgetChars);
}

export function extractTranscriptDigestForConversations(
  conversationIds: string[],
  dataDir?: string,
): { digest: string; usedIds: string[] } {
  const uniqueIds = Array.from(
    new Set(conversationIds.map((id) => (id ?? '').trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) {
    return { digest: '', usedIds: [] };
  }

  const brainRoots = resolveCandidateBrainRoots(dataDir);
  if (brainRoots.length === 0) {
    return { digest: '', usedIds: [] };
  }

  const parsedList: ParsedConversationSignals[] = [];
  for (const convId of uniqueIds) {
    const transcriptPath = findTranscriptFileForConversation(convId, brainRoots);
    if (!transcriptPath) continue;
    const parsed = parseTranscriptFile(convId, transcriptPath);
    if (parsed) {
      parsedList.push(parsed);
    }
  }

  if (parsedList.length === 0) {
    return { digest: '', usedIds: [] };
  }

  const separator = '\n\n---\n\n';
  const totalOverhead = separator.length * Math.max(0, parsedList.length - 1);
  const perConvBudget = Math.max(
    800,
    Math.floor((MAX_TOTAL_DIGEST_CHARS - totalOverhead) / parsedList.length),
  );

  const blocks: string[] = [];
  const usedIds: string[] = [];
  let totalChars = 0;

  // Iterate newest conversations first (assuming caller passes runs ordered or most recent last/first)
  for (const parsed of parsedList) {
    const remainingBudget = MAX_TOTAL_DIGEST_CHARS - totalChars - (blocks.length > 0 ? separator.length : 0);
    if (remainingBudget < 300) break;

    const blockBudget = Math.min(perConvBudget, remainingBudget);
    const block = formatConversationDigestBlock(parsed, blockBudget);
    if (!block) continue;

    blocks.push(block);
    usedIds.push(parsed.conversationId);
    totalChars += block.length + (blocks.length > 1 ? separator.length : 0);
  }

  const digest = blocks.join(separator).slice(0, MAX_TOTAL_DIGEST_CHARS);
  return { digest, usedIds };
}

function extractJsonFromModelOutput(rawText: string): unknown {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    throw new Error('Model returned empty output');
  }

  const tryParse = (candidate: string): { ok: true; value: unknown } | { ok: false; value: null } => {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      return { ok: false, value: null };
    }
  };

  const direct = tryParse(trimmed);
  if (direct.ok) {
    const val = direct.value;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const record = val as Record<string, unknown>;
      if (record.structured_output && typeof record.structured_output === 'object') {
        return record.structured_output;
      }
      for (const envelopeKey of ['response', 'result'] as const) {
        const inner = record[envelopeKey];
        if (typeof inner === 'string' && inner.trim()) {
          const unwrapped = tryParse(inner.trim());
          if (unwrapped.ok) return unwrapped.value;
        } else if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
          return inner;
        }
      }
    }
    return val;
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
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

function ensureSummarizerWorkDir(): string {
  const isolatedDir = path.join(os.tmpdir(), 'storyline-summarizer-cwd');
  try {
    fs.mkdirSync(isolatedDir, { recursive: true });
    return isolatedDir;
  } catch {
    return os.tmpdir();
  }
}

function resolveAgyBinaryCandidates(): string[] {
  const envBin = process.env.AGY_BIN?.trim();
  if (envBin) {
    return [envBin];
  }
  if (process.platform === 'win32') {
    // Prefer `agy` first because Windows resolves `agy.exe` directly with shell: false
    // (avoiding cmd.exe quoting issues), then fall back to `agy.cmd`.
    return ['agy', 'agy.cmd'];
  }
  return ['agy'];
}

function spawnAgyOnce(options: {
  bin: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
}): Promise<string> {
  const { bin, args, cwd, timeoutMs } = options;
  const isCmdScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      windowsHide: true,
      shell: isCmdScript,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // Ignore kill failures.
      }
      reject(new Error(`agy -p timed out after ${timeoutMs}ms`));
    }, timeoutMs + 5000);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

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

export async function invokeHeadlessAgyStructured(
  prompt: string,
  schema: object,
  timeoutMs = DEFAULT_AGY_TIMEOUT_MS,
): Promise<unknown> {
  const isolatedDir = ensureSummarizerWorkDir();
  const schemaId = crypto.randomBytes(6).toString('hex');
  const schemaPath = path.join(isolatedDir, `storyline-summary-schema-${schemaId}.json`);
  fs.writeFileSync(schemaPath, JSON.stringify(schema), 'utf8');

  const safePrompt = prompt.length > 26_000 ? `${prompt.slice(0, 26_000)}\n[truncated]` : prompt;
  const timeoutSec = Math.max(20, Math.ceil(timeoutMs / 1000));
  const args = [
    '-p',
    safePrompt,
    '--output-format',
    'json',
    '--json-schema',
    schemaPath,
    '--effort',
    'low',
    '--disable-slash-commands',
    '--print-timeout',
    `${timeoutSec}s`,
  ];

  try {
    const candidates = resolveAgyBinaryCandidates();
    let lastError: unknown = null;

    for (let i = 0; i < candidates.length; i += 1) {
      const bin = candidates[i]!;
      try {
        const rawOut = await spawnAgyOnce({ bin, args, cwd: isolatedDir, timeoutMs });
        return extractJsonFromModelOutput(rawOut);
      } catch (err) {
        lastError = err;
        const errCode = (err as NodeJS.ErrnoException | null)?.code;
        // Only try the next binary candidate when the current one was not found (ENOENT).
        if (errCode === 'ENOENT' && i < candidates.length - 1) {
          continue;
        }
        throw err;
      }
    }

    throw lastError ?? new Error('Unable to invoke agy CLI');
  } finally {
    try {
      fs.unlinkSync(schemaPath);
    } catch {
      // Ignore temp file cleanup failures.
    }
  }
}

function normalizeStringArray(value: unknown, maxItems = 12): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= maxItems) break;
  }
  return result;
}

function coerceIterationSummaryDraft(raw: unknown): IterationSummaryDraft {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Structured output is not a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
  if (!summary) {
    throw new Error('Structured output missing non-empty summary');
  }
  const commitHash = typeof obj.commitHash === 'string' ? obj.commitHash.trim() : '';
  const newDecisions = normalizeStringArray(obj.newDecisions, 10);
  const newKeyFiles = normalizeStringArray(obj.newKeyFiles, 20);

  return {
    summary,
    commitHash,
    newDecisions,
    newKeyFiles,
  };
}

function buildSummarizerPrompt(params: {
  locale: 'zh' | 'en';
  featureTitle: string;
  featureProject: string;
  featureSpec: string;
  existingDecisions: string[];
  existingKeyFiles: string[];
  taskTitle: string;
  taskDescription: string;
  taskStatus: string;
  existingSummary: string;
  existingCommitHash: string;
  runsMeta: string;
  extraHint?: string;
  transcriptDigest: string;
}): string {
  const isZh = params.locale === 'zh';
  const languageDirective = isZh
    ? '请使用简体中文撰写 summary 和 newDecisions（代码、文件路径、标识符保持原文）。'
    : 'Write summary and newDecisions in concise English (keep code, file paths, and identifiers verbatim).';

  const instructions = isZh
    ? [
        '你是一个工程迭代总结助手。请根据下方 Feature 上下文、Task 信息以及关联会话记录，生成结构化的迭代总结草稿。',
        languageDirective,
        '要求：',
        '1. summary：2~5 句精炼总结本次迭代实际完成的内容、核心改动与验证情况；不要编造未在上下文中出现的事实。',
        '2. commitHash：若会话或上下文中出现本次迭代相关的 git commit hash，填写最新的短/长 hash；没有则留空字符串 ""。',
        '3. newDecisions：只提炼本次迭代新增的关键架构/设计决策或约束，不要重复“已有决策”中已列出的条目；没有则返回空数组 []。',
        '4. newKeyFiles：列出本次迭代新增或修改的核心文件（尽量用项目相对路径，去重，不要包含临时文件）；没有则返回空数组 []。',
        '5. 仅输出符合 JSON Schema 的 JSON 对象，不要包含额外解释文本。',
      ].join('\n')
    : [
        'You are an engineering iteration summarizer. Based on the Feature context, Task details, and linked conversation transcripts below, produce a structured iteration summary draft.',
        languageDirective,
        'Requirements:',
        '1. summary: 2-5 concise sentences describing what was implemented, key changes, and verification results. Do not fabricate facts not present in the context.',
        '2. commitHash: The latest relevant git commit hash seen in the transcript or context, or "" if none.',
        '3. newDecisions: Only new architectural/product decisions or constraints introduced in this iteration (do not duplicate Existing Decisions). Return [] if none.',
        '4. newKeyFiles: Key files created or modified in this iteration (prefer clean relative paths, deduplicated, no temp files). Return [] if none.',
        '5. Output only a JSON object matching the JSON Schema.',
      ].join('\n');

  const sections: string[] = [
    instructions,
    '',
    '## Feature Context',
    `- Title: ${params.featureTitle}`,
    params.featureProject ? `- Project: ${params.featureProject}` : '',
    params.featureSpec ? `- Spec:\n${clipText(params.featureSpec, 1_500)}` : '',
    params.existingDecisions.length > 0
      ? `- Existing Decisions:\n${params.existingDecisions.map((d) => `  - ${d}`).join('\n')}`
      : '- Existing Decisions: (none)',
    params.existingKeyFiles.length > 0
      ? `- Existing Key Files:\n${params.existingKeyFiles.map((f) => `  - ${f}`).join('\n')}`
      : '- Existing Key Files: (none)',
    '',
    '## Task Details',
    `- Title: ${params.taskTitle}`,
    `- Status: ${params.taskStatus}`,
    params.taskDescription ? `- Description:\n${clipText(params.taskDescription, 1_500)}` : '- Description: (none)',
    params.existingSummary ? `- Existing Summary:\n${clipText(params.existingSummary, 800)}` : '',
    params.existingCommitHash ? `- Existing Commit Hash: ${params.existingCommitHash}` : '',
    params.runsMeta ? `- Linked Runs:\n${params.runsMeta}` : '',
  ].filter(Boolean);

  if (params.extraHint?.trim()) {
    sections.push('', '## Extra User Hint', clipText(params.extraHint.trim(), 1_200));
  }

  if (params.transcriptDigest) {
    sections.push('', '## Linked Conversation Transcript Digest', params.transcriptDigest);
  } else {
    sections.push(
      '',
      '## Linked Conversation Transcript Digest',
      '(No local transcript.jsonl found for linked conversations; summarize strictly from the Feature/Task metadata and Extra Hint above.)',
    );
  }

  return sections.join('\n');
}

export async function generateBackgroundIterationSummary(options: {
  store: IBoardStore;
  taskId: string;
  extraHint?: string;
  locale?: 'zh' | 'en';
  dataDir?: string;
}): Promise<BackgroundSummaryResult> {
  const locale: 'zh' | 'en' = options.locale === 'en' ? 'en' : 'zh';

  let detail;
  try {
    detail = await options.store.getTaskDetail(options.taskId);
  } catch (err) {
    return {
      available: false,
      usedConversationIds: [],
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const { task, feature, runs } = detail;
  const activeRuns = runs.filter((run) => run.deletedAt === null);
  const sortedRuns = [...activeRuns].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const candidateConvIds = sortedRuns.map((r) => r.conversationId);

  const { digest, usedIds } = extractTranscriptDigestForConversations(
    candidateConvIds,
    options.dataDir,
  );

  const runsMeta = sortedRuns
    .slice(0, 10)
    .map(
      (run) =>
        `  - ${run.conversationId} (${run.status})${run.conversationTitle ? ` — ${run.conversationTitle}` : ''}${run.note ? `: ${run.note}` : ''}`,
    )
    .join('\n');

  const prompt = buildSummarizerPrompt({
    locale,
    featureTitle: feature.title,
    featureProject: feature.project,
    featureSpec: feature.spec,
    existingDecisions: feature.decisions,
    existingKeyFiles: feature.keyFiles,
    taskTitle: task.title,
    taskDescription: task.description,
    taskStatus: task.status,
    existingSummary: task.summary,
    existingCommitHash: task.commitHash,
    runsMeta,
    extraHint: options.extraHint,
    transcriptDigest: digest,
  });

  try {
    const rawResult = await invokeHeadlessAgyStructured(
      prompt,
      ITERATION_SUMMARY_SCHEMA,
      DEFAULT_AGY_TIMEOUT_MS,
    );
    const draft = coerceIterationSummaryDraft(rawResult);
    return {
      available: true,
      draft,
      usedConversationIds: usedIds,
    };
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException | null)?.code;
    const message = err instanceof Error ? err.message : String(err);
    const reason =
      errCode === 'ENOENT'
        ? locale === 'zh'
          ? '未找到本地 agy CLI 可执行文件，无法执行后台自动总结。'
          : 'Local agy CLI binary not found (ENOENT); background summary unavailable.'
        : message;

    return {
      available: false,
      usedConversationIds: usedIds,
      reason,
    };
  }
}

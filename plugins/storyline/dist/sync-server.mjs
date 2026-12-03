// src/sync-server/index.ts
import crypto2 from "node:crypto";
import fs2 from "node:fs/promises";
import http from "node:http";
import path2 from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// src/server/types.ts
var TASK_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "blocked"
];
var ASSIGNEE_KINDS = ["agy", "codex", "claude", "human"];
var RUN_STATUSES = ["queued", "running", "completed", "failed"];

// src/server/storeInterface.ts
import os from "node:os";
var VersionConflictError = class extends Error {
  code = "VERSION_CONFLICT";
  entityType;
  entityId;
  expectedVersion;
  actualVersion;
  constructor(entityType, entityId, expectedVersion, actualVersion) {
    super(
      `Version conflict on ${entityType} ${entityId}: expected version ${expectedVersion}, actual version ${actualVersion}`
    );
    this.name = "VersionConflictError";
    this.entityType = entityType;
    this.entityId = entityId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
  toDetails() {
    return {
      code: this.code,
      entityType: this.entityType,
      entityId: this.entityId,
      expectedVersion: this.expectedVersion,
      actualVersion: this.actualVersion
    };
  }
};
function resolveOsUsername() {
  try {
    const username = os.userInfo().username?.trim();
    if (username) return username;
  } catch {
  }
  return (process.env.USER ?? process.env.USERNAME ?? "").trim();
}
function resolveOsHostname() {
  try {
    return os.hostname().trim();
  } catch {
    return "";
  }
}
function resolveLocalActorContext() {
  const userId = process.env.STORYLINE_USER_ID?.trim() || resolveOsUsername() || "local";
  const displayName = process.env.STORYLINE_USER_NAME?.trim() || userId;
  const machineId = process.env.STORYLINE_MACHINE_ID?.trim() || resolveOsHostname() || "local-machine";
  return { userId, displayName, machineId };
}

// src/sync-server/sqliteStore.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// src/server/storylineQuery.ts
var DEFAULT_SEARCH_LIMIT = 15;
var MAX_SEARCH_LIMIT = 50;
var MAX_SNIPPET_LENGTH = 160;
var MAX_FOCUS_INDEX_TEXT_LENGTH = 200;
function normalizeSearchLimit(rawLimit) {
  if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  return Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.trunc(rawLimit)));
}
function collapseWhitespace(text) {
  return text.replace(/\s+/g, " ").trim();
}
function truncateCompactText(text, maxLength) {
  const clean = collapseWhitespace(text);
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}
function extractMatchingSnippet(candidates, tokens) {
  const normalizedCandidates = candidates.map((item) => collapseWhitespace(item)).filter((item) => item.length > 0);
  for (const candidate of normalizedCandidates) {
    const lower = candidate.toLowerCase();
    let firstMatchIndex = -1;
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx !== -1 && (firstMatchIndex === -1 || idx < firstMatchIndex)) {
        firstMatchIndex = idx;
      }
    }
    if (firstMatchIndex !== -1) {
      if (candidate.length <= MAX_SNIPPET_LENGTH) {
        return candidate;
      }
      const leadPadding = 40;
      const start = Math.max(0, firstMatchIndex - leadPadding);
      const end = Math.min(candidate.length, start + MAX_SNIPPET_LENGTH - (start > 0 ? 3 : 0));
      const prefix = start > 0 ? "..." : "";
      const suffix = end < candidate.length ? "..." : "";
      const sliceLimit = MAX_SNIPPET_LENGTH - prefix.length - suffix.length;
      const body = candidate.slice(start, start + Math.max(0, sliceLimit)).trim();
      return `${prefix}${body}${suffix}`;
    }
  }
  return normalizedCandidates.length > 0 ? truncateCompactText(normalizedCandidates[0], MAX_SNIPPET_LENGTH) : "";
}
function countMatchedTokens(haystackLower, tokens) {
  if (!haystackLower) return 0;
  let matched = 0;
  for (const token of tokens) {
    if (haystackLower.includes(token)) {
      matched += 1;
    }
  }
  return matched;
}
function formatFeatureContextPack(input) {
  const { feature, tasks: allTasks, runs, focusTaskId } = input;
  const maxDoneTasks = input.maxDoneTasks ?? 5;
  const mode = input.mode ?? "full";
  const activeTasks = allTasks.filter((t) => t.status !== "done").sort((a, b) => a.order - b.order || b.updatedAt.localeCompare(a.updatedAt));
  const allDoneTasks = allTasks.filter((t) => t.status === "done").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  let includedDoneTasks = allDoneTasks;
  let omittedDoneCount = 0;
  if (maxDoneTasks > 0 && allDoneTasks.length > maxDoneTasks) {
    includedDoneTasks = allDoneTasks.slice(0, maxDoneTasks);
    if (focusTaskId) {
      const focusDone = allDoneTasks.find((t) => t.id === focusTaskId);
      if (focusDone && !includedDoneTasks.some((t) => t.id === focusDone.id)) {
        includedDoneTasks.push(focusDone);
      }
    }
    omittedDoneCount = allDoneTasks.length - includedDoneTasks.length;
  }
  const tasksToRender = [...activeTasks, ...includedDoneTasks];
  const runsByTask = /* @__PURE__ */ new Map();
  for (const run of runs) {
    if (run.deletedAt !== null || run.featureId !== feature.id) continue;
    const list = runsByTask.get(run.taskId) ?? [];
    list.push(run);
    runsByTask.set(run.taskId, list);
  }
  const focusTask = focusTaskId ? allTasks.find((item) => item.id === focusTaskId) ?? null : null;
  const lines = [
    `# Storyline Context Pack: ${feature.title}`,
    `- Feature ID: \`${feature.id}\`${feature.project ? ` | Project: \`${feature.project}\`` : ""}`,
    ...focusTask ? [
      `- \u5F53\u524D\u805A\u7126\u4EFB\u52A1: **${focusTask.title}** (Task ID: \`${focusTask.id}\`, \u72B6\u6001: \`${focusTask.status}\`)`
    ] : [],
    "",
    "## \u5F53\u524D\u89C4\u683C\u8BF4\u660E (Spec)",
    feature.spec || "\uFF08\u6682\u65E0\u8BF4\u660E\uFF09",
    "",
    "## \u5173\u952E\u8BBE\u8BA1\u51B3\u7B56\u4E0E\u7EA6\u675F (Decisions)",
    ...feature.decisions.length > 0 ? feature.decisions.map((decision) => `- ${decision}`) : ["- \uFF08\u6682\u65E0\u8BB0\u5F55\uFF09"],
    "",
    "## \u6838\u5FC3\u6587\u4EF6\u6E05\u5355 (Key Files)",
    ...feature.keyFiles.length > 0 ? feature.keyFiles.map((file) => `- \`${file}\``) : ["- \uFF08\u6682\u65E0\u8BB0\u5F55\uFF09"],
    ""
  ];
  if (mode === "index") {
    lines.push("## \u5386\u53F2\u8FED\u4EE3\u7D22\u5F15 (Iterations Index)");
    if (tasksToRender.length === 0) {
      lines.push("- \uFF08\u6682\u65E0\u8FED\u4EE3\u4EFB\u52A1\uFF09");
    } else {
      for (const task of tasksToRender) {
        const releasePart = task.release ? ` | ${task.release}` : "";
        const commitPart = task.commitHash ? ` | commit:${task.commitHash}` : "";
        const hasSummary = task.summary.trim().length > 0;
        const summaryPart = hasSummary ? " | \u6709\u6458\u8981" : "";
        const focusBadge = task.id === focusTaskId ? " **[\u5F53\u524D\u8FED\u4EE3]**" : "";
        lines.push(
          `- [${task.status}] **${task.title}** (\`${task.id}\`${releasePart}${commitPart}${summaryPart})${focusBadge}`
        );
        if (task.id === focusTaskId) {
          if (task.description) {
            lines.push(`  - \u76EE\u6807: ${truncateCompactText(task.description, MAX_FOCUS_INDEX_TEXT_LENGTH)}`);
          }
          if (task.summary) {
            lines.push(
              `  - \u8FED\u4EE3\u6458\u8981: ${truncateCompactText(task.summary, MAX_FOCUS_INDEX_TEXT_LENGTH)}`
            );
          }
        }
      }
      if (omittedDoneCount > 0) {
        lines.push("");
        lines.push(
          `> \u6CE8\uFF1A\u4E3A\u63A7\u5236\u4E0A\u4E0B\u6587\u4F53\u79EF\uFF0C\u5DF2\u7701\u7565 ${omittedDoneCount} \u6761\u66F4\u65E9\u7684\u5DF2\u5B8C\u6210\u8FED\u4EE3\uFF08\u4F20 \`maxDoneTasks=0\` \u53EF\u67E5\u770B\u5168\u90E8\u7D22\u5F15\uFF09\u3002`
        );
      }
    }
    lines.push("");
    lines.push(
      "> \u5982\u9700\u67E5\u770B\u67D0\u6761\u5386\u53F2\u8FED\u4EE3\u7684\u8BE6\u7EC6\u4EA7\u51FA\u6458\u8981\u4E0E\u5173\u8054\u4F1A\u8BDD\uFF0C\u8BF7\u8C03\u7528 get_task_detail({ taskId }) \u6309\u9700\u62C9\u53D6\u3002"
    );
    lines.push("");
  } else {
    lines.push("## \u5386\u53F2\u8FED\u4EE3\u4E0E\u4EFB\u52A1\u8BB0\u5F55 (Iterations)");
    if (tasksToRender.length === 0) {
      lines.push("- \uFF08\u6682\u65E0\u8FED\u4EE3\u4EFB\u52A1\uFF09");
    } else {
      for (const task of tasksToRender) {
        const linkedRuns = runsByTask.get(task.id) ?? [];
        const convList = linkedRuns.map(
          (run) => run.conversationTitle ? `${run.conversationTitle} (\`${run.conversationId}\`, ${run.status})` : `\`${run.conversationId}\`(${run.status})`
        ).join(", ");
        const ownerInfo = task.owner ? ` | Owner: \`${task.owner}\`` : "";
        const releaseInfo = task.release ? ` | Release: \`${task.release}\`` : "";
        const commitInfo = task.commitHash ? ` | commit: \`${task.commitHash}\`` : "";
        const focusBadge = task.id === focusTaskId ? " **[\u5F53\u524D\u8FED\u4EE3]**" : "";
        lines.push(`### [${task.status}] ${task.title}${focusBadge}`);
        lines.push(
          `- Task ID: \`${task.id}\` | Assignee: \`${task.assignee}\`${ownerInfo}${releaseInfo}${commitInfo}`
        );
        if (task.description) lines.push(`- \u76EE\u6807: ${task.description}`);
        if (task.summary) lines.push(`- \u8FED\u4EE3\u6458\u8981: ${task.summary}`);
        if (convList) lines.push(`- \u5173\u8054\u4F1A\u8BDD: ${convList}`);
        lines.push("");
      }
      if (omittedDoneCount > 0) {
        lines.push(
          `> \u6CE8\uFF1A\u4E3A\u63A7\u5236\u4E0A\u4E0B\u6587\u4F53\u79EF\uFF0C\u5DF2\u7701\u7565 ${omittedDoneCount} \u6761\u66F4\u65E9\u7684\u5DF2\u5B8C\u6210\u8FED\u4EE3\uFF08\u53EF\u5728 Storyline \u9762\u677F\u9009\u62E9\u300C\u5168\u90E8\u5386\u53F2\u300D\u67E5\u770B\u5B8C\u6574\u5185\u5BB9\uFF09\u3002`
        );
        lines.push("");
      }
    }
  }
  lines.push("---");
  lines.push(
    "\u5B8C\u6210\u672C\u6B21\u8FED\u4EE3\u540E\uFF0C\u8BF7\u8C03\u7528 MCP \u5DE5\u5177 `record_iteration_summary` \u5199\u56DE\u6539\u52A8\u6458\u8981\u3001\u5173\u952E\u51B3\u7B56\u4E0E commitHash\uFF0C\u4FBF\u4E8E\u540E\u7EED\u8FED\u4EE3\u65E0\u7F1D\u8854\u63A5\u3002"
  );
  return lines.join("\n");
}
function searchBoardSnapshot(snapshot, filter) {
  const normalizedQuery = filter.query.trim().toLowerCase();
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return [];
  }
  const projectFilter = filter.project?.trim() || "";
  const releaseFilter = filter.release?.trim() || "";
  const limit = normalizeSearchLimit(filter.limit);
  const activeFeatures = snapshot.features.filter((feature) => {
    if (feature.deletedAt !== null) return false;
    if (projectFilter && feature.project !== projectFilter) return false;
    return true;
  });
  const featureById = /* @__PURE__ */ new Map();
  for (const feature of activeFeatures) {
    featureById.set(feature.id, feature);
  }
  const hits = [];
  if (!releaseFilter) {
    for (const feature of activeFeatures) {
      const titleLower = feature.title.toLowerCase();
      const specLower = feature.spec.toLowerCase();
      const decisionsText = feature.decisions.join(" | ");
      const decisionsLower = decisionsText.toLowerCase();
      const keyFilesText = feature.keyFiles.join(", ");
      const keyFilesLower = keyFilesText.toLowerCase();
      const projectLower = feature.project.toLowerCase();
      const combined = `${titleLower}
${decisionsLower}
${projectLower}
${keyFilesLower}
${specLower}`;
      if (!tokens.every((token) => combined.includes(token))) {
        continue;
      }
      let score = 0;
      score += countMatchedTokens(titleLower, tokens) * 10;
      score += countMatchedTokens(decisionsLower, tokens) * 8;
      score += countMatchedTokens(projectLower, tokens) * 6;
      score += countMatchedTokens(keyFilesLower, tokens) * 5;
      score += countMatchedTokens(specLower, tokens) * 3;
      if (titleLower.includes(normalizedQuery)) score += 5;
      if (decisionsLower.includes(normalizedQuery)) score += 4;
      const snippet = extractMatchingSnippet(
        [...feature.decisions, feature.spec, keyFilesText, feature.title],
        tokens
      );
      hits.push({
        entityType: "feature",
        ...feature.scope ? { scope: feature.scope } : {},
        featureId: feature.id,
        featureTitle: feature.title,
        project: feature.project,
        snippet,
        score,
        updatedAt: feature.updatedAt
      });
    }
  }
  for (const task of snapshot.tasks) {
    if (task.deletedAt !== null) continue;
    const parentFeature = featureById.get(task.featureId);
    if (!parentFeature) continue;
    if (releaseFilter && task.release !== releaseFilter) continue;
    const titleLower = task.title.toLowerCase();
    const descriptionLower = task.description.toLowerCase();
    const summaryLower = task.summary.toLowerCase();
    const commitLower = task.commitHash.toLowerCase();
    const releaseLower = task.release.toLowerCase();
    const ownerLower = task.owner.toLowerCase();
    const combined = `${titleLower}
${commitLower}
${releaseLower}
${ownerLower}
${summaryLower}
${descriptionLower}`;
    if (!tokens.every((token) => combined.includes(token))) {
      continue;
    }
    let score = 0;
    score += countMatchedTokens(titleLower, tokens) * 10;
    score += countMatchedTokens(commitLower, tokens) * 8;
    score += countMatchedTokens(releaseLower, tokens) * 6;
    score += countMatchedTokens(ownerLower, tokens) * 5;
    score += countMatchedTokens(summaryLower, tokens) * 4;
    score += countMatchedTokens(descriptionLower, tokens) * 3;
    if (titleLower.includes(normalizedQuery)) score += 5;
    if (summaryLower.includes(normalizedQuery)) score += 3;
    const snippet = extractMatchingSnippet(
      [task.summary, task.description, task.title],
      tokens
    );
    hits.push({
      entityType: "task",
      ...task.scope ? { scope: task.scope } : {},
      featureId: parentFeature.id,
      featureTitle: parentFeature.title,
      project: parentFeature.project,
      taskId: task.id,
      taskTitle: task.title,
      ...task.release ? { release: task.release } : {},
      status: task.status,
      ...task.commitHash ? { commitHash: task.commitHash } : {},
      snippet,
      score,
      updatedAt: task.updatedAt
    });
  }
  hits.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
  return hits.slice(0, limit);
}

// src/sync-server/sqliteStore.ts
var ORDER_STEP = 1024;
var MIN_ORDER_GAP = 1e-4;
var EntityNotFoundError = class extends Error {
  entityType;
  entityId;
  constructor(entityType, entityId) {
    const label = entityType === "feature" ? "Feature" : entityType === "task" ? "Task" : "Run";
    super(`${label} not found: ${entityId}`);
    this.name = "EntityNotFoundError";
    this.entityType = entityType;
    this.entityId = entityId;
  }
};
function createEntityId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}
function normalizeRecordVersion(raw) {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : 1;
}
function normalizeDeletedAt(raw) {
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}
function normalizeOptionalActorField(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}
function parseJsonStringArray(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => typeof item === "string");
  } catch {
    return [];
  }
}
function assertExpectedVersion(entityType, entityId, actualVersion, expectedVersion) {
  if (expectedVersion !== void 0 && actualVersion !== expectedVersion) {
    throw new VersionConflictError(entityType, entityId, expectedVersion, actualVersion);
  }
}
function shouldReplaceMergedRecord(existing, incoming) {
  if (incoming.version !== existing.version) {
    return incoming.version > existing.version;
  }
  return incoming.updatedAt >= existing.updatedAt;
}
function normalizeSnapshotData(raw) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const features = (Array.isArray(raw.features) ? raw.features : []).filter((item) => Boolean(item && typeof item.id === "string")).map((item) => ({
    id: item.id,
    title: typeof item.title === "string" ? item.title : "\u672A\u547D\u540D\u6545\u4E8B\u7EBF",
    project: typeof item.project === "string" ? item.project.trim() : "",
    archived: Boolean(item.archived),
    spec: typeof item.spec === "string" ? item.spec : "",
    decisions: Array.isArray(item.decisions) ? item.decisions.filter((d) => typeof d === "string") : [],
    keyFiles: Array.isArray(item.keyFiles) ? item.keyFiles.filter((f) => typeof f === "string") : [],
    version: normalizeRecordVersion(item.version),
    deletedAt: normalizeDeletedAt(item.deletedAt),
    createdBy: normalizeOptionalActorField(item.createdBy),
    updatedBy: normalizeOptionalActorField(item.updatedBy),
    createdAt: typeof item.createdAt === "string" ? item.createdAt : now,
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : now
  }));
  const taskStatusSet = new Set(TASK_STATUSES);
  const assigneeSet = new Set(ASSIGNEE_KINDS);
  const runStatusSet = new Set(RUN_STATUSES);
  const tasks = (Array.isArray(raw.tasks) ? raw.tasks : []).filter(
    (item) => Boolean(item && typeof item.id === "string" && typeof item.featureId === "string")
  ).map((item, idx) => ({
    id: item.id,
    featureId: item.featureId,
    title: typeof item.title === "string" ? item.title : "\u672A\u547D\u540D\u4EFB\u52A1",
    description: typeof item.description === "string" ? item.description : "",
    status: taskStatusSet.has(item.status) ? item.status : "todo",
    assignee: assigneeSet.has(item.assignee) ? item.assignee : "agy",
    owner: normalizeOptionalActorField(item.owner),
    release: normalizeOptionalActorField(item.release),
    order: typeof item.order === "number" && Number.isFinite(item.order) ? item.order : (idx + 1) * ORDER_STEP,
    summary: typeof item.summary === "string" ? item.summary : "",
    commitHash: typeof item.commitHash === "string" ? item.commitHash : "",
    version: normalizeRecordVersion(item.version),
    deletedAt: normalizeDeletedAt(item.deletedAt),
    createdBy: normalizeOptionalActorField(item.createdBy),
    updatedBy: normalizeOptionalActorField(item.updatedBy),
    createdAt: typeof item.createdAt === "string" ? item.createdAt : now,
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : now
  }));
  const runs = (Array.isArray(raw.runs) ? raw.runs : []).filter(
    (item) => Boolean(
      item && typeof item.id === "string" && typeof item.taskId === "string" && typeof item.conversationId === "string"
    )
  ).map((item) => ({
    id: item.id,
    taskId: item.taskId,
    featureId: typeof item.featureId === "string" ? item.featureId : "",
    conversationId: item.conversationId,
    ...typeof item.conversationTitle === "string" && item.conversationTitle.trim() ? { conversationTitle: item.conversationTitle.trim() } : {},
    status: runStatusSet.has(item.status) ? item.status : "running",
    note: typeof item.note === "string" ? item.note : "",
    ownerId: normalizeOptionalActorField(item.ownerId),
    machineId: normalizeOptionalActorField(item.machineId),
    version: normalizeRecordVersion(item.version),
    deletedAt: normalizeDeletedAt(item.deletedAt),
    createdAt: typeof item.createdAt === "string" ? item.createdAt : now,
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : now
  }));
  return { features, tasks, runs };
}
function mapRowToFeatureRecord(row) {
  return {
    id: row.id,
    title: row.title,
    project: row.project,
    archived: row.archived !== 0,
    spec: row.spec,
    decisions: parseJsonStringArray(row.decisions),
    keyFiles: parseJsonStringArray(row.keyFiles),
    version: row.version,
    deletedAt: row.deletedAt ?? null,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}
function mapRowToTaskRecord(row) {
  return {
    id: row.id,
    featureId: row.featureId,
    title: row.title,
    description: row.description,
    status: row.status,
    assignee: row.assignee,
    owner: row.owner,
    release: typeof row.release === "string" ? row.release : "",
    order: row.order,
    summary: row.summary,
    commitHash: row.commitHash,
    version: row.version,
    deletedAt: row.deletedAt ?? null,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}
function mapRowToRunRecord(row) {
  const cleanTitle = row.conversationTitle?.trim();
  return {
    id: row.id,
    taskId: row.taskId,
    featureId: row.featureId,
    conversationId: row.conversationId,
    ...cleanTitle ? { conversationTitle: cleanTitle } : {},
    status: row.status,
    note: row.note,
    ownerId: row.ownerId,
    machineId: row.machineId,
    version: row.version,
    deletedAt: row.deletedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}
function initializeSqliteSchema(db) {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS features (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      project TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0,
      spec TEXT NOT NULL DEFAULT '',
      decisions TEXT NOT NULL DEFAULT '[]',
      keyFiles TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1,
      deletedAt TEXT,
      createdBy TEXT NOT NULL DEFAULT '',
      updatedBy TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      featureId TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo',
      assignee TEXT NOT NULL DEFAULT 'agy',
      owner TEXT NOT NULL DEFAULT '',
      release TEXT NOT NULL DEFAULT '',
      "order" REAL NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      commitHash TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      deletedAt TEXT,
      createdBy TEXT NOT NULL DEFAULT '',
      updatedBy TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      taskId TEXT NOT NULL,
      featureId TEXT NOT NULL,
      conversationId TEXT NOT NULL,
      conversationTitle TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      note TEXT NOT NULL DEFAULT '',
      ownerId TEXT NOT NULL DEFAULT '',
      machineId TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      deletedAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_features_project ON features(project);
    CREATE INDEX IF NOT EXISTS idx_features_updatedAt ON features(updatedAt);
    CREATE INDEX IF NOT EXISTS idx_features_deletedAt ON features(deletedAt);

    CREATE INDEX IF NOT EXISTS idx_tasks_featureId ON tasks(featureId);
    CREATE INDEX IF NOT EXISTS idx_tasks_updatedAt ON tasks(updatedAt);
    CREATE INDEX IF NOT EXISTS idx_tasks_deletedAt ON tasks(deletedAt);

    CREATE INDEX IF NOT EXISTS idx_runs_featureId ON runs(featureId);
    CREATE INDEX IF NOT EXISTS idx_runs_taskId ON runs(taskId);
    CREATE INDEX IF NOT EXISTS idx_runs_updatedAt ON runs(updatedAt);
    CREATE INDEX IF NOT EXISTS idx_runs_deletedAt ON runs(deletedAt);
  `);
  const taskColumns = db.prepare("PRAGMA table_info(tasks)").all();
  if (!taskColumns.some((col) => col.name === "release")) {
    db.exec("ALTER TABLE tasks ADD COLUMN release TEXT NOT NULL DEFAULT ''");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_release ON tasks(release);");
}
var SqliteBoardStore = class _SqliteBoardStore {
  db;
  ownsDatabase;
  actor;
  closed = false;
  constructor(dataDirOrDb, actor = resolveLocalActorContext()) {
    if (typeof dataDirOrDb === "string") {
      fs.mkdirSync(dataDirOrDb, { recursive: true });
      const dbPath = path.join(dataDirOrDb, "storyline-sync.sqlite");
      this.db = new DatabaseSync(dbPath);
      this.ownsDatabase = true;
      initializeSqliteSchema(this.db);
    } else {
      this.db = dataDirOrDb;
      this.ownsDatabase = false;
    }
    this.actor = { ...actor };
  }
  withActorContext(actor) {
    return new _SqliteBoardStore(this.db, actor);
  }
  getActorContext() {
    return { ...this.actor };
  }
  closeDatabase() {
    if (this.ownsDatabase && !this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
  runInTransaction(operation) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
      }
      throw err;
    }
  }
  selectActiveFeatureRow(featureId) {
    return this.db.prepare("SELECT * FROM features WHERE id = ? AND deletedAt IS NULL").get(featureId);
  }
  selectActiveTaskRow(taskId) {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ? AND deletedAt IS NULL").get(taskId);
  }
  selectActiveRunRow(runId) {
    return this.db.prepare("SELECT * FROM runs WHERE id = ? AND deletedAt IS NULL").get(runId);
  }
  computeTopColumnOrder(featureId, status) {
    const row = this.db.prepare(
      'SELECT MIN("order") AS minOrder FROM tasks WHERE featureId = ? AND status = ? AND deletedAt IS NULL'
    ).get(featureId, status);
    if (row?.minOrder === null || row?.minOrder === void 0) {
      return ORDER_STEP;
    }
    return row.minOrder - ORDER_STEP;
  }
  computeBottomColumnOrder(featureId, status, excludeTaskId) {
    const row = excludeTaskId ? this.db.prepare(
      'SELECT MAX("order") AS maxOrder FROM tasks WHERE featureId = ? AND status = ? AND deletedAt IS NULL AND id != ?'
    ).get(featureId, status, excludeTaskId) : this.db.prepare(
      'SELECT MAX("order") AS maxOrder FROM tasks WHERE featureId = ? AND status = ? AND deletedAt IS NULL'
    ).get(featureId, status);
    if (row?.maxOrder === null || row?.maxOrder === void 0) {
      return ORDER_STEP;
    }
    return row.maxOrder + ORDER_STEP;
  }
  upsertFeatureRecord(feature) {
    this.db.prepare(
      `INSERT INTO features (
          id, title, project, archived, spec, decisions, keyFiles,
          version, deletedAt, createdBy, updatedBy, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          project = excluded.project,
          archived = excluded.archived,
          spec = excluded.spec,
          decisions = excluded.decisions,
          keyFiles = excluded.keyFiles,
          version = excluded.version,
          deletedAt = excluded.deletedAt,
          createdBy = excluded.createdBy,
          updatedBy = excluded.updatedBy,
          createdAt = excluded.createdAt,
          updatedAt = excluded.updatedAt`
    ).run(
      feature.id,
      feature.title,
      feature.project,
      feature.archived ? 1 : 0,
      feature.spec,
      JSON.stringify(feature.decisions),
      JSON.stringify(feature.keyFiles),
      feature.version,
      feature.deletedAt,
      feature.createdBy,
      feature.updatedBy,
      feature.createdAt,
      feature.updatedAt
    );
  }
  upsertTaskRecord(task) {
    this.db.prepare(
      `INSERT INTO tasks (
          id, featureId, title, description, status, assignee, owner, release,
          "order", summary, commitHash, version, deletedAt, createdBy,
          updatedBy, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          featureId = excluded.featureId,
          title = excluded.title,
          description = excluded.description,
          status = excluded.status,
          assignee = excluded.assignee,
          owner = excluded.owner,
          release = excluded.release,
          "order" = excluded."order",
          summary = excluded.summary,
          commitHash = excluded.commitHash,
          version = excluded.version,
          deletedAt = excluded.deletedAt,
          createdBy = excluded.createdBy,
          updatedBy = excluded.updatedBy,
          createdAt = excluded.createdAt,
          updatedAt = excluded.updatedAt`
    ).run(
      task.id,
      task.featureId,
      task.title,
      task.description,
      task.status,
      task.assignee,
      task.owner,
      task.release,
      task.order,
      task.summary,
      task.commitHash,
      task.version,
      task.deletedAt,
      task.createdBy,
      task.updatedBy,
      task.createdAt,
      task.updatedAt
    );
  }
  upsertRunRecord(run) {
    this.db.prepare(
      `INSERT INTO runs (
          id, taskId, featureId, conversationId, conversationTitle,
          status, note, ownerId, machineId, version, deletedAt,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          taskId = excluded.taskId,
          featureId = excluded.featureId,
          conversationId = excluded.conversationId,
          conversationTitle = excluded.conversationTitle,
          status = excluded.status,
          note = excluded.note,
          ownerId = excluded.ownerId,
          machineId = excluded.machineId,
          version = excluded.version,
          deletedAt = excluded.deletedAt,
          createdAt = excluded.createdAt,
          updatedAt = excluded.updatedAt`
    ).run(
      run.id,
      run.taskId,
      run.featureId,
      run.conversationId,
      run.conversationTitle ?? null,
      run.status,
      run.note,
      run.ownerId,
      run.machineId,
      run.version,
      run.deletedAt,
      run.createdAt,
      run.updatedAt
    );
  }
  async getBoardSnapshot(query) {
    const includeDeleted = query?.includeDeleted === true;
    const featureIdFilter = query?.featureId?.trim() || "";
    const projectFilter = query?.project?.trim() || "";
    const updatedSince = query?.updatedSince?.trim() || "";
    const featureClauses = [];
    const featureParams = [];
    if (!includeDeleted) featureClauses.push("deletedAt IS NULL");
    if (featureIdFilter) {
      featureClauses.push("id = ?");
      featureParams.push(featureIdFilter);
    }
    if (projectFilter) {
      featureClauses.push("project = ?");
      featureParams.push(projectFilter);
    }
    const featureWhere = featureClauses.length > 0 ? `WHERE ${featureClauses.join(" AND ")}` : "";
    const matchedFeatureRows = this.db.prepare(`SELECT * FROM features ${featureWhere} ORDER BY createdAt DESC, rowid DESC`).all(...featureParams);
    let features = matchedFeatureRows.map(mapRowToFeatureRecord);
    const hasFeatureScopeFilter = Boolean(featureIdFilter || projectFilter);
    const allowedFeatureIds = hasFeatureScopeFilter ? new Set(features.map((feature) => feature.id)) : null;
    const taskClauses = [];
    const taskParams = [];
    if (!includeDeleted) taskClauses.push("deletedAt IS NULL");
    if (updatedSince) {
      taskClauses.push("updatedAt > ?");
      taskParams.push(updatedSince);
    }
    const taskWhere = taskClauses.length > 0 ? `WHERE ${taskClauses.join(" AND ")}` : "";
    let tasks = this.db.prepare(`SELECT * FROM tasks ${taskWhere} ORDER BY createdAt DESC, rowid DESC`).all(...taskParams).map(mapRowToTaskRecord);
    const runClauses = [];
    const runParams = [];
    if (!includeDeleted) runClauses.push("deletedAt IS NULL");
    if (updatedSince) {
      runClauses.push("updatedAt > ?");
      runParams.push(updatedSince);
    }
    const runWhere = runClauses.length > 0 ? `WHERE ${runClauses.join(" AND ")}` : "";
    let runs = this.db.prepare(`SELECT * FROM runs ${runWhere} ORDER BY createdAt DESC, rowid DESC`).all(...runParams).map(mapRowToRunRecord);
    if (allowedFeatureIds) {
      tasks = tasks.filter((task) => allowedFeatureIds.has(task.featureId));
      runs = runs.filter((run) => allowedFeatureIds.has(run.featureId));
    }
    if (updatedSince) {
      features = features.filter((feature) => feature.updatedAt > updatedSince);
    }
    return { features, tasks, runs };
  }
  async createFeatureRecord(input) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const feature = {
      id: createEntityId("feat"),
      title: input.title.trim(),
      project: (input.project ?? "").trim(),
      archived: Boolean(input.archived),
      spec: (input.spec ?? "").trim(),
      decisions: (input.decisions ?? []).map((item) => item.trim()).filter(Boolean),
      keyFiles: (input.keyFiles ?? []).map((item) => item.trim()).filter(Boolean),
      version: 1,
      deletedAt: null,
      createdBy: this.actor.userId,
      updatedBy: this.actor.userId,
      createdAt: now,
      updatedAt: now
    };
    this.upsertFeatureRecord(feature);
    return structuredClone(feature);
  }
  async updateFeatureRecord(input) {
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveFeatureRow(input.featureId);
      if (!existingRow) {
        throw new EntityNotFoundError("feature", input.featureId);
      }
      const target = mapRowToFeatureRecord(existingRow);
      assertExpectedVersion("feature", target.id, target.version, input.expectedVersion);
      if (input.title !== void 0) target.title = input.title.trim();
      if (input.project !== void 0) target.project = input.project.trim();
      if (input.archived !== void 0) target.archived = Boolean(input.archived);
      if (input.spec !== void 0) target.spec = input.spec.trim();
      if (input.decisions !== void 0) {
        target.decisions = input.decisions.map((item) => item.trim()).filter(Boolean);
      }
      if (input.keyFiles !== void 0) {
        target.keyFiles = input.keyFiles.map((item) => item.trim()).filter(Boolean);
      }
      target.version += 1;
      target.updatedBy = this.actor.userId;
      target.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      this.upsertFeatureRecord(target);
      return structuredClone(target);
    });
  }
  async deleteFeatureRecord(featureId) {
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveFeatureRow(featureId);
      if (!existingRow) {
        return {
          deleted: false,
          deletedFeatureId: featureId,
          deletedTaskIds: [],
          deletedRunIds: []
        };
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      this.db.prepare(
        "UPDATE features SET deletedAt = ?, updatedAt = ?, updatedBy = ?, version = version + 1 WHERE id = ? AND deletedAt IS NULL"
      ).run(now, now, this.actor.userId, featureId);
      const taskRows = this.db.prepare("SELECT id FROM tasks WHERE featureId = ? AND deletedAt IS NULL").all(featureId);
      const deletedTaskIds = taskRows.map((row) => row.id);
      if (deletedTaskIds.length > 0) {
        this.db.prepare(
          "UPDATE tasks SET deletedAt = ?, updatedAt = ?, updatedBy = ?, version = version + 1 WHERE featureId = ? AND deletedAt IS NULL"
        ).run(now, now, this.actor.userId, featureId);
      }
      const runRows = this.db.prepare("SELECT id FROM runs WHERE featureId = ? AND deletedAt IS NULL").all(featureId);
      const deletedRunIds = runRows.map((row) => row.id);
      if (deletedRunIds.length > 0) {
        this.db.prepare(
          "UPDATE runs SET deletedAt = ?, updatedAt = ?, version = version + 1 WHERE featureId = ? AND deletedAt IS NULL"
        ).run(now, now, featureId);
      }
      return {
        deleted: true,
        deletedFeatureId: featureId,
        deletedTaskIds,
        deletedRunIds
      };
    });
  }
  async createTaskRecord(input) {
    return this.runInTransaction(() => {
      const parentRow = this.selectActiveFeatureRow(input.featureId);
      if (!parentRow) {
        throw new EntityNotFoundError("feature", input.featureId);
      }
      const status = input.status ?? "todo";
      const order = this.computeTopColumnOrder(input.featureId, status);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const task = {
        id: createEntityId("task"),
        featureId: input.featureId,
        title: input.title.trim(),
        description: (input.description ?? "").trim(),
        status,
        assignee: input.assignee ?? "agy",
        owner: (input.owner ?? "").trim(),
        release: (input.release ?? "").trim(),
        order,
        summary: "",
        commitHash: "",
        version: 1,
        deletedAt: null,
        createdBy: this.actor.userId,
        updatedBy: this.actor.userId,
        createdAt: now,
        updatedAt: now
      };
      this.upsertTaskRecord(task);
      const parent = mapRowToFeatureRecord(parentRow);
      parent.version += 1;
      parent.updatedAt = now;
      parent.updatedBy = this.actor.userId;
      this.upsertFeatureRecord(parent);
      return { task: structuredClone(task), feature: structuredClone(parent) };
    });
  }
  async updateTaskRecord(input) {
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveTaskRow(input.taskId);
      if (!existingRow) {
        throw new EntityNotFoundError("task", input.taskId);
      }
      const task = mapRowToTaskRecord(existingRow);
      assertExpectedVersion("task", task.id, task.version, input.expectedVersion);
      const prevStatus = task.status;
      if (input.title !== void 0) task.title = input.title.trim();
      if (input.description !== void 0) task.description = input.description.trim();
      if (input.status !== void 0) task.status = input.status;
      if (input.assignee !== void 0) task.assignee = input.assignee;
      if (input.owner !== void 0) task.owner = input.owner.trim();
      if (input.release !== void 0) task.release = input.release.trim();
      if (input.summary !== void 0) task.summary = input.summary.trim();
      if (input.commitHash !== void 0) task.commitHash = input.commitHash.trim();
      if (prevStatus !== task.status) {
        task.order = this.computeBottomColumnOrder(task.featureId, task.status, task.id);
      }
      task.version += 1;
      task.updatedBy = this.actor.userId;
      task.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      this.upsertTaskRecord(task);
      return structuredClone(task);
    });
  }
  async reorderTaskRecord(input) {
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveTaskRow(input.taskId);
      if (!existingRow) {
        throw new EntityNotFoundError("task", input.taskId);
      }
      const task = mapRowToTaskRecord(existingRow);
      assertExpectedVersion("task", task.id, task.version, input.expectedVersion);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      task.status = input.status;
      const siblingRows = this.db.prepare(
        'SELECT * FROM tasks WHERE featureId = ? AND status = ? AND deletedAt IS NULL AND id != ? ORDER BY "order" ASC, updatedAt DESC'
      ).all(task.featureId, input.status, task.id);
      const siblings = siblingRows.map(mapRowToTaskRecord);
      const targetIndex = input.beforeTaskId ? siblings.findIndex((t) => t.id === input.beforeTaskId) : -1;
      const insertAt = targetIndex >= 0 ? targetIndex : siblings.length;
      const prevTask = insertAt > 0 ? siblings[insertAt - 1] : null;
      const nextTask = insertAt < siblings.length ? siblings[insertAt] : null;
      const reindexedTasks = [];
      if (!prevTask && !nextTask) {
        task.order = ORDER_STEP;
      } else if (!prevTask && nextTask) {
        task.order = nextTask.order - ORDER_STEP;
      } else if (prevTask && !nextTask) {
        task.order = prevTask.order + ORDER_STEP;
      } else if (prevTask && nextTask) {
        if (nextTask.order - prevTask.order < MIN_ORDER_GAP) {
          siblings.splice(insertAt, 0, task);
          siblings.forEach((item, index) => {
            const nextOrder = (index + 1) * ORDER_STEP;
            if (item.id === task.id) {
              item.order = nextOrder;
            } else if (item.order !== nextOrder) {
              item.order = nextOrder;
              item.version += 1;
              item.updatedAt = now;
              item.updatedBy = this.actor.userId;
              this.upsertTaskRecord(item);
              reindexedTasks.push(structuredClone(item));
            }
          });
        } else {
          task.order = (prevTask.order + nextTask.order) / 2;
        }
      }
      task.version += 1;
      task.updatedAt = now;
      task.updatedBy = this.actor.userId;
      this.upsertTaskRecord(task);
      return { task: structuredClone(task), reindexedTasks };
    });
  }
  async deleteTaskRecord(taskId) {
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveTaskRow(taskId);
      if (!existingRow) {
        return {
          deleted: false,
          deletedTaskId: taskId,
          deletedRunIds: []
        };
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      this.db.prepare(
        "UPDATE tasks SET deletedAt = ?, updatedAt = ?, updatedBy = ?, version = version + 1 WHERE id = ? AND deletedAt IS NULL"
      ).run(now, now, this.actor.userId, taskId);
      const runRows = this.db.prepare("SELECT id FROM runs WHERE taskId = ? AND deletedAt IS NULL").all(taskId);
      const deletedRunIds = runRows.map((row) => row.id);
      if (deletedRunIds.length > 0) {
        this.db.prepare(
          "UPDATE runs SET deletedAt = ?, updatedAt = ?, version = version + 1 WHERE taskId = ? AND deletedAt IS NULL"
        ).run(now, now, taskId);
      }
      return {
        deleted: true,
        deletedTaskId: taskId,
        deletedRunIds
      };
    });
  }
  async recordIterationSummary(input) {
    return this.runInTransaction(() => {
      const taskRow = this.selectActiveTaskRow(input.taskId);
      if (!taskRow) {
        throw new EntityNotFoundError("task", input.taskId);
      }
      const task = mapRowToTaskRecord(taskRow);
      assertExpectedVersion("task", task.id, task.version, input.expectedVersion);
      const featureRow = this.selectActiveFeatureRow(task.featureId);
      if (!featureRow) {
        throw new EntityNotFoundError("feature", task.featureId);
      }
      const feature = mapRowToFeatureRecord(featureRow);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const prevStatus = task.status;
      task.summary = input.summary.trim();
      if (input.commitHash !== void 0) task.commitHash = input.commitHash.trim();
      task.status = input.nextStatus ?? "in_review";
      if (prevStatus !== task.status) {
        task.order = this.computeBottomColumnOrder(task.featureId, task.status, task.id);
      }
      task.version += 1;
      task.updatedBy = this.actor.userId;
      task.updatedAt = now;
      this.upsertTaskRecord(task);
      if (input.newDecisions && input.newDecisions.length > 0) {
        const existing = new Set(feature.decisions);
        for (const item of input.newDecisions) {
          const clean = item.trim();
          if (clean && !existing.has(clean)) {
            feature.decisions.push(clean);
            existing.add(clean);
          }
        }
      }
      if (input.newKeyFiles && input.newKeyFiles.length > 0) {
        const existing = new Set(feature.keyFiles);
        for (const item of input.newKeyFiles) {
          const clean = item.trim();
          if (clean && !existing.has(clean)) {
            feature.keyFiles.push(clean);
            existing.add(clean);
          }
        }
      }
      const runningRows = this.db.prepare(
        "SELECT * FROM runs WHERE taskId = ? AND status = ? AND deletedAt IS NULL"
      ).all(task.id, "running");
      const updatedRuns = [];
      for (const row of runningRows) {
        const run = mapRowToRunRecord(row);
        run.status = "completed";
        run.version += 1;
        run.updatedAt = now;
        this.upsertRunRecord(run);
        updatedRuns.push(structuredClone(run));
      }
      feature.version += 1;
      feature.updatedBy = this.actor.userId;
      feature.updatedAt = now;
      this.upsertFeatureRecord(feature);
      return {
        task: structuredClone(task),
        feature: structuredClone(feature),
        updatedRuns
      };
    });
  }
  async linkConversationRun(input) {
    return this.runInTransaction(() => {
      const taskRow = this.selectActiveTaskRow(input.taskId);
      if (!taskRow) {
        throw new EntityNotFoundError("task", input.taskId);
      }
      const task = mapRowToTaskRecord(taskRow);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const cleanTitle = input.conversationTitle?.trim();
      const run = {
        id: createEntityId("run"),
        taskId: task.id,
        featureId: task.featureId,
        conversationId: input.conversationId.trim(),
        ...cleanTitle ? { conversationTitle: cleanTitle } : {},
        status: input.status ?? "running",
        note: (input.note ?? "").trim(),
        ownerId: this.actor.userId,
        machineId: this.actor.machineId,
        version: 1,
        deletedAt: null,
        createdAt: now,
        updatedAt: now
      };
      this.upsertRunRecord(run);
      if (task.status === "backlog" || task.status === "todo") {
        task.status = "in_progress";
        task.order = this.computeBottomColumnOrder(task.featureId, task.status, task.id);
        task.version += 1;
        task.updatedBy = this.actor.userId;
        task.updatedAt = now;
        this.upsertTaskRecord(task);
      }
      return { run: structuredClone(run), task: structuredClone(task) };
    });
  }
  async updateRunRecord(input) {
    return this.runInTransaction(() => {
      const runRow = this.selectActiveRunRow(input.runId);
      if (!runRow) {
        throw new EntityNotFoundError("run", input.runId);
      }
      const run = mapRowToRunRecord(runRow);
      assertExpectedVersion("run", run.id, run.version, input.expectedVersion);
      if (input.status !== void 0) run.status = input.status;
      if (input.note !== void 0) run.note = input.note.trim();
      run.version += 1;
      run.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      this.upsertRunRecord(run);
      return structuredClone(run);
    });
  }
  async deleteRunRecord(runId) {
    return this.runInTransaction(() => {
      const runRow = this.selectActiveRunRow(runId);
      if (!runRow) {
        return { deleted: false, deletedRunId: runId };
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      this.db.prepare(
        "UPDATE runs SET deletedAt = ?, updatedAt = ?, version = version + 1 WHERE id = ? AND deletedAt IS NULL"
      ).run(now, now, runId);
      return { deleted: true, deletedRunId: runId };
    });
  }
  async exportBoardBackup() {
    const snap = await this.getBoardSnapshot();
    return {
      version: 1,
      exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
      ...snap
    };
  }
  async importBoardBackup(payload, mode = "merge") {
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid backup payload: expected JSON object");
    }
    const incoming = normalizeSnapshotData(payload);
    this.runInTransaction(() => {
      if (mode === "replace") {
        this.db.exec("DELETE FROM runs; DELETE FROM tasks; DELETE FROM features;");
        for (const feature of incoming.features) {
          this.upsertFeatureRecord(feature);
        }
        for (const task of incoming.tasks) {
          this.upsertTaskRecord(task);
        }
        for (const run of incoming.runs) {
          this.upsertRunRecord(run);
        }
        return;
      }
      const selectFeatureVersionStmt = this.db.prepare(
        "SELECT version, updatedAt FROM features WHERE id = ?"
      );
      for (const feature of incoming.features) {
        const existing = selectFeatureVersionStmt.get(feature.id);
        if (!existing || shouldReplaceMergedRecord(existing, feature)) {
          this.upsertFeatureRecord(feature);
        }
      }
      const selectTaskVersionStmt = this.db.prepare(
        "SELECT version, updatedAt FROM tasks WHERE id = ?"
      );
      for (const task of incoming.tasks) {
        const existing = selectTaskVersionStmt.get(task.id);
        if (!existing || shouldReplaceMergedRecord(existing, task)) {
          this.upsertTaskRecord(task);
        }
      }
      const selectRunVersionStmt = this.db.prepare(
        "SELECT version, updatedAt FROM runs WHERE id = ?"
      );
      for (const run of incoming.runs) {
        const existing = selectRunVersionStmt.get(run.id);
        if (!existing || shouldReplaceMergedRecord(existing, run)) {
          this.upsertRunRecord(run);
        }
      }
    });
    return {
      featuresCount: incoming.features.length,
      tasksCount: incoming.tasks.length,
      runsCount: incoming.runs.length,
      snapshot: await this.getBoardSnapshot()
    };
  }
  async buildFeatureContextPack(featureId, focusTaskId, maxDoneTasks = 5, mode = "full") {
    const featureRow = this.selectActiveFeatureRow(featureId);
    if (!featureRow) {
      throw new EntityNotFoundError("feature", featureId);
    }
    const feature = mapRowToFeatureRecord(featureRow);
    const taskRows = this.db.prepare("SELECT * FROM tasks WHERE featureId = ? AND deletedAt IS NULL").all(featureId);
    const allTasks = taskRows.map(mapRowToTaskRecord);
    const runRows = this.db.prepare(
      "SELECT * FROM runs WHERE featureId = ? AND deletedAt IS NULL ORDER BY createdAt DESC, rowid DESC"
    ).all(featureId);
    const runs = runRows.map(mapRowToRunRecord);
    return formatFeatureContextPack({
      feature,
      tasks: allTasks,
      runs,
      focusTaskId,
      maxDoneTasks,
      mode
    });
  }
  async getTaskDetail(taskId) {
    const taskRow = this.selectActiveTaskRow(taskId);
    if (!taskRow) {
      throw new EntityNotFoundError("task", taskId);
    }
    const task = mapRowToTaskRecord(taskRow);
    const featureRow = this.selectActiveFeatureRow(task.featureId);
    if (!featureRow) {
      throw new EntityNotFoundError("feature", task.featureId);
    }
    const feature = mapRowToFeatureRecord(featureRow);
    const runRows = this.db.prepare(
      "SELECT * FROM runs WHERE taskId = ? AND deletedAt IS NULL ORDER BY createdAt DESC, rowid DESC"
    ).all(task.id);
    const runs = runRows.map(mapRowToRunRecord);
    return { task, feature, runs };
  }
  async searchStoryline(filter) {
    const snapshot = await this.getBoardSnapshot({
      project: filter.project
    });
    return searchBoardSnapshot(snapshot, filter);
  }
};

// src/sync-server/index.ts
var SERVICE_NAME = "storyline-sync-server";
var SERVICE_VERSION = "1.0.0";
var DEFAULT_PORT = 8787;
var DEFAULT_HOST = "0.0.0.0";
var DEFAULT_DATA_DIR = "./sync-data";
var MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024;
var SSE_HEARTBEAT_INTERVAL_MS = 25e3;
var TASK_STATUS_SET = new Set(TASK_STATUSES);
var ASSIGNEE_KIND_SET = new Set(ASSIGNEE_KINDS);
var RUN_STATUS_SET = new Set(RUN_STATUSES);
var BadRequestError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "BadRequestError";
  }
};
var UnauthorizedError = class extends Error {
  constructor(message = "Unauthorized") {
    super(message);
    this.name = "UnauthorizedError";
  }
};
var RouteNotFoundError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "RouteNotFoundError";
  }
};
function readCliOptionValue(argv, optionPrefix) {
  for (const arg of argv) {
    if (arg.startsWith(optionPrefix)) {
      return arg.slice(optionPrefix.length);
    }
  }
  return void 0;
}
function resolveSyncServerConfig(argv = process.argv.slice(2), env = process.env) {
  const rawPort = readCliOptionValue(argv, "--port=") ?? env.STORYLINE_SYNC_PORT;
  const parsedPort = rawPort !== void 0 && rawPort.trim() !== "" ? Number(rawPort) : DEFAULT_PORT;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`Invalid port value: ${String(rawPort)}`);
  }
  const host = (readCliOptionValue(argv, "--host=") ?? env.STORYLINE_SYNC_HOST ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  const rawDataDir = (readCliOptionValue(argv, "--data-dir=") ?? env.STORYLINE_SYNC_DATA_DIR ?? DEFAULT_DATA_DIR).trim() || DEFAULT_DATA_DIR;
  const dataDir = path2.resolve(rawDataDir);
  const token = (readCliOptionValue(argv, "--token=") ?? env.STORYLINE_SYNC_TOKEN ?? "").trim();
  return {
    port: parsedPort,
    host,
    dataDir,
    token
  };
}
function decodeHeaderValueSafely(rawHeader) {
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    return decodeURIComponent(trimmed).trim();
  } catch {
    return trimmed;
  }
}
function extractRequestActorContext(req) {
  const userId = decodeHeaderValueSafely(req.headers["x-storyline-user-id"]) || "anonymous";
  const displayName = decodeHeaderValueSafely(req.headers["x-storyline-user-name"]) || userId;
  const machineId = decodeHeaderValueSafely(req.headers["x-storyline-machine-id"]) || "unknown";
  return { userId, displayName, machineId };
}
function compareSecretTokenSafely(provided, expectedToken) {
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto2.timingSafeEqual(providedBuf, expectedBuf);
}
function verifyBearerToken(req, expectedToken) {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string") return false;
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();
  return compareSecretTokenSafely(provided, expectedToken);
}
function verifyQueryToken(requestUrl, expectedToken) {
  if (!expectedToken) return true;
  const provided = requestUrl.searchParams.get("token")?.trim();
  if (!provided) return false;
  return compareSecretTokenSafely(provided, expectedToken);
}
function applyCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Storyline-User-Id, X-Storyline-User-Name, X-Storyline-Machine-Id"
  );
  res.setHeader("Access-Control-Max-Age", "600");
}
function resolveWebAppHtmlPath(env = process.env) {
  const envPath = env.STORYLINE_WEB_APP_HTML?.trim();
  if (envPath) {
    return path2.resolve(envPath);
  }
  return path2.resolve(path2.dirname(fileURLToPath(import.meta.url)), "app.html");
}
function buildMissingWebAppHtml(expectedPath) {
  const escapedPath = expectedPath.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    "  <title>Storyline Web UI Not Built</title>",
    "  <style>",
    "    body { font-family: system-ui, -apple-system, sans-serif; margin: 48px auto; max-width: 640px; padding: 0 20px; color: #1f2937; line-height: 1.6; }",
    "    code, pre { background: #f3f4f6; border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }",
    "    code { padding: 2px 6px; }",
    "    pre { padding: 12px 16px; overflow-x: auto; }",
    "  </style>",
    "</head>",
    "<body>",
    "  <h1>Storyline Web UI bundle not found</h1>",
    "  <p>The Sync Server could not locate <code>app.html</code> at:</p>",
    `  <pre>${escapedPath}</pre>`,
    "  <p>Run the following command in the <code>plugins/storyline</code> directory to build the Web UI bundle, then reload this page:</p>",
    "  <pre>npm run build</pre>",
    "</body>",
    "</html>"
  ].join("\n");
}
function writeHtmlResponse(res, statusCode, htmlContent) {
  const body = typeof htmlContent === "string" ? Buffer.from(htmlContent, "utf8") : htmlContent;
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "Content-Length": body.length
  });
  res.end(body);
}
async function serveWebAppHtml(res) {
  const htmlPath = resolveWebAppHtmlPath();
  try {
    const htmlBuffer = await fs2.readFile(htmlPath);
    writeHtmlResponse(res, 200, htmlBuffer);
  } catch (err) {
    const nodeErr = err;
    if (nodeErr?.code === "ENOENT") {
      writeHtmlResponse(res, 404, buildMissingWebAppHtml(htmlPath));
      return;
    }
    throw err;
  }
}
function readOptionalNonNegativeIntQueryParam(searchParams, paramName, defaultValue) {
  const raw = searchParams.get(paramName);
  if (raw === null || raw.trim() === "") return defaultValue;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new BadRequestError(`Query parameter "${paramName}" must be a non-negative integer`);
  }
  return parsed;
}
function formatBrowserAccessUrl(host, port) {
  const browserHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${browserHost}:${port}/`;
}
function writeJsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8")
  });
  res.end(body);
}
function writeErrorResponse(res, err) {
  if (err instanceof VersionConflictError) {
    writeJsonResponse(res, 409, {
      error: {
        code: "VERSION_CONFLICT",
        message: err.message,
        entityType: err.entityType,
        entityId: err.entityId,
        expectedVersion: err.expectedVersion,
        actualVersion: err.actualVersion
      }
    });
    return;
  }
  if (err instanceof UnauthorizedError) {
    writeJsonResponse(res, 401, {
      error: {
        code: "UNAUTHORIZED",
        message: err.message
      }
    });
    return;
  }
  if (err instanceof EntityNotFoundError || err instanceof RouteNotFoundError) {
    writeJsonResponse(res, 404, {
      error: {
        code: "NOT_FOUND",
        message: err.message
      }
    });
    return;
  }
  if (err instanceof BadRequestError) {
    writeJsonResponse(res, 400, {
      error: {
        code: "BAD_REQUEST",
        message: err.message
      }
    });
    return;
  }
  const message = err instanceof Error ? err.message : "Internal server error";
  writeJsonResponse(res, 500, {
    error: {
      code: "INTERNAL_ERROR",
      message
    }
  });
}
async function readJsonRequestBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buffer.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new BadRequestError("Request body exceeds maximum allowed size");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  const rawText = Buffer.concat(chunks).toString("utf8").trim();
  if (!rawText) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new BadRequestError("Invalid JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadRequestError("Request body must be a JSON object");
  }
  return parsed;
}
function readRequiredStringField(body, fieldName) {
  const value = body[fieldName];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BadRequestError(`Field "${fieldName}" must be a non-empty string`);
  }
  return value;
}
function readOptionalStringField(body, fieldName) {
  const value = body[fieldName];
  if (value === void 0) return void 0;
  if (typeof value !== "string") {
    throw new BadRequestError(`Field "${fieldName}" must be a string`);
  }
  return value;
}
function readOptionalBooleanField(body, fieldName) {
  const value = body[fieldName];
  if (value === void 0) return void 0;
  if (typeof value !== "boolean") {
    throw new BadRequestError(`Field "${fieldName}" must be a boolean`);
  }
  return value;
}
function readOptionalStringArrayField(body, fieldName) {
  const value = body[fieldName];
  if (value === void 0) return void 0;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new BadRequestError(`Field "${fieldName}" must be an array of strings`);
  }
  return value;
}
function readOptionalExpectedVersionField(body) {
  const value = body.expectedVersion;
  if (value === void 0) return void 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new BadRequestError('Field "expectedVersion" must be a positive integer');
  }
  return value;
}
function readOptionalTaskStatusField(body, fieldName) {
  const value = body[fieldName];
  if (value === void 0) return void 0;
  if (typeof value !== "string" || !TASK_STATUS_SET.has(value)) {
    throw new BadRequestError(`Field "${fieldName}" has invalid task status`);
  }
  return value;
}
function readRequiredTaskStatusField(body, fieldName) {
  const value = readOptionalTaskStatusField(body, fieldName);
  if (!value) {
    throw new BadRequestError(`Field "${fieldName}" is required`);
  }
  return value;
}
function readOptionalAssigneeField(body) {
  const value = body.assignee;
  if (value === void 0) return void 0;
  if (typeof value !== "string" || !ASSIGNEE_KIND_SET.has(value)) {
    throw new BadRequestError('Field "assignee" has invalid value');
  }
  return value;
}
function readOptionalRunStatusField(body) {
  const value = body.status;
  if (value === void 0) return void 0;
  if (typeof value !== "string" || !RUN_STATUS_SET.has(value)) {
    throw new BadRequestError('Field "status" has invalid run status');
  }
  return value;
}
function decodePathParamSafely(rawSegment) {
  try {
    return decodeURIComponent(rawSegment);
  } catch {
    throw new BadRequestError(`Malformed path parameter: ${rawSegment}`);
  }
}
function createSyncHttpServer(config) {
  const store = new SqliteBoardStore(config.dataDir);
  const sseClients = /* @__PURE__ */ new Set();
  const broadcastChangeEvent = (event) => {
    const serialized = `event: change
data: ${JSON.stringify(event)}

`;
    for (const client of sseClients) {
      try {
        client.write(serialized);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(": heartbeat\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();
  const handleApiRequest = async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = requestUrl.pathname;
    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      await serveWebAppHtml(res);
      return;
    }
    if (pathname.startsWith("/api/v1/")) {
      applyCorsHeaders(res);
      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
    } else if (method === "OPTIONS") {
      applyCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === "GET" && pathname === "/api/v1/health") {
      writeJsonResponse(res, 200, {
        ok: true,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        authRequired: Boolean(config.token),
        serverTime: (/* @__PURE__ */ new Date()).toISOString()
      });
      return;
    }
    if (!pathname.startsWith("/api/v1/")) {
      throw new RouteNotFoundError(`Route not found: ${method} ${pathname}`);
    }
    const isSseEventsRoute = method === "GET" && pathname === "/api/v1/events";
    const isAuthorized = isSseEventsRoute ? verifyBearerToken(req, config.token) || verifyQueryToken(requestUrl, config.token) : verifyBearerToken(req, config.token);
    if (config.token && !isAuthorized) {
      throw new UnauthorizedError("Missing or invalid bearer token");
    }
    if (method === "GET" && pathname === "/api/v1/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }
    const actor = extractRequestActorContext(req);
    const scopedStore = store.withActorContext(actor);
    if (method === "GET" && pathname === "/api/v1/snapshot") {
      const project = requestUrl.searchParams.get("project") ?? void 0;
      const featureId = requestUrl.searchParams.get("featureId") ?? void 0;
      const updatedSince = requestUrl.searchParams.get("updatedSince") ?? void 0;
      const rawIncludeDeleted = requestUrl.searchParams.get("includeDeleted");
      const includeDeleted = rawIncludeDeleted === "true" || rawIncludeDeleted === "1";
      const snapshot = await scopedStore.getBoardSnapshot({
        project,
        featureId,
        updatedSince,
        includeDeleted
      });
      writeJsonResponse(res, 200, snapshot);
      return;
    }
    if (method === "GET" && pathname === "/api/v1/search") {
      const query = (requestUrl.searchParams.get("q") ?? "").trim();
      const project = requestUrl.searchParams.get("project")?.trim() || void 0;
      const release = requestUrl.searchParams.get("release")?.trim() || void 0;
      const rawLimit = readOptionalNonNegativeIntQueryParam(requestUrl.searchParams, "limit", 15);
      const hits = await scopedStore.searchStoryline({
        query,
        project,
        release,
        limit: rawLimit > 0 ? rawLimit : 15
      });
      writeJsonResponse(res, 200, { query, hits });
      return;
    }
    if (method === "POST" && pathname === "/api/v1/features") {
      const body = await readJsonRequestBody(req);
      const feature = await scopedStore.createFeatureRecord({
        title: readRequiredStringField(body, "title"),
        project: readOptionalStringField(body, "project"),
        archived: readOptionalBooleanField(body, "archived"),
        spec: readOptionalStringField(body, "spec"),
        decisions: readOptionalStringArrayField(body, "decisions"),
        keyFiles: readOptionalStringArrayField(body, "keyFiles")
      });
      broadcastChangeEvent({
        type: "created",
        entityType: "feature",
        entityId: feature.id,
        actorId: actor.userId,
        timestamp: feature.updatedAt
      });
      writeJsonResponse(res, 201, { feature });
      return;
    }
    const featureContextPackMatch = pathname.match(/^\/api\/v1\/features\/([^/]+)\/context-pack$/);
    if (featureContextPackMatch && method === "GET") {
      const featureId = decodePathParamSafely(featureContextPackMatch[1]);
      const focusTaskId = requestUrl.searchParams.get("focusTaskId")?.trim() || void 0;
      const maxDoneTasks = readOptionalNonNegativeIntQueryParam(
        requestUrl.searchParams,
        "maxDoneTasks",
        5
      );
      const rawMode = requestUrl.searchParams.get("mode")?.trim();
      let mode = "full";
      if (rawMode !== void 0 && rawMode !== "") {
        if (rawMode !== "full" && rawMode !== "index") {
          throw new BadRequestError('Query parameter "mode" must be "full" or "index"');
        }
        mode = rawMode;
      }
      const markdown = await scopedStore.buildFeatureContextPack(
        featureId,
        focusTaskId,
        maxDoneTasks,
        mode
      );
      writeJsonResponse(res, 200, { featureId, mode, markdown });
      return;
    }
    const featureMatch = pathname.match(/^\/api\/v1\/features\/([^/]+)$/);
    if (featureMatch) {
      const featureId = decodePathParamSafely(featureMatch[1]);
      if (method === "PATCH") {
        const body = await readJsonRequestBody(req);
        const feature = await scopedStore.updateFeatureRecord({
          featureId,
          title: readOptionalStringField(body, "title"),
          project: readOptionalStringField(body, "project"),
          archived: readOptionalBooleanField(body, "archived"),
          spec: readOptionalStringField(body, "spec"),
          decisions: readOptionalStringArrayField(body, "decisions"),
          keyFiles: readOptionalStringArrayField(body, "keyFiles"),
          expectedVersion: readOptionalExpectedVersionField(body)
        });
        broadcastChangeEvent({
          type: "updated",
          entityType: "feature",
          entityId: feature.id,
          actorId: actor.userId,
          timestamp: feature.updatedAt
        });
        writeJsonResponse(res, 200, { feature });
        return;
      }
      if (method === "DELETE") {
        const result = await scopedStore.deleteFeatureRecord(featureId);
        if (result.deleted) {
          broadcastChangeEvent({
            type: "deleted",
            entityType: "feature",
            entityId: featureId,
            actorId: actor.userId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString()
          });
        }
        writeJsonResponse(res, 200, result);
        return;
      }
    }
    if (method === "POST" && pathname === "/api/v1/tasks") {
      const body = await readJsonRequestBody(req);
      const result = await scopedStore.createTaskRecord({
        featureId: readRequiredStringField(body, "featureId"),
        title: readRequiredStringField(body, "title"),
        description: readOptionalStringField(body, "description"),
        status: readOptionalTaskStatusField(body, "status"),
        assignee: readOptionalAssigneeField(body),
        owner: readOptionalStringField(body, "owner"),
        release: readOptionalStringField(body, "release")
      });
      broadcastChangeEvent({
        type: "created",
        entityType: "task",
        entityId: result.task.id,
        actorId: actor.userId,
        timestamp: result.task.updatedAt
      });
      writeJsonResponse(res, 201, result);
      return;
    }
    const taskReorderMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/reorder$/);
    if (taskReorderMatch && method === "POST") {
      const taskId = decodePathParamSafely(taskReorderMatch[1]);
      const body = await readJsonRequestBody(req);
      const beforeTaskIdRaw = body.beforeTaskId;
      if (beforeTaskIdRaw !== void 0 && beforeTaskIdRaw !== null && typeof beforeTaskIdRaw !== "string") {
        throw new BadRequestError('Field "beforeTaskId" must be a string or null');
      }
      const result = await scopedStore.reorderTaskRecord({
        taskId,
        status: readRequiredTaskStatusField(body, "status"),
        beforeTaskId: beforeTaskIdRaw ?? null,
        expectedVersion: readOptionalExpectedVersionField(body)
      });
      broadcastChangeEvent({
        type: "reordered",
        entityType: "task",
        entityId: result.task.id,
        actorId: actor.userId,
        timestamp: result.task.updatedAt
      });
      writeJsonResponse(res, 200, result);
      return;
    }
    const taskSummaryMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/summary$/);
    if (taskSummaryMatch && method === "POST") {
      const taskId = decodePathParamSafely(taskSummaryMatch[1]);
      const body = await readJsonRequestBody(req);
      const result = await scopedStore.recordIterationSummary({
        taskId,
        summary: readRequiredStringField(body, "summary"),
        commitHash: readOptionalStringField(body, "commitHash"),
        newDecisions: readOptionalStringArrayField(body, "newDecisions"),
        newKeyFiles: readOptionalStringArrayField(body, "newKeyFiles"),
        nextStatus: readOptionalTaskStatusField(body, "nextStatus"),
        expectedVersion: readOptionalExpectedVersionField(body)
      });
      broadcastChangeEvent({
        type: "updated",
        entityType: "task",
        entityId: result.task.id,
        actorId: actor.userId,
        timestamp: result.task.updatedAt
      });
      writeJsonResponse(res, 200, result);
      return;
    }
    const taskMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)$/);
    if (taskMatch) {
      const taskId = decodePathParamSafely(taskMatch[1]);
      if (method === "GET") {
        const detail = await scopedStore.getTaskDetail(taskId);
        writeJsonResponse(res, 200, detail);
        return;
      }
      if (method === "PATCH") {
        const body = await readJsonRequestBody(req);
        const task = await scopedStore.updateTaskRecord({
          taskId,
          title: readOptionalStringField(body, "title"),
          description: readOptionalStringField(body, "description"),
          status: readOptionalTaskStatusField(body, "status"),
          assignee: readOptionalAssigneeField(body),
          owner: readOptionalStringField(body, "owner"),
          release: readOptionalStringField(body, "release"),
          summary: readOptionalStringField(body, "summary"),
          commitHash: readOptionalStringField(body, "commitHash"),
          expectedVersion: readOptionalExpectedVersionField(body)
        });
        broadcastChangeEvent({
          type: "updated",
          entityType: "task",
          entityId: task.id,
          actorId: actor.userId,
          timestamp: task.updatedAt
        });
        writeJsonResponse(res, 200, { task });
        return;
      }
      if (method === "DELETE") {
        const result = await scopedStore.deleteTaskRecord(taskId);
        if (result.deleted) {
          broadcastChangeEvent({
            type: "deleted",
            entityType: "task",
            entityId: taskId,
            actorId: actor.userId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString()
          });
        }
        writeJsonResponse(res, 200, result);
        return;
      }
    }
    if (method === "POST" && pathname === "/api/v1/runs") {
      const body = await readJsonRequestBody(req);
      const result = await scopedStore.linkConversationRun({
        taskId: readRequiredStringField(body, "taskId"),
        conversationId: readRequiredStringField(body, "conversationId"),
        conversationTitle: readOptionalStringField(body, "conversationTitle"),
        status: readOptionalRunStatusField(body),
        note: readOptionalStringField(body, "note")
      });
      broadcastChangeEvent({
        type: "created",
        entityType: "run",
        entityId: result.run.id,
        actorId: actor.userId,
        timestamp: result.run.updatedAt
      });
      writeJsonResponse(res, 201, result);
      return;
    }
    const runMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (runMatch) {
      const runId = decodePathParamSafely(runMatch[1]);
      if (method === "PATCH") {
        const body = await readJsonRequestBody(req);
        const run = await scopedStore.updateRunRecord({
          runId,
          status: readOptionalRunStatusField(body),
          note: readOptionalStringField(body, "note"),
          expectedVersion: readOptionalExpectedVersionField(body)
        });
        broadcastChangeEvent({
          type: "updated",
          entityType: "run",
          entityId: run.id,
          actorId: actor.userId,
          timestamp: run.updatedAt
        });
        writeJsonResponse(res, 200, { run });
        return;
      }
      if (method === "DELETE") {
        const result = await scopedStore.deleteRunRecord(runId);
        if (result.deleted) {
          broadcastChangeEvent({
            type: "deleted",
            entityType: "run",
            entityId: runId,
            actorId: actor.userId,
            timestamp: (/* @__PURE__ */ new Date()).toISOString()
          });
        }
        writeJsonResponse(res, 200, result);
        return;
      }
    }
    if (method === "GET" && pathname === "/api/v1/export") {
      const backup = await scopedStore.exportBoardBackup();
      writeJsonResponse(res, 200, backup);
      return;
    }
    if (method === "POST" && pathname === "/api/v1/import") {
      const body = await readJsonRequestBody(req);
      const rawMode = (typeof body.mode === "string" ? body.mode : void 0) ?? requestUrl.searchParams.get("mode") ?? "merge";
      if (rawMode !== "merge" && rawMode !== "replace") {
        throw new BadRequestError('Field "mode" must be "merge" or "replace"');
      }
      const payload = body.payload !== void 0 && typeof body.payload === "object" && body.payload !== null ? body.payload : body;
      let importResult;
      try {
        importResult = await scopedStore.importBoardBackup(payload, rawMode);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Invalid backup payload")) {
          throw new BadRequestError(err.message);
        }
        throw err;
      }
      broadcastChangeEvent({
        type: "imported",
        entityType: "board",
        entityId: rawMode,
        actorId: actor.userId,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
      writeJsonResponse(res, 200, {
        featuresCount: importResult.featuresCount,
        tasksCount: importResult.tasksCount,
        runsCount: importResult.runsCount,
        features: importResult.snapshot.features,
        tasks: importResult.snapshot.tasks,
        runs: importResult.snapshot.runs
      });
      return;
    }
    throw new RouteNotFoundError(`Route not found: ${method} ${pathname}`);
  };
  const server = http.createServer((req, res) => {
    void handleApiRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        writeErrorResponse(res, err);
      } else {
        res.end();
      }
    });
  });
  const stopSyncServer = async () => {
    clearInterval(heartbeatTimer);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
      }
    }
    sseClients.clear();
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
    });
    store.closeDatabase();
  };
  return { server, store, config, stopSyncServer };
}
async function startSyncServer(config = resolveSyncServerConfig()) {
  const running = createSyncHttpServer(config);
  await new Promise((resolvePromise, rejectPromise) => {
    running.server.once("error", rejectPromise);
    running.server.listen(config.port, config.host, () => {
      running.server.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const address = running.server.address();
  const actualPort = typeof address === "object" && address ? address.port : config.port;
  const browserUrl = formatBrowserAccessUrl(config.host, actualPort);
  console.log(
    `[${SERVICE_NAME}] listening on http://${config.host}:${actualPort}/ (dataDir=${config.dataDir}, auth=${config.token ? "enabled" : "disabled"})`
  );
  console.log(`[${SERVICE_NAME}] Web UI: ${browserUrl}`);
  let shuttingDown = false;
  const handleShutdownSignal = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[${SERVICE_NAME}] received ${signal}, shutting down...`);
    void running.stopSyncServer().then(() => {
      console.log(`[${SERVICE_NAME}] shutdown complete`);
      process.exit(0);
    }).catch((err) => {
      console.error(`[${SERVICE_NAME}] shutdown error:`, err);
      process.exit(1);
    });
  };
  process.on("SIGINT", handleShutdownSignal);
  process.on("SIGTERM", handleShutdownSignal);
  return running;
}
function isDirectEntryExecution() {
  const entryPath = process.argv[1];
  if (!entryPath) return false;
  try {
    return import.meta.url === pathToFileURL(path2.resolve(entryPath)).href;
  } catch {
    return false;
  }
}
if (isDirectEntryExecution()) {
  void startSyncServer().catch((err) => {
    console.error(`[${SERVICE_NAME}] fatal startup error:`, err);
    process.exit(1);
  });
}
export {
  createSyncHttpServer,
  resolveSyncServerConfig,
  startSyncServer
};

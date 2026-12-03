import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  ActorContext,
  AssigneeKind,
  ContextPackMode,
  EntityType,
  RunStatus,
  TaskStatus,
} from '../server/types.js';
import { ASSIGNEE_KINDS, RUN_STATUSES, TASK_STATUSES } from '../server/types.js';
import { VersionConflictError } from '../server/storeInterface.js';
import { EntityNotFoundError, SqliteBoardStore } from './sqliteStore.js';

const SERVICE_NAME = 'storyline-sync-server';
const SERVICE_VERSION = '1.0.0';
const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_DATA_DIR = './sync-data';
const MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024;
const SSE_HEARTBEAT_INTERVAL_MS = 25_000;

const TASK_STATUS_SET = new Set<string>(TASK_STATUSES);
const ASSIGNEE_KIND_SET = new Set<string>(ASSIGNEE_KINDS);
const RUN_STATUS_SET = new Set<string>(RUN_STATUSES);

export interface SyncServerConfig {
  port: number;
  host: string;
  dataDir: string;
  token: string;
}

export interface SyncChangeEvent {
  type: 'created' | 'updated' | 'deleted' | 'reordered' | 'imported';
  entityType: EntityType | 'board';
  entityId: string;
  actorId: string;
  timestamp: string;
}

class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

class UnauthorizedError extends Error {
  constructor(message = 'Unauthorized') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

class RouteNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RouteNotFoundError';
  }
}

function readCliOptionValue(argv: string[], optionPrefix: string): string | undefined {
  for (const arg of argv) {
    if (arg.startsWith(optionPrefix)) {
      return arg.slice(optionPrefix.length);
    }
  }
  return undefined;
}

export function resolveSyncServerConfig(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): SyncServerConfig {
  const rawPort = readCliOptionValue(argv, '--port=') ?? env.STORYLINE_SYNC_PORT;
  const parsedPort = rawPort !== undefined && rawPort.trim() !== '' ? Number(rawPort) : DEFAULT_PORT;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`Invalid port value: ${String(rawPort)}`);
  }

  const host =
    (readCliOptionValue(argv, '--host=') ?? env.STORYLINE_SYNC_HOST ?? DEFAULT_HOST).trim() ||
    DEFAULT_HOST;

  const rawDataDir =
    (readCliOptionValue(argv, '--data-dir=') ?? env.STORYLINE_SYNC_DATA_DIR ?? DEFAULT_DATA_DIR).trim() ||
    DEFAULT_DATA_DIR;
  const dataDir = path.resolve(rawDataDir);

  const token = (readCliOptionValue(argv, '--token=') ?? env.STORYLINE_SYNC_TOKEN ?? '').trim();

  return {
    port: parsedPort,
    host,
    dataDir,
    token,
  };
}

function decodeHeaderValueSafely(rawHeader: string | string[] | undefined): string {
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return decodeURIComponent(trimmed).trim();
  } catch {
    return trimmed;
  }
}

function extractRequestActorContext(req: IncomingMessage): ActorContext {
  const userId = decodeHeaderValueSafely(req.headers['x-storyline-user-id']) || 'anonymous';
  const displayName = decodeHeaderValueSafely(req.headers['x-storyline-user-name']) || userId;
  const machineId = decodeHeaderValueSafely(req.headers['x-storyline-machine-id']) || 'unknown';
  return { userId, displayName, machineId };
}

function compareSecretTokenSafely(provided: string, expectedToken: string): boolean {
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function verifyBearerToken(req: IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return false;
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();
  return compareSecretTokenSafely(provided, expectedToken);
}

function verifyQueryToken(requestUrl: URL, expectedToken: string): boolean {
  if (!expectedToken) return true;
  const provided = requestUrl.searchParams.get('token')?.trim();
  if (!provided) return false;
  return compareSecretTokenSafely(provided, expectedToken);
}

function applyCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Storyline-User-Id, X-Storyline-User-Name, X-Storyline-Machine-Id',
  );
  res.setHeader('Access-Control-Max-Age', '600');
}

function resolveWebAppHtmlPath(env: NodeJS.ProcessEnv = process.env): string {
  const envPath = env.STORYLINE_WEB_APP_HTML?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'app.html');
}

function buildMissingWebAppHtml(expectedPath: string): string {
  const escapedPath = expectedPath
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <title>Storyline Web UI Not Built</title>',
    '  <style>',
    '    body { font-family: system-ui, -apple-system, sans-serif; margin: 48px auto; max-width: 640px; padding: 0 20px; color: #1f2937; line-height: 1.6; }',
    '    code, pre { background: #f3f4f6; border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }',
    '    code { padding: 2px 6px; }',
    '    pre { padding: 12px 16px; overflow-x: auto; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <h1>Storyline Web UI bundle not found</h1>',
    '  <p>The Sync Server could not locate <code>app.html</code> at:</p>',
    `  <pre>${escapedPath}</pre>`,
    '  <p>Run the following command in the <code>plugins/storyline</code> directory to build the Web UI bundle, then reload this page:</p>',
    '  <pre>npm run build</pre>',
    '</body>',
    '</html>',
  ].join('\n');
}

function writeHtmlResponse(
  res: ServerResponse,
  statusCode: number,
  htmlContent: string | Buffer,
): void {
  const body = typeof htmlContent === 'string' ? Buffer.from(htmlContent, 'utf8') : htmlContent;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Content-Length': body.length,
  });
  res.end(body);
}

async function serveWebAppHtml(res: ServerResponse): Promise<void> {
  const htmlPath = resolveWebAppHtmlPath();
  try {
    const htmlBuffer = await fs.readFile(htmlPath);
    writeHtmlResponse(res, 200, htmlBuffer);
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr?.code === 'ENOENT') {
      writeHtmlResponse(res, 404, buildMissingWebAppHtml(htmlPath));
      return;
    }
    throw err;
  }
}

function readOptionalNonNegativeIntQueryParam(
  searchParams: URLSearchParams,
  paramName: string,
  defaultValue: number,
): number {
  const raw = searchParams.get(paramName);
  if (raw === null || raw.trim() === '') return defaultValue;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new BadRequestError(`Query parameter "${paramName}" must be a non-negative integer`);
  }
  return parsed;
}

function formatBrowserAccessUrl(host: string, port: number): string {
  const browserHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return `http://${browserHost}:${port}/`;
}

function writeJsonResponse(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function writeErrorResponse(res: ServerResponse, err: unknown): void {
  if (err instanceof VersionConflictError) {
    writeJsonResponse(res, 409, {
      error: {
        code: 'VERSION_CONFLICT',
        message: err.message,
        entityType: err.entityType,
        entityId: err.entityId,
        expectedVersion: err.expectedVersion,
        actualVersion: err.actualVersion,
      },
    });
    return;
  }

  if (err instanceof UnauthorizedError) {
    writeJsonResponse(res, 401, {
      error: {
        code: 'UNAUTHORIZED',
        message: err.message,
      },
    });
    return;
  }

  if (err instanceof EntityNotFoundError || err instanceof RouteNotFoundError) {
    writeJsonResponse(res, 404, {
      error: {
        code: 'NOT_FOUND',
        message: err.message,
      },
    });
    return;
  }

  if (err instanceof BadRequestError) {
    writeJsonResponse(res, 400, {
      error: {
        code: 'BAD_REQUEST',
        message: err.message,
      },
    });
    return;
  }

  const message = err instanceof Error ? err.message : 'Internal server error';
  writeJsonResponse(res, 500, {
    error: {
      code: 'INTERNAL_ERROR',
      message,
    },
  });
}

async function readJsonRequestBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buffer.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new BadRequestError('Request body exceeds maximum allowed size');
    }
    chunks.push(buffer);
  }

  if (chunks.length === 0) {
    return {};
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new BadRequestError('Invalid JSON request body');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestError('Request body must be a JSON object');
  }

  return parsed as Record<string, unknown>;
}

function readRequiredStringField(
  body: Record<string, unknown>,
  fieldName: string,
): string {
  const value = body[fieldName];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestError(`Field "${fieldName}" must be a non-empty string`);
  }
  return value;
}

function readOptionalStringField(
  body: Record<string, unknown>,
  fieldName: string,
): string | undefined {
  const value = body[fieldName];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new BadRequestError(`Field "${fieldName}" must be a string`);
  }
  return value;
}

function readOptionalBooleanField(
  body: Record<string, unknown>,
  fieldName: string,
): boolean | undefined {
  const value = body[fieldName];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new BadRequestError(`Field "${fieldName}" must be a boolean`);
  }
  return value;
}

function readOptionalStringArrayField(
  body: Record<string, unknown>,
  fieldName: string,
): string[] | undefined {
  const value = body[fieldName];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new BadRequestError(`Field "${fieldName}" must be an array of strings`);
  }
  return value;
}

function readOptionalExpectedVersionField(body: Record<string, unknown>): number | undefined {
  const value = body.expectedVersion;
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new BadRequestError('Field "expectedVersion" must be a positive integer');
  }
  return value;
}

function readOptionalTaskStatusField(
  body: Record<string, unknown>,
  fieldName: string,
): TaskStatus | undefined {
  const value = body[fieldName];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !TASK_STATUS_SET.has(value)) {
    throw new BadRequestError(`Field "${fieldName}" has invalid task status`);
  }
  return value as TaskStatus;
}

function readRequiredTaskStatusField(
  body: Record<string, unknown>,
  fieldName: string,
): TaskStatus {
  const value = readOptionalTaskStatusField(body, fieldName);
  if (!value) {
    throw new BadRequestError(`Field "${fieldName}" is required`);
  }
  return value;
}

function readOptionalAssigneeField(body: Record<string, unknown>): AssigneeKind | undefined {
  const value = body.assignee;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !ASSIGNEE_KIND_SET.has(value)) {
    throw new BadRequestError('Field "assignee" has invalid value');
  }
  return value as AssigneeKind;
}

function readOptionalRunStatusField(body: Record<string, unknown>): RunStatus | undefined {
  const value = body.status;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !RUN_STATUS_SET.has(value)) {
    throw new BadRequestError('Field "status" has invalid run status');
  }
  return value as RunStatus;
}

function decodePathParamSafely(rawSegment: string): string {
  try {
    return decodeURIComponent(rawSegment);
  } catch {
    throw new BadRequestError(`Malformed path parameter: ${rawSegment}`);
  }
}

export interface RunningSyncServer {
  server: http.Server;
  store: SqliteBoardStore;
  config: SyncServerConfig;
  stopSyncServer: () => Promise<void>;
}

export function createSyncHttpServer(config: SyncServerConfig): RunningSyncServer {
  const store = new SqliteBoardStore(config.dataDir);
  const sseClients = new Set<ServerResponse>();

  const broadcastChangeEvent = (event: SyncChangeEvent): void => {
    const serialized = `event: change\ndata: ${JSON.stringify(event)}\n\n`;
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
        client.write(': heartbeat\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  const handleApiRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const requestUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = requestUrl.pathname;

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      await serveWebAppHtml(res);
      return;
    }

    if (pathname.startsWith('/api/v1/')) {
      applyCorsHeaders(res);
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    } else if (method === 'OPTIONS') {
      applyCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/health') {
      writeJsonResponse(res, 200, {
        ok: true,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        authRequired: Boolean(config.token),
        serverTime: new Date().toISOString(),
      });
      return;
    }

    if (!pathname.startsWith('/api/v1/')) {
      throw new RouteNotFoundError(`Route not found: ${method} ${pathname}`);
    }

    const isSseEventsRoute = method === 'GET' && pathname === '/api/v1/events';
    const isAuthorized = isSseEventsRoute
      ? verifyBearerToken(req, config.token) || verifyQueryToken(requestUrl, config.token)
      : verifyBearerToken(req, config.token);
    if (config.token && !isAuthorized) {
      throw new UnauthorizedError('Missing or invalid bearer token');
    }

    if (method === 'GET' && pathname === '/api/v1/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    const actor = extractRequestActorContext(req);
    const scopedStore = store.withActorContext(actor);

    // GET /api/v1/snapshot
    if (method === 'GET' && pathname === '/api/v1/snapshot') {
      const project = requestUrl.searchParams.get('project') ?? undefined;
      const featureId = requestUrl.searchParams.get('featureId') ?? undefined;
      const updatedSince = requestUrl.searchParams.get('updatedSince') ?? undefined;
      const rawIncludeDeleted = requestUrl.searchParams.get('includeDeleted');
      const includeDeleted = rawIncludeDeleted === 'true' || rawIncludeDeleted === '1';

      const snapshot = await scopedStore.getBoardSnapshot({
        project,
        featureId,
        updatedSince,
        includeDeleted,
      });
      writeJsonResponse(res, 200, snapshot);
      return;
    }

    // GET /api/v1/search?q=&project=&release=&limit=
    if (method === 'GET' && pathname === '/api/v1/search') {
      const query = (requestUrl.searchParams.get('q') ?? '').trim();
      const project = requestUrl.searchParams.get('project')?.trim() || undefined;
      const release = requestUrl.searchParams.get('release')?.trim() || undefined;
      const rawLimit = readOptionalNonNegativeIntQueryParam(requestUrl.searchParams, 'limit', 15);
      const hits = await scopedStore.searchStoryline({
        query,
        project,
        release,
        limit: rawLimit > 0 ? rawLimit : 15,
      });
      writeJsonResponse(res, 200, { query, hits });
      return;
    }

    // POST /api/v1/features
    if (method === 'POST' && pathname === '/api/v1/features') {
      const body = await readJsonRequestBody(req);
      const feature = await scopedStore.createFeatureRecord({
        title: readRequiredStringField(body, 'title'),
        project: readOptionalStringField(body, 'project'),
        archived: readOptionalBooleanField(body, 'archived'),
        spec: readOptionalStringField(body, 'spec'),
        decisions: readOptionalStringArrayField(body, 'decisions'),
        keyFiles: readOptionalStringArrayField(body, 'keyFiles'),
      });
      broadcastChangeEvent({
        type: 'created',
        entityType: 'feature',
        entityId: feature.id,
        actorId: actor.userId,
        timestamp: feature.updatedAt,
      });
      writeJsonResponse(res, 201, { feature });
      return;
    }

    // GET /api/v1/features/:id/context-pack
    const featureContextPackMatch = pathname.match(/^\/api\/v1\/features\/([^/]+)\/context-pack$/);
    if (featureContextPackMatch && method === 'GET') {
      const featureId = decodePathParamSafely(featureContextPackMatch[1]);
      const focusTaskId = requestUrl.searchParams.get('focusTaskId')?.trim() || undefined;
      const maxDoneTasks = readOptionalNonNegativeIntQueryParam(
        requestUrl.searchParams,
        'maxDoneTasks',
        5,
      );
      const rawMode = requestUrl.searchParams.get('mode')?.trim();
      let mode: ContextPackMode = 'full';
      if (rawMode !== undefined && rawMode !== '') {
        if (rawMode !== 'full' && rawMode !== 'index') {
          throw new BadRequestError('Query parameter "mode" must be "full" or "index"');
        }
        mode = rawMode;
      }
      const markdown = await scopedStore.buildFeatureContextPack(
        featureId,
        focusTaskId,
        maxDoneTasks,
        mode,
      );
      writeJsonResponse(res, 200, { featureId, mode, markdown });
      return;
    }

    // PATCH /api/v1/features/:id | DELETE /api/v1/features/:id
    const featureMatch = pathname.match(/^\/api\/v1\/features\/([^/]+)$/);
    if (featureMatch) {
      const featureId = decodePathParamSafely(featureMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonRequestBody(req);
        const feature = await scopedStore.updateFeatureRecord({
          featureId,
          title: readOptionalStringField(body, 'title'),
          project: readOptionalStringField(body, 'project'),
          archived: readOptionalBooleanField(body, 'archived'),
          spec: readOptionalStringField(body, 'spec'),
          decisions: readOptionalStringArrayField(body, 'decisions'),
          keyFiles: readOptionalStringArrayField(body, 'keyFiles'),
          expectedVersion: readOptionalExpectedVersionField(body),
        });
        broadcastChangeEvent({
          type: 'updated',
          entityType: 'feature',
          entityId: feature.id,
          actorId: actor.userId,
          timestamp: feature.updatedAt,
        });
        writeJsonResponse(res, 200, { feature });
        return;
      }

      if (method === 'DELETE') {
        const result = await scopedStore.deleteFeatureRecord(featureId);
        if (result.deleted) {
          broadcastChangeEvent({
            type: 'deleted',
            entityType: 'feature',
            entityId: featureId,
            actorId: actor.userId,
            timestamp: new Date().toISOString(),
          });
        }
        writeJsonResponse(res, 200, result);
        return;
      }
    }

    // POST /api/v1/tasks
    if (method === 'POST' && pathname === '/api/v1/tasks') {
      const body = await readJsonRequestBody(req);
      const result = await scopedStore.createTaskRecord({
        featureId: readRequiredStringField(body, 'featureId'),
        title: readRequiredStringField(body, 'title'),
        description: readOptionalStringField(body, 'description'),
        status: readOptionalTaskStatusField(body, 'status'),
        assignee: readOptionalAssigneeField(body),
        owner: readOptionalStringField(body, 'owner'),
        release: readOptionalStringField(body, 'release'),
      });
      broadcastChangeEvent({
        type: 'created',
        entityType: 'task',
        entityId: result.task.id,
        actorId: actor.userId,
        timestamp: result.task.updatedAt,
      });
      writeJsonResponse(res, 201, result);
      return;
    }

    // POST /api/v1/tasks/:id/reorder
    const taskReorderMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/reorder$/);
    if (taskReorderMatch && method === 'POST') {
      const taskId = decodePathParamSafely(taskReorderMatch[1]);
      const body = await readJsonRequestBody(req);
      const beforeTaskIdRaw = body.beforeTaskId;
      if (
        beforeTaskIdRaw !== undefined &&
        beforeTaskIdRaw !== null &&
        typeof beforeTaskIdRaw !== 'string'
      ) {
        throw new BadRequestError('Field "beforeTaskId" must be a string or null');
      }
      const result = await scopedStore.reorderTaskRecord({
        taskId,
        status: readRequiredTaskStatusField(body, 'status'),
        beforeTaskId: beforeTaskIdRaw ?? null,
        expectedVersion: readOptionalExpectedVersionField(body),
      });
      broadcastChangeEvent({
        type: 'reordered',
        entityType: 'task',
        entityId: result.task.id,
        actorId: actor.userId,
        timestamp: result.task.updatedAt,
      });
      writeJsonResponse(res, 200, result);
      return;
    }

    // POST /api/v1/tasks/:id/summary
    const taskSummaryMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/summary$/);
    if (taskSummaryMatch && method === 'POST') {
      const taskId = decodePathParamSafely(taskSummaryMatch[1]);
      const body = await readJsonRequestBody(req);
      const result = await scopedStore.recordIterationSummary({
        taskId,
        summary: readRequiredStringField(body, 'summary'),
        commitHash: readOptionalStringField(body, 'commitHash'),
        newDecisions: readOptionalStringArrayField(body, 'newDecisions'),
        newKeyFiles: readOptionalStringArrayField(body, 'newKeyFiles'),
        nextStatus: readOptionalTaskStatusField(body, 'nextStatus'),
        expectedVersion: readOptionalExpectedVersionField(body),
      });
      broadcastChangeEvent({
        type: 'updated',
        entityType: 'task',
        entityId: result.task.id,
        actorId: actor.userId,
        timestamp: result.task.updatedAt,
      });
      writeJsonResponse(res, 200, result);
      return;
    }

    // GET /api/v1/tasks/:id | PATCH /api/v1/tasks/:id | DELETE /api/v1/tasks/:id
    const taskMatch = pathname.match(/^\/api\/v1\/tasks\/([^/]+)$/);
    if (taskMatch) {
      const taskId = decodePathParamSafely(taskMatch[1]);
      if (method === 'GET') {
        const detail = await scopedStore.getTaskDetail(taskId);
        writeJsonResponse(res, 200, detail);
        return;
      }

      if (method === 'PATCH') {
        const body = await readJsonRequestBody(req);
        const task = await scopedStore.updateTaskRecord({
          taskId,
          title: readOptionalStringField(body, 'title'),
          description: readOptionalStringField(body, 'description'),
          status: readOptionalTaskStatusField(body, 'status'),
          assignee: readOptionalAssigneeField(body),
          owner: readOptionalStringField(body, 'owner'),
          release: readOptionalStringField(body, 'release'),
          summary: readOptionalStringField(body, 'summary'),
          commitHash: readOptionalStringField(body, 'commitHash'),
          expectedVersion: readOptionalExpectedVersionField(body),
        });
        broadcastChangeEvent({
          type: 'updated',
          entityType: 'task',
          entityId: task.id,
          actorId: actor.userId,
          timestamp: task.updatedAt,
        });
        writeJsonResponse(res, 200, { task });
        return;
      }

      if (method === 'DELETE') {
        const result = await scopedStore.deleteTaskRecord(taskId);
        if (result.deleted) {
          broadcastChangeEvent({
            type: 'deleted',
            entityType: 'task',
            entityId: taskId,
            actorId: actor.userId,
            timestamp: new Date().toISOString(),
          });
        }
        writeJsonResponse(res, 200, result);
        return;
      }
    }

    // POST /api/v1/runs
    if (method === 'POST' && pathname === '/api/v1/runs') {
      const body = await readJsonRequestBody(req);
      const result = await scopedStore.linkConversationRun({
        taskId: readRequiredStringField(body, 'taskId'),
        conversationId: readRequiredStringField(body, 'conversationId'),
        conversationTitle: readOptionalStringField(body, 'conversationTitle'),
        status: readOptionalRunStatusField(body),
        note: readOptionalStringField(body, 'note'),
      });
      broadcastChangeEvent({
        type: 'created',
        entityType: 'run',
        entityId: result.run.id,
        actorId: actor.userId,
        timestamp: result.run.updatedAt,
      });
      writeJsonResponse(res, 201, result);
      return;
    }

    // PATCH /api/v1/runs/:id | DELETE /api/v1/runs/:id
    const runMatch = pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (runMatch) {
      const runId = decodePathParamSafely(runMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonRequestBody(req);
        const run = await scopedStore.updateRunRecord({
          runId,
          status: readOptionalRunStatusField(body),
          note: readOptionalStringField(body, 'note'),
          expectedVersion: readOptionalExpectedVersionField(body),
        });
        broadcastChangeEvent({
          type: 'updated',
          entityType: 'run',
          entityId: run.id,
          actorId: actor.userId,
          timestamp: run.updatedAt,
        });
        writeJsonResponse(res, 200, { run });
        return;
      }

      if (method === 'DELETE') {
        const result = await scopedStore.deleteRunRecord(runId);
        if (result.deleted) {
          broadcastChangeEvent({
            type: 'deleted',
            entityType: 'run',
            entityId: runId,
            actorId: actor.userId,
            timestamp: new Date().toISOString(),
          });
        }
        writeJsonResponse(res, 200, result);
        return;
      }
    }

    // GET /api/v1/export
    if (method === 'GET' && pathname === '/api/v1/export') {
      const backup = await scopedStore.exportBoardBackup();
      writeJsonResponse(res, 200, backup);
      return;
    }

    // POST /api/v1/import
    if (method === 'POST' && pathname === '/api/v1/import') {
      const body = await readJsonRequestBody(req);
      const rawMode =
        (typeof body.mode === 'string' ? body.mode : undefined) ??
        requestUrl.searchParams.get('mode') ??
        'merge';
      if (rawMode !== 'merge' && rawMode !== 'replace') {
        throw new BadRequestError('Field "mode" must be "merge" or "replace"');
      }

      const payload =
        body.payload !== undefined && typeof body.payload === 'object' && body.payload !== null
          ? body.payload
          : body;

      let importResult;
      try {
        importResult = await scopedStore.importBoardBackup(payload, rawMode);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Invalid backup payload')) {
          throw new BadRequestError(err.message);
        }
        throw err;
      }

      broadcastChangeEvent({
        type: 'imported',
        entityType: 'board',
        entityId: rawMode,
        actorId: actor.userId,
        timestamp: new Date().toISOString(),
      });
      writeJsonResponse(res, 200, {
        featuresCount: importResult.featuresCount,
        tasksCount: importResult.tasksCount,
        runsCount: importResult.runsCount,
        features: importResult.snapshot.features,
        tasks: importResult.snapshot.tasks,
        runs: importResult.snapshot.runs,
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

  const stopSyncServer = async (): Promise<void> => {
    clearInterval(heartbeatTimer);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed SSE response stream.
      }
    }
    sseClients.clear();

    await new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise());
    });
    store.closeDatabase();
  };

  return { server, store, config, stopSyncServer };
}

export async function startSyncServer(
  config: SyncServerConfig = resolveSyncServerConfig(),
): Promise<RunningSyncServer> {
  const running = createSyncHttpServer(config);

  await new Promise<void>((resolvePromise, rejectPromise) => {
    running.server.once('error', rejectPromise);
    running.server.listen(config.port, config.host, () => {
      running.server.off('error', rejectPromise);
      resolvePromise();
    });
  });

  const address = running.server.address();
  const actualPort = typeof address === 'object' && address ? address.port : config.port;
  const browserUrl = formatBrowserAccessUrl(config.host, actualPort);
  console.log(
    `[${SERVICE_NAME}] listening on http://${config.host}:${actualPort}/ (dataDir=${config.dataDir}, auth=${config.token ? 'enabled' : 'disabled'})`,
  );
  console.log(`[${SERVICE_NAME}] Web UI: ${browserUrl}`);

  let shuttingDown = false;
  const handleShutdownSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[${SERVICE_NAME}] received ${signal}, shutting down...`);
    void running
      .stopSyncServer()
      .then(() => {
        console.log(`[${SERVICE_NAME}] shutdown complete`);
        process.exit(0);
      })
      .catch((err) => {
        console.error(`[${SERVICE_NAME}] shutdown error:`, err);
        process.exit(1);
      });
  };

  process.on('SIGINT', handleShutdownSignal);
  process.on('SIGTERM', handleShutdownSignal);

  return running;
}

function isDirectEntryExecution(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entryPath)).href;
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

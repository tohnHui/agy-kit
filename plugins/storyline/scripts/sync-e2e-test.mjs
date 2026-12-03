import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const syncDataDir = path.join(rootDir, '.e2e-sync-data');
const userADataDir = path.join(rootDir, '.e2e-user-a');
const userBDataDir = path.join(rootDir, '.e2e-user-b');
const SYNC_TOKEN = 'secret-team-token';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function removeDirSafely(dirPath) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      await sleep(150);
    }
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function startMockConversationHost() {
  const requestedConversationIds = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/product.v1.ConversationService/GetConversation') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          if (typeof parsed.conversationId === 'string') {
            requestedConversationIds.push(parsed.conversationId);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              state: {
                runState: 'RUN_STATE_IDLE',
                summary: 'mock host completed summary',
              },
            }),
          );
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{}');
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        address: `127.0.0.1:${addr.port}`,
        requestedConversationIds,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function waitForSyncServerHealth(baseUrl, childProcess, stderrLines, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childProcess.exitCode !== null) {
      throw new Error(
        `Sync server exited prematurely with code ${childProcess.exitCode}: ${stderrLines.join('')}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      if (res.ok) {
        const body = await res.json();
        if (body && body.ok === true) {
          return body;
        }
      }
    } catch {
      // Server still starting up.
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for sync server health at ${baseUrl}`);
}

async function stopChildProcess(childProcess) {
  if (!childProcess || childProcess.exitCode !== null || childProcess.killed) {
    return;
  }
  await new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(killTimer);
      resolve();
    };
    childProcess.once('exit', onExit);
    childProcess.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      try {
        childProcess.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
      resolve();
    }, 3000);
  });
}

async function connectMcpClient({ name, dataDirArg, userId, userName, machineId, hostAddress }) {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [path.join(rootDir, 'dist/server.mjs'), `--data-dir=${dataDirArg}`],
    cwd: rootDir,
    env: {
      ...process.env,
      STORYLINE_USER_ID: userId,
      STORYLINE_USER_NAME: userName,
      STORYLINE_MACHINE_ID: machineId,
      ANTIGRAVITY_LS_ADDRESS: hostAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'e2e-csrf-token',
    },
  });
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(transport);
  return client;
}

function assertToolSuccess(resp, label) {
  assert.ok(!resp.isError, `${label} unexpectedly returned isError=true: ${JSON.stringify(resp)}`);
  assert.ok(resp.structuredContent, `${label} missing structuredContent`);
}

async function waitForSseFrame(reader, decoder, state, matcher, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const separatorIdx = state.buffer.indexOf('\n\n');
    if (separatorIdx !== -1) {
      const frame = state.buffer.slice(0, separatorIdx);
      state.buffer = state.buffer.slice(separatorIdx + 2);
      if (matcher(frame)) {
        return frame;
      }
      continue;
    }

    const remainingMs = Math.max(1, deadline - Date.now());
    const readResult = await Promise.race([
      reader.read(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out waiting for SSE frame after ${timeoutMs}ms`)), remainingMs),
      ),
    ]);

    if (readResult.done) {
      throw new Error(`SSE stream closed before matching frame. Remaining buffer: ${state.buffer}`);
    }
    state.buffer += decoder.decode(readResult.value, { stream: true });
  }
  throw new Error(`Timed out waiting for SSE frame after ${timeoutMs}ms`);
}

await removeDirSafely(syncDataDir);
await removeDirSafely(userADataDir);
await removeDirSafely(userBDataDir);

const mockHost = await startMockConversationHost();
let syncServerProc = null;
let aliceClient = null;
let bobClient = null;

try {
  // -------------------------------------------------------------------------
  // 0. Spawn real bundled dist/sync-server.mjs & wait for /api/v1/health
  // -------------------------------------------------------------------------
  const port = await getFreePort();
  const syncServerUrl = `http://127.0.0.1:${port}`;
  const syncStderr = [];

  syncServerProc = spawn(
    'node',
    [
      path.join(rootDir, 'dist/sync-server.mjs'),
      '--host=127.0.0.1',
      `--port=${port}`,
      `--data-dir=${syncDataDir}`,
      `--token=${SYNC_TOKEN}`,
    ],
    {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  syncServerProc.stderr.on('data', (chunk) => {
    syncStderr.push(String(chunk));
  });

  const health = await waitForSyncServerHealth(syncServerUrl, syncServerProc, syncStderr);
  assert.equal(health.ok, true);
  assert.equal(health.authRequired, true);
  console.log(`0. Sync server healthy at ${syncServerUrl} (authRequired=${health.authRequired})`);

  // Spawn two separate MCP client processes (Alice & Bob)
  aliceClient = await connectMcpClient({
    name: 'e2e-alice',
    dataDirArg: '.e2e-user-a',
    userId: 'alice',
    userName: 'Alice',
    machineId: 'machine-a',
    hostAddress: mockHost.address,
  });
  bobClient = await connectMcpClient({
    name: 'e2e-bob',
    dataDirArg: '.e2e-user-b',
    userId: 'bob',
    userName: 'Bob',
    machineId: 'machine-b',
    hostAddress: mockHost.address,
  });

  // -------------------------------------------------------------------------
  // 1. Private isolation before sync
  // -------------------------------------------------------------------------
  const aliceCreateFeatResp = await aliceClient.callTool({
    name: 'create_feature',
    arguments: {
      title: 'Alice Shared Roadmap',
      project: 'team-platform',
      spec: 'Shared feature originally drafted locally by Alice',
      decisions: ['Use SQLite WAL mode on sync server'],
      keyFiles: ['src/sync-server/sqliteStore.ts'],
    },
  });
  assertToolSuccess(aliceCreateFeatResp, 'Alice create_feature');
  const aliceLocalFeat = aliceCreateFeatResp.structuredContent.feature;
  assert.equal(aliceLocalFeat.scope, 'local');
  assert.equal(aliceLocalFeat.createdBy, 'alice');

  const bobCreateFeatResp = await bobClient.callTool({
    name: 'create_feature',
    arguments: {
      title: 'Bob Private Scratchpad',
      project: 'bob-private',
      spec: 'Bob local-only experiment',
    },
  });
  assertToolSuccess(bobCreateFeatResp, 'Bob create_feature');
  const bobLocalFeat = bobCreateFeatResp.structuredContent.feature;
  assert.equal(bobLocalFeat.scope, 'local');
  assert.equal(bobLocalFeat.createdBy, 'bob');

  const aliceSnapBefore = (
    await aliceClient.callTool({ name: 'get_board_snapshot', arguments: {} })
  ).structuredContent;
  assert.equal(
    aliceSnapBefore.features.some((f) => f.id === aliceLocalFeat.id && f.scope === 'local'),
    true,
    'Alice must see her own local feature',
  );
  assert.equal(
    aliceSnapBefore.features.some((f) => f.id === bobLocalFeat.id),
    false,
    'Alice must not see Bob local feature',
  );

  const bobSnapBefore = (
    await bobClient.callTool({ name: 'get_board_snapshot', arguments: {} })
  ).structuredContent;
  assert.equal(
    bobSnapBefore.features.some((f) => f.id === bobLocalFeat.id && f.scope === 'local'),
    true,
    'Bob must see his own local feature',
  );
  assert.equal(
    bobSnapBefore.features.some((f) => f.id === aliceLocalFeat.id),
    false,
    'Bob must not see Alice local feature',
  );
  console.log('1. Private isolation before sync PASSED');

  // -------------------------------------------------------------------------
  // 2. Auth rejection & connection test
  // -------------------------------------------------------------------------
  const wrongTokenResp = await aliceClient.callTool({
    name: 'test_sync_connection',
    arguments: {
      serverUrl: syncServerUrl,
      token: 'wrong-token',
    },
  });
  assertToolSuccess(wrongTokenResp, 'test_sync_connection(wrong token)');
  assert.equal(wrongTokenResp.structuredContent.ok, false, 'Wrong token must fail connection test');

  const rightTokenResp = await aliceClient.callTool({
    name: 'test_sync_connection',
    arguments: {
      serverUrl: syncServerUrl,
      token: SYNC_TOKEN,
    },
  });
  assertToolSuccess(rightTokenResp, 'test_sync_connection(right token)');
  assert.equal(rightTokenResp.structuredContent.ok, true, 'Correct token must pass connection test');
  assert.equal(rightTokenResp.structuredContent.authRequired, true);
  console.log('2. Auth rejection & connection test PASSED');

  // -------------------------------------------------------------------------
  // 3. Hot-enable sync server for both Alice & Bob (without restarting MCP)
  // -------------------------------------------------------------------------
  const aliceEnableResp = await aliceClient.callTool({
    name: 'update_sync_config',
    arguments: {
      enabled: true,
      serverUrl: syncServerUrl,
      token: SYNC_TOKEN,
    },
  });
  assertToolSuccess(aliceEnableResp, 'Alice update_sync_config');
  assert.equal(aliceEnableResp.structuredContent.syncConfig.enabled, true);
  assert.equal(aliceEnableResp.structuredContent.syncConfig.hasToken, true);
  assert.equal(aliceEnableResp.structuredContent.syncConfig.serverUrl, syncServerUrl);

  const bobEnableResp = await bobClient.callTool({
    name: 'update_sync_config',
    arguments: {
      enabled: true,
      serverUrl: syncServerUrl,
      token: SYNC_TOKEN,
    },
  });
  assertToolSuccess(bobEnableResp, 'Bob update_sync_config');
  assert.equal(bobEnableResp.structuredContent.syncConfig.enabled, true);
  assert.equal(bobEnableResp.structuredContent.syncConfig.hasToken, true);
  assert.equal(bobEnableResp.structuredContent.syncConfig.serverUrl, syncServerUrl);
  console.log('3. Hot-enable sync server (without MCP restart) PASSED');

  // -------------------------------------------------------------------------
  // 4. Publish local to shared
  // -------------------------------------------------------------------------
  const aliceTaskResp = await aliceClient.callTool({
    name: 'create_task',
    arguments: {
      featureId: aliceLocalFeat.id,
      title: 'Alice initial API task',
      description: 'Drafted locally before publishing',
      status: 'todo',
      assignee: 'agy',
      owner: 'alice',
      release: 'v7.1.0',
    },
  });
  assertToolSuccess(aliceTaskResp, 'Alice create_task');
  const aliceTask = aliceTaskResp.structuredContent.task;
  assert.equal(aliceTask.scope, 'local');
  assert.equal(aliceTask.version, 1);
  assert.equal(aliceTask.release, 'v7.1.0');

  const publishResp = await aliceClient.callTool({
    name: 'publish_feature_to_remote',
    arguments: {
      featureId: aliceLocalFeat.id,
    },
  });
  assertToolSuccess(publishResp, 'Alice publish_feature_to_remote');
  assert.equal(publishResp.structuredContent.feature.id, aliceLocalFeat.id);
  assert.equal(publishResp.structuredContent.feature.scope, 'remote');
  assert.equal(publishResp.structuredContent.deletedLocalFeatureId, aliceLocalFeat.id);
  assert.equal(publishResp.structuredContent.tasks.length, 1);
  assert.equal(publishResp.structuredContent.tasks[0].id, aliceTask.id);
  assert.equal(publishResp.structuredContent.tasks[0].scope, 'remote');
  assert.equal(publishResp.structuredContent.tasks[0].release, 'v7.1.0');

  // Verify not duplicated locally for Alice
  const aliceLocalOnly = (
    await aliceClient.callTool({
      name: 'get_board_snapshot',
      arguments: { scope: 'local' },
    })
  ).structuredContent;
  assert.equal(
    aliceLocalOnly.features.some((f) => f.id === aliceLocalFeat.id),
    false,
    'Published feature must no longer exist in Alice local scope',
  );
  assert.equal(
    aliceLocalOnly.tasks.some((t) => t.id === aliceTask.id),
    false,
    'Published task must no longer exist in Alice local scope',
  );

  const aliceRemoteOnly = (
    await aliceClient.callTool({
      name: 'get_board_snapshot',
      arguments: { scope: 'remote' },
    })
  ).structuredContent;
  const publishedRemoteFeat = aliceRemoteOnly.features.find((f) => f.id === aliceLocalFeat.id);
  assert.ok(publishedRemoteFeat, 'Published feature must appear in remote scope');
  assert.equal(publishedRemoteFeat.scope, 'remote');
  console.log('4. Publish local to shared (no local duplication) PASSED');

  // -------------------------------------------------------------------------
  // 5. Coexistence for Bob (all / local / remote scopes)
  // -------------------------------------------------------------------------
  const bobAllSnap = (
    await bobClient.callTool({
      name: 'get_board_snapshot',
      arguments: {},
    })
  ).structuredContent;
  assert.equal(bobAllSnap.remoteStatus.connected, true);
  const bobOwnInAll = bobAllSnap.features.find((f) => f.id === bobLocalFeat.id);
  const aliceSharedInAll = bobAllSnap.features.find((f) => f.id === aliceLocalFeat.id);
  assert.ok(bobOwnInAll, 'Bob must see his own local feature in merged snapshot');
  assert.equal(bobOwnInAll.scope, 'local');
  assert.ok(aliceSharedInAll, 'Bob must see Alice shared remote feature in merged snapshot');
  assert.equal(aliceSharedInAll.scope, 'remote');

  const bobLocalSnap = (
    await bobClient.callTool({
      name: 'get_board_snapshot',
      arguments: { scope: 'local' },
    })
  ).structuredContent;
  assert.equal(
    bobLocalSnap.features.some((f) => f.id === bobLocalFeat.id),
    true,
    'Bob local scope must include Bob local feature',
  );
  assert.equal(
    bobLocalSnap.features.some((f) => f.id === aliceLocalFeat.id),
    false,
    'Bob local scope must not include Alice remote feature',
  );
  assert.ok(bobLocalSnap.features.every((f) => f.scope === 'local'));

  const bobRemoteSnap = (
    await bobClient.callTool({
      name: 'get_board_snapshot',
      arguments: { scope: 'remote' },
    })
  ).structuredContent;
  assert.deepEqual(
    bobRemoteSnap.features.map((f) => f.id),
    [aliceLocalFeat.id],
  );
  assert.ok(bobRemoteSnap.features.every((f) => f.scope === 'remote'));
  const aliceTaskInBobRemote = bobRemoteSnap.tasks.find((t) => t.id === aliceTask.id);
  assert.equal(aliceTaskInBobRemote?.release, 'v7.1.0', 'Bob must see Alice task release after publish');
  console.log('5. Coexistence for Bob (all / local / remote scopes) PASSED');

  // -------------------------------------------------------------------------
  // 6. Cross-user collaboration + Optimistic lock conflict
  // -------------------------------------------------------------------------
  const bobSharedTaskResp = await bobClient.callTool({
    name: 'create_task',
    arguments: {
      featureId: aliceLocalFeat.id,
      title: 'Bob follow-up verification task',
      description: 'Added by Bob on shared remote feature',
      status: 'todo',
      assignee: 'human',
      owner: 'bob',
      release: 'v7.2.0',
    },
  });
  assertToolSuccess(bobSharedTaskResp, 'Bob create_task on shared feature');
  const bobSharedTask = bobSharedTaskResp.structuredContent.task;
  assert.equal(bobSharedTask.scope, 'remote');
  assert.equal(bobSharedTask.createdBy, 'bob');
  assert.equal(bobSharedTask.release, 'v7.2.0');

  // Bob updates Alice's shared task (version 1 -> 2)
  const bobUpdateAliceTaskResp = await bobClient.callTool({
    name: 'update_task',
    arguments: {
      taskId: aliceTask.id,
      description: 'Updated collaboratively by Bob',
      status: 'in_progress',
      release: 'v7.1.1',
      expectedVersion: 1,
    },
  });
  assertToolSuccess(bobUpdateAliceTaskResp, 'Bob update_task on Alice shared task');
  assert.equal(bobUpdateAliceTaskResp.structuredContent.task.version, 2);
  assert.equal(bobUpdateAliceTaskResp.structuredContent.task.updatedBy, 'bob');
  assert.equal(bobUpdateAliceTaskResp.structuredContent.task.release, 'v7.1.1');

  const aliceAfterBobSyncSnap = (
    await aliceClient.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: aliceLocalFeat.id, scope: 'remote' },
    })
  ).structuredContent;
  assert.equal(
    aliceAfterBobSyncSnap.tasks.find((t) => t.id === aliceTask.id)?.release,
    'v7.1.1',
    'Alice must see Bob updated release via cross-user sync',
  );
  assert.equal(
    aliceAfterBobSyncSnap.tasks.find((t) => t.id === bobSharedTask.id)?.release,
    'v7.2.0',
    'Alice must see Bob new task release via cross-user sync',
  );

  // Alice tries to update with stale expectedVersion: 1 -> VERSION_CONFLICT
  const aliceConflictResp = await aliceClient.callTool({
    name: 'update_task',
    arguments: {
      taskId: aliceTask.id,
      title: 'Alice stale overwrite attempt',
      expectedVersion: 1,
    },
  });
  assert.equal(aliceConflictResp.isError, true, 'Stale update must return isError=true');
  const conflictErr = aliceConflictResp.structuredContent?.error;
  assert.ok(conflictErr, 'Missing structuredContent.error on VERSION_CONFLICT');
  assert.equal(conflictErr.code, 'VERSION_CONFLICT');
  assert.equal(conflictErr.entityType, 'task');
  assert.equal(conflictErr.entityId, aliceTask.id);
  assert.equal(conflictErr.expectedVersion, 1);
  assert.equal(conflictErr.actualVersion, 2);
  console.log('6. Cross-user collaboration + Optimistic lock VERSION_CONFLICT PASSED');

  // -------------------------------------------------------------------------
  // 7. Shared Context Pack & Run isolation
  // -------------------------------------------------------------------------
  const aliceRunResp = await aliceClient.callTool({
    name: 'link_conversation_run',
    arguments: {
      taskId: aliceTask.id,
      conversationId: 'conv-alice-shared-001',
      status: 'running',
      note: 'Alice running session on machine-a',
    },
  });
  assertToolSuccess(aliceRunResp, 'Alice link_conversation_run');
  const aliceRun = aliceRunResp.structuredContent.run;
  assert.equal(aliceRun.scope, 'remote');
  assert.equal(aliceRun.ownerId, 'alice');
  assert.equal(aliceRun.machineId, 'machine-a');
  assert.equal(aliceRun.status, 'running');
  assert.equal(aliceRun.version, 1);

  // Bob runs sync_runs_status -> must NOT touch Alice's run
  mockHost.requestedConversationIds.length = 0;
  const bobSyncRunsResp = await bobClient.callTool({
    name: 'sync_runs_status',
    arguments: {},
  });
  assertToolSuccess(bobSyncRunsResp, 'Bob sync_runs_status');
  assert.equal(bobSyncRunsResp.structuredContent.syncReport.available, true);
  assert.equal(bobSyncRunsResp.structuredContent.syncReport.checked, 0);
  assert.equal(bobSyncRunsResp.structuredContent.syncReport.updated, 0);
  assert.deepEqual(mockHost.requestedConversationIds, []);

  // Verify Alice's run is still running and version 1 on remote
  const bobVerifyRunSnap = (
    await bobClient.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: aliceLocalFeat.id, scope: 'remote' },
    })
  ).structuredContent;
  const aliceRunAfterBobSync = bobVerifyRunSnap.runs.find((r) => r.id === aliceRun.id);
  assert.ok(aliceRunAfterBobSync, 'Alice run must exist in remote snapshot');
  assert.equal(aliceRunAfterBobSync.status, 'running');
  assert.equal(aliceRunAfterBobSync.version, 1);

  // Bob gets full shared Context Pack
  const bobContextPackResp = await bobClient.callTool({
    name: 'get_feature_context_pack',
    arguments: { featureId: aliceLocalFeat.id },
  });
  assertToolSuccess(bobContextPackResp, 'Bob get_feature_context_pack');
  const contextMarkdown = String(bobContextPackResp.structuredContent.markdown ?? '');
  assert.ok(contextMarkdown.includes('Alice Shared Roadmap'), 'Context pack missing shared feature title');
  assert.ok(contextMarkdown.includes('team-platform'), 'Context pack missing shared project');
  assert.ok(contextMarkdown.includes('Use SQLite WAL mode on sync server'), 'Context pack missing decisions');
  assert.ok(contextMarkdown.includes('Alice initial API task'), 'Context pack missing Alice task');
  assert.ok(contextMarkdown.includes('Bob follow-up verification task'), 'Context pack missing Bob task');
  assert.ok(contextMarkdown.includes('v7.1.1'), 'Context pack missing Alice updated release');
  assert.ok(contextMarkdown.includes('v7.2.0'), 'Context pack missing Bob task release');
  assert.ok(contextMarkdown.includes('conv-alice-shared-001'), 'Context pack missing linked conversationId');
  console.log('7. Shared Context Pack & Run ownership isolation PASSED');

  // -------------------------------------------------------------------------
  // 8. Standalone Browser HTTP UI, Context Pack, Export & SSE events
  // -------------------------------------------------------------------------
  // 8a. GET / serves bundled Storyline UI HTML without requiring auth token
  const webUiRes = await fetch(`${syncServerUrl}/`);
  assert.equal(webUiRes.status, 200, 'GET / must return HTTP 200 without auth token');
  const webUiContentType = webUiRes.headers.get('content-type') ?? '';
  assert.ok(
    webUiContentType.includes('text/html'),
    `GET / must return text/html, got: ${webUiContentType}`,
  );
  const webUiHtml = await webUiRes.text();
  assert.ok(
    webUiHtml.includes('<title>Storyline</title>') && webUiHtml.includes('id="app-root"'),
    'GET / HTML must contain bundled Storyline UI markup',
  );
  assert.equal(
    webUiHtml.includes('Storyline Web UI Not Built'),
    false,
    'GET / must serve the built UI bundle, not the missing-bundle fallback page',
  );

  // 8b. GET /api/v1/features/:id/context-pack requires auth and returns { featureId, markdown }
  const contextPackUrl = `${syncServerUrl}/api/v1/features/${encodeURIComponent(aliceLocalFeat.id)}/context-pack`;
  const unauthContextPackRes = await fetch(contextPackUrl);
  assert.equal(
    unauthContextPackRes.status,
    401,
    'Unauthenticated GET /api/v1/features/:id/context-pack must return 401',
  );

  const authContextPackRes = await fetch(contextPackUrl, {
    headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
  });
  assert.equal(
    authContextPackRes.status,
    200,
    'Authenticated GET /api/v1/features/:id/context-pack must return 200',
  );
  const authContextPackBody = await authContextPackRes.json();
  assert.equal(authContextPackBody.featureId, aliceLocalFeat.id);
  assert.equal(typeof authContextPackBody.markdown, 'string');
  assert.ok(
    authContextPackBody.markdown.includes('Alice Shared Roadmap'),
    'HTTP Context Pack markdown missing shared feature title',
  );
  assert.ok(
    authContextPackBody.markdown.includes('Use SQLite WAL mode on sync server'),
    'HTTP Context Pack markdown missing decisions',
  );
  assert.ok(
    authContextPackBody.markdown.includes('v7.1.1'),
    'HTTP Context Pack markdown missing Alice updated release',
  );
  assert.ok(
    authContextPackBody.markdown.includes('v7.2.0'),
    'HTTP Context Pack markdown missing Bob task release',
  );

  // 8c. GET /api/v1/export returns valid JSON backup with valid Bearer token
  const exportRes = await fetch(`${syncServerUrl}/api/v1/export`, {
    headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
  });
  assert.equal(exportRes.status, 200, 'Authenticated GET /api/v1/export must return 200');
  const exportBackup = await exportRes.json();
  assert.ok(Array.isArray(exportBackup.features), 'Export backup must include features array');
  assert.ok(Array.isArray(exportBackup.tasks), 'Export backup must include tasks array');
  assert.ok(Array.isArray(exportBackup.runs), 'Export backup must include runs array');
  assert.equal(
    exportBackup.features.some((f) => f.id === aliceLocalFeat.id),
    true,
    'Export backup must include shared feature',
  );
  assert.equal(
    exportBackup.tasks.some((t) => t.id === aliceTask.id),
    true,
    'Export backup must include shared task',
  );

  // 8d. GET /api/v1/events auth rejection & SSE event: change stream
  const badSseRes = await fetch(`${syncServerUrl}/api/v1/events?token=wrong`);
  assert.equal(badSseRes.status, 401, 'GET /api/v1/events?token=wrong must return 401');

  const sseAbortController = new AbortController();
  try {
    const sseRes = await fetch(
      `${syncServerUrl}/api/v1/events?token=${encodeURIComponent(SYNC_TOKEN)}`,
      { signal: sseAbortController.signal },
    );
    assert.equal(sseRes.status, 200, 'GET /api/v1/events with valid token must return 200');
    const sseContentType = sseRes.headers.get('content-type') ?? '';
    assert.ok(
      sseContentType.includes('text/event-stream'),
      `GET /api/v1/events must return text/event-stream, got: ${sseContentType}`,
    );
    assert.ok(sseRes.body, 'SSE response must have a readable body stream');

    const sseReader = sseRes.body.getReader();
    const sseDecoder = new TextDecoder();
    const sseState = { buffer: '' };

    // Wait for initial ": connected" comment so the server has registered our SSE client
    await waitForSseFrame(sseReader, sseDecoder, sseState, (frame) => frame.includes(': connected'));

    // Trigger a shared task creation via Bob and verify SSE receives event: change
    const sseTaskResp = await bobClient.callTool({
      name: 'create_task',
      arguments: {
        featureId: aliceLocalFeat.id,
        title: 'SSE live notification task',
        description: 'Triggers event: change over /api/v1/events',
        status: 'todo',
        assignee: 'human',
        owner: 'bob',
      },
    });
    assertToolSuccess(sseTaskResp, 'Bob create_task for SSE verification');
    const sseTask = sseTaskResp.structuredContent.task;

    const changeFrame = await waitForSseFrame(sseReader, sseDecoder, sseState, (frame) =>
      frame.includes('event: change'),
    );
    const dataLine = changeFrame
      .split('\n')
      .find((line) => line.startsWith('data: '));
    assert.ok(dataLine, `SSE change frame missing data line: ${changeFrame}`);
    const changePayload = JSON.parse(dataLine.slice('data: '.length));
    assert.equal(changePayload.type, 'created');
    assert.equal(changePayload.entityType, 'task');
    assert.equal(changePayload.entityId, sseTask.id);

    await sseReader.cancel().catch(() => {});
  } finally {
    sseAbortController.abort();
  }

  // 8e. HTTP mode=index context pack, GET /api/v1/tasks/:id, GET /api/v1/search & merged MCP search_storyline
  const bobRecordSumResp = await bobClient.callTool({
    name: 'record_iteration_summary',
    arguments: {
      taskId: bobSharedTask.id,
      summary: 'UNIQUE_FULL_SUMMARY_OMITTED_IN_INDEX',
      nextStatus: 'done',
      expectedVersion: bobSharedTask.version,
    },
  });
  assertToolSuccess(bobRecordSumResp, 'Bob record_iteration_summary for index mode check');

  const indexPackRes = await fetch(`${contextPackUrl}?mode=index&maxDoneTasks=50`, {
    headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
  });
  assert.equal(
    indexPackRes.status,
    200,
    'Authenticated GET /api/v1/features/:id/context-pack?mode=index must return 200',
  );
  const indexPackBody = await indexPackRes.json();
  assert.equal(indexPackBody.featureId, aliceLocalFeat.id);
  assert.equal(indexPackBody.mode, 'index');
  assert.ok(indexPackBody.markdown.includes(bobSharedTask.id), 'HTTP index pack missing task ID');
  assert.ok(
    indexPackBody.markdown.includes('get_task_detail'),
    'HTTP index pack missing get_task_detail hint',
  );
  assert.equal(
    indexPackBody.markdown.includes('UNIQUE_FULL_SUMMARY_OMITTED_IN_INDEX'),
    false,
    'HTTP index pack must omit full task summary',
  );

  const taskDetailUrl = `${syncServerUrl}/api/v1/tasks/${encodeURIComponent(aliceTask.id)}`;
  const unauthTaskDetailRes = await fetch(taskDetailUrl);
  assert.equal(unauthTaskDetailRes.status, 401, 'Unauthenticated GET /api/v1/tasks/:id must return 401');

  const authTaskDetailRes = await fetch(taskDetailUrl, {
    headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
  });
  assert.equal(authTaskDetailRes.status, 200, 'Authenticated GET /api/v1/tasks/:id must return 200');
  const authTaskDetailBody = await authTaskDetailRes.json();
  assert.equal(authTaskDetailBody.task.id, aliceTask.id);
  assert.equal(authTaskDetailBody.feature.id, aliceLocalFeat.id);
  assert.ok(
    Array.isArray(authTaskDetailBody.runs) &&
      authTaskDetailBody.runs.some((r) => r.id === aliceRun.id),
    'GET /api/v1/tasks/:id must return linked runs',
  );

  const searchHttpUrl = `${syncServerUrl}/api/v1/search?q=Alice&project=team-platform`;
  const unauthSearchRes = await fetch(searchHttpUrl);
  assert.equal(unauthSearchRes.status, 401, 'Unauthenticated GET /api/v1/search must return 401');

  const authSearchRes = await fetch(searchHttpUrl, {
    headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
  });
  assert.equal(authSearchRes.status, 200, 'Authenticated GET /api/v1/search must return 200');
  const authSearchBody = await authSearchRes.json();
  assert.ok(Array.isArray(authSearchBody.hits) && authSearchBody.hits.length >= 1);
  assert.equal(
    authSearchBody.hits.some(
      (h) => h.featureId === aliceLocalFeat.id || h.taskId === aliceTask.id,
    ),
    true,
    'HTTP /api/v1/search must return matching shared hits',
  );

  // MCP search_storyline merges local + remote hits for Bob
  const bobMergedSearchResp = await bobClient.callTool({
    name: 'search_storyline',
    arguments: { query: 'Bob' },
  });
  assertToolSuccess(bobMergedSearchResp, 'Bob search_storyline(all)');
  const bobMergedHits = bobMergedSearchResp.structuredContent.hits;
  assert.equal(
    bobMergedHits.some((h) => h.featureId === bobLocalFeat.id && h.scope === 'local'),
    true,
    'Merged search_storyline must include Bob local feature hit',
  );
  assert.equal(
    bobMergedHits.some((h) => h.taskId === bobSharedTask.id && h.scope === 'remote'),
    true,
    'Merged search_storyline must include Bob remote task hit',
  );

  const bobLocalSearchHits = (
    await bobClient.callTool({
      name: 'search_storyline',
      arguments: { query: 'Bob', scope: 'local' },
    })
  ).structuredContent.hits;
  assert.ok(bobLocalSearchHits.every((h) => h.scope === 'local'));
  assert.equal(
    bobLocalSearchHits.some((h) => h.featureId === bobLocalFeat.id),
    true,
  );

  const bobRemoteSearchHits = (
    await bobClient.callTool({
      name: 'search_storyline',
      arguments: { query: 'Bob', scope: 'remote' },
    })
  ).structuredContent.hits;
  assert.ok(bobRemoteSearchHits.every((h) => h.scope === 'remote'));
  assert.equal(
    bobRemoteSearchHits.some((h) => h.taskId === bobSharedTask.id),
    true,
  );
  console.log('8. Standalone Browser HTTP UI, Context Pack (full/index), Task Detail, Search, Export & SSE PASSED');

  // -------------------------------------------------------------------------
  // 9. Graceful offline degradation
  // -------------------------------------------------------------------------
  await stopChildProcess(syncServerProc);
  syncServerProc = null;

  const bobOfflineSnapResp = await bobClient.callTool({
    name: 'get_board_snapshot',
    arguments: {},
  });
  assertToolSuccess(bobOfflineSnapResp, 'Bob get_board_snapshot while remote offline');
  const bobOfflineSnap = bobOfflineSnapResp.structuredContent;
  assert.equal(bobOfflineSnap.remoteStatus.configured, true);
  assert.equal(bobOfflineSnap.remoteStatus.connected, false);
  assert.equal(
    bobOfflineSnap.features.some((f) => f.id === bobLocalFeat.id && f.scope === 'local'),
    true,
    'Offline snapshot must still return Bob local private feature',
  );
  assert.equal(
    bobOfflineSnap.features.some((f) => f.id === aliceLocalFeat.id),
    false,
    'Offline snapshot must not return unreachable remote features',
  );

  // Bob can still create & update tasks in his local private feature while remote is offline
  const bobOfflineCreateTaskResp = await bobClient.callTool({
    name: 'create_task',
    arguments: {
      featureId: bobLocalFeat.id,
      title: 'Offline local task',
      description: 'Created while sync server is down',
      status: 'todo',
    },
  });
  assertToolSuccess(bobOfflineCreateTaskResp, 'Bob create_task while offline');
  const offlineTask = bobOfflineCreateTaskResp.structuredContent.task;
  assert.equal(offlineTask.scope, 'local');
  assert.equal(offlineTask.version, 1);

  const bobOfflineUpdateTaskResp = await bobClient.callTool({
    name: 'update_task',
    arguments: {
      taskId: offlineTask.id,
      status: 'done',
      summary: 'Completed offline without remote dependency',
      expectedVersion: 1,
    },
  });
  assertToolSuccess(bobOfflineUpdateTaskResp, 'Bob update_task while offline');
  assert.equal(bobOfflineUpdateTaskResp.structuredContent.task.status, 'done');
  assert.equal(bobOfflineUpdateTaskResp.structuredContent.task.version, 2);

  // MCP search_storyline gracefully falls back to local hits when remote is offline
  const bobOfflineSearchResp = await bobClient.callTool({
    name: 'search_storyline',
    arguments: { query: 'Bob' },
  });
  assertToolSuccess(bobOfflineSearchResp, 'Bob search_storyline while remote offline');
  const bobOfflineHits = bobOfflineSearchResp.structuredContent.hits;
  assert.equal(
    bobOfflineHits.some((h) => h.featureId === bobLocalFeat.id && h.scope === 'local'),
    true,
    'Offline search_storyline must still return local hits',
  );
  assert.equal(
    bobOfflineHits.some((h) => h.taskId === bobSharedTask.id),
    false,
    'Offline search_storyline must omit unreachable remote hits',
  );
  console.log('9. Graceful offline degradation, local CRUD & offline search fallback PASSED');

  console.log('ALL STORYLINE SYNC E2E TESTS PASSED');
} finally {
  if (aliceClient) {
    try {
      await aliceClient.close();
    } catch {
      // Ignore close errors during cleanup.
    }
  }
  if (bobClient) {
    try {
      await bobClient.close();
    } catch {
      // Ignore close errors during cleanup.
    }
  }
  await stopChildProcess(syncServerProc);
  await mockHost.close();
  await removeDirSafely(syncDataDir);
  await removeDirSafely(userADataDir);
  await removeDirSafely(userBDataDir);
}

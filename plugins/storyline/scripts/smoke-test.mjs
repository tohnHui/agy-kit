import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const smokeDataDir = path.join(rootDir, '.smoke-data');
fs.rmSync(smokeDataDir, { recursive: true, force: true });

const ACTOR_USER_ID = 'smoke-user';
const ACTOR_DISPLAY_NAME = 'Smoke Tester';
const ACTOR_MACHINE_ID = 'smoke-machine';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assertNoSnapshot(resp, toolName) {
  assert.ok(!resp.isError, `${toolName} unexpectedly returned isError=true: ${JSON.stringify(resp)}`);
  assert.ok(resp.structuredContent, `${toolName} missing structuredContent`);
  assert.equal(
    'snapshot' in resp.structuredContent,
    false,
    `${toolName} must omit snapshot from structuredContent`,
  );
}

function assertVersionConflict(resp, expected) {
  assert.equal(resp.isError, true, `Expected isError=true for ${expected.entityType} conflict`);
  const err = resp.structuredContent?.error;
  assert.ok(err, 'Missing structuredContent.error on VERSION_CONFLICT');
  assert.equal(err.code, 'VERSION_CONFLICT');
  assert.equal(err.entityType, expected.entityType);
  assert.equal(err.entityId, expected.entityId);
  assert.equal(err.expectedVersion, expected.expectedVersion);
  assert.equal(err.actualVersion, expected.actualVersion);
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

async function connectSmokeClient(dataDir, hostAddress) {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [path.join(rootDir, 'dist/server.mjs'), `--data-dir=${dataDir}`],
    env: {
      ...process.env,
      STORYLINE_USER_ID: ACTOR_USER_ID,
      STORYLINE_USER_NAME: ACTOR_DISPLAY_NAME,
      STORYLINE_MACHINE_ID: ACTOR_MACHINE_ID,
      ANTIGRAVITY_LS_ADDRESS: hostAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'smoke-csrf-token',
    },
  });
  const client = new Client({ name: 'smoke-tester', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

const mockHost = await startMockConversationHost();
let legacyClient = null;
let client = null;

try {
  // -------------------------------------------------------------------------
  // 1. Legacy board-store.json migration & backward compatibility
  // -------------------------------------------------------------------------
  const legacyDir = path.join(smokeDataDir, 'legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyNow = '2025-01-10T00:00:00.000Z';
  fs.writeFileSync(
    path.join(legacyDir, 'board-store.json'),
    JSON.stringify(
      {
        features: [
          {
            id: 'feat_legacy_01',
            title: '历史功能：旧版数据迁移',
            project: 'legacy-proj',
            archived: false,
            spec: '旧版无 version/deletedAt/createdBy/updatedBy 字段',
            decisions: ['兼容旧 ID'],
            keyFiles: ['src/legacy.ts'],
            createdAt: legacyNow,
            updatedAt: legacyNow,
          },
        ],
        tasks: [
          {
            id: 'task_legacy_0',
            featureId: 'feat_legacy_01',
            title: '旧任务 0',
            description: 'dense order 0',
            status: 'todo',
            assignee: 'agy',
            order: 0,
            summary: '',
            commitHash: '',
            createdAt: legacyNow,
            updatedAt: legacyNow,
          },
          {
            id: 'task_legacy_1',
            featureId: 'feat_legacy_01',
            title: '旧任务 1',
            description: 'dense order 1',
            status: 'todo',
            assignee: 'human',
            order: 1,
            summary: '',
            commitHash: '',
            createdAt: legacyNow,
            updatedAt: legacyNow,
          },
          {
            id: 'task_legacy_2',
            featureId: 'feat_legacy_01',
            title: '旧任务 2',
            description: 'dense order 2',
            status: 'done',
            assignee: 'codex',
            order: 2,
            summary: '旧版已完成',
            commitHash: '111aaaa',
            createdAt: legacyNow,
            updatedAt: legacyNow,
          },
        ],
        runs: [
          {
            id: 'run_legacy_01',
            taskId: 'task_legacy_2',
            featureId: 'feat_legacy_01',
            conversationId: 'conv-legacy-01',
            status: 'completed',
            note: '旧版会话',
            createdAt: legacyNow,
            updatedAt: legacyNow,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  legacyClient = await connectSmokeClient(legacyDir, mockHost.address);
  const legacySnapResp = await legacyClient.callTool({
    name: 'get_board_snapshot',
    arguments: {},
  });
  const legacySnap = legacySnapResp.structuredContent;
  assert.equal(legacySnap.features.length, 1);
  assert.equal(legacySnap.tasks.length, 3);
  assert.equal(legacySnap.runs.length, 1);

  const migratedFeat = legacySnap.features[0];
  assert.equal(migratedFeat.id, 'feat_legacy_01');
  assert.equal(migratedFeat.version, 1);
  assert.equal(migratedFeat.deletedAt, null);
  assert.equal(migratedFeat.createdBy, '');
  assert.equal(migratedFeat.updatedBy, '');

  const migratedTasks = legacySnap.tasks;
  assert.deepEqual(
    migratedTasks.map((t) => t.id),
    ['task_legacy_0', 'task_legacy_1', 'task_legacy_2'],
  );
  assert.deepEqual(
    migratedTasks.map((t) => t.order),
    [0, 1, 2],
  );
  for (const t of migratedTasks) {
    assert.equal(t.version, 1);
    assert.equal(t.deletedAt, null);
    assert.equal(t.createdBy, '');
    assert.equal(t.updatedBy, '');
    assert.equal(t.owner, '');
    assert.equal(t.release, '');
  }

  const migratedRun = legacySnap.runs[0];
  assert.equal(migratedRun.id, 'run_legacy_01');
  assert.equal(migratedRun.version, 1);
  assert.equal(migratedRun.deletedAt, null);
  assert.equal(migratedRun.ownerId, '');
  assert.equal(migratedRun.machineId, '');

  // Verify legacy IDs remain addressable in CRUD and context pack
  const legacyUpdResp = await legacyClient.callTool({
    name: 'update_feature',
    arguments: {
      featureId: 'feat_legacy_01',
      title: '历史功能：已升级',
      expectedVersion: 1,
    },
  });
  assertNoSnapshot(legacyUpdResp, 'update_feature(legacy)');
  assert.equal(legacyUpdResp.structuredContent.feature.version, 2);
  assert.equal(legacyUpdResp.structuredContent.feature.updatedBy, ACTOR_USER_ID);

  const legacyPackResp = await legacyClient.callTool({
    name: 'get_feature_context_pack',
    arguments: { featureId: 'feat_legacy_01' },
  });
  assert.ok(String(legacyPackResp.structuredContent.markdown).includes('历史功能：已升级'));
  assert.ok(String(legacyPackResp.structuredContent.markdown).includes('task_legacy_0'));

  await legacyClient.close();
  legacyClient = null;
  console.log('1. Legacy board-store.json migration & legacy ID CRUD PASSED');

  // -------------------------------------------------------------------------
  // 2. Main client: tools, UI resource, open_feature_board
  // -------------------------------------------------------------------------
  const mainDir = path.join(smokeDataDir, 'main');
  client = await connectSmokeClient(mainDir, mockHost.address);

  const toolsResp = await client.listTools();
  const toolNames = toolsResp.tools.map((t) => t.name);
  for (const required of [
    'open_feature_board',
    'get_board_snapshot',
    'create_feature',
    'update_feature',
    'create_task',
    'update_task',
    'record_iteration_summary',
    'link_conversation_run',
    'update_run',
    'get_feature_context_pack',
    'get_task_detail',
    'search_storyline',
    'reorder_task',
    'delete_run',
    'delete_task',
    'delete_feature',
    'export_board_json',
    'import_board_json',
    'sync_runs_status',
    'generate_iteration_summary_draft',
    'list_unlinked_conversations',
    'dismiss_unlinked_conversations',
    'suggest_conversation_assignments',
    'apply_conversation_assignments',
  ]) {
    assert.ok(toolNames.includes(required), `Missing required tool: ${required}`);
  }

  const uiResource = await client.readResource({ uri: 'ui://feature-board/app.html' });
  const htmlBlock = uiResource.contents[0];
  assert.ok(
    htmlBlock && htmlBlock.mimeType === 'text/html;profile=mcp-app' && 'text' in htmlBlock,
    'Invalid ui://feature-board/app.html resource',
  );

  const boardResp = await client.callTool({ name: 'open_feature_board', arguments: {} });
  const initialSnap = boardResp.structuredContent.snapshot;
  const actor = boardResp.structuredContent.actor;
  assert.ok(initialSnap && Array.isArray(initialSnap.features), 'open_feature_board missing snapshot');
  assert.equal(actor.userId, ACTOR_USER_ID);
  assert.equal(actor.machineId, ACTOR_MACHINE_ID);
  console.log(
    `2. Tools (${toolNames.length}), UI resource (${htmlBlock.text.length} chars), open_feature_board PASSED`,
  );

  // -------------------------------------------------------------------------
  // 3. 64-bit IDs & incremental CRUD payloads (omitting snapshot)
  // -------------------------------------------------------------------------
  const createFeatResp = await client.callTool({
    name: 'create_feature',
    arguments: {
      title: '订单退款流程',
      project: 'payments',
      spec: '支持整单/部分退款并同步更新账单状态',
      decisions: ['退款接口必须幂等'],
      keyFiles: ['src/orders/refund.ts'],
    },
  });
  assertNoSnapshot(createFeatResp, 'create_feature');
  const feat = createFeatResp.structuredContent.feature;
  assert.match(feat.id, /^feat_[0-9a-f]{16}$/);
  assert.equal(feat.version, 1);
  assert.equal(feat.deletedAt, null);
  assert.equal(feat.createdBy, ACTOR_USER_ID);
  assert.equal(feat.updatedBy, ACTOR_USER_ID);

  const t1Resp = await client.callTool({
    name: 'create_task',
    arguments: {
      featureId: feat.id,
      title: 'v1 接入退款回调',
      description: '处理支付网关异步通知并落库',
      status: 'todo',
      assignee: 'agy',
      owner: 'alice',
      release: 'v7.1.0',
    },
  });
  assertNoSnapshot(t1Resp, 'create_task');
  const task1 = t1Resp.structuredContent.task;
  assert.match(task1.id, /^task_[0-9a-f]{16}$/);
  assert.equal(task1.version, 1);
  assert.equal(task1.deletedAt, null);
  assert.equal(task1.owner, 'alice');
  assert.equal(task1.release, 'v7.1.0');
  assert.equal(task1.createdBy, ACTOR_USER_ID);
  assert.equal(task1.updatedBy, ACTOR_USER_ID);
  assert.equal(t1Resp.structuredContent.feature.version, 2);

  const runResp = await client.callTool({
    name: 'link_conversation_run',
    arguments: {
      taskId: task1.id,
      conversationId: 'conv-smoke-001',
      note: 'smoke test run',
    },
  });
  assertNoSnapshot(runResp, 'link_conversation_run');
  const run1 = runResp.structuredContent.run;
  assert.match(run1.id, /^run_[0-9a-f]{16}$/);
  assert.equal(run1.version, 1);
  assert.equal(run1.deletedAt, null);
  assert.equal(run1.ownerId, ACTOR_USER_ID);
  assert.equal(run1.machineId, ACTOR_MACHINE_ID);
  // Linking a run to a todo task transitions it to in_progress (version -> 2)
  assert.equal(runResp.structuredContent.task.status, 'in_progress');
  assert.equal(runResp.structuredContent.task.version, 2);
  console.log('3. 64-bit IDs & incremental CRUD payloads PASSED');

  // -------------------------------------------------------------------------
  // 4. Optimistic locking (expectedVersion match vs VERSION_CONFLICT)
  // -------------------------------------------------------------------------
  // Feature: current version is 2
  const featUpdOk = await client.callTool({
    name: 'update_feature',
    arguments: {
      featureId: feat.id,
      spec: '支持整单/部分退款并同步更新账单状态（已修订）',
      expectedVersion: 2,
    },
  });
  assertNoSnapshot(featUpdOk, 'update_feature');
  assert.equal(featUpdOk.structuredContent.feature.version, 3);

  const featUpdConflict = await client.callTool({
    name: 'update_feature',
    arguments: {
      featureId: feat.id,
      title: 'stale update',
      expectedVersion: 2,
    },
  });
  assertVersionConflict(featUpdConflict, {
    entityType: 'feature',
    entityId: feat.id,
    expectedVersion: 2,
    actualVersion: 3,
  });

  // Task: current version is 2
  const taskUpdOk = await client.callTool({
    name: 'update_task',
    arguments: {
      taskId: task1.id,
      owner: 'alice-updated',
      release: 'v7.1.0-sp1',
      expectedVersion: 2,
    },
  });
  assertNoSnapshot(taskUpdOk, 'update_task');
  assert.equal(taskUpdOk.structuredContent.task.version, 3);
  assert.equal(taskUpdOk.structuredContent.task.release, 'v7.1.0-sp1');

  const taskSnapAfterUpd = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: feat.id },
    })
  ).structuredContent;
  const persistedTask1 = taskSnapAfterUpd.tasks.find((t) => t.id === task1.id);
  assert.equal(persistedTask1?.release, 'v7.1.0-sp1');

  const taskUpdConflict = await client.callTool({
    name: 'update_task',
    arguments: {
      taskId: task1.id,
      title: 'stale task update',
      expectedVersion: 2,
    },
  });
  assertVersionConflict(taskUpdConflict, {
    entityType: 'task',
    entityId: task1.id,
    expectedVersion: 2,
    actualVersion: 3,
  });

  // Run: current version is 1
  const runUpdOk = await client.callTool({
    name: 'update_run',
    arguments: {
      runId: run1.id,
      note: 'updated run note',
      expectedVersion: 1,
    },
  });
  assertNoSnapshot(runUpdOk, 'update_run');
  assert.equal(runUpdOk.structuredContent.run.version, 2);

  const runUpdConflict = await client.callTool({
    name: 'update_run',
    arguments: {
      runId: run1.id,
      status: 'failed',
      expectedVersion: 1,
    },
  });
  assertVersionConflict(runUpdConflict, {
    entityType: 'run',
    entityId: run1.id,
    expectedVersion: 1,
    actualVersion: 2,
  });
  console.log('4. Optimistic locking (feature/task/run match & VERSION_CONFLICT) PASSED');

  // -------------------------------------------------------------------------
  // 5. Sparse ordering, midpoint reorder & forced column reindex
  // -------------------------------------------------------------------------
  const orderFeatResp = await client.callTool({
    name: 'create_feature',
    arguments: { title: '排序测试故事线', project: 'ordering' },
  });
  assertNoSnapshot(orderFeatResp, 'create_feature(ordering)');
  const orderFeatId = orderFeatResp.structuredContent.feature.id;

  const tAResp = await client.callTool({
    name: 'create_task',
    arguments: { featureId: orderFeatId, title: 'Task A', status: 'todo' },
  });
  const tBResp = await client.callTool({
    name: 'create_task',
    arguments: { featureId: orderFeatId, title: 'Task B', status: 'todo' },
  });
  const tCResp = await client.callTool({
    name: 'create_task',
    arguments: { featureId: orderFeatId, title: 'Task C', status: 'todo' },
  });
  const tA = tAResp.structuredContent.task; // order 1024
  const tB = tBResp.structuredContent.task; // order 0
  const tC = tCResp.structuredContent.task; // order -1024
  assert.equal(tA.order - tB.order, 1024);
  assert.equal(tB.order - tC.order, 1024);

  // Move tC between tB (0) and tA (1024)
  const midReorderResp = await client.callTool({
    name: 'reorder_task',
    arguments: {
      taskId: tC.id,
      status: 'todo',
      beforeTaskId: tA.id,
      expectedVersion: tC.version,
    },
  });
  assertNoSnapshot(midReorderResp, 'reorder_task(midpoint)');
  assert.deepEqual(midReorderResp.structuredContent.reindexedTasks, []);
  assert.equal(midReorderResp.structuredContent.task.order, 512);
  assert.equal(midReorderResp.structuredContent.task.version, 2);

  // Verify sibling tasks tA and tB were not mutated
  const orderSnapAfterMid = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: orderFeatId },
    })
  ).structuredContent;
  const tAAfterMid = orderSnapAfterMid.tasks.find((t) => t.id === tA.id);
  const tBAfterMid = orderSnapAfterMid.tasks.find((t) => t.id === tB.id);
  assert.equal(tAAfterMid.order, tA.order);
  assert.equal(tAAfterMid.version, 1);
  assert.equal(tBAfterMid.order, tB.order);
  assert.equal(tBAfterMid.version, 1);

  // Force gap < 0.0001 by repeatedly bisecting between tB and the next task
  let reindexedTriggered = false;
  let upperId = tA.id;
  let middleId = tC.id;
  for (let i = 0; i < 30; i += 1) {
    const resp = await client.callTool({
      name: 'reorder_task',
      arguments: {
        taskId: upperId,
        status: 'todo',
        beforeTaskId: middleId,
      },
    });
    assertNoSnapshot(resp, 'reorder_task(bisect)');
    if (resp.structuredContent.reindexedTasks.length > 0) {
      reindexedTriggered = true;
      break;
    }
    // Now upperId sits between tB and middleId, so swap roles for next bisection
    const prevMiddle = middleId;
    middleId = upperId;
    upperId = prevMiddle;
  }
  assert.equal(reindexedTriggered, true, 'Expected sparse order gap < 0.0001 to trigger reindex');

  const orderSnapAfterReindex = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: orderFeatId },
    })
  ).structuredContent;
  const sortedOrders = orderSnapAfterReindex.tasks
    .filter((t) => t.status === 'todo')
    .map((t) => t.order)
    .sort((a, b) => a - b);
  assert.deepEqual(sortedOrders, [1024, 2048, 3072]);
  console.log('5. Sparse ordering, midpoint reorder & gap<0.0001 reindex PASSED');

  // -------------------------------------------------------------------------
  // 6. Context Pack (owner, project, commitHash, conversationId, excludes soft-deleted)
  // -------------------------------------------------------------------------
  const sumResp = await client.callTool({
    name: 'record_iteration_summary',
    arguments: {
      taskId: task1.id,
      summary: '已接入回调验签与幂等入库，单测通过',
      commitHash: 'deadbee',
      newDecisions: ['回调超时 5s 自动重试'],
      nextStatus: 'done',
      expectedVersion: 3,
    },
  });
  assertNoSnapshot(sumResp, 'record_iteration_summary');
  assert.equal(sumResp.structuredContent.task.status, 'done');
  assert.equal(sumResp.structuredContent.updatedRuns.length, 1);
  assert.equal(sumResp.structuredContent.updatedRuns[0].status, 'completed');

  // Create a task and soft-delete it to confirm context pack excludes soft-deleted tasks
  const deletedTaskResp = await client.callTool({
    name: 'create_task',
    arguments: {
      featureId: feat.id,
      title: 'SHOULD_NOT_APPEAR_IN_CONTEXT_PACK',
      status: 'todo',
    },
  });
  const deletedTaskId = deletedTaskResp.structuredContent.task.id;
  const delDeletedTaskResp = await client.callTool({
    name: 'delete_task',
    arguments: { taskId: deletedTaskId },
  });
  assertNoSnapshot(delDeletedTaskResp, 'delete_task(context-pack)');

  const packResp = await client.callTool({
    name: 'get_feature_context_pack',
    arguments: { featureId: feat.id, maxDoneTasks: 5 },
  });
  const packText = String(packResp.structuredContent.markdown ?? '');
  assert.ok(packText.includes('payments'), 'Context pack missing project');
  assert.ok(packText.includes('alice-updated'), 'Context pack missing owner');
  assert.ok(packText.includes('v7.1.0-sp1'), 'Context pack missing release');
  assert.ok(packText.includes('deadbee'), 'Context pack missing commitHash');
  assert.ok(packText.includes('conv-smoke-001'), 'Context pack missing conversationId');
  assert.ok(
    !packText.includes('SHOULD_NOT_APPEAR_IN_CONTEXT_PACK'),
    'Context pack must exclude soft-deleted tasks',
  );
  console.log('6. Context Pack (owner/project/commitHash/conversationId & excludes deleted) PASSED');

  // -------------------------------------------------------------------------
  // 7. Soft delete & tombstone visibility + sibling invariance
  // -------------------------------------------------------------------------
  // Soft delete run1
  const delRunResp = await client.callTool({
    name: 'delete_run',
    arguments: { runId: run1.id },
  });
  assertNoSnapshot(delRunResp, 'delete_run');
  assert.equal(delRunResp.structuredContent.deleted, true);
  assert.equal(delRunResp.structuredContent.deletedRunId, run1.id);

  const snapAfterDelRun = (
    await client.callTool({ name: 'get_board_snapshot', arguments: { featureId: feat.id } })
  ).structuredContent;
  assert.equal(
    snapAfterDelRun.runs.some((r) => r.id === run1.id),
    false,
    'Normal snapshot must exclude soft-deleted run',
  );

  const snapWithDeletedRun = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: feat.id, includeDeleted: true },
    })
  ).structuredContent;
  const runTombstone = snapWithDeletedRun.runs.find((r) => r.id === run1.id);
  assert.ok(runTombstone && runTombstone.deletedAt !== null, 'includeDeleted must expose run tombstone');
  assert.ok(runTombstone.version >= 4, 'Soft-deleted run version must bump');

  // Soft delete one task in orderFeatId and verify siblings keep their order and version
  const beforeDelTaskSnap = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: orderFeatId },
    })
  ).structuredContent;
  const siblingBefore = beforeDelTaskSnap.tasks.find((t) => t.id === tA.id);
  const delTaskResp = await client.callTool({
    name: 'delete_task',
    arguments: { taskId: tB.id },
  });
  assertNoSnapshot(delTaskResp, 'delete_task');
  assert.equal(delTaskResp.structuredContent.deleted, true);
  assert.equal(delTaskResp.structuredContent.deletedTaskId, tB.id);

  const afterDelTaskSnap = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: orderFeatId },
    })
  ).structuredContent;
  assert.equal(afterDelTaskSnap.tasks.some((t) => t.id === tB.id), false);
  const siblingAfter = afterDelTaskSnap.tasks.find((t) => t.id === tA.id);
  assert.equal(siblingAfter.order, siblingBefore.order, 'delete_task must not mutate sibling order');
  assert.equal(
    siblingAfter.version,
    siblingBefore.version,
    'delete_task must not mutate sibling version',
  );

  // Soft delete feature and verify cascade + tombstones
  const delFeatResp = await client.callTool({
    name: 'delete_feature',
    arguments: { featureId: orderFeatId },
  });
  assertNoSnapshot(delFeatResp, 'delete_feature');
  assert.equal(delFeatResp.structuredContent.deleted, true);
  assert.equal(delFeatResp.structuredContent.deletedFeatureId, orderFeatId);
  assert.equal(delFeatResp.structuredContent.deletedTaskIds.length, 2);

  const normalSnapAfterDelFeat = (
    await client.callTool({ name: 'get_board_snapshot', arguments: {} })
  ).structuredContent;
  assert.equal(normalSnapAfterDelFeat.features.some((f) => f.id === orderFeatId), false);
  assert.equal(normalSnapAfterDelFeat.tasks.some((t) => t.featureId === orderFeatId), false);

  const tombstoneSnap = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: orderFeatId, includeDeleted: true },
    })
  ).structuredContent;
  const featTombstone = tombstoneSnap.features.find((f) => f.id === orderFeatId);
  assert.ok(featTombstone && featTombstone.deletedAt !== null);
  assert.equal(tombstoneSnap.tasks.length, 3);
  assert.ok(tombstoneSnap.tasks.every((t) => t.deletedAt !== null));
  console.log('7. Soft delete, tombstone visibility & sibling invariance PASSED');

  // -------------------------------------------------------------------------
  // 8. Filtered / incremental get_board_snapshot
  // -------------------------------------------------------------------------
  const alphaFeat = (
    await client.callTool({
      name: 'create_feature',
      arguments: { title: 'Alpha Feature', project: 'proj-alpha' },
    })
  ).structuredContent.feature;
  const betaFeat = (
    await client.callTool({
      name: 'create_feature',
      arguments: { title: 'Beta Feature', project: 'proj-beta' },
    })
  ).structuredContent.feature;

  const alphaTask = (
    await client.callTool({
      name: 'create_task',
      arguments: { featureId: alphaFeat.id, title: 'Alpha Task', status: 'todo' },
    })
  ).structuredContent.task;
  const betaTask = (
    await client.callTool({
      name: 'create_task',
      arguments: { featureId: betaFeat.id, title: 'Beta Task', status: 'todo' },
    })
  ).structuredContent.task;

  const byProject = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { project: 'proj-alpha' },
    })
  ).structuredContent;
  assert.deepEqual(
    byProject.features.map((f) => f.id),
    [alphaFeat.id],
  );
  assert.deepEqual(
    byProject.tasks.map((t) => t.id),
    [alphaTask.id],
  );

  const byFeatureId = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: betaFeat.id },
    })
  ).structuredContent;
  assert.deepEqual(
    byFeatureId.features.map((f) => f.id),
    [betaFeat.id],
  );
  assert.deepEqual(
    byFeatureId.tasks.map((t) => t.id),
    [betaTask.id],
  );

  await sleep(25);
  const cutoff = new Date().toISOString();
  await sleep(25);

  // Update only alphaTask (alphaFeat itself remains older than cutoff)
  await client.callTool({
    name: 'update_task',
    arguments: { taskId: alphaTask.id, description: 'updated after cutoff' },
  });

  const sinceOnly = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { updatedSince: cutoff },
    })
  ).structuredContent;
  assert.equal(sinceOnly.features.some((f) => f.id === alphaFeat.id), false);
  assert.equal(sinceOnly.tasks.some((t) => t.id === alphaTask.id), true);
  assert.equal(sinceOnly.tasks.some((t) => t.id === betaTask.id), false);

  const projectAndSince = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { project: 'proj-alpha', updatedSince: cutoff },
    })
  ).structuredContent;
  assert.equal(projectAndSince.features.length, 0);
  assert.deepEqual(
    projectAndSince.tasks.map((t) => t.id),
    [alphaTask.id],
  );

  // Soft-delete betaTask after cutoff and verify updatedSince + includeDeleted returns tombstone
  await client.callTool({
    name: 'delete_task',
    arguments: { taskId: betaTask.id },
  });
  const sinceWithDeleted = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { updatedSince: cutoff, includeDeleted: true },
    })
  ).structuredContent;
  const betaTombstone = sinceWithDeleted.tasks.find((t) => t.id === betaTask.id);
  assert.ok(betaTombstone && betaTombstone.deletedAt !== null);
  console.log('8. Filtered & incremental get_board_snapshot queries PASSED');

  // -------------------------------------------------------------------------
  // 9. Local vs shared run ownership isolation (sync_runs_status)
  // -------------------------------------------------------------------------
  const localRun = (
    await client.callTool({
      name: 'link_conversation_run',
      arguments: {
        taskId: alphaTask.id,
        conversationId: 'conv-local-run',
        status: 'running',
        note: 'local actor run',
      },
    })
  ).structuredContent.run;

  // Seed legacy (empty ownerId/machineId) and foreign runs directly into board-store.json
  const storePath = path.join(mainDir, 'board-store.json');
  const rawStore = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const seedTime = new Date().toISOString();
  rawStore.runs.push(
    {
      id: 'run_legacy_sync',
      taskId: alphaTask.id,
      featureId: alphaFeat.id,
      conversationId: 'conv-legacy-run',
      status: 'running',
      note: '',
      ownerId: '',
      machineId: '',
      version: 1,
      deletedAt: null,
      createdAt: seedTime,
      updatedAt: seedTime,
    },
    {
      id: 'run_foreign_machine',
      taskId: alphaTask.id,
      featureId: alphaFeat.id,
      conversationId: 'conv-foreign-machine',
      status: 'running',
      note: 'other machine run',
      ownerId: ACTOR_USER_ID,
      machineId: 'other-machine-xyz',
      version: 1,
      deletedAt: null,
      createdAt: seedTime,
      updatedAt: seedTime,
    },
    {
      id: 'run_foreign_owner',
      taskId: alphaTask.id,
      featureId: alphaFeat.id,
      conversationId: 'conv-foreign-owner',
      status: 'running',
      note: 'other owner run',
      ownerId: 'other-user-xyz',
      machineId: ACTOR_MACHINE_ID,
      version: 1,
      deletedAt: null,
      createdAt: seedTime,
      updatedAt: seedTime,
    },
  );
  fs.writeFileSync(storePath, JSON.stringify(rawStore, null, 2), 'utf8');

  mockHost.requestedConversationIds.length = 0;
  const syncResp = await client.callTool({ name: 'sync_runs_status', arguments: {} });
  assertNoSnapshot(syncResp, 'sync_runs_status');
  assert.equal(syncResp.structuredContent.syncReport.available, true);
  assert.equal(syncResp.structuredContent.syncReport.checked, 2);
  assert.equal(syncResp.structuredContent.syncReport.updated, 2);

  const syncedIds = syncResp.structuredContent.updatedRuns.map((r) => r.id).sort();
  assert.deepEqual(syncedIds, [localRun.id, 'run_legacy_sync'].sort());
  assert.deepEqual(
    [...mockHost.requestedConversationIds].sort(),
    ['conv-legacy-run', 'conv-local-run'],
  );

  const snapAfterSync = (
    await client.callTool({
      name: 'get_board_snapshot',
      arguments: { featureId: alphaFeat.id },
    })
  ).structuredContent;
  const foreignMachineRun = snapAfterSync.runs.find((r) => r.id === 'run_foreign_machine');
  const foreignOwnerRun = snapAfterSync.runs.find((r) => r.id === 'run_foreign_owner');
  assert.equal(foreignMachineRun.status, 'running');
  assert.equal(foreignMachineRun.version, 1);
  assert.equal(foreignOwnerRun.status, 'running');
  assert.equal(foreignOwnerRun.version, 1);
  console.log('9. Local vs shared run ownership isolation (sync_runs_status) PASSED');

  // -------------------------------------------------------------------------
  // 10. Export / Import JSON round-trip
  // -------------------------------------------------------------------------
  const exportResp = await client.callTool({ name: 'export_board_json', arguments: {} });
  const exportedJson = String(exportResp.structuredContent.json ?? '');
  const exportedBackup = exportResp.structuredContent.backup;
  assert.ok(exportedBackup.features.length >= 3, 'Expected exported features');

  const importMergeResp = await client.callTool({
    name: 'import_board_json',
    arguments: { json: exportedJson, mode: 'merge' },
  });
  assert.equal(importMergeResp.structuredContent.featuresCount, exportedBackup.features.length);

  const importReplaceResp = await client.callTool({
    name: 'import_board_json',
    arguments: { json: exportedJson, mode: 'replace' },
  });
  assert.equal(importReplaceResp.structuredContent.featuresCount, exportedBackup.features.length);
  assert.equal(importReplaceResp.structuredContent.tasksCount, exportedBackup.tasks.length);
  assert.equal(importReplaceResp.structuredContent.runsCount, exportedBackup.runs.length);
  console.log('10. Export / Import JSON round-trip (merge & replace) PASSED');

  // -------------------------------------------------------------------------
  // 11. Progressive disclosure Context Pack (mode="index"), get_task_detail & search_storyline
  // -------------------------------------------------------------------------
  const indexPackResp = await client.callTool({
    name: 'get_feature_context_pack',
    arguments: { featureId: feat.id, mode: 'index', maxDoneTasks: 50 },
  });
  assert.ok(!indexPackResp.isError, 'get_feature_context_pack(index) failed');
  assert.equal(indexPackResp.structuredContent.mode, 'index');
  const indexPackText = String(indexPackResp.structuredContent.markdown ?? '');
  assert.ok(indexPackText.includes('Iterations Index'), 'Index context pack missing Iterations Index header');
  assert.ok(indexPackText.includes(task1.id), 'Index context pack missing task1 ID');
  assert.ok(indexPackText.includes(task1.title), 'Index context pack missing task1 title');
  assert.equal(
    indexPackText.includes('已接入回调验签与幂等入库，单测通过'),
    false,
    'Index context pack must omit full task summary when not focused',
  );
  assert.ok(
    indexPackText.includes('get_task_detail'),
    'Index context pack must hint get_task_detail for on-demand expansion',
  );

  const taskDetailResp = await client.callTool({
    name: 'get_task_detail',
    arguments: { taskId: task1.id },
  });
  assertNoSnapshot(taskDetailResp, 'get_task_detail(task1)');
  assert.equal(taskDetailResp.structuredContent.task.id, task1.id);
  assert.equal(
    taskDetailResp.structuredContent.task.summary,
    '已接入回调验签与幂等入库，单测通过',
  );
  assert.equal(taskDetailResp.structuredContent.feature.id, feat.id);
  assert.ok(Array.isArray(taskDetailResp.structuredContent.runs));

  const alphaDetailResp = await client.callTool({
    name: 'get_task_detail',
    arguments: { taskId: alphaTask.id },
  });
  assertNoSnapshot(alphaDetailResp, 'get_task_detail(alphaTask)');
  assert.equal(alphaDetailResp.structuredContent.task.id, alphaTask.id);
  assert.equal(alphaDetailResp.structuredContent.feature.id, alphaFeat.id);
  assert.ok(
    alphaDetailResp.structuredContent.runs.some((r) => r.id === localRun.id),
    'get_task_detail must return linked active runs',
  );

  const searchAllResp = await client.callTool({
    name: 'search_storyline',
    arguments: { query: '退款' },
  });
  assertNoSnapshot(searchAllResp, 'search_storyline(query)');
  const searchAllHits = searchAllResp.structuredContent.hits;
  assert.ok(Array.isArray(searchAllHits) && searchAllHits.length >= 2, 'Expected feature & task hits');
  assert.equal(
    searchAllHits.some((h) => h.entityType === 'feature' && h.featureId === feat.id),
    true,
    'search_storyline must match feature',
  );
  assert.equal(
    searchAllHits.some((h) => h.entityType === 'task' && h.taskId === task1.id),
    true,
    'search_storyline must match task',
  );
  for (let i = 0; i < searchAllHits.length; i += 1) {
    assert.ok(typeof searchAllHits[i].score === 'number' && searchAllHits[i].score > 0);
    assert.ok(typeof searchAllHits[i].snippet === 'string' && searchAllHits[i].snippet.length > 0);
    if (i > 0) {
      assert.ok(
        searchAllHits[i - 1].score >= searchAllHits[i].score,
        'search_storyline hits must be sorted by descending score',
      );
    }
  }

  const searchByProjectOk = (
    await client.callTool({
      name: 'search_storyline',
      arguments: { query: '退款', project: 'payments' },
    })
  ).structuredContent.hits;
  assert.ok(searchByProjectOk.length >= 2, 'project filter should keep matching project hits');

  const searchByProjectNone = (
    await client.callTool({
      name: 'search_storyline',
      arguments: { query: '退款', project: 'proj-alpha' },
    })
  ).structuredContent.hits;
  assert.equal(searchByProjectNone.length, 0, 'project filter should exclude non-matching projects');

  const searchByReleaseOk = (
    await client.callTool({
      name: 'search_storyline',
      arguments: { query: '退款', release: 'v7.1.0-sp1' },
    })
  ).structuredContent.hits;
  assert.equal(searchByReleaseOk.length, 1);
  assert.equal(searchByReleaseOk[0].entityType, 'task');
  assert.equal(searchByReleaseOk[0].taskId, task1.id);
  assert.equal(searchByReleaseOk[0].release, 'v7.1.0-sp1');

  const searchByReleaseNone = (
    await client.callTool({
      name: 'search_storyline',
      arguments: { query: '退款', release: 'v9.9.9' },
    })
  ).structuredContent.hits;
  assert.equal(searchByReleaseNone.length, 0, 'release filter should exclude non-matching releases');
  console.log('11. Progressive disclosure Context Pack (index), get_task_detail & search_storyline PASSED');

  // -------------------------------------------------------------------------
  // 12. Unlinked local conversation discovery, dismissal & batch assignment
  // -------------------------------------------------------------------------
  const listUnlinkedResp = await client.callTool({
    name: 'list_unlinked_conversations',
    arguments: { limit: 10 },
  });
  assert.ok(!listUnlinkedResp.isError, 'list_unlinked_conversations returned error');
  assert.equal(typeof listUnlinkedResp.structuredContent.available, 'boolean');
  assert.ok(Array.isArray(listUnlinkedResp.structuredContent.unlinked));

  const dismissResp = await client.callTool({
    name: 'dismiss_unlinked_conversations',
    arguments: { conversationIds: ['conv-smoke-dismiss-01'] },
  });
  assert.ok(!dismissResp.isError, 'dismiss_unlinked_conversations returned error');
  assert.equal(dismissResp.structuredContent.dismissedCount, 1);
  assert.ok(dismissResp.structuredContent.totalDismissed >= 1);

  const applyResp = await client.callTool({
    name: 'apply_conversation_assignments',
    arguments: {
      assignments: [
        {
          conversationId: 'conv-smoke-triage-new-1',
          conversationTitle: '实现未关联会话收件箱',
          action: 'new_feature',
          featureTitle: '本地会话智能归档',
          project: 'storyline',
          taskTitle: '收件箱弹窗与批量归档',
        },
        {
          conversationId: 'conv-smoke-triage-attach-1',
          conversationTitle: '补充退款幂等单测',
          action: 'attach_feature',
          featureId: feat.id,
          taskTitle: 'v2 补充退款幂等单测',
        },
        {
          conversationId: 'conv-smoke-triage-skip-1',
          conversationTitle: '临时杂谈',
          action: 'skip',
        },
      ],
    },
  });
  assert.ok(!applyResp.isError, `apply_conversation_assignments failed: ${JSON.stringify(applyResp)}`);
  const applyData = applyResp.structuredContent;
  assert.equal(applyData.createdFeatures, 1);
  assert.equal(applyData.createdTasks, 2);
  assert.equal(applyData.linkedRuns, 2);
  assert.equal(applyData.dismissed, 1);
  assert.ok(applyData.snapshot && Array.isArray(applyData.snapshot.features));

  const createdTriageFeat = applyData.snapshot.features.find(
    (f) => f.title === '本地会话智能归档' && f.project === 'storyline',
  );
  assert.ok(createdTriageFeat, 'apply_conversation_assignments must create new feature');
  assert.equal(
    applyData.snapshot.runs.some(
      (r) => r.conversationId === 'conv-smoke-triage-new-1' && r.featureId === createdTriageFeat.id,
    ),
    true,
    'apply_conversation_assignments must link run to newly created feature',
  );
  assert.equal(
    applyData.snapshot.runs.some(
      (r) => r.conversationId === 'conv-smoke-triage-attach-1' && r.featureId === feat.id,
    ),
    true,
    'apply_conversation_assignments must attach run to existing feature',
  );

  const ignoredPath = path.join(mainDir, 'ignored-conversations.json');
  assert.equal(fs.existsSync(ignoredPath), true, 'ignored-conversations.json must be created');
  const ignoredList = JSON.parse(fs.readFileSync(ignoredPath, 'utf8'));
  assert.ok(ignoredList.includes('conv-smoke-dismiss-01'), 'dismissed ID must persist');
  assert.ok(ignoredList.includes('conv-smoke-triage-skip-1'), 'skipped ID must persist');
  console.log('12. Unlinked conversation discovery, dismissal & batch assignment PASSED');

  console.log('ALL STORYLINE FOUNDATION SMOKE TESTS PASSED');
} finally {
  if (legacyClient) await legacyClient.close();
  if (client) await client.close();
  await mockHost.close();
  fs.rmSync(smokeDataDir, { recursive: true, force: true });
}

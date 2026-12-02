import fs from 'node:fs';
import path from 'node:path';
import { resolveLocalActorContext } from './storeInterface.js';
import type { ActorContext, PublicSyncServerConfig, SyncServerConfig } from './types.js';

const SYNC_CONFIG_FILENAME = 'sync-config.json';

export function normalizeSyncServerUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  return rawUrl.trim().replace(/\/+$/, '');
}

function normalizeOptionalIdentityField(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeSyncServerConfig(raw: Partial<SyncServerConfig>): SyncServerConfig {
  const serverUrl = normalizeSyncServerUrl(raw.serverUrl);
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  const userId = normalizeOptionalIdentityField(raw.userId);
  const displayName = normalizeOptionalIdentityField(raw.displayName);

  return {
    enabled: Boolean(raw.enabled),
    serverUrl,
    token,
    ...(userId ? { userId } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

function buildDefaultSyncConfigFromEnv(): SyncServerConfig {
  const serverUrl = normalizeSyncServerUrl(process.env.STORYLINE_SERVER_URL);
  const token = (process.env.STORYLINE_SERVER_TOKEN ?? '').trim();
  return {
    enabled: Boolean(serverUrl),
    serverUrl,
    token,
  };
}

function writeSyncConfigFileAtomically(filePath: string, serialized: string): void {
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, serialized, 'utf8');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY') {
        throw err;
      }
    }
  }
  // Windows fallback when AV/indexer transiently locks target during atomic rename.
  fs.writeFileSync(filePath, serialized, 'utf8');
  fs.rmSync(tempPath, { force: true });
}

export function getSyncConfigFilePath(dataDir: string): string {
  return path.join(dataDir, SYNC_CONFIG_FILENAME);
}

export function loadSyncConfig(dataDir: string): SyncServerConfig {
  const configPath = getSyncConfigFilePath(dataDir);
  if (!fs.existsSync(configPath)) {
    return buildDefaultSyncConfigFromEnv();
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SyncServerConfig>;
    return normalizeSyncServerConfig(parsed ?? {});
  } catch {
    return buildDefaultSyncConfigFromEnv();
  }
}

export function saveSyncConfig(dataDir: string, config: SyncServerConfig): SyncServerConfig {
  fs.mkdirSync(dataDir, { recursive: true });
  const normalized = normalizeSyncServerConfig(config);
  const configPath = getSyncConfigFilePath(dataDir);
  writeSyncConfigFileAtomically(configPath, JSON.stringify(normalized, null, 2));
  return normalized;
}

export function toPublicSyncConfig(config: SyncServerConfig): PublicSyncServerConfig {
  return {
    enabled: config.enabled,
    serverUrl: config.serverUrl,
    hasToken: config.token.trim().length > 0,
    ...(config.userId ? { userId: config.userId } : {}),
    ...(config.displayName ? { displayName: config.displayName } : {}),
  };
}

export function resolveEffectiveActorContext(config: SyncServerConfig): ActorContext {
  const baseActor = resolveLocalActorContext();
  const configuredUserId = normalizeOptionalIdentityField(config.userId);
  const configuredDisplayName = normalizeOptionalIdentityField(config.displayName);

  const userId = configuredUserId ?? baseActor.userId;
  const displayName =
    configuredDisplayName ??
    (configuredUserId && !process.env.STORYLINE_USER_NAME?.trim()
      ? configuredUserId
      : baseActor.displayName);

  return {
    userId,
    displayName,
    machineId: baseActor.machineId,
  };
}

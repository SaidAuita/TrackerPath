import { bi } from '../core/i18n';
import { assertOriginPermission } from '../core/permissions';
import type { ServerProfile, ServiceControlAction } from '../core/types';

export interface NasVolumeStat {
  path: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
}

export interface NasAgentHealth {
  ok: boolean;
  version: string;
  postgresOk: boolean;
  downloadStationRunning?: boolean;
  volumes: string[];
  volumeStats?: NasVolumeStat[];
}

export interface NasMoveItem {
  taskId: string;
  infoHash: string;
  title: string;
  oldDestination: string;
  newDestination: string;
  fileNames: string[];
}

export interface NasMoveBatchResponse {
  ok: boolean;
  moved: number;
  failed: number;
  restartedDownloadStation: boolean;
  errors: string[];
}

export interface NasDeleteFilesRequest {
  taskId?: string;
  destination: string;
  title: string;
  fileNames: string[];
}

export interface NasDeleteBatchResponse {
  ok: boolean;
  deleted: number;
  failed: number;
  errors: string[];
}

export interface NasDsControlResponse {
  ok: boolean;
  action: ServiceControlAction;
  downloadStationRunning: boolean;
}

export interface NasCheckMissingResponse {
  ok: boolean;
  missingTaskIds: string[];
  checked: number;
}

function cleanAgentUrl(url?: string): string {
  return (url ?? '').trim().replace(/\/+$/, '');
}

async function callAgent<T>(
  server: ServerProfile,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
  timeoutMs = 60000,
): Promise<T> {
  const baseUrl = cleanAgentUrl(server.nasAgentUrl);
  if (!baseUrl) {
    throw new Error(bi('NAS Agent URL is not configured in Synology server settings', 'Не указан URL NAS-агента в настройках сервера Synology'));
  }
  await assertOriginPermission(baseUrl);

  const headers: Record<string, string> = {};
  if (server.nasAgentToken?.trim()) {
    headers['X-TrackerPath-Token'] = server.nasAgentToken.trim();
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await resp.text();
    let parsed: Record<string, any> = {};
    try {
      parsed = JSON.parse(text) as Record<string, any>;
    } catch {
      // non-json response
    }
    if (!resp.ok && resp.status !== 207) {
      throw new Error(String(parsed.error || `NAS Agent HTTP ${resp.status}: ${text.slice(0, 140)}`));
    }
    if (resp.status !== 207 && parsed.ok === false && !Array.isArray(parsed.errors)) {
      throw new Error(String(parsed.error || bi('NAS Agent error', 'Ошибка NAS-агента')));
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(bi('NAS Agent request timed out', 'Таймаут ответа NAS-агента'));
    }
    if (err instanceof TypeError) {
      throw new Error(bi(`Cannot reach NAS Agent (${baseUrl})`, `Нет связи с NAS-агентом (${baseUrl})`));
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export const nasAgentClient = {
  isConfigured(server: ServerProfile): boolean {
    return cleanAgentUrl(server.nasAgentUrl).length > 0;
  },

  checkHealth(server: ServerProfile): Promise<NasAgentHealth> {
    return callAgent<NasAgentHealth>(server, '/health', 'GET', undefined, 8000);
  },

  moveBatch(server: ServerProfile, items: NasMoveItem[]): Promise<NasMoveBatchResponse> {
    return callAgent<NasMoveBatchResponse>(server, '/move-batch', 'POST', { items }, 120000);
  },

  deleteFiles(server: ServerProfile, payload: NasDeleteFilesRequest): Promise<{ ok: boolean; deletedItems: string[] }> {
    return callAgent<{ ok: boolean; deletedItems: string[] }>(server, '/delete-files', 'POST', payload, 30000);
  },

  deleteBatch(server: ServerProfile, items: NasDeleteFilesRequest[]): Promise<NasDeleteBatchResponse> {
    return callAgent<NasDeleteBatchResponse>(server, '/delete-batch', 'POST', { items }, 120000);
  },

  controlDownloadStation(server: ServerProfile, action: ServiceControlAction): Promise<NasDsControlResponse> {
    return callAgent<NasDsControlResponse>(server, '/ds/control', 'POST', { action }, 110000);
  },

  checkMissingFiles(server: ServerProfile, items: NasDeleteFilesRequest[]): Promise<NasCheckMissingResponse> {
    return callAgent<NasCheckMissingResponse>(server, '/check-missing', 'POST', { items }, 45000);
  },
};

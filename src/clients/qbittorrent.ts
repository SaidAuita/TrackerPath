import { bi } from '../core/i18n';
import { normalizeQbitPath } from '../core/path-engine';
import { assertOriginPermission } from '../core/permissions';
import type {
  AddTorrentParams,
  AddTorrentResult,
  BatchActionResult,
  BatchTaskDescriptor,
  ClientDiagnostics,
  RemoteTask,
  RemoteTaskStatus,
  ServerProfile,
  VolumeSpaceInfo,
} from '../core/types';

function cleanBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function mapQbitState(state: string, progress: number): RemoteTaskStatus {
  switch (state.toLowerCase()) {
    case 'error':
    case 'missingfiles':
      return 'error';
    case 'uploading':
    case 'stalledup':
    case 'queuedup':
    case 'checkingup':
    case 'forcedup':
      return 'seeding';
    case 'pausedup':
    case 'stoppedup':
      return 'completed';
    case 'queueddl':
    case 'pauseddl':
    case 'stoppeddl':
      return progress >= 0.9999 ? 'completed' : 'paused';
    case 'moving':
      return 'moving';
    case 'downloading':
    case 'forceddl':
    case 'metadl':
    case 'stalleddl':
    case 'allocating':
    case 'checkingdl':
    case 'checkingresumedata':
      return 'downloading';
    default:
      return progress >= 0.9999 ? 'completed' : 'downloading';
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 15000): Promise<Response> {
  await assertOriginPermission(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      credentials: 'include',
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(
        bi(
          `Connection to qBittorrent timed out (${url})`,
          `Таймаут подключения к qBittorrent (${url})`,
        ),
      );
    }
    if (err instanceof TypeError) {
      const origin = (() => {
        try {
          return new URL(url).origin;
        } catch {
          return url;
        }
      })();
      throw new Error(
        bi(
          `Cannot reach qBittorrent (${origin}): client is offline or URL/port is invalid`,
          `Нет связи с qBittorrent (${origin}): клиент не запущен или неверный адрес/порт`,
        ),
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function authenticate(server: ServerProfile): Promise<void> {
  const baseUrl = cleanBaseUrl(server.baseUrl);
  if (!baseUrl) throw new Error(bi('Specify qBittorrent WebUI URL', 'Укажите URL WebUI qBittorrent'));

  if (!server.username.trim() && !server.password) {
    const probe = await fetchWithTimeout(`${baseUrl}/api/v2/app/version`, { method: 'GET' }, 8000);
    if (probe.ok) return;
    if (probe.status === 403 || probe.status === 401) {
      throw new Error(
        bi(
          'qBittorrent requires username/password (or CSRF/IP filter is enabled)',
          'qBittorrent требует логин и пароль (или включён CSRF/IP-фильтр)',
        ),
      );
    }
  }

  const form = new URLSearchParams();
  form.set('username', server.username.trim());
  form.set('password', server.password);

  const resp = await fetchWithTimeout(`${baseUrl}/api/v2/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });

  const text = (await resp.text()).trim();
  if (!resp.ok) {
    // If password is empty, check if subnet/localhost auth bypass is active
    if (!server.password) {
      const probe = await fetchWithTimeout(`${baseUrl}/api/v2/app/version`, { method: 'GET' }, 8000).catch(
        () => null,
      );
      if (probe?.ok) return;
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(
        bi(
          `qBittorrent login failed (HTTP ${resp.status}). Check Origin/CSRF in WebUI (Settings -> Web UI -> disable CSRF).`,
          `Ошибка входа qBittorrent (HTTP ${resp.status}). Проверьте Origin/CSRF в WebUI (Настройки -> Веб-интерфейс -> отключить CSRF).`,
        ),
      );
    }
    throw new Error(bi(`qBittorrent login failed (HTTP ${resp.status})`, `Ошибка входа qBittorrent (HTTP ${resp.status})`));
  }
  if (text.toLowerCase() !== 'ok.') {
    if (!server.password) {
      const probe = await fetchWithTimeout(`${baseUrl}/api/v2/app/version`, { method: 'GET' }, 8000).catch(
        () => null,
      );
      if (probe?.ok) return;
    }
    throw new Error(bi(`Invalid qBittorrent username or password (${text})`, `Неверный логин или пароль qBittorrent (${text})`));
  }
}

async function executeWithAuthRetry(
  server: ServerProfile,
  pathWithQuery: string,
  initFactory: () => RequestInit,
): Promise<Response> {
  const baseUrl = cleanBaseUrl(server.baseUrl);
  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await fetchWithTimeout(`${baseUrl}${pathWithQuery}`, initFactory());
    if ((resp.status === 403 || resp.status === 401) && attempt === 0) {
      await authenticate(server);
      continue;
    }
    if (!resp.ok) {
      const text = (await resp.text()).slice(0, 140);
      if (resp.status === 403 || resp.status === 401) {
        throw new Error(
          bi(
            `qBittorrent HTTP ${resp.status}. If credentials are valid, disable CSRF protection in Settings -> Web UI for extension requests.`,
            `qBittorrent HTTP ${resp.status}. Если логин/пароль верны, отключите CSRF-проверку в Настройки -> Web UI для запросов из расширения.`,
          ),
        );
      }
      throw new Error(`qBittorrent HTTP ${resp.status}: ${text}`);
    }
    return resp;
  }
  throw new Error(bi('Failed to execute qBittorrent request', 'Не удалось выполнить запрос к qBittorrent'));
}

async function ensureCategory(server: ServerProfile, category: string): Promise<void> {
  if (!category.trim()) return;
  try {
    const form = new URLSearchParams();
    form.set('category', category.trim());
    form.set('savePath', '');
    await executeWithAuthRetry(server, '/api/v2/torrents/createCategory', () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }));
  } catch {
    // Category might already exist (HTTP 409) or creation restricted — non-fatal
  }
}

export const qbittorrentClient = {
  async testConnection(server: ServerProfile): Promise<ClientDiagnostics> {
    await authenticate(server);
    const verResp = await executeWithAuthRetry(server, '/api/v2/app/version', () => ({ method: 'GET' }));
    const appVersion = (await verResp.text()).trim();

    let apiVersion = '';
    try {
      const apiResp = await executeWithAuthRetry(server, '/api/v2/app/webapiVersion', () => ({ method: 'GET' }));
      apiVersion = (await apiResp.text()).trim();
    } catch {
      // ignore
    }

    const tasks = await this.listTasks(server);
    const rootHint = server.defaultRootPath.trim() || bi('not set', 'не задан');
    return {
      ok: true,
      clientVersion: `qBittorrent ${appVersion || 'OK'}`,
      apiVersion: apiVersion ? `Web API ${apiVersion}` : 'Web API v2',
      taskCount: tasks.length,
      message: bi(
        `Connected: qBittorrent ${appVersion}${apiVersion ? ` (API ${apiVersion})` : ''} • tasks: ${tasks.length} • root: ${rootHint}`,
        `Подключено: qBittorrent ${appVersion}${apiVersion ? ` (API ${apiVersion})` : ''} • задач: ${tasks.length} • корень: ${rootHint}`,
      ),
    };
  },

  async addTorrent(params: AddTorrentParams): Promise<AddTorrentResult> {
    const cleanSavePath = normalizeQbitPath(params.targetPath);
    if (!cleanSavePath) {
      throw new Error(bi('qBittorrent save path is empty', 'Конечный путь сохранения qBittorrent пуст'));
    }

    await authenticate(params.server);

    const hashLower = params.infoHashHint?.trim().toLowerCase() ?? '';
    if (hashLower) {
      const existingList = await listQbitTasks(params.server, [hashLower]).catch(() => [] as RemoteTask[]);
      const existing = existingList.find((t) => t.infoHash.toLowerCase() === hashLower);
      if (existing) {
        return {
          remoteTaskId: existing.infoHash,
          infoHash: existing.infoHash,
          actualSavePath: existing.savePath || cleanSavePath,
          verified: true,
          alreadyExisted: true,
        };
      }
    }

    const category = (params.category ?? params.server.defaultCategory ?? '').trim();
    if (category) {
      await ensureCategory(params.server, category);
    }

    const resp = await executeWithAuthRetry(params.server, '/api/v2/torrents/add', () => {
      const fd = new FormData();
      fd.set('savepath', cleanSavePath);
      fd.set('autoTMM', 'false');
      fd.set('contentLayout', 'Original');
      fd.set('paused', String(params.paused));
      fd.set('stopped', String(params.paused));

      const tempPath = params.server.tempDownloadPath?.trim();
      if (tempPath) {
        fd.set('useDownloadPath', 'true');
        fd.set('downloadPath', normalizeQbitPath(tempPath));
      } else {
        // Download directly into the target directory without temporary move
        fd.set('useDownloadPath', 'false');
      }

      if (category) {
        fd.set('category', category);
      }

      if (params.torrentBytes) {
        const fileName = params.torrentFileName?.trim() || 'download.torrent';
        const blobCopy = new Uint8Array(params.torrentBytes);
        fd.set('torrents', new Blob([blobCopy], { type: 'application/x-bittorrent' }), fileName);
      } else if (params.magnetUrl) {
        fd.set('urls', params.magnetUrl.trim());
      } else {
        throw new Error(bi('Missing .torrent file or magnet link', 'Не передан .torrent файл или magnet-ссылка'));
      }
      return { method: 'POST', body: fd };
    });

    const respText = (await resp.text()).trim();
    if (respText.toLowerCase() === 'fails.') {
      throw new Error(
        bi(
          `qBittorrent rejected adding torrent (Fails.) — check path "${cleanSavePath}"`,
          `qBittorrent отклонил добавление (Fails.) — проверьте путь «${cleanSavePath}»`,
        ),
      );
    }

    let confirmed: RemoteTask | undefined;
    if (hashLower) {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
        const list = await listQbitTasks(params.server, [hashLower]).catch(() => [] as RemoteTask[]);
        confirmed = list.find((t) => t.infoHash.toLowerCase() === hashLower);
        if (confirmed) break;
      }
    }

    return {
      remoteTaskId: confirmed?.id || hashLower,
      infoHash: confirmed?.infoHash || hashLower,
      actualSavePath: confirmed?.savePath || cleanSavePath,
      verified: Boolean(confirmed),
    };
  },

  async listTasks(server: ServerProfile, _includeDetails = false): Promise<RemoteTask[]> {
    return listQbitTasks(server);
  },

  async pauseTask(server: ServerProfile, hash: string): Promise<void> {
    const cleanHash = hash.trim().toLowerCase();
    const form = new URLSearchParams({ hashes: cleanHash });
    try {
      await executeWithAuthRetry(server, '/api/v2/torrents/pause', () => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      }));
    } catch (err) {
      if (err instanceof Error && err.message.includes('HTTP 404')) {
        // qBittorrent v5.0+ renamed pause -> stop
        await executeWithAuthRetry(server, '/api/v2/torrents/stop', () => ({
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        }));
      } else {
        throw err;
      }
    }
  },

  async resumeTask(server: ServerProfile, hash: string): Promise<void> {
    const cleanHash = hash.trim().toLowerCase();
    const form = new URLSearchParams({ hashes: cleanHash });
    try {
      await executeWithAuthRetry(server, '/api/v2/torrents/resume', () => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      }));
    } catch (err) {
      if (err instanceof Error && err.message.includes('HTTP 404')) {
        // qBittorrent v5.0+ renamed resume -> start
        await executeWithAuthRetry(server, '/api/v2/torrents/start', () => ({
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        }));
      } else {
        throw err;
      }
    }
  },

  async moveTasks(
    server: ServerProfile,
    tasks: BatchTaskDescriptor[],
    targetPath: string,
    category?: string,
  ): Promise<BatchActionResult> {
    const cleanLocation = normalizeQbitPath(targetPath);
    if (!cleanLocation) {
      throw new Error(bi('Empty qBittorrent target path', 'Пустой целевой путь qBittorrent'));
    }
    const hashes = tasks.map((t) => (t.infoHash || t.id).trim().toLowerCase()).filter(Boolean);
    if (hashes.length === 0) {
      const msg = bi('No tasks selected', 'Не выбраны задачи');
      return { ok: false, succeeded: 0, failed: 0, errors: [msg], message: msg };
    }
    const joined = hashes.join('|');

    // Keep autoTMM disabled so category does not override explicit savepath
    try {
      const autoForm = new URLSearchParams({ hashes: joined, enable: 'false' });
      await executeWithAuthRetry(server, '/api/v2/torrents/setAutoManagement', () => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: autoForm.toString(),
      }));
    } catch {
      // ignore if already disabled
    }

    const locForm = new URLSearchParams({ hashes: joined, location: cleanLocation });
    await executeWithAuthRetry(server, '/api/v2/torrents/setLocation', () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: locForm.toString(),
    }));

    if (category?.trim()) {
      await ensureCategory(server, category.trim());
      const catForm = new URLSearchParams({ hashes: joined, category: category.trim() });
      await executeWithAuthRetry(server, '/api/v2/torrents/setCategory', () => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: catForm.toString(),
      })).catch(() => undefined);
    }

    return {
      ok: true,
      succeeded: hashes.length,
      failed: 0,
      errors: [],
      message: bi(
        `Moved in qBittorrent: ${hashes.length} torrent(s) → ${cleanLocation}`,
        `Перемещено в qBittorrent: ${hashes.length} торрент(ов) → ${cleanLocation}`,
      ),
    };
  },

  async deleteTasks(
    server: ServerProfile,
    tasks: BatchTaskDescriptor[],
    deleteFiles: boolean,
  ): Promise<BatchActionResult> {
    const hashes = tasks.map((t) => (t.infoHash || t.id).trim().toLowerCase()).filter(Boolean);
    if (hashes.length === 0) {
      const msg = bi('No tasks selected', 'Не выбраны задачи');
      return { ok: false, succeeded: 0, failed: 0, errors: [msg], message: msg };
    }
    const form = new URLSearchParams({
      hashes: hashes.join('|'),
      deleteFiles: String(deleteFiles),
    });
    await executeWithAuthRetry(server, '/api/v2/torrents/delete', () => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }));
    return {
      ok: true,
      succeeded: hashes.length,
      failed: 0,
      errors: [],
      message: deleteFiles
        ? bi(`Deleted tasks and files: ${hashes.length}`, `Удалено задач и файлов: ${hashes.length}`)
        : bi(`Removed tasks from list: ${hashes.length}`, `Удалено задач из списка: ${hashes.length}`),
    };
  },

  async getVolumeSpace(server: ServerProfile): Promise<VolumeSpaceInfo[]> {
    const resp = await executeWithAuthRetry(server, '/api/v2/sync/maindata?rid=0', () => ({ method: 'GET' }));
    const data = (await resp.json()) as Record<string, any>;
    const free = Number(data?.server_state?.free_space_on_disk);
    if (!Number.isFinite(free) || free < 0) return [];
    return [
      {
        label: server.defaultRootPath?.trim() || 'Disk',
        freeBytes: free,
      },
    ];
  },
};

function extractTrackerDomain(rawTracker: string): string {
  try {
    return new URL(rawTracker).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

async function listQbitTasks(server: ServerProfile, hashes?: string[]): Promise<RemoteTask[]> {
  const suffix =
    hashes && hashes.length > 0
      ? `?hashes=${encodeURIComponent(hashes.map((h) => h.trim().toLowerCase()).join('|'))}`
      : '';
  const resp = await executeWithAuthRetry(server, `/api/v2/torrents/info${suffix}`, () => ({ method: 'GET' }));
  const raw = (await resp.json()) as Array<Record<string, any>>;
  return raw.map((item) => {
    const total = Number(item.total_size || item.size || 0) || 0;
    const progress = Math.min(1, Math.max(0, Number(item.progress ?? 0) || 0));
    const state = String(item.state ?? '');
    const status = mapQbitState(state, progress);
    const addedOn = Number(item.added_on ?? 0) || 0;
    const completionOn = Number(item.completion_on ?? 0) || 0;
    const lastActivity = Number(item.last_activity ?? 0) || 0;
    const seedingTime = Number(item.seeding_time ?? 0) || 0;
    const uploaded = Math.max(0, Number(item.uploaded ?? 0) || 0);
    const ratio = Number.isFinite(Number(item.ratio)) ? Number(item.ratio) : total > 0 ? uploaded / total : 0;
    const trackerDomain = extractTrackerDomain(String(item.tracker ?? ''));
    const numComplete = Number(item.num_complete);
    const numIncomplete = Number(item.num_incomplete);
    const numSeeds = Number(item.num_seeds);
    const numLeechs = Number(item.num_leechs);

    return {
      id: String(item.hash ?? '').toLowerCase(),
      infoHash: String(item.hash ?? '').toLowerCase(),
      title: String(item.name ?? ''),
      savePath: String(item.save_path ?? ''),
      status,
      progress,
      totalBytes: total,
      downloadedBytes: Math.max(0, Number(item.downloaded ?? 0) || 0),
      uploadedBytes: uploaded,
      ratio,
      downloadSpeedBps: Math.max(0, Number(item.dlspeed ?? 0) || 0),
      uploadSpeedBps: Math.max(0, Number(item.upspeed ?? 0) || 0),
      addedAtMs: addedOn > 0 ? addedOn * 1000 : 0,
      completedAtMs: completionOn > 0 ? completionOn * 1000 : 0,
      lastActivityMs: lastActivity > 0 ? lastActivity * 1000 : 0,
      seedingTimeSec: seedingTime > 0 ? seedingTime : 0,
      trackerDomain: trackerDomain || undefined,
      trackerSeeds: Number.isFinite(numComplete) && numComplete >= 0 ? numComplete : numSeeds >= 0 ? numSeeds : undefined,
      trackerPeers:
        Number.isFinite(numIncomplete) && numIncomplete >= 0 ? numIncomplete : numLeechs >= 0 ? numLeechs : undefined,
      errorMessage: status === 'error' ? bi(`qBittorrent error: ${state}`, `Ошибка qBittorrent: ${state}`) : undefined,
    };
  });
}

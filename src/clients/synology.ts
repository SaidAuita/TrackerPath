import { bi } from '../core/i18n';
import { normalizeSynologyDestination } from '../core/path-engine';
import { assertOriginPermission } from '../core/permissions';
import { extractMagnetInfo } from '../core/torrent-parser';
import type {
  AddTorrentParams,
  AddTorrentResult,
  BatchActionResult,
  BatchTaskDescriptor,
  ClientDiagnostics,
  RemoteTask,
  RemoteTaskStatus,
  ServerProfile,
  ServiceControlAction,
  ServiceControlResult,
  ServiceControlStatus,
  VolumeSpaceInfo,
} from '../core/types';
import { nasAgentClient, type NasAgentHealth } from './nas-agent';

interface SynoEndpointInfo {
  name: string;
  path: string;
  minVersion: number;
  maxVersion: number;
}

interface SynoSession {
  sid: string;
  synoToken: string;
  apis: Record<string, SynoEndpointInfo>;
  apisQueried: boolean;
}

const API_AUTH = 'SYNO.API.Auth';
const API_DS1_TASK = 'SYNO.DownloadStation.Task';
const API_DS2_TASK = 'SYNO.DownloadStation2.Task';
const API_FS_CREATE_FOLDER = 'SYNO.FileStation.CreateFolder';
const API_FS_LIST = 'SYNO.FileStation.List';

const SESSION_EXPIRED_CODES = new Set([105, 106, 107, 119]);

const sessionCache = new Map<string, SynoSession>();
const healthInFlight = new Map<string, Promise<NasAgentHealth | null>>();

function getAgentHealthSafe(server: ServerProfile): Promise<NasAgentHealth | null> {
  if (!nasAgentClient.isConfigured(server)) return Promise.resolve(null);
  const key = server.id || cleanBaseUrl(server.nasAgentUrl ?? server.baseUrl);
  const existing = healthInFlight.get(key);
  if (existing) return existing;
  const req = nasAgentClient
    .checkHealth(server)
    .catch(() => null)
    .finally(() => {
      healthInFlight.delete(key);
    });
  healthInFlight.set(key, req);
  return req;
}

function cleanBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function escapeJsonStr(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatSynoAuthError(code: number): string {
  switch (code) {
    case 400:
      return bi('Synology: invalid username or password (code 400)', 'Synology: неверный логин или пароль (код 400)');
    case 401:
      return bi('Synology: account disabled (code 401)', 'Synology: учётная запись отключена (код 401)');
    case 402:
      return bi('Synology: insufficient user permissions (code 402)', 'Synology: недостаточно прав у пользователя (код 402)');
    case 403:
      return bi(
        'Synology: 2FA code required (use a dedicated API user without 2FA)',
        'Synology: требуется код 2FA (используйте отдельного пользователя без 2FA для API)',
      );
    case 404:
      return bi('Synology: invalid 2FA code (code 404)', 'Synology: неверный код 2FA (код 404)');
    case 407:
      return bi('Synology: IP blocked by DSM auto-block (code 407)', 'Synology: IP заблокирован автоблокировкой DSM (код 407)');
    default:
      return bi(`Synology: auth error (code ${code})`, `Synology: ошибка авторизации (код ${code})`);
  }
}

function formatSynoTaskError(code: number): string {
  switch (code) {
    case 105:
    case 106:
    case 107:
    case 119:
      return bi(`Synology: session expired (code ${code})`, `Synology: сессия истекла (код ${code})`);
    case 400:
      return bi('Synology: failed to upload .torrent file (code 400)', 'Synology: не удалось загрузить файл торрента (код 400)');
    case 401:
      return bi('Synology: maximum task limit reached (code 401)', 'Synology: максимальное число задач (код 401)');
    case 402:
    case 406:
      return bi(
        'Synology: destination folder not found or permission denied (code 406)',
        'Synology: папка назначения не найдена или нет прав (код 406)',
      );
    case 403:
      return bi('Synology: destination folder not specified (code 403)', 'Synology: целевая папка не задана (код 403)');
    case 404:
      return bi('Synology: invalid link or .torrent file (code 404)', 'Synology: неверная ссылка или файл .torrent (код 404)');
    case 405:
      return bi('Synology: task already exists in Download Station (code 405)', 'Synology: задача уже существует в Download Station (код 405)');
    case 408:
      return bi('Synology: destination folder does not exist (code 408)', 'Synology: указанная папка назначения не существует (код 408)');
    default:
      return bi(`Synology Download Station: error (code ${code})`, `Synology Download Station: ошибка (код ${code})`);
  }
}

function mapSynoStatus(rawStatus: string, progress: number): RemoteTaskStatus {
  switch (rawStatus.toLowerCase()) {
    case 'waiting':
    case 'filehosting_waiting':
      return 'queued';
    case 'downloading':
    case 'hash_checking':
    case 'extracting':
      return 'downloading';
    case 'paused':
      return progress >= 0.9999 ? 'completed' : 'paused';
    case 'seeding':
      return 'seeding';
    case 'finished':
    case 'finishing':
      return 'completed';
    case 'error':
      return 'error';
    default:
      return progress >= 0.9999 ? 'completed' : 'downloading';
  }
}

async function fetchJsonWithTimeout(url: string, init?: RequestInit, timeoutMs = 15000): Promise<Record<string, any>> {
  await assertOriginPermission(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...init, signal: controller.signal, credentials: 'omit' });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`Synology HTTP ${resp.status}: ${text.slice(0, 140)}`);
    }
    return JSON.parse(text) as Record<string, any>;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(bi('Connection to Synology NAS timed out', 'Таймаут подключения к Synology NAS'));
    }
    if (err instanceof TypeError) {
      throw new Error(
        bi(
          `Cannot reach Synology NAS (${url.split('/webapi')[0]}): server offline or unreachable`,
          `Нет связи с Synology NAS (${url.split('/webapi')[0]}): сервер недоступен или нет сети`,
        ),
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function queryApiInfo(baseUrl: string): Promise<{ apis: Record<string, SynoEndpointInfo>; ok: boolean }> {
  const query = [API_AUTH, API_DS1_TASK, API_DS2_TASK, API_FS_CREATE_FOLDER, API_FS_LIST].join(',');
  const url = `${baseUrl}/webapi/query.cgi?api=SYNO.API.Info&version=1&method=query&query=${encodeURIComponent(query)}`;
  try {
    const root = await fetchJsonWithTimeout(url, { method: 'GET' }, 15000);
    const data = root.data as Record<string, any> | undefined;
    if (!data) return { apis: {}, ok: false };
    const out: Record<string, SynoEndpointInfo> = {};
    for (const [name, info] of Object.entries(data)) {
      if (!info || typeof info !== 'object') continue;
      out[name] = {
        name,
        path: String(info.path || 'entry.cgi').replace(/^\/+/, ''),
        minVersion: Math.max(1, Number(info.minVersion) || 1),
        maxVersion: Math.max(1, Number(info.maxVersion) || 1),
      };
    }
    return { apis: out, ok: true };
  } catch {
    return { apis: {}, ok: false };
  }
}

function assertDownloadStationAvailable(session: SynoSession): void {
  if (session.apisQueried && !session.apis[API_DS1_TASK] && !session.apis[API_DS2_TASK]) {
    throw new Error(
      bi(
        'Download Station package is stopped or unavailable on Synology NAS (start it in DSM)',
        'Пакет Download Station остановлен или недоступен на Synology NAS (запустите его в DSM)',
      ),
    );
  }
}

async function ensureSession(server: ServerProfile, forceRefresh = false): Promise<SynoSession> {
  const baseUrl = cleanBaseUrl(server.baseUrl);
  if (!baseUrl) throw new Error(bi('Specify Synology NAS URL', 'Укажите URL Synology NAS'));
  const key = server.id || baseUrl;

  if (!forceRefresh) {
    const cached = sessionCache.get(key);
    if (cached) return cached;
  }

  const infoRes = await queryApiInfo(baseUrl);
  const apis = infoRes.apis;
  const authEp = apis[API_AUTH] ?? { name: API_AUTH, path: 'entry.cgi', minVersion: 1, maxVersion: 7 };
  const authVersion = Math.min(7, Math.max(1, authEp.maxVersion));

  const form = new URLSearchParams();
  form.set('api', API_AUTH);
  form.set('version', String(authVersion));
  form.set('method', 'login');
  form.set('account', server.username.trim());
  form.set('passwd', server.password);
  form.set('session', 'DownloadStation');
  form.set('format', 'sid');
  if (authVersion >= 3) {
    form.set('enable_syno_token', 'yes');
  }

  const root = await fetchJsonWithTimeout(`${baseUrl}/webapi/${authEp.path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  }, 35000);

  if (root.success !== true) {
    const code = Number(root.error?.code ?? -1);
    throw new Error(formatSynoAuthError(code));
  }

  const sid = String(root.data?.sid ?? '');
  const synoToken = String(root.data?.synotoken ?? '');
  if (!sid) throw new Error(bi('Synology did not return a session SID', 'Synology не вернула SID сессии'));

  const session: SynoSession = { sid, synoToken, apis, apisQueried: infoRes.ok };
  sessionCache.set(key, session);
  return session;
}

function buildSynoHeaders(session: SynoSession): Record<string, string> {
  const headers: Record<string, string> = {};
  if (session.synoToken) {
    headers['X-SYNO-TOKEN'] = session.synoToken;
  }
  return headers;
}

async function callSynoGet(
  server: ServerProfile,
  cgiPath: string,
  params: Record<string, string>,
  timeoutMs = 15000,
): Promise<Record<string, any>> {
  const baseUrl = cleanBaseUrl(server.baseUrl);
  const cacheKey = server.id || baseUrl;
  let session = await ensureSession(server, false);

  for (let attempt = 0; attempt < 2; attempt++) {
    const qs = new URLSearchParams({ ...params, _sid: session.sid });
    const url = `${baseUrl}/webapi/${cgiPath.replace(/^\/+/, '')}?${qs.toString()}`;
    let root: Record<string, any>;
    try {
      root = await fetchJsonWithTimeout(url, {
        method: 'GET',
        headers: buildSynoHeaders(session),
      }, timeoutMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt === 0 && (msg.includes('HTTP 403') || msg.includes('HTTP 404') || err instanceof SyntaxError)) {
        sessionCache.delete(cacheKey);
        session = await ensureSession(server, true);
        if (params.api?.startsWith('SYNO.DownloadStation')) {
          assertDownloadStationAvailable(session);
        }
        continue;
      }
      throw err;
    }

    if (root.success === true) return root;
    const code = Number(root.error?.code ?? -1);
    if (SESSION_EXPIRED_CODES.has(code) && attempt === 0) {
      sessionCache.delete(cacheKey);
      session = await ensureSession(server, true);
      continue;
    }
    throw new Error(formatSynoTaskError(code));
  }
  throw new Error(bi('Failed to execute GET request to Synology API', 'Не удалось выполнить GET-запрос к Synology API'));
}

async function callSynoPost(
  server: ServerProfile,
  cgiPath: string,
  bodyFactory: (session: SynoSession) => FormData | URLSearchParams,
): Promise<Record<string, any>> {
  const baseUrl = cleanBaseUrl(server.baseUrl);
  const cacheKey = server.id || baseUrl;
  let session = await ensureSession(server, false);

  for (let attempt = 0; attempt < 2; attempt++) {
    const url = `${baseUrl}/webapi/${cgiPath.replace(/^\/+/, '')}?_sid=${encodeURIComponent(session.sid)}`;
    const body = bodyFactory(session);
    const headers = buildSynoHeaders(session);
    if (body instanceof URLSearchParams) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const root = await fetchJsonWithTimeout(url, {
      method: 'POST',
      headers,
      body: body instanceof URLSearchParams ? body.toString() : body,
    });

    if (root.success === true) return root;
    const code = Number(root.error?.code ?? -1);
    if (SESSION_EXPIRED_CODES.has(code) && attempt === 0) {
      sessionCache.delete(cacheKey);
      session = await ensureSession(server, true);
      continue;
    }
    throw new Error(formatSynoTaskError(code));
  }
  throw new Error(bi('Failed to execute POST request to Synology API', 'Не удалось выполнить POST-запрос к Synology API'));
}

async function ensureDestinationFolder(
  server: ServerProfile,
  session: SynoSession,
  destination: string,
): Promise<boolean> {
  const clean = normalizeSynologyDestination(destination);
  const segments = clean.split('/').filter(Boolean);
  if (segments.length <= 1) return true; // Top shared folder must already exist

  const ep = session.apis[API_FS_CREATE_FOLDER];
  if (!ep) return false;
  const version = String(Math.min(2, Math.max(1, ep.maxVersion)));
  const parentPath = '/' + segments.slice(0, -1).join('/');
  const leafName = segments[segments.length - 1];

  const tryCreate = async (folderParent: string, name: string): Promise<boolean> => {
    try {
      await callSynoPost(server, ep.path, () => {
        const form = new URLSearchParams();
        form.set('api', ep.name);
        form.set('version', version);
        form.set('method', 'create');
        form.set('folder_path', `["${escapeJsonStr(folderParent)}"]`);
        form.set('name', `["${escapeJsonStr(name)}"]`);
        form.set('force_parent', 'true');
        return form;
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      // 1100 / 408 sometimes returned when folder already exists
      return msg.includes('1100') || msg.includes('408');
    }
  };

  if (await tryCreate(parentPath, leafName)) return true;

  // Step-by-step fallback from shared folder root
  let curParent = `/${segments[0]}`;
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    if (!(await tryCreate(curParent, seg))) {
      return false;
    }
    curParent = `${curParent}/${seg}`;
  }
  return true;
}

function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function parseTaskObject(obj: Record<string, any>): RemoteTask | null {
  const id = String(obj.id ?? '');
  if (!id) return null;
  const title = String(obj.title ?? '');
  const size = Number(obj.size ?? 0) || 0;
  const rawStatus = String(obj.status ?? '');
  const detail = obj.additional?.detail ?? {};
  const transfer = obj.additional?.transfer ?? {};
  const uri = String(detail.uri ?? '');
  const infoHash = extractMagnetInfo(uri).infoHash;
  const destination = normalizeSynologyDestination(String(detail.destination ?? ''));
  const downloaded = Number(transfer.size_downloaded ?? 0) || 0;
  const uploaded = Number(transfer.size_uploaded ?? 0) || 0;
  const dlSpeed = Number(transfer.speed_download ?? 0) || 0;
  const ulSpeed = Number(transfer.speed_upload ?? 0) || 0;
  const createTime = Number(detail.create_time ?? 0) || 0;
  const completedTime = Number(detail.completed_time ?? 0) || 0;
  const isFinished = rawStatus.toLowerCase() === 'finished' || rawStatus.toLowerCase() === 'seeding';
  const progress = isFinished ? 1 : size > 0 ? Math.min(1, Math.max(0, downloaded / size)) : 0;
  const status = mapSynoStatus(rawStatus, progress);
  const ratio = size > 0 ? uploaded / size : 0;

  let trackerDomain = '';
  let trackerStatus = '';
  let trackerSeeds: number | undefined;
  let trackerPeers: number | undefined;
  const trackers = Array.isArray(obj.additional?.tracker)
    ? (obj.additional.tracker as Array<Record<string, any>>)
    : [];
  if (trackers.length > 0) {
    const preferred =
      trackers.find((t) => String(t.status ?? '').toLowerCase() === 'working') ?? trackers[0];
    trackerDomain = extractDomain(String(preferred.url ?? ''));
    trackerStatus = String(preferred.status ?? '');
    const seeds = Number(preferred.seeds);
    const peers = Number(preferred.peers);
    if (Number.isFinite(seeds) && seeds >= 0) trackerSeeds = seeds;
    if (Number.isFinite(peers) && peers >= 0) trackerPeers = peers;
  }
  if (trackerSeeds === undefined) {
    const detailSeeds = Number(detail.seeders ?? detail.connected_seeders);
    if (Number.isFinite(detailSeeds) && detailSeeds >= 0) trackerSeeds = detailSeeds;
  }
  if (trackerPeers === undefined) {
    const detailPeers = Number(detail.leechers ?? detail.total_peers);
    if (Number.isFinite(detailPeers) && detailPeers >= 0) trackerPeers = detailPeers;
  }

  const rootContentNames: string[] = [];
  const files = Array.isArray(obj.additional?.file)
    ? (obj.additional.file as Array<Record<string, any>>)
    : [];
  const seenRoots = new Set<string>();
  for (const f of files) {
    const rawName = String(f.filename ?? f.name ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    const top = rawName.split('/')[0];
    if (top && top !== '.' && top !== '..' && !seenRoots.has(top)) {
      seenRoots.add(top);
      rootContentNames.push(top);
    }
  }

  return {
    id,
    infoHash,
    title,
    savePath: destination,
    status,
    progress,
    totalBytes: size,
    downloadedBytes: downloaded,
    uploadedBytes: uploaded,
    ratio,
    downloadSpeedBps: dlSpeed,
    uploadSpeedBps: ulSpeed,
    addedAtMs: createTime > 0 ? createTime * 1000 : 0,
    completedAtMs: completedTime > 0 ? completedTime * 1000 : 0,
    trackerDomain: trackerDomain || undefined,
    trackerStatus: trackerStatus || undefined,
    trackerSeeds,
    trackerPeers,
    rootContentNames: rootContentNames.length > 0 ? rootContentNames : undefined,
    errorMessage: status === 'error' ? String(obj.status_extra?.error_detail ?? bi('Synology task error', 'Ошибка задачи Synology')) : undefined,
  };
}

async function listTasksInternal(
  server: ServerProfile,
  session: SynoSession,
  includeDetails = false,
): Promise<RemoteTask[]> {
  assertDownloadStationAvailable(session);
  const ep = session.apis[API_DS1_TASK] ?? {
    name: API_DS1_TASK,
    path: 'DownloadStation/task.cgi',
    minVersion: 1,
    maxVersion: 3,
  };
  const version = String(Math.min(3, Math.max(1, ep.maxVersion)));
  const root = await callSynoGet(server, ep.path, {
    api: ep.name,
    version,
    method: 'list',
    additional: includeDetails ? 'detail,transfer,tracker,file' : 'detail,transfer',
  }, 35000);
  const tasks = Array.isArray(root.data?.tasks) ? (root.data.tasks as Record<string, any>[]) : [];
  return tasks.map(parseTaskObject).filter((t): t is RemoteTask => t !== null);
}

async function createTaskV2(
  server: ServerProfile,
  session: SynoSession,
  params: AddTorrentParams,
  destination: string,
  forceUrl: boolean,
): Promise<string> {
  const ep = session.apis[API_DS2_TASK] ?? {
    name: API_DS2_TASK,
    path: 'entry.cgi',
    minVersion: 2,
    maxVersion: 2,
  };
  const version = String(Math.min(2, Math.max(1, ep.maxVersion)));

  const root = await callSynoPost(server, ep.path, () => {
    const fd = new FormData();
    fd.set('api', ep.name);
    fd.set('version', version);
    fd.set('method', 'create');
    fd.set('destination', `"${escapeJsonStr(destination)}"`);
    fd.set('create_list', 'false');

    if (!forceUrl && params.torrentBytes) {
      const fileName = params.torrentFileName?.trim() || 'download.torrent';
      fd.set('type', '"file"');
      fd.set('file', '["torrent"]');
      fd.set('mtime', String(Date.now()));
      fd.set('size', String(params.torrentBytes.byteLength));
      const blobCopy = new Uint8Array(params.torrentBytes);
      fd.set('torrent', new Blob([blobCopy], { type: 'application/x-bittorrent' }), fileName);
    } else if (params.magnetUrl) {
      fd.set('type', '"url"');
      fd.set('url', `["${escapeJsonStr(params.magnetUrl.trim())}"]`);
    } else {
      throw new Error(bi('Missing .torrent file or magnet link', 'Отсутствует .torrent файл или magnet-ссылка'));
    }
    return fd;
  });

  const data = root.data ?? {};
  if (Array.isArray(data.task_id) && data.task_id.length > 0) return String(data.task_id[0]);
  if (typeof data.task_id === 'string') return data.task_id;
  if (Array.isArray(data.list_id) && data.list_id.length > 0) return String(data.list_id[0]);
  return '';
}

async function createTaskV1(
  server: ServerProfile,
  session: SynoSession,
  params: AddTorrentParams,
  destination: string,
  forceUrl: boolean,
): Promise<string> {
  const ep = session.apis[API_DS1_TASK] ?? {
    name: API_DS1_TASK,
    path: 'DownloadStation/task.cgi',
    minVersion: 1,
    maxVersion: 3,
  };

  const root = await callSynoPost(server, ep.path, (curSession) => {
    if (!forceUrl && params.torrentBytes) {
      const fileName = params.torrentFileName?.trim() || 'download.torrent';
      const fd = new FormData();
      fd.set('api', ep.name);
      fd.set('version', '1');
      fd.set('method', 'create');
      fd.set('_sid', curSession.sid);
      fd.set('destination', destination);
      const blobCopy = new Uint8Array(params.torrentBytes);
      fd.set('file', new Blob([blobCopy], { type: 'application/x-bittorrent' }), fileName);
      return fd;
    }
    if (params.magnetUrl) {
      const form = new URLSearchParams();
      form.set('api', ep.name);
      form.set('version', '1');
      form.set('method', 'create');
      form.set('_sid', curSession.sid);
      form.set('destination', destination);
      form.set('uri', params.magnetUrl.trim());
      return form;
    }
    throw new Error('Отсутствует .torrent файл или magnet-ссылка');
  });

  return String(root.data?.id ?? '');
}

export const synologyClient = {
  async testConnection(server: ServerProfile): Promise<ClientDiagnostics> {
    const session = await ensureSession(server, true);
    const hasDs2 = Boolean(session.apis[API_DS2_TASK]);
    const hasDs1 = Boolean(session.apis[API_DS1_TASK]);
    if (!hasDs2 && !hasDs1) {
      throw new Error(
        bi(
          'Download Station package not found or API disabled in DSM',
          'Пакет Download Station не найден или API недоступен в DSM',
        ),
      );
    }

    const tasks = await listTasksInternal(server, session);
    const cleanRoot = normalizeSynologyDestination(server.defaultRootPath);
    const sharedFolder = cleanRoot.split('/')[0] ?? '';

    let fsNote = '';
    if (sharedFolder && session.apis[API_FS_LIST]) {
      const fsEp = session.apis[API_FS_LIST];
      try {
        await callSynoGet(server, fsEp.path, {
          api: fsEp.name,
          version: String(Math.min(2, Math.max(1, fsEp.maxVersion))),
          method: 'list',
          folder_path: `/${sharedFolder}`,
          limit: '1',
        });
        fsNote = bi(` • folder "${sharedFolder}" OK`, ` • папка «${sharedFolder}» доступна`);
      } catch {
        fsNote = bi(
          ` • warning: folder "${sharedFolder}" not found in FileStation`,
          ` • внимание: папка «${sharedFolder}» не найдена в FileStation`,
        );
      }
    }

    const apiVersion = hasDs2
      ? `DS2 v${session.apis[API_DS2_TASK].maxVersion}`
      : `DS1 v${session.apis[API_DS1_TASK].maxVersion}`;

    let agentNote = '';
    if (nasAgentClient.isConfigured(server)) {
      try {
        const health = await nasAgentClient.checkHealth(server);
        const dbPart = health.postgresOk ? 'DB OK' : bi('no DB', 'DB нет');
        const vols = health.volumes?.join(', ') || '—';
        agentNote = bi(
          ` • Agent v${health.version}: ${dbPart}, volumes: ${vols}`,
          ` • Агент v${health.version}: ${dbPart}, тома: ${vols}`,
        );
      } catch (err) {
        agentNote = bi(
          ` • Agent offline: ${err instanceof Error ? err.message : String(err)}`,
          ` • Агент недоступен: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      ok: true,
      clientVersion: 'Synology Download Station',
      apiVersion,
      taskCount: tasks.length,
      message: bi(
        `Connected (${apiVersion}) • tasks: ${tasks.length}${fsNote}${agentNote}`,
        `Подключено (${apiVersion}) • задач: ${tasks.length}${fsNote}${agentNote}`,
      ),
    };
  },

  async addTorrent(params: AddTorrentParams): Promise<AddTorrentResult> {
    const destination = normalizeSynologyDestination(params.targetPath);
    if (!destination) {
      throw new Error(
        bi('Synology destination path is empty (specify NAS shared folder)', 'Путь назначения Synology пуст (укажите общую папку NAS)'),
      );
    }

    const session = await ensureSession(params.server, false);
    const hashLower = params.infoHashHint?.trim().toLowerCase() ?? '';
    const beforeTasks = await listTasksInternal(params.server, session).catch(() => [] as RemoteTask[]);

    if (hashLower) {
      const existing = beforeTasks.find((t) => t.infoHash.toLowerCase() === hashLower);
      if (existing) {
        return {
          remoteTaskId: existing.id,
          infoHash: existing.infoHash || hashLower,
          actualSavePath: existing.savePath || destination,
          verified: true,
          alreadyExisted: true,
        };
      }
    }

    if (params.autoCreateFolder) {
      await ensureDestinationFolder(params.server, session, destination);
    }

    const beforeIds = new Set(beforeTasks.map((t) => t.id));
    const hasDs2 = Boolean(session.apis[API_DS2_TASK]);
    const hasDs1 = Boolean(session.apis[API_DS1_TASK]);

    const attempts: Array<() => Promise<string>> = [];
    if (hasDs2) attempts.push(() => createTaskV2(params.server, session, params, destination, false));
    if (hasDs1) attempts.push(() => createTaskV1(params.server, session, params, destination, false));
    if (params.torrentBytes && params.magnetUrl) {
      if (hasDs2) attempts.push(() => createTaskV2(params.server, session, params, destination, true));
      if (hasDs1) attempts.push(() => createTaskV1(params.server, session, params, destination, true));
    }

    let createdId = '';
    let lastError: unknown;
    let succeeded = false;
    for (const run of attempts) {
      try {
        createdId = await run();
        succeeded = true;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!succeeded) {
      throw lastError instanceof Error ? lastError : new Error(bi('Failed to create task in Synology', 'Не удалось создать задачу в Synology'));
    }

    let matched: RemoteTask | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 350));
      const current = await listTasksInternal(params.server, session).catch(() => [] as RemoteTask[]);
      matched =
        (hashLower ? current.find((t) => t.infoHash.toLowerCase() === hashLower) : undefined) ??
        current.find((t) => !beforeIds.has(t.id) && t.savePath === destination) ??
        current.find((t) => !beforeIds.has(t.id));
      if (matched) break;
    }

    const finalId = matched?.id || createdId;
    if (params.paused && finalId) {
      await this.pauseTask(params.server, finalId).catch(() => undefined);
    }

    return {
      remoteTaskId: finalId,
      infoHash: matched?.infoHash || hashLower,
      actualSavePath: matched?.savePath || destination,
      verified: Boolean(matched),
    };
  },

  async listTasks(server: ServerProfile, includeDetails = false): Promise<RemoteTask[]> {
    const cacheKey = server.id || cleanBaseUrl(server.baseUrl);
    const session = await ensureSession(server, false);
    try {
      return await listTasksInternal(server, session, includeDetails);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('100') && !msg.includes('HTTP 403') && !msg.includes('HTTP 404')) throw err;
      sessionCache.delete(cacheKey);
      await new Promise((r) => setTimeout(r, 1200));
      const freshSession = await ensureSession(server, true);
      return listTasksInternal(server, freshSession, includeDetails);
    }
  },

  async pauseTask(server: ServerProfile, taskId: string): Promise<void> {
    const session = await ensureSession(server, false);
    const ep = session.apis[API_DS1_TASK] ?? {
      name: API_DS1_TASK,
      path: 'DownloadStation/task.cgi',
      minVersion: 1,
      maxVersion: 3,
    };
    await callSynoGet(server, ep.path, {
      api: ep.name,
      version: String(ep.minVersion),
      method: 'pause',
      id: taskId,
    });
  },

  async resumeTask(server: ServerProfile, taskId: string): Promise<void> {
    const session = await ensureSession(server, false);
    const ep = session.apis[API_DS1_TASK] ?? {
      name: API_DS1_TASK,
      path: 'DownloadStation/task.cgi',
      minVersion: 1,
      maxVersion: 3,
    };
    await callSynoGet(server, ep.path, {
      api: ep.name,
      version: String(ep.minVersion),
      method: 'resume',
      id: taskId,
    });
  },

  async moveTasks(
    server: ServerProfile,
    tasks: BatchTaskDescriptor[],
    targetPath: string,
  ): Promise<BatchActionResult> {
    if (!nasAgentClient.isConfigured(server)) {
      return {
        ok: false,
        succeeded: 0,
        failed: tasks.length,
        errors: [
          bi(
            'To move Synology torrents without losing seeding, configure NAS Agent in Settings → Synology NAS.',
            'Для перемещения без потери раздачи на Synology настройте NAS-агент (раздел «Настройки → Synology NAS»).',
          ),
        ],
        message: bi('NAS Agent URL is not configured for Synology', 'Не настроен URL NAS-агента для Synology'),
      };
    }

    const newDest = normalizeSynologyDestination(targetPath);
    if (!newDest) {
      throw new Error(bi('Empty Synology target path', 'Пустой целевой путь Synology'));
    }

    const res = await nasAgentClient.moveBatch(
      server,
      tasks.map((task) => ({
        taskId: task.id,
        infoHash: task.infoHash,
        title: task.title,
        oldDestination: task.savePath,
        newDestination: newDest,
        fileNames: task.rootContentNames ?? [],
      })),
    );

    if (res.restartedDownloadStation) {
      const cacheKey = server.id || cleanBaseUrl(server.baseUrl);
      sessionCache.delete(cacheKey);
      for (let attempt = 0; attempt < 8; attempt++) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 1200 : 1500));
        try {
          const fresh = await ensureSession(server, false);
          await listTasksInternal(server, fresh, false);
          break;
        } catch {
          // Download Station is still initializing after package restart
        }
      }
    }

    return {
      ok: res.ok,
      succeeded: res.moved,
      failed: res.failed,
      errors: res.errors ?? [],
      message: res.ok
        ? bi(
            `Moved: ${res.moved} torrent(s) → ${newDest}${res.restartedDownloadStation ? ' (Download Station restarted)' : ''}`,
            `Перемещено: ${res.moved} торрент(ов) → ${newDest}${res.restartedDownloadStation ? ' (Download Station перезапущен)' : ''}`,
          )
        : bi(`Moved ${res.moved}, failed: ${res.failed}`, `Перемещено ${res.moved}, ошибок: ${res.failed}`),
    };
  },

  async deleteTasks(
    server: ServerProfile,
    tasks: BatchTaskDescriptor[],
    deleteFiles: boolean,
  ): Promise<BatchActionResult> {
    if (deleteFiles && !nasAgentClient.isConfigured(server)) {
      return {
        ok: false,
        succeeded: 0,
        failed: tasks.length,
        errors: [
          bi(
            'To delete files from Synology disk, configure NAS Agent (or remove tasks only).',
            'Для удаления файлов на диске Synology настройте NAS-агент (либо удалите только задачи из очереди).',
          ),
        ],
        message: bi('NAS Agent is not configured for deleting files from disk', 'Не настроен NAS-агент для удаления файлов с диска'),
      };
    }

    const session = await ensureSession(server, false);
    const ep = session.apis[API_DS1_TASK] ?? {
      name: API_DS1_TASK,
      path: 'DownloadStation/task.cgi',
      minVersion: 1,
      maxVersion: 3,
    };

    const ids = tasks.map((t) => t.id).filter(Boolean);
    const chunkSize = 15;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      await callSynoGet(
        server,
        ep.path,
        {
          api: ep.name,
          version: String(ep.minVersion),
          method: 'delete',
          id: chunk.join(','),
        },
        30000,
      );
    }

    if (!deleteFiles) {
      return {
        ok: true,
        succeeded: ids.length,
        failed: 0,
        errors: [],
        message: bi(`Removed tasks from Download Station: ${ids.length}`, `Удалено задач из Download Station: ${ids.length}`),
      };
    }

    const deletePayloads = tasks.map((task) => ({
      taskId: task.id,
      destination: task.savePath,
      title: task.title,
      fileNames: task.rootContentNames ?? [],
    }));

    let filesDeleted = 0;
    let errors: string[] = [];
    try {
      const batchRes = await nasAgentClient.deleteBatch(server, deletePayloads);
      filesDeleted = batchRes.deleted;
      errors = batchRes.errors ?? [];
    } catch (batchErr) {
      const msg = batchErr instanceof Error ? batchErr.message : String(batchErr);
      if (!msg.includes('404') && !msg.includes('Unknown route')) {
        throw batchErr;
      }
      for (let idx = 0; idx < deletePayloads.length; idx++) {
        try {
          await nasAgentClient.deleteFiles(server, deletePayloads[idx]);
          filesDeleted++;
        } catch (err) {
          errors.push(`${tasks[idx].title}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return {
      ok: errors.length === 0,
      succeeded: filesDeleted,
      failed: errors.length,
      errors,
      message:
        errors.length === 0
          ? bi(`Deleted tasks and files: ${filesDeleted}`, `Удалено задач и файлов: ${filesDeleted}`)
          : bi(`Tasks removed, but file delete errors: ${errors.length}`, `Задачи удалены, но ошибок удаления файлов: ${errors.length}`),
    };
  },

  async getVolumeSpace(server: ServerProfile): Promise<VolumeSpaceInfo[]> {
    const health = await getAgentHealthSafe(server);
    if (!health?.volumeStats || !Array.isArray(health.volumeStats)) return [];
    return health.volumeStats
      .filter((v) => typeof v.freeBytes === 'number' && Number.isFinite(v.freeBytes))
      .map((v) => ({
        label: v.path,
        freeBytes: v.freeBytes,
        totalBytes: typeof v.totalBytes === 'number' && v.totalBytes > 0 ? v.totalBytes : undefined,
      }));
  },

  async getServiceStatus(server: ServerProfile): Promise<ServiceControlStatus | null> {
    if (!nasAgentClient.isConfigured(server)) return null;
    const health = await getAgentHealthSafe(server);
    if (!health) return null;
    return {
      supported: true,
      running: Boolean(health.downloadStationRunning),
      label: 'Download Station',
    };
  },

  async controlService(server: ServerProfile, action: ServiceControlAction): Promise<ServiceControlResult> {
    if (!nasAgentClient.isConfigured(server)) {
      throw new Error(
        bi(
          'To start/stop Download Station from TrackerPath, configure NAS Agent in Settings → Synology NAS.',
          'Для управления Download Station из TrackerPath настройте NAS-агент (Настройки → Synology NAS).',
        ),
      );
    }
    const res = await nasAgentClient.controlDownloadStation(server, action);
    const cacheKey = server.id || cleanBaseUrl(server.baseUrl);
    sessionCache.delete(cacheKey);

    const running = Boolean(res.downloadStationRunning);
    const message =
      action === 'stop'
        ? running
          ? bi('Download Station is still running', 'Download Station всё ещё запущен')
          : bi('Download Station stopped', 'Download Station остановлен')
        : action === 'restart'
          ? running
            ? bi('Download Station restarted', 'Download Station перезапущен')
            : bi('Download Station failed to restart', 'Не удалось перезапустить Download Station')
          : running
            ? bi('Download Station started', 'Download Station запущен')
            : bi('Download Station failed to start', 'Не удалось запустить Download Station');

    return {
      ok: action === 'stop' ? !running : running,
      running,
      message,
    };
  },

  async findMissingFiles(server: ServerProfile, tasks: BatchTaskDescriptor[]): Promise<string[]> {
    if (!nasAgentClient.isConfigured(server)) {
      throw new Error(
        bi(
          'To check missing files on disk, configure NAS Agent in Settings → Synology NAS.',
          'Для проверки отсутствующих файлов на диске настройте NAS-агент (Настройки → Synology NAS).',
        ),
      );
    }
    if (tasks.length === 0) return [];
    const res = await nasAgentClient.checkMissingFiles(
      server,
      tasks.map((task) => ({
        taskId: task.id,
        destination: task.savePath,
        title: task.title,
        fileNames: task.rootContentNames ?? [],
      })),
    );
    return Array.isArray(res.missingTaskIds) ? res.missingTaskIds : [];
  },
};

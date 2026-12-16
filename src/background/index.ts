import { getClientAdapter } from '../clients';
import { setCurrentLanguage, t } from '../core/i18n';
import type { BackgroundMessage, ContentMessage } from '../core/messages';
import { NATIVE_HOST_NAME } from '../core/native-installer';
import { resolveExplorerPath, resolveTargetPath } from '../core/path-engine';
import { appendHistory, loadSettings, suggestPresetId } from '../core/storage';
import {
  base64ToBytes,
  bytesToBase64,
  extractMagnetInfo,
  isProbablyTorrentBytes,
  parseTorrentBytes,
} from '../core/torrent-parser';
import type {
  DispatchRequest,
  DispatchResponse,
  PendingTorrentPayload,
  PresetRule,
  ServerProfile,
  TrackerPathSettings,
} from '../core/types';

const PENDING_PREFIX = 'tp_pending_';
const CTX_PARENT_ID = 'trackerpath-root';
const CTX_CHOOSE_ID = 'trackerpath-choose';
const CTX_PRESET_PREFIX = 'trackerpath-preset:';

const bypassUrls = new Set<string>();
const pendingMemory = new Map<string, PendingTorrentPayload>();

function makeToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

async function savePending(payload: PendingTorrentPayload): Promise<void> {
  pendingMemory.set(payload.token, payload);
  if (chrome.storage.session) {
    await chrome.storage.session.set({ [`${PENDING_PREFIX}${payload.token}`]: payload }).catch(() => undefined);
  }
}

async function getPending(token: string): Promise<PendingTorrentPayload | null> {
  const mem = pendingMemory.get(token);
  if (mem) return mem;
  if (chrome.storage.session) {
    const data = await chrome.storage.session.get(`${PENDING_PREFIX}${token}`).catch(() => ({}));
    const item = (data as Record<string, PendingTorrentPayload | undefined>)[`${PENDING_PREFIX}${token}`];
    if (item) return item;
  }
  return null;
}

async function removePending(token: string): Promise<void> {
  pendingMemory.delete(token);
  if (chrome.storage.session) {
    await chrome.storage.session.remove(`${PENDING_PREFIX}${token}`).catch(() => undefined);
  }
}

let menuRebuildChain: Promise<void> = Promise.resolve();
let menuRebuildQueued = false;

function createContextMenuItem(props: chrome.contextMenus.CreateProperties): Promise<void> {
  return new Promise((resolve) => {
    chrome.contextMenus.create(props, () => {
      // Read lastError so Chrome never logs "Unchecked runtime.lastError"
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

async function rebuildContextMenusInternal(): Promise<void> {
  const settings = await loadSettings();
  setCurrentLanguage(settings.language);
  await new Promise<void>((resolve) =>
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      resolve();
    }),
  );

  await createContextMenuItem({
    id: CTX_PARENT_ID,
    title: t('ctx.parent'),
    contexts: ['link'],
  });

  await createContextMenuItem({
    id: CTX_CHOOSE_ID,
    parentId: CTX_PARENT_ID,
    title: t('ctx.choose'),
    contexts: ['link'],
  });

  if (settings.presets.length > 0) {
    await createContextMenuItem({
      id: 'trackerpath-sep',
      parentId: CTX_PARENT_ID,
      type: 'separator',
      contexts: ['link'],
    });
    const seenIds = new Set<string>();
    for (const preset of settings.presets) {
      if (!preset.id || seenIds.has(preset.id)) continue;
      seenIds.add(preset.id);
      await createContextMenuItem({
        id: `${CTX_PRESET_PREFIX}${preset.id}`,
        parentId: CTX_PARENT_ID,
        title: `${preset.emoji || '📁'} ${preset.name}`,
        contexts: ['link'],
      });
    }
  }
}

function rebuildContextMenus(): Promise<void> {
  if (menuRebuildQueued) {
    return menuRebuildChain;
  }
  menuRebuildQueued = true;
  menuRebuildChain = menuRebuildChain
    .catch(() => undefined)
    .then(async () => {
      menuRebuildQueued = false;
      await rebuildContextMenusInternal();
    });
  return menuRebuildChain;
}

function notifyUser(title: string, message: string): void {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
    title,
    message,
  });
}

const DNR_QBIT_RULE_BASE_ID = 1000;

async function syncQbitOriginRules(servers: ServerProfile[]): Promise<void> {
  if (!chrome.declarativeNetRequest?.updateDynamicRules) return;
  try {
    const existing = await chrome.declarativeNetRequest.getDynamicRules();
    const removeRuleIds = existing
      .map((r) => r.id)
      .filter((id) => id >= DNR_QBIT_RULE_BASE_ID && id < DNR_QBIT_RULE_BASE_ID + 500);

    const origins = new Set<string>();
    for (const srv of servers) {
      if (srv.type !== 'qbittorrent' || !srv.baseUrl.trim()) continue;
      try {
        const parsed = new URL(srv.baseUrl.trim());
        origins.add(parsed.origin);
      } catch {
        // ignore invalid URL
      }
    }

    const extHost = (() => {
      try {
        return new URL(chrome.runtime.getURL('')).hostname;
      } catch {
        return '';
      }
    })();
    const initiatorDomains = Array.from(new Set([extHost, chrome.runtime.id].filter(Boolean)));

    const addRules: chrome.declarativeNetRequest.Rule[] = [];
    let ruleOffset = 0;
    for (const origin of origins) {
      addRules.push({
        id: DNR_QBIT_RULE_BASE_ID + ruleOffset++,
        priority: 1,
        action: {
          type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
          requestHeaders: [
            {
              header: 'Origin',
              operation: 'set' as chrome.declarativeNetRequest.HeaderOperation,
              value: origin,
            },
            {
              header: 'Referer',
              operation: 'set' as chrome.declarativeNetRequest.HeaderOperation,
              value: `${origin}/`,
            },
          ],
        },
        condition: {
          urlFilter: `${origin}/api/v2/*`,
          initiatorDomains,
          resourceTypes: [
            'xmlhttprequest' as chrome.declarativeNetRequest.ResourceType,
            'other' as chrome.declarativeNetRequest.ResourceType,
          ],
        },
      });
    }

    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules,
    });
  } catch {
    // non-fatal if browser restricts DNR rules
  }
}

async function fetchTorrentFromUrl(
  url: string,
  fallbackName = 'download.torrent',
): Promise<{ bytes: Uint8Array; fileName: string } | null> {
  try {
    const resp = await fetch(url, { credentials: 'include' });
    if (!resp.ok) return null;
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (!isProbablyTorrentBytes(buf)) return null;
    const disp = resp.headers.get('content-disposition') || '';
    const matchUtf = /filename\*=UTF-8''([^;]+)/i.exec(disp);
    const matchBasic = /filename="?([^";]+)"?/i.exec(disp);
    const fileName = matchUtf
      ? decodeURIComponent(matchUtf[1])
      : matchBasic?.[1] || fallbackName;
    return { bytes: buf, fileName };
  } catch {
    return null;
  }
}

async function openPromptWindow(token: string): Promise<void> {
  const url = chrome.runtime.getURL(`prompt.html?token=${encodeURIComponent(token)}`);
  await chrome.windows.create({
    url,
    type: 'popup',
    width: 460,
    height: 580,
    focused: true,
  });
}

async function presentPayloadToUser(
  payload: PendingTorrentPayload,
  tabId?: number,
): Promise<void> {
  const settings = await loadSettings();
  setCurrentLanguage(settings.language);
  const suggestedPresetId = suggestPresetId(
    settings.presets,
    payload.preview.title,
    payload.pageUrl,
  );

  // Instant dispatch mode if user disabled alwaysAskPreset and configured a default preset
  if (!settings.interception.alwaysAskPreset && settings.interception.defaultPresetId) {
    const exists = settings.presets.some((p) => p.id === settings.interception.defaultPresetId);
    if (exists) {
      await savePending(payload);
      const res = await handleDispatch({
        token: payload.token,
        presetId: settings.interception.defaultPresetId,
      });
      notifyUser(
        res.ok ? t('bg.addedTitle') : t('bg.errorTitle'),
        res.message,
      );
      return;
    }
  }

  await savePending(payload);

  if (settings.interception.preferInPageOverlay) {
    let targetTabId = tabId;
    if (targetTabId == null) {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      targetTabId = active?.id;
    }
    if (targetTabId != null) {
      try {
        const msg: ContentMessage = {
          type: 'TP_SHOW_OVERLAY',
          pending: payload,
          settings,
          suggestedPresetId,
        };
        await chrome.tabs.sendMessage(targetTabId, msg);
        return;
      } catch {
        // Active tab might be chrome://, PDF viewer, or missing content script -> fallback to popup window
      }
    }
  }

  await openPromptWindow(payload.token);
}

async function dispatchToPreset(
  payload: PendingTorrentPayload,
  preset: PresetRule,
  settings: TrackerPathSettings,
  request: DispatchRequest,
): Promise<DispatchResponse> {
  setCurrentLanguage(settings.language);
  const server = settings.servers.find((s) => s.id === preset.serverId);
  if (!server) {
    return { ok: false, message: t('bg.serverNotFound', { name: preset.name }) };
  }

  const targetPath = resolveTargetPath({
    server,
    preset,
    torrentTitle: payload.preview.title,
    pageUrl: payload.pageUrl,
    customSubfolder: request.customSubfolder,
    customPathOverride: request.customPathOverride,
  });

  const adapter = getClientAdapter(server.type);
  const torrentBytes = payload.torrentBase64 ? base64ToBytes(payload.torrentBase64) : undefined;
  const paused = request.pausedOverride ?? preset.paused;

  try {
    const result = await adapter.addTorrent({
      server,
      targetPath,
      magnetUrl: payload.magnetUrl,
      torrentBytes,
      torrentFileName: payload.torrentFileName,
      infoHashHint: payload.preview.infoHash || undefined,
      category: preset.category || server.defaultCategory,
      paused,
      autoCreateFolder: preset.autoCreateFolder,
    });

    await appendHistory({
      id: makeToken(),
      createdAt: Date.now(),
      title: payload.preview.title,
      infoHash: result.infoHash || payload.preview.infoHash,
      presetId: preset.id,
      presetName: preset.name,
      serverId: server.id,
      serverName: server.name,
      clientType: server.type,
      targetPath: result.actualSavePath || targetPath,
      sourceUrl: payload.sourceUrl,
      ok: true,
    });

    const msg = result.alreadyExisted
      ? t('bg.alreadyExists', { server: server.name, path: result.actualSavePath })
      : t('bg.dispatched', { server: server.name, path: result.actualSavePath });

    return {
      ok: true,
      message: msg,
      targetPath: result.actualSavePath,
      alreadyExisted: result.alreadyExisted,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    await appendHistory({
      id: makeToken(),
      createdAt: Date.now(),
      title: payload.preview.title,
      infoHash: payload.preview.infoHash,
      presetId: preset.id,
      presetName: preset.name,
      serverId: server.id,
      serverName: server.name,
      clientType: server.type,
      targetPath,
      sourceUrl: payload.sourceUrl,
      ok: false,
      error: errorMsg,
    });
    return { ok: false, message: errorMsg, targetPath };
  }
}

async function handleDispatch(request: DispatchRequest): Promise<DispatchResponse> {
  const settings = await loadSettings();
  setCurrentLanguage(settings.language);
  const preset = settings.presets.find((p) => p.id === request.presetId);
  if (!preset) {
    return { ok: false, message: t('bg.presetNotFound') };
  }

  let payload: PendingTorrentPayload | null = null;
  if (request.token) {
    payload = await getPending(request.token);
  } else if (request.directPayload) {
    const dp = request.directPayload;
    if (dp.torrentBase64) {
      const bytes = base64ToBytes(dp.torrentBase64);
      const preview = await parseTorrentBytes(bytes, dp.torrentFileName || 'manual.torrent');
      payload = {
        token: makeToken(),
        createdAt: Date.now(),
        sourceUrl: dp.torrentFileName || 'manual.torrent',
        pageUrl: dp.pageUrl,
        torrentBase64: dp.torrentBase64,
        torrentFileName: dp.torrentFileName || 'manual.torrent',
        preview,
      };
    } else if (dp.magnetUrl) {
      payload = {
        token: makeToken(),
        createdAt: Date.now(),
        sourceUrl: dp.magnetUrl,
        pageUrl: dp.pageUrl,
        magnetUrl: dp.magnetUrl,
        preview: extractMagnetInfo(dp.magnetUrl),
      };
    }
  }

  if (!payload) {
    return { ok: false, message: t('bg.payloadExpired') };
  }

  const res = await dispatchToPreset(payload, preset, settings, request);
  if (res.ok && request.token) {
    await removePending(request.token);
  }
  return res;
}

chrome.runtime.onInstalled.addListener(() => {
  void loadSettings().then(async (s) => {
    await syncQbitOriginRules(s.servers);
    await rebuildContextMenus();
  });
});

chrome.runtime.onStartup.addListener(() => {
  void loadSettings().then(async (s) => {
    await syncQbitOriginRules(s.servers);
    await rebuildContextMenus();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.trackerpath_settings_v1) {
    const next = changes.trackerpath_settings_v1.newValue as TrackerPathSettings | undefined;
    if (next?.servers) {
      void syncQbitOriginRules(next.servers);
    }
    void rebuildContextMenus();
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const linkUrl = info.linkUrl?.trim();
  if (!linkUrl) return;

  const menuId = String(info.menuItemId);
  void (async () => {
    let payload: PendingTorrentPayload | null = null;

    if (linkUrl.toLowerCase().startsWith('magnet:')) {
      payload = {
        token: makeToken(),
        createdAt: Date.now(),
        sourceUrl: linkUrl,
        pageUrl: tab?.url,
        pageTitle: tab?.title,
        magnetUrl: linkUrl,
        preview: extractMagnetInfo(linkUrl),
      };
    } else {
      const fetched = await fetchTorrentFromUrl(linkUrl);
      if (!fetched) {
        const s = await loadSettings();
        setCurrentLanguage(s.language);
        notifyUser(t('app.name'), t('bg.fetchTorrentError'));
        return;
      }
      const preview = await parseTorrentBytes(fetched.bytes, fetched.fileName);
      payload = {
        token: makeToken(),
        createdAt: Date.now(),
        sourceUrl: linkUrl,
        pageUrl: tab?.url,
        pageTitle: tab?.title,
        torrentBase64: bytesToBase64(fetched.bytes),
        torrentFileName: fetched.fileName,
        preview,
      };
    }

    if (menuId.startsWith(CTX_PRESET_PREFIX)) {
      const presetId = menuId.slice(CTX_PRESET_PREFIX.length);
      const settings = await loadSettings();
      setCurrentLanguage(settings.language);
      const preset = settings.presets.find((p) => p.id === presetId);
      if (!preset) return;
      const res = await dispatchToPreset(payload, preset, settings, { presetId });
      notifyUser(
        res.ok ? `TrackerPath • ${preset.emoji} ${preset.name}` : t('bg.errorTitle'),
        res.message,
      );
    } else if (menuId === CTX_CHOOSE_ID) {
      await presentPayloadToUser(payload, tab?.id);
    }
  })();
});

// Intercept browser-initiated .torrent downloads (Chrome MV3 onDeterminingFilename)
if (chrome.downloads?.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const url = item.finalUrl || item.url;
    const isTorrentFile =
      item.filename.toLowerCase().endsWith('.torrent') ||
      item.mime?.toLowerCase() === 'application/x-bittorrent';

    if (!isTorrentFile || !url || url.startsWith('blob:') || url.startsWith('data:')) {
      suggest();
      return;
    }

    if (bypassUrls.has(url) || bypassUrls.has(item.url)) {
      bypassUrls.delete(url);
      bypassUrls.delete(item.url);
      suggest();
      return;
    }

    void (async () => {
      const settings = await loadSettings();
      if (!settings.interception.interceptBrowserDownloads) {
        suggest();
        return;
      }

      const fetched = await fetchTorrentFromUrl(url, item.filename || 'download.torrent');
      if (!fetched) {
        suggest();
        return;
      }

      // Cancel local Chrome download so it doesn't clutter Downloads folder
      try {
        await chrome.downloads.cancel(item.id);
        await chrome.downloads.erase({ id: item.id });
      } catch {
        // ignore if already cancelled
      }

      const preview = await parseTorrentBytes(fetched.bytes, fetched.fileName);
      const payload: PendingTorrentPayload = {
        token: makeToken(),
        createdAt: Date.now(),
        sourceUrl: url,
        pageUrl: item.referrer || undefined,
        torrentBase64: bytesToBase64(fetched.bytes),
        torrentFileName: fetched.fileName,
        preview,
      };
      await presentPayloadToUser(payload);
    })();

    return true;
  });
}

chrome.runtime.onMessage.addListener((msg: BackgroundMessage, sender, sendResponse) => {
  void (async () => {
    switch (msg.type) {
      case 'TP_GET_INTERCEPTION_SETTINGS': {
        const settings = await loadSettings();
        sendResponse({ settings: settings.interception });
        break;
      }
      case 'TP_CAPTURED_MAGNET': {
        const payload: PendingTorrentPayload = {
          token: makeToken(),
          createdAt: Date.now(),
          sourceUrl: msg.magnetUrl,
          pageUrl: msg.pageUrl,
          pageTitle: msg.pageTitle,
          magnetUrl: msg.magnetUrl,
          preview: extractMagnetInfo(msg.magnetUrl),
        };
        await presentPayloadToUser(payload, sender.tab?.id);
        sendResponse({ ok: true });
        break;
      }
      case 'TP_CAPTURED_TORRENT_BYTES': {
        const bytes = base64ToBytes(msg.torrentBase64);
        const preview = await parseTorrentBytes(bytes, msg.torrentFileName);
        const payload: PendingTorrentPayload = {
          token: makeToken(),
          createdAt: Date.now(),
          sourceUrl: msg.sourceUrl,
          pageUrl: msg.pageUrl,
          pageTitle: msg.pageTitle,
          torrentBase64: msg.torrentBase64,
          torrentFileName: msg.torrentFileName,
          preview,
        };
        await presentPayloadToUser(payload, sender.tab?.id);
        sendResponse({ ok: true });
        break;
      }
      case 'TP_GET_PENDING': {
        const settings = await loadSettings();
        const pending = await getPending(msg.token);
        const suggestedPresetId = pending
          ? suggestPresetId(settings.presets, pending.preview.title, pending.pageUrl)
          : undefined;
        sendResponse({ pending, settings, suggestedPresetId });
        break;
      }
      case 'TP_DISMISS_PENDING': {
        await removePending(msg.token);
        sendResponse({ ok: true });
        break;
      }
      case 'TP_DISPATCH_TORRENT': {
        const res = await handleDispatch(msg.request);
        sendResponse(res);
        break;
      }
      case 'TP_TEST_SERVER': {
        try {
          const settings = await loadSettings();
          await syncQbitOriginRules([...settings.servers, msg.server]);
          const adapter = getClientAdapter(msg.server.type);
          const diagnostics = await adapter.testConnection(msg.server);
          sendResponse({ ok: true, diagnostics });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case 'TP_LIST_TASKS': {
        try {
          const settings = await loadSettings();
          setCurrentLanguage(settings.language);
          const server = settings.servers.find((s) => s.id === msg.serverId);
          if (!server) {
            sendResponse({ ok: false, tasks: [], error: t('common.noServer') });
            break;
          }
          const adapter = getClientAdapter(server.type);
          const [tasksRes, volumes, serviceControl] = await Promise.all([
            adapter
              .listTasks(server, Boolean(msg.includeDetails))
              .then((tasks) => ({ ok: true as const, tasks }))
              .catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) })),
            adapter.getVolumeSpace ? adapter.getVolumeSpace(server).catch(() => []) : Promise.resolve([]),
            adapter.getServiceStatus ? adapter.getServiceStatus(server).catch(() => null) : Promise.resolve(null),
          ]);
          sendResponse({
            ok: tasksRes.ok,
            tasks: tasksRes.ok ? tasksRes.tasks : [],
            volumes,
            serviceControl: serviceControl ?? undefined,
            error: tasksRes.ok ? undefined : tasksRes.error,
          });
        } catch (err) {
          sendResponse({
            ok: false,
            tasks: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case 'TP_PAUSE_TASK': {
        try {
          const settings = await loadSettings();
          setCurrentLanguage(settings.language);
          const server = settings.servers.find((s) => s.id === msg.serverId);
          if (!server) throw new Error(t('common.noServer'));
          await getClientAdapter(server.type).pauseTask(server, msg.taskId);
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        break;
      }
      case 'TP_RESUME_TASK': {
        try {
          const settings = await loadSettings();
          setCurrentLanguage(settings.language);
          const server = settings.servers.find((s) => s.id === msg.serverId);
          if (!server) throw new Error(t('common.noServer'));
          await getClientAdapter(server.type).resumeTask(server, msg.taskId);
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        break;
      }
      case 'TP_MOVE_TASKS': {
        const keepAlive = setInterval(() => {
          void chrome.runtime.getPlatformInfo();
        }, 20000);
        try {
          const settings = await loadSettings();
          setCurrentLanguage(settings.language);
          const server = settings.servers.find((s) => s.id === msg.serverId);
          if (!server) throw new Error(t('common.noServer'));
          const res = await getClientAdapter(server.type).moveTasks(
            server,
            msg.tasks,
            msg.targetPath,
            msg.category,
          );
          sendResponse(res);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendResponse({ ok: false, succeeded: 0, failed: msg.tasks.length, errors: [message], message });
        } finally {
          clearInterval(keepAlive);
        }
        break;
      }
      case 'TP_DELETE_TASKS': {
        const keepAlive = setInterval(() => {
          void chrome.runtime.getPlatformInfo();
        }, 20000);
        try {
          const settings = await loadSettings();
          setCurrentLanguage(settings.language);
          const server = settings.servers.find((s) => s.id === msg.serverId);
          if (!server) throw new Error(t('common.noServer'));
          const res = await getClientAdapter(server.type).deleteTasks(server, msg.tasks, msg.deleteFiles);
          sendResponse(res);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendResponse({ ok: false, succeeded: 0, failed: msg.tasks.length, errors: [message], message });
        } finally {
          clearInterval(keepAlive);
        }
        break;
      }
      case 'TP_CONTROL_SERVICE': {
        const keepAlive = setInterval(() => {
          void chrome.runtime.getPlatformInfo();
        }, 20000);
        try {
          const settings = await loadSettings();
          setCurrentLanguage(settings.language);
          const server = settings.servers.find((s) => s.id === msg.serverId);
          if (!server) throw new Error(t('common.noServer'));
          const adapter = getClientAdapter(server.type);
          if (!adapter.controlService) {
            throw new Error(t('common.error'));
          }
          const res = await adapter.controlService(server, msg.action);
          sendResponse(res);
        } catch (err) {
          sendResponse({
            ok: false,
            running: false,
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          clearInterval(keepAlive);
        }
        break;
      }
      case 'TP_FIND_MISSING_FILES': {
        try {
          const settings = await loadSettings();
          setCurrentLanguage(settings.language);
          const server = settings.servers.find((s) => s.id === msg.serverId);
          if (!server) throw new Error(t('common.noServer'));
          const adapter = getClientAdapter(server.type);
          if (!adapter.findMissingFiles) {
            sendResponse({ ok: true, missingTaskIds: [], checked: 0 });
            break;
          }
          const missingTaskIds = await adapter.findMissingFiles(server, msg.tasks);
          sendResponse({
            ok: true,
            missingTaskIds,
            checked: msg.tasks.length,
          });
        } catch (err) {
          sendResponse({
            ok: false,
            missingTaskIds: [],
            checked: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case 'TP_ALLOW_BYPASS_URL': {
        bypassUrls.add(msg.url);
        setTimeout(() => bypassUrls.delete(msg.url), 30000);
        sendResponse({ ok: true });
        break;
      }
      case 'TP_OPEN_EXPLORER': {
        try {
          const settings = await loadSettings();
          setCurrentLanguage(settings.language);
          const server = settings.servers.find((s) => s.id === msg.serverId);
          if (!server) throw new Error(t('common.noServer'));
          const targetPath = resolveExplorerPath(server, msg.path);
          if (!targetPath) {
            throw new Error(t('explorer.invalidPath'));
          }
          if (!chrome.runtime?.sendNativeMessage) {
            throw new Error(t('explorer.unsupported'));
          }
          const nativeResp = (await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
            action: 'open',
            path: targetPath,
          })) as { ok?: boolean; openedPath?: string; fallbackParent?: boolean; error?: string } | undefined;
          if (!nativeResp?.ok) {
            sendResponse({
              ok: false,
              error: nativeResp?.error || t('explorer.openError'),
            });
            break;
          }
          sendResponse({
            ok: true,
            openedPath: nativeResp.openedPath || targetPath,
            fallbackParent: Boolean(nativeResp.fallbackParent),
          });
        } catch (err) {
          const m = err instanceof Error ? err.message : String(err);
          const missing =
            m.includes('native messaging host not found') ||
            m.includes('host has exited') ||
            m.includes('Access to the specified native messaging host is forbidden');
          sendResponse({
            ok: false,
            nativeHostMissing: missing,
            error: missing ? t('explorer.hostMissing') : m,
          });
        }
        break;
      }
      case 'TP_CHECK_NATIVE_HOST': {
        try {
          if (!chrome.runtime?.sendNativeMessage) {
            sendResponse({ ok: false, error: t('explorer.unsupported') });
            break;
          }
          const resp = (await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
            action: 'ping',
          })) as { ok?: boolean; version?: string; error?: string } | undefined;
          sendResponse({
            ok: Boolean(resp?.ok),
            version: resp?.version,
            error: resp?.error,
          });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case 'TP_OPEN_OPTIONS': {
        await chrome.runtime.openOptionsPage();
        sendResponse({ ok: true });
        break;
      }
      case 'TP_OPEN_MANAGER': {
        const url = chrome.runtime.getURL('manager.html');
        await chrome.tabs.create({ url });
        sendResponse({ ok: true });
        break;
      }
    }
  })();

  return true;
});

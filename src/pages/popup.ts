import { applyDomTranslations, getDateLocale, getEffectiveLanguage, setCurrentLanguage, t } from '../core/i18n';
import { sendBgMessage, type OpenExplorerResult, type ServiceControlResult, type TaskListResponse } from '../core/messages';
import { resolveExplorerPath, resolveTargetPath } from '../core/path-engine';
import { clearHistory, loadHistory, loadSettings, suggestPresetId } from '../core/storage';
import { sortRemoteTasks } from '../core/task-sort';
import { getTaskVisualState } from '../core/task-visual';
import {
  bytesToBase64,
  extractMagnetInfo,
  formatBytes,
  parseTorrentBytes,
} from '../core/torrent-parser';
import type {
  DispatchResponse,
  PresetRule,
  ServerProfile,
  ServiceControlStatus,
  TrackerPathSettings,
  VolumeSpaceInfo,
} from '../core/types';

let settings: TrackerPathSettings;
let loadedFile: { base64: string; fileName: string; title: string; infoHash: string; meta: string } | null = null;

const tabBtns = Array.from(document.querySelectorAll('.tab-btn'));
const panels = {
  send: document.getElementById('panel-send')!,
  tasks: document.getElementById('panel-tasks')!,
  history: document.getElementById('panel-history')!,
};

tabBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.getAttribute('data-tab') as keyof typeof panels;
    tabBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
    Object.entries(panels).forEach(([k, el]) => el.classList.toggle('is-active', k === tab));
    if (tab === 'tasks') {
      void refreshTasks(false);
    } else {
      stopTasksPolling();
    }
    if (tab === 'history') void renderHistory();
  });
});

document.getElementById('openOptionsBtn')?.addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
});

document.getElementById('openManagerBtn')?.addEventListener('click', () => {
  void sendBgMessage({ type: 'TP_OPEN_MANAGER' });
});

const dropzone = document.getElementById('dropzone')!;
const fileInput = document.getElementById('fileInput') as HTMLInputElement;
const magnetInput = document.getElementById('magnetInput') as HTMLInputElement;
const manualPreview = document.getElementById('manualPreview')!;
const manualTitle = document.getElementById('manualTitle')!;
const manualMeta = document.getElementById('manualMeta')!;
const subfolderInput = document.getElementById('subfolderInput') as HTMLInputElement;
const pausedCheck = document.getElementById('pausedCheck') as HTMLInputElement;
const sendPresetsEl = document.getElementById('sendPresets')!;
const sendStatusEl = document.getElementById('sendStatus')!;

function setSendStatus(kind: 'busy' | 'ok' | 'err', text: string) {
  sendStatusEl.className = `status-banner is-${kind}`;
  sendStatusEl.textContent = text;
}

function getCurrentPreviewTitle(): string {
  if (loadedFile) return loadedFile.title;
  const m = magnetInput.value.trim();
  if (m.startsWith('magnet:')) return extractMagnetInfo(m).title;
  return 'Torrent';
}

function updatePreviewCard() {
  if (loadedFile) {
    manualPreview.style.display = 'block';
    manualTitle.textContent = loadedFile.title;
    manualMeta.textContent = loadedFile.meta;
  } else if (magnetInput.value.trim().startsWith('magnet:')) {
    const info = extractMagnetInfo(magnetInput.value.trim());
    manualPreview.style.display = 'block';
    manualTitle.textContent = info.title;
    manualMeta.textContent = `MAGNET • ${info.infoHash ? info.infoHash.slice(0, 10) : t('popup.noHash')}`;
  } else {
    manualPreview.style.display = 'none';
  }
  renderSendPresets();
}

async function handleSelectedFile(file: File) {
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    const info = await parseTorrentBytes(buf, file.name);
    loadedFile = {
      base64: bytesToBase64(buf),
      fileName: file.name,
      title: info.title,
      infoHash: info.infoHash,
      meta: `.TORRENT • ${formatBytes(info.totalBytes)} • ${t('common.filesCount', { count: info.fileCount ?? 1 })}`,
    };
    magnetInput.value = '';
    updatePreviewCard();
  } catch (err) {
    setSendStatus('err', err instanceof Error ? err.message : t('popup.invalidTorrent'));
  }
}

dropzone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) void handleSelectedFile(f);
});
dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('is-drag');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-drag'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('is-drag');
  const f = e.dataTransfer?.files?.[0];
  if (f) void handleSelectedFile(f);
});

magnetInput.addEventListener('input', () => {
  if (magnetInput.value.trim()) loadedFile = null;
  updatePreviewCard();
});

subfolderInput.addEventListener('input', () => renderSendPresets());

function renderSendPresets() {
  sendPresetsEl.innerHTML = '';
  const serverMap = new Map<string, ServerProfile>(settings.servers.map((s) => [s.id, s]));
  const currentTitle = getCurrentPreviewTitle();
  const suggested = suggestPresetId(settings.presets, currentTitle);

  for (const preset of settings.presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-btn';
    if (preset.id === suggested && (loadedFile || magnetInput.value.trim())) {
      btn.classList.add('is-suggested');
    }

    const srv = serverMap.get(preset.serverId);
    const resolvedPath = srv
      ? resolveTargetPath({
          server: srv,
          preset,
          torrentTitle: currentTitle,
          customSubfolder: subfolderInput.value.trim() || undefined,
        })
      : t('common.noServer');

    btn.innerHTML = `
      <span class="preset-emoji">${preset.emoji || '📁'}</span>
      <div class="preset-meta">
        <div class="preset-name"></div>
        <div class="preset-path"></div>
      </div>
    `;
    btn.querySelector('.preset-name')!.textContent = preset.name;
    btn.querySelector('.preset-path')!.textContent = srv ? `${srv.name} → ${resolvedPath}` : resolvedPath;

    btn.addEventListener('click', () => void sendManualToPreset(preset));
    sendPresetsEl.appendChild(btn);
  }
}

async function sendManualToPreset(preset: PresetRule) {
  const magnet = magnetInput.value.trim();
  if (!loadedFile && !magnet.startsWith('magnet:')) {
    setSendStatus('err', t('popup.needInput'));
    return;
  }

  setSendStatus('busy', t('overlay.sending', { name: preset.name }));
  const res = await sendBgMessage<DispatchResponse>({
    type: 'TP_DISPATCH_TORRENT',
    request: {
      presetId: preset.id,
      customSubfolder: subfolderInput.value.trim() || undefined,
      pausedOverride: pausedCheck.checked ? true : undefined,
      directPayload: loadedFile
        ? { torrentBase64: loadedFile.base64, torrentFileName: loadedFile.fileName }
        : { magnetUrl: magnet },
    },
  });

  if (res.ok) {
    setSendStatus('ok', res.message);
    loadedFile = null;
    magnetInput.value = '';
    updatePreviewCard();
  } else {
    setSendStatus('err', res.message);
  }
}

// --- Tasks tab ---
const LAST_TASKS_SERVER_KEY = 'trackerpath_last_tasks_server';
const serverSelect = document.getElementById('serverSelect') as HTMLSelectElement;
const tasksDsControlBtn = document.getElementById('tasksDsControlBtn') as HTMLButtonElement;
const tasksDiskSpaceEl = document.getElementById('tasksDiskSpace')!;
const tasksStatusEl = document.getElementById('tasksStatus')!;
const tasksListEl = document.getElementById('tasksList')!;
let tasksRequestSeq = 0;
let tasksPollTimer: ReturnType<typeof setTimeout> | null = null;
let popupServiceStatus: ServiceControlStatus | null = null;
let isPopupDsBusy = false;

function renderPopupDiskSpace(volumes?: VolumeSpaceInfo[]) {
  if (volumes && volumes.length > 0) {
    const parts = volumes.map((v) =>
      v.totalBytes && v.totalBytes > 0
        ? t('manager.diskFreeTotal', {
            label: v.label,
            free: formatBytes(v.freeBytes),
            total: formatBytes(v.totalBytes),
          })
        : t('manager.diskFreeOnly', {
            label: v.label,
            free: formatBytes(v.freeBytes),
          }),
    );
    tasksDiskSpaceEl.textContent = `💾 ${parts.join(' • ')}`;
    tasksDiskSpaceEl.style.display = 'block';
  } else {
    tasksDiskSpaceEl.style.display = 'none';
  }
}

function renderPopupServiceControl(status?: ServiceControlStatus | null) {
  popupServiceStatus = status?.supported ? status : null;
  if (!popupServiceStatus) {
    tasksDsControlBtn.style.display = 'none';
    tasksDsControlBtn.textContent = '';
    return;
  }
  tasksDsControlBtn.style.display = 'inline-flex';
  tasksDsControlBtn.disabled = isPopupDsBusy;
  if (popupServiceStatus.running) {
    tasksDsControlBtn.className = 'btn btn-sm btn-ds-running';
    tasksDsControlBtn.textContent = t('ds.stopShort');
    tasksDsControlBtn.title = t('ds.stopBtn');
  } else {
    tasksDsControlBtn.className = 'btn btn-sm btn-ds-stopped';
    tasksDsControlBtn.textContent = t('ds.startShort');
    tasksDsControlBtn.title = t('ds.startBtn');
  }
}

function stopTasksPolling() {
  if (tasksPollTimer) {
    clearTimeout(tasksPollTimer);
    tasksPollTimer = null;
  }
}

document.getElementById('refreshTasksBtn')?.addEventListener('click', () => void refreshTasks(false));
tasksDsControlBtn.addEventListener('click', async () => {
  const serverId = serverSelect.value;
  if (!serverId || !popupServiceStatus || isPopupDsBusy) return;
  const action = popupServiceStatus.running ? 'stop' : 'start';
  if (action === 'stop' && !window.confirm(t('ds.confirmStop'))) {
    return;
  }
  isPopupDsBusy = true;
  tasksDsControlBtn.disabled = true;
  tasksStatusEl.className = 'status-banner is-busy';
  tasksStatusEl.textContent = t(action === 'stop' ? 'ds.stopping' : 'ds.starting');
  try {
    const res = await sendBgMessage<ServiceControlResult>({
      type: 'TP_CONTROL_SERVICE',
      serverId,
      action,
    });
    renderPopupServiceControl({ supported: true, running: res.running });
    tasksStatusEl.className = `status-banner ${res.ok ? 'is-ok' : 'is-err'}`;
    tasksStatusEl.textContent = res.message;
    if (res.ok) {
      await refreshTasks(true);
    }
  } catch (err) {
    tasksStatusEl.className = 'status-banner is-err';
    tasksStatusEl.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    isPopupDsBusy = false;
    tasksDsControlBtn.disabled = false;
  }
});
serverSelect.addEventListener('change', () => {
  renderPopupServiceControl(null);
  void chrome.storage.local.set({ [LAST_TASKS_SERVER_KEY]: serverSelect.value });
  void refreshTasks(false);
});

async function refreshTasks(silent = false) {
  const serverId = serverSelect.value;
  if (!serverId) return;

  stopTasksPolling();
  const mySeq = ++tasksRequestSeq;
  if (!silent) {
    tasksStatusEl.className = 'status-banner is-busy';
    tasksStatusEl.textContent = t('popup.loadingTasks');
    tasksListEl.innerHTML = '';
  }

  const resp = await sendBgMessage<TaskListResponse>({ type: 'TP_LIST_TASKS', serverId });
  if (mySeq !== tasksRequestSeq) return;

  if (!resp.ok) {
    renderPopupDiskSpace(resp.volumes);
    renderPopupServiceControl(resp.serviceControl);
    tasksStatusEl.className = 'status-banner is-err';
    tasksStatusEl.textContent = resp.error || t('popup.tasksLoadError');
    return;
  }

  renderPopupDiskSpace(resp.volumes);
  renderPopupServiceControl(resp.serviceControl);

  const prevScroll = tasksListEl.scrollTop;
  tasksStatusEl.className = 'status-banner';
  tasksListEl.innerHTML = '';

  if (resp.tasks.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'muted';
    emptyEl.style.cssText = 'text-align:center;padding:16px;';
    emptyEl.textContent = t('popup.tasksEmpty');
    tasksListEl.appendChild(emptyEl);
  } else {
    const sorted = sortRemoteTasks(resp.tasks);
    const speedUnit = getEffectiveLanguage() === 'ru' ? '/с' : '/s';

    for (const task of sorted.slice(0, 50)) {
      const pct = Math.round(task.progress * 100);
      const speed = task.downloadSpeedBps > 0 ? ` • ${formatBytes(task.downloadSpeedBps)}${speedUnit}` : '';
      const isPaused = task.status === 'paused' || task.status === 'completed';
      const visualState = getTaskVisualState(task);
      const statusLabel =
        task.status === 'error'
          ? `${t('manager.stRowError')} • `
          : task.status === 'paused'
            ? `${t('common.pause')} • `
            : task.status === 'queued'
              ? `${t('manager.stRowQueued')} • `
              : task.status === 'moving'
                ? `${t('manager.stRowMoving')} • `
                : task.status === 'seeding'
                  ? `${t('manager.stRowSeeding')} • `
                  : task.status === 'completed'
                    ? `${t('manager.stRowCompleted')} • `
                    : '';

      const el = document.createElement('div');
      el.className = `task-item st-${visualState}`;
      el.innerHTML = `
        <div class="task-top">
          <div class="task-title"></div>
          <button class="btn btn-sm task-toggle-btn">${isPaused ? '▶' : '⏸'}</button>
        </div>
        <div class="bar st-${visualState}"><div class="bar-fill st-${visualState}" style="width:${pct}%"></div></div>
        <div class="task-sub"></div>
      `;
      el.querySelector('.task-title')!.textContent = task.title || task.infoHash;
      const subEl = el.querySelector('.task-sub')!;
      subEl.textContent = `${statusLabel}${pct}% • ${formatBytes(task.totalBytes)}${speed} • `;
      const pathSpan = document.createElement('span');
      pathSpan.textContent = task.savePath || '—';
      const srv = settings.servers.find((s) => s.id === serverId);
      const explorerPath = srv && task.savePath ? resolveExplorerPath(srv, task.savePath) : '';
      if (srv && explorerPath) {
        pathSpan.style.cursor = 'pointer';
        pathSpan.title = t('explorer.openTitle', { path: explorerPath });
        pathSpan.addEventListener('mouseenter', () => {
          pathSpan.style.color = '#93c5fd';
          pathSpan.style.textDecoration = 'underline';
        });
        pathSpan.addEventListener('mouseleave', () => {
          pathSpan.style.color = '';
          pathSpan.style.textDecoration = '';
        });
        pathSpan.addEventListener('click', async (e) => {
          e.stopPropagation();
          const res = await sendBgMessage<OpenExplorerResult>({
            type: 'TP_OPEN_EXPLORER',
            serverId: srv.id,
            path: task.savePath,
          });
          if (res.ok) {
            const opened = res.openedPath || explorerPath;
            tasksStatusEl.className = 'status-banner is-ok';
            tasksStatusEl.textContent = res.fallbackParent
              ? t('explorer.openedParent', { path: opened })
              : t('explorer.opened', { path: opened });
          } else {
            tasksStatusEl.className = 'status-banner is-err';
            tasksStatusEl.textContent = res.error || t('explorer.openError');
          }
        });
      }
      subEl.appendChild(pathSpan);

      const toggleBtn = el.querySelector('.task-toggle-btn') as HTMLButtonElement | null;
      toggleBtn?.addEventListener('click', async () => {
        toggleBtn.disabled = true;
        const actionRes = await sendBgMessage<{ ok: boolean; error?: string }>({
          type: isPaused ? 'TP_RESUME_TASK' : 'TP_PAUSE_TASK',
          serverId,
          taskId: task.id,
        });
        if (mySeq !== tasksRequestSeq) return;
        if (!actionRes.ok) {
          toggleBtn.disabled = false;
          tasksStatusEl.className = 'status-banner is-err';
          tasksStatusEl.textContent = actionRes.error || t('popup.taskToggleError');
          return;
        }
        await refreshTasks(true);
      });

      tasksListEl.appendChild(el);
    }
    tasksListEl.scrollTop = prevScroll;
  }

  if (panels.tasks.classList.contains('is-active')) {
    const hasActive = resp.tasks.some(
      (t) => t.status === 'downloading' || t.status === 'queued' || t.status === 'moving',
    );
    tasksPollTimer = setTimeout(() => {
      if (panels.tasks.classList.contains('is-active')) {
        void refreshTasks(true);
      }
    }, hasActive ? 2000 : 5000);
  }
}

// --- History tab ---
const historyListEl = document.getElementById('historyList')!;
document.getElementById('clearHistoryBtn')?.addEventListener('click', async () => {
  await clearHistory();
  await renderHistory();
});

async function renderHistory() {
  const history = await loadHistory();
  historyListEl.innerHTML = '';
  if (history.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'muted';
    emptyEl.style.cssText = 'text-align:center;padding:16px;';
    emptyEl.textContent = t('popup.historyEmpty');
    historyListEl.appendChild(emptyEl);
    return;
  }

  const locale = getDateLocale();
  for (const entry of history) {
    const el = document.createElement('div');
    el.className = 'task-item';
    const dt = new Date(entry.createdAt).toLocaleString(locale, {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    el.innerHTML = `
      <div class="task-top">
        <div class="task-title"></div>
        <span class="badge ${entry.ok ? 'badge-ok' : 'badge-err'}">${entry.ok ? t('common.ok') : t('common.error')}</span>
      </div>
      <div class="task-sub"></div>
    `;
    el.querySelector('.task-title')!.textContent = entry.title;
    el.querySelector('.task-sub')!.textContent = entry.ok
      ? `${dt} • ${entry.presetName} (${entry.serverName}) → ${entry.targetPath}`
      : `${dt} • ${entry.presetName}: ${entry.error || t('common.error')}`;
    historyListEl.appendChild(el);
  }
}

async function init() {
  const versionEl = document.getElementById('appVersion');
  if (versionEl) versionEl.textContent = `v${chrome.runtime.getManifest().version}`;
  settings = await loadSettings();
  setCurrentLanguage(settings.language);
  applyDomTranslations();
  serverSelect.innerHTML = '';
  for (const srv of settings.servers) {
    const opt = document.createElement('option');
    opt.value = srv.id;
    opt.textContent = `${srv.name} (${srv.type === 'synology' ? 'Synology' : 'qBittorrent'})`;
    serverSelect.appendChild(opt);
  }
  const stored = await chrome.storage.local.get(LAST_TASKS_SERVER_KEY);
  const lastServerId = stored[LAST_TASKS_SERVER_KEY] as string | undefined;
  if (lastServerId && settings.servers.some((s) => s.id === lastServerId)) {
    serverSelect.value = lastServerId;
  }
  renderSendPresets();
}

void init();

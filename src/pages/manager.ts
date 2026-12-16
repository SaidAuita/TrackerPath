import { applyDomTranslations, getDateLocale, getEffectiveLanguage, setCurrentLanguage, t } from '../core/i18n';
import {
  sendBgMessage,
  type BatchActionResult,
  type MissingFilesResult,
  type OpenExplorerResult,
  type ServiceControlResult,
  type TaskListResponse,
} from '../core/messages';
import { requestOriginPermission } from '../core/permissions';
import {
  analyzeCrossVolumeMove,
  formatMoveTargetPath,
  resolveExplorerPath,
  resolveTargetPath,
} from '../core/path-engine';
import { loadSettings } from '../core/storage';
import { getTaskVisualState, getVolumeSpaceSeverity } from '../core/task-visual';
import { formatBytes } from '../core/torrent-parser';
import type {
  BatchTaskDescriptor,
  PresetRule,
  RemoteTask,
  ServerProfile,
  ServiceControlStatus,
  TrackerPathSettings,
  VolumeSpaceInfo,
} from '../core/types';

type SortKey =
  | 'title'
  | 'status'
  | 'totalBytes'
  | 'uploadedBytes'
  | 'ratio'
  | 'trackerSeeds'
  | 'trackerDomain'
  | 'addedAtMs';

const LAST_MANAGER_SERVER_KEY = 'trackerpath_last_manager_server';
const LAST_MANAGER_PAGE_SIZE_KEY = 'trackerpath_manager_page_size';

let settings: TrackerPathSettings;
let allTasks: RemoteTask[] = [];
let filteredTasks: RemoteTask[] = [];
const selectedIds = new Set<string>();
let lastClickedIdx: number | null = null;
let sortKey: SortKey = 'addedAtMs';
let sortDir: 'asc' | 'desc' = 'desc';
let currentPage = 1;
let pageSize: '50' | '100' | '200' | '300' | 'all' = '50';
let loadSeq = 0;
let movingPollTimer: ReturnType<typeof setTimeout> | null = null;
let wasMoving = false;
let isBulkBusy = false;
let bulkLockEpoch = 0;
let currentServiceStatus: ServiceControlStatus | null = null;
let isDsBusy = false;
const missingFileIds = new Set<string>();
let hasScannedMissing = false;
let isMissingCheckBusy = false;

const serverSelect = document.getElementById('serverSelect') as HTMLSelectElement;
const refreshBtn = document.getElementById('refreshBtn') as HTMLButtonElement;
const dsControlBtn = document.getElementById('dsControlBtn') as HTMLButtonElement;
const summaryText = document.getElementById('summaryText')!;
const diskSpaceBadge = document.getElementById('diskSpaceBadge')!;
const searchInput = document.getElementById('searchInput') as HTMLInputElement;
const folderFilter = document.getElementById('folderFilter') as HTMLSelectElement;
const trackerFilter = document.getElementById('trackerFilter') as HTMLSelectElement;
const statusFilter = document.getElementById('statusFilter') as HTMLSelectElement;
const minSizeGbInput = document.getElementById('minSizeGbInput') as HTMLInputElement;
const minRatioInput = document.getElementById('minRatioInput') as HTMLInputElement;
const maxSeedsInput = document.getElementById('maxSeedsInput') as HTMLInputElement;
const pageSizeSelect = document.getElementById('pageSizeSelect') as HTMLSelectElement;
const findMissingBtn = document.getElementById('findMissingBtn') as HTMLButtonElement;
const resetFiltersBtn = document.getElementById('resetFiltersBtn') as HTMLButtonElement;
const pagerSlots = [
  {
    bar: document.getElementById('pagerBarTop')!,
    info: document.getElementById('pageInfoTextTop')!,
    buttons: document.getElementById('pageButtonsTop')!,
  },
  {
    bar: document.getElementById('pagerBar')!,
    info: document.getElementById('pageInfoText')!,
    buttons: document.getElementById('pageButtons')!,
  },
];

const bulkBar = document.getElementById('bulkBar')!;
const selectedSummary = document.getElementById('selectedSummary')!;
const clearSelBtn = document.getElementById('clearSelBtn') as HTMLButtonElement;
const movePresetSelect = document.getElementById('movePresetSelect') as HTMLSelectElement;
const movePathInput = document.getElementById('movePathInput') as HTMLInputElement;
const uncPathInput = document.getElementById('uncPathInput') as HTMLInputElement;
const moveBtn = document.getElementById('moveBtn') as HTMLButtonElement;
const pauseSelBtn = document.getElementById('pauseSelBtn') as HTMLButtonElement;
const resumeSelBtn = document.getElementById('resumeSelBtn') as HTMLButtonElement;
const deleteTaskOnlyBtn = document.getElementById('deleteTaskOnlyBtn') as HTMLButtonElement;
const deleteWithFilesBtn = document.getElementById('deleteWithFilesBtn') as HTMLButtonElement;
const crossVolumeWarn = document.getElementById('crossVolumeWarn')!;
const crossVolumeText = document.getElementById('crossVolumeText')!;
const fixSameVolBtn = document.getElementById('fixSameVolBtn') as HTMLButtonElement;
let suggestedLocalPath = '';

const statusBanner = document.getElementById('statusBanner')!;
const selectAllChk = document.getElementById('selectAllChk') as HTMLInputElement;
const tasksTbody = document.getElementById('tasksTbody')!;

document.getElementById('openOptionsBtn')?.addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
});

function setBanner(kind: 'busy' | 'ok' | 'err' | 'none', text = '') {
  if (kind === 'none') {
    statusBanner.className = 'status-banner';
    statusBanner.textContent = '';
    return;
  }
  statusBanner.className = `status-banner is-${kind}`;
  statusBanner.textContent = text;
}

function currentServer(): ServerProfile | undefined {
  return settings.servers.find((s) => s.id === serverSelect.value);
}

function renderDiskSpace(volumes?: VolumeSpaceInfo[]) {
  if (!volumes || volumes.length === 0) {
    diskSpaceBadge.style.display = 'none';
    diskSpaceBadge.textContent = '';
    return;
  }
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
  const severity = getVolumeSpaceSeverity(volumes[0]);
  diskSpaceBadge.className = `badge ${
    severity === 'crit' ? 'st-error' : severity === 'low' ? 'st-paused' : 'st-completed'
  }`;
  diskSpaceBadge.textContent = `💾 ${parts.join(' • ')}`;
  diskSpaceBadge.style.display = 'inline-flex';
}

function renderServiceControl(status?: ServiceControlStatus | null) {
  currentServiceStatus = status?.supported ? status : null;
  findMissingBtn.style.display = currentServiceStatus ? 'inline-flex' : 'none';
  if (!currentServiceStatus) {
    dsControlBtn.style.display = 'none';
    dsControlBtn.textContent = '';
    return;
  }
  dsControlBtn.style.display = 'inline-flex';
  dsControlBtn.disabled = isDsBusy;
  if (currentServiceStatus.running) {
    dsControlBtn.className = 'btn btn-ds-running';
    dsControlBtn.textContent = t('ds.stopBtn');
  } else {
    dsControlBtn.className = 'btn btn-ds-stopped';
    dsControlBtn.textContent = t('ds.startBtn');
  }
}

function populateMovePresets() {
  const srv = currentServer();
  movePresetSelect.innerHTML = '';
  const defaultOpt = document.createElement('option');
  defaultOpt.value = '';
  defaultOpt.textContent = t('manager.choosePreset');
  movePresetSelect.appendChild(defaultOpt);
  if (!srv) return;
  const presets = settings.presets.filter((p) => p.serverId === srv.id);
  for (const preset of presets) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    const previewPath = resolveTargetPath({
      server: srv,
      preset: { ...preset, subfolderMode: 'none' },
      torrentTitle: '',
    });
    opt.textContent = `${preset.emoji} ${preset.name} (${previewPath})`;
    movePresetSelect.appendChild(opt);
  }
}

function populateFolderAndTrackerFilters() {
  const prevFolder = folderFilter.value;
  const prevTracker = trackerFilter.value;

  const folders = new Set<string>();
  const trackers = new Set<string>();
  for (const task of allTasks) {
    if (task.savePath) folders.add(task.savePath);
    if (task.trackerDomain) trackers.add(task.trackerDomain);
  }

  folderFilter.innerHTML = '';
  const allFOpt = document.createElement('option');
  allFOpt.value = '__all__';
  allFOpt.textContent = t('manager.allFolders', { count: allTasks.length });
  folderFilter.appendChild(allFOpt);
  for (const f of Array.from(folders).sort()) {
    const opt = document.createElement('option');
    opt.value = f;
    opt.textContent = f;
    folderFilter.appendChild(opt);
  }
  if (Array.from(folderFilter.options).some((o) => o.value === prevFolder)) {
    folderFilter.value = prevFolder;
  }

  trackerFilter.innerHTML = '';
  const allTOpt = document.createElement('option');
  allTOpt.value = '__all__';
  allTOpt.textContent = t('manager.allTrackers');
  trackerFilter.appendChild(allTOpt);
  for (const tr of Array.from(trackers).sort()) {
    const opt = document.createElement('option');
    opt.value = tr;
    opt.textContent = tr;
    trackerFilter.appendChild(opt);
  }
  if (Array.from(trackerFilter.options).some((o) => o.value === prevTracker)) {
    trackerFilter.value = prevTracker;
  }
}

function formatTaskStatus(task: RemoteTask): string {
  switch (task.status) {
    case 'moving':
      return t('manager.stRowMoving');
    case 'downloading':
      return t('manager.stRowDownloading', { pct: Math.round(task.progress * 100) });
    case 'queued':
      return t('manager.stRowQueued');
    case 'seeding':
      return t('manager.stRowSeeding');
    case 'completed':
      return t('manager.stRowCompleted');
    case 'paused':
      return t('manager.stRowPaused', { pct: Math.round(task.progress * 100) });
    case 'error':
      return t('manager.stRowError');
  }
}

function formatDateShort(ms?: number): string {
  if (!ms || ms <= 0) return '—';
  return new Date(ms).toLocaleDateString(getDateLocale(), {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
  });
}

function getPaginationSlice(): {
  pageTasks: RemoteTask[];
  totalPages: number;
  startIdx: number;
  endIdx: number;
} {
  const total = filteredTasks.length;
  if (total === 0) {
    currentPage = 1;
    return { pageTasks: [], totalPages: 1, startIdx: 0, endIdx: 0 };
  }
  if (pageSize === 'all') {
    currentPage = 1;
    return { pageTasks: filteredTasks, totalPages: 1, startIdx: 0, endIdx: total };
  }
  const size = Number(pageSize) || 50;
  const totalPages = Math.max(1, Math.ceil(total / size));
  if (currentPage > totalPages) currentPage = totalPages;
  if (currentPage < 1) currentPage = 1;
  const startIdx = (currentPage - 1) * size;
  const endIdx = Math.min(total, startIdx + size);
  return {
    pageTasks: filteredTasks.slice(startIdx, endIdx),
    totalPages,
    startIdx,
    endIdx,
  };
}

function updateBulkBar() {
  const selectedTasks = allTasks.filter((task) => selectedIds.has(task.id));
  const count = selectedTasks.length;
  bulkBar.classList.toggle('is-visible', count > 0);
  if (count > 0) {
    const sumBytes = selectedTasks.reduce((acc, task) => acc + (task.totalBytes || 0), 0);
    selectedSummary.textContent = t('manager.selectedSummary', { count, size: formatBytes(sumBytes) });
  }

  const { pageTasks } = getPaginationSlice();
  const allVisibleSelected =
    pageTasks.length > 0 && pageTasks.every((task) => selectedIds.has(task.id));
  selectAllChk.checked = allVisibleSelected;
  selectAllChk.indeterminate =
    !allVisibleSelected && pageTasks.some((task) => selectedIds.has(task.id));

  setBulkDisabled(isBulkBusy);
  updateCrossVolumeWarning();
}

function getCrossVolumeAnalysis() {
  const srv = currentServer();
  const targetPath = movePathInput.value.trim();
  const selectedTasks = allTasks.filter((t) => selectedIds.has(t.id));
  if (!srv || !targetPath || selectedTasks.length === 0) {
    return null;
  }
  const preset = settings.presets.find((p) => p.id === movePresetSelect.value);
  return analyzeCrossVolumeMove({
    clientType: srv.type,
    sourcePaths: selectedTasks.map((t) => t.savePath),
    targetPath,
    defaultRootPath: srv.defaultRootPath,
    presetTargetPath: preset?.targetPath,
  });
}

function updateCrossVolumeWarning() {
  const analysis = getCrossVolumeAnalysis();
  if (!analysis || !analysis.isCrossVolume) {
    crossVolumeWarn.style.display = 'none';
    suggestedLocalPath = '';
    return;
  }

  crossVolumeWarn.style.display = 'flex';
  crossVolumeText.textContent = t('manager.crossVolWarn', {
    src: analysis.sourceRoots.join(', '),
    dst: analysis.targetRoot,
  });
  if (analysis.suggestedSameVolumePath) {
    suggestedLocalPath = analysis.suggestedSameVolumePath;
    fixSameVolBtn.style.display = 'inline-flex';
    fixSameVolBtn.textContent = t('manager.fixSameVol', { path: suggestedLocalPath });
  } else {
    suggestedLocalPath = '';
    fixSameVolBtn.style.display = 'none';
  }
}

function applyFiltersAndRender(resetPage = false) {
  if (resetPage) {
    currentPage = 1;
    lastClickedIdx = null;
  }
  const q = searchInput.value.trim().toLowerCase();
  const fVal = folderFilter.value;
  const tVal = trackerFilter.value;
  const sVal = statusFilter.value;
  const minGb = Number(minSizeGbInput.value);
  const minRatio = Number(minRatioInput.value);
  const maxSeeds = maxSeedsInput.value.trim() === '' ? NaN : Number(maxSeedsInput.value);

  filteredTasks = allTasks.filter((task) => {
    if (q) {
      const hay = `${task.title} ${task.savePath} ${task.trackerDomain ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (fVal !== '__all__') {
      if (task.savePath !== fVal) return false;
    }
    if (tVal !== '__all__' && task.trackerDomain !== tVal) return false;
    if (sVal === '__missing__') {
      if (!missingFileIds.has(task.id)) return false;
    } else if (sVal !== '__all__' && task.status !== sVal) {
      return false;
    }
    if (Number.isFinite(minGb) && minGb > 0) {
      if (task.totalBytes < minGb * 1024 * 1024 * 1024) return false;
    }
    if (Number.isFinite(minRatio) && minRatio > 0) {
      if ((task.ratio ?? 0) < minRatio) return false;
    }
    if (Number.isFinite(maxSeeds) && maxSeeds >= 0) {
      const seeds = task.trackerSeeds ?? 999999;
      if (seeds > maxSeeds) return false;
    }
    return true;
  });

  filteredTasks.sort((a, b) => {
    const mul = sortDir === 'asc' ? 1 : -1;
    switch (sortKey) {
      case 'title':
        return a.title.localeCompare(b.title, getEffectiveLanguage()) * mul;
      case 'status':
        return a.status.localeCompare(b.status) * mul;
      case 'totalBytes':
        return (a.totalBytes - b.totalBytes) * mul;
      case 'uploadedBytes':
        return ((a.uploadedBytes ?? 0) - (b.uploadedBytes ?? 0)) * mul;
      case 'ratio':
        return ((a.ratio ?? 0) - (b.ratio ?? 0)) * mul;
      case 'trackerSeeds':
        return ((a.trackerSeeds ?? -1) - (b.trackerSeeds ?? -1)) * mul;
      case 'trackerDomain':
        return (a.trackerDomain ?? '').localeCompare(b.trackerDomain ?? '') * mul;
      case 'addedAtMs': {
        const at = Math.max(a.addedAtMs ?? 0, a.completedAtMs ?? 0);
        const bt = Math.max(b.addedAtMs ?? 0, b.completedAtMs ?? 0);
        return (at - bt) * mul;
      }
    }
  });

  const totalVisibleBytes = filteredTasks.reduce((acc, task) => acc + (task.totalBytes || 0), 0);
  summaryText.textContent = t('manager.shownSummary', {
    shown: filteredTasks.length,
    total: allTasks.length,
    size: formatBytes(totalVisibleBytes),
  });

  renderTable();
  updateBulkBar();
}

function buildPageTokens(current: number, total: number): Array<number | 'ellipsis'> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  const pages = new Set<number>([1, total, current - 1, current, current + 1]);
  if (current <= 3) {
    pages.add(2);
    pages.add(3);
    pages.add(4);
  }
  if (current >= total - 2) {
    pages.add(total - 1);
    pages.add(total - 2);
    pages.add(total - 3);
  }
  const sorted = Array.from(pages)
    .filter((p) => p >= 1 && p <= total)
    .sort((a, b) => a - b);

  const out: Array<number | 'ellipsis'> = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) {
      out.push('ellipsis');
    }
    out.push(sorted[i]);
  }
  return out;
}

function renderPagination(total: number, totalPages: number, startIdx: number, endIdx: number) {
  if (total === 0) {
    for (const slot of pagerSlots) slot.bar.style.display = 'none';
    return;
  }
  const infoText = t('manager.pageInfo', {
    from: startIdx + 1,
    to: endIdx,
    total,
    page: currentPage,
    pages: totalPages,
  });

  const goTo = (page: number) => {
    const clamped = Math.min(Math.max(1, page), totalPages);
    if (clamped === currentPage) return;
    currentPage = clamped;
    lastClickedIdx = null;
    renderTable();
    updateBulkBar();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const makeBtn = (label: string, targetPage: number, disabled: boolean, isCurrent = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn btn-sm${isCurrent ? ' is-current' : ''}`;
    b.textContent = label;
    b.disabled = disabled;
    if (!disabled && !isCurrent) {
      b.addEventListener('click', () => goTo(targetPage));
    }
    return b;
  };

  const tokens = totalPages > 1 ? buildPageTokens(currentPage, totalPages) : [];

  for (const slot of pagerSlots) {
    slot.bar.style.display = 'flex';
    slot.info.textContent = infoText;
    slot.buttons.innerHTML = '';
    if (totalPages <= 1) continue;

    slot.buttons.appendChild(makeBtn('⏮', 1, currentPage <= 1));
    slot.buttons.appendChild(makeBtn('◀', currentPage - 1, currentPage <= 1));

    for (const tok of tokens) {
      if (tok === 'ellipsis') {
        const span = document.createElement('span');
        span.className = 'pager-ellipsis';
        span.textContent = '…';
        slot.buttons.appendChild(span);
      } else {
        slot.buttons.appendChild(makeBtn(String(tok), tok, false, tok === currentPage));
      }
    }

    slot.buttons.appendChild(makeBtn('▶', currentPage + 1, currentPage >= totalPages));
    slot.buttons.appendChild(makeBtn('⏭', totalPages, currentPage >= totalPages));
  }
}

function renderTable() {
  tasksTbody.innerHTML = '';
  const { pageTasks, totalPages, startIdx, endIdx } = getPaginationSlice();
  renderPagination(filteredTasks.length, totalPages, startIdx, endIdx);

  if (pageTasks.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 9;
    td.style.cssText = 'text-align:center;padding:28px;color:var(--muted);';
    td.textContent = t('manager.emptyTable');
    tr.appendChild(td);
    tasksTbody.appendChild(tr);
    return;
  }

  for (let i = 0; i < pageTasks.length; i++) {
    const task = pageTasks[i];
    const isSel = selectedIds.has(task.id);
    const ratioVal = task.ratio ?? 0;
    const ratioClass = ratioVal >= 1 ? 'pill-ok' : ratioVal < 0.4 ? 'pill-low' : '';
    const seedsText = task.trackerSeeds != null ? String(task.trackerSeeds) : '—';
    const peersText = task.trackerPeers != null ? String(task.trackerPeers) : '—';
    const isLowSeeds = task.trackerSeeds != null && task.trackerSeeds <= 2;
    const visualState = getTaskVisualState(task);

    const tr = document.createElement('tr');
    tr.className = `st-${visualState}`;
    if (isSel) tr.classList.add('is-selected');

    tr.innerHTML = `
      <td><input type="checkbox" class="row-chk" ${isSel ? 'checked' : ''} /></td>
      <td>
        <div class="t-name"></div>
        <div class="t-path"></div>
      </td>
      <td class="num"><span class="badge st-${visualState}">${formatTaskStatus(task)}</span></td>
      <td class="num">${formatBytes(task.totalBytes)}</td>
      <td class="num">${formatBytes(task.uploadedBytes ?? 0)}</td>
      <td class="num"><span class="${ratioClass}">${ratioVal.toFixed(2)}</span></td>
      <td class="num">
        ${seedsText} / ${peersText}
        ${isLowSeeds ? `<span class="pill-warn" title="${t('manager.rareTitle')}">${t('manager.rareBadge')}</span>` : ''}
      </td>
      <td>
        <div class="t-tracker"></div>
        <div class="t-tracker-st" style="font-size:11px;color:var(--muted);"></div>
      </td>
      <td class="num">
        <div>${formatDateShort(task.addedAtMs)}</div>
        ${task.lastActivityMs ? `<div style="font-size:11px;color:var(--muted);" title="${t('manager.lastActTitle')}">${t('manager.lastActPrefix')} ${formatDateShort(task.lastActivityMs)}</div>` : ''}
      </td>
    `;

    tr.querySelector('.t-name')!.textContent = task.title || task.infoHash;
    if (missingFileIds.has(task.id)) {
      const missBadge = document.createElement('span');
      missBadge.className = 'badge st-error';
      missBadge.style.marginLeft = '6px';
      missBadge.textContent = t('manager.missingBadge');
      tr.querySelector('.t-name')!.appendChild(missBadge);
    }
    const pathEl = tr.querySelector('.t-path') as HTMLElement;
    pathEl.textContent = task.savePath || '—';
    const srv = currentServer();
    const explorerPath = srv && task.savePath ? resolveExplorerPath(srv, task.savePath) : '';
    if (srv && explorerPath) {
      pathEl.classList.add('t-path-link');
      pathEl.title = t('explorer.openTitle', { path: explorerPath });
      pathEl.addEventListener('click', async (e) => {
        e.stopPropagation();
        const res = await sendBgMessage<OpenExplorerResult>({
          type: 'TP_OPEN_EXPLORER',
          serverId: srv.id,
          path: task.savePath,
        });
        if (res.ok) {
          const opened = res.openedPath || explorerPath;
          setBanner(
            'ok',
            res.fallbackParent
              ? t('explorer.openedParent', { path: opened })
              : t('explorer.opened', { path: opened }),
          );
        } else {
          setBanner('err', res.error || t('explorer.openError'));
        }
      });
    }
    tr.querySelector('.t-tracker')!.textContent = task.trackerDomain || '—';
    tr.querySelector('.t-tracker-st')!.textContent =
      task.trackerStatus && task.trackerStatus.toLowerCase() !== 'working' ? task.trackerStatus : '';

    const chk = tr.querySelector('.row-chk') as HTMLInputElement;
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      const checked = chk.checked;
      if (e.shiftKey && lastClickedIdx !== null) {
        const start = Math.min(lastClickedIdx, i);
        const end = Math.max(lastClickedIdx, i);
        for (let k = start; k <= end; k++) {
          if (checked) selectedIds.add(pageTasks[k].id);
          else selectedIds.delete(pageTasks[k].id);
        }
        renderTable();
      } else {
        if (checked) selectedIds.add(task.id);
        else selectedIds.delete(task.id);
        tr.classList.toggle('is-selected', checked);
      }
      lastClickedIdx = i;
      updateBulkBar();
    });

    tasksTbody.appendChild(tr);
  }
}

async function loadTasks(silent = false) {
  const srv = currentServer();
  if (!srv) return;
  if (movingPollTimer) {
    clearTimeout(movingPollTimer);
    movingPollTimer = null;
  }
  const seq = ++loadSeq;
  if (!silent) {
    setBanner('busy', t('manager.loadingDetails', { name: srv.name }));
  }
  refreshBtn.disabled = true;

  const resp = await sendBgMessage<TaskListResponse>({
    type: 'TP_LIST_TASKS',
    serverId: srv.id,
    includeDetails: true,
  });
  if (seq !== loadSeq) return;
  refreshBtn.disabled = false;

  if (!resp.ok) {
    if (resp.volumes && resp.volumes.length > 0) {
      renderDiskSpace(resp.volumes);
    } else if (!silent || allTasks.length === 0) {
      renderDiskSpace([]);
    }
    renderServiceControl(resp.serviceControl);
    if (!silent || allTasks.length === 0) {
      allTasks = [];
      applyFiltersAndRender();
    }
    setBanner('err', resp.error || t('popup.tasksLoadError'));
    return;
  }

  allTasks = resp.tasks;
  renderDiskSpace(resp.volumes);
  renderServiceControl(resp.serviceControl);
  const movingCount = allTasks.filter((task) => task.status === 'moving').length;
  const activeDownloadCount = allTasks.filter(
    (task) => task.status === 'downloading' || task.status === 'queued',
  ).length;

  if (movingCount > 0) {
    wasMoving = true;
    setBanner('busy', t('manager.movingProgress', { count: movingCount }));
  } else if (wasMoving) {
    wasMoving = false;
    setBanner('ok', t('manager.movingDone'));
  } else if (!silent) {
    setBanner('none');
  }

  if ((movingCount > 0 || activeDownloadCount > 0) && !document.hidden && !isBulkBusy) {
    const delayMs = movingCount > 0 ? 2500 : 5000;
    movingPollTimer = setTimeout(() => {
      if (!isBulkBusy) {
        void loadTasks(true);
      }
    }, delayMs);
  }

  // Prune selections no longer present
  const present = new Set(allTasks.map((t) => t.id));
  for (const id of Array.from(selectedIds)) {
    if (!present.has(id)) selectedIds.delete(id);
  }
  for (const id of Array.from(missingFileIds)) {
    if (!present.has(id)) missingFileIds.delete(id);
  }
  populateFolderAndTrackerFilters();
  applyFiltersAndRender();
}

function getSelectedDescriptors(): BatchTaskDescriptor[] {
  return allTasks
    .filter((t) => selectedIds.has(t.id))
    .map((t) => ({
      id: t.id,
      infoHash: t.infoHash,
      title: t.title,
      savePath: t.savePath,
      rootContentNames: t.rootContentNames,
    }));
}

function setBulkDisabled(disabled: boolean) {
  moveBtn.disabled = disabled;
  pauseSelBtn.disabled = disabled;
  resumeSelBtn.disabled = disabled;
  deleteTaskOnlyBtn.disabled = disabled;
  deleteWithFilesBtn.disabled = disabled;
}

async function withBulkLock(action: () => Promise<void>) {
  if (isBulkBusy) return;
  const myEpoch = ++bulkLockEpoch;
  if (movingPollTimer) {
    clearTimeout(movingPollTimer);
    movingPollTimer = null;
  }
  isBulkBusy = true;
  setBulkDisabled(true);
  try {
    await action();
  } catch (err) {
    if (myEpoch === bulkLockEpoch) {
      setBanner('err', err instanceof Error ? err.message : String(err));
    }
  } finally {
    if (myEpoch === bulkLockEpoch) {
      isBulkBusy = false;
      setBulkDisabled(false);
      updateBulkBar();
    }
  }
}

movePresetSelect.addEventListener('change', () => {
  const srv = currentServer();
  const preset: PresetRule | undefined = settings.presets.find((p) => p.id === movePresetSelect.value);
  if (!srv || !preset) {
    updateCrossVolumeWarning();
    return;
  }
  movePathInput.value = resolveTargetPath({
    server: srv,
    preset: { ...preset, subfolderMode: 'none' },
    torrentTitle: '',
  });
  uncPathInput.value = '';
  updateCrossVolumeWarning();
});

uncPathInput.addEventListener('input', () => {
  const srv = currentServer();
  if (!srv) return;
  const raw = uncPathInput.value.trim();
  if (!raw) return;
  const converted = formatMoveTargetPath(srv.type, raw);
  if (converted) {
    movePresetSelect.value = '';
    movePathInput.value = converted;
    updateCrossVolumeWarning();
  }
});

movePathInput.addEventListener('input', () => updateCrossVolumeWarning());

fixSameVolBtn.addEventListener('click', () => {
  if (suggestedLocalPath) {
    movePathInput.value = suggestedLocalPath;
    updateCrossVolumeWarning();
  }
});

moveBtn.addEventListener('click', async () => {
  const srv = currentServer();
  const rawInput = movePathInput.value.trim() || uncPathInput.value.trim();
  const targetPath = srv ? formatMoveTargetPath(srv.type, rawInput) : rawInput;
  if (targetPath && movePathInput.value !== targetPath) {
    movePathInput.value = targetPath;
  }
  const selectedTasks = allTasks.filter((task) => selectedIds.has(task.id));
  if (!srv || selectedTasks.length === 0) return;
  if (!targetPath) {
    setBanner('err', t('manager.needMovePath'));
    return;
  }

  const readyTasks = selectedTasks.filter((task) => task.status !== 'moving');
  if (readyTasks.length === 0) {
    setBanner('busy', t('manager.alreadyMoving'));
    return;
  }

  const analysis = getCrossVolumeAnalysis();
  if (analysis?.isCrossVolume) {
    const hint = analysis.suggestedSameVolumePath
      ? t('manager.confirmCrossVolHint', { path: analysis.suggestedSameVolumePath })
      : '';
    const ok = window.confirm(
      t('manager.confirmCrossVol', {
        src: analysis.sourceRoots.join(', '),
        dst: analysis.targetRoot,
        hint,
      }),
    );
    if (!ok) return;
  }

  const descriptors: BatchTaskDescriptor[] = readyTasks.map((task) => ({
    id: task.id,
    infoHash: task.infoHash,
    title: task.title,
    savePath: task.savePath,
    rootContentNames: task.rootContentNames,
  }));

  const preset = settings.presets.find((p) => p.id === movePresetSelect.value);
  let shouldReload = false;
  await withBulkLock(async () => {
    setBanner('busy', t('manager.movingReq', { count: descriptors.length, path: targetPath }));

    const res = await sendBgMessage<BatchActionResult>({
      type: 'TP_MOVE_TASKS',
      serverId: srv.id,
      tasks: descriptors,
      targetPath,
      category: preset?.category,
    });

    if (res?.ok) {
      setBanner('ok', res.message);
      selectedIds.clear();
      shouldReload = true;
    } else {
      const errDetail = res?.errors?.[0] ? ` (${res.errors[0]})` : '';
      setBanner('err', `${res?.message || t('common.error')}${errDetail}`);
      if (res && res.succeeded > 0) shouldReload = true;
    }
  });
  if (shouldReload) {
    await loadTasks(true);
  }
});

pauseSelBtn.addEventListener('click', async () => {
  const srv = currentServer();
  const descriptors = getSelectedDescriptors();
  if (!srv || descriptors.length === 0) return;
  let shouldReload = false;
  await withBulkLock(async () => {
    setBanner('busy', t('manager.pausingReq', { count: descriptors.length }));
    for (const d of descriptors) {
      await sendBgMessage({ type: 'TP_PAUSE_TASK', serverId: srv.id, taskId: d.id });
    }
    setBanner('ok', t('manager.pausedDone', { count: descriptors.length }));
    shouldReload = true;
  });
  if (shouldReload) {
    await loadTasks(true);
  }
});

resumeSelBtn.addEventListener('click', async () => {
  const srv = currentServer();
  const descriptors = getSelectedDescriptors();
  if (!srv || descriptors.length === 0) return;
  let shouldReload = false;
  await withBulkLock(async () => {
    setBanner('busy', t('manager.resumingReq', { count: descriptors.length }));
    for (const d of descriptors) {
      await sendBgMessage({ type: 'TP_RESUME_TASK', serverId: srv.id, taskId: d.id });
    }
    setBanner('ok', t('manager.resumedDone', { count: descriptors.length }));
    shouldReload = true;
  });
  if (shouldReload) {
    await loadTasks(true);
  }
});

async function handleDelete(deleteFiles: boolean) {
  const srv = currentServer();
  const selected = allTasks.filter((task) => selectedIds.has(task.id));
  if (!srv || selected.length === 0) return;

  const totalSize = formatBytes(selected.reduce((a, b) => a + (b.totalBytes || 0), 0));
  const msg = deleteFiles
    ? t('manager.confirmDeleteFiles', { count: selected.length, size: totalSize })
    : t('manager.confirmDeleteTasks', { count: selected.length });
  if (!window.confirm(msg)) return;

  let shouldReload = false;
  await withBulkLock(async () => {
    setBanner('busy', t('manager.deletingReq', { count: selected.length }));

    const res = await sendBgMessage<BatchActionResult>({
      type: 'TP_DELETE_TASKS',
      serverId: srv.id,
      tasks: getSelectedDescriptors(),
      deleteFiles,
    });

    if (res?.ok) {
      setBanner('ok', res.message);
      selectedIds.clear();
      shouldReload = true;
    } else {
      const errDetail = res?.errors?.[0] ? ` (${res.errors[0]})` : '';
      setBanner('err', `${res?.message || t('common.error')}${errDetail}`);
      shouldReload = true;
    }
  });
  if (shouldReload) {
    await loadTasks(true);
  }
}

deleteTaskOnlyBtn.addEventListener('click', () => void handleDelete(false));
deleteWithFilesBtn.addEventListener('click', () => void handleDelete(true));

selectAllChk.addEventListener('change', () => {
  for (const t of getPaginationSlice().pageTasks) {
    if (selectAllChk.checked) selectedIds.add(t.id);
    else selectedIds.delete(t.id);
  }
  renderTable();
  updateBulkBar();
});

clearSelBtn.addEventListener('click', () => {
  selectedIds.clear();
  renderTable();
  updateBulkBar();
});

async function runFindMissingFiles(selectFound = true) {
  const srv = currentServer();
  if (!srv || isMissingCheckBusy) return;
  const candidates = allTasks.filter(
    (task) => task.progress >= 0.9999 || task.status === 'seeding' || task.status === 'completed',
  );
  const descriptors: BatchTaskDescriptor[] = candidates.map((task) => ({
    id: task.id,
    infoHash: task.infoHash,
    title: task.title,
    savePath: task.savePath,
    rootContentNames: task.rootContentNames,
  }));

  isMissingCheckBusy = true;
  findMissingBtn.disabled = true;
  setBanner('busy', t('manager.checkingMissing', { count: descriptors.length }));
  try {
    if (srv.nasAgentUrl?.trim()) {
      await requestOriginPermission(srv.nasAgentUrl);
    }
    const res = await sendBgMessage<MissingFilesResult>({
      type: 'TP_FIND_MISSING_FILES',
      serverId: srv.id,
      tasks: descriptors,
    });
    if (!res.ok) {
      setBanner('err', res.error || t('common.error'));
      return;
    }
    hasScannedMissing = true;
    missingFileIds.clear();
    for (const id of res.missingTaskIds) {
      missingFileIds.add(id);
    }
    if (missingFileIds.size > 0) {
      statusFilter.value = '__missing__';
      if (selectFound) {
        selectedIds.clear();
        for (const id of missingFileIds) selectedIds.add(id);
      }
      const missingBytes = allTasks
        .filter((task) => missingFileIds.has(task.id))
        .reduce((acc, task) => acc + (task.totalBytes || 0), 0);
      setBanner(
        'ok',
        t('manager.missingFound', {
          count: missingFileIds.size,
          size: formatBytes(missingBytes),
        }),
      );
    } else {
      setBanner('ok', t('manager.missingNone', { checked: res.checked }));
    }
    applyFiltersAndRender(true);
  } catch (err) {
    setBanner('err', err instanceof Error ? err.message : String(err));
  } finally {
    isMissingCheckBusy = false;
    findMissingBtn.disabled = false;
  }
}

findMissingBtn.addEventListener('click', () => {
  void runFindMissingFiles(true);
});

resetFiltersBtn.addEventListener('click', () => {
  searchInput.value = '';
  folderFilter.value = '__all__';
  trackerFilter.value = '__all__';
  statusFilter.value = '__all__';
  minSizeGbInput.value = '';
  minRatioInput.value = '';
  maxSeedsInput.value = '';
  applyFiltersAndRender(true);
});

[searchInput, folderFilter, trackerFilter, minSizeGbInput, minRatioInput, maxSeedsInput].forEach(
  (el) => {
    el.addEventListener('input', () => applyFiltersAndRender(true));
    el.addEventListener('change', () => applyFiltersAndRender(true));
  },
);

statusFilter.addEventListener('change', () => {
  if (statusFilter.value === '__missing__' && !hasScannedMissing) {
    void runFindMissingFiles(false);
    return;
  }
  applyFiltersAndRender(true);
});

pageSizeSelect.addEventListener('change', () => {
  const val = pageSizeSelect.value;
  pageSize = val === '100' || val === '200' || val === '300' || val === 'all' ? val : '50';
  currentPage = 1;
  lastClickedIdx = null;
  void chrome.storage.local.set({ [LAST_MANAGER_PAGE_SIZE_KEY]: pageSize });
  renderTable();
  updateBulkBar();
});

document.querySelectorAll('th.sortable').forEach((th) => {
  th.addEventListener('click', () => {
    const key = th.getAttribute('data-sort') as SortKey;
    if (sortKey === key) {
      sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      sortKey = key;
      sortDir = key === 'title' || key === 'trackerDomain' || key === 'status' ? 'asc' : 'desc';
    }
    document.querySelectorAll('th.sortable').forEach((h) => {
      const base = h.textContent?.replace(/ [▲▼]$/, '') ?? '';
      const hKey = h.getAttribute('data-sort');
      h.textContent = hKey === sortKey ? `${base} ${sortDir === 'asc' ? '▲' : '▼'}` : base;
    });
    applyFiltersAndRender(true);
  });
});

serverSelect.addEventListener('change', () => {
  bulkLockEpoch++;
  isBulkBusy = false;
  setBulkDisabled(false);
  selectedIds.clear();
  lastClickedIdx = null;
  currentPage = 1;
  movePathInput.value = '';
  uncPathInput.value = '';
  missingFileIds.clear();
  hasScannedMissing = false;
  renderServiceControl(null);
  void chrome.storage.local.set({ [LAST_MANAGER_SERVER_KEY]: serverSelect.value });
  populateMovePresets();
  void loadTasks();
});

refreshBtn.addEventListener('click', async () => {
  const srv = currentServer();
  if (srv) {
    await requestOriginPermission(srv.baseUrl);
    if (srv.nasAgentUrl?.trim()) await requestOriginPermission(srv.nasAgentUrl);
  }
  await loadTasks();
});

dsControlBtn.addEventListener('click', async () => {
  const srv = currentServer();
  if (!srv || !currentServiceStatus || isDsBusy) return;
  const action = currentServiceStatus.running ? 'stop' : 'start';
  if (action === 'stop' && !window.confirm(t('ds.confirmStop'))) {
    return;
  }
  isDsBusy = true;
  dsControlBtn.disabled = true;
  setBanner('busy', t(action === 'stop' ? 'ds.stopping' : 'ds.starting'));
  try {
    if (srv.nasAgentUrl?.trim()) {
      await requestOriginPermission(srv.nasAgentUrl);
    }
    const res = await sendBgMessage<ServiceControlResult>({
      type: 'TP_CONTROL_SERVICE',
      serverId: srv.id,
      action,
    });
    renderServiceControl({ supported: true, running: res.running });
    setBanner(res.ok ? 'ok' : 'err', res.message);
    if (res.ok) {
      await loadTasks(true);
    }
  } catch (err) {
    setBanner('err', err instanceof Error ? err.message : String(err));
  } finally {
    isDsBusy = false;
    dsControlBtn.disabled = false;
  }
});

async function init() {
  const versionEl = document.getElementById('appVersion');
  if (versionEl) versionEl.textContent = `v${chrome.runtime.getManifest().version}`;
  settings = await loadSettings();
  setCurrentLanguage(settings.language);
  applyDomTranslations();
  document.querySelectorAll('th.sortable').forEach((h) => {
    const base = h.textContent?.replace(/ [▲▼]$/, '') ?? '';
    if (h.getAttribute('data-sort') === sortKey) {
      h.textContent = `${base} ${sortDir === 'asc' ? '▲' : '▼'}`;
    }
  });
  serverSelect.innerHTML = '';
  for (const srv of settings.servers) {
    const opt = document.createElement('option');
    opt.value = srv.id;
    opt.textContent = `${srv.name} (${srv.type === 'synology' ? 'Synology' : 'qBittorrent'})`;
    serverSelect.appendChild(opt);
  }
  const stored = await chrome.storage.local.get([LAST_MANAGER_SERVER_KEY, LAST_MANAGER_PAGE_SIZE_KEY]);
  const lastId = stored[LAST_MANAGER_SERVER_KEY] as string | undefined;
  if (lastId && settings.servers.some((s) => s.id === lastId)) {
    serverSelect.value = lastId;
  }
  const savedPageSize = stored[LAST_MANAGER_PAGE_SIZE_KEY] as string | undefined;
  if (
    savedPageSize === '50' ||
    savedPageSize === '100' ||
    savedPageSize === '200' ||
    savedPageSize === '300' ||
    savedPageSize === 'all'
  ) {
    pageSize = savedPageSize;
  }
  pageSizeSelect.value = pageSize;
  populateMovePresets();
  await loadTasks();
}

void init();

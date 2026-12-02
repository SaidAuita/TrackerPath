import { applyDomTranslations, setCurrentLanguage, t } from '../core/i18n';
import { sendBgMessage, type PendingFetchResponse } from '../core/messages';
import { resolveTargetPath, sanitizeFolderSegment } from '../core/path-engine';
import { loadSettings } from '../core/storage';
import { formatBytes } from '../core/torrent-parser';
import type { DispatchResponse, PendingTorrentPayload, PresetRule, ServerProfile } from '../core/types';

const params = new URLSearchParams(window.location.search);
const token = params.get('token') || '';

const titleEl = document.getElementById('torrentTitle')!;
const metaEl = document.getElementById('torrentMeta')!;
const subfolderInput = document.getElementById('subfolderInput') as HTMLInputElement;
const fillNameBtn = document.getElementById('fillNameBtn') as HTMLButtonElement;
const pausedCheck = document.getElementById('pausedCheck') as HTMLInputElement;
const presetListEl = document.getElementById('presetList')!;
const statusEl = document.getElementById('statusBanner')!;

document.getElementById('openOptionsBtn')?.addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
});

function setStatus(kind: 'busy' | 'ok' | 'err', text: string) {
  statusEl.className = `status-banner is-${kind}`;
  statusEl.textContent = text;
}

async function init() {
  const initialSettings = await loadSettings();
  setCurrentLanguage(initialSettings.language);
  applyDomTranslations();

  if (!token) {
    titleEl.textContent = t('prompt.noToken');
    return;
  }

  const resp = await sendBgMessage<PendingFetchResponse>({ type: 'TP_GET_PENDING', token });
  setCurrentLanguage(resp.settings.language);
  applyDomTranslations();

  const pending: PendingTorrentPayload | null = resp.pending;
  if (!pending) {
    titleEl.textContent = t('prompt.expired');
    return;
  }

  titleEl.textContent = pending.preview.title;
  const size = formatBytes(pending.preview.totalBytes);
  const files = pending.preview.fileCount != null ? ` • ${t('common.filesCount', { count: pending.preview.fileCount })}` : '';
  const hash = pending.preview.infoHash ? ` • ${pending.preview.infoHash.slice(0, 8)}` : '';
  metaEl.textContent = `${pending.preview.sourceKind.toUpperCase()} • ${size}${files}${hash}`;

  const serverMap = new Map<string, ServerProfile>(resp.settings.servers.map((s) => [s.id, s]));
  const items: Array<{ preset: PresetRule; btn: HTMLButtonElement; pathEl: HTMLElement }> = [];

  const updatePaths = () => {
    const sub = subfolderInput.value.trim() || undefined;
    for (const item of items) {
      const srv = serverMap.get(item.preset.serverId);
      if (!srv) {
        item.pathEl.textContent = t('common.noServer');
        continue;
      }
      const resolved = resolveTargetPath({
        server: srv,
        preset: item.preset,
        torrentTitle: pending.preview.title,
        pageUrl: pending.pageUrl,
        customSubfolder: sub,
      });
      item.pathEl.textContent = `${srv.name} → ${resolved}`;
    }
  };

  const dispatch = async (preset: PresetRule) => {
    for (const i of items) i.btn.disabled = true;
    setStatus('busy', t('overlay.sending', { name: preset.name }));
    const res = await sendBgMessage<DispatchResponse>({
      type: 'TP_DISPATCH_TORRENT',
      request: {
        token: pending.token,
        presetId: preset.id,
        customSubfolder: subfolderInput.value.trim() || undefined,
        pausedOverride: pausedCheck.checked ? true : undefined,
      },
    });
    if (res.ok) {
      setStatus('ok', res.message);
      setTimeout(() => window.close(), 1100);
    } else {
      setStatus('err', res.message);
      for (const i of items) i.btn.disabled = false;
    }
  };

  resp.settings.presets.forEach((preset, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-btn';
    if (preset.id === resp.suggestedPresetId) btn.classList.add('is-suggested');

    const emoji = document.createElement('span');
    emoji.className = 'preset-emoji';
    emoji.textContent = preset.emoji || '📁';

    const meta = document.createElement('div');
    meta.className = 'preset-meta';
    const nameEl = document.createElement('div');
    nameEl.className = 'preset-name';
    nameEl.textContent = preset.name;
    if (preset.id === resp.suggestedPresetId) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = t('overlay.recommended');
      nameEl.appendChild(badge);
    }
    const pathEl = document.createElement('div');
    pathEl.className = 'preset-path';

    meta.appendChild(nameEl);
    meta.appendChild(pathEl);
    btn.appendChild(emoji);
    btn.appendChild(meta);

    if (idx < 9) {
      const hk = document.createElement('span');
      hk.className = 'hotkey';
      hk.textContent = String(idx + 1);
      btn.appendChild(hk);
    }

    btn.addEventListener('click', () => void dispatch(preset));
    presetListEl.appendChild(btn);
    items.push({ preset, btn, pathEl });
  });

  updatePaths();
  subfolderInput.addEventListener('input', updatePaths);
  fillNameBtn.addEventListener('click', () => {
    subfolderInput.value = sanitizeFolderSegment(pending.preview.title);
    updatePaths();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      void sendBgMessage({ type: 'TP_DISMISS_PENDING', token });
      window.close();
      return;
    }
    if (document.activeElement === subfolderInput) return;
    const digit = Number(e.key);
    if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
      const target = items[digit - 1];
      if (target && !target.btn.disabled) {
        e.preventDefault();
        void dispatch(target.preset);
      }
    }
  });
}

void init();

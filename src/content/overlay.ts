import { setCurrentLanguage, t } from '../core/i18n';
import { resolveTargetPath, sanitizeFolderSegment } from '../core/path-engine';
import { formatBytes } from '../core/torrent-parser';
import { sendBgMessage } from '../core/messages';
import type {
  DispatchResponse,
  PendingTorrentPayload,
  PresetRule,
  ServerProfile,
  TrackerPathSettings,
} from '../core/types';

const OVERLAY_HOST_ID = 'trackerpath-overlay-host';

const OVERLAY_CSS = `
  :host {
    all: initial;
    position: fixed;
    top: 16px;
    right: 16px;
    z-index: 2147483647;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  }
  * {
    box-sizing: border-box;
  }
  .tp-card {
    width: 420px;
    max-width: calc(100vw - 32px);
    max-height: calc(100vh - 32px);
    overflow-y: auto;
    background: #111827;
    color: #f3f4f6;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 14px;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(59, 130, 246, 0.25);
    padding: 16px;
    animation: tpSlideIn 0.16s ease-out;
  }
  @keyframes tpSlideIn {
    from { opacity: 0; transform: translateY(-10px) scale(0.98); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  .tp-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }
  .tp-brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    font-weight: 700;
    color: #60a5fa;
    letter-spacing: 0.02em;
  }
  .tp-close {
    background: rgba(255, 255, 255, 0.08);
    border: none;
    color: #9ca3af;
    width: 28px;
    height: 28px;
    border-radius: 8px;
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .tp-close:hover {
    background: rgba(255, 255, 255, 0.16);
    color: #fff;
  }
  .tp-torrent-box {
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 10px;
    padding: 10px 12px;
    margin-bottom: 12px;
  }
  .tp-title {
    font-size: 14px;
    font-weight: 600;
    color: #f9fafb;
    line-height: 1.35;
    word-break: break-word;
    margin-bottom: 4px;
  }
  .tp-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 12px;
    color: #9ca3af;
  }
  .tp-badge {
    background: rgba(96, 165, 250, 0.16);
    color: #93c5fd;
    padding: 1px 6px;
    border-radius: 5px;
    font-weight: 600;
    text-transform: uppercase;
    font-size: 10px;
  }
  .tp-controls {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 12px;
  }
  .tp-sub-row {
    display: flex;
    gap: 6px;
  }
  .tp-input {
    flex: 1;
    background: #1f2937;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 8px;
    color: #f9fafb;
    padding: 7px 10px;
    font-size: 12.5px;
    outline: none;
  }
  .tp-input:focus {
    border-color: #3b82f6;
  }
  .tp-chip-btn {
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #e5e7eb;
    border-radius: 8px;
    padding: 0 10px;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .tp-chip-btn:hover {
    background: rgba(59, 130, 246, 0.22);
    border-color: rgba(59, 130, 246, 0.5);
  }
  .tp-check {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    color: #d1d5db;
    cursor: pointer;
    user-select: none;
  }
  .tp-presets-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #9ca3af;
    margin-bottom: 6px;
    font-weight: 600;
  }
  .tp-presets {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tp-preset-btn {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    text-align: left;
    background: #1f2937;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    padding: 9px 11px;
    color: #f9fafb;
    cursor: pointer;
    transition: background 0.12s, border-color 0.12s, transform 0.08s;
  }
  .tp-preset-btn:hover:not(:disabled) {
    background: #273549;
    border-color: #60a5fa;
  }
  .tp-preset-btn:active:not(:disabled) {
    transform: scale(0.99);
  }
  .tp-preset-btn.is-suggested {
    border-color: rgba(59, 130, 246, 0.65);
    background: rgba(37, 99, 235, 0.14);
  }
  .tp-preset-btn:disabled {
    opacity: 0.6;
    cursor: wait;
  }
  .tp-emoji {
    font-size: 20px;
    width: 28px;
    text-align: center;
    flex-shrink: 0;
  }
  .tp-preset-info {
    flex: 1;
    min-width: 0;
  }
  .tp-preset-top {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13.5px;
    font-weight: 600;
  }
  .tp-rec-pill {
    font-size: 10px;
    background: rgba(59, 130, 246, 0.25);
    color: #93c5fd;
    padding: 1px 6px;
    border-radius: 999px;
    font-weight: 600;
  }
  .tp-preset-path {
    font-size: 11.5px;
    color: #9ca3af;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-top: 2px;
  }
  .tp-hotkey {
    font-size: 11px;
    color: #9ca3af;
    background: rgba(255, 255, 255, 0.07);
    border-radius: 6px;
    padding: 2px 7px;
    font-weight: 600;
    flex-shrink: 0;
  }
  .tp-footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-top: 10px;
    gap: 8px;
  }
  .tp-link-btn {
    background: none;
    border: none;
    color: #9ca3af;
    font-size: 12px;
    cursor: pointer;
    padding: 4px 2px;
    text-decoration: underline;
  }
  .tp-link-btn:hover {
    color: #f3f4f6;
  }
  .tp-status {
    margin-top: 10px;
    padding: 9px 11px;
    border-radius: 9px;
    font-size: 12.5px;
    line-height: 1.35;
    display: none;
  }
  .tp-status.is-ok {
    display: block;
    background: rgba(16, 185, 129, 0.16);
    border: 1px solid rgba(16, 185, 129, 0.4);
    color: #6ee7b7;
  }
  .tp-status.is-err {
    display: block;
    background: rgba(239, 68, 68, 0.16);
    border: 1px solid rgba(239, 68, 68, 0.4);
    color: #fca5a5;
  }
  .tp-status.is-busy {
    display: block;
    background: rgba(59, 130, 246, 0.15);
    border: 1px solid rgba(59, 130, 246, 0.35);
    color: #bfdbfe;
  }
`;

export function removeExistingOverlay(): void {
  const existing = document.getElementById(OVERLAY_HOST_ID);
  if (existing) existing.remove();
}

export function showInPageOverlay(
  pending: PendingTorrentPayload,
  settings: TrackerPathSettings,
  suggestedPresetId?: string,
): void {
  removeExistingOverlay();
  setCurrentLanguage(settings.language);

  const host = document.createElement('div');
  host.id = OVERLAY_HOST_ID;
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = OVERLAY_CSS;
  shadow.appendChild(style);

  const serverMap = new Map<string, ServerProfile>(settings.servers.map((s) => [s.id, s]));

  const card = document.createElement('div');
  card.className = 'tp-card';

  const sizeText = formatBytes(pending.preview.totalBytes);
  const filesText =
    pending.preview.fileCount != null
      ? ` • ${t('common.filesCount', { count: pending.preview.fileCount })}`
      : '';
  const hashText = pending.preview.infoHash
    ? ` • ${pending.preview.infoHash.slice(0, 8)}`
    : '';

  card.innerHTML = `
    <div class="tp-header">
      <div class="tp-brand">${t('overlay.whereToSave')}</div>
      <button class="tp-close" title="${t('common.close')} (Esc)">×</button>
    </div>
    <div class="tp-torrent-box">
      <div class="tp-title"></div>
      <div class="tp-meta">
        <span class="tp-badge">${pending.preview.sourceKind}</span>
        <span>${sizeText}${filesText}${hashText}</span>
      </div>
    </div>
    <div class="tp-controls">
      <div class="tp-sub-row">
        <input type="text" class="tp-input" placeholder="${t('common.subfolderPlaceholder')}" />
        <button type="button" class="tp-chip-btn" title="${t('common.fillNameTitle')}">${t('common.fillNameBtn')}</button>
      </div>
      <label class="tp-check">
        <input type="checkbox" class="tp-paused-chk" />
        <span>${t('common.paused')}</span>
      </label>
    </div>
    <div class="tp-presets-label">${t('overlay.chooseScenario')}</div>
    <div class="tp-presets"></div>
    <div class="tp-status"></div>
    <div class="tp-footer">
      <button type="button" class="tp-link-btn tp-settings-btn">${t('overlay.openSettings')}</button>
      <button type="button" class="tp-link-btn tp-bypass-btn">${t('overlay.downloadNormally')}</button>
    </div>
  `;

  shadow.appendChild(card);

  const titleEl = card.querySelector('.tp-title') as HTMLElement;
  titleEl.textContent = pending.preview.title;

  const subfolderInput = card.querySelector('.tp-input') as HTMLInputElement;
  const pausedCheckbox = card.querySelector('.tp-paused-chk') as HTMLInputElement;
  const presetsWrap = card.querySelector('.tp-presets') as HTMLElement;
  const statusEl = card.querySelector('.tp-status') as HTMLElement;

  const setStatus = (kind: 'busy' | 'ok' | 'err', text: string) => {
    statusEl.className = `tp-status is-${kind}`;
    statusEl.textContent = text;
  };

  const cleanupAndClose = () => {
    window.removeEventListener('keydown', onKeyDown, true);
    host.remove();
  };

  const presetButtons: Array<{ preset: PresetRule; btn: HTMLButtonElement; pathEl: HTMLElement }> = [];

  const updatePreviewPaths = () => {
    const sub = subfolderInput.value.trim();
    for (const item of presetButtons) {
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
        customSubfolder: sub || undefined,
      });
      item.pathEl.textContent = `${srv.name} → ${resolved}`;
    }
  };

  const dispatchWithPreset = async (preset: PresetRule) => {
    for (const item of presetButtons) item.btn.disabled = true;
    setStatus('busy', t('overlay.sending', { name: preset.name }));
    try {
      const resp = await sendBgMessage<DispatchResponse>({
        type: 'TP_DISPATCH_TORRENT',
        request: {
          token: pending.token,
          presetId: preset.id,
          customSubfolder: subfolderInput.value.trim() || undefined,
          pausedOverride: pausedCheckbox.checked ? true : undefined,
        },
      });
      if (resp.ok) {
        setStatus('ok', resp.message);
        setTimeout(() => cleanupAndClose(), 1300);
      } else {
        setStatus('err', resp.message || t('common.error'));
        for (const item of presetButtons) item.btn.disabled = false;
      }
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : t('overlay.commError'));
      for (const item of presetButtons) item.btn.disabled = false;
    }
  };

  if (settings.presets.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'font-size:12.5px;color:#fca5a5;padding:8px 0;';
    empty.textContent = t('overlay.noPresets');
    presetsWrap.appendChild(empty);
  } else {
    settings.presets.forEach((preset, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tp-preset-btn';
      if (preset.id === suggestedPresetId) {
        btn.classList.add('is-suggested');
      }

      const emoji = document.createElement('span');
      emoji.className = 'tp-emoji';
      emoji.textContent = preset.emoji || '📁';

      const info = document.createElement('div');
      info.className = 'tp-preset-info';

      const top = document.createElement('div');
      top.className = 'tp-preset-top';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = preset.name;
      top.appendChild(nameSpan);

      if (preset.id === suggestedPresetId) {
        const rec = document.createElement('span');
        rec.className = 'tp-rec-pill';
        rec.textContent = t('overlay.recommended');
        top.appendChild(rec);
      }

      const pathEl = document.createElement('div');
      pathEl.className = 'tp-preset-path';

      info.appendChild(top);
      info.appendChild(pathEl);

      btn.appendChild(emoji);
      btn.appendChild(info);

      if (idx < 9) {
        const hotkey = document.createElement('span');
        hotkey.className = 'tp-hotkey';
        hotkey.textContent = String(idx + 1);
        btn.appendChild(hotkey);
      }

      btn.addEventListener('click', () => {
        void dispatchWithPreset(preset);
      });

      presetsWrap.appendChild(btn);
      presetButtons.push({ preset, btn, pathEl });
    });
    updatePreviewPaths();
  }

  subfolderInput.addEventListener('input', updatePreviewPaths);

  card.querySelector('.tp-chip-btn')?.addEventListener('click', () => {
    subfolderInput.value = sanitizeFolderSegment(pending.preview.title);
    updatePreviewPaths();
    subfolderInput.focus();
  });

  card.querySelector('.tp-close')?.addEventListener('click', () => {
    void sendBgMessage({ type: 'TP_DISMISS_PENDING', token: pending.token });
    cleanupAndClose();
  });

  card.querySelector('.tp-settings-btn')?.addEventListener('click', () => {
    void sendBgMessage({ type: 'TP_OPEN_OPTIONS' });
  });

  const bypassBtn = card.querySelector('.tp-bypass-btn') as HTMLButtonElement;
  if (!pending.sourceUrl || pending.sourceUrl.startsWith('magnet:')) {
    bypassBtn.textContent = t('overlay.openSystemClient');
  }
  bypassBtn.addEventListener('click', async () => {
    if (pending.sourceUrl) {
      await sendBgMessage({ type: 'TP_ALLOW_BYPASS_URL', url: pending.sourceUrl });
      if (pending.sourceUrl.startsWith('magnet:')) {
        window.location.href = pending.sourceUrl;
      } else {
        const a = document.createElement('a');
        a.href = pending.sourceUrl;
        a.download = pending.torrentFileName || '';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    }
    cleanupAndClose();
  });

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      void sendBgMessage({ type: 'TP_DISMISS_PENDING', token: pending.token });
      cleanupAndClose();
      return;
    }
    // Hotkeys 1..9 only when user is not typing inside the subfolder input
    const activeInShadow = shadow.activeElement;
    if (activeInShadow === subfolderInput) return;
    const digit = Number(e.key);
    if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
      const target = presetButtons[digit - 1];
      if (target && !target.btn.disabled) {
        e.preventDefault();
        void dispatchWithPreset(target.preset);
      }
    }
  };

  window.addEventListener('keydown', onKeyDown, true);
  (document.body ?? document.documentElement).appendChild(host);
}

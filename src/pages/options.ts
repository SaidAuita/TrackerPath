import { applyDomTranslations, SUPPORTED_LANGUAGES, setCurrentLanguage, t } from '../core/i18n';
import { sendBgMessage, type NativeHostCheckResult, type TestServerResponse } from '../core/messages';
import { buildWindowsInstallerBat } from '../core/native-installer';
import { requestOriginPermission } from '../core/permissions';
import { createDefaultSettings, loadSettings, saveSettings } from '../core/storage';
import type { AppLanguage, PresetRule, ServerProfile, SubfolderMode, TrackerPathSettings } from '../core/types';

let settings: TrackerPathSettings;

const globalStatus = document.getElementById('globalStatus')!;
const serversListEl = document.getElementById('serversList')!;
const presetsListEl = document.getElementById('presetsList')!;
const defaultPresetSelect = document.getElementById('defaultPresetSelect') as HTMLSelectElement;
const languageSelect = document.getElementById('languageSelect') as HTMLSelectElement;

const chkMagnet = document.getElementById('chkMagnet') as HTMLInputElement;
const chkTorrentLinks = document.getElementById('chkTorrentLinks') as HTMLInputElement;
const chkDownloads = document.getElementById('chkDownloads') as HTMLInputElement;
const chkOverlay = document.getElementById('chkOverlay') as HTMLInputElement;
const chkAlwaysAsk = document.getElementById('chkAlwaysAsk') as HTMLInputElement;

function showStatus(kind: 'ok' | 'err' | 'busy', text: string) {
  globalStatus.className = `status-banner is-${kind}`;
  globalStatus.textContent = text;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function renderServers() {
  serversListEl.innerHTML = '';
  settings.servers.forEach((srv, idx) => {
    const card = document.createElement('div');
    card.className = 'item-card';

    const isSyno = srv.type === 'synology';
    card.innerHTML = `
      <div class="item-head">
        <div class="row">
          <span class="badge">${isSyno ? t('options.srvTypeSyno') : t('options.srvTypeQbit')}</span>
          <strong class="srv-heading"></strong>
        </div>
        <div class="row">
          <button class="btn btn-sm test-btn"></button>
          <button class="btn btn-sm btn-danger del-btn"></button>
        </div>
      </div>
      <div class="grid-3">
        <div class="field">
          <label class="l-name"></label>
          <input class="input f-name" type="text" />
        </div>
        <div class="field">
          <label class="l-url"></label>
          <input class="input f-url" type="text" placeholder="${isSyno ? 'http://192.168.1.50:5000' : 'http://127.0.0.1:8080'}" />
        </div>
        <div class="field">
          <label class="l-root"></label>
          <input class="input f-root" type="text" />
        </div>
      </div>
      <div class="grid-3">
        <div class="field">
          <label class="l-user"></label>
          <input class="input f-user" type="text" />
        </div>
        <div class="field">
          <label class="l-pass"></label>
          <input class="input f-pass" type="password" />
        </div>
        <div class="field" style="${isSyno ? 'display:none;' : ''}">
          <label class="l-temp"></label>
          <input class="input f-temp" type="text" />
        </div>
      </div>
      <div class="grid-3" style="${isSyno ? '' : 'display:none;'}">
        <div class="field">
          <label class="l-agent-url"></label>
          <input class="input f-agent-url" type="text" />
        </div>
        <div class="field">
          <label class="l-agent-token"></label>
          <input class="input f-agent-token" type="password" />
        </div>
        <div class="field">
          <label class="l-win-root"></label>
          <input class="input f-win-root" type="text" />
        </div>
      </div>
      <div class="field" style="${isSyno ? 'display:none;' : 'max-width:360px;'}">
        <label class="l-win-root-qbit"></label>
        <input class="input f-win-root-qbit" type="text" />
      </div>
      <div class="status-banner srv-diag"></div>
    `;

    card.querySelector('.test-btn')!.textContent = t('options.testConn');
    card.querySelector('.del-btn')!.textContent = t('common.delete');
    card.querySelector('.l-name')!.textContent = t('options.srvName');
    card.querySelector('.l-url')!.textContent = t('options.srvUrl');
    card.querySelector('.l-root')!.textContent = isSyno ? t('options.srvRootSyno') : t('options.srvRootQbit');
    card.querySelector('.l-user')!.textContent = t('options.srvUser');
    card.querySelector('.l-pass')!.textContent = t('options.srvPass');
    card.querySelector('.l-temp')!.textContent = t('options.srvTemp');
    card.querySelector('.l-agent-url')!.textContent = t('options.srvAgentUrl');
    card.querySelector('.l-agent-token')!.textContent = t('options.srvAgentToken');
    card.querySelector('.l-win-root')!.textContent = t('options.srvWinRoot');
    card.querySelector('.l-win-root-qbit')!.textContent = t('options.srvWinRoot');

    card.querySelector('.srv-heading')!.textContent = srv.name;
    const fName = card.querySelector('.f-name') as HTMLInputElement;
    const fUrl = card.querySelector('.f-url') as HTMLInputElement;
    const fRoot = card.querySelector('.f-root') as HTMLInputElement;
    const fUser = card.querySelector('.f-user') as HTMLInputElement;
    const fPass = card.querySelector('.f-pass') as HTMLInputElement;
    const fTemp = card.querySelector('.f-temp') as HTMLInputElement;
    const fAgentUrl = card.querySelector('.f-agent-url') as HTMLInputElement;
    const fAgentToken = card.querySelector('.f-agent-token') as HTMLInputElement;
    const fWinRoot = (isSyno
      ? card.querySelector('.f-win-root')
      : card.querySelector('.f-win-root-qbit')) as HTMLInputElement;
    const diagEl = card.querySelector('.srv-diag') as HTMLElement;

    fRoot.placeholder = isSyno ? 'downloads (video)' : t('options.srvRootQbitPh');
    fTemp.placeholder = t('options.srvTempPh');
    fAgentUrl.placeholder = t('options.srvAgentUrlPh');
    fAgentToken.placeholder = t('options.srvAgentTokenPh');
    fWinRoot.placeholder = t('options.srvWinRootPh');

    fName.value = srv.name;
    fUrl.value = srv.baseUrl;
    fRoot.value = srv.defaultRootPath;
    fUser.value = srv.username;
    fPass.value = srv.password;
    fTemp.value = srv.tempDownloadPath ?? '';
    fAgentUrl.value = srv.nasAgentUrl ?? '';
    fAgentToken.value = srv.nasAgentToken ?? '';
    fWinRoot.value = srv.windowsNetworkRoot ?? '';

    fName.addEventListener('input', () => {
      srv.name = fName.value;
      card.querySelector('.srv-heading')!.textContent = srv.name || t('options.untitled');
      renderPresets();
    });
    fUrl.addEventListener('input', () => (srv.baseUrl = fUrl.value));
    fRoot.addEventListener('input', () => (srv.defaultRootPath = fRoot.value));
    fUser.addEventListener('input', () => (srv.username = fUser.value));
    fPass.addEventListener('input', () => (srv.password = fPass.value));
    fTemp.addEventListener('input', () => (srv.tempDownloadPath = fTemp.value));
    fAgentUrl.addEventListener('input', () => (srv.nasAgentUrl = fAgentUrl.value));
    fAgentToken.addEventListener('input', () => (srv.nasAgentToken = fAgentToken.value));
    fWinRoot.addEventListener('input', () => (srv.windowsNetworkRoot = fWinRoot.value));

    card.querySelector('.test-btn')?.addEventListener('click', async () => {
      diagEl.className = 'status-banner is-busy';
      diagEl.textContent = t('options.testingConn');
      await requestOriginPermission(srv.baseUrl);
      if (srv.nasAgentUrl?.trim()) {
        await requestOriginPermission(srv.nasAgentUrl);
      }
      const resp = await sendBgMessage<TestServerResponse>({
        type: 'TP_TEST_SERVER',
        server: srv,
      });
      if (resp.ok && resp.diagnostics) {
        diagEl.className = 'status-banner is-ok';
        diagEl.textContent = resp.diagnostics.message;
      } else {
        diagEl.className = 'status-banner is-err';
        diagEl.textContent = resp.error || t('options.connError');
      }
    });

    card.querySelector('.del-btn')?.addEventListener('click', () => {
      if (settings.servers.length <= 1) {
        showStatus('err', t('options.keepOneServer'));
        return;
      }
      settings.servers.splice(idx, 1);
      renderServers();
      renderPresets();
    });

    serversListEl.appendChild(card);
  });
}

function renderPresets() {
  presetsListEl.innerHTML = '';
  defaultPresetSelect.innerHTML = '';

  settings.presets.forEach((preset, idx) => {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = `${preset.emoji} ${preset.name}`;
    defaultPresetSelect.appendChild(opt);

    const card = document.createElement('div');
    card.className = 'item-card';
    card.innerHTML = `
      <div class="item-head">
        <div class="row">
          <span class="hotkey">#${idx + 1}</span>
          <strong class="p-heading"></strong>
        </div>
        <div class="row">
          <button class="btn btn-sm up-btn" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn btn-sm down-btn" ${idx === settings.presets.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="btn btn-sm btn-danger del-btn"></button>
        </div>
      </div>
      <div class="grid-3">
        <div class="field">
          <label class="l-emoji-name"></label>
          <div class="row" style="flex-wrap:nowrap;">
            <input class="input p-emoji" type="text" style="width:56px;text-align:center;" />
            <input class="input p-name" type="text" />
          </div>
        </div>
        <div class="field">
          <label class="l-server"></label>
          <select class="select p-server"></select>
        </div>
        <div class="field">
          <label class="l-path"></label>
          <input class="input p-path" type="text" placeholder="video/Movies or /volume1/books" />
        </div>
      </div>
      <div class="grid-3">
        <div class="field">
          <label class="l-submode"></label>
          <select class="select p-submode">
            <option value="none"></option>
            <option value="ask"></option>
            <option value="torrent_name"></option>
          </select>
        </div>
        <div class="field">
          <label class="l-cat"></label>
          <input class="input p-cat" type="text" placeholder="movies" />
        </div>
        <div class="field">
          <label class="l-kw"></label>
          <input class="input p-kw" type="text" placeholder="books|fb2|epub" />
        </div>
      </div>
      <div class="row">
        <label class="chk-row">
          <input class="p-mkdir" type="checkbox" />
          <span class="l-mkdir"></span>
        </label>
        <label class="chk-row" style="margin-left:14px;">
          <input class="p-paused" type="checkbox" />
          <span class="l-paused"></span>
        </label>
      </div>
    `;

    card.querySelector('.del-btn')!.textContent = t('common.delete');
    card.querySelector('.l-emoji-name')!.textContent = t('options.presetEmojiName');
    card.querySelector('.l-server')!.textContent = t('options.presetServer');
    card.querySelector('.l-path')!.textContent = t('options.presetPath');
    card.querySelector('.l-submode')!.textContent = t('options.presetSubmode');
    card.querySelector('.l-cat')!.textContent = t('options.presetCat');
    card.querySelector('.l-kw')!.textContent = t('options.presetKw');
    card.querySelector('.l-mkdir')!.textContent = t('options.presetMkdir');
    card.querySelector('.l-paused')!.textContent = t('options.presetPaused');
    card.querySelector('.p-submode option[value="none"]')!.textContent = t('options.submodeNone');
    card.querySelector('.p-submode option[value="ask"]')!.textContent = t('options.submodeAsk');
    card.querySelector('.p-submode option[value="torrent_name"]')!.textContent = t('options.submodeTitle');

    const pEmoji = card.querySelector('.p-emoji') as HTMLInputElement;
    const pName = card.querySelector('.p-name') as HTMLInputElement;
    const pServer = card.querySelector('.p-server') as HTMLSelectElement;
    const pPath = card.querySelector('.p-path') as HTMLInputElement;
    const pSubmode = card.querySelector('.p-submode') as HTMLSelectElement;
    const pCat = card.querySelector('.p-cat') as HTMLInputElement;
    const pKw = card.querySelector('.p-kw') as HTMLInputElement;
    const pMkdir = card.querySelector('.p-mkdir') as HTMLInputElement;
    const pPaused = card.querySelector('.p-paused') as HTMLInputElement;

    for (const srv of settings.servers) {
      const sOpt = document.createElement('option');
      sOpt.value = srv.id;
      sOpt.textContent = srv.name;
      pServer.appendChild(sOpt);
    }

    card.querySelector('.p-heading')!.textContent = `${preset.emoji} ${preset.name}`;
    pEmoji.value = preset.emoji;
    pName.value = preset.name;
    pServer.value = preset.serverId;
    pPath.value = preset.targetPath;
    pSubmode.value = preset.subfolderMode;
    pCat.value = preset.category ?? '';
    pKw.value = preset.matchKeywords ?? '';
    pMkdir.checked = preset.autoCreateFolder;
    pPaused.checked = preset.paused;

    const refreshHeading = () => {
      card.querySelector('.p-heading')!.textContent = `${preset.emoji} ${preset.name}`;
    };

    pEmoji.addEventListener('input', () => {
      preset.emoji = pEmoji.value;
      refreshHeading();
    });
    pName.addEventListener('input', () => {
      preset.name = pName.value;
      refreshHeading();
    });
    pServer.addEventListener('change', () => (preset.serverId = pServer.value));
    pPath.addEventListener('input', () => (preset.targetPath = pPath.value));
    pSubmode.addEventListener('change', () => (preset.subfolderMode = pSubmode.value as SubfolderMode));
    pCat.addEventListener('input', () => (preset.category = pCat.value));
    pKw.addEventListener('input', () => (preset.matchKeywords = pKw.value));
    pMkdir.addEventListener('change', () => (preset.autoCreateFolder = pMkdir.checked));
    pPaused.addEventListener('change', () => (preset.paused = pPaused.checked));

    card.querySelector('.up-btn')?.addEventListener('click', () => {
      if (idx > 0) {
        [settings.presets[idx - 1], settings.presets[idx]] = [settings.presets[idx], settings.presets[idx - 1]];
        renderPresets();
      }
    });
    card.querySelector('.down-btn')?.addEventListener('click', () => {
      if (idx < settings.presets.length - 1) {
        [settings.presets[idx + 1], settings.presets[idx]] = [settings.presets[idx], settings.presets[idx + 1]];
        renderPresets();
      }
    });
    card.querySelector('.del-btn')?.addEventListener('click', () => {
      settings.presets.splice(idx, 1);
      renderPresets();
    });

    presetsListEl.appendChild(card);
  });

  if (settings.interception.defaultPresetId) {
    defaultPresetSelect.value = settings.interception.defaultPresetId;
  }
}

function renderInterception() {
  chkMagnet.checked = settings.interception.interceptMagnetClicks;
  chkTorrentLinks.checked = settings.interception.interceptTorrentLinks;
  chkDownloads.checked = settings.interception.interceptBrowserDownloads;
  chkOverlay.checked = settings.interception.preferInPageOverlay;
  chkAlwaysAsk.checked = settings.interception.alwaysAskPreset;
}

document.getElementById('addSynoBtn')?.addEventListener('click', () => {
  const srv: ServerProfile = {
    id: makeId('srv'),
    name: 'Synology NAS',
    type: 'synology',
    baseUrl: 'http://192.168.1.50:5000',
    username: '',
    password: '',
    defaultRootPath: 'downloads',
  };
  settings.servers.push(srv);
  renderServers();
  renderPresets();
});

document.getElementById('addQbitBtn')?.addEventListener('click', () => {
  const srv: ServerProfile = {
    id: makeId('srv'),
    name: 'qBittorrent',
    type: 'qbittorrent',
    baseUrl: 'http://127.0.0.1:8080',
    username: 'admin',
    password: '',
    defaultRootPath: 'D:\\Downloads',
    tempDownloadPath: '',
  };
  settings.servers.push(srv);
  renderServers();
  renderPresets();
});

document.getElementById('addPresetBtn')?.addEventListener('click', () => {
  const firstServerId = settings.servers[0]?.id ?? '';
  const preset: PresetRule = {
    id: makeId('preset'),
    name: t('options.newPresetName'),
    emoji: '📂',
    color: '#3b82f6',
    serverId: firstServerId,
    targetPath: '',
    category: '',
    autoCreateFolder: true,
    paused: false,
    subfolderMode: 'none',
    matchKeywords: '',
  };
  settings.presets.push(preset);
  renderPresets();
});

document.getElementById('saveBtn')?.addEventListener('click', async () => {
  settings.language = (languageSelect.value || 'auto') as AppLanguage;
  settings.interception = {
    interceptMagnetClicks: chkMagnet.checked,
    interceptTorrentLinks: chkTorrentLinks.checked,
    interceptBrowserDownloads: chkDownloads.checked,
    preferInPageOverlay: chkOverlay.checked,
    alwaysAskPreset: chkAlwaysAsk.checked,
    defaultPresetId: defaultPresetSelect.value || undefined,
  };
  setCurrentLanguage(settings.language);
  await saveSettings(settings);
  applyAllTranslations();
  showStatus('ok', t('options.saved'));
  setTimeout(() => {
    globalStatus.className = 'status-banner';
  }, 2500);
});

document.getElementById('exportBtn')?.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'trackerpath-settings.json';
  a.click();
  URL.revokeObjectURL(url);
});

const importFile = document.getElementById('importFile') as HTMLInputElement;
document.getElementById('importBtn')?.addEventListener('click', () => importFile.click());
importFile.addEventListener('change', async () => {
  const file = importFile.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text()) as TrackerPathSettings;
    if (parsed.version !== 1 || !Array.isArray(parsed.servers) || !Array.isArray(parsed.presets)) {
      throw new Error(t('options.importInvalid'));
    }
    settings = parsed;
    setCurrentLanguage(settings.language);
    await saveSettings(settings);
    applyAllTranslations();
    showStatus('ok', t('options.imported'));
  } catch (err) {
    showStatus('err', err instanceof Error ? err.message : t('common.error'));
  }
});

document.getElementById('resetBtn')?.addEventListener('click', async () => {
  settings = createDefaultSettings();
  setCurrentLanguage(settings.language);
  await saveSettings(settings);
  applyAllTranslations();
  showStatus('ok', t('options.resetDone'));
});

function renderLanguageSelect() {
  const current = settings.language ?? 'auto';
  languageSelect.innerHTML = '';
  for (const item of SUPPORTED_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = item.code;
    opt.textContent = item.code === 'auto' ? t('options.languageAuto') : item.label;
    languageSelect.appendChild(opt);
  }
  languageSelect.value = current;
}

function applyAllTranslations() {
  setCurrentLanguage(settings.language);
  applyDomTranslations();
  renderLanguageSelect();
  renderServers();
  renderPresets();
  renderInterception();
}

languageSelect.addEventListener('change', async () => {
  settings.language = (languageSelect.value || 'auto') as AppLanguage;
  setCurrentLanguage(settings.language);
  await saveSettings(settings);
  applyAllTranslations();
  showStatus('ok', t('options.saved'));
  setTimeout(() => {
    globalStatus.className = 'status-banner';
  }, 1800);
});

const explorerExtIdEl = document.getElementById('explorerExtId');
const explorerStatusEl = document.getElementById('explorerStatus') as HTMLElement | null;

async function checkNativeExplorerHost() {
  if (!explorerStatusEl) return;
  const res = await sendBgMessage<NativeHostCheckResult>({ type: 'TP_CHECK_NATIVE_HOST' });
  if (res.ok) {
    explorerStatusEl.className = 'status-banner is-ok';
    explorerStatusEl.textContent = t('options.explorerOk', { version: res.version || '1.0.0' });
  } else {
    explorerStatusEl.className = 'status-banner is-err';
    explorerStatusEl.textContent = t('options.explorerErr');
  }
}

document.getElementById('explorerCheckBtn')?.addEventListener('click', () => {
  void checkNativeExplorerHost();
});

document.getElementById('explorerDownloadBtn')?.addEventListener('click', () => {
  const batText = buildWindowsInstallerBat(chrome.runtime.id);
  const blob = new Blob([batText], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'install-trackerpath-explorer.bat';
  a.click();
  URL.revokeObjectURL(url);
});

async function init() {
  if (explorerExtIdEl) explorerExtIdEl.textContent = chrome.runtime.id;
  settings = await loadSettings();
  applyAllTranslations();
  void checkNativeExplorerHost();
}

document.getElementById('openManagerBtn')?.addEventListener('click', () => {
  void sendBgMessage({ type: 'TP_OPEN_MANAGER' });
});

void init();

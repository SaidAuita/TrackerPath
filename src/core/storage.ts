import { setCurrentLanguage, t } from './i18n';
import type {
  DispatchHistoryEntry,
  PresetRule,
  ServerProfile,
  TrackerPathSettings,
} from './types';

const SETTINGS_KEY = 'trackerpath_settings_v1';
const HISTORY_KEY = 'trackerpath_history_v1';
const MAX_HISTORY = 50;

export function createDefaultSettings(): TrackerPathSettings {
  const defaultSynologyId = 'srv-synology-main';
  const defaultQbitId = 'srv-qbit-local';
  setCurrentLanguage('auto');

  const servers: ServerProfile[] = [
    {
      id: defaultSynologyId,
      name: 'Synology NAS',
      type: 'synology',
      baseUrl: 'http://192.168.1.50:5000',
      username: '',
      password: '',
      defaultRootPath: 'downloads',
    },
    {
      id: defaultQbitId,
      name: 'qBittorrent (Windows)',
      type: 'qbittorrent',
      baseUrl: 'http://127.0.0.1:8080',
      username: 'admin',
      password: '',
      defaultRootPath: 'D:\\Downloads',
      tempDownloadPath: '',
      defaultCategory: 'TrackerPath',
    },
  ];

  const presets: PresetRule[] = [
    {
      id: 'preset-books',
      name: t('preset.default.books'),
      emoji: '📚',
      color: '#f59e0b',
      serverId: defaultSynologyId,
      targetPath: 'books',
      category: 'books',
      autoCreateFolder: true,
      paused: false,
      subfolderMode: 'ask',
      matchKeywords: 'книг|аудиокниг|fb2|epub|mp3|m4b|book|audiobook',
    },
    {
      id: 'preset-movies',
      name: t('preset.default.movies'),
      emoji: '🎬',
      color: '#3b82f6',
      serverId: defaultSynologyId,
      targetPath: 'video/Movies',
      category: 'movies',
      autoCreateFolder: true,
      paused: false,
      subfolderMode: 'none',
      matchKeywords: 'BDRip|WEB-DL|2160p|1080p|фильм|movie|4K',
    },
    {
      id: 'preset-series',
      name: t('preset.default.series'),
      emoji: '📺',
      color: '#8b5cf6',
      serverId: defaultSynologyId,
      targetPath: 'video/Series',
      category: 'series',
      autoCreateFolder: true,
      paused: false,
      subfolderMode: 'ask',
      matchKeywords: 'сезон|серии|S0|Season|сериал',
    },
    {
      id: 'preset-music',
      name: t('preset.default.music'),
      emoji: '🎵',
      color: '#10b981',
      serverId: defaultSynologyId,
      targetPath: 'music',
      category: 'music',
      autoCreateFolder: true,
      paused: false,
      subfolderMode: 'none',
      matchKeywords: 'FLAC|MP3|Lossless|Discography|альбом',
    },
    {
      id: 'preset-soft',
      name: t('preset.default.soft'),
      emoji: '💾',
      color: '#64748b',
      serverId: defaultQbitId,
      targetPath: 'Soft',
      category: 'soft',
      autoCreateFolder: true,
      paused: false,
      subfolderMode: 'none',
      matchKeywords: 'RePack|Portable|Windows|Setup|x64',
    },
  ];

  return {
    version: 1,
    language: 'auto',
    servers,
    presets,
    interception: {
      interceptMagnetClicks: true,
      interceptTorrentLinks: true,
      interceptBrowserDownloads: true,
      preferInPageOverlay: true,
      alwaysAskPreset: true,
    },
  };
}

export async function loadSettings(): Promise<TrackerPathSettings> {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  const raw = data[SETTINGS_KEY] as TrackerPathSettings | undefined;
  if (!raw || raw.version !== 1) {
    const defaults = createDefaultSettings();
    setCurrentLanguage(defaults.language);
    await chrome.storage.local.set({ [SETTINGS_KEY]: defaults });
    return defaults;
  }

  const defaults = createDefaultSettings();
  const resolved: TrackerPathSettings = {
    version: 1,
    language: raw.language ?? 'auto',
    servers: Array.isArray(raw.servers) ? raw.servers : defaults.servers,
    presets: Array.isArray(raw.presets) ? raw.presets : defaults.presets,
    interception: {
      ...defaults.interception,
      ...(raw.interception ?? {}),
    },
  };
  setCurrentLanguage(resolved.language);
  return resolved;
}

export async function saveSettings(settings: TrackerPathSettings): Promise<void> {
  setCurrentLanguage(settings.language);
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

export async function loadHistory(): Promise<DispatchHistoryEntry[]> {
  const data = await chrome.storage.local.get(HISTORY_KEY);
  const raw = data[HISTORY_KEY];
  return Array.isArray(raw) ? (raw as DispatchHistoryEntry[]) : [];
}

export async function appendHistory(entry: DispatchHistoryEntry): Promise<void> {
  const current = await loadHistory();
  const next = [entry, ...current].slice(0, MAX_HISTORY);
  await chrome.storage.local.set({ [HISTORY_KEY]: next });
}

export async function clearHistory(): Promise<void> {
  await chrome.storage.local.set({ [HISTORY_KEY]: [] });
}

export function suggestPresetId(
  presets: PresetRule[],
  title: string,
  pageUrl?: string,
): string | undefined {
  const haystack = `${title} ${pageUrl ?? ''}`.trim();
  if (!haystack) return undefined;
  for (const preset of presets) {
    const pattern = preset.matchKeywords?.trim();
    if (!pattern) continue;
    try {
      const re = new RegExp(pattern, 'i');
      if (re.test(haystack)) {
        return preset.id;
      }
    } catch {
      // Fallback to substring check if user entered non-regex characters
      if (haystack.toLowerCase().includes(pattern.toLowerCase())) {
        return preset.id;
      }
    }
  }
  return undefined;
}

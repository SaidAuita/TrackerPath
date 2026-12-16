export type ClientType = 'synology' | 'qbittorrent';

export type AppLanguage = 'auto' | 'en' | 'ru' | 'de' | 'es' | 'fr' | 'pt' | 'ja' | 'zh';
export type ResolvedLanguage = Exclude<AppLanguage, 'auto'>;

export interface ServerProfile {
  id: string;
  name: string;
  type: ClientType;
  baseUrl: string;
  username: string;
  password: string;
  defaultRootPath: string;
  /** Only for qBittorrent: optional temporary download directory while downloading */
  tempDownloadPath?: string;
  /** Default category tag for qBittorrent */
  defaultCategory?: string;
  /** Optional TrackerPath NAS Agent URL for Synology file move/delete (e.g. http://192.168.1.50:5099) */
  nasAgentUrl?: string;
  /** Optional secret token for TrackerPath NAS Agent */
  nasAgentToken?: string;
  /** Optional Windows UNC root or mapped drive for opening folders in Explorer (e.g. \\192.168.1.30 or Z:) */
  windowsNetworkRoot?: string;
}

export type SubfolderMode = 'none' | 'torrent_name' | 'ask';

export interface PresetRule {
  id: string;
  name: string;
  emoji: string;
  color: string;
  serverId: string;
  /** Relative to server.defaultRootPath, or absolute path if starts with / or drive letter (C:\) */
  targetPath: string;
  /** Optional category tag for qBittorrent (sent with autoTMM=false so targetPath is preserved) */
  category?: string;
  /** Create missing nested folders via FileStation API (Synology) */
  autoCreateFolder: boolean;
  /** Add torrent in paused/stopped state */
  paused: boolean;
  /** How subfolder inside targetPath behaves */
  subfolderMode: SubfolderMode;
  /** Optional URL/title regex auto-match hint (highlights recommended preset in UI) */
  matchKeywords?: string;
}

export interface InterceptionSettings {
  interceptMagnetClicks: boolean;
  interceptTorrentLinks: boolean;
  interceptBrowserDownloads: boolean;
  /** Show inline overlay inside the active tab; falls back to popup window if blocked */
  preferInPageOverlay: boolean;
  /** Always ask in dialog vs allow 1-click default preset */
  alwaysAskPreset: boolean;
  defaultPresetId?: string;
}

export interface DispatchHistoryEntry {
  id: string;
  createdAt: number;
  title: string;
  infoHash: string;
  presetId: string;
  presetName: string;
  serverId: string;
  serverName: string;
  clientType: ClientType;
  targetPath: string;
  sourceUrl?: string;
  ok: boolean;
  error?: string;
}

export interface TrackerPathSettings {
  version: 1;
  language?: AppLanguage;
  servers: ServerProfile[];
  presets: PresetRule[];
  interception: InterceptionSettings;
}

export interface TorrentPreviewInfo {
  title: string;
  infoHash: string;
  totalBytes: number | null;
  fileCount: number | null;
  sourceKind: 'magnet' | 'torrent';
}

export interface PendingTorrentPayload {
  token: string;
  createdAt: number;
  sourceUrl: string;
  pageUrl?: string;
  pageTitle?: string;
  magnetUrl?: string;
  torrentBase64?: string;
  torrentFileName?: string;
  preview: TorrentPreviewInfo;
}

export interface AddTorrentParams {
  server: ServerProfile;
  targetPath: string;
  magnetUrl?: string;
  torrentBytes?: Uint8Array;
  torrentFileName?: string;
  infoHashHint?: string;
  category?: string;
  paused: boolean;
  autoCreateFolder: boolean;
}

export interface AddTorrentResult {
  remoteTaskId: string;
  infoHash: string;
  actualSavePath: string;
  verified: boolean;
  alreadyExisted?: boolean;
}

export interface ClientDiagnostics {
  ok: boolean;
  clientVersion: string;
  apiVersion: string;
  taskCount: number;
  message: string;
}

export interface VolumeSpaceInfo {
  label: string;
  freeBytes: number;
  totalBytes?: number;
}

export type RemoteTaskStatus = 'queued' | 'downloading' | 'moving' | 'paused' | 'seeding' | 'completed' | 'error';

export interface RemoteTask {
  id: string;
  infoHash: string;
  title: string;
  savePath: string;
  status: RemoteTaskStatus;
  progress: number;
  totalBytes: number;
  downloadedBytes: number;
  uploadedBytes?: number;
  ratio?: number;
  downloadSpeedBps: number;
  uploadSpeedBps: number;
  addedAtMs?: number;
  completedAtMs?: number;
  lastActivityMs?: number;
  seedingTimeSec?: number;
  trackerDomain?: string;
  trackerStatus?: string;
  trackerSeeds?: number;
  trackerPeers?: number;
  rootContentNames?: string[];
  errorMessage?: string;
}

export interface BatchTaskDescriptor {
  id: string;
  infoHash: string;
  title: string;
  savePath: string;
  rootContentNames?: string[];
}

export interface BatchActionResult {
  ok: boolean;
  succeeded: number;
  failed: number;
  errors: string[];
  message: string;
}

export type ServiceControlAction = 'start' | 'stop' | 'restart';

export interface ServiceControlStatus {
  supported: boolean;
  running: boolean;
  label?: string;
}

export interface ServiceControlResult {
  ok: boolean;
  running: boolean;
  message: string;
}

export interface DispatchRequest {
  token?: string;
  presetId: string;
  customSubfolder?: string;
  customPathOverride?: string;
  pausedOverride?: boolean;
  /** Optional direct payload when triggered from popup manual input */
  directPayload?: {
    magnetUrl?: string;
    torrentBase64?: string;
    torrentFileName?: string;
    pageUrl?: string;
  };
}

export interface DispatchResponse {
  ok: boolean;
  message: string;
  targetPath?: string;
  alreadyExisted?: boolean;
}

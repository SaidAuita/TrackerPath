import type { ClientType, PresetRule, ServerProfile } from './types';

/**
 * Sanitizes a folder segment for safe cross-platform filesystem usage
 * (Synology ext4/btrfs + Windows NTFS).
 */
export function sanitizeFolderSegment(raw: string, maxLength = 120): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return '';
  }
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trim() : cleaned;
}

function stripOuterQuotes(raw: string): string {
  let s = raw.trim();
  while (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Normalizes a Synology Download Station destination path.
 * Download Station expects paths relative to a shared folder, e.g. `video/Movies`
 * (without leading `/`, `/volume1/`, etc.).
 */
export function normalizeSynologyDestination(raw: string): string {
  const trimmed = stripOuterQuotes(raw);
  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  let clean = trimmed.replace(/\\/g, '/').replace(/^\/+/, '');
  if (isUnc) {
    // Strip UNC server/IP segment, e.g. \\192.168.1.30\TORRENT_2\_Soft -> TORRENT_2/_Soft
    const slashIdx = clean.indexOf('/');
    clean = slashIdx >= 0 ? clean.slice(slashIdx + 1) : '';
  }
  clean = clean.replace(/^volume\d+\//i, '');
  const segments = clean
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
  return segments.join('/');
}

/**
 * Normalizes a qBittorrent path, preserving Windows drive letters (`D:\Downloads`),
 * UNC paths (`\\NAS\Media`), or POSIX paths (`/downloads`).
 */
export function normalizeQbitPath(raw: string): string {
  const trimmed = stripOuterQuotes(raw);
  if (!trimmed) return '';

  // UNC path: \\server\share\sub
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    const rest = trimmed.replace(/^[/\\]+/, '').replace(/\//g, '\\').replace(/\\+/g, '\\').replace(/\\+$/, '');
    return rest ? `\\\\${rest}` : '';
  }

  // Windows drive path: D:\Downloads\Movies
  if (/^[a-zA-Z]:/.test(trimmed)) {
    const drive = trimmed.slice(0, 2);
    const rest = trimmed.slice(2).replace(/\//g, '\\').replace(/^\\+/, '').replace(/\\+/g, '\\').replace(/\\+$/, '');
    return rest ? `${drive}\\${rest}` : `${drive}\\`;
  }

  // POSIX path: /downloads/movies
  const isAbs = trimmed.startsWith('/');
  const clean = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  if (isAbs && !clean) return '/';
  return clean;
}

function isAbsolutePath(raw: string): boolean {
  const t = raw.trim();
  return (
    t.startsWith('/') ||
    t.startsWith('\\') ||
    /^[a-zA-Z]:/.test(t) ||
    /^volume\d+\//i.test(t)
  );
}

export interface PathTemplateContext {
  title?: string;
  pageUrl?: string;
  now?: Date;
}

export function applyPathVariables(template: string, ctx: PathTemplateContext): string {
  const now = ctx.now ?? new Date();
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');

  let domain = 'tracker';
  if (ctx.pageUrl) {
    try {
      domain = new URL(ctx.pageUrl).hostname.replace(/^www\./i, '') || 'tracker';
    } catch {
      // ignore invalid url
    }
  }

  const safeTitle = sanitizeFolderSegment(ctx.title ?? '') || 'Torrent';
  const yearMatch = /\b(19\d{2}|20\d{2})\b/.exec(ctx.title ?? '');
  const year = yearMatch ? yearMatch[1] : yyyy;

  return template
    .replace(/\{title\}/gi, safeTitle)
    .replace(/\{domain\}/gi, sanitizeFolderSegment(domain) || 'tracker')
    .replace(/\{date\}/gi, `${yyyy}-${mm}-${dd}`)
    .replace(/\{year\}/gi, year);
}

export function joinClientPaths(clientType: ClientType, base: string, child: string): string {
  const cleanBase = base.trim();
  const cleanChild = child.trim();

  if (!cleanChild) {
    return clientType === 'synology' ? normalizeSynologyDestination(cleanBase) : normalizeQbitPath(cleanBase);
  }
  if (!cleanBase || isAbsolutePath(cleanChild)) {
    return clientType === 'synology' ? normalizeSynologyDestination(cleanChild) : normalizeQbitPath(cleanChild);
  }

  if (clientType === 'synology') {
    const a = normalizeSynologyDestination(cleanBase);
    const b = normalizeSynologyDestination(cleanChild);
    return [a, b].filter(Boolean).join('/');
  }

  const normBase = normalizeQbitPath(cleanBase);
  const usesBackslash = normBase.includes('\\') || /^[a-zA-Z]:/.test(normBase);
  const sep = usesBackslash ? '\\' : '/';
  const cleanPart = cleanChild
    .replace(/[/\\]+/g, sep)
    .replace(new RegExp(`^\\${sep}+|\\${sep}+$`, 'g'), '');

  if (!cleanPart) return normBase;
  return normBase.endsWith(sep) ? `${normBase}${cleanPart}` : `${normBase}${sep}${cleanPart}`;
}

/**
 * Converts a pasted Windows/UNC/POSIX path (optionally wrapped in quotes)
 * into the target client's destination path format.
 */
export function formatMoveTargetPath(clientType: ClientType, raw: string): string {
  const cleaned = stripOuterQuotes(raw);
  if (!cleaned) return '';
  return clientType === 'synology'
    ? normalizeSynologyDestination(cleaned)
    : normalizeQbitPath(cleaned);
}

export interface ResolveTargetPathParams {
  server: ServerProfile;
  preset: PresetRule;
  torrentTitle: string;
  pageUrl?: string;
  customSubfolder?: string;
  customPathOverride?: string;
}

export function resolveTargetPath(params: ResolveTargetPathParams): string {
  const { server, preset, torrentTitle, pageUrl, customSubfolder, customPathOverride } = params;

  if (customPathOverride && customPathOverride.trim()) {
    const expanded = applyPathVariables(customPathOverride.trim(), { title: torrentTitle, pageUrl });
    return server.type === 'synology'
      ? normalizeSynologyDestination(expanded)
      : normalizeQbitPath(expanded);
  }

  const expandedPreset = applyPathVariables(preset.targetPath, { title: torrentTitle, pageUrl });
  let fullPath = joinClientPaths(server.type, server.defaultRootPath, expandedPreset);

  let subfolder = customSubfolder?.trim() ?? '';
  if (!subfolder && preset.subfolderMode === 'torrent_name') {
    subfolder = sanitizeFolderSegment(torrentTitle);
  } else if (subfolder) {
    subfolder = subfolder
      .split(/[/\\]+/)
      .map((s) => sanitizeFolderSegment(s))
      .filter(Boolean)
      .join(server.type === 'synology' ? '/' : '\\');
  }

  if (subfolder) {
    fullPath = joinClientPaths(server.type, fullPath, subfolder);
  }

  return fullPath;
}

export function getPathVolumeRoot(clientType: ClientType, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';

  if (clientType === 'synology') {
    const clean = normalizeSynologyDestination(trimmed);
    return (clean.split('/')[0] ?? '').toLowerCase();
  }

  const norm = normalizeQbitPath(trimmed);
  if (norm.startsWith('\\\\')) {
    const parts = norm.slice(2).split('\\').filter(Boolean);
    return parts.length >= 2 ? `\\\\${parts[0]}\\${parts[1]}`.toLowerCase() : norm.toLowerCase();
  }
  const driveMatch = /^([a-zA-Z]:)/.exec(norm);
  if (driveMatch) {
    return driveMatch[1].toLowerCase();
  }
  if (norm.startsWith('/')) {
    const first = norm.split('/').filter(Boolean)[0] ?? '';
    return first ? `/${first}`.toLowerCase() : '/';
  }
  return '';
}

export interface CrossVolumeAnalysis {
  isCrossVolume: boolean;
  sourceRoots: string[];
  targetRoot: string;
  suggestedSameVolumePath?: string;
}

export function analyzeCrossVolumeMove(params: {
  clientType: ClientType;
  sourcePaths: string[];
  targetPath: string;
  defaultRootPath?: string;
  presetTargetPath?: string;
}): CrossVolumeAnalysis {
  const { clientType, sourcePaths, targetPath, defaultRootPath, presetTargetPath } = params;
  const targetRoot = getPathVolumeRoot(clientType, targetPath);
  const nonEmptySources = sourcePaths.map((s) => s.trim()).filter(Boolean);
  const sourceRoots = Array.from(
    new Set(nonEmptySources.map((s) => getPathVolumeRoot(clientType, s)).filter(Boolean)),
  );

  // On Synology NAS, the NAS agent moves files directly on the volume (no network copy between shared folders)
  if (clientType === 'synology') {
    return { isCrossVolume: false, sourceRoots, targetRoot };
  }

  const isCrossVolume = Boolean(targetRoot) && sourceRoots.some((r) => r !== targetRoot);
  if (!isCrossVolume || sourceRoots.length !== 1) {
    return { isCrossVolume, sourceRoots, targetRoot };
  }

  // Try to suggest an equivalent path on the source's own volume/root
  let suffix = '';
  if (presetTargetPath && presetTargetPath.trim() && !isAbsolutePath(presetTargetPath)) {
    suffix = presetTargetPath.trim();
  } else if (defaultRootPath && defaultRootPath.trim()) {
    const normDefault = normalizeQbitPath(defaultRootPath);
    const normTarget = normalizeQbitPath(targetPath);
    if (normDefault && normTarget.toLowerCase().startsWith(normDefault.toLowerCase())) {
      suffix = normTarget.slice(normDefault.length).replace(/^[/\\]+/, '');
    }
  }

  if (!suffix) {
    const normTarget = normalizeQbitPath(targetPath);
    const segs = normTarget.split(/[/\\]+/).filter(Boolean);
    if (segs.length > 0) {
      suffix = segs[segs.length - 1];
    }
  }

  let suggestedSameVolumePath: string | undefined;
  if (suffix && nonEmptySources.length > 0) {
    const baseSrc = normalizeQbitPath(nonEmptySources[0]);
    const cleanSuffix = suffix.replace(/^[/\\]+/, '');
    if (!baseSrc.toLowerCase().endsWith(cleanSuffix.toLowerCase())) {
      suggestedSameVolumePath = joinClientPaths(clientType, baseSrc, cleanSuffix);
    }
  }

  return {
    isCrossVolume,
    sourceRoots,
    targetRoot,
    suggestedSameVolumePath,
  };
}

export function resolveExplorerPath(
  server: Pick<ServerProfile, 'type' | 'baseUrl' | 'windowsNetworkRoot'>,
  savePath: string,
): string {
  const raw = savePath.trim();
  if (!raw) return '';

  const customRoot = server.windowsNetworkRoot?.trim().replace(/[/]+/g, '\\').replace(/\\+$/, '') ?? '';

  if (server.type === 'synology') {
    const cleanRel = normalizeSynologyDestination(raw).replace(/\//g, '\\').replace(/^\\+/, '');
    if (!cleanRel) return '';

    let root = customRoot;
    if (!root) {
      try {
        const host = new URL(server.baseUrl).hostname;
        if (host) root = `\\\\${host}`;
      } catch {
        root = '';
      }
    }
    if (!root) return '';
    return `${root}\\${cleanRel}`;
  }

  // qBittorrent: already a Windows UNC or drive path
  if (raw.startsWith('\\\\') || raw.startsWith('//') || /^[a-zA-Z]:[/\\]/.test(raw)) {
    return raw.replace(/\//g, '\\').replace(/\\+$/, '');
  }

  if (customRoot) {
    const rel = raw.replace(/^[/\\]+/, '').replace(/\//g, '\\');
    return rel ? `${customRoot}\\${rel}` : customRoot;
  }

  return '';
}

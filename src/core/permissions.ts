import { bi } from './i18n';

export function getOriginPattern(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.origin}/*`;
  } catch {
    return null;
  }
}

export async function hasOriginPermission(rawUrl: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.permissions?.contains) {
    return true;
  }
  const pattern = getOriginPattern(rawUrl);
  if (!pattern) return true;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return true;
  }
}

export async function requestOriginPermission(rawUrl: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.permissions?.request) {
    return true;
  }
  const pattern = getOriginPattern(rawUrl);
  if (!pattern) return true;
  try {
    const already = await hasOriginPermission(rawUrl);
    if (already) return true;
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

export async function assertOriginPermission(rawUrl: string): Promise<void> {
  const ok = await hasOriginPermission(rawUrl);
  if (!ok) {
    const pattern = getOriginPattern(rawUrl) || rawUrl;
    throw new Error(
      bi(
        `Host permission missing for ${pattern}. Allow site access in browser extension permissions (or click "Test connection" / "Refresh").`,
        `Нет разрешения браузера на доступ к ${pattern}. Включите доступ к сайтам в настройках прав расширения (или нажмите «Проверить соединение» / «Обновить»).`,
      ),
    );
  }
}

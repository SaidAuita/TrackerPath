import { bytesToBase64, isProbablyTorrentBytes } from '../core/torrent-parser';
import { sendBgMessage, type ContentMessage } from '../core/messages';
import type { InterceptionSettings, TrackerPathSettings } from '../core/types';
import { showInPageOverlay } from './overlay';

let cachedInterception: InterceptionSettings = {
  interceptMagnetClicks: true,
  interceptTorrentLinks: true,
  interceptBrowserDownloads: true,
  preferInPageOverlay: true,
  alwaysAskPreset: true,
};

let bypassNextSubmit = false;
let bypassUrlOnce = '';

async function refreshInterceptionSettings(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.id) return;
  try {
    const resp = await sendBgMessage<{ settings: InterceptionSettings }>({
      type: 'TP_GET_INTERCEPTION_SETTINGS',
    });
    if (resp?.settings) {
      cachedInterception = resp.settings;
    }
  } catch {
    // ignore during extension reload
  }
}

void refreshInterceptionSettings();

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.trackerpath_settings_v1?.newValue) {
      const next = changes.trackerpath_settings_v1.newValue as Partial<TrackerPathSettings>;
      if (next.interception) {
        cachedInterception = next.interception;
      }
    }
  });
}

function isDirectTorrentLink(href: string): boolean {
  try {
    const u = new URL(href, window.location.href);
    const lowerPath = u.pathname.toLowerCase();
    return lowerPath.endsWith('.torrent');
  } catch {
    return /\.torrent(\?|$)/i.test(href);
  }
}

function isLikelyTrackerDownloadAction(action: string): boolean {
  return /(^|\/)(dl|download)\.php(\?|$)/i.test(action) || /\.torrent(\?|$)/i.test(action);
}

async function fetchAsTorrentBytes(
  url: string,
  init?: RequestInit,
): Promise<{ bytes: Uint8Array; fileName: string } | null> {
  try {
    const resp = await fetch(url, { ...init, credentials: 'include' });
    if (!resp.ok) return null;
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (!isProbablyTorrentBytes(buf) && !contentType.includes('bittorrent')) {
      return null;
    }
    if (!isProbablyTorrentBytes(buf)) return null;

    const disp = resp.headers.get('content-disposition') || '';
    const matchUtf = /filename\*=UTF-8''([^;]+)/i.exec(disp);
    const matchBasic = /filename="?([^";]+)"?/i.exec(disp);
    const rawName = matchUtf
      ? decodeURIComponent(matchUtf[1])
      : matchBasic?.[1] || url.split('/').pop()?.split('?')[0] || 'download.torrent';

    return {
      bytes: buf,
      fileName: rawName.endsWith('.torrent') ? rawName : `${rawName}.torrent`,
    };
  } catch {
    return null;
  }
}

document.addEventListener(
  'click',
  (e) => {
    if (!chrome.runtime?.id) return;
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) {
      return;
    }
    const target = e.target as Element | null;
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;

    const href = anchor.getAttribute('href')?.trim();
    if (!href) return;

    if (bypassUrlOnce && (href === bypassUrlOnce || anchor.href === bypassUrlOnce)) {
      bypassUrlOnce = '';
      return;
    }

    if (href.toLowerCase().startsWith('magnet:')) {
      if (!cachedInterception.interceptMagnetClicks) return;
      e.preventDefault();
      e.stopPropagation();
      void sendBgMessage({
        type: 'TP_CAPTURED_MAGNET',
        magnetUrl: href,
        pageUrl: window.location.href,
        pageTitle: document.title,
      }).catch(() => {
        bypassUrlOnce = href;
        window.location.href = href;
      });
      return;
    }

    if (cachedInterception.interceptTorrentLinks && isDirectTorrentLink(anchor.href)) {
      e.preventDefault();
      e.stopPropagation();
      void (async () => {
        const fetched = await fetchAsTorrentBytes(anchor.href);
        if (fetched) {
          try {
            await sendBgMessage({
              type: 'TP_CAPTURED_TORRENT_BYTES',
              torrentBase64: bytesToBase64(fetched.bytes),
              torrentFileName: fetched.fileName,
              sourceUrl: anchor.href,
              pageUrl: window.location.href,
              pageTitle: document.title,
            });
            return;
          } catch {
            // Extension reloaded -> fall through to normal download
          }
        }
        bypassUrlOnce = anchor.href;
        anchor.click();
      })();
    }
  },
  true,
);

document.addEventListener(
  'submit',
  (e) => {
    if (!chrome.runtime?.id) return;
    if (bypassNextSubmit) {
      bypassNextSubmit = false;
      return;
    }
    if (!cachedInterception.interceptTorrentLinks) return;

    const form = e.target as HTMLFormElement | null;
    if (!form || !(form instanceof HTMLFormElement)) return;
    const action = form.getAttribute('action') || window.location.href;
    if (!isLikelyTrackerDownloadAction(action)) return;

    e.preventDefault();
    e.stopPropagation();

    void (async () => {
      const targetUrl = new URL(action, window.location.href).toString();
      const method = (form.method || 'GET').toUpperCase();
      const formData = new FormData(form);

      let fetchUrl = targetUrl;
      const init: RequestInit = { method };
      if (method === 'GET') {
        const qs = new URLSearchParams();
        formData.forEach((v, k) => {
          if (typeof v === 'string') qs.append(k, v);
        });
        const sep = fetchUrl.includes('?') ? '&' : '?';
        fetchUrl = `${fetchUrl}${sep}${qs.toString()}`;
      } else {
        init.body = formData;
      }

      const fetched = await fetchAsTorrentBytes(fetchUrl, init);
      if (fetched) {
        try {
          await sendBgMessage({
            type: 'TP_CAPTURED_TORRENT_BYTES',
            torrentBase64: bytesToBase64(fetched.bytes),
            torrentFileName: fetched.fileName,
            sourceUrl: fetchUrl,
            pageUrl: window.location.href,
            pageTitle: document.title,
          });
          return;
        } catch {
          // Extension reloaded -> fall through to normal form submit
        }
      }
      bypassNextSubmit = true;
      form.submit();
    })();
  },
  true,
);

chrome.runtime.onMessage.addListener((msg: ContentMessage) => {
  if (msg?.type === 'TP_SHOW_OVERLAY') {
    showInPageOverlay(msg.pending, msg.settings, msg.suggestedPresetId);
  }
});

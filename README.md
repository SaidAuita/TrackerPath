# TrackerPath

**English** | [Русский](README.ru.md)

A browser extension (**Chrome / Edge / Brave / Vivaldi MV3** & **Firefox MV3**) that intercepts `.torrent` files and `magnet:` links and routes them **directly into the right destination folder** on **Synology Download Station** or **qBittorrent** — plus a full-screen **Torrent Organizer** for sorting, moving without breaking seeding, and cleaning up existing torrents.

---

## Screenshots

**Torrent Organizer & Bulk Actions:**

![Torrent Organizer with bulk action bar](images/TrackerPath_03.png)

![Torrent Organizer overview](images/TrackerPath_02.png)

**Extension Popup & Routing Settings:**

| Popup (`Send / Tasks / History`) | Settings (`Servers & Presets`) |
| :---: | :---: |
| ![TrackerPath Popup](images/TrackerPath_00.png) | ![TrackerPath Settings](images/TrackerPath_01.png) |

---

## Features

### 1. Preset-based Instant Routing
- Create custom presets (`📚 Books`, `🎬 Movies`, `📺 TV Series`, `🎵 Music`, `💾 Soft / Games`, etc.) mapped to any configured Synology NAS or qBittorrent server.
- **Dynamic path variables:** `{title}`, `{year}`, `{domain}`, `{date}`.
- **Subfolder modes per preset:** download directly into target folder, ask with optional input, or auto-create a subfolder from the torrent name.
- **Auto-highlighting (regex):** automatically highlights the matching preset in the picker overlay/popup based on torrent title & tracker domain.
- **Compact In-Page Overlay:** keyboard shortcuts `1–9` to pick a preset in a fraction of a second, plus an automatic popup window fallback on privileged tabs (`chrome://`, PDF viewer, etc.).

### 2. Full Support for Two Torrent Backends
- **Synology Download Station (DSM 6 / DSM 7.1+):**
  - Supports `X-SYNO-TOKEN`, `SYNO.DownloadStation2.Task` with automatic V1 fallback.
  - Auto-creates nested destination directories via `SYNO.FileStation.CreateFolder` (`force_parent=true`).
  - Integrates with optional **TrackerPath NAS Agent** (`port 5099`) for instant same-volume moves while preserving seeding and safe disk cleanup.
- **qBittorrent Web API v2 (Windows / Linux / Docker):**
  - Sends torrents straight into target folders (`autoTMM=false`, `useDownloadPath=false` unless a temporary folder is configured).
  - Applies categories without overwriting custom save paths.
  - Automatic dynamic Origin/Referer rules (`declarativeNetRequest`) to work cleanly with qBittorrent CSRF protection.

### 3. Smart Link & Download Interception
- Intercepts clicks on `magnet:` links and `.torrent` links.
- Intercepts tracker POST/GET download forms (`dl.php`, `download.php`) using your active browser session cookies.
- Intercepts browser-initiated `.torrent` downloads without cluttering your local `Downloads` folder.
- Right-click context menu (`TrackerPath — Send to...`) for instant 1-click dispatch to any preset.

### 4. Bulk Torrent Organizer (`Organizer`)
- Filter by folder, tracker, status (`Seeding`, `Moving`, `Downloading`, `Completed`, `Paused`, `Error`), minimum size (GB), minimum ratio, and rare seeds (`Seeds ≤ N`).
- Pagination with `50 / 100 / 200 / 300 / All` items per page for fast browsing of large libraries (1000+ torrents).
- `Shift + Click` range selection + sticky bulk action bar.
- **Live progress polling:** automatically polls moving/downloading tasks every 2.5 seconds while active.
- **Cross-volume safeguard:** detects when a target path uses a different root/UNC share vs the source (e.g., `T:\...` vs `\\server\...` or `/volume1/video/...` vs `/volume1/TORRENT_2/...`) and offers a 1-click **"Move on same drive"** button to avoid slow network copying.

### 5. UI Languages
Supports **9 modes**: `Auto (Browser)`, **English**, **Русский**, **Deutsch**, **Español**, **Français**, **Português**, **日本語**, **中文**.
You can switch the interface language at any time in **Settings → Language**.

---

## Synology NAS Agent (Recommended for Synology Users)

Synology Download Station has no built-in API to move existing tasks between folders on the NAS without deleting and re-adding `.torrent` files.
**TrackerPath NAS Agent** is a lightweight zero-dependency Python 3 daemon running on your Synology NAS that safely moves files on the same volume, updates `download_queue` in PostgreSQL and bencode `.resume` files, handles multi-version shared folders without touching sibling releases, and provides safe per-torrent deletion.

👉 **Full installation, architecture & troubleshooting guide:** [`nas-agent/README.md`](nas-agent/README.md) ([на русском](nas-agent/README.ru.md))

---

## Installation

### Option A: From GitHub Releases (ZIP)
1. Download `TrackerPath-v<version>-chrome.zip` (or `-firefox.zip`) from the **Releases** page and extract it into a permanent folder.
2. **Chrome / Edge / Brave / Vivaldi:**
   - Open `chrome://extensions`
   - Enable **Developer mode**
   - Click **Load unpacked** and select the extracted folder.
3. **Firefox:**
   - Open `about:debugging#/runtime/this-firefox`
   - Click **Load Temporary Add-on...** and pick `manifest.json` inside the extracted folder.

### Option B: Build from Source

Requires **Node.js 20+** and **Python 3** (only needed for `npm run package`).

```bash
npm install
npm run typecheck
npm test
npm run build
```

For clean production archives without `.map` sourcemaps (generated in `release/`):

```bash
npm run package
```

Outputs:
- Unpacked directories: `dist/chrome/` and `dist/firefox/`
- Release ZIPs: `release/TrackerPath-v<version>-chrome.zip` and `release/TrackerPath-v<version>-firefox.zip`

---

## Privacy & Security

- All credentials (NAS / qBittorrent / NAS Agent token) are stored **locally** in your browser (`chrome.storage.local`) and never leave your local network.
- Extension settings can be backed up via **Export JSON / Import JSON** in Settings (note: exported JSON contains your configured passwords/tokens — keep it private!).

---

## License

[MIT](LICENSE)

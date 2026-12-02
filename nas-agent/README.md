# TrackerPath NAS Agent for Synology Download Station (DSM 6 / DSM 7)

**English** | [Русский](README.ru.md)

**TrackerPath NAS Agent** (`trackerpath_nas_agent.py`) is a lightweight, zero-dependency HTTP service running directly on your Synology NAS. It adds the two critical capabilities that Synology Download Station API lacks natively:

1. **Instant batch file moves on the NAS without breaking seeding**
2. **Safe deletion of individual torrent files/folders from disk** (without corrupting shared multi-version folders)

Requires **no third-party Python libraries** — runs exclusively on Synology DSM's built-in `python3`, `psql`, and `synopkg`.

---

## Table of Contents
- [How It Works Under the Hood](#how-it-works-under-the-hood)
- [Prerequisites](#prerequisites)
- [Step-by-Step Installation](#step-by-step-installation)
- [Verification & Extension Setup](#verification--extension-setup)
- [Service Management (Start / Stop / Logs / Update / Uninstall)](#service-management-start--stop--logs--update--uninstall)
- [Troubleshooting & Common Issues](#troubleshooting--common-issues)

---

## How It Works Under the Hood

Synology Download Station runs a patched `transmissiond` engine whose HTTP RPC interface is disabled at compile time, and its Web API only supports changing the default folder for *new* downloads.

To move existing seeding tasks safely, TrackerPath NAS Agent inspects `/volume*/@download/<task_id>/`:

1. **Per-torrent file isolation (`<id>.torrent`):**
   - Reads the exact file list from `<id>.torrent` instead of guessing from task titles or moving whole folders blindly.
   - If multiple torrents share a parent directory (for example, `Lightroom v15` and `Lightroom v16` inside `Software/`), the agent leaves sibling files untouched and moves only files belonging to the selected task (while hardlinking/copying tiny shared metadata like `.nfo` / `.txt` ≤ 128 KB).
2. **Two Synology task storage modes:**
   - **`@download` hardlinked tasks** (default for newer tasks): Data lives inside `/volume*/@download/<id>/` and is hardlinked to your shared folder. The agent moves/re-links only the visible shared-folder files and updates PostgreSQL `download_queue` — **Download Station does not even need a restart**.
   - **Direct tasks** (older tasks seeding directly from a shared folder): Stops Download Station **once per batch** (`synopkg stop DownloadStation`), moves files atomically, patches the bencode `destination` inside `<id>.resume`, updates PostgreSQL `download_queue.destination`, and starts Download Station back up (`synopkg start DownloadStation`).
3. **Missing-in-folder fallback:**
   - If files were removed from the shared folder while still present inside `/volume*/@download/<id>/`, the agent falls back to hardlinking them from `@download/<id>/` into the new destination so seeding stays intact.

---

## Prerequisites

1. **Synology NAS** with **DSM 6** or **DSM 7.x** and **Download Station** installed.
2. **SSH access** enabled in DSM:
   - Open **DSM → Control Panel → Terminal & SNMP → Enable SSH service**.
   - Recommended: restrict SSH port in your router firewall to LAN only.
3. **Administrator account** (`sudo` access) on the NAS.
4. *(Optional but recommended)* Know your Download Station volume layout:
   - All shared folders you move between with instant speed must be on the **same Btrfs/ext4 volume** (e.g., `/volume1/downloads` → `/volume1/video/Movies`).

> **Important Note on Shared Folders vs Same Volume:**
> Moving between `/volume1/video/...` and `/volume1/TORRENT_2/...` **is** on the same disk volume (`/volume1`) — instant rename! However, if you set one shared folder on `volume1` and another on `volume2`, physical copying between volumes will occur.

---

## Step-by-Step Installation

### Step 1: Copy the files to your Synology NAS

From your local computer (`c:\_CODE\Chrome\TrackerPath\nas-agent` or `./nas-agent`):

> **Note:** On many Synology setups SFTP/SCP is disabled by default (`subsystem request failed on channel 0`). If `scp` works, use it; if not, use Option B (`ssh` + `base64`).

#### Option A: Standard `scp` (if SFTP/SCP subsystem is enabled)
```bash
scp trackerpath_nas_agent.py admin@192.168.1.50:/tmp/trackerpath_nas_agent.py
scp S99trackerpath_agent.sh admin@192.168.1.50:/tmp/S99trackerpath_agent.sh
```

#### Option B: Works even when SFTP/SCP is disabled (`base64` over SSH)
Linux / macOS / Git Bash:
```bash
base64 -w0 nas-agent/trackerpath_nas_agent.py | ssh admin@192.168.1.50 "base64 -d > /tmp/trackerpath_nas_agent.py"
base64 -w0 nas-agent/S99trackerpath_agent.sh | ssh admin@192.168.1.50 "base64 -d > /tmp/S99trackerpath_agent.sh"
```
PowerShell (Windows):
```powershell
$b64Agent = [Convert]::ToBase64String([IO.File]::ReadAllBytes("nas-agent\trackerpath_nas_agent.py"))
$b64Rc    = [Convert]::ToBase64String([IO.File]::ReadAllBytes("nas-agent\S99trackerpath_agent.sh"))
$b64Agent | ssh admin@192.168.1.50 "base64 -d > /tmp/trackerpath_nas_agent.py"
$b64Rc    | ssh admin@192.168.1.50 "base64 -d > /tmp/S99trackerpath_agent.sh"
```

---

### Step 2: Install into system directories (over SSH)

Connect via SSH to your NAS:
```bash
ssh admin@192.168.1.50
```

Run the following commands on the NAS:
```bash
sudo mkdir -p /usr/local/bin /usr/local/etc/rc.d
sudo mv /tmp/trackerpath_nas_agent.py /usr/local/bin/trackerpath_nas_agent.py
sudo mv /tmp/S99trackerpath_agent.sh /usr/local/etc/rc.d/S99trackerpath_agent.sh

# Ensure Unix line endings (CRLF -> LF) if edited on Windows
sudo sed -i 's/\r$//' /usr/local/bin/trackerpath_nas_agent.py /usr/local/etc/rc.d/S99trackerpath_agent.sh

sudo chmod 755 /usr/local/bin/trackerpath_nas_agent.py
sudo chmod 755 /usr/local/etc/rc.d/S99trackerpath_agent.sh
```

---

### Step 3: (Optional) Set a Security Token

If you want API authentication (`X-TrackerPath-Token` header), edit `/usr/local/etc/rc.d/S99trackerpath_agent.sh` before starting:
```bash
sudo vi /usr/local/etc/rc.d/S99trackerpath_agent.sh
# Change:
TOKEN="${TRACKERPATH_AGENT_TOKEN:-your_secret_token_here}"
```
Wait — using an auth token is **recommended** even inside a home LAN if other untrusted devices share the Wi-Fi.

---

### Step 4: Start the Agent

Because the agent modifies `/volume*/@download/` and PostgreSQL `download_queue`, it runs via `root` (as started by `rc.d` at DSM boot):

```bash
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh start
```

Check status & logs:
```bash
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh status
cat /var/log/trackerpath_agent.log
```

Expected log output:
```
TrackerPath NAS Agent v1.2.1 listening on http://0.0.0.0:5099
```

> **DSM Boot Persistence Note:**
> Scripts inside `/usr/local/etc/rc.d/*.sh` run automatically on DSM boot. If a major DSM update clears `/usr/local/etc/rc.d`, you can alternatively create a **Boot-up Triggered Task** in **DSM → Control Panel → Task Scheduler → Create → Triggered Task → User-defined script** (`User: root`, `Event: Boot-up`) with:
> `/usr/local/etc/rc.d/S99trackerpath_agent.sh start`

---

### Step 5: Open Port 5099 in DSM Firewall (if enabled)

If you use the Synology DSM Firewall (**Control Panel → Security → Firewall**):
1. Click **Edit Rules → Create**.
2. Ports: **Custom → TCP `5099`**.
3. Source IP: **Specific IP / Subnet** → your local LAN subnet (e.g., `192.168.1.0 / 255.255.255.0`).
4. Action: **Allow**.

---

## Verification & Extension Setup

1. Test from your browser or terminal:
   ```bash
   curl http://192.168.1.50:5099/health
   ```
   Expected JSON:
   ```json
   {
     "ok": true,
     "agent": "trackerpath-synology-agent",
     "version": "1.2.1",
     "postgresOk": true,
     "downloadStationRunning": true,
     "volumes": ["/volume1"]
   }
   ```
   - `postgresOk` MUST be `true`!
2. Open **TrackerPath → Settings → Torrent Servers → Synology NAS**:
   - **NAS Agent URL:** `http://192.168.1.50:5099`
   - **NAS Agent token:** *(same token configured in `S99trackerpath_agent.sh`, or blank if unset)*
3. Click **Test connection** — you should see:
   `Connected (DS2 v...) • tasks: ... • Agent v1.2.1: DB OK, volumes: /volume1`

---

## Service Management (Start / Stop / Logs / Update / Uninstall)

```bash
# Check status
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh status

# Restart agent
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh restart

# Stop agent
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh stop

# View logs
tail -n 50 /var/log/trackerpath_agent.log

# Manually restart Download Station if needed
sudo /usr/syno/bin/synopkg restart DownloadStation
```

### Updating the Agent
Upload the new `trackerpath_nas_agent.py` to `/usr/local/bin/trackerpath_nas_agent.py` and run:
```bash
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh restart
```

### Uninstalling
```bash
sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh stop
sudo rm -f /usr/local/etc/rc.d/S99trackerpath_agent.sh /usr/local/bin/trackerpath_nas_agent.py /var/log/trackerpath_agent.log
```

---

## Troubleshooting & Common Issues

### 1. `Cannot reach NAS Agent (http://192.168.1.50:5099)`
- **Check if running:** `sudo /usr/local/etc/rc.d/S99trackerpath_agent.sh status`
- **Check DSM Firewall:** Allow TCP port `5099` for your LAN subnet in **Control Panel → Security → Firewall**.
- **Verify locally on NAS:** `curl http://127.0.0.1:5099/health` (if local works but browser fails, it is 100% firewall or wrong NAS IP).

### 2. `"postgresOk": false` in `/health`
- Download Station stores tasks in the PostgreSQL database `download`. The agent looks for `psql` at `/usr/bin/psql` and `/usr/syno/pgsql/bin/psql`.
- Check running as `root` (`S99trackerpath_agent.sh` MUST run as `root`, not an unprivileged user without `postgres` peer access).
- Test manually via SSH:
  ```bash
  sudo /usr/bin/psql -U postgres -d download -c "SELECT count(*) FROM download_queue;"
  ```

### 3. `Invalid X-TrackerPath-Token` (HTTP 401)
- The `--token` passed to `trackerpath_nas_agent.py` does not match **NAS Agent token** in TrackerPath Settings. Re-check whitespace and update one side to match, then restart the agent.

### 4. `SFTP / SCP: subsystem request failed on channel 0`
- DSM disabled SFTP subsystem in SSHD settings. Either enable SFTP in **DSM → Control Panel → File Services → FTP / SFTP**, OR deploy over SSH using `base64` (see **Option B** in Step 1).

### 5. `Shared folder directory not found: /volume1/...` or Case Mismatch
- Linux filesystems on Synology (`ext4` / `btrfs`) are **case-sensitive**, whereas SMB/Windows often displays shared folders case-insensitively (`TORRENT_2` vs `torrent_2`).
- v1.2.0+ automatically performs case-insensitive root matching against `/volume*/<Share>`, but make sure your shared folder actually exists under `/volume1`, `/volume2`, etc., and is not an encrypted unmounted share.

### 6. `None of [...] found in /volume1/...` when moving an old torrent
- Happens if the user manually moved/deleted the files out of the old shared folder via File Station/SMB before running TrackerPath Move.
- **v1.2.1+ Fix:** If the file still exists inside `/volume*/@download/<task_id>/` (because it was still seeding from there), the agent automatically hardlinks/copies it into the target folder and updates Download Station without error.
- If the files were already placed in the target folder manually, v1.2.1+ detects `os.path.exists(dst)` and updates `.resume` + PostgreSQL without failing.
- If the files do not exist anywhere on the NAS anymore, remove the orphaned task from Download Station and re-add the `.torrent` pointing to the actual folder.

### 7. Why does Download Station restart during a batch move?
- Old tasks without `@download` hardlinks store their path inside `<id>.resume` (binary file kept in memory by `transmissiond`).
- Stopping `DownloadStation` once per batch prevents `transmissiond` from overwriting our updated `.resume` path on shutdown, and brings all moved tasks back online immediately as **Seeding** without re-hashing.

### 8. Multiple torrents in the same folder (e.g., `Software/App v1` & `Software/App v2`)
- The agent reads `<id>.torrent` to move **only** files belonging to the selected task ID. If other sibling files exist in that folder, whole-folder `mv` is skipped and files are moved individually.

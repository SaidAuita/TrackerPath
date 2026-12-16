#!/usr/bin/env python3
"""
TrackerPath NAS Agent v1.2.6 for Synology Download Station (DSM 6 / DSM 7).

Supports:
- Exact per-torrent file resolution from /volume*/@download/<id>/<id>.torrent
  (safely handles shared multi-version folders like Lightroom.Classic without touching
  other torrents in the same folder).
- Instant file moves on the same volume preserving seeding:
  - Tasks seeding from @download (hardlinked): moved without restarting Download Station.
  - Direct tasks seeding from shared folders: stops Download Station once for the batch,
    moves files, patches bencode `destination` in `<id>.resume`, updates PostgreSQL
    `download_queue`, and starts Download Station back up.
- Safe deletion of specific torrent files/folders inside shared folders.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


PSQL_CANDIDATES = ("/usr/bin/psql", "/usr/syno/pgsql/bin/psql")
SYNOPKG_CANDIDATES = ("/usr/syno/bin/synopkg", "/bin/synopkg")
DS_CONTROL_LOCK = threading.Lock()


# --- Minimal strict Bencode codec ---

def _bdecode(data: bytes, pos: int = 0) -> tuple[Any, int]:
    ch = data[pos : pos + 1]
    if ch == b"i":
        end = data.index(b"e", pos + 1)
        return int(data[pos + 1 : end]), end + 1
    if ch == b"l":
        pos += 1
        out: list[Any] = []
        while data[pos : pos + 1] != b"e":
            val, pos = _bdecode(data, pos)
            out.append(val)
        return out, pos + 1
    if ch == b"d":
        pos += 1
        out_d: dict[bytes, Any] = {}
        while data[pos : pos + 1] != b"e":
            k, pos = _bdecode(data, pos)
            v, pos = _bdecode(data, pos)
            out_d[k] = v
        return out_d, pos + 1
    colon = data.index(b":", pos)
    length = int(data[pos:colon])
    start = colon + 1
    end = start + length
    return data[start:end], end


def bdecode(data: bytes) -> Any:
    val, _ = _bdecode(data, 0)
    return val


def bencode(val: Any) -> bytes:
    if isinstance(val, int):
        return f"i{val}e".encode("ascii")
    if isinstance(val, bytes):
        return f"{len(val)}:".encode("ascii") + val
    if isinstance(val, str):
        raw = val.encode("utf-8")
        return f"{len(raw)}:".encode("ascii") + raw
    if isinstance(val, list):
        return b"l" + b"".join(bencode(x) for x in val) + b"e"
    if isinstance(val, dict):
        items = sorted(
            ((k if isinstance(k, bytes) else str(k).encode("utf-8"), v) for k, v in val.items()),
            key=lambda kv: kv[0],
        )
        return b"d" + b"".join(bencode(k) + bencode(v) for k, v in items) + b"e"
    raise TypeError(f"Unsupported bencode type: {type(val)}")


# --- System helpers ---

def find_bin(candidates: tuple[str, ...], fallback_name: str) -> str | None:
    for p in candidates:
        if os.path.exists(p):
            return p
    return shutil.which(fallback_name)


def run_psql(sql: str) -> tuple[bool, str]:
    psql_bin = find_bin(PSQL_CANDIDATES, "psql")
    if not psql_bin:
        return False, "psql not found"
    last_err = "psql query failed"
    for user in ("postgres", "admin"):
        try:
            proc = subprocess.run(
                [psql_bin, "-U", user, "-d", "download", "-t", "-A", "-c", sql],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if proc.returncode == 0:
                return True, proc.stdout.strip()
            last_err = proc.stderr.strip() or last_err
        except Exception as err:
            last_err = str(err)
            continue
    return False, last_err


def check_postgres_available() -> bool:
    ok, _ = run_psql("SELECT 1;")
    return ok


def is_download_station_running() -> bool:
    for pid_file in ("/tmp/synodl_scheduler.pid", "/tmp/synodl_transmissiond.pid"):
        try:
            if os.path.exists(pid_file):
                pid = int(open(pid_file, "r", encoding="utf-8").read().strip())
                os.kill(pid, 0)
                return True
        except Exception:
            pass
    for path in glob.glob("/proc/[0-9]*/cmdline"):
        try:
            cmd = open(path, "rb").read()
            if b"synodlscheduler" in cmd or b"transmissiond" in cmd:
                return True
        except Exception:
            continue
    return False


def control_download_station(action: str) -> None:
    synopkg = find_bin(SYNOPKG_CANDIDATES, "synopkg")
    if not synopkg:
        raise RuntimeError("synopkg binary not found on NAS")
    proc = subprocess.run([synopkg, action, "DownloadStation"], capture_output=True, text=True, timeout=60, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"synopkg {action} DownloadStation failed: {proc.stderr or proc.stdout}")


def wait_for_download_station_ready(timeout_sec: float = 20.0) -> None:
    """Wait until Download Station daemon and RPC helper are running after start."""
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        has_scheduler = False
        has_dbrpc = False
        for path in glob.glob("/proc/[0-9]*/cmdline"):
            try:
                cmd = open(path, "rb").read()
                if b"synodlscheduler" in cmd:
                    has_scheduler = True
                elif b"synodldbrpcd" in cmd:
                    has_dbrpc = True
            except Exception:
                continue
            if has_scheduler and has_dbrpc:
                time.sleep(1.5)
                return
        time.sleep(0.5)


def control_ds_package(action: str) -> dict[str, Any]:
    if action not in ("start", "stop", "restart"):
        raise ValueError(f"Unsupported Download Station action: {action}")
    with DS_CONTROL_LOCK:
        running = is_download_station_running()
        if action in ("stop", "restart") and running:
            control_download_station("stop")
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline and is_download_station_running():
                time.sleep(0.5)
        if action in ("start", "restart"):
            if action == "restart" or not is_download_station_running():
                control_download_station("start")
            wait_for_download_station_ready(timeout_sec=35.0)
        return {
            "ok": True,
            "action": action,
            "downloadStationRunning": is_download_station_running(),
        }


def normalize_rel_dest(raw: str) -> str:
    trimmed = raw.strip()
    is_unc = trimmed.startswith("\\\\") or trimmed.startswith("//")
    clean = trimmed.replace("\\", "/").lstrip("/")
    if is_unc and "/" in clean:
        clean = clean.split("/", 1)[1]
    parts = [p for p in clean.split("/") if p and p not in (".", "..")]
    if parts and parts[0].lower().startswith("volume"):
        parts = parts[1:]
    return "/".join(parts)


def resolve_synology_path(rel_dest: str) -> tuple[str, str]:
    clean = normalize_rel_dest(rel_dest)
    if not clean:
        raise ValueError("Empty destination path")
    parts = clean.split("/")
    share = parts[0]
    sub = parts[1:]

    candidates = sorted(p for p in glob.glob(f"/volume*/{share}") if os.path.isdir(p))
    if not candidates:
        lower_share = share.lower()
        for p in sorted(glob.glob("/volume*/*")):
            if os.path.isdir(p) and os.path.basename(p).lower() == lower_share:
                candidates.append(p)
                break
    if not candidates:
        raise FileNotFoundError(f"Shared folder '{share}' not found under /volume*")
    root = candidates[0]
    actual_share = os.path.basename(root)
    canonical_clean = "/".join([actual_share, *sub])
    full = os.path.join(root, *sub) if sub else root
    real_root = os.path.realpath(root)
    real_full = os.path.realpath(full)
    if real_full != real_root and not real_full.startswith(real_root + os.sep):
        raise ValueError("Path escapes shared folder root")
    return canonical_clean, full


def parse_numeric_task_id(task_id: str) -> int | None:
    digits = "".join(ch for ch in task_id.strip() if ch.isdigit())
    return int(digits) if digits else None


def find_task_file(num_id: int, ext: str) -> str | None:
    for p in sorted(glob.glob(f"/volume*/@download/{num_id}/{num_id}.{ext}")):
        if os.path.isfile(p):
            return p
    return None


def read_torrent_rel_paths(num_id: int) -> tuple[str, list[str]]:
    """
    Reads the authoritative torrent root name and exact relative file paths
    from /volume*/@download/<id>/<id>.torrent.
    """
    torrent_path = find_task_file(num_id, "torrent")
    if not torrent_path:
        return "", []
    with open(torrent_path, "rb") as f:
        root = bdecode(f.read())
    if not isinstance(root, dict) or b"info" not in root:
        return "", []
    info = root[b"info"]
    if not isinstance(info, dict):
        return "", []
    raw_name = info.get(b"name.utf-8") or info.get(b"name") or b""
    name = raw_name.decode("utf-8", "replace").strip("/") if isinstance(raw_name, bytes) else ""
    if not name or name in (".", ".."):
        return "", []

    files = info.get(b"files")
    if isinstance(files, list):
        rel_paths: list[str] = []
        for entry in files:
            if not isinstance(entry, dict):
                continue
            parts_raw = entry.get(b"path.utf-8") or entry.get(b"path")
            if not isinstance(parts_raw, list):
                continue
            parts = [p.decode("utf-8", "replace") for p in parts_raw if isinstance(p, bytes)]
            parts = [p for p in parts if p and p not in (".", "..")]
            if parts:
                rel_paths.append(os.path.join(name, *parts))
        return name, rel_paths

    return name, [name]


def resolve_task_files_in_dir(
    base_dir: str,
    num_id: int | None,
    file_names: list[str],
    title: str,
) -> tuple[str, list[str]]:
    """
    Determines the exact relative paths inside `base_dir` that belong to this torrent.
    """
    if num_id is not None:
        t_name, t_rels = read_torrent_rel_paths(num_id)
        if t_rels:
            return t_name, t_rels

    # Fallback when .torrent is missing: try file_names directly or nested under title/db filename
    candidates: list[str] = []
    seen: set[str] = set()
    root_folder = ""
    if num_id is not None:
        root_folder = query_db_filename(num_id)
    if not root_folder and title.strip():
        root_folder = title.strip()

    for raw in file_names:
        norm = raw.replace("\\", "/").strip("/")
        if not norm or ".." in norm.split("/"):
            continue
        if norm not in seen:
            seen.add(norm)
            candidates.append(norm)

    if candidates:
        if any(os.path.exists(os.path.join(base_dir, c)) for c in candidates):
            return "", candidates
        if root_folder:
            nested = [os.path.join(root_folder, c) for c in candidates]
            if any(os.path.exists(os.path.join(base_dir, c)) for c in nested):
                return root_folder, nested

    if root_folder and os.path.exists(os.path.join(base_dir, root_folder)):
        return root_folder, [root_folder]

    return "", candidates


def read_resume_destination(resume_path: str) -> str:
    with open(resume_path, "rb") as f:
        parsed = bdecode(f.read())
    if isinstance(parsed, dict) and b"destination" in parsed:
        val = parsed[b"destination"]
        if isinstance(val, bytes):
            return val.decode("utf-8", "replace")
    return ""


def patch_resume_destination(resume_path: str, new_abs_dir: str) -> None:
    st = os.stat(resume_path)
    with open(resume_path, "rb") as f:
        parsed = bdecode(f.read())
    if not isinstance(parsed, dict):
        raise ValueError(f"Invalid bencode dict in {resume_path}")
    parsed[b"destination"] = new_abs_dir.encode("utf-8")
    encoded = bencode(parsed)
    tmp_path = f"{resume_path}.tmp"
    with open(tmp_path, "wb") as f:
        f.write(encoded)
    try:
        os.chown(tmp_path, st.st_uid, st.st_gid)
    except OSError:
        pass
    os.chmod(tmp_path, st.st_mode & 0o777)
    os.replace(tmp_path, resume_path)


def update_postgres_destination(num_id: int, new_destination: str) -> bool:
    escaped_dest = new_destination.replace("'", "''")
    ok, _ = run_psql(f"UPDATE download_queue SET destination = '{escaped_dest}' WHERE task_id = {num_id};")
    return ok


def query_db_filename(num_id: int) -> str:
    ok, out = run_psql(f"SELECT filename FROM download_queue WHERE task_id = {num_id};")
    return out.splitlines()[0].strip() if ok and out else ""


def cleanup_empty_dirs(start_dir: str, stop_at: str) -> None:
    real_stop = os.path.realpath(stop_at)
    cur = os.path.realpath(start_dir)
    while cur != real_stop and cur.startswith(real_stop + os.sep):
        try:
            entries = [e for e in os.listdir(cur) if e != "@eaDir"]
            if entries:
                break
            eadir = os.path.join(cur, "@eaDir")
            if os.path.isdir(eadir):
                shutil.rmtree(eadir, ignore_errors=True)
            os.rmdir(cur)
            cur = os.path.dirname(cur)
        except Exception:
            break


def dir_has_other_files(folder_abs: str, own_abs_files: set[str]) -> bool:
    if not os.path.isdir(folder_abs):
        return False
    for dirpath, dirnames, filenames in os.walk(folder_abs):
        dirnames[:] = [d for d in dirnames if d != "@eaDir"]
        for fn in filenames:
            full = os.path.realpath(os.path.join(dirpath, fn))
            if full not in own_abs_files:
                return True
    return False


# --- Batch move & delete ---

def prepare_move_plan(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    plan: list[dict[str, Any]] = []
    for raw in items:
        task_id = str(raw.get("taskId") or "")
        num_id = parse_numeric_task_id(task_id)
        if num_id is None:
            raise ValueError(f"Invalid taskId: {task_id}")
        title = str(raw.get("title") or "")
        old_clean, old_abs = resolve_synology_path(str(raw.get("oldDestination") or ""))
        new_clean, new_abs = resolve_synology_path(str(raw.get("newDestination") or ""))
        if old_clean == new_clean:
            continue

        file_names = raw.get("fileNames") or []
        if not isinstance(file_names, list):
            file_names = []
        root_folder, rel_paths = resolve_task_files_in_dir(
            old_abs,
            num_id,
            [str(x) for x in file_names],
            title,
        )
        if not rel_paths:
            raise ValueError(f"Could not determine files for task {task_id} ({title})")

        resume_path = find_task_file(num_id, "resume")
        resume_dest = read_resume_destination(resume_path) if resume_path else ""
        uses_at_download = "/@download" in resume_dest or "/var/services/download" in resume_dest

        plan.append(
            {
                "taskId": task_id,
                "numId": num_id,
                "title": title,
                "oldClean": old_clean,
                "oldAbs": old_abs,
                "newClean": new_clean,
                "newAbs": new_abs,
                "rootFolder": root_folder,
                "relPaths": rel_paths,
                "resumePath": resume_path,
                "usesAtDownload": uses_at_download,
            }
        )
    return plan


def execute_move_batch(items: list[dict[str, Any]]) -> dict[str, Any]:
    plan = prepare_move_plan(items)
    if not plan:
        return {"ok": True, "moved": 0, "failed": 0, "restartedDownloadStation": False, "errors": [], "details": []}

    needs_ds_restart = any((not p["usesAtDownload"]) and p["resumePath"] for p in plan) and is_download_station_running()
    if needs_ds_restart:
        control_download_station("stop")

    results: list[dict[str, Any]] = []
    errors: list[str] = []
    try:
        for p in plan:
            try:
                old_abs = p["oldAbs"]
                new_abs = p["newAbs"]
                root_folder = p["rootFolder"]
                rel_paths: list[str] = p["relPaths"]

                os.makedirs(new_abs, exist_ok=True)
                own_abs = {os.path.realpath(os.path.join(old_abs, r)) for r in rel_paths}
                shared_folder_mode = bool(
                    root_folder and dir_has_other_files(os.path.join(old_abs, root_folder), own_abs)
                )

                # Fast whole-folder move when the root folder contains only this torrent
                moved_items: list[str] = []
                if root_folder and not shared_folder_mode:
                    src_dir = os.path.join(old_abs, root_folder)
                    dst_dir = os.path.join(new_abs, root_folder)
                    if os.path.isdir(src_dir) and not os.path.exists(dst_dir):
                        shutil.move(src_dir, dst_dir)
                        moved_items.append(root_folder)

                if not moved_items:
                    at_dl_dir = find_task_file(p["numId"], "resume")
                    at_dl_root = os.path.dirname(at_dl_dir) if at_dl_dir else ""
                    for rel in rel_paths:
                        src = os.path.join(old_abs, rel)
                        dst = os.path.join(new_abs, rel)
                        if not os.path.exists(src):
                            if os.path.exists(dst):
                                moved_items.append(rel)
                                continue
                            at_dl_src = os.path.join(at_dl_root, rel) if at_dl_root else ""
                            if at_dl_src and os.path.exists(at_dl_src):
                                os.makedirs(os.path.dirname(dst), exist_ok=True)
                                try:
                                    os.link(at_dl_src, dst)
                                except OSError:
                                    shutil.copy2(at_dl_src, dst)
                                moved_items.append(rel)
                            continue
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        # Small shared info files (e.g. m0nkrus.nfo) in multi-version folders are hardlinked/copied
                        # so sibling versions in old_abs stay intact
                        is_small_shared = (
                            shared_folder_mode
                            and os.path.isfile(src)
                            and os.path.getsize(src) <= 131072
                            and os.path.splitext(src)[1].lower() in (".nfo", ".txt", ".sfv")
                        )
                        if os.path.exists(dst):
                            if is_small_shared or os.path.getsize(src) == os.path.getsize(dst):
                                moved_items.append(rel)
                                continue
                            raise FileExistsError(f"Target already exists: {dst}")

                        if is_small_shared:
                            try:
                                os.link(src, dst)
                            except OSError:
                                shutil.copy2(src, dst)
                        else:
                            shutil.move(src, dst)
                        moved_items.append(rel)

                    if root_folder and not shared_folder_mode:
                        cleanup_empty_dirs(os.path.join(old_abs, root_folder), old_abs)

                if not moved_items:
                    raise FileNotFoundError(
                        f"None of {rel_paths[:5]} found in {old_abs}"
                    )

                if (not p["usesAtDownload"]) and p["resumePath"]:
                    patch_resume_destination(p["resumePath"], new_abs)

                db_ok = update_postgres_destination(p["numId"], p["newClean"])
                results.append(
                    {
                        "taskId": p["taskId"],
                        "newDestination": p["newClean"],
                        "movedItemsCount": len(moved_items),
                        "sharedFolderPreserved": shared_folder_mode,
                        "dbUpdated": db_ok,
                        "resumePatched": bool((not p["usesAtDownload"]) and p["resumePath"]),
                    }
                )
            except Exception as err:
                errors.append(f"{p['title'] or p['taskId']}: {err}")
    finally:
        if needs_ds_restart:
            control_download_station("start")
            wait_for_download_station_ready()

    return {
        "ok": len(errors) == 0,
        "moved": len(results),
        "failed": len(errors),
        "restartedDownloadStation": needs_ds_restart,
        "errors": errors,
        "details": results,
    }


def delete_task_files(body: dict[str, Any]) -> dict[str, Any]:
    task_id = str(body.get("taskId") or "")
    num_id = parse_numeric_task_id(task_id) if task_id else None
    dest_raw = str(body.get("destination") or "")
    title = str(body.get("title") or "")
    file_names = body.get("fileNames") or []
    if not isinstance(file_names, list):
        file_names = []

    _, dest_abs = resolve_synology_path(dest_raw)
    root_folder, rel_paths = resolve_task_files_in_dir(
        dest_abs,
        num_id,
        [str(x) for x in file_names],
        title,
    )
    if not rel_paths:
        raise ValueError("Refusing to delete without explicit torrent file list")

    real_dest = os.path.realpath(dest_abs)
    own_abs = {os.path.realpath(os.path.join(dest_abs, r)) for r in rel_paths}
    shared_folder_mode = bool(
        root_folder and dir_has_other_files(os.path.join(dest_abs, root_folder), own_abs)
    )

    deleted: list[str] = []
    if root_folder and not shared_folder_mode:
        target_dir = os.path.realpath(os.path.join(dest_abs, root_folder))
        if target_dir.startswith(real_dest + os.sep) and os.path.isdir(target_dir):
            shutil.rmtree(target_dir)
            deleted.append(root_folder)

    if not deleted:
        for rel in rel_paths:
            real_target = os.path.realpath(os.path.join(dest_abs, rel))
            if real_target == real_dest or not real_target.startswith(real_dest + os.sep):
                continue
            if os.path.isdir(real_target):
                shutil.rmtree(real_target)
                deleted.append(rel)
            elif os.path.exists(real_target):
                os.remove(real_target)
                deleted.append(rel)
                cleanup_empty_dirs(os.path.dirname(real_target), real_dest)

    return {"ok": True, "deletedItems": deleted}


def delete_batch(items: list[dict[str, Any]]) -> dict[str, Any]:
    deleted_count = 0
    errors: list[str] = []
    for raw in items:
        try:
            delete_task_files(raw)
            deleted_count += 1
        except Exception as err:
            label = str(raw.get("title") or raw.get("taskId") or "unknown")
            errors.append(f"{label}: {err}")
    return {
        "ok": len(errors) == 0,
        "deleted": deleted_count,
        "failed": len(errors),
        "errors": errors,
    }


def check_missing_files(items: list[dict[str, Any]]) -> dict[str, Any]:
    missing_ids: list[str] = []
    for raw in items:
        task_id = str(raw.get("taskId") or "")
        dest_raw = str(raw.get("destination") or "")
        title = str(raw.get("title") or "")
        file_names = raw.get("fileNames") or []
        if not isinstance(file_names, list):
            file_names = []
        if not task_id or not dest_raw.strip():
            continue

        num_id = parse_numeric_task_id(task_id)
        try:
            _, dest_abs = resolve_synology_path(dest_raw)
        except FileNotFoundError:
            missing_ids.append(task_id)
            continue
        except Exception:
            continue

        if not os.path.isdir(dest_abs):
            missing_ids.append(task_id)
            continue

        _, rel_paths = resolve_task_files_in_dir(
            dest_abs,
            num_id,
            [str(x) for x in file_names],
            title,
        )
        if not rel_paths:
            continue

        if not any(os.path.exists(os.path.join(dest_abs, r)) for r in rel_paths):
            missing_ids.append(task_id)

    return {"ok": True, "missingTaskIds": missing_ids, "checked": len(items)}


def make_handler(auth_token: str):
    class AgentHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, data: dict[str, Any]) -> None:
            raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-TrackerPath-Token")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self) -> bool:
            if not auth_token:
                return True
            got = self.headers.get("X-TrackerPath-Token", "").strip()
            if got != auth_token:
                self._send_json(401, {"ok": False, "error": "Invalid X-TrackerPath-Token"})
                return False
            return True

        def do_OPTIONS(self) -> None:
            self._send_json(200, {"ok": True})

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            try:
                if self.path.split("?")[0] == "/health":
                    volumes = sorted(glob.glob("/volume[0-9]*"))
                    volume_stats = []
                    for vol in volumes:
                        try:
                            du = shutil.disk_usage(vol)
                            volume_stats.append(
                                {
                                    "path": vol,
                                    "totalBytes": du.total,
                                    "usedBytes": du.used,
                                    "freeBytes": du.free,
                                }
                            )
                        except OSError:
                            pass
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "agent": "trackerpath-synology-agent",
                            "version": "1.2.6",
                            "postgresOk": check_postgres_available(),
                            "downloadStationRunning": is_download_station_running(),
                            "volumes": volumes,
                            "volumeStats": volume_stats,
                        },
                    )
                    return
                self._send_json(404, {"ok": False, "error": "Not found"})
            except Exception as err:
                self._send_json(500, {"ok": False, "error": str(err)})

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            length = int(self.headers.get("Content-Length", "0") or 0)
            raw_body = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw_body.decode("utf-8"))
            except Exception:
                self._send_json(400, {"ok": False, "error": "Invalid JSON body"})
                return

            route = self.path.split("?")[0]
            try:
                if route == "/move-batch":
                    items = body.get("items") or []
                    if not isinstance(items, list):
                        raise ValueError("items must be a list")
                    res = execute_move_batch(items)
                    self._send_json(200 if res["ok"] else 207, res)
                elif route == "/move":
                    res = execute_move_batch([body])
                    if not res["ok"]:
                        raise RuntimeError(res["errors"][0] if res["errors"] else "Move failed")
                    self._send_json(200, res)
                elif route == "/delete-files":
                    self._send_json(200, delete_task_files(body))
                elif route == "/delete-batch":
                    items = body.get("items") or []
                    if not isinstance(items, list):
                        raise ValueError("items must be a list")
                    res = delete_batch(items)
                    self._send_json(200 if res["ok"] else 207, res)
                elif route == "/ds/control":
                    action = str(body.get("action") or "").strip().lower()
                    self._send_json(200, control_ds_package(action))
                elif route == "/check-missing":
                    items = body.get("items") or []
                    if not isinstance(items, list):
                        raise ValueError("items must be a list")
                    self._send_json(200, check_missing_files(items))
                else:
                    self._send_json(404, {"ok": False, "error": "Unknown route"})
            except Exception as err:
                self._send_json(500, {"ok": False, "error": str(err)})

    return AgentHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="TrackerPath NAS Agent for Synology")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=int(os.environ.get("TRACKERPATH_AGENT_PORT", "5099")))
    parser.add_argument("--token", default=os.environ.get("TRACKERPATH_AGENT_TOKEN", ""))
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), make_handler(args.token.strip()))
    print(f"TrackerPath NAS Agent v1.2.6 listening on http://{args.host}:{args.port}")
    server.serve_forever()


if __name__ == "__main__":
    main()

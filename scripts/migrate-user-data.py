"""One-time, offline Windows migration from v0.5.3 to the project user directory."""
import argparse
import hashlib
import json
import os
import re
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path


def ensure_stopped():
    processes = subprocess.check_output(
        ["tasklist", "/FI", "IMAGENAME eq mikuchin.exe", "/FO", "CSV", "/NH"])
    if b'"mikuchin.exe"' in processes.lower():
        raise RuntimeError("Use the launcher tray's safe exit first")
    for port in (15239, 15240):
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                raise RuntimeError(f"Production port {port} is still listening")


def verify_copy(source, target):
    with source.open("rb") as a, target.open("rb") as b:
        if hashlib.file_digest(a, "sha256").digest() != hashlib.file_digest(b, "sha256").digest():
            raise RuntimeError(f"Copy verification failed for {source.name}")


def check_databases(root):
    counts = {}
    for file in root.rglob("*.sqlite3"):
        relative = file.relative_to(root)
        if "recovery-backups" in relative.parts:
            continue
        with closing(sqlite3.connect(file.as_uri()+"?mode=ro", uri=True)) as db:
            if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise RuntimeError(f"SQLite integrity failure: {relative}")
            for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'"):
                quoted = '"' + table.replace('"', '""') + '"'
                counts[str(relative), table] = db.execute("SELECT COUNT(*) FROM " + quoted).fetchone()[0]
            if file.name == "native-image-jobs.sqlite3" and db.execute(
                "SELECT 1 FROM jobs WHERE state IN ('running','queued','working') LIMIT 1"
            ).fetchone():
                raise RuntimeError("An unfinished image job needs attention before migration")
    return counts


def relocate_settings(value, paths):
    if isinstance(value, list):
        return [relocate_settings(item, paths) for item in value]
    if isinstance(value, dict):
        return {key: relocate_settings(item, paths) for key, item in value.items()}
    if isinstance(value, str):
        path = Path(value)
        for old, new in paths:
            if path.is_relative_to(old):
                return str(new / path.relative_to(old))
    return value


def import_worker_history(root):
    """Recover strictly structured network events for completed pre-upgrade jobs."""
    log = root / "logs" / "image-worker.log"
    if not log.is_file():
        return 0
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from backend.gateway.image_jobs import ImageJobStore
    store = ImageJobStore(root / "images")
    pattern = re.compile(
        r"\[mikuchin:image-api\] job=(img-[0-9a-f]{24}) route=(direct|proxy) "
        r"phase=([a-z_]+) elapsed=(\d+\.\d+)s(?: http=(\d{3}))?"
        r"(?: received=(\d+))?(?: error=([a-zA-Z]+))?")
    messages = {}
    with log.open(encoding="utf-8", errors="replace") as stream:
        for line in stream:
            match = pattern.fullmatch(line.strip())
            if match:
                job, route, phase, elapsed, http, received, error = match.groups()
                parts = [f"+{elapsed}s", phase, route]
                if http:
                    parts.append(f"HTTP {http}")
                if received:
                    parts.append(f"已接收 {received} 字节")
                if error:
                    parts.append(error)
                messages.setdefault(job, []).append(" · ".join(parts))
    imported = 0
    with store._db() as db:
        for job, details in messages.items():
            row = db.execute("""SELECT created,started_at,updated,phase FROM jobs
                WHERE id=? AND state IN ('success','failed') AND started_at IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM job_events WHERE job_id=jobs.id)""", (job,)).fetchone()
            if row:
                db.executemany("INSERT INTO job_events(job_id,at,message) VALUES(?,?,?)", [
                    (job, row["created"], "创建任务（旧记录）"),
                    (job, row["started_at"], "开始执行 · Worker 网络日志\n" + "\n".join(details)),
                    (job, row["updated"], row["phase"])])
                imported += 1
    return imported


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    if os.name != "nt":
        raise SystemExit("This migration requires Windows and the original launcher account")
    ensure_stopped()
    root = Path(__file__).resolve().parents[1]
    runtime, target = root / "runtime", root / "user"
    data, config = runtime / "launcher-user-data", runtime / "config"
    launcher = Path(os.environ["LOCALAPPDATA"]).resolve() / "MikuchinNativeLauncher"
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        raise RuntimeError("The user directory must be empty")
    if not (data / "native-conversations.sqlite3").is_file() or not (launcher / "preferences.json").is_file():
        raise RuntimeError("Original Native data and launcher preferences are required")
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = runtime / "migration-backups" / ("user-v054-" + stamp)
    staging = backup / "prepared"
    archived_launcher = launcher.with_name(launcher.name + ".pre-v054-" + stamp)
    if archived_launcher.exists():
        raise RuntimeError("Backup destination already exists")
    for path in (data, config, launcher, target, backup):
        if path.resolve() != path:
            raise RuntimeError("Refusing to relocate redirected directories")
    for folder in (data, config, launcher):
        for path in folder.rglob("*"):
            if path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise RuntimeError("Source contains a reparse point")
    counts = check_databases(data)
    backup.mkdir(parents=True, exist_ok=False)
    # The staged data includes private API configuration. Restrict access before copying.
    account = subprocess.check_output(["whoami", "/user", "/fo", "csv", "/nh"]).strip().split(b',"')[-1].strip(b'"').decode("ascii")
    subprocess.run(["icacls", str(backup), "/inheritance:r", "/grant:r",
                    f"*{account}:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F",
                    "*S-1-5-32-544:(OI)(CI)F"], check=True, stdout=subprocess.DEVNULL)
    copied = 0
    for source, dest in ((data, staging), (config, staging/"config"), (launcher, staging/"launcher")):
        shutil.copytree(source, dest)
        for file in source.rglob("*"):
            if file.is_file():
                verify_copy(file, dest/file.relative_to(source))
                copied += 1
    if check_databases(staging) != counts:
        raise RuntimeError("Database table counts changed in transit")
    imported = import_worker_history(staging)
    for file in [*staging.joinpath("config").glob("*.json"), staging/"active-model-config.json"]:
        if file.is_file():
            value = json.loads(file.read_text(encoding="utf-8-sig"))
            fixed = relocate_settings(value, [(data, target), (config, target/"config")])
            if fixed != value:
                file.write_text(json.dumps(fixed, indent=2, ensure_ascii=False)+"\n", encoding="utf-8")
    ensure_stopped()
    moves = [(data, backup/"data"), (config, backup/"config"), (launcher, archived_launcher)]
    if target.exists():
        if any(target.iterdir()):
            raise RuntimeError("The user directory changed while copying")
        moves.append((target, backup/"empty-user"))
    moves.append((staging, target))
    completed = []
    try:
        for source, destination in moves:
            source.rename(destination)
            completed.append((source,destination))
    except OSError:
        for source, destination in reversed(completed):
            destination.rename(source)
        raise
    print(f"Verified {copied} files and {len(counts)} database table counts.")
    print(f"Recovered network logs for {imported} old jobs.")
    print(f"User directory: {target}\nOriginal data: {backup}\nOriginal launcher settings: {archived_launcher}")


if __name__ == "__main__":
    main()

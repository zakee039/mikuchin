"""Local, offline user reset. Never exposed through the public Gateway."""
from __future__ import annotations

import argparse
import contextlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import uuid

# Only these project-relative paths are eligible. Never follow a junction.
CONTENT = (
    "native-chat-turns.sqlite3", "images/gallery-index.sqlite3",
    "images/native-image-jobs.sqlite3", "images/async-remote",
    "images/gallery-thumbnails", "images/generated-images",
    "images/image-job-references", "images/native-worker-health.json",
    "video/video-jobs.sqlite3", "kv-handoffs", "logs", "recovery-backups",
    "launcher/supervisor.log", "launcher/native-cloudflared.log",
    "native-gpu-turn-status.json", "supervisor-status.json",
    "native-admin-credential.dpapi", "reset-stop-result.json", "miku-style",
)
CONFIG = (
    "config", "active-model-config.json", "chat-api-services.json",
    "images/config", "video/service.json",
    "launcher/ui-language.json", "launcher/native-cf-tunnel-token.dpapi",
)
PERSONAL_OPTIONS = ("user_name", "user_description", "default_role")

def _assert_plain(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if path.is_symlink() or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise RuntimeError("Refusing to follow a link or junction: " + str(path))

def _check_tree(path):
    _assert_plain(path)
    if path.is_dir():
        for child in path.iterdir():
            _check_tree(child)

def _checked(root, relative):
    path = root
    for part in Path(relative).parts:
        path = path / part
        _assert_plain(path)
    return path

def _remove(path):
    _assert_plain(path)
    if path.is_dir():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)

def _db_paths(root, name):
    return [_checked(root, name + suffix) for suffix in ("", "-wal", "-shm", "-journal")]

def _open_db(path):
    # Existing file only; Windows extended drive paths are normalized for URI.
    raw = str(path.absolute())
    if raw.startswith(chr(92)*2 + "?" + chr(92)):
        raw = raw[4:]
    return sqlite3.connect(Path(raw).as_uri() + "?mode=rw", uri=True, timeout=2)

def pending_work(root):
    """Fail closed on unknown database state or nonterminal tasks."""
    checks = (
        ("native-chat-turns.sqlite3", "SELECT count(*) FROM turns WHERE state IN ('queued','running','image_done','vision_running','failure_running','deciding','awaiting_approval') OR start_state='running'"),
        ("images/native-image-jobs.sqlite3", "SELECT count(*) FROM jobs WHERE state IN ('queued','working','running')"),
        ("video/video-jobs.sqlite3", "SELECT count(*) FROM jobs WHERE status IN ('queued','submitting','polling','downloading')"),
    )
    for name, query in checks:
        path = _checked(root, name)
        if path.exists():
            with contextlib.closing(_open_db(path)) as db:
                if db.execute(query).fetchone()[0]:
                    return name
    return None

def _clear_shared_db(root, name, statements):
    path = _checked(root, name)
    if not path.exists():
        return
    with contextlib.closing(_open_db(path)) as db:
        db.execute("PRAGMA secure_delete=ON")
        with db:
            for sql, params in statements:
                db.execute(sql, params)
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        db.execute("VACUUM")
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")

def backup_targets(runtime, full):
    runtime = Path(runtime).absolute()
    _assert_plain(runtime)
    paths = []
    for name in ("v057-pre-upgrade-backup", "polystrata-v0.2.20-poly.6/pre-switch-backup"):
        base = _checked(runtime, name)
        for relative in ("sqlite", "active-jobs.json", "stopped-jobs.json"):
            paths.append(_checked(base, relative))
        if full:
            paths.extend(_checked(base, p.name) for p in base.glob("*.json"))
    for name in ("polystrata-v0.2.20-poly.11/pre-deploy-backup/user",
                 "polystrata-v0.2.20-poly.11/pre-v058-backup/user",
                 "polystrata-v0.2.20-poly.12/pre-deploy-backup/user"):
        base = _checked(runtime, name)
        for relative in ("images/native-image-jobs.sqlite3", "video/video-jobs.sqlite3"):
            paths.extend(_db_paths(base, relative))
        if full:
            for relative in ("active-model-config.json", "config", "launcher/preferences.json"):
                paths.append(_checked(base, relative))
    # The poly.18 upgrade snapshots all six user databases separately from settings.
    backup = _checked(runtime, "polystrata-v0.2.20-poly.18/pre-deploy-backup")
    paths.append(_checked(backup, "sqlite"))
    if full:
        paths.append(_checked(backup, "user"))
        paths.append(_checked(runtime, "polystrata-v0.2.20-poly.11/model-folder-migration-backup"))
    return paths

def reset(root, full=False, runtime=None):
    root = Path(root).absolute()
    _assert_plain(root)
    if not root.is_dir():
        raise RuntimeError("User directory missing")
    pending = pending_work(root)
    if pending:
        raise RuntimeError("Pending tasks: " + pending)
    targets = []
    for name in CONTENT + (CONFIG if full else ()):
        targets.extend(_db_paths(root, name) if name.endswith(".sqlite3") else [_checked(root, name)])
    # Video directory mixes service settings and user files. Keep only service.json
    # in ordinary reset. Character cards share a DB with global preferences.
    video = _checked(root, "video")
    if video.exists():
        targets.extend(p for p in video.iterdir() if full or p.name != "service.json")
    character = _checked(root, "character")
    if character.exists():
        targets.extend(p for p in character.iterdir() if full or not p.name.startswith("character_cards.sqlite3"))
    if full:
        targets.extend(_db_paths(root, "native-conversations.sqlite3"))
    if runtime is not None:
        targets.extend(backup_targets(runtime, full))
    for path in targets:
        _check_tree(path)
    # Preflight every shared database including sidecars before any mutation.
    for name in ("native-conversations.sqlite3", "character/character_cards.sqlite3"):
        for path in _db_paths(root, name):
            _check_tree(path)
    if not full:
        _clear_shared_db(root, "native-conversations.sqlite3", [("DELETE FROM conversations", ())])
        _clear_shared_db(root, "character/character_cards.sqlite3", [
            ("DELETE FROM assignments", ()), ("DELETE FROM workflow_sessions", ()),
            ("DELETE FROM cards", ()),
            ("DELETE FROM options WHERE key IN (?,?,?)", PERSONAL_OPTIONS),
        ])
    # Deduplicate paths (video DB is also in video directory).
    for path in sorted(set(targets), key=lambda x: len(x.parts), reverse=True):
        _remove(path)
    # Persist an opaque reset generation for reconnecting clients.
    marker = _checked(root, "data-reset.json")
    tmp = _checked(root, "data-reset.json.tmp")
    tmp.write_text(json.dumps({"generation": uuid.uuid4().hex, "full": full}), encoding="utf-8")
    os.replace(tmp, marker)

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--full", action="store_true")
    args = ap.parse_args()
    root = Path(__file__).resolve().parents[2] / "user"
    # This is a private launcher helper, only called after owned children exit.
    from .worker import singleton_lock
    _assert_plain(root)
    lock = _checked(root, "native-supervisor.lock")
    worker_lock = _checked(root, "images/native-worker.lock")
    with singleton_lock(lock), singleton_lock(worker_lock):
        reset(root, args.full, root.parent / "runtime")

if __name__ == "__main__":
    main()

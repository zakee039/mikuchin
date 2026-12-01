"""No paid calls: exercise the actual cross-process SQLite admission gate."""
import concurrent.futures
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from backend.gateway.image_jobs import ImageJobStore, image_db_gate

ROOT = Path(__file__).resolve().parents[2]


class ImageDBStabilityTests(unittest.TestCase):
    def test_existing_wal_migrates_without_losing_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            store = ImageJobStore(root)
            with store._db() as db:
                db.execute("INSERT INTO worker_status VALUES(1,123,456)")
            with sqlite3.connect(store.path) as db:
                db.execute("PRAGMA journal_mode=WAL")
            # Keep a WAL reader from escaping the migration test.
            db.close()
            reopened = ImageJobStore(root)
            with reopened._db() as db:
                self.assertEqual(db.execute("SELECT pid,updated FROM worker_status").fetchone()[:],
                                 (123,456))
                mode = db.execute("PRAGMA journal_mode").fetchone()[0]
                self.assertEqual(mode, "delete" if os.name=="nt" else "wal")
                self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0], "ok")

    def test_health_probe_is_bounded_during_cross_process_db_contention(self):
        with tempfile.TemporaryDirectory() as directory:
            store = ImageJobStore(directory)
            ready = threading.Event()
            release = threading.Event()
            def hold():
                with image_db_gate(store.path):
                    ready.set()
                    release.wait(3)
            thread = threading.Thread(target=hold)
            thread.start()
            try:
                self.assertTrue(ready.wait(2))
                start = time.monotonic()
                with self.assertRaises(sqlite3.OperationalError):
                    store.activity(timeout=.15)
                self.assertLess(time.monotonic()-start, .8)
            finally:
                release.set()
                thread.join(3)
            self.assertEqual(store.activity()["running"], 0)

    def test_concurrent_gateway_worker_reads_writes_in_two_processes(self):
        code = """from backend.gateway.image_jobs import ImageJobStore
from concurrent.futures import ThreadPoolExecutor
import sys
store=ImageJobStore(sys.argv[1])
def run(i):
    for j in range(40):
        with store._db() as db:
            db.execute("INSERT INTO worker_status VALUES(1,123,456) ON CONFLICT(singleton) DO UPDATE SET updated=updated+1")
        store.activity()
        store.listing()
with ThreadPoolExecutor(max_workers=10) as pool:
    list(pool.map(run, range(10)))
print("ok")
"""
        with tempfile.TemporaryDirectory() as directory:
            store = ImageJobStore(directory)
            children = [subprocess.Popen([sys.executable, "-c", code, directory],
                            cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                        for _ in range(2)]
            try:
                for child in children:
                    out, err = child.communicate(timeout=60)
                    self.assertEqual(child.returncode, 0, err)
                    self.assertIn("ok",out)
            finally:
                for child in children:
                    if child.poll() is None:
                        child.kill()
                        child.wait()
            with store._db() as db:
                self.assertEqual(db.execute("PRAGMA quick_check").fetchone()[0],"ok")
                self.assertEqual(db.execute("SELECT updated FROM worker_status").fetchone()[0],1255)

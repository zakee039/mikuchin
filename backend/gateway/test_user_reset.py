"""Reset tests only use temporary synthetic records and isolated ports."""
import contextlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock

from backend.gateway.user_reset import reset, pending_work
from backend.gateway.supervisor import NativeSupervisor
from backend.gateway.characters import CharacterStore
from backend.gateway.conversations import ConversationStore

class UserResetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "user"
        self.root.mkdir()
        self.runtime = Path(self.temp.name) / "runtime"
        self.runtime.mkdir()
        self.conv = ConversationStore(self.root)
        with self.conv._db() as db:
            db.execute("INSERT INTO conversations(id,title,created,updated,web_messages) VALUES(?,?,?,?,?)",
                       ("test", "personal", 1, 1, '[{"text":"personal"}]'))
            db.execute("INSERT INTO global_settings VALUES(?,?)", ("ui_language", '"ja-JP"'))
            db.execute("INSERT INTO global_settings VALUES(?,?)", ("sampling", '{"temperature":0.5}'))
        self.cards = CharacterStore(self.root / "character")
        with self.cards._db() as db:
            db.execute("INSERT INTO cards VALUES(?,?)", ("id", '{"name":"personal"}'))
            db.execute("INSERT INTO assignments VALUES(?,?)", ("test", "id"))
            db.execute("INSERT INTO workflow_sessions VALUES(?,?,?,?)", ("test", "id", "{}", 1))
            db.executemany("INSERT INTO options VALUES(?,?)", [
                ("user_name","personal"), ("user_description","personal"),
                ("default_role","id"), ("chat_image_settings",'{}'), ("chat_image_profile","my-api")
            ])
        self.files = [
            "character/private/reference.png", "images/generated-images/private.png",
            "images/gallery-thumbnails/private.png", "images/image-job-references/private.png",
            "images/async-remote/remote.json", "video/private.mp4",
            "kv-handoffs/private.bin", "logs/gateway.log", "launcher/supervisor.log",
            "recovery-backups/old.sqlite3", "miku-style/custom.png",
        ]
        self.configs = [
            "config/model.json", "images/config/native-local-images.json",
            "images/config/image-api-services.json", "video/service.json",
            "chat-api-services.json", "active-model-config.json",
            "launcher/native-cf-tunnel-token.dpapi", "launcher/ui-language.json",
        ]
        self.protected = ["reference/current", "reference/library/public.png",
                          "launcher/preferences.json", "launcher/api-key.dpapi"]
        for name in self.files + self.configs + self.protected:
            p = self.root / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"fixture")
        for name in ("native-chat-turns.sqlite3", "images/native-image-jobs.sqlite3", "video/video-jobs.sqlite3", "images/gallery-index.sqlite3"):
            p = self.root / name
            with contextlib.closing(sqlite3.connect(p)) as db:
                if "chat-turns" in name:
                    db.execute("CREATE TABLE turns(state,start_state)")
                    db.execute("INSERT INTO turns VALUES('text_done','done')")
                elif "native-image-jobs" in name:
                    db.execute("CREATE TABLE jobs(state)")
                    db.execute("INSERT INTO jobs VALUES('success')")
                elif "video-jobs" in name:
                    db.execute("CREATE TABLE jobs(status)")
                    db.execute("INSERT INTO jobs VALUES('completed')")
                else:
                    db.execute("CREATE TABLE images(id)")
                db.commit()
        backup = self.runtime / "v057-pre-upgrade-backup" / "sqlite" / "private.sqlite3"
        backup.parent.mkdir(parents=True)
        backup.write_bytes(b"fixture")
        self.binary = backup.parent.parent / "mikuchin-v0.5.6.exe"
        self.binary.write_bytes(b"fixture")

    def test_normal_clears_personal_data_preserves_preferences(self):
        reset(self.root, runtime=self.runtime)
        for name in self.files:
            self.assertFalse((self.root/name).exists(), name)
        for name in self.configs + self.protected:
            self.assertTrue((self.root/name).exists(), name)
        self.assertFalse((self.runtime/"v057-pre-upgrade-backup/sqlite").exists())
        self.assertTrue(self.binary.exists())
        with self.conv._db() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM conversations").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM global_settings").fetchone()[0], 2)
        with self.cards._db() as db:
            for table in ("cards","assignments","workflow_sessions"):
                self.assertEqual(db.execute("SELECT count(*) FROM "+table).fetchone()[0], 0)
            self.assertEqual(dict(db.execute("SELECT key,value FROM options")),
                             {"chat_image_settings":"{}", "chat_image_profile":"my-api"})
        self.assertFalse(json.loads((self.root/"data-reset.json").read_text())["full"])

    def test_full_removes_shared_databases_and_configs(self):
        reset(self.root, full=True, runtime=self.runtime)
        for name in self.files + self.configs + ["native-conversations.sqlite3","character/character_cards.sqlite3"]:
            self.assertFalse((self.root/name).exists(), name)
        for name in self.protected:
            self.assertTrue((self.root/name).exists(), name)
        self.assertTrue(self.binary.exists())
        self.assertTrue(json.loads((self.root/"data-reset.json").read_text())["full"])

    def test_poly18_backup_reset_preserves_launcher_and_respects_settings(self):
        backup = self.runtime / "polystrata-v0.2.20-poly.18/pre-deploy-backup"
        db = backup / "sqlite/video/video-jobs.sqlite3"
        config = backup / "user/config/model.json"
        exe = backup / "mikuchin-debug.exe"
        for path in (db, config, exe):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"fixture")
        reset(self.root, runtime=self.runtime)
        self.assertFalse(db.exists())
        self.assertTrue(config.exists())
        self.assertTrue(exe.exists())
        reset(self.root, full=True, runtime=self.runtime)
        self.assertFalse(config.exists())
        self.assertTrue(exe.exists())

    def test_pending_video_and_image_are_fail_closed(self):
        for name, column, value in (("video/video-jobs.sqlite3", "status", "polling"),
                                     ("images/native-image-jobs.sqlite3", "state", "running")):
            with contextlib.closing(sqlite3.connect(self.root/name)) as db:
                db.execute("UPDATE jobs SET "+column+"=?", (value,))
                db.commit()
                self.assertEqual(pending_work(self.root), name)
                with self.assertRaisesRegex(RuntimeError, "Pending tasks"):
                    reset(self.root)
                self.assertTrue((self.root/"video/private.mp4").exists())
                db.execute("UPDATE jobs SET "+column+"='failed'")
                db.commit()

    def test_real_mock_stack_cooperative_reset_and_restart(self):
        import http.client
        import os
        import socket
        import subprocess
        import sys
        import time
        def spare_port():
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                return sock.getsockname()[1]
        # Fresh mock database, no synthetic provider config or paid jobs.
        root = Path(self.temp.name) / "live"
        root.mkdir()
        conv = ConversationStore(root)
        with conv._db() as db:
            db.execute("INSERT INTO conversations(id,title,created,updated) VALUES(?,?,?,?)",
                       ("test", "private", 1, 1))
        token = "isolated-user-reset-token"
        env = dict(os.environ, MIKUCHIN_GATEWAY_API_KEY=token, PYTHONDONTWRITEBYTECODE="1")
        def start():
            upstream, gateway = spare_port(), spare_port()
            while upstream == gateway: gateway = spare_port()
            child = subprocess.Popen(
                [sys.executable, "-B", "-m", "backend.gateway.supervisor",
                 "--engine", "mock", "--data-dir", str(root), "--control-stdin",
                 "--gateway-port", str(gateway), "--upstream-port", str(upstream)],
                env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, text=True)
            def health():
                conn = http.client.HTTPConnection("127.0.0.1",gateway,timeout=1)
                try:
                    conn.request("GET","/health",headers={"Authorization":"Bearer "+token})
                    response=conn.getresponse()
                    return response.status,json.loads(response.read())
                finally: conn.close()
            deadline=time.monotonic()+30
            while time.monotonic()<deadline and child.poll() is None:
                try:
                    code, value = health()
                    status=json.loads((root/"supervisor-status.json").read_text())
                    if code==200 and value.get("status")=="ok" and status.get("phase")=="running":
                        return child,health,gateway
                except (OSError, ValueError, http.client.HTTPException):
                    pass
                time.sleep(.25)
            stop(child)
            self.fail("Mock stack did not become ready")
        def stop(child):
            if child.poll() is None:
                child.stdin.write("STOP\n")
                child.stdin.flush()
                child.wait(timeout=45)
            child.stdin.close()
        child,health,gateway=start()
        try:
            child.stdin.write("RESET_STOP\n")
            child.stdin.flush()
            child.wait(timeout=45)
            self.assertEqual(child.returncode,0)
            answer=json.loads((root/"reset-stop-result.json").read_text())
            self.assertTrue(answer["allowed"],answer)
            self.assertEqual(json.loads((root/"supervisor-status.json").read_text())["phase"],"stopped")
        finally:
            stop(child)
        reset(root)
        marker=json.loads((root/"data-reset.json").read_text())
        child,health,gateway=start()
        try:
            self.assertEqual(health()[1]["data_reset"],marker)
            conn=http.client.HTTPConnection("127.0.0.1",gateway,timeout=2)
            try:
                conn.request("POST","/v1/strata/sessions",body=b"{}",headers={
                    "Authorization":"Bearer "+token,"Sec-Fetch-Mode":"cors",
                    "Content-Type":"application/json"})
                response=conn.getresponse()
                self.assertEqual(response.status,409)
                response.read()
            finally:conn.close()
            with conv._db() as db:
                self.assertEqual(db.execute("SELECT count(*) FROM conversations").fetchone()[0],0)
        finally:
            stop(child)

    def test_reset_stop_drains_and_rechecks_before_stop(self):
        sup = NativeSupervisor(data_dir=self.root, api_key="test-reset-secret")
        sup.reset_stop.set()
        with mock.patch.object(sup, "_manual_eligibility", side_effect=[(True,""),(False,"worker-active")]), \
             mock.patch.object(sup,"_set_gateway_drain",return_value=True) as drain:
            sup._check_reset_stop()
            self.assertEqual(drain.call_args_list, [mock.call(True),mock.call(False)])
            self.assertFalse(sup.stop.is_set())
        sup.reset_stop.set()
        with mock.patch.object(sup,"_manual_eligibility",return_value=(True,"")), \
             mock.patch.object(sup,"_set_gateway_drain",return_value=True):
            sup._check_reset_stop()
            self.assertTrue(sup.stop.is_set())
            self.assertTrue(json.loads((self.root/"reset-stop-result.json").read_text())["allowed"])

if __name__ == "__main__":
    unittest.main()

"""Native image follow-up lifecycle: real context, idempotent and no billable retry."""
from __future__ import annotations
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from PIL import Image

from backend.gateway.chat_turn_service import TurnCoordinator
from backend.gateway.chat_turns import ChatTurnStore
from backend.gateway.image_tool_feedback import classify_error,redact_error

SESSION="a"*32
TURN="b"*32

class FakeJobs:
    def __init__(self,root):
        self.root=Path(root)/"images"
        self.root.mkdir(exist_ok=True)
        self.job={"id":"img-"+"c"*24,"state":"running","phase":"调用图像 API",
                  "result":{},"error":""}
        self.submissions=0
    def chat_lookup(self,session,turn):
        if session!=SESSION or turn!=TURN: return None
        return self.job

class ImageEventFollowupTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.store=ChatTurnStore(self.tmp.name)
        self.jobs=FakeJobs(self.tmp.name)
        self.c=object.__new__(TurnCoordinator)
        self.c.store=self.store
        self.c._lock=threading.Lock()
        self.c._conversation_decisions={}
        self.c.server=SimpleNamespace(image_jobs=self.jobs,
            conversations=SimpleNamespace(get=lambda sid:{
                "web_messages":[
                    {"role":"user","text":"把上一张初音未来的衣服调成淡蓝色"},
                    {"role":"assistant","text":"之前那张图片我看过"},
                    {"role":"user","text":"背景也用柔和的蓝色"}
                ] if sid==SESSION else []}))
        self.request={"model":"local-test-llm","messages":[
            {"role":"system","content":"你是温和的助手。"},
            {"role":"user","content":"把上一张初音未来的衣服调成淡蓝色"}]}
        self.store.create(SESSION,TURN,self.request)
        self.store.decision_tool(SESSION,TURN,{
            "name":"edit_image","tool_call_id":"call_miku",
            "arguments":{"instruction":"把初音未来衣服改成淡蓝色"}},
            {"prompt":"初音未来的淡蓝色衣服","strata_image_profile":"api-mock"},
            {"profile":"api-mock","online":True,"require_approval":False})
        self.store.transition(SESSION,TURN,"queued","running",job_id=self.jobs.job["id"])

    def tearDown(self):
        self.tmp.cleanup()

    def wait(self,predicate,seconds=3):
        end=time.time()+seconds
        while time.time()<end:
            row=self.store.get(SESSION,TURN)
            if predicate(row):return row
            time.sleep(0.02)
        self.fail("background followup did not finish")

    def test_started_from_conversation_not_fixed_template_and_once(self):
        calls=[]
        def answer(payload,timeout=240):
            calls.append(payload)
            return {"choices":[{"finish_reason":"stop","message":{
                "content":"好，我按刚才的初音未来画面把衣服调整为淡蓝色，完成后再告诉你。"}}]}
        with patch.object(self.c,"_official",side_effect=answer):
            self.c._start_announcement(SESSION,TURN)
            self.c._start_announcement(SESSION,TURN)
            row=self.wait(lambda r:r["start_state"]=="done")
        self.assertEqual(len(calls),1)
        self.assertIn("淡蓝色",row["start_text"])
        self.assertEqual(calls[0]["tool_choice"],"none")
        self.assertEqual(calls[0]["reasoning_effort"],"none")
        self.assertEqual(calls[0]["reasoning_budget_tokens"],0)
        self.assertIn("背景也用柔和的蓝色",str(calls[0]["messages"]))
        self.assertTrue(any(m.get("role")=="tool" for m in calls[0]["messages"]))
        self.assertEqual(self.store.public(SESSION,TURN,self.jobs)["start_text"],row["start_text"])

    def test_followup_does_not_reinject_native_status_prose(self):
        base="把上一张初音未来的衣服调成淡蓝色"
        statuses=["图片已生成，但视觉理解暂未完成。","哎呀，看来xx的生图任务又在排队了呢，xx别急。"]
        self.c.server.conversations=SimpleNamespace(get=lambda sid:{"web_messages":[
            {"role":"user","text":base},
            {"role":"assistant","text":statuses[0],"native_completion_of":"c"*32},
            {"role":"assistant","text":statuses[1],"tools":[{"native_turn_id":"d"*32,"name":"generate_image"}]},
            {"role":"assistant","text":"试试柔和的色调","native_tool_state":"text_done"},
            {"role":"user","text":"背景也用柔和的蓝色"}
        ]})
        context=self.c._session_context(SESSION,self.request)
        for status in statuses:self.assertNotIn(status,str(context))
        self.assertIn("试试柔和的色调",str(context))
        self.assertIn("背景也用柔和的蓝色",str(context))
        self._prepare_vision()
        response={"choices":[{"finish_reason":"stop","message":{"content":"完成了。"}}]}
        with patch.object(self.c,"_local_vision_available",return_value=True),patch.object(self.c,"_chat_complete",return_value=response) as model:
            self.c._vision(SESSION,TURN)
        payload=model.call_args.args[0]
        for status in statuses:self.assertNotIn(status,str(payload))
        self.assertIn("试试柔和的色调",str(payload))
        self.assertIn("背景也用柔和的蓝色",str(payload))

    def test_provider_moderation_failure_has_actual_evidence(self):
        calls=[]
        def answer(payload,timeout=240):
            calls.append(payload)
            return {"choices":[{"finish_reason":"stop","message":{"content":
                "API 报错了，服务明确返回 content_policy_violation（审核拦截）。"
                "可以调整为普通服饰设计的描述；需要我重新提交吗？"}}]}
        with patch.object(self.c,"_official",side_effect=answer):
            self.jobs.job.update({"state":"failed","phase":"任务失败",
                "error":"ImageProviderError: image API HTTP 400: content_policy_violation (nudity)"})
            self.c.reconcile(SESSION,TURN)
            done=self.wait(lambda r:r["state"]=="image_failed")
            self.c.reconcile(SESSION,TURN)
        self.assertEqual(len(calls),1)
        self.assertEqual(self.jobs.submissions,0)
        self.assertIn("content_policy_violation",done["error"])
        self.assertIn("审核拦截",done["text"])
        self.assertIn("moderation_block",str(calls[0]["messages"]))
        self.assertIn("背景也用柔和的蓝色",str(calls[0]["messages"]))
        self.assertEqual(calls[0]["tool_choice"],"none")
        self.assertEqual(calls[0]["reasoning_effort"],"none")
        self.assertEqual(self.store.public(SESSION,TURN,self.jobs)["state"],"image_failed")

    def test_timeout_unknown_must_not_guess_nudity(self):
        self.assertEqual(classify_error("image API HTTP 400: Bad Request")[0],
                         "unknown_provider_error")
        self.assertEqual(classify_error("HTTPSConnectionPool: Read timed out")[0],"timeout")
        self.assertEqual(classify_error("image API HTTP 429: quota exceeded")[0],"quota_error")
        self.assertEqual(classify_error("image API HTTP 401: invalid API key")[0],"auth_error")
        self.assertNotIn("sk-secretsecret123",redact_error(
            "image API HTTP 400: sk-secretsecret123 https://example.com/api?token=123"))
        self.assertIn("[private endpoint]",redact_error("https://example.com/api?token=123"))

    def test_failure_model_outage_has_one_natural_fallback(self):
        self.jobs.job.update({"state":"failed","error":"Connection reset by peer"})
        with patch.object(self.c,"_official",side_effect=TimeoutError("unreachable")) as model:
            self.c.reconcile(SESSION,TURN)
            done=self.wait(lambda r:r["state"]=="image_failed")
            self.c.reconcile(SESSION,TURN)
        self.assertEqual(model.call_count,1)
        self.assertIn("没有自动",done["text"])
        self.assertEqual(self.jobs.submissions,0)

    def _prepare_vision(self):
        self.c._active_visions={TURN}
        ident="d"*32
        target=self.jobs.root/"generated-images"
        target.mkdir()
        Image.new("RGB",(64,64),"red").save(target/(ident+".png"))
        self.jobs.job.update(state="succeeded",result={"image_file":ident+".png"})
        self.store.transition(SESSION,TURN,"running","vision_running")

    def test_local_text_only_completion_preserves_context_without_images(self):
        self._prepare_vision()
        response={"choices":[{"finish_reason":"stop","message":{"content":"画好了，但我无法直接查看成品，你看看。"}}]}
        with patch.object(self.c,"_local_vision_available",return_value=False),patch.object(self.c,"_chat_complete",return_value=response) as model:
            self.c._vision(SESSION,TURN)
        payload=model.call_args.args[0]
        self.assertEqual(self.store.get(SESSION,TURN)["state"],"vision_done")
        self.assertNotIn("image_url",str(payload))
        self.assertIn("No visual inspection",str(payload))
        self.assertIn("背景也用柔和的蓝色",str(payload))
        self.assertEqual(payload["tool_choice"],"none")
        self.assertEqual(payload["reasoning_effort"],"none")
        self.assertEqual(self.jobs.submissions,0)
        self.assertEqual(self.c._active_visions,set())
        history=[{"role":"user","content":[{"type":"text","text":"keep"},{"type":"image_url","image_url":{"url":"secret"}}]}]
        clean=self.c._text_only_messages(history)
        self.assertIn("keep",str(clean))
        self.assertNotIn("secret",str(clean))
        self.assertIn("secret",str(history))

    def test_local_visual_completion_attaches_real_image(self):
        self._prepare_vision()
        response={"choices":[{"finish_reason":"stop","message":{"content":"画好了。"}}]}
        with patch.object(self.c,"_local_vision_available",return_value=True),patch.object(self.c,"_chat_complete",return_value=response) as model:
            self.c._vision(SESSION,TURN)
        self.assertEqual(self.store.get(SESSION,TURN)["state"],"vision_done")
        self.assertIn("data:image/jpeg;base64,",str(model.call_args.args[0]))
        self.assertEqual(self.jobs.submissions,0)

    def test_local_unknown_vision_does_not_guess_or_retry(self):
        self._prepare_vision()
        with patch.object(self.c,"_local_vision_available",side_effect=ValueError("unknown")),patch.object(self.c,"_chat_complete") as model:
            self.c._vision(SESSION,TURN)
        model.assert_not_called()
        self.assertEqual(self.store.get(SESSION,TURN)["state"],"vision_failed")
        self.assertEqual(self.jobs.submissions,0)

    def test_live_vision_capability_requires_explicit_boolean(self):
        self.c.server.upstream_host="127.0.0.1"
        self.c.server.upstream_port=1234
        self.c.server.upstream_key="test"
        with patch("backend.gateway.chat_turn_service.http.client.HTTPConnection") as factory:
            conn=factory.return_value
            resp=conn.getresponse.return_value
            resp.status=200
            for flag in (True,False):
                resp.read.return_value=json.dumps({"images":flag}).encode()
                self.assertIs(self.c._local_vision_available(),flag)
            resp.read.return_value=b'{}'
            with self.assertRaises(ValueError): self.c._local_vision_available()
            self.assertTrue(conn.close.called)

    def test_restart_does_not_retry_uncertain_followup(self):
        self.store.begin_start_reply(SESSION,TURN)
        self.store.transition(SESSION,TURN,"running","failure_running",
                              error="图像 API 已经失败")
        restored=ChatTurnStore(self.tmp.name)
        row=restored.get(SESSION,TURN)
        self.assertEqual(row["start_state"],"failed")
        self.assertEqual(row["state"],"image_failed")
        self.assertIn("重启前中断",row["text"])
        self.assertFalse(restored.begin_start_reply(SESSION,TURN))

if __name__=="__main__": unittest.main()

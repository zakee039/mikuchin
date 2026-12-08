"""Offline integration tests for model-selected character reference images."""
import base64
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from PIL import Image

from backend.gateway.characters import CharacterStore
from backend.gateway.image_jobs import ImageJobStore
from backend.gateway.chat_turn_service import TurnCoordinator
from backend.gateway.chat_tool_dispatch import (
    InvalidToolCall, parse_decision, character_reference_context,
    character_reference_asset, character_reference_tools, TOOL_SCHEMAS,
)
from backend.gateway.test_chat_tool_calling import model_decision

class CharacterReferenceTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        self.cards=CharacterStore(root/"characters")
        self.jobs=ImageJobStore(root/"images")
        self.card=self.cards.save({"name":"Offline test character"})
        buf=io.BytesIO()
        Image.new("RGB",(64,96),(39,197,187)).save(buf,"PNG")
        self.cards.upload_reference(self.card["id"],base64.b64encode(buf.getvalue()).decode())
        self.session="a"*32
        self.cards.assign(self.session,self.card["id"])
        self.cards.set_global({"chat_image_profile":"api-test","default_role":"stateless"},
                              allowed_image_profiles={"api-test"})
        self.profile={"id":"api-test","name":"Offline","available":True,"family":"api",
                      "reference_mode":"multi","chat_confirm_each_call":True}
        from backend.gateway import image_providers,local_images
        for patcher in (patch.object(local_images,"catalog",return_value=([],None)),
                        patch.object(image_providers,"catalog",side_effect=lambda *args:[self.profile])):
            patcher.start();self.addCleanup(patcher.stop)
        self.coordinator=TurnCoordinator(SimpleNamespace(characters=self.cards,image_jobs=self.jobs),root)
        self.addCleanup(self.coordinator.close)

    def request(self,ident,session=None):
        return {"session_id":session or self.session,"turn_id":ident*32,"model":"offline",
                "messages":[{"role":"system","content":"Role prompt"},{"role":"user","content":"Draw a selfie"}]}

    def decision(self,use=True,name="generate_image"):
        arg="prompt" if name=="generate_image" else "instruction"
        return model_decision(name,{arg:"A portrait","use_character_reference":use})

    def test_model_decision_and_persisted_request(self):
        for n,use in (("1",True),("2",False)):
            with patch.object(self.coordinator,"_official",return_value=self.decision(use)) as call:
                result=self.coordinator.submit(self.request(n))
            self.assertEqual(result["state"],"awaiting_approval")
            payload=call.call_args.args[0]
            self.assertNotIn("_character_reference",payload)
            self.assertIn("use_character_reference=true",payload["messages"][0]["content"])
            self.assertIn("use_character_reference",payload["tools"][0]["function"]["parameters"]["properties"])
            self.assertNotIn("data:image",json.dumps(payload))
            row=self.coordinator.store.get(self.session,n*32)
            req=json.loads(row["image_request_json"])
            refs=req.get("strata_reference_assets",[])
            self.assertEqual(len(refs),int(use))
            if use:
                self.assertEqual(base64.b64decode(refs[0]["data_url"].split(",",1)[1]),
                                 self.cards.image_file(self.card["id"]).read_bytes())
                # Existing image job preparation stores a durable reference asset.
                prepared=self.jobs._prepare(req)
                asset=prepared["strata_reference_assets"][0]
                self.assertTrue(self.jobs.reference_bytes(asset["id"]))

    def test_unassigned_and_unsupported_do_not_advertise(self):
        for session,mode in (("b"*32,"multi"),(self.session,"none")):
            self.profile["reference_mode"]=mode
            with patch.object(self.coordinator,"_official",return_value=self.decision()) as call:
                result=self.coordinator.submit(self.request("3" if session!=self.session else "4",session))
            self.assertEqual(result["state"],"tool_rejected")
            self.assertNotIn("use_character_reference",json.dumps(call.call_args.args[0]["tools"]))
            self.assertNotIn("appearance reference image",json.dumps(call.call_args.args[0]["messages"]))

    def test_single_reference_edit_preserves_previous_slot(self):
        self.profile["reference_mode"]="single"
        context=character_reference_context(self.cards,self.jobs,self.session)
        schemas=character_reference_tools(context)
        self.assertIn("use_character_reference",schemas[0]["function"]["parameters"]["properties"])
        self.assertNotIn("use_character_reference",schemas[1]["function"]["parameters"]["properties"])
        self.assertNotIn("use_character_reference",TOOL_SCHEMAS[0]["function"]["parameters"]["properties"])
        with self.assertRaises(InvalidToolCall):
            character_reference_asset(self.cards,self.jobs,self.session,parse_decision(self.decision(name="edit_image")),context)

    def test_multi_edit_freezes_reference_and_rejects_changed_assignment(self):
        context=character_reference_context(self.cards,self.jobs,self.session)
        decision=parse_decision(self.decision(name="edit_image"))
        self.assertTrue(character_reference_asset(self.cards,self.jobs,self.session,decision,context))
        self.cards.assign(self.session,"stateless")
        with self.assertRaises(InvalidToolCall):
            character_reference_asset(self.cards,self.jobs,self.session,decision,context)

    def test_strict_boolean_and_no_arbitrary_card_id(self):
        for args in ({"prompt":"cat","use_character_reference":"true"},
                     {"prompt":"cat","use_character_reference":1},
                     {"prompt":"cat","use_character_reference":None},
                     {"prompt":"cat","character_id":self.card["id"]}):
            with self.assertRaises(InvalidToolCall):
                parse_decision(model_decision("generate_image",args))
        self.assertEqual(parse_decision(model_decision("generate_image"))["arguments"],{"prompt":"a cat"})

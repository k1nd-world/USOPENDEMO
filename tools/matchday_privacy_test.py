"""Matchday privacy with fictional ordinary text and deterministic test decisions."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'assets'/'server'))
sys.path.insert(0,str(ROOT/'tools'))
from evidence_store import EvidenceStore
from live_audience_arena import LiveAudienceArena, ARENA_ID, ARENA_CODE, REMOVED_REACTION_SENTINEL
from server_contract_test import Client


class FictionalSafety:
    def inspect(self,text,context):
        outcome = next((value for marker,value in (('review fixture','review'),('warning fixture','warning'),('block fixture','block')) if marker in text),'clean')
        return {'decision':{'outcome':outcome,'category':'fictional_'+outcome,'reason':'Fictional moderation fixture.','action':'allow' if outcome=='clean' else 'withhold'},
                'reasoning':{'speechAct':'sporting comment','target':{'class':'sport'},'contextRisk':{'band':'low'}}}


class MatchdayPrivacyTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        env = patch.dict(os.environ,{'K1ND_DATA_DIR':self.temp.name}); env.start(); self.addCleanup(env.stop)
        self.arena = LiveAudienceArena(EvidenceStore(ROOT),FictionalSafety())
        self.sender = self.arena.join({'displayName':'Fictional Sender','roomCode':ARENA_CODE})['session']
        self.reader = self.arena.join({'displayName':'Fictional Reader','roomCode':ARENA_CODE})['session']

    def record(self,session,text):
        with self.arena.lock,self.arena.connect() as db:
            state = dict(db.execute('SELECT * FROM arena_state WHERE arena_id=?',(ARENA_ID,)).fetchone())
            row = self.arena._record(db,ARENA_ID,session['participantId'],session['displayName'],text,'fan_message',state)
            revision = self.arena._bump(db,ARENA_ID,'message_decision',session['displayName'],'Fictional decision recorded')
        self.arena._notify(revision)
        return row

    def snapshot(self,session): return self.arena.summary('fan',session['participantId'],ARENA_ID)

    def test_non_delivered_rows_are_visible_only_to_sender_and_presenter(self):
        private = [self.record(self.sender,'A fictional '+kind+' fixture about the match.') for kind in ('review','warning','block')]
        delivered = self.record(self.reader,'A composed sporting point from the reader.')
        own,other = self.snapshot(self.sender),self.snapshot(self.reader)
        private_ids = {row['messageId'] for row in private}
        self.assertTrue(private_ids <= {row['messageId'] for row in own['roomStream']})
        self.assertTrue(private_ids <= {row['messageId'] for row in own['ownActivity']})
        self.assertEqual([row['messageId'] for row in other['roomStream']],[delivered['messageId']])
        self.assertNotIn('Fictional Sender',json.dumps(other))
        for row in private: self.assertNotIn(row['messageId'],json.dumps(other))
        self.assertEqual(own['counters'],other['counters'])
        staff = self.arena.summary('presenter',arena_id=ARENA_ID)
        self.assertTrue(private_ids <= {row['messageId'] for row in staff['messageLedger']})
        self.assertIn('Fictional Sender',json.dumps(staff['timeline']))
        athlete = self.arena.summary('athlete',arena_id=ARENA_ID)
        self.assertEqual([row['messageId'] for row in athlete['athleteInbox']],[delivered['messageId']])
        self.assertNotIn('Fictional Sender',json.dumps(athlete))

    def test_filter_precedes_stream_window_without_renumbering_or_public_placeholders(self):
        first = self.record(self.reader,'A first fictional delivered sporting point.')
        self.record(self.sender,'A fictional review fixture between public messages.')
        second = self.record(self.reader,'A second fictional delivered sporting point.')
        for number in range(24): self.record(self.sender,f'A fictional review fixture number {number}.')
        other = self.snapshot(self.reader)
        self.assertEqual([row['messageId'] for row in other['roomStream']],[first['messageId'],second['messageId']])
        self.assertEqual([row['sequence'] for row in other['roomStream']],[1,3])
        self.assertEqual(len(self.snapshot(self.sender)['roomStream']),18)
        self.assertEqual(len(self.snapshot(self.sender)['ownActivity']),8)
        self.assertNotIn('withheld',json.dumps(other['roomStream']))
        self.assertEqual(other['counters']['received'],27)
        self.assertEqual(other['counters']['withheld'],25)

    def test_guest_preview_and_unidentified_fan_summary_contain_no_private_disposition(self):
        row = self.record(self.sender,'A fictional block fixture for sender-only feedback.')
        preview = self.arena.public_preview()
        self.assertNotIn('Fictional Sender',json.dumps(preview))
        self.assertNotIn(row['messageId'],json.dumps(preview))
        unknown = self.arena.summary('fan',arena_id=ARENA_ID)
        self.assertEqual(unknown['roomStream'],[]); self.assertEqual(unknown['ownActivity'],[])
        self.assertIsNone(unknown['participant'])

    def test_removed_reactions_stay_absent_and_global_revision_advances_for_private_updates(self):
        before = self.snapshot(self.reader)
        row = self.record(self.sender,'A fictional warning fixture for private revision.')
        after = self.snapshot(self.reader)
        self.assertGreater(after['revision'],before['revision'])
        self.assertEqual(after['roomStream'],before['roomStream'])
        self.assertEqual(self.arena.wait_for_revision(before['revision'],timeout=0),after['revision'])
        self.assertEqual(self.snapshot(self.sender)['revision'],after['revision'])
        with self.arena.connect() as db: db.execute('UPDATE arena_messages SET safe_preview=? WHERE message_id=?',(REMOVED_REACTION_SENTINEL,row['messageId']))
        self.assertEqual(self.snapshot(self.sender)['roomStream'],[])
        self.assertEqual(self.snapshot(self.sender)['ownActivity'],[])

    def test_submission_response_keeps_own_feedback_without_broadcasting_it(self):
        result = self.arena.submit(self.sender,{'text':'A fictional review fixture for my reaction.'})
        self.assertEqual(result['fanDecision']['outcome'],'review')
        identifier = result['fanDecision']['messageId']
        self.assertIn(identifier,[row['messageId'] for row in result['arena']['ownActivity']])
        self.assertNotIn(identifier,json.dumps(self.snapshot(self.reader)))


class MatchdayPrivacyHttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(); cls.addClassCleanup(cls.temp.cleanup)
        env = patch.dict(os.environ,{'K1ND_DATA_DIR':cls.temp.name,'K1ND_SECURE_COOKIES':'0','K1ND_MODERATOR_PASSWORD':'fictional moderator fixture password'})
        env.start(); cls.addClassCleanup(env.stop)
        spec = importlib.util.spec_from_file_location('fictional_matchday_privacy_server',ROOT/'serve.py')
        cls.server = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.server)
        cls.server.AUDIENCE_ARENA.safety = FictionalSafety()
        class QuietHandler(cls.server.SPAHandler):
            def log_message(self,*args): pass
        http = cls.server.ThreadingHTTPServer(('127.0.0.1',0),QuietHandler)
        cls.base = 'http://127.0.0.1:'+str(http.server_port)
        thread = threading.Thread(target=http.serve_forever,daemon=True); thread.start()
        cls.addClassCleanup(http.server_close); cls.addClassCleanup(thread.join); cls.addClassCleanup(http.shutdown)

    def first_event(self,client):
        response = client.opener.open(self.base+'/api/audience-arena/events?view=fan&since=0',timeout=5)
        try:
            for _ in range(12):
                line = response.readline().decode('utf-8').strip()
                if line.startswith('data: '): return json.loads(line[6:])['arena']
            self.fail('No initial fictional Matchday SSE snapshot was received')
        finally: response.close()

    def test_http_and_sse_keep_private_reactions_from_other_attendees_and_guests(self):
        sender,reader,guest,staff = (Client(self.base) for _ in range(4))
        self.assertEqual(sender.arena_join('Fictional Sender')[0],201)
        self.assertEqual(reader.arena_join('Fictional Reader')[0],201)
        self.assertEqual(staff.login('u_admin','fictional moderator fixture password')[0],200)
        status,result = sender.call('/api/audience-arena/message',{'text':'A fictional review fixture for my private reaction.'},arena=True)
        self.assertEqual(status,201); self.assertEqual(result['fanDecision']['outcome'],'review')
        identifier = result['fanDecision']['messageId']
        self.assertIn(identifier,json.dumps(sender.call('/api/audience-arena/summary?view=fan')[1]))
        other = reader.call('/api/audience-arena/summary?view=fan')[1]
        self.assertNotIn(identifier,json.dumps(other)); self.assertNotIn('Fictional Sender',json.dumps(other))
        self.assertNotIn(identifier,json.dumps(guest.call('/api/audience-arena/public')[1]))
        self.assertEqual(guest.call('/api/audience-arena/summary?view=fan')[0],401)
        self.assertEqual(guest.call('/api/audience-arena/summary?view=presenter')[0],401)
        self.assertEqual(reader.call('/api/audience-arena/summary?view=presenter')[0],401)
        presenter = staff.call('/api/audience-arena/summary?view=presenter')[1]
        self.assertIn(identifier,json.dumps(presenter['arena']['messageLedger']))
        own_event,other_event = self.first_event(sender),self.first_event(reader)
        self.assertIn(identifier,json.dumps(own_event)); self.assertNotIn(identifier,json.dumps(other_event))
        self.assertEqual(own_event['revision'],other_event['revision'])
        self.assertEqual(own_event['counters'],other_event['counters'])


if __name__ == '__main__': unittest.main()

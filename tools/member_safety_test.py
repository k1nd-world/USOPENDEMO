"""Member-owned safety history and staff queues, disposable loopback only."""
from concurrent.futures import ThreadPoolExecutor
import json
import unittest
import uuid

import appeal_retry_test
from server_contract_test import Client, enforcement


class MemberSafetyTest(unittest.TestCase):
    setUpClass = classmethod(appeal_retry_test.AppealRetryTest.setUpClass.__func__)
    client = appeal_retry_test.AppealRetryTest.client
    fixture = appeal_retry_test.AppealRetryTest.fixture
    saved = appeal_retry_test.AppealRetryTest.saved

    def submit(self, owner):
        payload = self.fixture(owner)
        status, result = owner.call('/api/appeals', payload)
        self.assertEqual(status, 201, result)
        return payload

    def test_appeal_history_is_private_durable_and_eligible_receipt_only(self):
        owner, other = self.client('u_trusted'), self.client('u_adult')
        payload = self.submit(owner)
        status, history = self.client('u_trusted').call('/api/appeals/history')
        self.assertEqual(status, 200)
        item = next(item for item in history['appeals'] if item['id'] == payload['appealId'])
        self.assertEqual(item['statement'], payload['statement'])
        self.assertEqual(item['durableStatus'], 'stored')
        decision = next(item for item in history['decisions'] if item['receiptId'] == payload['receiptId'])
        self.assertNotIn('originalText', decision)
        self.assertNotIn('text_preview', json.dumps(history))
        self.assertNotIn('You are an idiot', json.dumps(history))
        self.assertNotIn('ap1', [item['id'] for item in history['appeals']])
        self.assertEqual(Client(self.base).call('/api/appeals/history')[0], 401)
        self.assertNotIn(payload['appealId'], json.dumps(other.call('/api/appeals/history?userId=u_trusted')[1]))
        self.assertEqual(other.call('/api/appeals', {**payload, 'appealId':'ap_'+uuid.uuid4().hex})[0], 403)
        self.assertEqual(owner.call('/api/appeals', {**payload,'appealId':'ap_'+uuid.uuid4().hex,'receiptId':None})[0], 403)
        status, clean = owner.call('/api/moderation/enforce', enforcement('A composed sporting performance.'))
        self.assertEqual(status, 200)
        self.assertEqual(owner.call('/api/appeals', {**payload,'appealId':'ap_'+uuid.uuid4().hex,'receiptId':clean['receiptId']})[0], 400)

    def test_staff_appeal_queue_and_safe_final_reason_return_to_owner(self):
        owner, admin = self.client('u_trusted'), self.client('u_admin')
        payload = self.submit(owner)
        self.assertEqual(owner.call('/api/appeals/review')[0], 403)
        queue = admin.call('/api/appeals/review')[1]['appeals']
        self.assertNotIn('ap1', [item['id'] for item in queue])
        self.assertIn(payload['appealId'], [item['id'] for item in queue])
        verdict = {'appealId':payload['appealId'],'decision':'overturned','notes':'The sporting context was missed. The original decision has been changed.','moderatorId':'u_trusted'}
        self.assertEqual(admin.call('/api/appeals/adjudicate',verdict,csrf=False)[0],403)
        self.assertEqual(owner.call('/api/appeals/adjudicate',verdict)[0],403)
        self.assertEqual(admin.call('/api/appeals/adjudicate',{**verdict,'notes':'You are an idiot.'})[0],400)
        self.assertEqual(admin.call('/api/appeals/adjudicate',verdict)[0],200)
        again = admin.call('/api/appeals/adjudicate',verdict)
        self.assertEqual(again[0],200)
        self.assertTrue(again[1]['idempotent'])
        self.assertEqual(admin.call('/api/appeals/adjudicate',{**verdict,'decision':'upheld'})[0],400)
        restored = next(item for item in self.client('u_trusted').call('/api/appeals/history')[1]['appeals'] if item['id']==payload['appealId'])
        self.assertEqual((restored['status'],restored['reason']),('overturned',verdict['notes']))
        self.assertEqual(self.saved(payload['appealId'])['resolved_by'],'u_admin')
        self.assertNotIn(payload['appealId'],[item['id'] for item in admin.call('/api/appeals/review')[1]['appeals']])
        with self.server.PLATFORM.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM adjudications WHERE appeal_id=?',(payload['appealId'],)).fetchone()[0],1)

    def test_appeal_duplicate_receipt_and_lost_response_do_not_make_new_case(self):
        owner = self.client('u_trusted')
        payload = self.submit(owner)
        self.assertEqual(owner.call('/api/appeals',payload)[1]['idempotent'],True)
        self.assertEqual(owner.call('/api/appeals',{**payload,'appealId':'ap_'+uuid.uuid4().hex})[0],400)
        self.assertEqual(owner.call('/api/appeals',{**payload,'statement':'A changed private statement cannot replace this appeal.'})[0],400)
        # A private quotation is never subject to the public emoji restriction.
        other = self.fixture(owner)
        other['statement'] = 'Please reconsider the private quoted monkey symbol 🐒 in context.'
        self.assertEqual(owner.call('/api/appeals',other)[0],201)

    def test_report_owner_isolation_account_bootstrap_and_canonical_duplicate(self):
        owner, other = self.client('u_trusted'), self.client('u_adult')
        target = {'targetType':'post','targetId':'p1','reason':'Personal abuse','reporterId':'u_admin','text':'Forged report original'}
        status, result = owner.call('/api/reports',target)
        self.assertIn(status,(200,201))
        report = result['report']
        self.assertEqual((report['reporterId'],report['source']),('u_trusted','server'))
        again = owner.call('/api/reports',{**target,'reason':'Spam or off-topic'})
        self.assertEqual(again[0],200)
        self.assertTrue(again[1]['alreadyReported'])
        self.assertEqual(again[1]['report']['reason'],report['reason'])
        own = self.client('u_trusted').call('/api/reports')[1]['reports']
        self.assertIn(report['id'],[item['id'] for item in own])
        self.assertNotIn(report['id'],json.dumps(other.call('/api/reports?reporterId=u_trusted')[1]))
        bootstrap = self.client('u_trusted').call('/api/platform/bootstrap')[1]
        self.assertIn(report['id'],[item['id'] for item in bootstrap['myReports']])
        self.assertEqual(Client(self.base).call('/api/platform/bootstrap')[1]['myReports'],[])
        self.assertEqual(Client(self.base).call('/api/reports')[0],401)
        self.assertEqual(owner.call('/api/reports',{**target,'targetId':'does-not-exist'})[0],400)
        self.assertEqual(owner.call('/api/reports',{**target,'reason':'arbitrary reason'})[0],400)
        self.assertEqual(owner.call('/api/reports',target,csrf=False)[0],403)

    def test_staff_report_review_returns_safe_outcome_but_never_changes_content(self):
        owner, admin = self.client('u_fan'), self.client('u_admin')
        comments = owner.call('/api/platform/bootstrap')[1]['comments']
        target = {'targetType':'comment','targetId':comments[0]['id'],'reason':'Threat or safety concern'}
        status, result = owner.call('/api/reports',target)
        self.assertIn(status,(200,201))
        identifier = result['report']['id']
        self.assertEqual(owner.call('/api/reports/review')[0],403)
        queue = admin.call('/api/reports/review')[1]['reports']
        item = next(item for item in queue if item['id']==identifier)
        self.assertIn('&reply=',item['url'])
        self.assertNotIn('r1',[item['id'] for item in queue])
        verdict = {'reportId':identifier,'status':'dismissed','reason':'The reviewed sporting comment does not breach the community rules.'}
        self.assertEqual(owner.call('/api/reports/resolve',verdict)[0],403)
        self.assertEqual(admin.call('/api/reports/resolve',verdict,csrf=False)[0],403)
        self.assertEqual(admin.call('/api/reports/resolve',{**verdict,'reason':'You are an idiot.'})[0],400)
        self.assertEqual(admin.call('/api/reports/resolve',verdict)[0],200)
        self.assertTrue(admin.call('/api/reports/resolve',verdict)[1]['idempotent'])
        self.assertEqual(admin.call('/api/reports/resolve',{**verdict,'status':'reviewed'})[0],400)
        report = next(item for item in self.client('u_fan').call('/api/reports')[1]['reports'] if item['id']==identifier)
        self.assertEqual((report['status'],report['resolutionReason']),('dismissed',verdict['reason']))
        self.assertNotIn('content',report)
        self.assertIn(target['targetId'],[item['id'] for item in owner.call('/api/platform/bootstrap')[1]['comments']])

    def test_report_concurrent_duplicate_has_one_owner_target_record(self):
        user = self.server.PLATFORM.get_user('u_admin')
        cls = self.server.MEMBER_SAFETY.__class__
        other_evidence = self.server.EVIDENCE.__class__(appeal_retry_test.ROOT)
        other_platform = self.server.PLATFORM.__class__(appeal_retry_test.ROOT,other_evidence)
        stores = [self.server.MEMBER_SAFETY,cls(other_platform,other_evidence)]
        payload = {'targetType':'post','targetId':'p2','reason':'Spam or off-topic'}
        with ThreadPoolExecutor(max_workers=6) as pool:
            rows = list(pool.map(lambda i: stores[i%2].submit_report(user,payload),range(6)))
        self.assertEqual(len({row['report']['id'] for row in rows}),1)
        self.assertEqual(sum(not row['alreadyReported'] for row in rows),1)

    def test_legacy_server_appeal_retained_without_exposing_unvalidated_notes(self):
        owner, admin = self.client('u_trusted'), self.client('u_admin')
        identifier = 'ap_legacy_'+uuid.uuid4().hex
        payload = {'appealId':identifier,'userId':'u_trusted','receiptId':None,'localEventId':'legacy-local','statement':'An existing historical server appeal needs its final history preserved.'}
        self.server.EVIDENCE.record_appeal(payload)
        # Existing server IDs replay; new receipt-less browser rows cannot create cases.
        self.assertEqual(owner.call('/api/appeals',payload)[0],200)
        self.server.EVIDENCE.record_adjudication({'appealId':identifier,'moderatorId':'u_admin','decision':'upheld','notes':'Legacy internal diagnostics not intended for a member.'})
        item = next(item for item in owner.call('/api/appeals/history')[1]['appeals'] if item['id']==identifier)
        self.assertNotIn('Legacy internal diagnostics',json.dumps(item))
        self.assertIn('before author-facing reasons',item['reason'])


if __name__ == '__main__': unittest.main()

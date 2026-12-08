"""Owner-assisted recovery using fictional accounts and isolated SQLite/HTTP only."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'assets'/'server'))
sys.path.insert(0,str(ROOT/'tools'))
from account_recovery import AccountRecovery, RecoveryRateLimited, PUBLIC_FAILURE
from evidence_store import EvidenceStore
from owner_access import OwnerAccess, OWNER_PASSWORD_ROUNDS
from personal_profile_test import signup_jpeg
from platform_store import PlatformStore
from server_contract_test import Client

OLD = 'fictional initial personal password'
NEW = 'fictional replacement personal password'
STAFF = 'fictional moderator recovery password'
OWNER = 'fictional separate owner password'
CLEAN = lambda text: {'outcome':'clean'}


def personal(store,handle):
    code = store.issue_profile_invitation({'id':'u_admin','role':'admin'},{'accountType':'publisher'})['code']
    return store.create_personal_profile(code,handle,OLD,{'displayName':'Fictional '+handle},CLEAN,
                                         avatar_jpeg=signup_jpeg())


def moderator_session(store):
    with store.connect() as db: raw = store._new_session(db,store.get_user('u_admin'))
    return store.session(raw['token'])


class AccountRecoveryStoreTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        env = patch.dict(os.environ,{'K1ND_DATA_DIR':self.temp.name,'K1ND_SECURE_COOKIES':'0'})
        env.start(); self.addCleanup(env.stop)
        self.evidence = EvidenceStore(ROOT); self.store = PlatformStore(ROOT,self.evidence)
        self.owner = personal(self.store,'fictionalowner'); self.target = personal(self.store,'fictionaltarget')
        self.hq = personal(self.store,'fictionalhq')
        self.owner_session = self.store.session(self.owner['token'])
        self.staff = moderator_session(self.store)
        self.owner_config = {'K1ND_OWNER_PROFILE_ID':self.owner['user']['id'],'K1ND_MODERATOR_PASSWORD':STAFF}
        self.access = OwnerAccess(self.store,self.owner_config)
        self.recovery = AccountRecovery(self.store,self.access)

    def issue(self,target=None,actor=None):
        return self.recovery.issue(actor or self.staff,{'handle':(target or self.target)['user']['handle'],'verified':True},'fictional-issuer')

    def reset(self,issued,handle=None,password=NEW,address='fictional-reset'):
        return self.recovery.reset({'handle':handle or issued['recovery']['handle'],'code':issued['code'],'newPassword':password},address)

    def verifier(self,user_id=None):
        with self.store.connect() as db:
            return tuple(db.execute('SELECT pin_salt,pin_hash,profile_json FROM platform_users WHERE user_id=?',(user_id or self.target['user']['id'],)).fetchone())

    def test_reset_preserves_exact_profile_and_access_but_revokes_all_sessions_without_signing_in(self):
        self.access.unlock(self.owner_session,STAFF)
        issued = self.issue(actor=self.owner_session)
        self.assertRegex(issued['code'],r'^[A-Za-z0-9_-]{43}$')
        lifetime = datetime.fromisoformat(issued['recovery']['expiresAt'])-datetime.fromisoformat(issued['recovery']['createdAt'])
        self.assertEqual(lifetime,timedelta(minutes=20))
        other = self.store.authenticate(self.target['user']['id'],OLD)
        before = self.verifier()
        with self.store.connect() as db:
            session_count = db.execute('SELECT COUNT(*) FROM auth_sessions').fetchone()[0]
            saved = dict(db.execute('SELECT * FROM account_recovery_codes').fetchone())
            self.assertEqual(saved['issued_by'],self.owner['user']['id'])
            self.assertNotIn(issued['code'],json.dumps(saved)); self.assertNotIn(OLD,json.dumps(saved))
        result = self.reset(issued)
        self.assertEqual(result,{'passwordReset':True,'signInRequired':True})
        self.assertEqual(self.verifier()[2],before[2]); self.assertNotEqual(self.verifier()[:2],before[:2])
        self.assertIsNone(self.store.session(self.target['token'])); self.assertIsNone(self.store.session(other['token']))
        self.assertIsNotNone(self.store.session(self.hq['token']))
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM auth_sessions').fetchone()[0],session_count)
            self.assertIsNotNone(db.execute('SELECT used_at FROM account_recovery_codes').fetchone()[0])
        with self.assertRaises(PermissionError): self.store.authenticate(self.target['user']['id'],OLD)
        self.assertEqual(self.store.authenticate(self.target['user']['id'],NEW)['user']['id'],self.target['user']['id'])

    def test_owner_recovery_requires_actual_moderator_and_revokes_owner_grants(self):
        self.access.unlock(self.owner_session,STAFF)
        projected = {**self.owner_session,'user':{**self.owner_session['user'],'role':'admin'}}
        with self.assertRaises(PermissionError): self.issue(self.owner,self.owner_session)
        with self.assertRaises(PermissionError): self.issue(self.owner,projected)
        issued = self.issue(self.owner,self.staff)
        self.reset(issued)
        self.assertIsNone(self.store.session(self.owner['token']))
        self.assertFalse(self.access.status(self.owner_session)['unlocked'])
        with self.store.connect() as db:
            self.assertIsNotNone(db.execute('SELECT revoked_at FROM owner_staff_grants WHERE user_id=?',(self.owner['user']['id'],)).fetchone()[0])

    def test_wrong_missing_expired_used_and_inactive_codes_share_public_failure(self):
        issued = self.issue(); base = {'handle':issued['recovery']['handle'],'code':issued['code'],'newPassword':NEW}
        failures = []
        for index,change in enumerate(({'handle':'noexistingprofile'},{'handle':self.hq['user']['handle']},{'code':'a'*43},{'code':'bad'},{'code':None})):
            with self.assertRaises(ValueError) as caught: self.recovery.reset({**base,**change},f'fictional-{index}')
            failures.append(str(caught.exception))
        with self.store.connect() as db: db.execute('UPDATE account_recovery_codes SET expires_at=?',('2000-01-01T00:00:00+00:00',))
        with self.assertRaises(ValueError) as caught: self.reset(issued,address='fictional-expired')
        failures.append(str(caught.exception))
        with self.store.connect() as db:
            db.execute('UPDATE account_recovery_codes SET expires_at=?',((datetime.now(timezone.utc)+timedelta(minutes=1)).isoformat(),))
            db.execute('UPDATE platform_users SET active=0 WHERE user_id=?',(self.target['user']['id'],))
        with self.assertRaises(ValueError) as caught: self.reset(issued,address='fictional-inactive')
        failures.append(str(caught.exception))
        with self.store.connect() as db: db.execute('UPDATE platform_users SET active=1 WHERE user_id=?',(self.target['user']['id'],))
        self.reset(issued,address='fictional-success')
        with self.assertRaises(ValueError) as caught: self.reset(issued,address='fictional-used')
        failures.append(str(caught.exception))
        self.assertEqual(set(failures),{PUBLIC_FAILURE})

    def test_reissue_and_authenticated_password_change_invalidate_previous_code(self):
        original,latest = self.issue(),self.issue()
        with self.assertRaisesRegex(ValueError,'Check the handle and code'): self.reset(original)
        target_session = self.store.session(self.target['token'])
        self.store.change_personal_password(target_session,OLD,'fictional independently changed password')
        with self.assertRaises(ValueError): self.reset(latest)
        replacement = self.issue()
        self.assertTrue(self.reset(replacement)['passwordReset'])

    def test_missing_verification_nonpersonal_and_stale_issuer_cannot_issue(self):
        with self.assertRaises(ValueError): self.recovery.issue(self.staff,{'handle':'fictionaltarget','verified':False})
        with self.assertRaises(ValueError): self.recovery.issue(self.staff,{'handle':'fictionaltarget','verified':1})
        with self.assertRaises(ValueError): self.recovery.issue(self.staff,{'handle':'jordanblake','verified':True})
        with self.assertRaises(PermissionError): self.issue(actor=self.owner_session)
        self.access.unlock(self.owner_session,STAFF); self.access.lock(self.owner_session)
        with self.assertRaises(PermissionError): self.issue(actor=self.owner_session)
        with self.store.connect() as db: db.execute('UPDATE auth_sessions SET revoked_at=? WHERE token_hash=?',(datetime.now(timezone.utc).isoformat(),self.staff['tokenHash']))
        with self.assertRaises(PermissionError): self.issue(actor=self.staff)
        with self.store.connect() as db: self.assertEqual(db.execute('SELECT COUNT(*) FROM account_recovery_codes').fetchone()[0],0)

    def test_single_use_is_atomic_across_independent_stores(self):
        issued = self.issue()
        alternate_store = PlatformStore(ROOT,EvidenceStore(ROOT))
        alternate = AccountRecovery(alternate_store,OwnerAccess(alternate_store,self.owner_config))
        def reset(index):
            try: return index,(self.recovery if index%2 else alternate).reset({'handle':'fictionaltarget','code':issued['code'],'newPassword':NEW+str(index)},'fictional-concurrent')
            except ValueError: return index,None
        with ThreadPoolExecutor(max_workers=6) as pool: results = list(pool.map(reset,range(6)))
        winners = [index for index,result in results if result]
        self.assertEqual(len(winners),1)
        self.assertIsNotNone(self.store.authenticate(self.target['user']['id'],NEW+str(winners[0])))

    def test_quota_and_public_rate_limits_are_persisted_and_scoped(self):
        for _ in range(3): issued = self.issue()
        with self.assertRaises(RecoveryRateLimited): self.issue()
        wrong = {'handle':'fictionaltarget','code':'b'*43,'newPassword':NEW}
        for _ in range(8):
            with self.assertRaises(ValueError): self.recovery.reset(wrong,'fictional-retry')
        with self.assertRaises(RecoveryRateLimited): self.reset(issued,address='fictional-retry')
        unknown = {**wrong,'handle':'notarealprofile'}
        for _ in range(8):
            with self.assertRaises(ValueError): self.recovery.reset(unknown,'fictional-unknown')
        with self.assertRaises(RecoveryRateLimited): self.recovery.reset(unknown,'fictional-unknown')
        with self.store.connect() as db:
            rows = [dict(row) for row in db.execute('SELECT * FROM auth_failures')]
            self.assertNotIn(issued['code'],json.dumps(rows)); self.assertNotIn(NEW,json.dumps(rows))
        self.assertTrue(self.reset(issued,address='fictional-other')['passwordReset'])

    def test_failure_rolls_back_password_code_and_session_changes(self):
        issued = self.issue(); before = self.verifier()
        with self.store.connect() as db:
            db.execute("CREATE TRIGGER fail_recovery_revocation BEFORE UPDATE OF revoked_at ON auth_sessions WHEN NEW.revoked_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'fictional recovery failure'); END")
        with self.assertRaises(sqlite3.IntegrityError): self.reset(issued)
        self.assertEqual(self.verifier(),before)
        self.assertIsNotNone(self.store.session(self.target['token']))
        with self.store.connect() as db:
            self.assertIsNone(db.execute('SELECT used_at FROM account_recovery_codes').fetchone()[0])
            db.execute('DROP TRIGGER fail_recovery_revocation')
        self.assertTrue(self.reset(issued)['passwordReset'])


class AccountRecoveryHttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(); cls.addClassCleanup(cls.temp.cleanup)
        salt = bytes.fromhex('ab'*16)
        verifier = salt.hex()+':'+hashlib.pbkdf2_hmac('sha256',OWNER.encode(),salt,OWNER_PASSWORD_ROUNDS).hex()
        env = patch.dict(os.environ,{'K1ND_DATA_DIR':cls.temp.name,'K1ND_SECURE_COOKIES':'0','K1ND_MODERATOR_PASSWORD':STAFF,
            'K1ND_OWNER_PROFILE_ID':'member_n1m','K1ND_OWNER_PASSWORD_VERIFIER':verifier})
        env.start(); cls.addClassCleanup(env.stop)
        spec = importlib.util.spec_from_file_location('fictional_recovery_server',ROOT/'serve.py')
        cls.server = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.server)
        class QuietHandler(cls.server.SPAHandler):
            def log_message(self,*args): pass
        http = cls.server.ThreadingHTTPServer(('127.0.0.1',0),QuietHandler); cls.base = 'http://127.0.0.1:'+str(http.server_port)
        thread = threading.Thread(target=http.serve_forever,daemon=True); thread.start()
        cls.addClassCleanup(http.server_close); cls.addClassCleanup(thread.join); cls.addClassCleanup(http.shutdown)

    def test_http_permissions_anonymous_form_and_recovery_contract(self):
        issue,reset = '/api/account-recovery/issue','/api/account-recovery/reset'
        for handle in ('n1m','recoverytarget','recoveryhq'): personal(self.server.PLATFORM,handle)
        guest,staff,owner,member = (Client(self.base) for _ in range(4))
        self.assertEqual(staff.login('u_admin',STAFF)[0],200)
        self.assertEqual(owner.login('member_n1m',OLD)[0],200)
        self.assertEqual(member.login('member_recoverytarget',OLD)[0],200)
        payload = {'handle':'recoverytarget','verified':True}
        self.assertEqual(guest.call(issue,payload)[0],401)
        self.assertEqual(member.call(issue,payload)[0],403)
        self.assertEqual(owner.call(issue,payload)[0],403)
        self.assertEqual(staff.call(issue,payload,csrf=False)[0],403)
        self.assertEqual(staff.call(issue,{**payload,'verified':False})[0],400)
        self.assertEqual(owner.call('/api/owner/unlock',{'password':OWNER})[0],200)
        self.assertEqual(owner.call(issue,{'handle':'n1m','verified':True})[0],403)
        status,issued = owner.call(issue,{'handle':'@RecoveryTarget','verified':True})
        self.assertEqual(status,201); self.assertEqual(issued['recovery']['handle'],'recoverytarget')
        self.assertRegex(issued['code'],r'^[A-Za-z0-9_-]{43}$')
        body = {'handle':'recoverytarget','code':issued['code'],'newPassword':NEW}
        self.assertEqual(guest.call(reset,body)[0],403)
        recovery_form = Client(self.base)
        recovery_form.opener.addheaders.append(('X-K1ND-Recovery-Form','account-recovery'))
        wrong = recovery_form.call(reset,{**body,'code':'x'*43})
        absent = recovery_form.call(reset,{**body,'handle':'notarealprofile'})
        self.assertEqual(wrong,absent); self.assertEqual(wrong[0],400)
        self.assertEqual(wrong[1]['code'],'recovery_invalid')
        status,invalid_password = recovery_form.call(reset,{**body,'newPassword':'short'})
        self.assertEqual((status,invalid_password['code']),(400,'recovery_password_invalid'))
        status,result = recovery_form.call(reset,body)
        self.assertEqual((status,result),(200,{'ok':True,'passwordReset':True,'signInRequired':True}))
        self.assertEqual(len(list(recovery_form.jar)),0)
        self.assertEqual(member.call('/api/appeals/history')[0],401)
        self.assertEqual(Client(self.base).login('member_recoverytarget',OLD)[0],403)
        self.assertEqual(Client(self.base).login('member_recoverytarget',NEW)[0],200)
        self.assertEqual(recovery_form.call(reset,body)[0],400)
        bad = {**body,'handle':'notarealprofile','code':'z'*43}
        for _ in range(7): self.assertEqual(recovery_form.call(reset,bad)[0],400)
        status,limited = recovery_form.call(reset,bad)
        self.assertEqual(status,429); self.assertGreater(limited['retryAfter'],0)
        self.assertEqual(limited['code'],'recovery_rate_limited')
        for value in (issued['code'],OLD,NEW): self.assertNotIn(value,json.dumps(limited))
        status,owner_code = staff.call(issue,{'handle':'n1m','verified':True})
        self.assertEqual(status,201)
        fresh = Client(self.base); fresh.opener.addheaders.append(('X-K1ND-Recovery-Form','account-recovery'))
        self.assertEqual(fresh.call(reset,{'handle':'n1m','code':owner_code['code'],'newPassword':NEW})[0],200)
        self.assertEqual(owner.call('/api/owner/status')[0],401)


if __name__ == '__main__': unittest.main()

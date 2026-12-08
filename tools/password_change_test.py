"""Password changes with fictional profiles and isolated SQLite/HTTP only."""
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'assets' / 'server'))
sys.path.insert(0, str(ROOT / 'tools'))
import platform_store as platform_module
from evidence_store import EvidenceStore
from personal_profile_test import signup_jpeg
from platform_store import PlatformStore
from server_contract_test import Client

OLD = 'fictional starting tennis password'
NEW = 'fictional replacement tennis password'
CLEAN = lambda text: {'outcome':'clean'}


class PasswordChangeStoreTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.env = patch.dict(os.environ, {'K1ND_DATA_DIR':self.temp.name,'K1ND_SECURE_COOKIES':'0'})
        self.env.start(); self.addCleanup(self.env.stop)
        self.evidence = EvidenceStore(ROOT)
        self.store = PlatformStore(ROOT,self.evidence)
        self.created = self.personal('fictionalrally')
        self.session = self.store.session(self.created['token'])

    def personal(self,handle):
        invite = self.store.issue_profile_invitation({'id':'u_admin','role':'admin'},{'accountType':'publisher'})['code']
        return self.store.create_personal_profile(invite,handle,OLD,{'displayName':'Fictional Player'},CLEAN,
                                                  avatar_jpeg=signup_jpeg())

    def credentials(self,identifier=None):
        with self.store.connect() as db:
            row = db.execute('SELECT pin_salt,pin_hash,profile_json FROM platform_users WHERE user_id=?',(identifier or self.session['user']['id'],)).fetchone()
            return tuple(row)

    def test_rotation_preserves_initiating_session_and_profile_but_revokes_others(self):
        before = self.credentials()
        other = self.store.authenticate(self.session['user']['id'],OLD)
        result = self.store.change_personal_password(self.session,OLD,NEW,'fictional-ip')
        self.assertEqual(result,{'passwordChanged':True,'otherSessionsRevoked':1})
        after = self.credentials()
        self.assertNotEqual(before[:2],after[:2]); self.assertEqual(before[2],after[2])
        self.assertEqual(self.store.session(self.created['token']),self.session)
        self.assertIsNone(self.store.session(other['token']))
        with self.assertRaises(PermissionError): self.store.authenticate(self.session['user']['id'],OLD)
        self.assertIsNotNone(self.store.authenticate(self.session['user']['id'],NEW))
        self.assertNotIn(OLD,json.dumps(result)); self.assertNotIn(NEW,json.dumps(result))

    def test_invalid_input_wrong_password_and_fixture_cannot_change_credentials(self):
        before = self.credentials()
        for current,new in ((None,NEW),(OLD,None),(123456789012,NEW),('short',NEW),(OLD,'x'*129),(OLD,'short')):
            with self.assertRaises(ValueError): self.store.change_personal_password(self.session,current,new)
        with self.assertRaises(PermissionError): self.store.change_personal_password(self.session,'fictional incorrect current password',NEW)
        self.assertEqual(self.credentials(),before)
        self.assertIsNotNone(self.store.session(self.created['token']))
        with self.store.connect() as db:
            fixture = self.store._new_session(db,self.store.get_user('u_admin'))
        fixture_session = self.store.session(fixture['token'])
        fixture_session['user']['personalProfile'] = True  # Never trust caller flags.
        with self.assertRaises(PermissionError): self.store.change_personal_password(fixture_session,OLD,NEW)
        self.assertEqual(self.credentials(),before)

    def test_rate_limit_persists_failures_per_account_and_address(self):
        for _ in range(8):
            with self.assertRaises(PermissionError): self.store.change_personal_password(self.session,'fictional incorrect current password',NEW,'fictional-one')
        with self.assertRaisesRegex(PermissionError,'ten minutes'):
            self.store.change_personal_password(self.session,OLD,NEW,'fictional-one')
        with self.store.connect() as db:
            count = db.execute("SELECT COUNT(*) FROM auth_failures WHERE user_id=? AND remote_address=?",('password-change:'+self.session['user']['id'],'fictional-one')).fetchone()[0]
            self.assertEqual(count,8)
        # A different originating address is independent, and successful change
        # only clears its own failure scope; normal login failures stay separate.
        self.assertTrue(self.store.change_personal_password(self.session,OLD,NEW,'fictional-two')['passwordChanged'])

    def test_stale_expired_inactive_and_mismatched_sessions_fail_inside_transaction(self):
        before = self.credentials()
        variants = (
            ('UPDATE auth_sessions SET revoked_at=? WHERE token_hash=?','2000-01-01T00:00:00+00:00'),
            ('UPDATE auth_sessions SET expires_at=? WHERE token_hash=?','2000-01-01T00:00:00+00:00'),
        )
        for sql,value in variants:
            raw = self.store.authenticate(self.session['user']['id'],OLD)
            session = self.store.session(raw['token'])
            with self.store.connect() as db: db.execute(sql,(value,session['tokenHash']))
            with self.assertRaises(PermissionError): self.store.change_personal_password(session,OLD,NEW)
        impostor = {**self.session,'user':{'id':'u_admin','personalProfile':True}}
        with self.assertRaises(PermissionError): self.store.change_personal_password(impostor,OLD,NEW)
        with self.store.connect() as db: db.execute('UPDATE platform_users SET active=0 WHERE user_id=?',(self.session['user']['id'],))
        with self.assertRaises(PermissionError): self.store.change_personal_password(self.session,OLD,NEW)
        self.assertEqual(self.credentials(),before)

    def test_sql_failure_rolls_back_password_and_all_session_changes(self):
        other = self.store.authenticate(self.session['user']['id'],OLD)
        before = self.credentials()
        with self.store.connect() as db:
            db.execute("""CREATE TRIGGER fail_password_revocation BEFORE UPDATE OF revoked_at ON auth_sessions
                WHEN NEW.revoked_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'fictional session update failure'); END""")
        with self.assertRaises(sqlite3.IntegrityError): self.store.change_personal_password(self.session,OLD,NEW)
        self.assertEqual(self.credentials(),before)
        self.assertIsNotNone(self.store.session(other['token']))
        self.assertIsNotNone(self.store.session(self.created['token']))

    def test_independent_stores_cannot_both_rotate_from_competing_sessions(self):
        alternate = PlatformStore(ROOT,EvidenceStore(ROOT))
        other = alternate.authenticate(self.session['user']['id'],OLD)
        other_session = alternate.session(other['token'])
        def rotate(store,session,password):
            try: return store.change_personal_password(session,OLD,password)
            except PermissionError: return None
        with ThreadPoolExecutor(max_workers=2) as pool:
            a = pool.submit(rotate,self.store,self.session,NEW)
            b = pool.submit(rotate,alternate,other_session,'fictional competing replacement password')
            results = (a.result(),b.result())
        self.assertEqual(sum(item is not None for item in results),1)
        self.assertEqual(sum(self.store.session(item['token']) is not None for item in (self.created,other)),1)

    def test_old_password_login_cannot_create_a_late_surviving_session(self):
        alternate = PlatformStore(ROOT,EvidenceStore(ROOT))
        hashing, release = threading.Event(), threading.Event()
        original = platform_module._hash_pin
        def held_hash(password,salt):
            value = original(password,salt)
            if threading.current_thread().name.startswith('fictional-old-login'):
                hashing.set()
                if not release.wait(3): raise RuntimeError('Fictional test synchronization timed out')
            return value
        with patch.object(platform_module,'_hash_pin',held_hash):
            with ThreadPoolExecutor(max_workers=1,thread_name_prefix='fictional-old-login') as login_pool, ThreadPoolExecutor(max_workers=1) as change_pool:
                login = login_pool.submit(alternate.authenticate,self.session['user']['id'],OLD)
                self.assertTrue(hashing.wait(3))
                change = change_pool.submit(self.store.change_personal_password,self.session,OLD,NEW)
                # Give rotation the opportunity to finish while the old verifier
                # is in flight. It must serialize before revoking that login.
                try: change.result(timeout=0.25)
                except FutureTimeoutError: pass
                finally: release.set()
                changed,logged_in = change.result(timeout=5),login.result(timeout=5)
        self.assertTrue(changed['passwordChanged'])
        self.assertIsNone(self.store.session(logged_in['token']))
        self.assertIsNotNone(self.store.session(self.created['token']))


class PasswordChangeHttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(); cls.addClassCleanup(cls.temp.cleanup)
        env = patch.dict(os.environ,{'K1ND_DATA_DIR':cls.temp.name,'K1ND_SECURE_COOKIES':'0'})
        env.start(); cls.addClassCleanup(env.stop)
        spec = importlib.util.spec_from_file_location('fictional_password_server',ROOT/'serve.py')
        cls.server = importlib.util.module_from_spec(spec); spec.loader.exec_module(cls.server)
        class QuietHandler(cls.server.SPAHandler):
            def log_message(self,*args): pass
        http = cls.server.ThreadingHTTPServer(('127.0.0.1',0),QuietHandler)
        cls.base = 'http://127.0.0.1:'+str(http.server_port)
        thread = threading.Thread(target=http.serve_forever,daemon=True); thread.start()
        cls.addClassCleanup(http.server_close); cls.addClassCleanup(thread.join); cls.addClassCleanup(http.shutdown)

    def member(self,handle):
        invite = self.server.PLATFORM.issue_profile_invitation({'id':'u_admin','role':'admin'},{'accountType':'publisher'})['code']
        created = self.server.PLATFORM.create_personal_profile(invite,handle,OLD,{'displayName':'Fictional Publisher'},
                                                             CLEAN,avatar_jpeg=signup_jpeg())
        client = Client(self.base); self.assertEqual(client.login(created['user']['id'],OLD)[0],200)
        return client,created['user']['id']

    def test_authenticated_csrf_exact_inputs_and_generic_failure(self):
        body = {'currentPassword':OLD,'newPassword':NEW}
        self.assertEqual(Client(self.base).call('/api/profile/password',body)[0],401)
        owner,_ = self.member('fictionalhttpboundary')
        self.assertEqual(owner.call('/api/profile/password',body,csrf=False)[0],403)
        for payload in ([],{**body,'userId':'u_admin'},{'currentPassword':OLD},{**body,'newPassword':None},{**body,'currentPassword':'short'}):
            self.assertEqual(owner.call('/api/profile/password',payload)[0],400)
        status,result = owner.call('/api/profile/password',{**body,'currentPassword':'fictional incorrect current password'})
        self.assertEqual(status,403); self.assertNotIn(OLD,json.dumps(result)); self.assertNotIn(NEW,json.dumps(result))

    def test_http_rotation_preserves_cookie_and_csrf_while_other_device_signs_out(self):
        owner,identifier = self.member('fictionalhttpsuccess')
        other = Client(self.base); self.assertEqual(other.login(identifier,OLD)[0],200)
        cookies = [(cookie.name,cookie.value) for cookie in owner.jar]; csrf = owner.csrf
        status,result = owner.call('/api/profile/password',{'currentPassword':OLD,'newPassword':NEW})
        self.assertEqual(status,200); self.assertEqual(set(result),{'ok','passwordChanged','otherSessionsRevoked'})
        self.assertTrue(result['passwordChanged']); self.assertGreaterEqual(result['otherSessionsRevoked'],1)
        self.assertEqual([(cookie.name,cookie.value) for cookie in owner.jar],cookies)
        self.assertEqual(owner.csrf,csrf)
        self.assertTrue(owner.call('/api/auth/session')[1]['authenticated'])
        self.assertEqual(other.call('/api/appeals/history')[0],401)
        self.assertEqual(Client(self.base).login(identifier,OLD)[0],403)
        self.assertEqual(Client(self.base).login(identifier,NEW)[0],200)
        self.assertNotIn(OLD,json.dumps(result)); self.assertNotIn(NEW,json.dumps(result))


if __name__ == '__main__': unittest.main()

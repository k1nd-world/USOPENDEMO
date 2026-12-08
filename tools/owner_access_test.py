"""Private owner grants against fictional profiles in disposable SQLite only."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import hashlib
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
sys.path.insert(0,str(ROOT/'assets'/'server'))
import owner_access as owner_module
from evidence_store import EvidenceStore
from platform_store import PlatformStore
from owner_access import OwnerAccess
from personal_profile_test import signup_jpeg

PROFILE_PASSWORD = 'fictional shared publisher password'
STAFF_PASSWORD = 'fictional separate moderator password'
OWNER_PASSWORD = 'fictional Owner unlock password'


def owner_verifier(password, salt=b'test-owner-salt!'):
    digest = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt, 600_000)
    return salt.hex() + ':' + digest.hex()


class OwnerAccessTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        env = patch.dict(os.environ,{'K1ND_DATA_DIR':self.temp.name,'K1ND_SECURE_COOKIES':'0'})
        env.start(); self.addCleanup(env.stop)
        self.evidence = EvidenceStore(ROOT); self.store = PlatformStore(ROOT,self.evidence)
        self.created = self.personal('fictionalowner'); self.session = self.store.session(self.created['token'])
        self.env = {'K1ND_OWNER_PROFILE_ID':self.created['user']['id'],'K1ND_MODERATOR_PASSWORD':STAFF_PASSWORD}
        self.access = OwnerAccess(self.store,self.env)

    def personal(self,handle):
        code = self.store.issue_profile_invitation({'id':'u_admin','role':'admin'},{'accountType':'publisher'})['code']
        return self.store.create_personal_profile(code,handle,PROFILE_PASSWORD,{'displayName':'Fictional Publisher'},
                                                  lambda text:{'outcome':'clean'},avatar_jpeg=signup_jpeg())

    def alternate(self):
        return OwnerAccess(PlatformStore(ROOT,EvidenceStore(ROOT)),self.env)

    def test_none_and_fresh_token_sessions_use_authoritative_private_identity(self):
        empty = {'eligible':False,'unlocked':False,'expiresAt':None}
        locked = {'eligible':True,'unlocked':False,'expiresAt':None}
        self.assertEqual(self.access.status(None),empty)
        self.assertEqual(self.access.status(self.created),locked)  # Fresh raw-token internal session.
        self.assertEqual(self.access.status(self.session),locked)
        original = self.store.get_user(self.env['K1ND_OWNER_PROFILE_ID'])
        result = self.access.unlock(self.created,STAFF_PASSWORD,'fictional-ip')
        self.assertEqual(set(result),{'eligible','unlocked','expiresAt'}); self.assertTrue(result['unlocked'])
        self.assertEqual(self.access.status(self.session),result)
        self.assertEqual(self.store.get_user(original['id']),original)
        self.assertEqual(original['role'],'observer')
        with self.store.connect() as db:
            row = dict(db.execute('SELECT * FROM owner_staff_grants').fetchone())
            self.assertEqual(row['token_hash'],self.session['tokenHash'])
            self.assertNotIn(self.created['token'],json.dumps(row)); self.assertNotIn(STAFF_PASSWORD,json.dumps(row))
        self.assertNotIn('token',json.dumps(result)); self.assertNotIn(STAFF_PASSWORD,json.dumps(result))

    def test_exact_configured_owner_and_personal_profile_required_even_with_same_publisher_password(self):
        other = self.personal('fictionalheadquarters')
        self.assertFalse(self.access.status(other)['eligible'])
        with self.assertRaises(PermissionError): self.access.unlock(other,STAFF_PASSWORD)
        forged = {**self.session,'user':{**self.session['user'],'id':other['user']['id'],'role':'admin'}}
        self.assertFalse(self.access.status(forged)['eligible'])
        with self.store.connect() as db: fixture = self.store._new_session(db,self.store.get_user('u_admin'))
        self.env['K1ND_OWNER_PROFILE_ID'] = 'u_admin'
        fixture['user']['personalProfile'] = True
        self.assertFalse(self.access.status(fixture)['eligible'])
        with self.assertRaises(PermissionError): self.access.unlock(fixture,STAFF_PASSWORD)
        self.env['K1ND_OWNER_PROFILE_ID'] = ' ' + self.session['user']['id']
        self.assertFalse(self.access.status(self.session)['eligible'])

    def test_no_missing_short_blank_or_fixture_credential_fallback(self):
        for secret in (None,'','6253','short',' '*20):
            if secret is None: self.env.pop('K1ND_MODERATOR_PASSWORD',None)
            else: self.env['K1ND_MODERATOR_PASSWORD'] = secret
            self.assertEqual(self.access.status(self.session),{'eligible':True,'unlocked':False,'expiresAt':None})
            with self.assertRaises(PermissionError): self.access.unlock(self.session,secret or '6253')
        self.env['K1ND_MODERATOR_PASSWORD'] = STAFF_PASSWORD
        for credential in ('6253',PROFILE_PASSWORD,None,'\ud800'):
            with self.assertRaises(PermissionError): self.access.unlock(self.session,credential)
        self.env.pop('K1ND_OWNER_PROFILE_ID')
        self.assertFalse(self.access.status(self.session)['eligible'])

    def test_grants_bound_to_one_session_and_lock_does_not_change_identity_or_other_sessions(self):
        other = self.store.authenticate(self.session['user']['id'],PROFILE_PASSWORD)
        self.access.unlock(self.session,STAFF_PASSWORD)
        self.assertFalse(self.access.status(other)['unlocked'])
        self.access.unlock(other,STAFF_PASSWORD)
        self.assertEqual(self.access.lock(self.session),{'eligible':True,'unlocked':False,'expiresAt':None})
        self.assertFalse(self.access.status(self.session)['unlocked']); self.assertTrue(self.access.status(other)['unlocked'])
        self.assertIsNotNone(self.store.session(self.created['token']))
        self.assertEqual(self.access.lock(None),{'eligible':False,'unlocked':False,'expiresAt':None})
        self.store.revoke_session(other['token'])
        self.assertFalse(self.access.status(other)['eligible'])
        with self.assertRaises(PermissionError): self.access.unlock(other,STAFF_PASSWORD)

    def test_expiry_is_at_most_fifteen_minutes_and_never_outlives_auth_session(self):
        clock = [datetime.now(timezone.utc)]
        class Clock(datetime):
            @classmethod
            def now(cls,tz=None): return clock[0]
        with patch.object(owner_module,'datetime',Clock):
            result = self.access.unlock(self.session,STAFF_PASSWORD)
            self.assertEqual(datetime.fromisoformat(result['expiresAt']),clock[0]+timedelta(minutes=15))
            with self.store.connect() as db:
                db.execute('UPDATE owner_staff_grants SET expires_at=?',((clock[0]+timedelta(days=1)).isoformat(),))
            clock[0] += timedelta(minutes=15,seconds=1)
            self.assertFalse(self.access.status(self.session)['unlocked'])
            session_expiry = clock[0]+timedelta(seconds=30)
            with self.store.connect() as db:
                db.execute('UPDATE auth_sessions SET expires_at=? WHERE token_hash=?',(session_expiry.isoformat(),self.session['tokenHash']))
            result = self.access.unlock(self.session,STAFF_PASSWORD)
            self.assertEqual(datetime.fromisoformat(result['expiresAt']),session_expiry)
            clock[0] += timedelta(seconds=31)
            self.assertFalse(self.access.status(self.session)['eligible'])

    def test_profile_and_session_are_rechecked_and_password_rotation_revokes_other_device_grant(self):
        other = self.store.authenticate(self.session['user']['id'],PROFILE_PASSWORD)
        self.access.unlock(other,STAFF_PASSWORD)
        self.store.change_personal_password(self.session,PROFILE_PASSWORD,'fictional new publisher password')
        self.assertFalse(self.access.status(other)['eligible'])
        self.access.unlock(self.session,STAFF_PASSWORD)
        with self.store.connect() as db: db.execute('UPDATE platform_users SET active=0 WHERE user_id=?',(self.session['user']['id'],))
        self.assertFalse(self.access.status(self.session)['eligible'])
        with self.store.connect() as db:
            profile = dict(self.session['user'],personalProfile=False)
            db.execute('UPDATE platform_users SET active=1,profile_json=? WHERE user_id=?',(json.dumps(profile),self.session['user']['id']))
        self.assertFalse(self.access.status(self.session)['eligible'])

    def test_secret_or_owner_rotation_is_persisted_even_after_ineligible_unlock_attempt(self):
        self.access.unlock(self.session,STAFF_PASSWORD)
        self.env['K1ND_MODERATOR_PASSWORD'] = 'fictional rotated moderator password'
        with self.assertRaises(PermissionError): self.access.unlock(None,'6253')
        self.env['K1ND_MODERATOR_PASSWORD'] = STAFF_PASSWORD
        self.assertFalse(self.access.status(self.session)['unlocked'])
        self.access.unlock(self.session,STAFF_PASSWORD)
        self.env['K1ND_OWNER_PROFILE_ID'] = 'member_otherfixture'
        self.assertFalse(self.access.status(self.session)['eligible'])
        self.env['K1ND_OWNER_PROFILE_ID'] = self.session['user']['id']
        self.assertFalse(self.access.status(self.session)['unlocked'])

    def test_owner_password_is_independent_and_its_rotation_revokes_existing_grants(self):
        self.access.unlock(self.session, STAFF_PASSWORD)
        self.env['K1ND_OWNER_PASSWORD_VERIFIER'] = owner_verifier(OWNER_PASSWORD)
        self.assertFalse(self.access.status(self.session)['unlocked'])
        for rejected in (STAFF_PASSWORD, PROFILE_PASSWORD, ' ' * 20, 'x' * 129):
            with self.assertRaisesRegex(PermissionError, 'Owner password was not recognised'):
                self.access.unlock(self.session, rejected)
        with self.assertRaisesRegex(PermissionError, 'does not have owner access'):
            self.access.unlock(self.personal('fictionalheadquarters'), OWNER_PASSWORD)
        self.assertTrue(self.access.unlock(self.session, OWNER_PASSWORD)['unlocked'])

        self.env['K1ND_MODERATOR_PASSWORD'] = 'fictional rotated moderator password'
        self.assertTrue(self.access.status(self.session)['unlocked'])
        old_verifier = self.env['K1ND_OWNER_PASSWORD_VERIFIER']
        self.env['K1ND_OWNER_PASSWORD_VERIFIER'] = owner_verifier('fictional rotated Owner password')
        # Apply rotation before any account requests reach this instance.
        self.alternate()
        self.env['K1ND_OWNER_PASSWORD_VERIFIER'] = old_verifier
        self.assertFalse(self.access.status(self.session)['unlocked'])

    def test_invalid_owner_verifier_does_not_fall_back_to_moderator_password(self):
        for verifier in ('', 'malformed', 'a' * 32 + ':' + 'b' * 63):
            self.env['K1ND_OWNER_PASSWORD_VERIFIER'] = verifier
            self.assertFalse(self.access.status(self.session)['unlocked'])
            with self.assertRaisesRegex(PermissionError, 'Owner password is not configured'):
                self.access.unlock(self.session, STAFF_PASSWORD)

    def test_failure_limit_is_durable_atomic_and_scoped_to_owner_and_address(self):
        stores = [self.access,self.alternate()]
        def fail(index):
            try: stores[index%2].unlock(self.session,'fictional incorrect moderator password','fictional-one')
            except PermissionError: return
            self.fail('Incorrect fictional credential must not unlock')
        with ThreadPoolExecutor(max_workers=6) as pool: list(pool.map(fail,range(12)))
        with self.store.connect() as db:
            count = db.execute('SELECT COUNT(*) FROM auth_failures WHERE user_id=? AND remote_address=?',('owner-access:'+self.session['user']['id'],'fictional-one')).fetchone()[0]
        self.assertEqual(count,8)
        with self.assertRaisesRegex(PermissionError,'ten minutes'): self.alternate().unlock(self.session,STAFF_PASSWORD,'fictional-one')
        self.assertTrue(self.access.unlock(self.session,STAFF_PASSWORD,'fictional-two')['unlocked'])
        with self.store.connect() as db:
            db.execute('UPDATE auth_failures SET created_at=?',('2000-01-01T00:00:00+00:00',))
        self.assertTrue(self.access.unlock(self.session,STAFF_PASSWORD,'fictional-one')['unlocked'])

    def test_waiting_unlock_cannot_pass_a_committed_session_revocation(self):
        alternate = self.alternate(); started = threading.Event()
        def unlock():
            started.set()
            return alternate.unlock(self.session,STAFF_PASSWORD)
        with self.store.connect() as db, ThreadPoolExecutor(max_workers=1) as pool:
            db.execute('BEGIN IMMEDIATE')
            db.execute('UPDATE auth_sessions SET revoked_at=? WHERE token_hash=?',(datetime.now(timezone.utc).isoformat(),self.session['tokenHash']))
            future = pool.submit(unlock); self.assertTrue(started.wait(3))
            db.commit()
            with self.assertRaises(PermissionError): future.result(timeout=5)
        self.assertFalse(self.access.status(self.session)['unlocked'])

    def test_grant_write_failure_rolls_back_without_changing_profile_or_session(self):
        original = self.store.get_user(self.session['user']['id'])
        with self.store.connect() as db:
            db.execute("CREATE TRIGGER fail_owner_grant BEFORE INSERT ON owner_staff_grants BEGIN SELECT RAISE(ABORT,'fictional grant write failure'); END")
        with self.assertRaises(sqlite3.IntegrityError): self.access.unlock(self.session,STAFF_PASSWORD)
        self.assertFalse(self.access.status(self.session)['unlocked'])
        self.assertEqual(self.store.get_user(original['id']),original)
        self.assertIsNotNone(self.store.session(self.created['token']))


if __name__ == '__main__': unittest.main()

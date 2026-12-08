"""Additive fictional samples on fresh/upgraded disposable persistent SQLite."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'assets'/'server'))
from evidence_store import EvidenceStore
from personal_profile_test import signup_jpeg
from platform_store import PlatformStore, DEFAULT_DEMO_PINS
from sample_seed import BATCH_ID

FULL = json.loads((ROOT/'assets'/'server'/'platform_seed.json').read_text())
BATCH = {key:[row for row in FULL[key] if row.get('sampleBatch')==BATCH_ID] for key in ('profiles','posts','comments')}
BASELINE = {**FULL,**{key:[row for row in FULL[key] if row.get('sampleBatch')!=BATCH_ID] for key in BATCH}}


class SampleSeedTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)/'checkout'; self.seedfile = self.root/'assets'/'server'/'platform_seed.json'
        self.seedfile.parent.mkdir(parents=True)
        env = patch.dict(os.environ,{'K1ND_DATA_DIR':str(Path(self.temp.name)/'data'),'K1ND_SECURE_COOKIES':'0'})
        env.start(); self.addCleanup(env.stop)
        self.evidence = EvidenceStore(self.root)

    def boot(self,seed=FULL):
        self.seedfile.write_text(json.dumps(seed,ensure_ascii=False))
        return PlatformStore(self.root,self.evidence)

    def person(self,store,handle='fictionalrealmember'):
        invitation = store.issue_profile_invitation({'id':'u_admin','role':'admin'},{'accountType':'publisher'})['code']
        return store.create_personal_profile(invitation,handle,'fictional private account password',
                                             {'displayName':'Fictional Real Member'},lambda text:{'outcome':'clean'},
                                             avatar_jpeg=signup_jpeg())

    def row(self,store,table,field,identifier):
        with store.connect() as db:
            row = db.execute(f'SELECT * FROM {table} WHERE {field}=?',(identifier,)).fetchone()
            return dict(row) if row else None

    def test_fresh_samples_have_explicit_labels_neutral_initials_and_no_authentication(self):
        store = self.boot()
        self.assertEqual(tuple(len(BATCH[key]) for key in BATCH),(6,6,7))
        for profile in BATCH['profiles']:
            self.assertIn('(Sample)',profile['displayName'])
            self.assertIn('Fictional',profile['bio']); self.assertIn('Sample profile',profile['bio'])
            self.assertLessEqual(len(profile['displayName']),40); self.assertLessEqual(len(profile['bio']),180)
            self.assertTrue(profile['avatarUrl'].startswith('data:image/svg+xml;utf8,'))
            self.assertNotIn(profile['id'],DEFAULT_DEMO_PINS)
            row = self.row(store,'platform_users','user_id',profile['id'])
            self.assertEqual((row['role'],row['verification_status'],row['can_post']),('observer','unverified',0))
            self.assertIsNone(row['pin_salt']); self.assertIsNone(row['pin_hash'])
            self.assertFalse(store.get_user(profile['id'])['personalProfile'])
            with self.assertRaises(PermissionError): store.authenticate(profile['id'],'1234')
        feed = store.feed()
        for key in ('posts','comments'):
            for definition in BATCH[key]:
                found = next(row for row in feed[key] if row['id']==definition['id'])
                self.assertIn('sampleDisplayAt',found)
                self.assertTrue(found['content'].startswith('Sample '))
        nested = next(row for row in feed['comments'] if row['id']=='c_sample_nia_followup')
        self.assertEqual(nested['parentId'],'c_sample_leahvale_niarowan')
        with store.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM sample_seed_runs WHERE batch_id=?',(BATCH_ID,)).fetchone()[0],1)

    def test_existing_disk_upgrade_preserves_real_accounts_and_older_samples(self):
        old = self.boot(BASELINE); real = self.person(old)
        with old.connect() as db:
            db.execute("UPDATE platform_posts SET content='An older sample edited locally.',moderation_status='removed' WHERE content_id='p1'")
        real_before = self.row(old,'platform_users','user_id',real['user']['id'])
        sample_before = self.row(old,'platform_posts','content_id','p1')
        upgraded = self.boot()
        self.assertEqual(self.row(upgraded,'platform_users','user_id',real['user']['id']),real_before)
        self.assertEqual(self.row(upgraded,'platform_posts','content_id','p1'),sample_before)
        self.assertEqual(sum(row['id'].startswith('u_sample_') for row in upgraded.list_profiles()),6)
        counts = (len(upgraded.list_profiles()),len(upgraded.feed()['posts']),len(upgraded.feed()['comments']))
        again = PlatformStore(self.root,EvidenceStore(self.root))
        self.assertEqual((len(again.list_profiles()),len(again.feed()['posts']),len(again.feed()['comments'])),counts)
        self.assertEqual(self.row(again,'platform_users','user_id',real['user']['id']),real_before)

    def test_id_handle_and_content_collisions_never_adopt_real_data_or_attach_sample_replies(self):
        old = self.boot(BASELINE); real = self.person(old,'sampleniarowan')
        with old.connect() as db:
            source = db.execute('SELECT * FROM platform_users WHERE user_id=?',(real['user']['id'],)).fetchone()
            profile = {**real['user'],'id':'u_sample_leahvale','handle':'fictionalcollision'}
            db.execute('INSERT INTO platform_users(user_id,role,verification_status,can_post,pin_salt,pin_hash,profile_json) VALUES (?,?,?,?,?,?,?)',
                ('u_sample_leahvale','observer','unverified',1,source['pin_salt'],source['pin_hash'],json.dumps(profile)))
            db.execute("INSERT INTO platform_posts(content_id,publication_id,author_id,content,sport,moderation_status,created_at) VALUES (?,?,?,?,?,'clean',?)",
                ('p_sample_imogenhart','pub_fictional_real',real['user']['id'],'A fictional existing personal post.','tennis','2026-12-08T10:00:00+00:00'))
        preserved_user = self.row(old,'platform_users','user_id','u_sample_leahvale')
        preserved_post = self.row(old,'platform_posts','content_id','p_sample_imogenhart')
        upgraded = self.boot()
        self.assertIsNone(upgraded.get_user('u_sample_niarowan'))
        self.assertEqual(self.row(upgraded,'platform_users','user_id','u_sample_leahvale'),preserved_user)
        self.assertEqual(self.row(upgraded,'platform_posts','content_id','p_sample_imogenhart'),preserved_post)
        for identifier in ('p_sample_niarowan','p_sample_leahvale'):
            self.assertIsNone(self.row(upgraded,'platform_posts','content_id',identifier))
        for identifier in ('c_sample_leahvale_niarowan','c_sample_imogenhart_leahvale','c_sample_zaraellis_imogenhart','c_sample_nia_followup'):
            self.assertIsNone(self.row(upgraded,'platform_comments','content_id',identifier))
        real_post = next(row for row in upgraded.feed()['posts'] if row['id']=='p_sample_imogenhart')
        self.assertNotIn('sampleDisplayAt',real_post)

    def test_repeat_boot_does_not_restore_removed_deleted_or_edited_batch_content(self):
        store = self.boot()
        with store.connect() as db:
            db.execute("DELETE FROM platform_comments WHERE post_id='p_sample_adafinch'")
            db.execute("DELETE FROM platform_posts WHERE content_id='p_sample_adafinch'")
            db.execute("UPDATE platform_posts SET moderation_status='removed' WHERE content_id='p_sample_tessabrook'")
            db.execute("UPDATE platform_users SET profile_json=json_set(profile_json,'$.bio','An intentionally edited sample bio.') WHERE user_id='u_sample_zaraellis'")
        again = self.boot()
        self.assertIsNone(self.row(again,'platform_posts','content_id','p_sample_adafinch'))
        self.assertEqual(self.row(again,'platform_posts','content_id','p_sample_tessabrook')['moderation_status'],'removed')
        self.assertEqual(again.get_user('u_sample_zaraellis')['bio'],'An intentionally edited sample bio.')

    def test_concurrent_upgrade_records_one_batch_and_no_duplicate_rows(self):
        self.boot(BASELINE); self.seedfile.write_text(json.dumps(FULL,ensure_ascii=False))
        with ThreadPoolExecutor(max_workers=3) as pool:
            stores = list(pool.map(lambda _:PlatformStore(self.root,EvidenceStore(self.root)),range(3)))
        with stores[0].connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM sample_seed_runs WHERE batch_id=?',(BATCH_ID,)).fetchone()[0],1)
            for table,field,key in (('platform_users','user_id','profiles'),('platform_posts','content_id','posts'),('platform_comments','content_id','comments')):
                identifiers = [row['id'] for row in BATCH[key]]
                count = db.execute(f'SELECT COUNT(*) FROM {table} WHERE {field} IN ({",".join("?" for _ in identifiers)})',identifiers).fetchone()[0]
                self.assertEqual(count,len(identifiers))


if __name__ == '__main__': unittest.main()

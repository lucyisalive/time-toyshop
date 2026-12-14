"""Private question images: temporary SQLite and localhost Firestore only."""
import base64
import copy
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from cloud_manage_test import cloud, FakeFirestore, CONFIG, CODE, YEAR, NEW, create_database, year_doc

PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0XcAAAAASUVORK5CYII=')


class CloudFiguresTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        create_database(self.directory)
        self.digest = hashlib.sha256(PNG).hexdigest()
        self.figure = {'file': self.digest + '.png', 'sha256': self.digest,
                       'mime': 'image/png', 'width': 1, 'height': 1, 'alt': '原题示意图'}
        (self.directory / 'figures').mkdir()
        (self.directory / 'figures' / self.figure['file']).write_bytes(PNG)
        with sqlite3.connect(self.directory / 'store.sqlite3') as conn:
            conn.execute("ALTER TABLE questions ADD COLUMN figures TEXT NOT NULL DEFAULT '[]'")
            conn.execute('UPDATE questions SET figures=?', (cloud.dumps([self.figure]),))
        cloud.atomic_private_json(self.directory / 'cloud-link.json', {
            'family_code': CODE, 'project_id': CONFIG['projectId'], 'site_url': cloud.DEFAULT_SITE})

    def tearDown(self):
        self.temp.cleanup()

    def manager(self, server):
        manager = cloud.Manager(self.directory, CONFIG, server.client)
        manager.connect()
        root = cloud.root_doc()
        root['years'] = [YEAR]
        server.seed(manager.root_id, root)
        remote = year_doc()
        remote['questions'][0].update(status='repaired', repair_count=1, first_repaired_at=NEW, rebreak_at=NEW, updated_at=NEW)
        server.seed(manager.year_id(YEAR), remote)
        return manager

    def test_public_metadata_and_event_details_never_contain_paths_or_bytes(self):
        records = cloud.snapshot(self.directory)
        records['events'][0]['details'] = cloud.dumps({'figures': [self.figure], 'path': '/private/paper.jpg'})
        doc = cloud.local_year_doc(records, YEAR)
        meta = doc['questions'][0]['figures'][0]
        self.assertEqual(meta, {'id': self.digest, 'mime': 'image/png', 'width': 1, 'height': 1, 'alt': '原题示意图'})
        self.assertNotIn('file', meta)
        self.assertNotIn('base64', cloud.dumps(doc))
        self.assertNotIn('/private/', cloud.dumps(doc))
        self.assertNotIn('file', doc['events'][0]['details']['figures'][0])

    def test_upload_precedes_reference_preserves_progress_and_is_idempotent(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            result = manager.push()
            self.assertEqual(result['uploaded_figures'], 1)
            image_id = manager.root_id + '-img-' + self.digest
            raw = server.state(image_id)
            self.assertEqual(base64.b64decode(raw['base64']), PNG)
            state = server.state(manager.year_id(YEAR))
            self.assertEqual(state['questions'][0]['status'], 'repaired')
            self.assertEqual(state['questions'][0]['repair_count'], 1)
            self.assertEqual(state['questions'][0]['figures'][0]['id'], self.digest)
            writes = [r[1] for r in server.requests if r[0] == 'PATCH']
            self.assertLess(writes.index(image_id), writes.index(manager.year_id(YEAR)))
            before = copy.deepcopy(server.documents)
            result = manager.push()
            self.assertEqual(result['uploaded_figures'], 0)
            self.assertEqual(server.documents, before)

    def test_missing_or_tampered_picture_does_not_publish_question_reference(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            before = copy.deepcopy(server.documents)
            path = self.directory / 'figures' / self.figure['file']
            path.write_bytes(PNG + b'tampered')
            with self.assertRaises(cloud.CloudError):
                manager.push()
            self.assertEqual(server.documents, before)
            path.unlink()
            with self.assertRaises(cloud.CloudError):
                manager.push()
            self.assertEqual(server.documents, before)

    def test_failed_image_upload_keeps_year_intact(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            before = copy.deepcopy(server.documents[manager.year_id(YEAR)])
            server.before_patch = lambda key, query, body: 403 if '-img-' in key else None
            with self.assertRaises(cloud.CloudError):
                manager.push()
            self.assertEqual(server.documents[manager.year_id(YEAR)], before)

    def test_legacy_database_without_figures_does_not_remove_cloud_picture(self):
        local = year_doc()
        remote = year_doc()
        remote['questions'][0]['figures'] = cloud.figure_metadata([self.figure])
        merged, _ = cloud.merge_definitions(remote, local)
        self.assertEqual(merged['questions'][0]['figures'], cloud.figure_metadata([self.figure]))

    def test_export_contains_checked_private_image_bytes_and_pull_keeps_local_files(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            manager.push()
            before = (self.directory / 'figures' / self.figure['file']).read_bytes()
            manager.pull()
            self.assertEqual((self.directory / 'figures' / self.figure['file']).read_bytes(), before)
            with sqlite3.connect(self.directory / 'store.sqlite3') as conn:
                self.assertEqual(json.loads(conn.execute('SELECT figures FROM questions').fetchone()[0]), [self.figure])
            out = self.directory / 'private-export.json'
            manager.export(out)
            bundle = json.loads(out.read_text())
            self.assertEqual(base64.b64decode(bundle['figures'][self.digest]['base64']), PNG)
            self.assertEqual(out.stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()

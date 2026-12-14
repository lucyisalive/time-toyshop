"""Short-code aliases: temporary files and localhost Firestore only."""
import contextlib
import copy
import io
import json
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

from cloud_manage_test import cloud, FakeFirestore, CONFIG, CODE, YEAR, NEW, create_database, year_doc

FIRST = '7638259416'
SECOND = '4827361958'


class SimpleCodeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        create_database(self.directory)
        self.path = self.directory / 'cloud-link.json'
        self.original_link = {'family_code': CODE, 'project_id': CONFIG['projectId'],
                              'site_url': cloud.DEFAULT_SITE, 'tool_path': '/synthetic/tools/cloud_manage.py'}
        cloud.atomic_private_json(self.path, self.original_link)

    def tearDown(self):
        self.temp.cleanup()

    def manager(self, server):
        manager = cloud.Manager(self.directory, CONFIG, server.client)
        manager.connect()
        root = cloud.root_doc()
        root['years'] = [YEAR]
        server.seed(manager.root_id, root)
        progress = year_doc()
        progress['questions'][0].update(status='repaired', repair_count=2,
                                        phase='settled', updated_at=NEW)
        progress['attempts'].append({'id': 'kept-attempt', 'question_id': 'synthetic-q1',
                                    'phase': 'weekly', 'submitted': {'answer': '12'},
                                    'correct': True, 'created_at': NEW})
        server.seed(manager.year_id(YEAR), progress)
        server.seed(manager.root_id + '-img-' + 'a' * 64,
                    {'kind': 'toyshop-image', 'base64': 'synthetic-private-image'})
        return manager

    def test_generator_is_ten_plain_digits_and_rejects_obvious_patterns(self):
        rejected = ['1111111111', '1234567890', '9876543210', '1212121212']
        with patch.object(cloud.secrets, 'randbelow',
                          side_effect=[int(x) - 1_000_000_000 for x in rejected + [FIRST]]):
            self.assertEqual(cloud.new_simple_code(), FIRST)
        for _ in range(25):
            value = cloud.new_simple_code()
            self.assertRegex(value, r'^[1-9][0-9]{9}$')
            self.assertGreaterEqual(len(set(value)), 4)

    def test_old_link_uses_existing_canonical_id_and_invalid_override_is_rejected(self):
        manager = cloud.Manager(self.directory, CONFIG)
        manager.connect()
        self.assertEqual(manager.root_id, cloud.family_id(CODE))
        for invalid in (None, '', '../another-family', 'toyshop-v1-' + 'A' * 64,
                        'toyshop-v1-' + 'a' * 64 + '-2026-2027'):
            cloud.atomic_private_json(self.path, {**self.original_link, 'family_doc_id': invalid})
            with self.subTest(invalid=invalid), self.assertRaises(cloud.CloudError):
                manager.connect()

    def test_simplify_only_creates_alias_and_preserves_all_learning_documents(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            canonical = manager.root_id
            before = copy.deepcopy(server.documents)
            database_before = (self.directory / 'store.sqlite3').read_bytes()
            with patch.object(cloud, 'new_simple_code', return_value=FIRST):
                result = manager.simplify_code()
            linked = json.loads(self.path.read_text())
            self.assertEqual(linked, {**self.original_link, 'family_code': FIRST,
                                      'family_doc_id': canonical})
            self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
            self.assertEqual(result, {'ok': True, 'code_length': 10, 'canonical_preserved': True})
            self.assertNotIn(FIRST, cloud.dumps(result))
            for key, value in before.items():
                self.assertEqual(server.documents[key], value)
            self.assertEqual((self.directory / 'store.sqlite3').read_bytes(), database_before)
            alias_id = cloud.family_id(FIRST)
            self.assertEqual(set(server.documents) - set(before), {alias_id})
            self.assertEqual(server.state(alias_id), {'schemaVersion': 1,
                'kind': 'toyshop-family-alias', 'target_id': canonical})
            writes = [row for row in server.requests if row[0] == 'PATCH']
            self.assertEqual(len(writes), 1)
            self.assertEqual(writes[0][2]['currentDocument.exists'], ['false'])
            reconnected = cloud.Manager(self.directory, CONFIG, server.client)
            reconnected.connect()
            self.assertEqual(reconnected.year_id(YEAR), canonical + '-' + YEAR)
            self.assertEqual(reconnected.status()['years'][0]['repaired'], 1)

    def test_existing_code_and_create_race_are_never_overwritten(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            first_id = cloud.family_id(FIRST)
            other = {'schemaVersion': 1, 'kind': 'toyshop-family', 'years': []}
            server.seed(first_id, other)
            before = copy.deepcopy(server.documents[first_id])
            with patch.object(cloud, 'new_simple_code', side_effect=[FIRST, SECOND]):
                manager.simplify_code()
            self.assertEqual(server.documents[first_id], before)
            self.assertEqual(json.loads(self.path.read_text())['family_code'], SECOND)
        with FakeFirestore() as server:
            cloud.atomic_private_json(self.path, self.original_link)
            manager = self.manager(server)
            first_id = cloud.family_id(FIRST)
            def collide(key, query, body):
                if key == first_id:
                    server.before_patch = None
                    server.seed(key, other)
                    return 412
            server.before_patch = collide
            with patch.object(cloud, 'new_simple_code', side_effect=[FIRST, SECOND]):
                manager.simplify_code()
            self.assertEqual(server.state(first_id), other)
            self.assertEqual(json.loads(self.path.read_text())['family_code'], SECOND)

    def test_network_or_readback_failure_leaves_local_connection_unchanged(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            original = self.path.read_bytes()
            with patch.object(cloud, 'new_simple_code', return_value=FIRST), \
                    patch.object(server.client, 'write', side_effect=cloud.CloudError('network failure')):
                with self.assertRaises(cloud.CloudError):
                    manager.simplify_code()
            self.assertEqual(self.path.read_bytes(), original)
            get = server.client.get
            count = 0
            def lost_readback(key):
                nonlocal count
                if key == cloud.family_id(FIRST):
                    count += 1
                    if count == 2:
                        raise cloud.CloudError('network failure after create')
                return get(key)
            with patch.object(cloud, 'new_simple_code', return_value=FIRST), \
                    patch.object(server.client, 'get', side_effect=lost_readback):
                with self.assertRaises(cloud.CloudError):
                    manager.simplify_code()
            self.assertEqual(self.path.read_bytes(), original)

    def test_concurrent_local_connection_edit_is_not_overwritten(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            get = server.client.get
            count = 0
            concurrent = {**self.original_link, 'site_url': 'https://example.invalid/changed/'}
            def changed_link(key):
                nonlocal count
                if key == cloud.family_id(FIRST):
                    count += 1
                    if count == 2:
                        cloud.atomic_private_json(self.path, concurrent)
                return get(key)
            with patch.object(cloud, 'new_simple_code', return_value=FIRST), \
                    patch.object(server.client, 'get', side_effect=changed_link):
                with self.assertRaises(cloud.CloudError):
                    manager.simplify_code()
            self.assertEqual(json.loads(self.path.read_text()), concurrent)

    def test_repeated_simplification_still_targets_original_store(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            canonical = manager.root_id
            with patch.object(cloud, 'new_simple_code', side_effect=[FIRST, SECOND]):
                manager.simplify_code()
                manager.simplify_code()
            self.assertEqual(manager.root_id, canonical)
            for code in (FIRST, SECOND):
                self.assertEqual(server.state(cloud.family_id(code))['target_id'], canonical)
            self.assertEqual(manager.status()['years'][0]['repaired'], 1)

    def test_cli_stdout_never_contains_new_code(self):
        with FakeFirestore() as server:
            manager = self.manager(server)
            stdout = io.StringIO()
            with patch.object(cloud, 'load_config', return_value=CONFIG), \
                    patch.object(cloud, 'Manager', return_value=manager), \
                    patch.object(cloud, 'new_simple_code', return_value=FIRST), \
                    contextlib.redirect_stdout(stdout):
                self.assertEqual(cloud.main(['simplify-code']), 0)
            value = json.loads(stdout.getvalue())
            self.assertTrue(value['canonical_preserved'])
            self.assertNotIn(FIRST, stdout.getvalue())


if __name__ == '__main__':
    unittest.main()

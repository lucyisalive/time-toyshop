"""Synthetic SQLite and local HTTP tests; never contact a real Firebase project."""
import contextlib
import copy
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
import urllib.error
import urllib.parse

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('toy_cloud_manage', ROOT / 'tools/cloud_manage.py')
cloud = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = cloud
spec.loader.exec_module(cloud)

YEAR = '2026-2027'
OLD = '2026-12-01T10:00:00-08:00'
NEW = '2026-12-10T10:00:00-08:00'
CONFIG = {'apiKey': 'synthetic-public-api-key', 'projectId': 'synthetic-project',
          'collection': 'families', 'namespace': 'toyshop-v1'}
CODE = 'ABCD-EFGH-IJKL-MNOP'


def question(qid='synthetic-q1'):
    return {'id': qid, 'question_no': '练习1', 'prompt': '3×4＝（ ）',
            'image_file': 'private-original.jpg', 'image_parent_only': 1,
            'school_year': YEAR, 'toy_id': 'cloth-rabbit', 'toy_name': '旧布兔',
            'answer_spec': {'type': 'number', 'value': 12}, 'tags': ['乘法'],
            'status': 'broken', 'phase': 'initial', 'first_repaired_at': None,
            'second_repaired_at': None, 'rebreak_at': None, 'repair_count': 0,
            'last_feedback': '', 'created_at': OLD, 'updated_at': OLD}


def year_doc():
    q = question()
    del q['image_file']
    return {'schemaVersion': 1, 'school_year': YEAR, 'questions': [q], 'attempts': [],
            'events': [{'id': 1, 'question_id': q['id'], 'school_year': YEAR,
                        'kind': 'import', 'details': {}, 'created_at': OLD}],
            'review_round': 0, 'time_zone': cloud.DEFAULT_ZONE}


def create_database(directory):
    with sqlite3.connect(Path(directory) / 'store.sqlite3') as conn:
        conn.executescript('''
            CREATE TABLE questions (
              id TEXT PRIMARY KEY, question_no TEXT NOT NULL, prompt TEXT NOT NULL,
              image_file TEXT, image_parent_only INTEGER NOT NULL DEFAULT 0,
              school_year TEXT NOT NULL, toy_id TEXT NOT NULL, toy_name TEXT NOT NULL,
              answer_spec TEXT NOT NULL,tags TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'broken', phase TEXT NOT NULL DEFAULT 'initial',
              first_repaired_at TEXT,second_repaired_at TEXT,rebreak_at TEXT,
              repair_count INTEGER NOT NULL DEFAULT 0,last_feedback TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
            CREATE TABLE attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,
              question_id TEXT NOT NULL,phase TEXT NOT NULL,submitted TEXT NOT NULL,
              correct INTEGER,created_at TEXT NOT NULL,
              FOREIGN KEY(question_id) REFERENCES questions(id));
            CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT, question_id TEXT,
              school_year TEXT NOT NULL,kind TEXT NOT NULL,details TEXT NOT NULL DEFAULT '{}',
              created_at TEXT NOT NULL,FOREIGN KEY(question_id) REFERENCES questions(id));
            CREATE TABLE review_rounds(school_year TEXT PRIMARY KEY,round INTEGER NOT NULL DEFAULT 0);
            PRAGMA user_version=2;
        ''')
        insert_question(conn, question())
        conn.execute('INSERT INTO events(question_id,school_year,kind,details,created_at) VALUES(?,?,?,?,?)',
                     ('synthetic-q1', YEAR, 'import', '{}', OLD))


def insert_question(conn, q):
    q = copy.deepcopy(q)
    for k in ('answer_spec', 'tags'):
        q[k] = cloud.dumps(q[k])
    conn.execute('INSERT INTO questions (' + ','.join(q) + ') VALUES (' + ','.join('?' for _ in q) + ')',
                 list(q.values()))


class FakeFirestore:
    """Real localhost HTTP, including updateTime/exists precondition enforcement."""
    def __init__(self):
        self.documents = {}
        self.requests = []
        self.revision = 0
        self.before_patch = None
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send_json(self, code, value):
                raw = json.dumps(value).encode()
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def target(self):
                parsed = urllib.parse.urlsplit(self.path)
                return urllib.parse.unquote(parsed.path.rsplit('/', 1)[1]), urllib.parse.parse_qs(parsed.query)

            def do_GET(self):
                key, query = self.target()
                owner.requests.append(('GET', key, query, None))
                if key not in owner.documents:
                    self.send_json(404, {'error': {'status': 'NOT_FOUND'}})
                else:
                    self.send_json(200, owner.documents[key])

            def do_PATCH(self):
                key, query = self.target()
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                owner.requests.append(('PATCH', key, query, body))
                if owner.before_patch:
                    code = owner.before_patch(key, query, body)
                    if code:
                        self.send_json(code, {'error': {'status': 'FAILED_PRECONDITION'}})
                        return
                existing = owner.documents.get(key)
                if query.get('currentDocument.exists') == ['false']:
                    valid = existing is None
                else:
                    valid = existing and query.get('currentDocument.updateTime') == [existing['updateTime']]
                if not valid:
                    self.send_json(412, {'error': {'status': 'FAILED_PRECONDITION'}})
                    return
                owner.revision += 1
                document = {**body, 'updateTime': 'revision-' + str(owner.revision)}
                owner.documents[key] = document
                self.send_json(200, document)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.01), daemon=True)

    def __enter__(self):
        self.thread.start()
        self.client = cloud.Firestore(CONFIG, base_url='http://127.0.0.1:' + str(self.server.server_port) + '/docs/')
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def seed(self, key, state):
        self.revision += 1
        self.documents[key] = {'fields': {'state': cloud.encode_value(state),
                                         'updatedAt': cloud.encode_value(self.revision)},
                               'updateTime': 'revision-' + str(self.revision)}

    def state(self, key):
        return cloud.decode_value(self.documents[key]['fields']['state'])


class CloudTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='toy-cloud-test-', dir=ROOT.parent)
        self.directory = Path(self.temp.name)
        create_database(self.directory)

    def tearDown(self):
        self.temp.cleanup()

    def linked_manager(self, server):
        cloud.atomic_private_json(self.directory / 'cloud-link.json', {
            'family_code': CODE, 'project_id': CONFIG['projectId'], 'site_url': cloud.DEFAULT_SITE})
        manager = cloud.Manager(self.directory, CONFIG, server.client)
        manager.connect()
        root = cloud.root_doc()
        root['years'] = [YEAR]
        server.seed(manager.root_id, root)
        server.seed(manager.year_id(YEAR), year_doc())
        return manager

    def test_code_normalization_entropy_and_private_file(self):
        self.assertEqual(cloud.normalize_code(' ａｂｃｄ-efgh\nijkl mnop '), 'ABCDEFGHIJKLMNOP')
        self.assertEqual(cloud.normalize_code('\ufeffabcd\u2010efgh\u2013ijkl\u2015mnop'), 'ABCDEFGHIJKLMNOP')
        self.assertEqual(cloud.family_id(CODE), cloud.family_id('abcdefghijklmnop'))
        self.assertRegex(cloud.new_code(), r'^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$')
        path = self.directory / 'cloud-link.json'
        cloud.atomic_private_json(path, {'synthetic': True})
        path.chmod(0o644)
        cloud.atomic_private_json(path, {'synthetic': False})
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_firestore_values_roundtrip(self):
        values = {'零': None, '布尔': False, '整数': 123, '小数': 0.25,
                  '列表': [1, '旧玩具', {'n': []}], '空映射': {}}
        self.assertEqual(cloud.decode_value(cloud.encode_value(values)), values)
        with self.assertRaises(cloud.CloudError):
            cloud.encode_value(float('nan'))
        with self.assertRaises(cloud.CloudError):
            cloud.encode_value(2 ** 60)

    def test_snapshot_omits_images_without_changing_schema_or_source(self):
        before = cloud.snapshot(self.directory)
        doc = cloud.local_year_doc(before, YEAR)
        self.assertNotIn('image_file', cloud.dumps(doc))
        self.assertEqual(doc['questions'][0]['answer_spec']['value'], 12)
        self.assertEqual(cloud.snapshot(self.directory), before)
        with sqlite3.connect(self.directory / 'store.sqlite3') as conn:
            self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 2)

    def test_definition_merge_retains_all_remote_progress_and_history(self):
        local = year_doc()
        remote = year_doc()
        q = remote['questions'][0]
        q.update(status='repaired', phase='weekly', repair_count=4, last_feedback='云端反馈',
                 first_repaired_at=NEW, rebreak_at=NEW, updated_at=NEW)
        remote['attempts'] = [{'id': 'iPad-1', 'question_id': q['id'], 'phase': 'weekly',
                               'submitted': {'answer': '12'}, 'correct': 1, 'created_at': NEW}]
        remote['events'].append({'id': 'iPad-event', 'question_id': q['id'], 'school_year': YEAR,
                                 'kind': 'repair', 'details': {}, 'created_at': NEW})
        local['questions'][0]['prompt'] = '新题干：3×4＝（ ）'
        local['questions'][0]['tags'] = ['已更正标签']
        original_history = copy.deepcopy((remote['attempts'], remote['events']))
        saved = {k: q[k] for k in cloud.LEARNING if k != 'updated_at'}
        merged, result = cloud.merge_definitions(remote, local, at=NEW)
        self.assertEqual((merged['attempts'], merged['events']), original_history)
        self.assertEqual({k: merged['questions'][0][k] for k in saved}, saved)
        self.assertEqual(result, {'added': 0, 'updated': 1, 'answer_corrected': 0})

    def test_new_question_keeps_its_own_history_and_remote_only_questions_survive(self):
        local = year_doc()
        remote = year_doc()
        remote_only = copy.deepcopy(remote['questions'][0])
        remote_only['id'] = 'cloud-only-q'
        remote['questions'].append(remote_only)
        new = question('new-local-q')
        del new['image_file']
        new.update(status='repaired', repair_count=1)
        local['questions'].append(new)
        local['attempts'].append({'id': 90, 'question_id': 'new-local-q', 'phase': 'initial',
            'submitted': {'answer': '12'}, 'correct': 1, 'created_at': NEW})
        local['events'].append({'id': 91, 'question_id': 'new-local-q', 'school_year': YEAR,
            'kind': 'repair', 'details': {}, 'created_at': NEW})
        merged, result = cloud.merge_definitions(remote, local, at=NEW)
        self.assertEqual({q['id'] for q in merged['questions']},
                         {'synthetic-q1', 'cloud-only-q', 'new-local-q'})
        self.assertEqual(result['added'], 1)
        self.assertEqual(merged['questions'][-1]['status'], 'repaired')
        self.assertEqual([a['question_id'] for a in merged['attempts']], ['new-local-q'])

    def test_answer_correction_reopens_only_affected_toy_like_store_update(self):
        local = year_doc()
        local['questions'][0]['answer_spec']['value'] = 13
        remote = year_doc()
        remote['questions'][0].update(status='repaired', phase='settled', repair_count=3,
            first_repaired_at=OLD, second_repaired_at=NEW, rebreak_at=NEW, last_feedback='已好')
        merged, result = cloud.merge_definitions(remote, local, at=NEW)
        q = merged['questions'][0]
        self.assertEqual((q['status'], q['phase'], q['repair_count'], q['rebreak_at'], q['last_feedback']),
                         ('broken', 'settled', 3, None, ''))
        self.assertEqual(q['second_repaired_at'], NEW)
        self.assertEqual(merged['events'][-1]['kind'], 'intake_corrected')
        self.assertTrue(merged['events'][-1]['details']['answer_changed'])
        self.assertEqual(result['answer_corrected'], 1)
        same, again = cloud.merge_definitions(copy.deepcopy(merged), local, at=NEW)
        self.assertEqual(same, merged)
        self.assertEqual(again['answer_corrected'], 0)

    def test_cas_reloads_and_preserves_intervening_ipad_repair(self):
        with FakeFirestore() as server:
            manager = self.linked_manager(server)
            calls = []
            def race(key, query, body):
                if key == manager.year_id(YEAR) and not calls:
                    calls.append(True)
                    advanced = server.state(key)
                    advanced['questions'][0].update(status='repaired', repair_count=1, updated_at=NEW)
                    advanced['attempts'].append({'id': 'raced-attempt', 'question_id': 'synthetic-q1',
                        'phase': 'initial', 'submitted': {'answer': '12'}, 'correct': 1, 'created_at': NEW})
                    server.seed(key, advanced)
                return None
            server.before_patch = race
            with sqlite3.connect(self.directory / 'store.sqlite3') as conn:
                conn.execute('UPDATE questions SET prompt=?', ('题干已录入文字',))
            result = manager.push()
            q = server.state(manager.year_id(YEAR))['questions'][0]
            self.assertEqual((q['status'], q['repair_count']), ('repaired', 1))
            self.assertEqual(len(server.state(manager.year_id(YEAR))['attempts']), 1)
            self.assertEqual(result['updated'], 1)
            patches = [r for r in server.requests if r[0] == 'PATCH' and r[1] == manager.year_id(YEAR)]
            self.assertEqual(len(patches), 2)
            self.assertNotEqual(patches[0][2]['currentDocument.updateTime'],
                                patches[1][2]['currentDocument.updateTime'])

    def test_creation_precondition_and_init_never_replaces_existing_year(self):
        with FakeFirestore() as server:
            manager = cloud.Manager(self.directory, CONFIG, server.client)
            result = manager.init()
            self.assertEqual(result['created_years'], 1)
            patches = [r for r in server.requests if r[0] == 'PATCH']
            self.assertEqual(patches[0][2]['currentDocument.exists'], ['false'])
            self.assertEqual(patches[1][2]['currentDocument.exists'], ['false'])
            self.assertEqual(stat.S_IMODE(manager.link_path.stat().st_mode), 0o600)
            advanced = server.state(manager.year_id(YEAR))
            advanced['questions'][0].update(status='repaired', repair_count=1)
            server.seed(manager.year_id(YEAR), advanced)
            version = server.documents[manager.year_id(YEAR)]['updateTime']
            self.assertEqual(manager.init()['created_years'], 0)
            self.assertEqual(server.documents[manager.year_id(YEAR)]['updateTime'], version)
            self.assertNotIn(json.loads(manager.link_path.read_text())['family_code'], cloud.dumps(result))

    def test_conflicts_are_bounded_and_http_errors_never_report_success(self):
        with FakeFirestore() as server:
            server.before_patch = lambda *args: 409
            with self.assertRaisesRegex(cloud.CloudError, '冲突'):
                server.client.mutate('synthetic-document', lambda old: ({'n': 1}, None))
            self.assertEqual(len([r for r in server.requests if r[0] == 'PATCH']), 6)
        def broken_opener(*args, **kwargs):
            raise urllib.error.URLError('do-not-display-sensitive-request-url')
        with self.assertRaises(cloud.CloudError) as caught:
            cloud.Firestore(CONFIG, opener=broken_opener).get('private-hash')
        self.assertNotIn('private-hash', str(caught.exception))
        self.assertNotIn('sensitive', str(caught.exception))

    def test_400_failed_precondition_is_retried(self):
        with FakeFirestore() as server:
            attempts = []
            def once(*args):
                attempts.append(1)
                return 400 if len(attempts) == 1 else None
            server.before_patch = once
            server.client.mutate('synthetic-document', lambda old: ({'n': 1}, None))
            self.assertEqual(len(attempts), 2)

    def test_oversized_write_refused_without_trimming_history(self):
        with FakeFirestore() as server:
            value = {'history': ['x' * cloud.MAX_DOC_BYTES]}
            with self.assertRaisesRegex(cloud.CloudError, '大小'):
                server.client.mutate('synthetic-document', lambda old: (value, None))
            self.assertFalse(any(r[0] == 'PATCH' for r in server.requests))
            self.assertEqual(len(value['history'][0]), cloud.MAX_DOC_BYTES)

    def test_pull_preserves_definitions_images_and_multiplicity_and_is_idempotent(self):
        before = cloud.snapshot(self.directory)
        remote = year_doc()
        remote['questions'][0].update(status='repaired', repair_count=1, updated_at=NEW)
        remote['questions'][0]['prompt'] = '云端题干不会覆盖本机题干'
        for i in range(2):
            remote['attempts'].append({'id': 'cloud-' + str(i), 'question_id': 'synthetic-q1',
                'phase': 'initial', 'submitted': {'answer': '12'}, 'correct': 1, 'created_at': NEW})
        remote['events'].append({'id': 'cloud-event', 'question_id': 'synthetic-q1',
                'school_year': YEAR, 'kind': 'repair', 'details': {}, 'created_at': NEW})
        first = cloud.apply_pull(self.directory, before, {YEAR: remote})
        after = cloud.snapshot(self.directory)
        self.assertEqual(first['added_attempts'], 2)
        self.assertEqual(first['added_events'], 1)
        self.assertEqual(after['questions'][0]['prompt'], before['questions'][0]['prompt'])
        self.assertEqual(after['questions'][0]['image_file'], 'private-original.jpg')
        self.assertEqual(after['questions'][0]['status'], 'repaired')
        self.assertTrue(any(e['kind'] == 'import' for e in after['events']))
        second = cloud.apply_pull(self.directory, after, {YEAR: remote})
        self.assertEqual((second['updated'], second['added_attempts'], second['added_events']), (0, 0, 0))
        with sqlite3.connect(self.directory / 'store.sqlite3') as conn:
            self.assertEqual(conn.execute('PRAGMA user_version').fetchone()[0], 2)
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM attempts').fetchone()[0], 2)

    def test_pull_detects_local_race_and_rolls_back_whole_transaction(self):
        before = cloud.snapshot(self.directory)
        with sqlite3.connect(self.directory / 'store.sqlite3') as conn:
            conn.execute('UPDATE questions SET prompt=?', ('本机录题同时修改了',))
        with self.assertRaisesRegex(cloud.CloudError, '变化'):
            cloud.apply_pull(self.directory, before, {YEAR: year_doc()})
        current = cloud.snapshot(self.directory)
        remote = year_doc()
        remote['questions'][0].update(status='repaired', updated_at=NEW)
        remote['attempts'] = [{'id': 'bad', 'question_id': 'synthetic-q1', 'phase': 'initial',
                               'submitted': {}, 'correct': 1, 'created_at': 'bad-date'}]
        with self.assertRaises(cloud.CloudError):
            cloud.apply_pull(self.directory, current, {YEAR: remote})
        self.assertEqual(cloud.snapshot(self.directory), current)

    def test_pull_skips_newer_local_or_changed_answer_progress(self):
        before = cloud.snapshot(self.directory)
        remote = year_doc()
        remote['questions'][0].update(status='repaired', updated_at='2026-11-01T00:00:00-08:00')
        result = cloud.apply_pull(self.directory, before, {YEAR: remote})
        self.assertEqual(result['skipped_local_newer_or_answer_changed'], 1)
        remote['questions'][0].update(updated_at=NEW, answer_spec={'type': 'number', 'value': 99})
        result = cloud.apply_pull(self.directory, cloud.snapshot(self.directory), {YEAR: remote})
        self.assertEqual(result['skipped_local_newer_or_answer_changed'], 1)
        self.assertEqual(cloud.snapshot(self.directory)['questions'][0]['status'], 'broken')

    def test_parent_operations_use_engine_and_review_requires_confirmation(self):
        with FakeFirestore() as server:
            manager = self.linked_manager(server)
            state = server.state(manager.year_id(YEAR))
            state['questions'][0]['status'] = 'awaiting_parent'
            server.seed(manager.year_id(YEAR), state)
            manager.parent_operation('parent-ready', qid='synthetic-q1')
            self.assertEqual(server.state(manager.year_id(YEAR))['questions'][0]['status'], 'broken')
            self.assertEqual(server.state(manager.year_id(YEAR))['events'][-1]['kind'], 'parent_ready')
            version = server.documents[manager.year_id(YEAR)]['updateTime']
            with self.assertRaises(cloud.CloudError):
                manager.parent_operation('review', YEAR)
            self.assertEqual(server.documents[manager.year_id(YEAR)]['updateTime'], version)
            manager.parent_operation('review', YEAR, confirmed=True)
            final = server.state(manager.year_id(YEAR))
            self.assertEqual(final['review_round'], 1)
            self.assertEqual(final['questions'][0]['phase'], 'review')
            actual_engine_call = cloud.engine_call
            def fixed_school_year(action, *args, **kwargs):
                if action == 'school-year':
                    self.assertEqual(kwargs['time_zone'], cloud.DEFAULT_ZONE)
                    return {'result': {'school_year': YEAR}}
                return actual_engine_call(action, *args, **kwargs)
            with patch.object(cloud, 'engine_call', side_effect=fixed_school_year):
                manager.parent_operation('review', confirmed=True)
            self.assertEqual(server.state(manager.year_id(YEAR))['review_round'], 2)

    def test_status_and_export_do_not_disclose_connection_and_export_is_private(self):
        with FakeFirestore() as server:
            manager = self.linked_manager(server)
            result = cloud.dumps(manager.status())
            for secret in (CODE, CONFIG['apiKey'], manager.root_id, 'answer_spec', 'prompt'):
                self.assertNotIn(secret, result)
            out = self.directory / '完整云档.json'
            manager.export(out)
            self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o600)
            bundle = json.loads(out.read_text())
            self.assertEqual(bundle['years'][YEAR]['questions'][0]['answer_spec']['value'], 12)
            self.assertNotIn(CODE, out.read_text())

    def test_cli_confirmation_precedes_any_config_or_network_access(self):
        with patch.object(cloud, 'load_config') as load, contextlib.redirect_stderr(io.StringIO()):
            result = cloud.main(['review', '--year', YEAR])
        self.assertEqual(result, 1)
        load.assert_not_called()
        args = cloud.parser().parse_args(['init', '--data-dir', str(self.directory), '--site-url', cloud.DEFAULT_SITE])
        self.assertEqual(args.data_dir, self.directory)
        args = cloud.parser().parse_args(['review', '--confirmation', '开始总复习'])
        self.assertIsNone(args.year)
        self.assertEqual(args.confirmation, '开始总复习')


if __name__ == '__main__':
    unittest.main(verbosity=2)

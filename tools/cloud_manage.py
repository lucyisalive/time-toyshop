#!/usr/bin/env python3
"""Mac intake bridge for the private family cloud save. Standard library only.

The website contains code and artwork. This tool uploads text question definitions,
reviewed question crops and progress to private family Firestore documents, never
whole source photographs or local image paths. Existing cloud
progress is authoritative during push, except an explicit answer-spec correction
reopens that toy as in Store.update(). All cloud writes use compare-and-swap.
"""
from __future__ import annotations

import argparse
import base64
from collections import Counter
import copy
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
from zoneinfo import ZoneInfo


DEFAULT_DATA = Path.home() / 'Library/Application Support/时光玩具店/数据'
DEFAULT_SITE = 'https://lucyisalive.github.io/time-toyshop/start.html'
DEFAULT_ZONE = 'America/Los_Angeles'
MAX_DOC_BYTES = 900 * 1024
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_RETRIES = 6
MAX_FIGURE_BYTES = 450 * 1024
TOOL_DIR = Path(__file__).resolve().parent
LEARNING = ('status', 'phase', 'first_repaired_at', 'second_repaired_at',
            'rebreak_at', 'repair_count', 'last_feedback', 'updated_at')
DEFINITIONS = ('question_no', 'prompt', 'answer_spec', 'tags', 'toy_id', 'toy_name',
               'image_parent_only', 'figures')


class CloudError(Exception):
    """Safe, user-facing error; never include request URLs or private codes."""


class CloudConflict(CloudError):
    pass


def dumps(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def normalize_code(value):
    if not isinstance(value, str):
        raise CloudError('家庭连接文件格式不正确。')
    normalized = ''.join(c for c in unicodedata.normalize('NFKC', value)
                         if not c.isspace() and c != '\ufeff' and c != '-'
                         and not '\u2010' <= c <= '\u2015').upper()
    if not normalized or len(normalized) > 200:
        raise CloudError('家庭连接文件格式不正确。')
    return normalized


def new_code():
    value = base64.b32encode(secrets.token_bytes(10)).decode('ascii')
    return '-'.join(value[n:n + 4] for n in range(0, 16, 4))


def new_simple_code():
    """Ten plain digits for manual iPad entry; no separators or leading zero."""
    runs = {sequence[n:n + 5] for sequence in
            ('01234567890123456789', '98765432109876543210') for n in range(10)}
    for _ in range(100):
        value = str(1_000_000_000 + secrets.randbelow(9_000_000_000))
        if (len(set(value)) < 4 or re.search(r'(.)\1{3}', value)
                or any(run in value for run in runs)
                or any(all(value[n] == value[n % size] for n in range(len(value)))
                       for size in range(1, 6))):
            continue
        return value
    raise CloudError('暂时未能生成合适的数字共享码，请重试。')


def family_id(code, namespace='toyshop-v1'):
    digest = hashlib.sha256((namespace + ':' + normalize_code(code)).encode('utf-8')).hexdigest()
    return namespace + '-' + digest


def valid_year(value):
    m = re.fullmatch(r'(\d{4})-(\d{4})', str(value))
    if not m or int(m[2]) != int(m[1]) + 1:
        raise CloudError('学年应类似 2026-2027。')
    return str(value)


def now_stamp(zone=DEFAULT_ZONE):
    return datetime.now(ZoneInfo(zone)).replace(microsecond=0).isoformat()


def milliseconds():
    return int(time.time() * 1000)


def atomic_private_json(path, value):
    """Atomic replace at mode 0600, including when replacing an older file."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(dumps(value) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        os.chmod(path, 0o600)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def engine_call(action, doc=None, **kwargs):
    request = {'action': action, **kwargs}
    if doc is not None:
        request['doc'] = doc
    try:
        result = subprocess.run(['node', str(TOOL_DIR / 'engine-tool.cjs')],
                                input=dumps(request), text=True, capture_output=True,
                                timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise CloudError('本机判题引擎未能运行，请检查 Node.js 是否可用。') from None
    if result.returncode:
        raise CloudError('玩具店记录或操作未通过检查，云端未写入。')
    try:
        output = json.loads(result.stdout)
        if not isinstance(output, dict) or 'result' not in output:
            raise ValueError()
        return output
    except (ValueError, TypeError):
        raise CloudError('本机判题引擎返回了无效记录，云端未写入。') from None


def load_config():
    config = engine_call('config')['result']
    if (not isinstance(config.get('apiKey'), str) or not config['apiKey']
            or not re.fullmatch(r'[a-z][a-z0-9-]{3,62}', str(config.get('projectId', '')))
            or config.get('collection') != 'families'
            or config.get('namespace') != 'toyshop-v1'):
        raise CloudError('云连接配置不完整。')
    return config


def encode_value(value):
    if value is None:
        return {'nullValue': None}
    if isinstance(value, bool):
        return {'booleanValue': value}
    if isinstance(value, int):
        if abs(value) > 2 ** 53 - 1:
            raise CloudError('存档中的整数超出了浏览器可精确读取的范围。')
        return {'integerValue': str(value)}
    if isinstance(value, float):
        if not (-float('inf') < value < float('inf')):
            raise CloudError('存档包含无效数字。')
        return {'doubleValue': value}
    if isinstance(value, str):
        return {'stringValue': value}
    if isinstance(value, list):
        return {'arrayValue': {'values': [encode_value(v) for v in value]}}
    if isinstance(value, dict) and all(isinstance(k, str) for k in value):
        return {'mapValue': {'fields': {k: encode_value(v) for k, v in value.items()}}}
    raise CloudError('存档包含不支持的记录格式。')


def decode_value(value):
    if not isinstance(value, dict):
        raise CloudError('云端返回了无效记录。')
    for field, decoder in (
        ('nullValue', lambda v: None), ('booleanValue', bool),
        ('integerValue', int), ('doubleValue', float), ('stringValue', str),
        ('arrayValue', lambda v: [decode_value(i) for i in v.get('values', [])]),
        ('mapValue', lambda v: {k: decode_value(i) for k, i in v.get('fields', {}).items()}),
    ):
        if field in value:
            try:
                return decoder(value[field])
            except (ValueError, TypeError, AttributeError, RecursionError):
                break
    raise CloudError('云端返回了无法读取的记录。')


@dataclass
class Document:
    state: dict
    update_time: str


class Firestore:
    def __init__(self, config, opener=None, base_url=None):
        self.config = config
        self.opener = opener or urllib.request.urlopen
        project = urllib.parse.quote(config['projectId'], safe='')
        self.base_url = base_url or (
            'https://firestore.googleapis.com/v1/projects/' + project
            + '/databases/(default)/documents/' + config['collection'] + '/')

    def request(self, method, doc_id, params=None, body=None):
        query = {'key': self.config['apiKey'], **(params or {})}
        url = self.base_url + urllib.parse.quote(doc_id, safe='') + '?' + urllib.parse.urlencode(query)
        payload = None if body is None else dumps(body).encode('utf-8')
        if payload is not None and len(payload) > MAX_DOC_BYTES:
            raise CloudError('这一学年存档已超过安全大小，未写入；请先导出保存。历史记录没有裁剪。')
        req = urllib.request.Request(url, data=payload, method=method,
                                     headers={'Content-Type': 'application/json; charset=utf-8'})
        try:
            with self.opener(req, timeout=20) as response:
                raw = response.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise CloudError('云端返回记录过大，请先联系维护。')
            return json.loads(raw)
        except urllib.error.HTTPError as exc:
            if method == 'GET' and exc.code == 404:
                return None
            if exc.code in (409, 412):
                raise CloudConflict('云端刚被另一台设备更新，正在重试。') from None
            # Firestore can also encode a stale updateTime as HTTP 400 with
            # FAILED_PRECONDITION. Inspect the status privately, never its URL.
            if exc.code == 400:
                try:
                    error = json.loads(exc.read(8192))
                    if error.get('error', {}).get('status') == 'FAILED_PRECONDITION':
                        raise CloudConflict('云端刚被另一台设备更新，正在重试。') from None
                except (ValueError, AttributeError):
                    pass
            raise CloudError('云端请求失败（HTTP ' + str(exc.code) + '），没有确认写入成功。') from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise CloudError('云端连接失败或超时，没有确认写入成功；请稍后重试。') from None
        except (ValueError, RecursionError):
            raise CloudError('云端返回了无效记录，没有确认写入成功。') from None

    def get(self, doc_id):
        raw = self.request('GET', doc_id)
        if raw is None:
            return None
        try:
            state = decode_value(raw['fields']['state'])
            update_time = raw['updateTime']
            if not isinstance(state, dict) or not isinstance(update_time, str) or not update_time:
                raise ValueError()
            return Document(state, update_time)
        except (KeyError, TypeError, ValueError):
            raise CloudError('云端存档缺少状态或版本，已停止操作。') from None

    def write(self, doc_id, state, previous):
        params = ({'currentDocument.exists': 'false'} if previous is None else
                  {'currentDocument.updateTime': previous.update_time})
        body = {'fields': {'state': encode_value(state), 'updatedAt': encode_value(milliseconds())}}
        # Also bound the logical document, so its future encoding cannot approach 1 MiB.
        if len(dumps(state).encode('utf-8')) > MAX_DOC_BYTES:
            raise CloudError('这一学年存档已超过安全大小，未写入；历史记录没有裁剪。')
        raw = self.request('PATCH', doc_id, params, body)
        if not isinstance(raw, dict) or not raw.get('updateTime'):
            raise CloudError('云端未确认写入成功，请重新查看状态。')
        return Document(copy.deepcopy(state), raw['updateTime'])

    def mutate(self, doc_id, change):
        """Run a pure transformation afresh after every conflicting write."""
        for _ in range(MAX_RETRIES):
            previous = self.get(doc_id)
            old = previous.state if previous else None
            state, result = change(copy.deepcopy(old))
            if state is None or (previous is not None and state == old):
                return previous, result
            try:
                return self.write(doc_id, state, previous), result
            except CloudConflict:
                continue
        raise CloudError('云端连续发生更新冲突，已停止；请稍后重试。')


def json_column(value, description):
    try:
        return json.loads(value) if isinstance(value, str) else value
    except (ValueError, TypeError):
        raise CloudError('本机' + description + '格式不正确，未同步。') from None


def strip_images(value):
    if isinstance(value, dict):
        return {k: strip_images(v) for k, v in value.items()
                if k not in ('image_file', 'image_url', 'figure_files', 'file', 'path', 'base64', 'src')}
    if isinstance(value, list):
        return [strip_images(v) for v in value]
    return value


def snapshot_from_connection(conn):
    """Read without importing Store (which may migrate schema or refresh timers)."""
    try:
        records = {}
        for table in ('questions', 'attempts', 'events', 'review_rounds'):
            records[table] = [dict(row) for row in conn.execute('SELECT * FROM ' + table + ' ORDER BY rowid')]
        return records
    except sqlite3.DatabaseError:
        raise CloudError('本机题库无法读取或版本不匹配，未修改本机记录。') from None


def snapshot(data_dir):
    db = Path(data_dir) / 'store.sqlite3'
    if not db.is_file():
        raise CloudError('没有找到本机正式题库。')
    conn = sqlite3.connect(db.resolve().as_uri() + '?mode=ro', uri=True, timeout=15)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute('BEGIN')
        return snapshot_from_connection(conn)
    finally:
        conn.close()


def local_years(records):
    years = {valid_year(q['school_year']) for q in records['questions']}
    years.update(valid_year(e['school_year']) for e in records['events'])
    years.update(valid_year(r['school_year']) for r in records['review_rounds'])
    return sorted(years)


def local_year_doc(records, year, zone=DEFAULT_ZONE):
    year = valid_year(year)
    doc = {'schemaVersion': 1, 'school_year': year, 'questions': [], 'attempts': [],
           'events': [], 'review_round': 0, 'time_zone': zone}
    ids = set()
    for original in records['questions']:
        if original['school_year'] != year:
            continue
        q = strip_images(copy.deepcopy(original))
        q['answer_spec'] = json_column(q['answer_spec'], '答案规格')
        q['tags'] = json_column(q['tags'], '标签')
        # Missing means this is a legacy database: preserve cloud-side figures
        # during merge instead of treating an older Mac snapshot as deletion.
        if 'figures' in original:
            q['figures'] = figure_metadata(original['figures'])
        if not isinstance(q.get('prompt'), str) or not q['prompt'].strip():
            raise CloudError('有一道题只有原照片、还没有题目文字；请先补齐文字再同步到 iPad。')
        doc['questions'].append(q)
        ids.add(q['id'])
    for original in records['attempts']:
        if original['question_id'] in ids:
            a = strip_images(copy.deepcopy(original))
            a['submitted'] = json_column(a['submitted'], '作答记录')
            doc['attempts'].append(a)
    for original in records['events']:
        if original['school_year'] == year:
            e = strip_images(copy.deepcopy(original))
            e['details'] = strip_images(json_column(e['details'], '事件记录'))
            doc['events'].append(e)
    for row in records['review_rounds']:
        if row['school_year'] == year:
            doc['review_round'] = row['round']
    return engine_call('validate', doc, year=year)['doc']


def local_figures(value):
    items = json_column(value, '原题配图')
    if not isinstance(items, list) or len(items) > 8:
        raise CloudError('每道题的原题配图应为不超过 8 张的数组。')
    for item in items:
        if (not isinstance(item, dict)
                or not re.fullmatch(r'[a-f0-9]{64}', str(item.get('sha256', '')))
                or item.get('file') not in (item['sha256'] + '.jpg', item['sha256'] + '.png')
                or item.get('mime') not in ('image/jpeg', 'image/png')
                or not isinstance(item.get('alt'), str) or not item['alt'].strip()
                or len(item['alt']) > 300
                or not all(type(item.get(k)) is int and 1 <= item[k] <= 4000 for k in ('width', 'height'))):
            raise CloudError('有一张原题配图记录不完整，请重新裁切录入。')
        if (item['file'].endswith('.jpg')) != (item['mime'] == 'image/jpeg'):
            raise CloudError('原题配图格式与记录不符。')
    return items


def figure_metadata(value):
    return [{'id': item['sha256'], **{k: item[k] for k in ('mime', 'width', 'height', 'alt')}}
            for item in local_figures(value)]


def merge_definitions(remote, local, at=None):
    """Only new questions carry local progress. Existing history is never replaced."""
    if remote is None:
        return copy.deepcopy(local), {'added': len(local['questions']), 'updated': 0, 'answer_corrected': 0}
    year = local['school_year']
    engine_call('validate', remote, year=year)
    at = at or now_stamp(remote.get('time_zone', DEFAULT_ZONE))
    result = {'added': 0, 'updated': 0, 'answer_corrected': 0}
    by_id = {q['id']: q for q in remote['questions']}
    new_ids = set()
    for source in local['questions']:
        target = by_id.get(source['id'])
        if target is None:
            target = strip_images(copy.deepcopy(source))
            remote['questions'].append(target)
            by_id[target['id']] = target
            new_ids.add(target['id'])
            result['added'] += 1
            continue
        changed = [k for k in DEFINITIONS if k in source and target.get(k) != source[k]]
        previous_spec = copy.deepcopy(target.get('answer_spec'))
        for key in changed:
            target[key] = copy.deepcopy(source[key])
        # A deliberately corrected standard answer must reopen the toy; retain
        # its phase, repair count, repair dates and all previous attempts/events.
        if 'answer_spec' in changed:
            target.update(status='broken', last_feedback='', rebreak_at=None)
            remote['events'].append({'id': str(uuid.uuid4()), 'question_id': target['id'],
                'school_year': year, 'kind': 'intake_corrected',
                'details': {'fields': sorted(changed), 'answer_changed': True,
                            'previous_answer_spec': previous_spec,
                            'new_answer_spec': copy.deepcopy(target['answer_spec'])}, 'created_at': at})
            result['answer_corrected'] += 1
        if changed:
            target['updated_at'] = at
            result['updated'] += 1
    # Include a new toy's own history only. Existing toys' local histories may
    # be old Mac copies and must never overwrite or append stale cloud progress.
    remote['attempts'].extend(copy.deepcopy(a) for a in local['attempts'] if a['question_id'] in new_ids)
    remote['events'].extend(copy.deepcopy(e) for e in local['events'] if e.get('question_id') in new_ids)
    return engine_call('validate', remote, year=year)['doc'], result


def root_doc():
    return {'schemaVersion': 1, 'kind': 'toyshop-family', 'years': [], 'time_zone': DEFAULT_ZONE}


def validate_root(value):
    if (not isinstance(value, dict) or value.get('schemaVersion') != 1
            or value.get('kind') != 'toyshop-family' or not isinstance(value.get('years'), list)):
        raise CloudError('这个家庭云档不是当前版本，已停止操作。')
    for year in value['years']:
        valid_year(year)
    return value


class Manager:
    def __init__(self, data_dir, config, client=None):
        self.data_dir = Path(data_dir)
        self.config = config
        self.client = client or Firestore(config)
        self.link_path = self.data_dir / 'cloud-link.json'
        self.link = None
        self.root_id = None

    def connect(self):
        try:
            self.link = json.loads(self.link_path.read_text(encoding='utf-8'))
            if not isinstance(self.link, dict):
                raise ValueError()
            if self.link.get('project_id') != self.config['projectId']:
                raise CloudError('本机家庭连接与发布配置不属于同一个云项目。')
            code_id = family_id(self.link['family_code'], self.config['namespace'])
            self.root_id = self.link.get('family_doc_id', code_id)
            if (not isinstance(self.root_id, str)
                    or not re.fullmatch(re.escape(self.config['namespace']) + r'-[a-f0-9]{64}', self.root_id)):
                raise CloudError('本机家庭云档编号不正确，已停止操作。')
            os.chmod(self.link_path, 0o600)
        except (OSError, ValueError, KeyError, TypeError):
            raise CloudError('请先建立这台 Mac 的家庭云连接。') from None

    def simplify_code(self):
        """Add a short-code alias without copying or modifying any learning data.

        The alias is created with an exists:false precondition and read back
        before the local connection changes. Existing devices may keep using the
        original code. A lost network response leaves the local file unchanged.
        """
        self.connect()
        self.get_root()
        original = self.link_path.read_bytes()
        if json.loads(original) != self.link:
            raise CloudError('家庭连接在操作期间发生变化，请重试。')
        canonical = self.root_id
        alias = {'schemaVersion': 1, 'kind': 'toyshop-family-alias', 'target_id': canonical}
        for _ in range(12):
            code = new_simple_code()
            alias_id = family_id(code, self.config['namespace'])
            if alias_id == canonical or self.client.get(alias_id) is not None:
                continue
            try:
                self.client.write(alias_id, alias, None)
            except CloudConflict:
                # Another family may have claimed the candidate since the GET.
                # Pick another code; never update the existing document.
                continue
            confirmed = self.client.get(alias_id)
            if confirmed is None or confirmed.state != alias:
                raise CloudError('新的数字共享码尚未确认成功，本机连接保持原样。')
            if self.link_path.read_bytes() != original:
                raise CloudError('家庭连接在操作期间发生变化，本机连接未替换；请重试。')
            linked = {**self.link, 'family_code': code, 'family_doc_id': canonical}
            atomic_private_json(self.link_path, linked)
            self.link = linked
            self.root_id = canonical
            return {'ok': True, 'code_length': len(code), 'canonical_preserved': True}
        raise CloudError('暂时未找到可用的数字共享码，本机连接保持原样，请重试。')

    def year_id(self, year):
        return self.root_id + '-' + valid_year(year)

    def get_root(self):
        doc = self.client.get(self.root_id)
        if doc is None:
            raise CloudError('尚未建立家庭云档，请运行 init。')
        validate_root(doc.state)
        return doc

    def get_year(self, year):
        doc = self.client.get(self.year_id(year))
        if doc is None:
            raise CloudError('这个学年尚未同步到云端。')
        engine_call('validate', doc.state, year=year)
        return doc

    def add_year(self, year):
        def change(state):
            state = root_doc() if state is None else validate_root(state)
            state['years'] = sorted(set(state['years']) | {year})
            return state, None
        self.client.mutate(self.root_id, change)

    def upload_figures(self, records, years):
        """Publish immutable private image docs before any question references.

        A failed upload leaves the old year document intact. The only accepted
        source is the local crop directory, never a full original-photo path.
        """
        figures = {}
        directory = (self.data_dir / 'figures').resolve()
        for question in records['questions']:
            if question['school_year'] not in years or 'figures' not in question:
                continue
            for item in local_figures(question['figures']):
                path = (directory / item['file']).resolve()
                if path.parent != directory or not path.is_file() or path.stat().st_size > MAX_FIGURE_BYTES:
                    raise CloudError('原题配图未找到或超过 450 KB，题目未上传新配图。')
                raw = path.read_bytes()
                if hashlib.sha256(raw).hexdigest() != item['sha256']:
                    raise CloudError('原题配图校验不一致，题目未上传新配图。')
                if not (raw.startswith(b'\xff\xd8') if item['mime'] == 'image/jpeg'
                        else raw.startswith(b'\x89PNG\r\n\x1a\n')):
                    raise CloudError('原题配图不是有效的 JPEG 或 PNG。')
                figures[item['sha256']] = {'schemaVersion': 1, 'kind': 'toyshop-image',
                    'sha256': item['sha256'], 'mime': item['mime'],
                    'base64': base64.b64encode(raw).decode('ascii'),
                    'width': item['width'], 'height': item['height']}
        uploaded = 0
        for digest, state in figures.items():
            def create_only(old, state=state):
                if old is not None and old != state:
                    raise CloudError('云端原题配图校验不一致，未覆盖已有图片。')
                return (state if old is None else old), old is None
            _, created = self.client.mutate(self.root_id + '-img-' + digest, create_only)
            uploaded += int(created)
        return uploaded

    def init(self, site_url=DEFAULT_SITE):
        records = snapshot(self.data_dir)
        # Validate every local document before creating or linking anything.
        docs = {year: local_year_doc(records, year) for year in local_years(records)}
        if not self.link_path.exists():
            parsed = urllib.parse.urlsplit(site_url)
            if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
                raise CloudError('iPad 游戏入口必须是有效的 HTTPS 网址。')
            atomic_private_json(self.link_path, {'family_code': new_code(),
                                'project_id': self.config['projectId'], 'site_url': site_url})
        self.connect()
        self.client.mutate(self.root_id, lambda old: (root_doc() if old is None else validate_root(old), None))
        uploaded_figures = self.upload_figures(records, docs)
        created = 0
        for year, local in docs.items():
            def create_only(old, local=local, year=year):
                if old is not None:
                    engine_call('validate', old, year=year)
                return (local if old is None else old), old is None
            _, was_created = self.client.mutate(self.year_id(year), create_only)
            created += int(was_created)
            self.add_year(year)
        return {'ok': True, 'created_years': created, 'local_years': len(docs), 'uploaded_figures': uploaded_figures,
                'message': '家庭连接已保存在本机私有文件；已有云端学习进度保持原样。'}

    def push(self, year=None):
        self.connect()
        self.get_root()
        records = snapshot(self.data_dir)
        years = [valid_year(year)] if year else local_years(records)
        docs = {y: local_year_doc(records, y) for y in years}
        uploaded_figures = self.upload_figures(records, years)
        totals = {'added': 0, 'updated': 0, 'answer_corrected': 0}
        for y, local in docs.items():
            _, result = self.client.mutate(self.year_id(y), lambda old: merge_definitions(old, local))
            self.add_year(y)
            for key in totals:
                totals[key] += result[key]
        return {'ok': True, 'years': years, 'uploaded_figures': uploaded_figures, **totals}

    def status(self):
        self.connect()
        root = self.get_root()
        summaries = []
        for year in root.state['years']:
            state = self.get_year(year).state
            counts = Counter(q['status'] for q in state['questions'])
            summaries.append({'school_year': year, 'total': len(state['questions']),
                'broken': counts['broken'], 'repaired': counts['repaired'],
                'awaiting_parent': counts['awaiting_parent'],
                'attempts': len(state['attempts']), 'events': len(state['events']),
                'review_round': state['review_round']})
        return {'ok': True, 'years': summaries}

    def parent_operation(self, action, year=None, qid=None, confirmed=False):
        self.connect()
        root = self.get_root()
        if action == 'review':
            if not confirmed:
                raise CloudError('总复习需要明确确认：--confirmation 开始总复习。')
            if year is None:
                year = engine_call('school-year', time_zone=root.state.get('time_zone', DEFAULT_ZONE))['result']['school_year']
            years = [valid_year(year)]
        elif action == 'parent-ready':
            if not qid:
                raise CloudError('请指定已经由家长讲过的题目编号。')
            years = [valid_year(year)] if year else root.state['years']
        else:
            raise CloudError('不支持这个家长操作。')
        found = []
        for y in years:
            doc = self.get_year(y)
            if action == 'review' or any(q['id'] == qid for q in doc.state['questions']):
                found.append(y)
        if len(found) != 1:
            raise CloudError('没有找到唯一对应的学年或题目。')
        y = found[0]
        def change(old):
            if old is None:
                raise CloudError('这个学年云档已不存在，未操作。')
            # Match the local Store: due toys are refreshed before parent actions.
            refreshed = engine_call('refresh', old, year=y)
            output = engine_call(action, refreshed['doc'], year=y, id=qid)
            return output['doc'], output['result']
        _, result = self.client.mutate(self.year_id(y), change)
        return {'ok': True, 'school_year': y, 'result': result}

    def export(self, out):
        self.connect()
        root = self.get_root()
        years = {year: self.get_year(year) for year in root.state['years']}
        figures = {}
        for document in years.values():
            for question in document.state['questions']:
                for meta in question.get('figures', []):
                    digest = meta['id']
                    if digest in figures:
                        continue
                    picture = self.client.get(self.root_id + '-img-' + digest)
                    if picture is None:
                        raise CloudError('云端有一张原题配图未找到，未导出不完整的存档。')
                    state = picture.state
                    try:
                        raw = base64.b64decode(state['base64'], validate=True)
                    except (KeyError, TypeError, ValueError):
                        raise CloudError('云端原题配图未通过检查，未导出不完整的存档。') from None
                    if (state.get('kind') != 'toyshop-image' or state.get('schemaVersion') != 1
                            or state.get('sha256') != digest or len(raw) > MAX_FIGURE_BYTES
                            or hashlib.sha256(raw).hexdigest() != digest
                            or any(state.get(k) != meta.get(k) for k in ('mime', 'width', 'height'))):
                        raise CloudError('云端原题配图未通过检查，未导出不完整的存档。')
                    figures[digest] = state
        bundle = {'format': 'toyshop-cloud-export-v1', 'exported_at': now_stamp(),
                  'root': root.state, 'years': {y: d.state for y, d in years.items()},
                  'figures': figures}
        # Recheck versions so an export does not silently combine changing snapshots.
        self.check_versions(root, years)
        atomic_private_json(out, bundle)
        return {'ok': True, 'years': len(years), 'message': '完整云档已保存到指定的本机文件。'}

    def check_versions(self, root, years):
        again = self.client.get(self.root_id)
        if again is None or again.update_time != root.update_time:
            raise CloudError('读取期间家庭云档发生变化，请重新执行。')
        for year, doc in years.items():
            again = self.client.get(self.year_id(year))
            if again is None or again.update_time != doc.update_time:
                raise CloudError('读取期间 iPad 学习进度发生变化，请重新执行。')

    def pull(self, year=None):
        self.connect()
        before = snapshot(self.data_dir)
        root = self.get_root()
        selected = [valid_year(year)] if year else root.state['years']
        years = {y: self.get_year(y) for y in selected}
        self.check_versions(root, years)
        return apply_pull(self.data_dir, before, {y: d.state for y, d in years.items()})


def timestamp(value):
    if not value:
        return float('-inf')
    try:
        dt = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
        if dt.tzinfo is None:
            raise ValueError()
        return dt.timestamp()
    except (ValueError, TypeError, OverflowError):
        raise CloudError('学习记录有无效日期，本机未更新。') from None


def history_key(row, table):
    def canonical(value, label):
        return json.dumps(json_column(value, label), sort_keys=True, ensure_ascii=False,
                          separators=(',', ':'), allow_nan=False)
    if table == 'attempts':
        return (row['question_id'], row['phase'], canonical(row['submitted'], '作答记录'),
                row['correct'], timestamp(row['created_at']))
    return (row.get('question_id'), row['school_year'], row['kind'],
            canonical(row['details'], '事件记录'), timestamp(row['created_at']))


def apply_pull(data_dir, before, years):
    """Atomic SQLite update, no migrations/deletes/replacement of intake definitions.

    Compare the entire local snapshot under BEGIN IMMEDIATE to detect a local app
    writing since network reads started. Newer local question progress is retained.
    UUID cloud history maps into SQLite's existing integer IDs by content and
    occurrence counts, making repeated pulls idempotent without altering schema.
    """
    db = Path(data_dir) / 'store.sqlite3'
    if not db.is_file():
        raise CloudError('没有找到本机正式题库。')
    conn = sqlite3.connect(db.resolve().as_uri() + '?mode=rw', uri=True, timeout=15)
    conn.row_factory = sqlite3.Row
    updated = 0
    skipped = 0
    inserted = {'attempts': 0, 'events': 0}
    try:
        conn.execute('PRAGMA foreign_keys=ON')
        conn.execute('BEGIN IMMEDIATE')
        current = snapshot_from_connection(conn)
        if current != before:
            raise CloudError('同步读取期间本机记录有变化，本机未更新；请重新执行。')
        local = {q['id']: q for q in current['questions']}
        for year, state in years.items():
            valid_year(year)
            if state.get('school_year') != year:
                raise CloudError('远程学年与题目不匹配，本机未更新。')
            for remote in state['questions']:
                q = local.get(remote['id'])
                if q is None or q['school_year'] != year:
                    continue
                # Do not apply progress that was graded against another answer.
                if json_column(q['answer_spec'], '答案规格') != remote['answer_spec']:
                    skipped += 1
                    continue
                if timestamp(q['updated_at']) > timestamp(remote['updated_at']):
                    skipped += 1
                    continue
                values = [remote.get(k) for k in LEARNING]
                if any(q.get(k) != remote.get(k) for k in LEARNING):
                    conn.execute('UPDATE questions SET ' + ','.join(k + '=?' for k in LEARNING) + ' WHERE id=?',
                                 [*values, q['id']])
                    updated += 1
            for table in ('attempts', 'events'):
                existing = Counter(history_key(row, table) for row in current[table])
                seen = Counter()
                for remote in state[table]:
                    qid = remote.get('question_id')
                    if qid is not None and (qid not in local or local[qid]['school_year'] != year):
                        continue
                    if table == 'attempts' and qid is None:
                        continue
                    if table == 'events' and remote.get('school_year') != year:
                        raise CloudError('事件学年不匹配，本机未更新。')
                    key = history_key(remote, table)
                    seen[key] += 1
                    if seen[key] <= existing[key]:
                        continue
                    if table == 'attempts':
                        conn.execute('INSERT INTO attempts(question_id,phase,submitted,correct,created_at) VALUES(?,?,?,?,?)',
                            (qid, remote['phase'], dumps(remote['submitted']), remote['correct'], remote['created_at']))
                    else:
                        conn.execute('INSERT INTO events(question_id,school_year,kind,details,created_at) VALUES(?,?,?,?,?)',
                            (qid, year, remote['kind'], dumps(remote['details']), remote['created_at']))
                    inserted[table] += 1
            # Preserve an existing higher local review round; never rewrite tables.
            conn.execute('INSERT INTO review_rounds(school_year,round) VALUES(?,?) '
                         'ON CONFLICT(school_year) DO UPDATE SET round=MAX(round,excluded.round)',
                         (year, state['review_round']))
        conn.commit()
    except sqlite3.DatabaseError:
        conn.rollback()
        raise CloudError('本机题库同步失败，事务已撤回，没有更改表结构。') from None
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()
    return {'ok': True, 'updated': updated, 'skipped_local_newer_or_answer_changed': skipped,
            'added_attempts': inserted['attempts'], 'added_events': inserted['events'],
            'message': '已同步相同题号的云端学习进度；原照片、录题内容和本机历史均保留。'}


def parser():
    p = argparse.ArgumentParser(description='数学时光玩具店：Mac 录题与 iPad 家庭云档同步')
    p.add_argument('--data-dir', type=Path, default=DEFAULT_DATA, help='本机正式题库所在文件夹')
    p.add_argument('--site-url', default=DEFAULT_SITE, help='首次连接时记录的 iPad HTTPS 入口')
    sub = p.add_subparsers(dest='command', required=True)
    sub.add_parser('init', help='创建私有家庭连接及尚不存在的学年；不覆盖已有云档')
    for name, help_text in [('push', '把本机录题定义同步到云端，保留云端学习进度'),
                            ('pull', '把云端学习状态与历史同步回本机相同题号')]:
        s = sub.add_parser(name, help=help_text)
        s.add_argument('--year')
    sub.add_parser('status', help='只显示学年和学习数量')
    sub.add_parser('simplify-code', help='换为十位纯数字共享码，保留同一家小店及全部进度')
    ready = sub.add_parser('parent-ready', help='家长已讲过，允许再次修复这一题')
    ready.add_argument('id')
    ready.add_argument('--year')
    review = sub.add_parser('review', help='将指定学年全部玩具转入总复习')
    review.add_argument('--year', help='省略时使用家庭云档时区的当前学年')
    review.add_argument('--confirm', action='store_true', help='明确确认开始这个学年的总复习')
    review.add_argument('--confirmation', help='明确输入：开始总复习')
    export = sub.add_parser('export', help='导出完整云档到私有本机 JSON 文件')
    export.add_argument('--out', type=Path, required=True)
    # Also accept these shared flags after a command for natural CLI usage.
    for command in sub.choices.values():
        command.add_argument('--data-dir', type=Path, default=argparse.SUPPRESS,
                             help=argparse.SUPPRESS)
        command.add_argument('--site-url', default=argparse.SUPPRESS, help=argparse.SUPPRESS)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        # Reject missing review confirmation before any network or config reads.
        if args.command == 'review' and not (args.confirm or args.confirmation == '开始总复习'):
            raise CloudError('总复习需要明确确认：--confirmation 开始总复习。')
        manager = Manager(args.data_dir, load_config())
        if args.command == 'init':
            result = manager.init(args.site_url)
        elif args.command in ('push', 'pull'):
            result = getattr(manager, args.command)(args.year)
        elif args.command == 'status':
            result = manager.status()
        elif args.command == 'simplify-code':
            result = manager.simplify_code()
        elif args.command == 'parent-ready':
            result = manager.parent_operation('parent-ready', args.year, args.id)
        elif args.command == 'review':
            result = manager.parent_operation('review', args.year,
                                              confirmed=args.confirm or args.confirmation == '开始总复习')
        else:
            result = manager.export(args.out)
        print(dumps(result))
        return 0
    except CloudError as exc:
        print('操作未完成：' + str(exc), file=sys.stderr)
        return 1
    except Exception:
        # Keep unexpected transport/SQLite details and private document IDs out
        # of the public terminal while still returning an explicit failure.
        print('操作未完成：连接文件或题库格式异常，请检查；没有确认同步成功。', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

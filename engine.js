'use strict';

// Pure state transitions. The Firestore adapter owns transactions and persistence.
(function (root) {
  const DEFAULT_ZONE = 'America/Los_Angeles';
  const STATES = new Set(['broken', 'repaired', 'awaiting_parent']);
  const PHASES = new Set(['initial', 'weekly', 'settled', 'review']);
  const FIGURE_KEYS = ['id', 'mime', 'width', 'height', 'alt'];
  const PUBLIC_KEYS = ['id', 'question_no', 'prompt', 'school_year', 'toy_id', 'toy_name',
    'status', 'phase', 'first_repaired_at', 'second_repaired_at', 'rebreak_at',
    'repair_count', 'last_feedback', 'created_at', 'updated_at'];
  const NOTE = '占比的分母为本学年全部题目；同题可有多个标签，因此比例之和可能超过100%。标签来自录入记录，未标注不等于没有该问题。';
  const clone = value => JSON.parse(JSON.stringify(value));
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const pad = (value, width = 2) => String(value).padStart(width, '0');

  function validYear(value) {
    const m = /^(\d{4})-(\d{4})$/.exec(String(value));
    if (!m || Number(m[2]) !== Number(m[1]) + 1) throw new Error('学年格式应为 2026-2027，且相邻两年连续。');
    return String(value);
  }
  function clock(value, fallbackZone = DEFAULT_ZONE) {
    const opts = object(value) && !(value instanceof Date) ? value : {now: value};
    const date = opts.now === undefined ? new Date() : new Date(opts.now);
    if (!Number.isFinite(date.getTime())) throw new Error('日期格式不正确。');
    const zone = opts.timeZone || opts.time_zone || fallbackZone;
    // Validate the time zone even when no date formatting would otherwise be needed.
    new Intl.DateTimeFormat('en', {timeZone: zone}).format(date);
    const rounded = new Date(Math.floor(date.getTime() / 1000) * 1000);
    return {date:rounded, zone, now:rounded, timeZone:zone};
  }
  function parts(date, zone) {
    const values = new Intl.DateTimeFormat('en-CA', {timeZone: zone, year:'numeric', month:'2-digit',
      day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'}).formatToParts(date);
    return Object.fromEntries(values.filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
  }
  function wallMillis(p) { return Date.UTC(p.year, p.month - 1, p.day, p.hour || 0, p.minute || 0, p.second || 0); }
  function offsetMillis(date, zone) { return wallMillis(parts(date, zone)) - date.getTime(); }
  function stamp(date, zone) {
    const p = parts(date, zone), offset = offsetMillis(date, zone) / 60000;
    const sign = offset < 0 ? '-' : '+';
    return `${pad(p.year,4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}` +
      `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  }
  function schoolYear(now, timeZone = DEFAULT_ZONE) {
    const {date, zone} = clock(now, timeZone), p = parts(date, zone);
    const start = p.month >= 9 ? p.year : p.year - 1;
    return `${start}-${start + 1}`;
  }
  function calendarDaysAfter(date, days, zone) {
    const p = parts(date, zone);
    const target = Date.UTC(p.year, p.month - 1, p.day + days, p.hour, p.minute, p.second);
    let guess = target - offsetMillis(date, zone);
    const seen = new Set();
    // Calendar-day addition matches Python's aware datetime + timedelta(days=7),
    // including a week spanning a daylight-saving clock change.
    for (let i = 0; i < 6; i++) {
      if (seen.has(guess)) return new Date(Math.max(...seen));
      seen.add(guess);
      const delta = target - wallMillis(parts(new Date(guess), zone));
      if (!delta) return new Date(guess);
      guess += delta;
    }
    return new Date(guess);
  }
  function uuid() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    if (root.crypto && typeof root.crypto.getRandomValues === 'function') {
      return Array.from(root.crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2,'0')).join('');
    }
    // The identifier only distinguishes audit rows; it is not an access credential.
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  }
  function figuresOf(q, strict = false) {
    if (!own(q, 'figures')) return [];
    if (!Array.isArray(q.figures) || q.figures.length > 8) throw new Error('原题配图记录格式不正确。');
    return q.figures.map(figure => {
      if (!object(figure) || typeof figure.id !== 'string' || !/^[a-f0-9]{64}$/.test(figure.id) ||
          !['image/jpeg', 'image/png'].includes(figure.mime) ||
          !Number.isInteger(figure.width) || figure.width < 1 || figure.width > 4000 ||
          !Number.isInteger(figure.height) || figure.height < 1 || figure.height > 4000 ||
          typeof figure.alt !== 'string' || !figure.alt.trim() || figure.alt.length > 300 ||
          (strict && Object.keys(figure).some(key => !FIGURE_KEYS.includes(key)))) {
        throw new Error('原题配图记录格式不正确。');
      }
      // Only references to private family image documents belong in child state.
      // Worksheet paths, embedded image bytes and arbitrary URLs never propagate.
      return Object.fromEntries(FIGURE_KEYS.map(key => [key, figure[key]]));
    });
  }
  function validateYearDoc(doc, expectedYear) {
    if (!object(doc)) throw new Error('玩具店记录格式不正确。');
    if (doc.schemaVersion !== 1) throw new Error('玩具店存档版本不匹配。');
    validYear(doc.school_year);
    if (expectedYear !== undefined && doc.school_year !== validYear(expectedYear)) throw new Error('玩具店存档的学年不匹配。');
    if (!Array.isArray(doc.questions)) throw new Error('玩具店缺少题目记录。');
    if (!Array.isArray(doc.attempts) || !Array.isArray(doc.events)) throw new Error('玩具店缺少作答或修复历史。');
    if (!Number.isInteger(doc.review_round) || doc.review_round < 0) throw new Error('玩具店复习轮次格式不正确。');
    const ids = new Set();
    for (const q of doc.questions) {
      if (!object(q) || typeof q.id !== 'string' || !q.id || ids.has(q.id) || !STATES.has(q.status) || !PHASES.has(q.phase)) {
        throw new Error('有一件玩具的记录格式不正确。');
      }
      ids.add(q.id);
      if (q.school_year && q.school_year !== doc.school_year) throw new Error('题目学年与存档不匹配。');
      specOf(q);
      figuresOf(q, true);
    }
    return true;
  }
  function ensureDoc(doc) { validateYearDoc(doc); return doc; }
  function createYearDoc(year, opts = {}) {
    const {date, zone} = clock(opts);
    return {schemaVersion:1, school_year:validYear(year || schoolYear(date, zone)), questions:[],
      attempts:[], events:[], review_round:0, time_zone:zone};
  }
  function event(doc, qid, kind, details, at) {
    doc.events.push({id:uuid(), question_id:qid, school_year:doc.school_year, kind,
      details:clone(details || {}), created_at:at});
  }
  function refresh(doc, now) {
    ensureDoc(doc);
    const {date, zone} = clock(now, doc.time_zone || DEFAULT_ZONE), at = stamp(date, zone);
    let changed = false;
    for (const q of doc.questions) {
      if (q.phase !== 'initial' || q.status !== 'repaired' || !q.rebreak_at) continue;
      const due = new Date(q.rebreak_at);
      if (!Number.isFinite(due.getTime())) throw new Error('玩具的复习日期格式不正确。');
      if (due <= date) {
        Object.assign(q, {phase:'weekly', status:'broken', last_feedback:'', updated_at:at});
        event(doc, q.id, 'weekly_rebreak', {}, at);
        changed = true;
      }
    }
    return changed;
  }
  function specOf(q) {
    const spec = typeof q.answer_spec === 'string' ? JSON.parse(q.answer_spec) : q.answer_spec;
    if (!object(spec)) throw new Error('题目缺少判题配置。');
    return spec;
  }
  function tagsOf(q) {
    const tags = typeof q.tags === 'string' ? JSON.parse(q.tags) : q.tags;
    return Array.isArray(tags) ? tags : [];
  }
  function fields(spec) {
    if (spec.type === 'fields') return spec.fields.map(f => ({key:f.key, label:f.label || f.key, placeholder:'请输入答案'}));
    let placeholder = '请输入答案';
    if (spec.type === 'unordered') placeholder = '多个答案请用逗号分隔';
    else if (spec.type === 'number') {
      placeholder = spec.format === 'fraction' ? '请用分数填写，例如1/2' : '支持整数、小数、分数';
      if (spec.unit) placeholder += '，单位：' + spec.unit;
    }
    return [{key:'answer', label:'你的答案', placeholder}];
  }
  function publicQuestion(q, parent = false) {
    const spec = specOf(q), out = {};
    for (const key of PUBLIC_KEYS) if (own(q, key)) out[key] = clone(q[key]);
    // Uploaded worksheets stay on the parent's Mac. Never propagate their paths.
    if (own(q, 'figures')) out.figures = figuresOf(q);
    out.awaiting_parent = q.status === 'awaiting_parent';
    out.answer_fields = fields(spec);
    out.input_kind = spec.type === 'choice' ? 'choice' : 'fields';
    out.choices = spec.type === 'choice' ? clone(spec.choices || []) : [];
    if (parent) {
      out.answer_spec = clone(spec);
      out.tags = clone(tagsOf(q));
      out.image_parent_only = true;
    }
    return out;
  }
  function getState(doc, opts = {}) {
    ensureDoc(doc);
    const time = clock(opts.now, opts.timeZone || doc.time_zone || DEFAULT_ZONE);
    refresh(doc, time);
    const current = validYear(opts.currentYear || schoolYear(time.date, time.zone));
    const rows = doc.questions.filter(q => !q.school_year || q.school_year === doc.school_year)
      .slice().sort((a,b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.id.localeCompare(b.id));
    const counts = {total:rows.length, broken:0, repaired:0, awaiting_parent:0};
    for (const q of rows) counts[q.status]++;
    const years = new Set([doc.school_year, current, ...(opts.schoolYears || [])]);
    const out = {school_year:doc.school_year, current_school_year:current,
      school_years:[...years].map(validYear).sort().reverse(), review_round:doc.review_round,
      questions:rows.map(q => publicQuestion(q, !!opts.parent)), counts, demo:!!opts.demo};
    if (opts.parent) {
      const tags = new Map(); let tagged = 0;
      for (const q of rows) {
        const qs = tagsOf(q); if (qs.length) tagged++;
        for (const tag of qs) tags.set(tag, (tags.get(tag) || 0) + 1);
      }
      const distribution = [...tags].map(([tag,count]) => ({tag,count,percentage:Math.round(1000 * count / rows.length) / 10}))
        .sort((a,b) => b.count - a.count || String(a.tag).localeCompare(String(b.tag)));
      const ids = new Set(rows.map(q => q.id));
      const attempts = doc.attempts.filter(a => ids.has(a.question_id) && a.correct !== null && a.correct !== undefined);
      out.statistics = {sample_size:rows.length, tagged_count:tagged, untagged_count:rows.length-tagged,
        ready_for_summary:rows.length >= 100, tag_distribution:distribution, tags:clone(distribution),
        answer_attempts:attempts.length, correct_attempts:attempts.filter(a => a.correct === true || a.correct === 1).length,
        repair_count:rows.reduce((n,q) => n + (Number(q.repair_count) || 0),0), note:NOTE};
    }
    return out;
  }
  function findQuestion(doc, id) {
    const q = doc.questions.find(item => item.id === String(id));
    if (!q) throw new Error('没有找到这道题。');
    return q;
  }
  function grader() {
    if (root.ToyJudge && typeof root.ToyJudge.gradeAnswer === 'function') return root.ToyJudge.gradeAnswer;
    if (typeof require === 'function') return require('./judge.js').gradeAnswer;
    throw new Error('判题工具还没有准备好，请刷新后重试。');
  }
  function answer(doc, id, answers, now) {
    if (!object(answers)) throw new Error('answers 应为答案字段对象。');
    if (JSON.stringify(answers).length > 16000) throw new Error('答案过长。');
    ensureDoc(doc);
    const time = clock(now, doc.time_zone || DEFAULT_ZONE), at = stamp(time.date,time.zone);
    refresh(doc, time);
    const q = findQuestion(doc,id);
    if (q.status === 'repaired') return {correct:true, feedback:'这件玩具已经修好，安心放在架子上。', duplicate:true,
      status:'repaired', question:publicQuestion(q)};
    if (q.status === 'awaiting_parent') return {correct:null, feedback:'这件玩具先等家长讲过，再回来修。',
      status:'awaiting_parent', question:publicQuestion(q)};
    const result = grader()(specOf(q),answers), correct = result.correct;
    if (correct !== true && correct !== false && correct !== null) throw new Error('判题结果无效。');
    doc.attempts.push({id:uuid(), question_id:q.id, phase:q.phase, submitted:clone(answers),
      correct:correct === null ? null : Number(correct), created_at:at});
    let feedback;
    if (correct === true) {
      const oldPhase = q.phase;
      if (oldPhase === 'initial') {
        q.first_repaired_at = at;
        q.rebreak_at = stamp(calendarDaysAfter(time.date,7,time.zone),time.zone);
      } else if (oldPhase === 'weekly') {
        q.second_repaired_at = at; q.phase = 'settled'; q.rebreak_at = null;
      } else if (oldPhase === 'review') q.rebreak_at = null;
      q.repair_count = (Number(q.repair_count) || 0) + 1;
      q.status = 'repaired'; feedback = '修好了！把它放回玩具架吧。';
      event(doc,q.id,'repair',{phase:oldPhase},at);
    } else if (correct === false) {
      q.status = 'awaiting_parent'; feedback = '这件玩具先留在工作台，等家长讲过再回来。';
      event(doc,q.id,'awaiting_parent',{},at);
    } else feedback = result.feedback || '这个答案格式暂时无法判断，请检查后再提交。';
    q.last_feedback = feedback; q.updated_at = at;
    return {correct, feedback, status:q.status, question:publicQuestion(q)};
  }
  function parentReady(doc, id, now) {
    ensureDoc(doc);
    const time = clock(now,doc.time_zone || DEFAULT_ZONE), q = findQuestion(doc,id);
    if (q.status === 'awaiting_parent') {
      const at = stamp(time.date,time.zone);
      Object.assign(q,{status:'broken',last_feedback:'',updated_at:at});
      event(doc,q.id,'parent_ready',{},at);
    }
    return {ok:true};
  }
  function startReview(doc, now) {
    ensureDoc(doc);
    const time = clock(now,doc.time_zone || DEFAULT_ZONE), at = stamp(time.date,time.zone);
    const rows = doc.questions.filter(q => !q.school_year || q.school_year === doc.school_year);
    if (!rows.length) throw new Error('这个学年还没有玩具，可以先录入题目。');
    doc.review_round++;
    for (const q of rows) Object.assign(q,{phase:'review',status:'broken',rebreak_at:null,last_feedback:'',updated_at:at});
    event(doc,null,'review_started',{round:doc.review_round},at);
    return {ok:true,review_round:doc.review_round};
  }
  const api = {DEFAULT_ZONE, validYear, validateYearDoc, createYearDoc, schoolYear, refresh, publicQuestion, getState, answer, parentReady, startReview};
  root.ToyEngine = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);

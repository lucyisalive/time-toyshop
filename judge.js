/* Exact, bounded browser grading. No eval, network requests or answer-bearing feedback. */
(function (root) {
  'use strict';
  const CORRECT_FEEDBACK = '修好了！把它放回玩具架吧。';
  const WRONG_FEEDBACK = '这件玩具先放一放，等家长讲过再来修。';
  const FORMAT_FEEDBACK = '这个填写方式暂时无法判断，请检查后再提交。';
  const RESULT_FEEDBACK = '请填写计算结果。';
  const FRACTION_FEEDBACK = '请用分数填写（例如1/2）';
  const MAX_INPUT = 256, MAX_TEXT = 512, MAX_DIGITS = 40, MAX_BITS = 512;
  class AnswerFormatError extends Error {}
  class ResultRequiredError extends AnswerFormatError {}
  class FractionRequiredError extends AnswerFormatError {}
  const dictionary = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  function clean(value, limit = MAX_INPUT) {
    if (!['string', 'number'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) throw new AnswerFormatError('请输入答案');
    const text = String(value).normalize('NFKC').trim();
    if (!text || text.length > limit) throw new AnswerFormatError('答案为空或过长');
    return text.replace(/[×✕·]/g, '*').replace(/÷/g, '/').replace(/[−–﹣]/g, '-').replace(/⁄/g, '/').replace(/﹢/g, '+').replace(/％/g, '%');
  }
  const abs = n => n < 0n ? -n : n;
  function gcd(a, b) { a = abs(a); b = abs(b); while (b) [a, b] = [b, a % b]; return a; }
  function fraction(n, d = 1n) {
    if (!d) throw new AnswerFormatError('分母不能为零');
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d); n /= g; d /= g;
    if (abs(n).toString(2).length > MAX_BITS || d.toString(2).length > MAX_BITS) throw new AnswerFormatError('计算超出本题支持范围');
    return { n, d };
  }
  const add = (a, b) => fraction(a.n * b.d + b.n * a.d, a.d * b.d);
  const neg = a => fraction(-a.n, a.d);
  const sub = (a, b) => add(a, neg(b));
  const mul = (a, b) => fraction(a.n * b.n, a.d * b.d);
  const div = (a, b) => fraction(a.n * b.d, a.d * b.n);
  const string = a => a.d === 1n ? String(a.n) : a.n + '/' + a.d;
  const equal = (a, b) => a.n === b.n && a.d === b.d;
  const le = (a, b) => a.n * b.d <= b.n * a.d;
  function decimal(text) {
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) throw new AnswerFormatError('数字格式不正确');
    const [whole, tail = ''] = text.split('.');
    return fraction(BigInt((whole || '0') + tail), 10n ** BigInt(tail.length));
  }
  function numberExpression(raw, allowExpression = true) {
    if (!allowExpression && typeof raw === 'string' && raw.includes('÷')) throw new ResultRequiredError();
    let text = clean(raw);
    const mixed = text.match(/^([+-]?)(\d+)\s*(?:又|\s)\s*(\d+)\s*\/\s*(\d+)$/);
    if (mixed) {
      const [, sign, whole, num, den] = mixed;
      if ([whole, num, den].some(s => s.length > MAX_DIGITS) || BigInt(den) === 0n || BigInt(num) >= BigInt(den)) throw new AnswerFormatError('带分数格式不明确');
      const value = add(fraction(BigInt(whole)), fraction(BigInt(num), BigInt(den)));
      return sign === '-' ? neg(value) : value;
    }
    if (/\d\s+\d/.test(text)) throw new AnswerFormatError('相邻数字间的空格含义不明确');
    text = text.replace(/\s+/g, '');
    if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)) text = text.replace(/,/g, '');
    text = text.replace(/\^/g, '**');
    // Prefix capture avoids lookbehind, which is unavailable on older iPad Safari.
    text = text.replace(/(^|[^\w.])((?:\d+(?:\.\d*)?|\.\d+))%/g, '$1($2/100)');
    for (let i = 0; i < 8; i++) { const next = text.replace(/(\([^()]*\))%/g, '($1/100)'); if (next === text) break; text = next; }
    if (!/^[\d.()+*/-]+$/.test(text) || text.includes('//') || (text.match(/\*\*/g) || []).length > 3) throw new AnswerFormatError('不支持此算式');
    if ((text.match(/\d+/g) || []).some(s => s.length > MAX_DIGITS)) throw new AnswerFormatError('数字过长');
    let nesting = 0;
    for (const c of text) { if (c === '(') nesting++; if (c === ')') nesting--; if (nesting > 24 || nesting < 0) throw new AnswerFormatError('括号格式不正确'); }
    if (nesting) throw new AnswerFormatError('括号格式不正确');
    const tokens = text.match(/\*\*|(?:\d+(?:\.\d*)?|\.\d+)|[()+*/-]/g) || [];
    if (tokens.join('') !== text || tokens.length > 128) throw new AnswerFormatError('算式过长或格式不正确');
    let at = 0, nodes = 0;
    const node = (kind, args) => { if (++nodes > 128) throw new AnswerFormatError('算式过长'); return { kind, ...args }; };
    function atom(depth) {
      if (depth > 24) throw new AnswerFormatError('算式层数过多');
      const t = tokens[at++];
      if (t === '(') { const v = expression(depth + 1); if (tokens[at++] !== ')') throw new AnswerFormatError('括号不完整'); return v; }
      if (!t || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(t)) throw new AnswerFormatError('缺少数值');
      return node('literal', { value: decimal(t) });
    }
    function power(depth) { let a = atom(depth); if (tokens[at] === '**') { at++; a = node('binary', { op: '**', left: a, right: unary(depth + 1) }); } return a; }
    function unary(depth) {
      if (depth > 24) throw new AnswerFormatError('算式层数过多');
      if (tokens[at] === '+' || tokens[at] === '-') { const op = tokens[at++]; return node('unary', { op, value: unary(depth + 1) }); }
      return power(depth);
    }
    function product(depth) { let a = unary(depth); while (tokens[at] === '*' || tokens[at] === '/') { const op = tokens[at++]; a = node('binary', { op, left: a, right: unary(depth) }); } return a; }
    function expression(depth) { let a = product(depth); while (tokens[at] === '+' || tokens[at] === '-') { const op = tokens[at++]; a = node('binary', { op, left: a, right: product(depth) }); } return a; }
    const tree = expression(0);
    if (at !== tokens.length) throw new AnswerFormatError('算式不完整');
    function literal(n) { return n.kind === 'literal' || (n.kind === 'unary' && literal(n.value)); }
    function result(n) { return literal(n) || (n.kind === 'unary' && result(n.value)) || (n.kind === 'binary' && n.op === '/' && literal(n.left) && literal(n.right)); }
    if (!allowExpression && !result(tree)) throw new ResultRequiredError();
    function visit(n, depth = 0) {
      if (depth > 24) throw new AnswerFormatError('算式层数过多');
      if (n.kind === 'literal') return n.value;
      if (n.kind === 'unary') { const a = visit(n.value, depth + 1); return n.op === '-' ? neg(a) : a; }
      const a = visit(n.left, depth + 1), b = visit(n.right, depth + 1);
      if (n.op === '+') return add(a, b);
      if (n.op === '-') return sub(a, b);
      if (n.op === '*') return mul(a, b);
      if (n.op === '/') return div(a, b);
      if (b.d !== 1n || abs(b.n) > 12n) throw new AnswerFormatError('指数超出支持范围');
      return b.n < 0n ? fraction(a.d ** -b.n, a.n ** -b.n) : fraction(a.n ** b.n, a.d ** b.n);
    }
    return visit(tree);
  }

  const units = new Map();
  function addUnits(dimension, factor, ...aliases) {
    for (const raw of aliases) { const alias = raw.normalize('NFKC'); if (!units.has(alias)) units.set(alias, []); units.get(alias).push([dimension, numberExpression(factor)]); }
  }
  addUnits('length','1','m','米','公尺'); addUnits('length','1000','km','千米','公里'); addUnits('length','1/10','dm','分米'); addUnits('length','1/100','cm','厘米','公分'); addUnits('length','1/1000','mm','毫米');
  addUnits('area','1','m²','m^2','平方米','平方公尺'); addUnits('area','1000000','km²','km^2','平方千米','平方公里'); addUnits('area','1/100','dm²','dm^2','平方分米'); addUnits('area','1/10000','cm²','cm^2','平方厘米'); addUnits('area','1/1000000','mm²','mm^2','平方毫米'); addUnits('area','10000','公顷','ha');
  addUnits('volume','1','m³','m^3','立方米'); addUnits('volume','1/1000','dm³','dm^3','立方分米','L','l','升'); addUnits('volume','1/1000000','cm³','cm^3','立方厘米','mL','ml','毫升'); addUnits('volume','1/1000000000','mm³','mm^3','立方毫米');
  addUnits('mass','1','kg','千克','公斤'); addUnits('mass','1/1000','g','克'); addUnits('mass','1000','t','吨'); addUnits('mass','1/1000000','mg','毫克');
  addUnits('time','1','s','秒','秒钟'); addUnits('time','60','min','分钟','分'); addUnits('time','3600','h','小时','时'); addUnits('time','86400','d','天','日');
  addUnits('money','1','元','圆','块','人民币元'); addUnits('money','1/10','角','毛'); addUnits('money','1/100','分','分钱'); addUnits('angle','1','°','度');
  for (const c of ['个','只','支','本','人','件','辆','盒','袋','颗','棵','张','套','台','枚','瓶']) addUnits('count:' + c,'1',c);
  const aliases = [...units.keys()].sort((a,b) => b.length - a.length);
  const escaped = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const composite = new RegExp('\\s*([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:\\s*/\\s*\\d+)?)\\s*(' + aliases.map(escaped).join('|') + ')', 'y');
  function resolveUnit(alias, dimension = null) {
    let choices = units.get(String(alias).normalize('NFKC').trim()) || [];
    if (dimension) choices = choices.filter(x => x[0] === dimension);
    if (choices.length !== 1) throw new AnswerFormatError('单位不支持或含义不明确');
    return choices[0];
  }
  function quantity(raw, configuredUnit = null, allowExpression = true) {
    if (!allowExpression && typeof raw === 'string' && raw.includes('÷')) throw new ResultRequiredError();
    const text = clean(raw), target = configuredUnit ? resolveUnit(configuredUnit) : null;
    let position = 0; const parts = [];
    while (position < text.length) {
      composite.lastIndex = position;
      const match = composite.exec(text); if (!match) break;
      const [, numeric, unit] = match;
      if (parts.length && !allowExpression && /^[+-]/.test(numeric.trim())) throw new ResultRequiredError();
      const dim = target ? target[0] : parts.length ? parts[0][1] : null;
      let resolved; try { resolved = resolveUnit(unit, dim); } catch (_) { resolved = resolveUnit(unit); }
      parts.push([mul(numberExpression(numeric, allowExpression), resolved[1]), resolved[0]]);
      position = composite.lastIndex;
    }
    if (parts.length && position === text.length) {
      if (!configuredUnit) throw new AnswerFormatError('这道题请只填写数值');
      if (new Set(parts.map(x => x[1])).size !== 1 || parts.length > 8 || (parts.length > 1 && parts.some(x => x[0].n < 0n))) throw new AnswerFormatError('复合单位含义不明确');
      return [parts.reduce((sum,x) => add(sum,x[0]),fraction(0n)), parts[0][1]];
    }
    for (const unit of aliases) {
      if (!text.endsWith(unit)) continue;
      const numeric = text.slice(0,-unit.length).trim(); if (!numeric) continue;
      if (!configuredUnit) throw new AnswerFormatError('这道题请只填写数值');
      let resolved; try { resolved = resolveUnit(unit,target[0]); } catch (_) { resolved = resolveUnit(unit); }
      return [mul(numberExpression(numeric,allowExpression),resolved[1]),resolved[0]];
    }
    const value = numberExpression(text,allowExpression);
    return target ? [mul(value,target[1]),target[0]] : [value,null];
  }
  function normalizeText(raw, caseSensitive = true) {
    const text = clean(raw,MAX_TEXT).replace(/\s+/g,' ');
    return caseSensitive ? text : text.toLowerCase().replace(/ß/g,'ss').replace(/ς/g,'σ');
  }
  const expectedValues = spec => [spec.expected,...(spec.alternatives || [])];
  function requireFraction(raw) {
    let text; try { text = clean(raw); } catch (_) { throw new FractionRequiredError(); }
    const match = text.match(/^([+-]?\s*[0-9]+)\s*\/\s*([+-]?\s*[0-9]+)$/);
    if ((typeof raw === 'string' && raw.includes('÷')) || !match || BigInt(match[2].replace(/\s/g,'')) === 0n) throw new FractionRequiredError();
  }
  function validateAnswerSpec(spec, depth = 0) {
    if (!dictionary(spec) || depth > 3) throw new Error('答案配置必须是受支持的对象');
    const kind = spec.type;
    if (!['number','text','choice','fields','unordered'].includes(kind)) throw new Error('不支持的判题类型');
    for (const k of ['case_sensitive','allow_expression']) if (own(spec,k) && typeof spec[k] !== 'boolean') throw new Error(k + '必须是布尔值');
    if (own(spec,'format') && (kind !== 'number' || spec.format !== 'fraction' || spec.allow_expression)) throw new Error('format仅支持不允许算式的number分数');
    if (own(spec,'alternatives') && (!Array.isArray(spec.alternatives) || spec.alternatives.length > 20)) throw new Error('备用答案必须是最多20项的列表');
    try {
      if (own(spec,'unit')) resolveUnit(spec.unit);
      const tolerance = numberExpression(own(spec,'tolerance') ? spec.tolerance : '0');
      if (tolerance.n < 0n) throw new Error('误差范围不能为负数');
      if (kind === 'fields') {
        if (!Array.isArray(spec.fields) || !spec.fields.length || spec.fields.length > 12) throw new Error('多空题必须有1至12个答案项');
        const keys = new Set();
        for (const f of spec.fields) {
          if (!dictionary(f) || typeof f.key !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(f.key) || keys.has(f.key)) throw new Error('答案项key无效或重复');
          keys.add(f.key);
          if (dictionary(f.spec) && f.spec.type === 'fields') throw new Error('暂不支持嵌套多空题');
          validateAnswerSpec(f.spec,depth + 1);
        }
        return;
      }
      if (!own(spec,'expected')) throw new Error('缺少标准答案');
      if (kind === 'unordered') {
        if (!Array.isArray(spec.expected) || !spec.expected.length || spec.expected.length > 20 || tolerance.n || (spec.alternatives || []).length) throw new Error('无序答案配置不正确');
        for (const v of spec.expected) { const [,dim] = quantity(v,spec.unit); if (own(spec,'unit') && dim !== resolveUnit(spec.unit)[0]) throw new Error('标准答案的单位类别与配置不符'); }
        return;
      }
      if (spec.expected !== null && typeof spec.expected === 'object') throw new Error('此类型的标准答案应为单个值');
      for (const v of expectedValues(spec)) {
        if (kind === 'number') { const [,dim] = quantity(v,spec.unit); if (own(spec,'unit') && dim !== resolveUnit(spec.unit)[0]) throw new Error('标准答案的单位类别与配置不符'); }
        else normalizeText(v,spec.case_sensitive !== false);
      }
      if (kind === 'choice' && own(spec,'choices')) {
        if (!Array.isArray(spec.choices) || spec.choices.length < 2 || spec.choices.length > 20) throw new Error('选择题应有2至20个选项');
        const values = spec.choices.map(c => { if (!dictionary(c) || !own(c,'value') || !own(c,'label')) throw new Error('选项缺少value或label'); normalizeText(c.label); return normalizeText(c.value,spec.case_sensitive !== false); });
        if (new Set(values).size !== values.length || expectedValues(spec).some(v => !values.includes(normalizeText(v,spec.case_sensitive !== false)))) throw new Error('选项重复或答案不在选项内');
      }
    } catch (e) { if (e instanceof AnswerFormatError) throw new Error('标准答案配置无法解析：' + e.message); throw e; }
  }
  function gradeSingle(spec,raw) {
    if (spec.type === 'number') {
      if (spec.format === 'fraction') requireFraction(raw);
      const [actual,dimension] = quantity(raw,spec.unit,spec.allow_expression === true);
      let tolerance = numberExpression(spec.tolerance === undefined ? '0' : spec.tolerance);
      if (spec.unit) tolerance = mul(tolerance,resolveUnit(spec.unit)[1]);
      const correct = expectedValues(spec).some(v => { const [value,dim] = quantity(v,spec.unit); const distance = sub(actual,value); return dimension === dim && le(fraction(abs(distance.n),distance.d),tolerance); });
      const canonical = spec.unit && dimension === resolveUnit(spec.unit)[0] ? string(div(actual,resolveUnit(spec.unit)[1])) + ' ' + String(spec.unit) : string(actual) + (dimension ? ' [' + dimension + ']' : '');
      return [correct,canonical];
    }
    if (spec.type === 'unordered') {
      const values = clean(raw).split(/\s*[,，、;；]\s*/);
      if (!values.length || values.length > 20 || values.some(v => !v)) throw new AnswerFormatError();
      const parsed = values.map(v => quantity(v,spec.unit,spec.allow_expression === true));
      const expected = spec.expected.map(v => quantity(v,spec.unit));
      const key = v => string(v[0]) + (v[1] ? ' [' + v[1] + ']' : '');
      const normalized = parsed.map(key);
      return [normalized.slice().sort().join('\u0000') === expected.map(key).sort().join('\u0000'),normalized];
    }
    const actual = normalizeText(raw,spec.case_sensitive !== false);
    if (spec.type === 'choice' && spec.choices && !spec.choices.some(c => normalizeText(c.value,spec.case_sensitive !== false) === actual)) throw new AnswerFormatError();
    return [expectedValues(spec).some(v => normalizeText(v,spec.case_sensitive !== false) === actual),actual];
  }
  function gradeAnswer(spec,answers) {
    validateAnswerSpec(spec);
    const invalid = feedback => ({correct:null,feedback,normalized:{}});
    if (!dictionary(answers)) return invalid(FORMAT_FEEDBACK);
    const normalized = {}; let correct = true;
    try {
      if (spec.type === 'fields') {
        for (const f of spec.fields) { const [ok,value] = gradeSingle(f.spec,answers[f.key]); normalized[f.key] = value; correct = correct && ok; }
      } else { const [ok,value] = gradeSingle(spec,answers.answer); correct = ok; normalized.answer = value; }
    } catch (e) {
      if (e instanceof FractionRequiredError) return invalid(FRACTION_FEEDBACK);
      if (e instanceof ResultRequiredError) return invalid(RESULT_FEEDBACK);
      if (e instanceof AnswerFormatError || e instanceof RangeError) return invalid(FORMAT_FEEDBACK);
      throw e;
    }
    return {correct,feedback:correct ? CORRECT_FEEDBACK : WRONG_FEEDBACK,normalized};
  }
  const api = Object.freeze({gradeAnswer,validateAnswerSpec,CORRECT_FEEDBACK,WRONG_FEEDBACK,FORMAT_FEEDBACK,RESULT_FEEDBACK,FRACTION_FEEDBACK});
  root.ToyJudge = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis === 'undefined' ? window : globalThis);

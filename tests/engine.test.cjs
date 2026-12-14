'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Engine = require('../engine.js');
const Judge = require('../judge.js');

const START = '2026-12-12T16:00:00-08:00';
const clone = value => JSON.parse(JSON.stringify(value));
function question(id = 'toy-a', updates = {}) {
  return {id, question_no:'练习1', prompt:'12×8＝？', school_year:'2026-2027',
    answer_spec:{type:'number', expected:'96'}, tags:['乘法'], toy_id:'test-toy', toy_name:'测试玩具',
    status:'broken', phase:'initial', first_repaired_at:null, second_repaired_at:null,
    rebreak_at:null, repair_count:0, last_feedback:'', created_at:START, updated_at:START, ...updates};
}
function year(...questions) {
  const doc = Engine.createYearDoc('2026-2027', {now:START});
  doc.questions = questions.length ? questions : [question()];
  return doc;
}
function snapshot(doc, now = START, opts = {}) { return Engine.getState(doc, {now, ...opts}); }
function submit(doc, value = '96', now = START) { return Engine.answer(doc, 'toy-a', {answer:value}, {now}); }

test('the exported API is available to browser and CommonJS consumers', () => {
  assert.equal(globalThis.ToyEngine, Engine);
  for (const name of ['validateYearDoc','createYearDoc','schoolYear','refresh','getState','answer','parentReady','startReview']) {
    assert.equal(typeof Engine[name], 'function');
  }
});

test('school years follow September 1 in the household time zone', () => {
  assert.equal(Engine.schoolYear('2026-09-01T06:59:59Z'), '2025-2026');
  assert.equal(Engine.schoolYear('2026-09-01T07:00:00Z'), '2026-2027');
  assert.equal(Engine.schoolYear('2026-08-31T16:00:00Z', 'Asia/Shanghai'), '2026-2027');
  assert.equal(Engine.schoolYear({now:'2026-09-01T00:00:00Z', timeZone:'UTC'}), '2026-2027');
  assert.throws(() => Engine.schoolYear('bad date'), /日期/);
  assert.throws(() => Engine.schoolYear(START, 'not-a-zone'), RangeError);
});

test('invalid or foreign year documents are rejected without resetting their contents', () => {
  const good = year();
  assert.equal(Engine.validateYearDoc(good, '2026-2027'), true);
  const invalid = [
    {...good, schemaVersion:2}, {...good, school_year:'2026-2028'}, {...good, attempts:undefined},
    {...good, events:{}}, {...good, review_round:-1}, {...good, questions:[question(), question()]},
    {...good, questions:[question('a',{school_year:'2025-2026'})]},
    {...good, questions:[question('a',{answer_spec:null})]},
    {...good, questions:[question('a',{status:'unknown'})]}
  ];
  for (const doc of invalid) {
    const before = JSON.stringify(doc);
    assert.throws(() => Engine.refresh(doc, START));
    assert.equal(JSON.stringify(doc), before);
  }
  assert.throws(() => Engine.validateYearDoc(good,'2025-2026'), /学年/);
  assert.throws(() => Engine.startReview(Engine.createYearDoc('2026-2027'),START), /录入/);
});

test('first repair becomes due exactly after a week, and the second repair settles it', () => {
  const doc = year();
  const answer = submit(doc);
  assert.equal(answer.correct, true);
  assert.equal(doc.questions[0].first_repaired_at, START);
  assert.equal(doc.questions[0].rebreak_at, '2026-12-19T16:00:00-08:00');
  assert.equal(snapshot(doc,'2026-12-19T15:59:59-08:00').questions[0].status,'repaired');
  const due = snapshot(doc,'2026-12-19T16:00:00-08:00');
  assert.equal(due.questions[0].status,'broken');
  assert.equal(due.questions[0].phase,'weekly');
  assert.equal(doc.events.filter(e => e.kind === 'weekly_rebreak').length,1);
  assert.equal(Engine.refresh(doc,'2026-12-19T16:00:01-08:00'),false);
  submit(doc,'96','2026-12-19T16:00:01-08:00');
  const q = snapshot(doc,'2027-04-01T00:00:00-07:00').questions[0];
  assert.equal(q.status,'repaired');
  assert.equal(q.phase,'settled');
  assert.equal(q.repair_count,2);
  assert.equal(q.rebreak_at,null);
  assert.equal(q.second_repaired_at,'2026-12-19T16:00:01-08:00');
  assert.equal(doc.events.filter(e => e.kind === 'weekly_rebreak').length,1);
  assert.equal(doc.attempts.length,2);
});

test('the week timer preserves local wall time across daylight-saving changes', () => {
  const fall = year();
  submit(fall,'96','2026-10-25T12:00:00-07:00');
  assert.equal(fall.questions[0].rebreak_at,'2026-11-01T12:00:00-08:00');
  assert.equal(Engine.refresh(fall,'2026-11-01T11:59:59-08:00'),false);
  assert.equal(Engine.refresh(fall,'2026-11-01T12:00:00-08:00'),true);
  const spring = year();
  submit(spring,'96','2027-03-07T12:00:00-08:00');
  assert.equal(spring.questions[0].rebreak_at,'2027-03-14T12:00:00-07:00');
});

test('incorrect attempts wait for the parent; releasing the question does not repair it', () => {
  const doc = year();
  const wrong = submit(doc,'95');
  assert.equal(wrong.correct,false);
  assert.equal(wrong.status,'awaiting_parent');
  const blocked = submit(doc,'96','2026-12-12T16:01:00-08:00');
  assert.equal(blocked.correct,null);
  assert.equal(doc.attempts.length,1);
  assert.equal(doc.questions[0].repair_count,0);
  assert.deepEqual(Engine.parentReady(doc,'toy-a',{now:'2026-12-12T16:02:00-08:00'}),{ok:true});
  assert.equal(doc.questions[0].status,'broken');
  assert.equal(doc.questions[0].repair_count,0);
  assert.equal(doc.questions[0].first_repaired_at,null);
  Engine.parentReady(doc,'toy-a',START);
  assert.equal(doc.events.filter(e => e.kind === 'parent_ready').length,1);
  assert.equal(submit(doc).correct,true);
  assert.equal(doc.attempts.length,2);
});

test('format reminders allow immediate retries and are excluded from attempt statistics', () => {
  const doc = year(question('toy-a',{answer_spec:{type:'number',expected:'6/1000',format:'fraction'}}));
  const invalid = submit(doc,'0.006');
  assert.equal(invalid.correct,null);
  assert.equal(invalid.feedback,'请用分数填写（例如1/2）');
  assert.equal(invalid.status,'broken');
  assert.equal(doc.attempts.length,1);
  assert.equal(doc.attempts[0].correct,null);
  assert.equal(snapshot(doc,START,{parent:true}).statistics.answer_attempts,0);
  assert.equal(submit(doc,'3/500').correct,true);
  const statistics = snapshot(doc,START,{parent:true}).statistics;
  assert.equal(statistics.answer_attempts,1);
  assert.equal(statistics.correct_attempts,1);
  assert.equal(statistics.repair_count,1);
});

test('repeated submissions after a repair do not award or record twice', () => {
  const doc = year();
  submit(doc);
  const before = clone(doc);
  for (let i=0;i<5;i++) assert.equal(submit(doc).duplicate,true);
  assert.deepEqual(doc,before);
  assert.equal(doc.attempts[0].correct,1);
  assert.equal(typeof doc.attempts[0].submitted,'object');
  assert.equal(typeof doc.events[0].details,'object');
  assert.match(doc.events[0].created_at,/-08:00$/);
});

test('review breaks all toys and clears timers without restarting the week after repair', () => {
  const doc = year(question(),question('toy-b'));
  submit(doc);
  Engine.answer(doc,'toy-b',{answer:'95'},START);
  assert.deepEqual(Engine.startReview(doc,{now:START}),{ok:true,review_round:1});
  for (const q of doc.questions) {
    assert.equal(q.phase,'review'); assert.equal(q.status,'broken'); assert.equal(q.rebreak_at,null);
  }
  submit(doc);
  assert.equal(snapshot(doc,'2027-01-20T16:00:00-08:00').questions[0].status,'repaired');
  assert.equal(doc.questions[0].phase,'review');
  assert.equal(doc.questions[0].rebreak_at,null);
  Engine.answer(doc,'toy-b',{answer:'95'},START);
  Engine.parentReady(doc,'toy-b',START);
  assert.equal(doc.questions[1].phase,'review');
  assert.equal(Engine.answer(doc,'toy-b',{answer:'96'},START).correct,true);
  assert.equal(doc.questions[1].rebreak_at,null);
  Engine.startReview(doc,START);
  assert.equal(doc.review_round,2);
  assert.equal(doc.events.filter(e => e.kind === 'review_started').length,2);
});

test('child state exposes safe input descriptions but excludes answers, photos and parent notes', () => {
  const doc = year(question('toy-a',{source:'Secret source',image_file:'/secret/photo.jpg',
    image_url:'/secret/photo.jpg',image_meta:'secret metadata',parent_notes:'secret parent note',
    private:{answer:'secret'},answer_spec:{type:'choice',choices:[{value:'A',label:'甲'},{value:'B',label:'乙'}],expected:'A'}}));
  const child = snapshot(doc);
  for (const key of ['answer_spec','tags','source','image_file','image_url','image_meta','parent_notes','private','statistics']) {
    assert.equal(JSON.stringify(child).includes('"'+key+'"'),false,key);
  }
  assert.equal(child.questions[0].input_kind,'choice');
  child.questions[0].choices[0].label='changed';
  assert.equal(doc.questions[0].answer_spec.choices[0].label,'甲');
  const parent = snapshot(doc,START,{parent:true});
  assert.equal(parent.questions[0].answer_spec.expected,'A');
  assert.deepEqual(parent.questions[0].tags,['乘法']);
  assert.equal(parent.questions[0].image_parent_only,true);
  assert.equal('image_file' in parent.questions[0],false);
});

test('input descriptions preserve field keys and fraction requirements', () => {
  const q = question('a',{answer_spec:{type:'fields',fields:[{key:'number',label:'数值',type:'number',expected:'2'},
    {key:'unit',type:'text',expected:'千克'}]}});
  assert.deepEqual(Engine.publicQuestion(q).answer_fields,[
    {key:'number',label:'数值',placeholder:'请输入答案'}, {key:'unit',label:'unit',placeholder:'请输入答案'}]);
  const fraction = Engine.publicQuestion(question('b',{answer_spec:{type:'number',expected:'1/2',format:'fraction',unit:'千克'}}));
  assert.match(fraction.answer_fields[0].placeholder,/分数/);
  assert.match(fraction.answer_fields[0].placeholder,/千克/);
});

test('optional figure metadata keeps old saves compatible and exposes only private image references', () => {
  const original = question();
  assert.equal(Engine.validateYearDoc(year(original)),true);
  assert.equal('figures' in Engine.publicQuestion(original),false);
  const figure = {id:'a'.repeat(64),mime:'image/jpeg',width:1320,height:420,alt:'原题竖式'};
  const doc = year(question('toy-a',{figures:[figure]}));
  assert.equal(Engine.validateYearDoc(doc),true);
  const child = snapshot(doc);
  assert.deepEqual(child.questions[0].figures,[figure]);
  child.questions[0].figures[0].alt='changed';
  assert.equal(doc.questions[0].figures[0].alt,'原题竖式');
  const privateLocal = question('local',{figures:[{...figure,file:'/private/crop.jpg',
    path:'/private/worksheet.jpg',base64:'private photo bytes',src:'https://untrusted.example/image'}]});
  for (const parent of [false,true]) {
    const projected = Engine.publicQuestion(privateLocal,parent);
    assert.deepEqual(projected.figures,[figure]);
    assert.equal(JSON.stringify(projected).includes('/private/'),false);
    assert.equal(JSON.stringify(projected).includes('private photo bytes'),false);
    assert.equal(JSON.stringify(projected).includes('untrusted.example'),false);
  }
  assert.equal('answer_spec' in Engine.publicQuestion(privateLocal),false);
});

test('invalid or unsafe figure metadata is rejected before a year document can be mutated', () => {
  const figure = {id:'b'.repeat(64),mime:'image/png',width:800,height:600,alt:'原题图形'};
  const invalid = [null,{},'photo.jpg',Array(9).fill(figure),[null],
    [{...figure,id:'bad/hash'}],[{...figure,id:'B'.repeat(64)}],
    [{...figure,mime:'image/svg+xml'}],[{...figure,mime:'text/html'}],
    [{...figure,width:0}],[{...figure,width:4001}],[{...figure,width:10.5}],
    [{...figure,height:-1}],[{...figure,height:Infinity}],
    [{...figure,alt:''}],[{...figure,alt:'   '}],[{...figure,alt:'图'.repeat(301)}],
    [{...figure,base64:'private'}],[{...figure,file:'/private/crop.jpg'}],
    [{...figure,src:'https://untrusted.example/image'}]
  ];
  for (const figures of invalid) {
    const doc = year(question('toy-a',{figures}));
    const before = JSON.stringify(doc);
    assert.throws(() => Engine.answer(doc,'toy-a',{answer:'96'},START),/配图/);
    assert.equal(JSON.stringify(doc),before);
    assert.equal(doc.attempts.length,0);
  }
});

test('parent release and successful repairs preserve question figures and learning history', () => {
  const figure = {id:'c'.repeat(64),mime:'image/jpeg',width:1200,height:500,alt:'四个选项的竖式'};
  const doc = year(question('toy-a',{figures:[figure]}));
  const wrong = submit(doc,'95');
  assert.deepEqual(wrong.question.figures,[figure]);
  Engine.parentReady(doc,'toy-a',START);
  assert.equal(doc.questions[0].repair_count,0);
  const repaired = submit(doc,'96');
  assert.equal(repaired.correct,true);
  assert.deepEqual(repaired.question.figures,[figure]);
  assert.deepEqual(doc.questions[0].figures,[figure]);
  assert.equal(doc.attempts.length,2);
  assert.deepEqual(doc.events.map(e=>e.kind),['awaiting_parent','parent_ready','repair']);
});

test('parent statistics use all questions as denominator and become ready at 100', () => {
  const questions = Array.from({length:100},(_,i) => question('q'+i,{tags:i<20?['计算','读题']:i<50?['计算']:[]}));
  const doc = year(...questions);
  let state = snapshot(doc,START,{parent:true});
  assert.equal(state.statistics.sample_size,100);
  assert.equal(state.statistics.tagged_count,50);
  assert.equal(state.statistics.untagged_count,50);
  assert.equal(state.statistics.ready_for_summary,true);
  assert.deepEqual(state.statistics.tag_distribution,[{tag:'计算',count:50,percentage:50},{tag:'读题',count:20,percentage:20}]);
  doc.questions.pop();
  state = snapshot(doc,START,{parent:true});
  assert.equal(state.statistics.ready_for_summary,false);
  assert.equal(state.statistics.tag_distribution[0].percentage,50.5);
});

test('fresh-year state is independent, and engine transitions preserve appended questions and unrelated records', () => {
  const old = year();
  const oldCopy = clone(old);
  const fresh = Engine.createYearDoc('2027-2028',{now:'2027-09-01T00:00:00-07:00'});
  assert.equal(snapshot(fresh,'2027-09-01T00:00:00-07:00').questions.length,0);
  assert.deepEqual(old,oldCopy);
  old.questions.push(question('new-question'));
  old.events.push({id:42,question_id:null,school_year:'2026-2027',kind:'imported',details:{},created_at:START});
  submit(old);
  assert.equal(old.questions.length,2);
  assert.equal(old.questions[1].id,'new-question');
  assert.equal(old.questions[1].status,'broken');
  assert.equal(old.events[0].id,42);
  const archived = snapshot(old,'2027-09-01T00:00:00-07:00',{schoolYears:['2025-2026','2027-2028']});
  assert.equal(archived.school_year,'2026-2027');
  assert.equal(archived.current_school_year,'2027-2028');
  assert.deepEqual(archived.school_years,['2027-2028','2026-2027','2025-2026']);
});

test('missing IDs, invalid input and a failing grader do not record an answer', () => {
  const doc = year(), before = clone(doc);
  assert.throws(() => Engine.answer(doc,'absent',{answer:'96'},START),/没有找到/);
  assert.throws(() => Engine.answer(doc,'toy-a','96',START),/答案字段/);
  assert.throws(() => Engine.answer(doc,'toy-a',{answer:'a'.repeat(16001)},START),/过长/);
  globalThis.ToyJudge = {gradeAnswer:() => { throw new Error('bad configuration'); }};
  try { assert.throws(() => submit(doc),/bad configuration/); }
  finally { globalThis.ToyJudge = Judge; }
  assert.deepEqual(doc,before);
});

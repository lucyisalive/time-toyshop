'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {webcrypto,createHash}=require('node:crypto');
const BASE=path.resolve(__dirname,'..');
const clone=value=>JSON.parse(JSON.stringify(value));
const NOW='2026-12-14T19:00:00.000Z';
class Clock extends Date { constructor(value){super(value===undefined?NOW:value);} static now(){return new Date(NOW).getTime();} }
function fixture(){
  const docs=new Map(),saved=new Map();
  const stats={commits:0,writes:0,reads:0,offline:false,retry:null};
  const firestore={
    settings(){},collection(name){assert.equal(name,'families');return {doc(id){return {id};}};},
    async runTransaction(callback){
      if(stats.offline)throw Object.assign(new Error('Firestore unavailable'),{code:'unavailable'});
      for(let attempt=0;attempt<2;attempt++){
        const writes=new Map();let hasWrite=false;
        const result=await callback({
          async get(ref){assert.equal(hasWrite,false,'all transaction reads precede writes');stats.reads++;const value=docs.get(ref.id);return {exists:value!==undefined,data:()=>clone(value)};},
          set(ref,value){hasWrite=true;writes.set(ref.id,clone(value));}
        });
        if(stats.retry){const hook=stats.retry;stats.retry=null;hook();continue;}
        for(const [id,value]of writes)docs.set(id,value);
        if(writes.size){stats.commits++;stats.writes+=writes.size;}
        return result;
      }
      throw new Error('unexpected retry exhaustion');
    }
  };
  const context=vm.createContext({Date:Clock,Intl,URL,URLSearchParams,TextEncoder,Uint8Array,atob,crypto:webcrypto,
    localStorage:{setItem:(key,value)=>saved.set(key,value),getItem:key=>saved.get(key)||null},
    ToyCloudConfig:{projectId:'mock',apiKey:'mock-public'},
    firebase:{apps:[],initializeApp(config,name){const app={name,firestore:()=>firestore};this.apps.push(app);return app;}}
  });
  for(const file of ['judge.js','engine.js','cloud.js'])vm.runInContext(fs.readFileSync(path.join(BASE,file),'utf8'),context,{filename:file});
  const api=context.ToyCloud,engine=context.ToyEngine;
  api.createRESTFirestore=()=>firestore;
  async function seed(code,{year='2026-2027',questions=[],years=[year],includeYear=true}={}){
    const id=await api.familyId(code);
    docs.set(id,{state:{schemaVersion:1,kind:'toyshop-family',years,time_zone:'America/Los_Angeles'},updatedAt:Clock.now()});
    if(includeYear){const state=engine.createYearDoc(year,{now:new Clock(),timeZone:'America/Los_Angeles'});state.questions=clone(questions);docs.set(id+'-'+year,{state,updatedAt:Clock.now()});}
    return {id,yearId:id+'-'+year};
  }
  return {api,engine,docs,saved,stats,seed};
}
const question=(id='q1')=>({id,school_year:'2026-2027',question_no:'一（1）',prompt:'1 + 1 = （ ）',toy_id:'napwhale',toy_name:'午睡鲸',
  answer_spec:{type:'number',expected:'2'},tags:[],status:'broken',phase:'initial',repair_count:0,rebreak_at:null,
  created_at:NOW,updated_at:NOW});
const cases=[];
const test=(name,fn)=>cases.push([name,fn]);
test('family code normalization and SHA256 namespace are stable',async()=>{
  const {api}=fixture();
  assert.equal(api.normalizeCode(' ａｂ－ １２—cd '),'AB12CD');
  assert.equal(await api.familyId('ａｂ－１２ cd'),await api.familyId('AB12CD'));
  assert.match(await api.familyId('AB12CD'),/^toyshop-v1-[0-9a-f]{64}$/);
  assert.notEqual(await api.familyId('AB12CD'),await api.familyId('AB12CE'));
});
test('missing family refuses access without creating or overwriting a save',async()=>{
  const f=fixture();await assert.rejects(f.api.connect('UNKNOWN'),/没有找到/);assert.equal(f.docs.size,0);assert.equal(f.stats.writes,0);
  await assert.rejects(f.api.request('/api/state'),/请先填写/);
});
test('existing family loads child view without leaking answer specifications',async()=>{
  const f=fixture(),ids=await f.seed('FAMILY1',{questions:[question()]});await f.api.connect('FAMILY1');
  const state=await f.api.request('/api/state');assert.equal(state.questions.length,1);assert.equal(state.counts.broken,1);
  assert.equal(state.questions[0].answer_spec,undefined);assert.equal(f.stats.writes,0);
  assert.equal(f.docs.get(ids.yearId).state.questions[0].status,'broken');
});
test('new school year is added atomically while old year and progress remain',async()=>{
  const f=fixture(),ids=await f.seed('FAMILY2',{year:'2025-2026',years:['2025-2026'],questions:[]});
  f.docs.get(ids.yearId).state.events.push({id:'old-history'});
  await f.api.connect('FAMILY2');
  assert.equal(f.stats.commits,1);assert.equal(f.stats.writes,2);
  assert.deepEqual(f.docs.get(ids.id).state.years,['2025-2026','2026-2027']);
  assert.equal(f.docs.get(ids.yearId).state.events[0].id,'old-history');
  assert.equal(f.docs.get(ids.id+'-2026-2027').state.questions.length,0);
});
test('successful answer is durable and duplicate submission gives no extra repair',async()=>{
  const f=fixture(),ids=await f.seed('FAMILY3',{questions:[question()]});await f.api.connect('FAMILY3');
  const result=await f.api.request('/api/answer',{id:'q1',answers:{answer:'2'}});assert.equal(result.correct,true);
  assert.equal(f.docs.get(ids.yearId).state.questions[0].status,'repaired');
  const again=await f.api.request('/api/answer',{id:'q1',answers:{answer:'2'}});assert.equal(again.duplicate,true);
  assert.equal(f.docs.get(ids.yearId).state.questions[0].repair_count,1);assert.equal(f.docs.get(ids.yearId).state.attempts.length,1);
});
test('transaction retry retains simultaneous Mac intake and child repair',async()=>{
  const f=fixture(),ids=await f.seed('FAMILY4',{questions:[question()]});await f.api.connect('FAMILY4');
  f.stats.retry=()=>f.docs.get(ids.yearId).state.questions.push(question('mac-new-question'));
  const result=await f.api.request('/api/answer',{id:'q1',answers:{answer:'2'}});assert.equal(result.correct,true);
  const state=f.docs.get(ids.yearId).state;assert.equal(state.questions.length,2);assert.equal(state.questions[0].status,'repaired');
  assert.equal(state.questions[1].id,'mac-new-question');assert.equal(state.attempts.length,1);
});
test('offline answer rejects without fake repair or changes to cloud save',async()=>{
  const f=fixture(),ids=await f.seed('FAMILY5',{questions:[question()]});await f.api.connect('FAMILY5');f.stats.offline=true;
  await assert.rejects(f.api.request('/api/answer',{id:'q1',answers:{answer:'2'}}),/没有连上云存档/);
  const state=f.docs.get(ids.yearId).state;assert.equal(state.questions[0].status,'broken');assert.equal(state.attempts.length,0);
});
test('oversized save refuses mutation without silently dropping history',async()=>{
  const f=fixture(),ids=await f.seed('FAMILY6',{questions:[question()]});f.docs.get(ids.yearId).state.events.push({id:'large',details:{note:'旧'.repeat(310000)}});
  await f.api.connect('FAMILY6');const before=clone(f.docs.get(ids.yearId));
  await assert.rejects(f.api.request('/api/answer',{id:'q1',answers:{answer:'2'}}),/整理归档/);
  assert.deepEqual(clone(f.docs.get(ids.yearId)),before);assert.equal(f.stats.writes,0);
});
test('corrupt existing year is rejected instead of replaced with empty shop',async()=>{
  const f=fixture(),ids=await f.seed('FAMILY7',{questions:[question()]});delete f.docs.get(ids.yearId).state.attempts;
  const before=clone(f.docs.get(ids.yearId));await assert.rejects(f.api.connect('FAMILY7'),/暂时无法读取/);
  assert.deepEqual(clone(f.docs.get(ids.yearId)),before);assert.equal(f.stats.writes,0);
});
test('demo, parent, export, intake and review routes are not exposed to child',async()=>{
  const f=fixture();await f.seed('FAMILY8');await f.api.connect('FAMILY8');
  for(const route of ['/api/parent','/api/export','/api/review','/api/questions'])await assert.rejects(f.api.request(route,{}),/Mac 对话/);
  await assert.rejects(f.api.request('/api/state?demo=1'),/真实玩具店/);
});
test('failed shop switch leaves prior connected save and stored code intact',async()=>{
  const f=fixture();await f.seed('FAMILY9',{questions:[question()]});await f.api.connect('FAMILY9');
  await assert.rejects(f.api.connect('WRONGCODE'),/没有找到/);assert.equal(f.saved.get('toyshop_family_code_v1'),'FAMILY9');
  assert.equal((await f.api.request('/api/state')).counts.total,1);
});
test('parent retry requires confirmation, preserves phase/history, and never repairs a toy',async()=>{
  const f=fixture(),q=question();q.status='awaiting_parent';q.phase='weekly';q.repair_count=1;
  const ids=await f.seed('PARENT',{questions:[q]});await f.api.connect('PARENT');
  await assert.rejects(f.api.request('/api/parent-ready',{id:q.id}),/家长确认/);
  assert.equal(f.docs.get(ids.yearId).state.questions[0].status,'awaiting_parent');
  const result=await f.api.request('/api/parent-ready',{id:q.id,confirmed:true});
  assert.equal(result.question.status,'broken');assert.equal(result.question.phase,'weekly');assert.equal(result.question.repair_count,1);
  const state=f.docs.get(ids.yearId).state;assert.equal(state.events.at(-1).kind,'parent_ready');assert.equal(state.attempts.length,0);
  const events=state.events.length;await f.api.request('/api/parent-ready',{id:q.id,confirmed:true});
  assert.equal(f.docs.get(ids.yearId).state.events.length,events);
});
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGz8AAAAASUVORK5CYII=';
function picture(){return {id:createHash('sha256').update(Buffer.from(png,'base64')).digest('hex'),mime:'image/png',width:1,height:1,alt:'原题示意图'};}
function pictureDoc(meta,base64=png){return {state:{schemaVersion:1,kind:'toyshop-image',sha256:meta.id,mime:meta.mime,width:meta.width,height:meta.height,base64},updatedAt:Clock.now()};}
test('private figures load by family namespace, cache successful reads, and never enter public year data',async()=>{
  const f=fixture(),meta=picture(),q=question();q.figures=[meta];
  const ids=await f.seed('PICTURE',{questions:[q]});f.docs.set(ids.id+'-img-'+meta.id,pictureDoc(meta));await f.api.connect('PICTURE');
  const state=await f.api.request('/api/state');assert.equal(state.questions[0].figures[0].id,meta.id);assert.equal(state.questions[0].figures[0].base64,undefined);
  const first=await f.api.loadFigures(state.questions[0]);assert.equal(first[0].src,'data:image/png;base64,'+png);
  const reads=f.stats.reads;await f.api.loadFigures(state.questions[0]);assert.equal(f.stats.reads,reads);assert.equal(f.stats.writes,0);
  await f.seed('OTHERPICTURE',{questions:[q]});await f.api.connect('OTHERPICTURE');
  await assert.rejects(f.api.loadFigures(q),/暂未载入/);
});
test('missing, corrupted or offline pictures fail explicitly and a later retry can succeed',async()=>{
  const f=fixture(),meta=picture(),q=question();q.figures=[meta];
  const ids=await f.seed('BADPICTURE',{questions:[q]});await f.api.connect('BADPICTURE');
  await assert.rejects(f.api.loadFigures(q),/暂未载入/);
  f.docs.set(ids.id+'-img-'+meta.id,pictureDoc(meta,Buffer.from('not the original image').toString('base64')));
  await assert.rejects(f.api.loadFigures(q),/没有读完整/);
  f.docs.set(ids.id+'-img-'+meta.id,pictureDoc(meta));f.stats.offline=true;
  await assert.rejects(f.api.loadFigures(q),/unavailable/);f.stats.offline=false;
  assert.equal((await f.api.loadFigures(q))[0].src,'data:image/png;base64,'+png);
});
test('a numeric alias reads, repairs and loads pictures from the original shop without copying it',async()=>{
  const f=fixture(),meta=picture(),q=question();q.figures=[meta];
  const original=await f.seed('ORIGINAL-CODE',{questions:[q]}),simple='5728463910';
  const aliasId=await f.api.familyId(simple);
  f.docs.set(aliasId,{state:{schemaVersion:1,kind:'toyshop-family-alias',target_id:original.id},updatedAt:Clock.now()});
  f.docs.set(original.id+'-img-'+meta.id,pictureDoc(meta));
  const count=f.docs.size,aliasBefore=clone(f.docs.get(aliasId));
  await f.api.connect(simple);
  assert.equal(f.saved.get('toyshop_family_code_v1'),simple);
  const state=await f.api.request('/api/state');assert.equal(state.questions.length,1);
  assert.equal((await f.api.loadFigures(state.questions[0]))[0].src,'data:image/png;base64,'+png);
  await f.api.request('/api/answer',{id:q.id,answers:{answer:'2'}});
  assert.equal(f.docs.get(original.yearId).state.questions[0].status,'repaired');
  assert.equal(f.docs.get(original.yearId).state.attempts.length,1);
  assert.equal(f.docs.size,count);assert.equal(f.docs.has(aliasId+'-2026-2027'),false);
  assert.deepEqual(clone(f.docs.get(aliasId)),aliasBefore);
  await f.api.connect('ORIGINAL-CODE');
  assert.equal((await f.api.request('/api/state')).counts.repaired,1);
});
test('bad alias destinations and alias chains cannot create or overwrite a shop',async()=>{
  for(const failure of ['missing','self','chain','bad-id','bad-schema']){
    const f=fixture(),old=await f.seed('KEEP-CONNECTED',{questions:[question()]});
    await f.api.connect('KEEP-CONNECTED');
    const id=await f.api.familyId('1234567890'),target=await f.api.familyId('TARGET');
    const state={schemaVersion:1,kind:'toyshop-family-alias',target_id:target};
    if(failure==='self')state.target_id=id;
    if(failure==='bad-id')state.target_id='../another-shop';
    if(failure==='bad-schema')state.schemaVersion=2;
    if(failure==='chain')f.docs.set(target,{state:{schemaVersion:1,kind:'toyshop-family-alias',target_id:old.id}});
    f.docs.set(id,{state});
    const before=clone(Array.from(f.docs.entries())),writes=f.stats.writes;
    await assert.rejects(f.api.connect('1234567890'),/无法读取|没有找到/);
    assert.deepEqual(clone(Array.from(f.docs.entries())),before);
    assert.equal(f.stats.writes,writes);
    assert.equal(f.saved.get('toyshop_family_code_v1'),'KEEPCONNECTED');
    assert.equal((await f.api.request('/api/state')).counts.total,1);
  }
});
(async()=>{for(const [name,fn]of cases){await fn();process.stdout.write('PASS '+name+'\n');}process.stdout.write(`${cases.length} cloud tests passed\n`);})().catch(error=>{console.error(error);process.exitCode=1;});

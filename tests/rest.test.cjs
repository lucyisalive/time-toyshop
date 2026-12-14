'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const ROOT=path.resolve(__dirname,'..');
const clone=x=>JSON.parse(JSON.stringify(x));
const encode=x=>x===null?{nullValue:null}:typeof x==='boolean'?{booleanValue:x}:typeof x==='string'?{stringValue:x}:typeof x==='number'?(Number.isInteger(x)?{integerValue:String(x)}:{doubleValue:x}):Array.isArray(x)?{arrayValue:{values:x.map(encode)}}:{mapValue:{fields:Object.fromEntries(Object.entries(x).map(([key,value])=>[key,encode(value)]))}};
const decode=x=>'nullValue'in x?null:'stringValue'in x?x.stringValue:'booleanValue'in x?x.booleanValue:'integerValue'in x?Number(x.integerValue):'doubleValue'in x?x.doubleValue:'arrayValue'in x?(x.arrayValue.values||[]).map(decode):Object.fromEntries(Object.entries(x.mapValue.fields||{}).map(([key,value])=>[key,decode(value)]));
const NOW='2026-12-14T19:00:00.000Z';
class Clock extends Date{constructor(value){super(value===undefined?NOW:value);}static now(){return new Date(NOW).getTime();}}
function server(){
  const docs=new Map(),calls=[],commits=[];let version=0;
  const state={offline:false,forceConflict:false,beforeCommit:null,malformed:false};
  const stamp=()=>`2026-12-14T19:00:00.${String(++version).padStart(6,'0')}Z`;
  const response=(status,data)=>({ok:status>=200&&status<300,status,json:async()=>data});
  const put=(id,data)=>docs.set(id,{fields:encode(data).mapValue.fields,updateTime:stamp()});
  const fetcher=async(url,options={})=>{
    calls.push({url,method:options.method||'GET',signal:options.signal});
    if(state.offline)throw new TypeError('Failed to fetch');
    if(state.malformed)return {ok:true,status:200,json:async()=>{throw new SyntaxError('truncated');}};
    const pathname=new URL(url).pathname;
    if(pathname.endsWith('/documents:commit')){
      assert.equal(options.method,'POST');const request=JSON.parse(options.body);commits.push(request);
      if(state.beforeCommit){const callback=state.beforeCommit;state.beforeCommit=null;callback();}
      if(state.forceConflict)return response(409,{error:{status:'ABORTED'}});
      for(const write of request.writes){
        assert.ok(Object.keys(write).every(key=>['update','currentDocument'].includes(key)),'mock accepts only documented REST write fields');
        const name=write.update&&write.update.name;assert.ok(name,'every mutation is a documented update');
        const id=name.split('/documents/')[1],saved=docs.get(id),condition=write.currentDocument;
        assert.ok(condition,'every mutation has an optimistic precondition');
        if((condition.exists===false && saved)||(condition.updateTime && (!saved||saved.updateTime!==condition.updateTime)))return response(412,{error:{status:'FAILED_PRECONDITION'}});
      }
      // All preconditions pass before any document changes: one atomic commit.
      for(const write of request.writes)if(write.update){const id=write.update.name.split('/documents/')[1];docs.set(id,{fields:clone(write.update.fields),updateTime:stamp()});}
      return response(200,{commitTime:stamp(),writeResults:request.writes.map(()=>({updateTime:stamp()}))});
    }
    assert.equal(options.method||'GET','GET');const id=decodeURIComponent(pathname.split('/documents/')[1]);
    return docs.has(id)?response(200,clone(docs.get(id))):response(404,{error:{status:'NOT_FOUND'}});
  };
  return {docs,calls,commits,state,put,fetcher,data:id=>decode({mapValue:{fields:docs.get(id).fields}})};
}
function fixture(fetcher){
  const context=vm.createContext({Date:Clock,Intl,URL,URLSearchParams,TextEncoder,Uint8Array,crypto:webcrypto,AbortController,setTimeout,clearTimeout,
    fetch:fetcher,ToyCloudConfig:{projectId:'mock-project',apiKey:'test-public-key'},localStorage:{setItem(){},getItem(){return null;}}});
  for(const file of ['judge.js','engine.js','cloud.js'])vm.runInContext(fs.readFileSync(path.join(ROOT,file),'utf8'),context,{filename:file});
  return {api:context.ToyCloud,engine:context.ToyEngine};
}
const cases=[],test=(name,fn)=>cases.push([name,fn]);
test('REST codec round-trips JSON values and GET has a bounded AbortSignal',async()=>{
  const s=server(),{api}=fixture(s.fetcher),db=api.createRESTFirestore({projectId:'mock-project',apiKey:'public'});
  const value={nil:null,on:true,off:false,text:'鲸鱼',n:7,decimal:.125,array:[null,'a',2],empty:[],map:{},nested:{a:[{b:'c'}]}};
  s.put('families/codec',value);
  const result=await db.runTransaction(async tx=>(await tx.get(db.collection('families').doc('codec'))).data());
  assert.deepEqual(clone(result),value);assert.ok(s.calls[0].signal instanceof AbortSignal);assert.equal(s.commits.length,0);
});
test('REST creation writes two documents atomically with exists:false guards',async()=>{
  const s=server(),{api}=fixture(s.fetcher),db=api.createRESTFirestore({projectId:'mock-project'});
  await db.runTransaction(async tx=>{
    const root=db.collection('families').doc('root'),year=db.collection('families').doc('year');
    assert.equal((await tx.get(root)).exists,false);assert.equal((await tx.get(year)).exists,false);
    tx.set(root,{state:{years:['2026-2027']}});tx.set(year,{state:{questions:[]}});
  });
  assert.equal(s.commits.length,1);assert.equal(s.commits[0].writes.length,2);
  assert.ok(s.commits[0].writes.every(write=>write.currentDocument.exists===false));assert.equal(s.docs.size,2);
});
test('REST repair conditionally reapplies unchanged root and preserves a simultaneous Mac insert after retry',async()=>{
  const s=server(),{api,engine}=fixture(s.fetcher),id=await api.familyId('TEST-FAMILY');
  s.put('families/'+id,{state:{schemaVersion:1,kind:'toyshop-family',years:['2026-2027'],time_zone:'America/Los_Angeles'},updatedAt:Clock.now()});
  const q={id:'q1',school_year:'2026-2027',toy_id:'napwhale',prompt:'1+1=?',answer_spec:{type:'number',expected:'2'},status:'broken',phase:'initial',repair_count:0};
  const doc=engine.createYearDoc('2026-2027',{now:new Clock()});doc.questions.push(q);
  const yearId='families/'+id+'-2026-2027';s.put(yearId,{state:clone(doc),updatedAt:Clock.now()});await api.connect('TEST-FAMILY');
  s.state.beforeCommit=()=>{const latest=s.data(yearId);latest.state.questions.push({...clone(q),id:'mac-new'});s.put(yearId,latest);};
  const result=await api.request('/api/answer',{id:'q1',answers:{answer:'2'}});
  assert.equal(result.correct,true);assert.equal(s.commits.length,2);
  assert.ok(s.commits.every(commit=>commit.writes.some(write=>write.update.name.endsWith('/'+id)&&write.currentDocument.updateTime)));
  const saved=s.data(yearId).state;assert.equal(saved.questions.length,2);assert.equal(saved.questions[0].status,'repaired');assert.equal(saved.questions[1].id,'mac-new');assert.equal(saved.attempts.length,1);
});
test('REST root guard conflict recomputes without committing a stale year decision',async()=>{
  const s=server(),{api}=fixture(s.fetcher),db=api.createRESTFirestore({projectId:'mock-project'});
  s.put('families/root',{version:1});s.put('families/year',{seen:0});let runs=0;
  s.state.beforeCommit=()=>s.put('families/root',{version:2});
  await db.runTransaction(async tx=>{runs++;const root=await tx.get(db.collection('families').doc('root'));const year=db.collection('families').doc('year');await tx.get(year);tx.set(year,{seen:root.data().version});});
  assert.equal(runs,2);assert.equal(s.data('families/year').seen,2);
});
test('REST conflicts stop after six attempts with no partial changes',async()=>{
  const s=server(),{api}=fixture(s.fetcher),db=api.createRESTFirestore({projectId:'mock-project'});s.put('families/x',{value:1});s.state.forceConflict=true;
  await assert.rejects(db.runTransaction(async tx=>{const ref=db.collection('families').doc('x');await tx.get(ref);tx.set(ref,{value:2});}),/另一台设备/);
  assert.equal(s.commits.length,6);assert.equal(s.data('families/x').value,1);
});
test('REST transport errors fail immediately without conflict retries',async()=>{
  const s=server(),{api}=fixture(s.fetcher),db=api.createRESTFirestore({projectId:'mock-project'});s.state.offline=true;
  await assert.rejects(db.runTransaction(async tx=>tx.get(db.collection('families').doc('x'))),error=>error.code==='unavailable');assert.equal(s.calls.length,1);
});
test('REST timeout aborts once and never starts a retry cycle',async()=>{
  let calls=0;
  const fetcher=(url,{signal})=>{calls++;return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{name:'AbortError'})),{once:true}));};
  const {api}=fixture(fetcher),db=api.createRESTFirestore({projectId:'mock-project'},{timeout:10});
  await assert.rejects(db.runTransaction(async tx=>tx.get(db.collection('families').doc('x'))),error=>error.code==='deadline-exceeded');assert.equal(calls,1);
});
test('REST permission errors and malformed responses never become empty documents',async()=>{
  let calls=0;const {api}=fixture(async()=>{calls++;return {ok:false,status:403,json:async()=>({error:{status:'PERMISSION_DENIED'}})};});
  const db=api.createRESTFirestore({projectId:'mock-project'});
  await assert.rejects(db.runTransaction(async tx=>tx.get(db.collection('families').doc('x'))),error=>error.code==='permission-denied');assert.equal(calls,1);
  const s=server(),other=fixture(s.fetcher);s.state.malformed=true;
  await assert.rejects(other.api.createRESTFirestore({projectId:'mock-project'}).runTransaction(async tx=>tx.get(other.api.createRESTFirestore({projectId:'mock-project'}).collection('families').doc('x'))),error=>error.code==='unavailable');
});
test('REST enforces reads before writes and read-before-set discipline',async()=>{
  const s=server(),{api}=fixture(s.fetcher),db=api.createRESTFirestore({projectId:'mock-project'});
  await assert.rejects(db.runTransaction(async tx=>tx.set(db.collection('families').doc('x'),{})),/先读取/);
  await assert.rejects(db.runTransaction(async tx=>{const ref=db.collection('families').doc('x');await tx.get(ref);tx.set(ref,{});await tx.get(ref);}),/先读取/);assert.equal(s.commits.length,0);
});
(async()=>{for(const [name,fn]of cases){await fn();process.stdout.write('PASS '+name+'\n');}process.stdout.write(`${cases.length} REST tests passed\n`);})().catch(error=>{console.error(error);process.exitCode=1;});

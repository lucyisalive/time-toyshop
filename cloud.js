/* Family-code cloud transport. No family code, answer bank or student photo is published here. */
'use strict';
(() => {
  const STORAGE_KEY='toyshop_family_code_v1';
  const MAX_DOCUMENT_BYTES=900000;
  const figureCache=new Map();
  let database=null,active=null,connectionVersion=0,readyCallback=null,openingCallback=null,connecting=false,pendingFragment=false;
  const $=id=>document.getElementById(id);
  const hasDOM=()=>typeof document!=='undefined';
  function normalizeCode(value) { return String(value || '').normalize('NFKC').replace(/[\s\-‐‑‒–—―]/gu,'').toUpperCase(); }
  async function familyId(code) {
    const normalized=normalizeCode(code);
    if(!normalized || normalized.length>128) throw new Error('请填写正确的家庭共享码。');
    if(!globalThis.crypto || !crypto.subtle) throw new Error('请用 Safari 重新打开小店网址，再试着连接。');
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('toyshop-v1:'+normalized));
    return 'toyshop-v1-'+Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
  }
  function createRESTFirestore(config,{fetcher=globalThis.fetch,timeout=15000,maxAttempts=6}={}) {
    if(typeof fetcher!=='function') throw new Error('这个浏览器暂时无法连接云存档，请用 Safari 重新打开。');
    const project=String(config.projectId || ''),databaseId=String(config.databaseId || '(default)');
    if(!/^[a-z0-9-]+$/.test(project) || !/^[a-zA-Z0-9()_-]+$/.test(databaseId)) throw new Error('小店的云端入口设置不正确。');
    const documentRoot='projects/'+project+'/databases/'+databaseId+'/documents';
    const endpoint='https://firestore.googleapis.com/v1/'+documentRoot;
    const apiQuery=config.apiKey?'?key='+encodeURIComponent(config.apiKey):'';
    const copy=value=>JSON.parse(JSON.stringify(value));
    function encode(value) {
      if(value===null) return {nullValue:null};
      if(typeof value==='string') return {stringValue:value};
      if(typeof value==='boolean') return {booleanValue:value};
      if(typeof value==='number' && Number.isFinite(value)) return Number.isSafeInteger(value)?{integerValue:String(value)}:{doubleValue:value};
      if(Array.isArray(value)) return {arrayValue:{values:value.map(encode)}};
      if(value && typeof value==='object') {
        const fields=Object.create(null);
        for(const [key,item] of Object.entries(value)) if(item!==undefined) fields[key]=encode(item);
        return {mapValue:{fields}};
      }
      throw new Error('云存档里有一项内容暂时无法保存，请让家长在 Mac 对话中检查。');
    }
    function decode(value) {
      if(!value || typeof value!=='object') throw new Error('云存档暂时没有读完整，请稍后重试。');
      if('nullValue' in value) return null;
      if('stringValue' in value) return value.stringValue;
      if('booleanValue' in value) return value.booleanValue;
      if('integerValue' in value) {const n=Number(value.integerValue);if(Number.isSafeInteger(n))return n;}
      if('doubleValue' in value && Number.isFinite(value.doubleValue)) return value.doubleValue;
      if('timestampValue' in value) return value.timestampValue;
      if('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
      if('mapValue' in value) {
        const result=Object.create(null);
        for(const [key,item] of Object.entries(value.mapValue.fields || {})) result[key]=decode(item);
        return result;
      }
      throw new Error('云存档里有一项内容暂时无法读取，请让家长在 Mac 对话中检查。');
    }
    async function http(url,options={}) {
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),timeout);
      try {
        const response=await fetcher(url,{...options,cache:'no-store',signal:controller.signal});
        let data;
        try{data=await response.json();}catch(_){throw Object.assign(new Error('Firestore response is incomplete'),{code:'unavailable'});}
        if(!response.ok) {
          const status=data && data.error && data.error.status;
          const error=Object.assign(new Error('Firestore request failed'),{httpStatus:response.status,restStatus:status,
            code:status==='PERMISSION_DENIED'?'permission-denied':status==='NOT_FOUND'?'not-found':'unavailable'});
          error.conflict=response.status===409 || response.status===412 || status==='ABORTED' || status==='FAILED_PRECONDITION';
          throw error;
        }
        return data;
      }catch(error){
        if(error && error.name==='AbortError') throw Object.assign(new Error('Firestore request timed out'),{code:'deadline-exceeded'});
        if(error && (error.code || error.httpStatus)) throw error;
        throw Object.assign(new Error('Firestore network is unavailable'),{code:'unavailable'});
      }finally{clearTimeout(timer);}
    }
    function ref(collection,id) {
      if(typeof collection!=='string' || !collection || collection.includes('/') || typeof id!=='string' || !id || id.includes('/')) throw new Error('小店的云存档位置不正确。');
      return {name:documentRoot+'/'+collection+'/'+id,url:endpoint+'/'+encodeURIComponent(collection)+'/'+encodeURIComponent(id)+apiQuery};
    }
    async function read(reference) {
      try {
        const raw=await http(reference.url);
        if(typeof raw.updateTime!=='string' || !raw.updateTime) throw Object.assign(new Error('Firestore response is incomplete'),{code:'unavailable'});
        const data=decode({mapValue:{fields:raw.fields || {}}});
        return {exists:true,updateTime:raw.updateTime,data:()=>copy(data)};
      }catch(error){if(error.code==='not-found')return {exists:false,data:()=>undefined};throw error;}
    }
    const precondition=snapshot=>snapshot.exists?{updateTime:snapshot.updateTime}:{exists:false};
    return {
      collection:name=>({doc:id=>ref(name,id)}),
      async runTransaction(callback) {
        for(let attempt=0;attempt<maxAttempts;attempt++) {
          const reads=new Map(),writes=new Map();let hasWrite=false;
          const result=await callback({
            async get(reference){
              if(hasWrite) throw new Error('请先读取小店记录，再保存修复。');
              if(!reads.has(reference.name)) reads.set(reference.name,{reference,snapshot:await read(reference)});
              return reads.get(reference.name).snapshot;
            },
            set(reference,value){
              if(!reads.has(reference.name)) throw new Error('请先读取小店记录，再保存修复。');
              hasWrite=true;writes.set(reference.name,{reference,value:copy(value)});
            }
          });
          if(!writes.size) return result;
          const mutations=[];
          for(const [name,{reference,value}] of writes) mutations.push({update:{name:reference.name,fields:encode(value).mapValue.fields},currentDocument:precondition(reads.get(name).snapshot)});
          // Public REST writes have no verify operation. Reapply the exact
          // original value with its updateTime guard to validate unchanged
          // dependencies, including the family root, in the same atomic commit.
          for(const [name,{reference,snapshot}] of reads) if(!writes.has(name)) {
            if(!snapshot.exists) throw new Error('还有一份小店记录暂时没有读到，请稍后重试。');
            mutations.push({update:{name:reference.name,fields:encode(snapshot.data()).mapValue.fields},currentDocument:precondition(snapshot)});
          }
          try {
            await http(endpoint+':commit'+apiQuery,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({writes:mutations})});
            return result;
          }catch(error){
            if(!error.conflict) throw error;
            if(attempt===maxAttempts-1) throw new Error('小店正在同步另一台设备的变化，请稍后再试一次。');
          }
        }
      }
    };
  }
  function db() {
    if(database) return database;
    const outer=globalThis.ToyCloudConfig || {};
    const config=outer.firebaseConfig || outer.firebase || outer;
    if(!config.projectId || !config.apiKey) throw new Error('小店的云端入口还没有准备好，请让家长在 Mac 对话中告诉我。');
    database=globalThis.ToyCloud.createRESTFirestore(config);
    return database;
  }
  function validRoot(snapshot) {
    if(!snapshot.exists) throw new Error('没有找到这间小店，请核对家庭共享码。');
    const value=snapshot.data(),state=value && value.state;
    if(!state || state.kind!=='toyshop-family' || state.schemaVersion!==1 || !Array.isArray(state.years) || !state.years.every(y=>/^\d{4}-\d{4}$/.test(y))) throw new Error('这间小店的记录暂时无法读取，请让家长在 Mac 对话中告诉我。');
    const timeZone=state.time_zone || 'America/Los_Angeles';
    try {new Intl.DateTimeFormat('en-US',{timeZone}).format(new Date());} catch(_){throw new Error('小店的学年设置暂时无法读取，请让家长检查。');}
    return {value,state,timeZone};
  }
  function checkYear(value,year) {
    try{ToyEngine.validateYearDoc(value,year);}catch(_){throw new Error('这一学年的记录暂时无法读取，请让家长在 Mac 对话中告诉我。');}
    return value;
  }
  function checkSize(state) {
    if(new TextEncoder().encode(JSON.stringify({state,updatedAt:Date.now()})).length>MAX_DOCUMENT_BYTES) throw new Error('这一学年的记录已经很多，暂时无法保存新变化。请让家长在 Mac 对话中整理归档后重试。');
  }
  function status(connected) {
    if(!hasDOM()) return;
    const label=$('cloud-save-label');
    if(label){label.textContent=connected?'已连家庭云存档':'云存档暂时未连上';label.classList.toggle('is-offline',!connected);}
  }
  function networkError(error) {
    if(error && error.message && !/^(Firebase|Firestore)/.test(error.message) && !error.code) return error;
    if(error && error.code==='permission-denied') return new Error('暂时无法连接这间小店，请让家长在 Mac 对话中告诉我。');
    if(error && error.code==='deadline-exceeded') return new Error('这次连接等得有些久，请检查网络后重试。');
    return new Error('暂时没有连上云存档，请检查网络后重试。');
  }
  async function yearTransaction(connection,requestedYear,operation) {
    if(!globalThis.ToyEngine) throw new Error('小店还没有准备好，请检查网络后重新打开。');
    const firestore=db();
    return firestore.runTransaction(async transaction=>{
      const rootRef=firestore.collection('families').doc(connection.id);
      const root=validRoot(await transaction.get(rootRef));
      const now=new Date();
      const currentYear=ToyEngine.schoolYear(now,root.timeZone);
      const year=requestedYear || currentYear;
      if(!/^\d{4}-\d{4}$/.test(year) || (year!==currentYear && !root.state.years.includes(year))) throw new Error('没有找到这一学年的记录。');
      const yearRef=firestore.collection('families').doc(connection.id+'-'+year);
      const yearSnapshot=await transaction.get(yearRef);
      let state,changed=false,rootChanged=false;
      if(yearSnapshot.exists) state=checkYear(yearSnapshot.data().state,year);
      else if(year===currentYear) {state=ToyEngine.createYearDoc(year,{now,timeZone:root.timeZone});changed=true;}
      else throw new Error('没有找到这一学年的记录。');
      if(!root.state.years.includes(year)){root.state.years=[...root.state.years,year].sort();rootChanged=true;}
      changed=ToyEngine.refresh(state,{now,timeZone:root.timeZone}) || changed;
      const outcome=operation(state,{now,timeZone:root.timeZone,currentYear,schoolYears:root.state.years});
      if(outcome && outcome.changed) changed=true;
      if(changed){checkSize(state);transaction.set(yearRef,{state,updatedAt:Date.now()});}
      if(rootChanged){checkSize(root.state);transaction.set(rootRef,{state:root.state,updatedAt:Date.now()});}
      return outcome ? outcome.result : null;
    });
  }
  async function connect(code) {
    const normalized=normalizeCode(code),codeId=await familyId(normalized);
    const firestore=db();
    // A simpler shared code names the original shop; learning records and
    // picture documents continue to use that shop's existing document ID.
    const id=await firestore.runTransaction(async transaction=>{
      const snapshot=await transaction.get(firestore.collection('families').doc(codeId));
      const value=snapshot.exists && snapshot.data(),state=value && value.state;
      if(state && state.kind==='toyshop-family-alias'){
        if(state.schemaVersion!==1 || typeof state.target_id!=='string' ||
           !/^toyshop-v1-[a-f0-9]{64}$/.test(state.target_id) || state.target_id===codeId) {
          throw new Error('这间小店的连接码暂时无法读取，请让家长在 Mac 对话中告诉我。');
        }
        // Validate exactly one destination. An alias chain or missing shop is
        // refused before any year document can be created or changed.
        validRoot(await transaction.get(firestore.collection('families').doc(state.target_id)));
        return state.target_id;
      }
      validRoot(snapshot);
      return codeId;
    });
    const candidate={code:normalized,id};
    await yearTransaction(candidate,null,(state,opts)=>({result:ToyEngine.getState(state,opts)}));
    active=candidate;connectionVersion++;
    try{localStorage.setItem(STORAGE_KEY,normalized);}catch(_){/* A private browser session can still play while open. */}
    status(true);
    return true;
  }
  async function request(path,body) {
    const url=new URL(path,'https://toyshop.invalid');
    const isState=url.pathname==='/api/state' && body===undefined;
    const isAnswer=url.pathname==='/api/answer' && body!==undefined;
    const isParentReady=url.pathname==='/api/parent-ready' && body!==undefined;
    if(!isState && !isAnswer && !isParentReady) throw new Error('家长管理请继续在 Mac 对话中操作。');
    if(url.searchParams.has('demo') || (body && body.demo)) throw new Error('这个入口连接的是你家的真实玩具店。');
    if(!active) throw new Error('请先填写家庭共享码，连接你的小店。');
    const connection=active,version=connectionVersion;
    try{
      const result=await yearTransaction(connection,url.searchParams.get('year'),(state,opts)=>{
        if(isState) return {result:ToyEngine.getState(state,opts)};
        if(isParentReady){
          if(!body || typeof body.id!=='string' || body.confirmed!==true) throw new Error('请由家长确认已经讲过，再开放这道题。');
          if(state.school_year!==opts.currentYear) throw new Error('往年的玩具记录只供查看。');
          const before=state.questions.find(q=>q.id===body.id);
          const waiting=before && before.status==='awaiting_parent';
          ToyEngine.parentReady(state,body.id,{now:opts.now,timeZone:opts.timeZone});
          const question=state.questions.find(q=>q.id===body.id);
          return {result:{ok:true,question:ToyEngine.publicQuestion(question)},changed:!!waiting};
        }
        if(!body || typeof body.id!=='string' || !body.answers || typeof body.answers!=='object' || Array.isArray(body.answers)) throw new Error('这个答案暂时没有读清楚，请重新填写。');
        if(state.school_year!==opts.currentYear) throw new Error('往年的玩具记录只供查看。');
        const result=ToyEngine.answer(state,body.id,body.answers,{now:opts.now,timeZone:opts.timeZone});
        return {result,changed:true};
      });
      if(version!==connectionVersion) throw new Error('已经切换小店，请重新打开这件玩具。');
      status(true);
      return result;
    }catch(error){status(false);throw networkError(error);}
  }
  async function loadFigures(question) {
    if(!active) throw new Error('请先连接你的小店，再打开原题图片。');
    const connection=active,version=connectionVersion;
    const figures=question && question.figures;
    if(figures===undefined) return [];
    if(!Array.isArray(figures)||figures.length>8) throw new Error('原题图片记录暂时无法读取。');
    const result=await Promise.all(figures.map(async meta=>{
      if(!meta || !/^[a-f0-9]{64}$/.test(meta.id) || !['image/jpeg','image/png'].includes(meta.mime) ||
         !Number.isInteger(meta.width)||meta.width<1||meta.width>4000 || !Number.isInteger(meta.height)||meta.height<1||meta.height>4000 ||
         typeof meta.alt!=='string'||!meta.alt.trim()||meta.alt.length>300) throw new Error('原题图片记录暂时无法读取。');
      const key=connection.id+':'+meta.id;
      let pending=figureCache.get(key);
      if(!pending){
        pending=(async()=>{
          const reference=db().collection('families').doc(connection.id+'-img-'+meta.id);
          const snapshot=await db().runTransaction(transaction=>transaction.get(reference));
          if(!snapshot.exists) throw new Error('原题图片暂未载入，请重试或让家长在 Mac 对话中告诉我。');
          const data=snapshot.data(),state=data && data.state;
          if(!state||state.schemaVersion!==1||state.kind!=='toyshop-image'||state.sha256!==meta.id||state.mime!==meta.mime ||
             state.width!==meta.width||state.height!==meta.height||typeof state.base64!=='string'||state.base64.length>615000||
             !/^[A-Za-z0-9+/]+={0,2}$/.test(state.base64)||state.base64.length%4!==0) throw new Error('原题图片没有读完整，请重新载入。');
          let bytes;
          try{bytes=Uint8Array.from(atob(state.base64),c=>c.charCodeAt(0));}catch(_){throw new Error('原题图片没有读完整，请重新载入。');}
          if(bytes.length<8||bytes.length>450*1024) throw new Error('原题图片大小不正确，请让家长检查。');
          const digest=await crypto.subtle.digest('SHA-256',bytes);
          const hash=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
          if(hash!==meta.id) throw new Error('原题图片没有读完整，请重新载入。');
          return 'data:'+state.mime+';base64,'+state.base64;
        })();
        figureCache.set(key,pending);
        if(figureCache.size>24) figureCache.delete(figureCache.keys().next().value);
        pending.catch(()=>{if(figureCache.get(key)===pending) figureCache.delete(key);});
      }
      const src=await pending;
      if(version!==connectionVersion) throw new Error('已经切换小店，请重新打开这道题。');
      return {id:meta.id,mime:meta.mime,width:meta.width,height:meta.height,alt:meta.alt,src};
    }));
    return result;
  }
  function showGate(message='') {
    if(!hasDOM()) return;
    if(openingCallback) openingCallback();
    $('shop').hidden=true;$('cloud-gate').hidden=false;
    $('family-error').textContent=message;$('family-error').hidden=!message;
    $('family-cancel').hidden=!active;
    $('family-submit').disabled=false;
    $('family-submit').textContent='打开我的小店';
    if(active) $('family-code').value=active.code;
  }
  function showShop() {
    $('cloud-gate').hidden=true;$('shop').hidden=false;
    $('cloud-open-label').textContent='切换小店';
    status(true);
  }
  async function enter(code) {
    if(connecting) return;
    connecting=true;
    $('family-submit').disabled=true;$('family-submit').textContent='正在点亮店里的灯…';
    $('family-error').hidden=true;
    try{
      await connect(code);
      if(pendingFragment){const clean=new URL(location.href);clean.hash='';history.replaceState(null,'',clean.pathname+clean.search);pendingFragment=false;}
      showShop();
      if(readyCallback) await readyCallback();
    }catch(error){showGate(networkError(error).message);}
    finally{connecting=false;$('family-submit').disabled=false;$('family-submit').textContent='打开我的小店';}
  }
  function start({onConnected,onOpening}={}) {
    readyCallback=onConnected || null;openingCallback=onOpening || null;
    $('family-form').addEventListener('submit',event=>{event.preventDefault();enter($('family-code').value);});
    $('family-cancel').addEventListener('click',()=>{if(active && !connecting){showShop();if(readyCallback) readyCallback();}});
    let code='';
    const fragment=new URLSearchParams(location.hash.replace(/^#/,''));
    if(fragment.has('family')){
      code=fragment.get('family') || '';
      pendingFragment=true;
    }
    if(!code){try{code=localStorage.getItem(STORAGE_KEY) || '';}catch(_){}}
    if(new URLSearchParams(location.search).has('demo')){const clean=new URL(location.href);clean.searchParams.delete('demo');history.replaceState(null,'',clean.pathname+clean.search+clean.hash);}
    showGate();
    if(code){$('family-code').value=code;enter(code);}
  }
  globalThis.ToyCloud={normalizeCode,familyId,createRESTFirestore,connect,request,loadFigures,start,openConnection:()=>showGate(),hasConnection:()=>!!active};
})();

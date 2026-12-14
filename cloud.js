/* Family-code cloud transport. No family code, answer bank or student photo is published here. */
'use strict';
(() => {
  const STORAGE_KEY='toyshop_family_code_v1';
  const MAX_DOCUMENT_BYTES=900000;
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
  function db() {
    if(database) return database;
    if(!globalThis.firebase) throw new Error('连接服务还没有准备好，请检查网络后重新打开小店。');
    const outer=globalThis.ToyCloudConfig || {};
    const config=outer.firebaseConfig || outer.firebase || outer;
    if(!config.projectId || !config.apiKey) throw new Error('小店的云端入口还没有准备好，请让家长在 Mac 对话中告诉我。');
    const app=firebase.apps.find(item=>item.name==='toyshop') || firebase.initializeApp(config,'toyshop');
    database=app.firestore();
    database.settings({ignoreUndefinedProperties:true});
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
    const normalized=normalizeCode(code),id=await familyId(normalized);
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
    if(!isState && !isAnswer) throw new Error('家长管理请继续在 Mac 对话中操作。');
    if(url.searchParams.has('demo') || (body && body.demo)) throw new Error('这个入口连接的是你家的真实玩具店。');
    if(!active) throw new Error('请先填写家庭共享码，连接你的小店。');
    const connection=active,version=connectionVersion;
    try{
      const result=await yearTransaction(connection,url.searchParams.get('year'),(state,opts)=>{
        if(isState) return {result:ToyEngine.getState(state,opts)};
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
  globalThis.ToyCloud={normalizeCode,familyId,connect,request,start,openConnection:()=>showGate(),hasConnection:()=>!!active};
})();

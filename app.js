'use strict';

// Update notices never navigate until a parent or child chooses to reopen.
function createToyUpdateController({document,location,fetcher,readFamily,isBusy,hasDialog,now=Date.now,random=Math.random,version=1404}) {
  let availableVersion=version,checking=false,reopening=false;
  const $=id=>document.getElementById(id);
  function safe(){return !isBusy() && !hasDialog();}
  function refreshUI(){
    const permitted=safe();
    $('update-banner').hidden=!(availableVersion>version && permitted);
    $('update-reopen').disabled=!permitted || reopening;
    $('family-reopen').disabled=!permitted || reopening;
  }
  function latestURL(){
    const current=new URL(location.href),directory=new URL('./',current);
    const target=new URL('start.html',directory);
    if(target.origin!==current.origin || target.pathname!==directory.pathname+'start.html') throw new Error('无法重新打开小店。');
    target.hash=current.hash;
    const code=String(readFamily() || '').trim();
    if(code && code.length<=200){const fragment=new URLSearchParams(current.hash.replace(/^#/,''));fragment.set('family',code);target.hash=fragment.toString();}
    return target.href;
  }
  function reopen(){
    if(!safe() || reopening) return false;
    const target=latestURL();
    reopening=true;refreshUI();
    try{location.replace(target);return true;}
    catch(_){reopening=false;refreshUI();return false;}
  }
  async function check(){
    if(checking) return;
    checking=true;
    const controller=typeof AbortController==='function'?new AbortController():null;
    const timer=controller?setTimeout(()=>controller.abort(),8000):null;
    try{
      const current=new URL(location.href),probe=new URL('version.json',new URL('./',current));
      if(probe.origin!==current.origin) return;
      probe.searchParams.set('check',String(now())+'-'+String(random()).slice(2));
      const response=await fetcher(probe.href,{cache:'no-store',...(controller?{signal:controller.signal}:{})});
      if(!response.ok) return;
      const result=await response.json();
      if(result && Number.isSafeInteger(result.version) && result.version>version) availableVersion=Math.max(availableVersion,result.version);
    }catch(_){/* An unavailable update check must not interrupt the game. */}
    finally{if(timer!==null)clearTimeout(timer);checking=false;refreshUI();}
  }
  return {check,reopen,refreshUI,latestURL};
}
if(typeof module==='object' && module.exports) module.exports={createToyUpdateController};

(() => {
  if(typeof document==='undefined') return;
  const $ = (id) => document.getElementById(id);
  let TOYS = Object.create(null);
  let LEGACY_ALIASES = Object.create(null);
  let catalogReady = false;
  const app = {year:null,zone:'workbench',state:null,selected:null,busy:false,sound:false,audio:null,polling:false,stateRequest:0,selectionVersion:0,figureRequest:0,figuresReady:true,parentQuestionId:null};
  const updates=createToyUpdateController({document,location,fetcher:fetch,
    readFamily:()=>!$('cloud-gate').hidden?$('family-code').value:'',
    isBusy:()=>app.busy,hasDialog:()=>!!document.querySelector('dialog[open]')});
  let toastTimer, playTimer, repairSwapTimer, repairEndTimer;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function yearText(year) { return String(year || '').replace('-', '—'); }
  function query(extra={}) {
    const params = new URLSearchParams();
    if (app.year) params.set('year',app.year);
    for (const [key,value] of Object.entries(extra)) if (value !== null && value !== undefined) params.set(key,String(value));
    const value=params.toString();
    return value ? `?${value}` : '';
  }
  async function request(path, body) {
    return window.ToyCloud.request(path,body);
  }
  function toast(text) {
    clearTimeout(toastTimer);
    $('toast').textContent = text;
    $('toast').hidden = false;
    toastTimer = setTimeout(() => {$('toast').hidden = true;},5000);
  }
  function toyFor(toyId) {
    const id=LEGACY_ALIASES[toyId] || toyId;
    const toy=TOYS[id];
    if(!toy) throw new Error('有一件玩具的资料暂时没有对上，请在 Mac 对话里检查。');
    return toy;
  }
  function frameFor(toy) {
    if(!toy.canvas && !toy.frame) {
      return {canvas:{width:1024,height:1536},frame:{x:0,y:toy.row*512,width:512,height:512}};
    }
    const canvas=toy.canvas,frame=toy.frame;
    const integer=(value,min=1)=>Number.isInteger(value) && value>=min && value<=8192;
    if(!canvas || !frame || !integer(canvas.width) || !integer(canvas.height) ||
      !integer(frame.x,0) || !integer(frame.y,0) || !integer(frame.width) || !integer(frame.height) ||
      frame.x+frame.width*2>canvas.width || frame.y+frame.height>canvas.height ||
      Math.max(frame.width,frame.height)>=Math.min(canvas.width,canvas.height)) {
      throw new Error('有一件玩具的图片位置暂时没有对上，请在 Mac 对话里检查。');
    }
    return {canvas:{...canvas},frame:{...frame}};
  }
  async function loadCatalog() {
    const response=await fetch('assets/toys.json',{cache:'no-store'});
    if(!response.ok) throw new Error('玩具目录暂时没有准备好，请重新试一次。');
    const catalog=await response.json();
    const animations=new Set(['nod','sway','stack','hug','float','spin','bow','sail','roll','swing','rattle']);
    if(catalog.version!==2 || !Array.isArray(catalog.toys) || !catalog.toys.length) throw new Error('玩具目录不完整，请在 Mac 对话里检查。');
    const toys=Object.create(null),atlases=new Map();
    for(const toy of catalog.toys) {
      if(!toy || typeof toy.id!=='string' || !/^[a-z][a-z0-9-]*$/.test(toy.id) || toys[toy.id] ||
        !['name','play','note'].every(key=>typeof toy[key]==='string' && toy[key].trim()) ||
        typeof toy.atlas!=='string' || !/^\/assets\/toys-v2\/[a-z0-9-]+\.png$/.test(toy.atlas) ||
        !Number.isInteger(toy.row) || toy.row<0 || toy.row>2 || !animations.has(toy.animation)) {
        throw new Error('有一件玩具的资料不完整，请在 Mac 对话里检查。');
      }
      const {canvas,frame}=frameFor(toy);
      const atlas=toy.atlas.replace(/^\//,'');
      const prior=atlases.get(atlas);
      if(prior && (prior.width!==canvas.width || prior.height!==canvas.height)) throw new Error('同一组玩具图片的尺寸记录不一致，请在 Mac 对话里检查。');
      atlases.set(atlas,canvas);
      toys[toy.id]=Object.freeze({...toy,atlas,canvas:Object.freeze(canvas),frame:Object.freeze(frame)});
    }
    const aliases=Object.create(null);
    for(const [oldId,newId] of Object.entries(catalog.legacy_aliases || {})) {
      if(!/^[a-z][a-z0-9-]*$/.test(oldId) || typeof newId!=='string' || !toys[newId]) throw new Error('旧玩具资料暂时没有对上，请在 Mac 对话里检查。');
      aliases[oldId]=newId;
    }
    await Promise.all([...atlases.entries()].map(([src,canvas])=>new Promise((resolve,reject)=>{
      const picture=new Image();
      picture.onload=()=>{
        if(picture.naturalWidth!==canvas.width || picture.naturalHeight!==canvas.height) reject(new Error('有一组玩具图片的尺寸暂时没有对上，请在 Mac 对话里检查。'));
        else resolve();
      };
      picture.onerror=()=>reject(new Error('有一组玩具图片还没有准备好，请重新试一次。'));
      picture.src=src;
    })));
    TOYS=toys;LEGACY_ALIASES=aliases;catalogReady=true;
  }
  function sprite(node,toyId,fixed) {
    const toy=toyFor(toyId),{canvas,frame}=toy;
    const size=Math.max(frame.width,frame.height);
    const x=frame.x+(fixed?frame.width:0),y=frame.y;
    const marginX=(size-frame.width)/2,marginY=(size-frame.height)/2;
    const position=(margin,offset,total)=>size===total?0:(margin-offset)/(size-total)*100;
    const percent=value=>`${Number(value.toFixed(6))}%`;
    node.style.setProperty('--sprite-sheet', `url("${toy.atlas}")`);
    node.style.setProperty('--sprite-width',percent(canvas.width/size*100));
    node.style.setProperty('--sprite-height',percent(canvas.height/size*100));
    node.style.setProperty('--sprite-x',percent(position(marginX,x,canvas.width)));
    node.style.setProperty('--sprite-y',percent(position(marginY,y,canvas.height)));
    node.style.setProperty('--sprite-clip-x',percent(marginX/size*100));
    node.style.setProperty('--sprite-clip-y',percent(marginY/size*100));
  }
  async function prepareShop() {
    $('catalog-error').hidden=true;$('empty-store').hidden=true;$('toy-room').hidden=true;$('loading').hidden=false;
    $('catalog-retry').disabled=true;
    try {
      await loadCatalog();
      await loadState();
    } catch(error) {
      catalogReady=false;
      $('loading').hidden=true;
      $('catalog-error-message').textContent=error.message || '玩具暂时没有准备好，请重新试一次。';
      $('catalog-error').hidden=false;
    } finally { $('catalog-retry').disabled=false; }
  }
  function isArchive() { return !!app.state && app.state.school_year !== app.state.current_school_year; }
  function phaseName(q) {
    return ({initial:'首次修复',weekly:'一周后的再修复',settled:'已经修好',review:'总复习'})[q.phase] || '修复玩具';
  }
  async function loadState({quiet=false}={}) {
    if(!catalogReady) return;
    const requestId=++app.stateRequest;
    const context=app.year || '';
    app.polling=true;
    try {
      const data=await request(`/api/state${query()}`);
      if(requestId!==app.stateRequest || context!==(app.year || '')) return;
      if(!Array.isArray(data.questions)) throw new Error('暂时没有读到完整的店铺记录，请稍后重试。');
      for(const question of data.questions) toyFor(question.toy_id);
      const changed=!app.state || JSON.stringify(app.state)!==JSON.stringify(data);
      app.state=data;
      if(changed) renderRoom();
      if(!app.busy && app.selected && $('toy-dialog').open) {
        const fresh=data.questions.find(question=>question.id===app.selected.id);
        if(fresh && (fresh.status!==app.selected.status || fresh.phase!==app.selected.phase || fresh.prompt!==app.selected.prompt || JSON.stringify(fresh.figures || [])!==JSON.stringify(app.selected.figures || []))) openToy(fresh);
        else if(fresh) app.selected=fresh;
      }
      $('loading').hidden=true;
    } catch (error) {
      if(requestId!==app.stateRequest || context!==(app.year || '')) return;
      if (!quiet) {
        $('loading').hidden=true;
        toast(error.message);
        if (!app.state) {
          $('empty-store').hidden=false;
          $('empty-store').querySelector('h3').textContent='店门还没有打开。';
          $('empty-store').querySelector('p').textContent='暂时没有连上云存档，请检查网络后重试，或让家长在 Mac 对话中告诉我。';
        }
      }
    } finally { if(requestId===app.stateRequest) app.polling=false; }
  }
  function renderRoom() {
    const state=app.state;
    if (!state) return;
    const questions=state.questions || [];
    $('shop').classList.toggle('shelf-mode',app.zone==='shelf' && questions.length>0);
    const repaired=questions.filter(q=>q.status==='repaired');
    const pending=questions.filter(q=>q.status!=='repaired');
    $('school-year').textContent=`数学 · ${yearText(state.school_year)} 学年`;
    $('archive-banner').hidden=!isArchive();
    $('workbench-count').textContent=String(pending.length);
    $('shelf-count').textContent=String(repaired.length);
    $('workbench-tab').classList.toggle('active',app.zone==='workbench');
    $('shelf-tab').classList.toggle('active',app.zone==='shelf');
    $('workbench-tab').setAttribute('aria-pressed',String(app.zone==='workbench'));
    $('shelf-tab').setAttribute('aria-pressed',String(app.zone==='shelf'));
    $('empty-store').hidden=questions.length>0;
    $('toy-room').hidden=questions.length===0;
    if (!questions.length) {
      $('empty-store').querySelector('h3').textContent='第一件旧玩具，还在来的路上。';
      $('empty-store').querySelector('p').textContent='把错题照片和题号发到 Mac 对话里，录入后，它就会出现在这里。';
      $('room-eyebrow').textContent='灯已经点亮了';
      $('room-title').textContent='欢迎来到，你的玩具店。';
      $('room-description').textContent='一张工作台，一排空架子，等着慢慢装满。';
      $('shop-message').textContent='这间小店，会记得每一次修复。';
      return;
    }
    const shelf=app.zone==='shelf';
    const items=shelf?repaired:pending;
    $('room-eyebrow').textContent=shelf?'旧时光，重新发亮':'工作台上的小小期待';
    $('room-title').textContent=shelf?'它们，又能动起来了。':'今天，想修好哪一件？';
    $('room-description').textContent=shelf?'点一件修好的玩具，和它玩一会儿。':'选一件玩具，完成对应的题目，把它修好。';
    $('zone-caption').textContent=shelf?'陈列架 · 修好的玩具':'工作台 · 等待修复';
    $('zone-count').textContent=`${items.length} 件`;
    $('shop-message').textContent=shelf?'这些重新发亮的小东西，都是你修好的。':'先修一件，也很好。';
    const grid=$('toy-grid');
    grid.replaceChildren();
    grid.className=`toy-grid ${shelf?'shelf-grid':'workbench-grid'}`;
    let shelfRow=null;
    for (const [index,q] of items.entries()) {
      const button=el('button',`toy-card ${q.status==='repaired'?'repaired':q.status==='awaiting_parent'?'awaiting-parent':'broken'}`);
      button.type='button';
      button.setAttribute('aria-label',`${q.toy_name || toyFor(q.toy_id).name}，${q.status==='repaired'?'已经修好，点开玩一会儿':q.status==='awaiting_parent'?'等家长讲过再来修':'等待修复'}，第${q.question_no || ''}题`);
      const picture=el('span','toy-sprite');picture.setAttribute('aria-hidden','true');sprite(picture,q.toy_id,q.status==='repaired');
      const name=el('span','toy-name',q.toy_name || toyFor(q.toy_id).name);
      const tag=el('span','toy-tag',q.status==='awaiting_parent'?'先放一放':`第 ${q.question_no || '—'} 题`);
      const ribbon=el('span','toy-ribbon',q.status==='repaired'?'已修好':q.status==='awaiting_parent'?'等家长':'待修复');
      button.append(picture,name,tag,ribbon);
      button.addEventListener('click',()=>openToy(q));
      if(shelf) {
        if(index%3===0) {shelfRow=el('div','shelf-row');grid.append(shelfRow);}
        shelfRow.append(button);
      } else grid.append(button);
    }
    $('empty-zone').hidden=items.length>0;
    grid.hidden=items.length===0;
    if (!items.length) {
      const strong=el('strong','',shelf?'架子上，还留着位置。':'工作台收拾好了。');
      const p=el('p','',shelf?'修好第一件玩具，就能把它摆在这里。':'去陈列架看看，和修好的玩具玩一会儿吧。');
      $('empty-zone').replaceChildren(strong,p);
    }
  }
  function setZone(zone) { app.zone=zone;renderRoom(); }
  function makeFields(q) {
    const container=$('answer-fields');container.replaceChildren();
    if (q.input_kind==='choice' && Array.isArray(q.choices) && q.choices.length) {
      const fieldset=el('fieldset');fieldset.append(el('legend','','请选择答案'));
      for (const option of q.choices) {
        const label=el('label','choice-label');
        const input=el('input');input.type='radio';input.name='answer';input.value=typeof option==='string'?option:String(option.value);input.required=true;
        label.append(input,document.createTextNode(typeof option==='string'?option:option.label || option.value));fieldset.append(label);
      }
      container.append(fieldset);
      $('input-tip').textContent='选好答案，就可以试着修复它。';
    } else {
      const fields=q.answer_fields && q.answer_fields.length?q.answer_fields:[{key:'answer',label:'你的答案',placeholder:'在这里输入答案'}];
      for (const [index,field] of fields.entries()) {
        const label=el('label','answer-label');label.append(el('span','',field.label || `答案 ${index+1}`));
        const input=el('input');input.name=field.key || 'answer';input.autocomplete='off';input.spellcheck=false;input.required=true;input.placeholder=field.placeholder || '在这里输入答案';input.maxLength=500;input.setAttribute('aria-label',field.label || `答案 ${index+1}`);input.addEventListener('focus',()=>{setTimeout(()=>input.scrollIntoView({block:'nearest',behavior:'smooth'}),300);});label.append(input);container.append(label);
      }
      $('input-tip').textContent='填好答案，就可以试着修复它。';
    }
  }
  function setFeedback(text,kind='') {
    const box=$('answer-feedback');box.textContent=text;box.className=`answer-feedback ${kind}`;box.hidden=!text;
  }
  function updateParentRetry() {
    const waiting=app.selected && app.selected.status==='awaiting_parent' && !isArchive();
    $('parent-retry-area').hidden=!waiting;
    $('parent-retry').disabled=app.busy;
  }
  function openParentConfirmation() {
    if(app.busy || !app.selected || app.selected.status!=='awaiting_parent' || isArchive()) return;
    app.parentQuestionId=app.selected.id;
    $('parent-confirm-error').hidden=true;
    $('parent-confirm-submit').disabled=false;$('parent-confirm-submit').textContent='确认，重新作答';
    $('parent-confirm-cancel').disabled=false;
    if(!$('parent-confirm-dialog').open) $('parent-confirm-dialog').showModal();
  }
  async function confirmParentReady() {
    const qid=app.parentQuestionId,version=app.selectionVersion;
    if(app.busy || !qid || !app.selected || app.selected.id!==qid || app.selected.status!=='awaiting_parent' || isArchive()) return;
    app.busy=true;updateParentRetry();
    $('parent-confirm-submit').disabled=true;$('parent-confirm-submit').textContent='正在开放重试…';
    $('parent-confirm-cancel').disabled=true;$('parent-confirm-error').hidden=true;
    try {
      await request('/api/parent-ready',{id:qid,confirmed:true});
      const data=await request(`/api/state${query()}`);
      if(version!==app.selectionVersion || !app.selected || app.selected.id!==qid) return;
      const fresh=Array.isArray(data.questions) && data.questions.find(question=>question.id===qid);
      if(!fresh || fresh.status==='awaiting_parent') throw new Error('这道题的状态还没有更新，请稍后再试一次。');
      ++app.stateRequest;app.state=data;renderRoom();
      $('parent-confirm-dialog').close();
      openToy(fresh);
      if(fresh.status!=='repaired') setFeedback('可以重新试一次了，填好答案再交给修理台。');
    } catch(error) {
      if(version!==app.selectionVersion) return;
      $('parent-confirm-error').textContent=error.message || '暂时没有保存好，请检查网络后再试。';
      $('parent-confirm-error').hidden=false;
    } finally {
      app.busy=false;updateParentRetry();
      $('parent-confirm-submit').disabled=false;$('parent-confirm-submit').textContent='确认，重新作答';
      $('parent-confirm-cancel').disabled=false;updates.refreshUI();
    }
  }
  function openFigure(picture) {
    if(!app.selected || !$('toy-dialog').open) return;
    $('figure-dialog-title').textContent=picture.alt || '原题图片';
    $('figure-view-image').alt=picture.alt || '原题图片';
    $('figure-view-image').src=picture.src;
    if(!$('figure-dialog').open) $('figure-dialog').showModal();
  }
  async function loadQuestionFigures(q) {
    const requestId=++app.figureRequest,version=app.selectionVersion;
    const figures=Array.isArray(q.figures)?q.figures:[];
    const hasPictures=figures.length>0 || !!q.image_url;
    app.figuresReady=!hasPictures;$('submit-answer').disabled=app.busy || !app.figuresReady;
    $('question-figures').hidden=!hasPictures;$('figure-list').replaceChildren();
    $('figure-retry').hidden=true;$('figure-status').textContent=hasPictures?'正在取来原题图片…':'';
    if(!hasPictures) return;
    const current=()=>requestId===app.figureRequest && version===app.selectionVersion && app.selected && app.selected.id===q.id && $('toy-dialog').open;
    try {
      const pictures=figures.length?await window.ToyCloud.loadFigures(q):[{src:q.image_url,alt:'这件玩具对应的原题照片'}];
      if(!current()) return;
      if(!Array.isArray(pictures) || pictures.length!==(figures.length || 1)) throw new Error('原题图片还没有读完整。');
      const cards=await Promise.all(pictures.map(async(picture,index)=>{
        if(!picture || typeof picture.src!=='string' || (figures.length && !/^data:image\/(?:jpeg|png|webp);base64,/.test(picture.src))) throw new Error('原题图片暂时无法读取。');
        const alt=picture.alt || `原题图 ${index+1}`;
        const image=new Image();image.alt=alt;
        await new Promise((resolve,reject)=>{
          image.onload=()=>image.naturalWidth>0?resolve():reject(new Error('原题图片暂时无法显示。'));
          image.onerror=()=>reject(new Error('原题图片暂时无法显示。'));
          image.src=picture.src;
        });
        const button=el('button','question-figure');button.type='button';button.setAttribute('aria-label',`放大${alt}`);
        button.append(image,el('span','figure-caption',`${alt} · 点图放大`));
        button.addEventListener('click',()=>{if(current())openFigure({...picture,alt});});
        return button;
      }));
      if(!current()) return;
      $('figure-list').replaceChildren(...cards);$('figure-status').textContent='原题图';
      app.figuresReady=true;$('submit-answer').disabled=app.busy;
    } catch(error) {
      if(!current()) return;
      $('figure-list').replaceChildren();$('figure-status').textContent='原题图片暂未载入，请重新加载后再看题。';
      $('figure-retry').hidden=false;
    }
  }
  function openToy(q) {
    clearTimeout(repairSwapTimer);clearTimeout(repairEndTimer);
    ++app.selectionVersion;
    if($('figure-dialog').open) $('figure-dialog').close();
    app.selected=q;
    app.busy=false;
    const fixed=q.status==='repaired';
    const toy=toyFor(q.toy_id);
    $('toy-dialog-title').textContent=q.toy_name || toy.name;
    $('toy-stage').className=`toy-stage${fixed?' is-fixed':''}`;
    $('toy-stage').dataset.toy=toy.id;
    $('toy-stage').dataset.animation=toy.animation;
    sprite($('dialog-sprite'),q.toy_id,fixed);
    $('toy-stage-label').textContent=fixed?'陈列架':'工作台';
    $('toy-stage-note').textContent=fixed?toy.note:q.status==='awaiting_parent'?'先让它在工作台歇一会儿。':'完成对应的题目，给它一次重新发亮的机会。';
    $('play-toy').hidden=!fixed;$('play-toy').textContent=toy.play;
    $('question-tag').textContent=`第 ${q.question_no || '—'} 题`;
    $('phase-label').textContent=phaseName(q);
    $('question-prompt').textContent=q.prompt || '';
    $('question-prompt').hidden=!q.prompt;
    $('question-photo-wrap').hidden=true;$('question-photo').removeAttribute('src');
    $('answer-form').reset();makeFields(q);
    $('answer-form').hidden=fixed || q.status==='awaiting_parent' || isArchive();
    $('submit-answer').disabled=false;$('submit-answer').textContent='交给修理台';
    $('put-back').hidden=!fixed;
    $('put-back').textContent=fixed?'放回架子上':'回到工作台';
    setFeedback('');
    if (q.status==='awaiting_parent') {
      setFeedback('这件玩具先放一放，等家长讲过再来修。','waiting');
      $('put-back').hidden=false;$('put-back').textContent='先放回工作台';
    } else if (fixed) {
      setFeedback('它已经修好了，随时可以来玩。','success');
    } else if (isArchive()) {
      setFeedback('这是往年保存的玩具记录。','waiting');
      $('put-back').hidden=false;$('put-back').textContent='放回档案';
    }
    if (!$('toy-dialog').open) $('toy-dialog').showModal();
    updateParentRetry();loadQuestionFigures(q);updates.refreshUI();
  }
  async function submitAnswer(event) {
    event.preventDefault();
    if (app.busy || !app.selected) return;
    if(!app.figuresReady){setFeedback('原题图片还没准备好，请先重新加载图片。');return;}
    const answers={};
    for (const [key,value] of new FormData($('answer-form')).entries()) answers[key]=String(value).trim();
    const fields=app.selected.input_kind==='choice'?['answer']:(app.selected.answer_fields && app.selected.answer_fields.length?app.selected.answer_fields:[{key:'answer'}]).map(f=>f.key || 'answer');
    if (fields.some(key=>!answers[key])) {
      setFeedback('还有一个答案没填好，填好再试试。');
      const target=$('answer-form').querySelector('input:not([type="radio"])') || $('answer-form').querySelector('input');
      if (target) target.focus();
      return;
    }
    app.busy=true;$('submit-answer').disabled=true;$('submit-answer').textContent='修理台正在检查…';setFeedback('');
    try {
      const result=await request('/api/answer',{id:app.selected.id,answers});
      if (result.correct===true) {
        const q=result.question || {...app.selected,status:'repaired'};
        app.selected=q;
        $('answer-form').hidden=true;
        if(!result.duplicate) {
          $('toy-stage').classList.add('is-repairing','is-fixed');
          repairSwapTimer=window.setTimeout(()=>{if(app.selected && app.selected.id===q.id && $('toy-dialog').open) sprite($('dialog-sprite'),q.toy_id,true);},300);
          repairEndTimer=window.setTimeout(()=>$('toy-stage').classList.remove('is-repairing'),1450);
        } else {
          $('toy-stage').classList.add('is-fixed');sprite($('dialog-sprite'),q.toy_id,true);
        }
        $('toy-stage-label').textContent=result.duplicate?'陈列架':'修好了';
        $('toy-stage-note').textContent='旧玩具，又有了新的光。';
        $('play-toy').hidden=false;$('play-toy').textContent=toyFor(q.toy_id).play;
        $('put-back').hidden=false;$('put-back').textContent='放回架子上';
        setFeedback(result.duplicate?'这件玩具已经修好，可以安心放在架子上。':'修好了！把它放到架子上，或者先玩一会儿。','success');
        if(!result.duplicate) playSound('success');
      } else if (result.correct===false) {
        app.selected=result.question || {...app.selected,status:'awaiting_parent'};
        $('answer-form').hidden=true;
        $('toy-stage-note').textContent='先让它在工作台歇一会儿。';
        setFeedback('这件玩具先放一放，等家长讲过再来修。','waiting');
        $('put-back').hidden=false;$('put-back').textContent='先放回工作台';
      } else if(result.status==='awaiting_parent' || (result.question && result.question.status==='awaiting_parent')) {
        app.selected=result.question || {...app.selected,status:'awaiting_parent'};
        $('answer-form').hidden=true;
        $('toy-stage-note').textContent='先让它在工作台歇一会儿。';
        setFeedback('这件玩具先放一放，等家长讲过再来修。','waiting');
        $('put-back').hidden=false;$('put-back').textContent='先放回工作台';
      } else {
        setFeedback(result.feedback || '这个答案的写法还没有读清楚，请换一种写法再试试。');
      }
      await loadState({quiet:true});
    } catch(error) { setFeedback(error.message); }
    finally {app.busy=false;$('submit-answer').disabled=!app.figuresReady;$('submit-answer').textContent='交给修理台';updateParentRetry();updates.refreshUI();}
  }
  function closeToy() {
    if (app.busy) return;
    const repaired=app.selected && app.selected.status==='repaired';
    $('toy-dialog').close();
    if(repaired) setZone('shelf');
    loadState({quiet:true});
  }
  function playSound(kind) {
    if(!app.sound) return;
    try {
      const AudioContext=window.AudioContext || window.webkitAudioContext;
      if(!AudioContext) return;
      app.audio=app.audio || new AudioContext();
      app.audio.resume();
      const melodies={success:[523.25,659.25,783.99,1046.5],nod:[261.63,329.63],sway:[392,523.25,392],stack:[146.83,220,293.66],hug:[329.63,392],float:[523.25,659.25,587.33],spin:[659.25,783.99,1046.5],bow:[293.66,392,293.66],sail:[392,523.25,659.25],roll:[261.63,329.63,261.63],swing:[440,659.25,440],rattle:[196,196,261.63,196]};
      const notes=melodies[kind] || melodies.sway;
      notes.forEach((freq,index)=>{
        const oscillator=app.audio.createOscillator(),gain=app.audio.createGain();
        const t=app.audio.currentTime+index*.13;
        oscillator.type=['stack','bow','rattle'].includes(kind)?'triangle':'sine';oscillator.frequency.value=freq;
        gain.gain.setValueAtTime(0,t);gain.gain.linearRampToValueAtTime(.065,t+.015);gain.gain.exponentialRampToValueAtTime(.001,t+.3);
        oscillator.connect(gain);gain.connect(app.audio.destination);oscillator.start(t);oscillator.stop(t+.32);
      });
    } catch(_) { /* Silent play remains available on systems without audio. */ }
  }
  function playToy() {
    if(!app.selected || app.selected.status!=='repaired') return;
    clearTimeout(playTimer);
    const stage=$('toy-stage');stage.classList.remove('playing');
    void stage.offsetWidth;
    const toy=toyFor(app.selected.toy_id);
    stage.dataset.toy=toy.id;stage.dataset.animation=toy.animation;
    stage.classList.add('playing');playSound(toy.animation);
    playTimer=setTimeout(()=>stage.classList.remove('playing'),2500);
  }
  $('workbench-tab').addEventListener('click',()=>setZone('workbench'));
  $('family-reopen').addEventListener('click',updates.reopen);
  $('update-reopen').addEventListener('click',updates.reopen);
  $('shelf-tab').addEventListener('click',()=>setZone('shelf'));
  $('catalog-retry').addEventListener('click',prepareShop);
  $('leave-archive').addEventListener('click',()=>{app.year=null;loadState();});
  $('cloud-open').addEventListener('click',()=>{if(!app.busy) window.ToyCloud.openConnection();});
  $('toy-close').addEventListener('click',closeToy);
  $('put-back').addEventListener('click',closeToy);
  $('play-toy').addEventListener('click',playToy);
  $('answer-form').addEventListener('submit',submitAnswer);
  $('parent-retry').addEventListener('click',openParentConfirmation);
  $('parent-confirm-submit').addEventListener('click',confirmParentReady);
  $('parent-confirm-cancel').addEventListener('click',()=>{if(!app.busy)$('parent-confirm-dialog').close();});
  $('parent-confirm-dialog').addEventListener('cancel',event=>{if(app.busy)event.preventDefault();});
  $('figure-retry').addEventListener('click',()=>{if(app.selected)loadQuestionFigures(app.selected);});
  $('figure-close').addEventListener('click',()=>$('figure-dialog').close());
  $('figure-dialog').addEventListener('close',()=>$('figure-view-image').removeAttribute('src'));
  $('sound-toggle').addEventListener('click',()=>{
    app.sound=!app.sound;
    $('sound-toggle').setAttribute('aria-pressed',String(app.sound));
    $('sound-toggle').setAttribute('aria-label',app.sound?'关闭声音':'开启声音');
    $('sound-label').textContent=app.sound?'声音开':'声音关';
    if(app.sound) playSound('success');
  });
  for(const id of ['toy-dialog']) {
    $(id).addEventListener('click',(event)=>{if(event.target===$(id)){const r=$(id).getBoundingClientRect();if(event.clientX<r.left || event.clientX>r.right || event.clientY<r.top || event.clientY>r.bottom){closeToy();}}});
  }
  $('toy-dialog').addEventListener('cancel',(event)=>{if(app.busy) event.preventDefault();});
  $('toy-dialog').addEventListener('close',()=>{++app.figureRequest;++app.selectionVersion;if($('figure-dialog').open)$('figure-dialog').close();if($('parent-confirm-dialog').open)$('parent-confirm-dialog').close();$('toy-stage').classList.remove('playing','is-repairing');clearTimeout(playTimer);clearTimeout(repairSwapTimer);clearTimeout(repairEndTimer);});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden && !$('shop').hidden && !document.querySelector('dialog[open]')) loadState({quiet:true});});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)updates.check();});
  window.addEventListener('pageshow',()=>updates.check());
  document.addEventListener('close',()=>updates.refreshUI(),true);
  setInterval(()=>{if(!document.hidden)updates.check();},60000);
  updates.refreshUI();updates.check();
  setInterval(()=>{if(!document.hidden && !$('shop').hidden && !app.busy && !document.querySelector('dialog[open]')) loadState({quiet:true});},15000);
  window.ToyCloud.start({
    onOpening:()=>{
      ++app.stateRequest;
      ++app.figureRequest;++app.selectionVersion;
      if($('figure-dialog').open) $('figure-dialog').close();
      if($('parent-confirm-dialog').open) $('parent-confirm-dialog').close();
      if($('toy-dialog').open) $('toy-dialog').close();
      app.selected=null;
    },
    onConnected:async()=>{
      ++app.stateRequest;app.state=null;app.year=null;app.selected=null;app.zone='workbench';
      await prepareShop();
    }
  });
})();

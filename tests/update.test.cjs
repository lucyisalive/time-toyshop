'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {createToyUpdateController}=require('../app.js');

function setup({reply={version:1405},failed=false,href='https://example.test/time-toyshop/index.html?v=1404#family=OLD',code=''}={}){
  const elements=new Map(['update-banner','update-reopen','family-reopen'].map(id=>[id,{hidden:true,disabled:false}]));
  const state={busy:false,dialog:false,calls:[],navigation:[],code};
  const location={href,replace(value){state.navigation.push(value);}};
  const control=createToyUpdateController({document:{getElementById:id=>elements.get(id)},location,
    isBusy:()=>state.busy,hasDialog:()=>state.dialog,readFamily:()=>state.code,
    now:()=>12345,random:()=>0.25,
    fetcher:async(url,options)=>{state.calls.push({url,options});if(failed)throw new Error('offline');return {ok:true,json:async()=>reply};}});
  return {control,state,elements};
}

test('new releases are announced without automatically navigating or discarding a form',async()=>{
  const f=setup({code:'1234567890'});await f.control.check();
  assert.equal(f.elements.get('update-banner').hidden,false);
  assert.deepEqual(f.state.navigation,[]);assert.equal(f.state.code,'1234567890');
  const probe=new URL(f.state.calls[0].url);assert.equal(probe.pathname,'/time-toyshop/version.json');
  assert.equal(f.state.calls[0].options.cache,'no-store');assert.equal(probe.searchParams.get('check'),'12345-25');
});
test('current, stale and malformed release metadata never causes a refresh loop',async()=>{
  for(const reply of [{version:1404},{version:1403},{version:'1405'},{version:Infinity},{}]){
    const f=setup({reply});await f.control.check();
    assert.equal(f.elements.get('update-banner').hidden,true);assert.equal(f.state.navigation.length,0);
  }
});
test('offline release checks are non-blocking and leave the game open',async()=>{
  const f=setup({failed:true});await assert.doesNotReject(f.control.check());
  assert.equal(f.elements.get('update-banner').hidden,true);assert.equal(f.state.navigation.length,0);
  assert.equal(f.elements.get('family-reopen').disabled,false);
});
test('a busy answer defers the notice and blocks all refresh actions',async()=>{
  const f=setup();f.state.busy=true;await f.control.check();
  assert.equal(f.elements.get('update-banner').hidden,true);assert.equal(f.control.reopen(),false);
  assert.equal(f.state.navigation.length,0);f.state.busy=false;f.control.refreshUI();
  assert.equal(f.elements.get('update-banner').hidden,false);
});
test('an open question or parent dialog defers the notice and retains entered answers',async()=>{
  const f=setup();f.state.dialog=true;await f.control.check();
  assert.equal(f.elements.get('update-banner').hidden,true);assert.equal(f.control.reopen(),false);
  f.state.dialog=false;f.control.refreshUI();assert.equal(f.elements.get('update-banner').hidden,false);
});
test('a user-chosen update preserves the current code in a fragment on the same site',()=>{
  const f=setup({code:'1234567890'});assert.equal(f.control.reopen(),true);
  const target=new URL(f.state.navigation[0]);
  assert.equal(target.origin,'https://example.test');assert.equal(target.pathname,'/time-toyshop/start.html');
  assert.equal(target.search,'');assert.equal(new URLSearchParams(target.hash.slice(1)).get('family'),'1234567890');
  assert.equal(f.control.reopen(),false);assert.equal(f.state.navigation.length,1);
});
test('an already connected shop keeps its existing connection fragment',()=>{
  const f=setup({href:'https://example.test/time-toyshop/index.html#family=KEEP&note=hello'});
  assert.equal(new URL(f.control.latestURL()).hash,'#family=KEEP&note=hello');
  assert.equal(f.state.navigation.length,0);
});
test('a refused navigation leaves the reopen control usable',()=>{
  const f=setup();
  const ctl=createToyUpdateController({document:{getElementById:id=>f.elements.get(id)},
    location:{href:'https://example.test/time-toyshop/',replace(){throw new Error('blocked');}},
    readFamily:()=>'',isBusy:()=>false,hasDialog:()=>false,fetcher:async()=>({ok:false})});
  assert.equal(ctl.reopen(),false);assert.equal(f.elements.get('family-reopen').disabled,false);
});
test('overlapping release checks are coalesced rather than multiplying requests',async()=>{
  let release,count=0;
  const f=setup();
  const ctl=createToyUpdateController({document:{getElementById:id=>f.elements.get(id)},
    location:{href:'https://example.test/time-toyshop/'},readFamily:()=>'',isBusy:()=>false,hasDialog:()=>false,
    fetcher:async()=>{count++;await new Promise(resolve=>{release=resolve;});return {ok:true,json:async()=>({version:1405})};}});
  const first=ctl.check();await ctl.check();assert.equal(count,1);release();await first;
});
test('the fresh launcher forwards the family fragment and navigates only once',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../start.html'),'utf8');
  const script=source.match(/<script>([\s\S]*?)<\/script>/)[1];
  const nav=[],link={},window={};
  const context=vm.createContext({window,URL,Date:{now:()=>555},String,
    location:{href:'https://example.test/time-toyshop/start.html#family=1234567890',replace:value=>nav.push(value)},
    document:{getElementById:()=>link}});
  vm.runInContext(script,context);vm.runInContext(script,context);
  assert.equal(nav.length,1);const target=new URL(nav[0]);
  assert.equal(target.pathname,'/time-toyshop/index.html');assert.equal(target.searchParams.get('v'),'1404');
  assert.equal(target.searchParams.get('launch'),'555');assert.equal(target.hash,'#family=1234567890');
  assert.equal(link.href,nav[0]);assert.match(source,/id="start-link" href="\.\/index\.html\?v=1404"/);
});

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';
import {terminalOutput} from '../output.mjs';
import {connectTerminal} from '../program.mjs';

// Mount the actual adapter with an isolated display, Files context and kernel.
// The guest process is controlled by the test so that startup can finish late.
const source = readFileSync(new URL('../index.mjs',import.meta.url),'utf8');
const script = new vm.Script(source.slice(source.indexOf('export function mount'))
  .replace('export function mount','function mount').replaceAll('import(new URL(', 'load(new URL(')+'\nmount');

function launch({start,fail,program}={}) {
  const ready = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const surface = {dataset:{},...program?.surface};
  const writes = [], sizes = [], transitions = [], errors = [];
  let adapter, stops=0, releases=0, closes=0, spawns=0;
  const proc = {
    write: async value => { writes.push(value); await program?.dispatch?.(); },
    resize: (...args) => sizes.push(args),
    output: {pipeTo: sink => {
      if (program) program.output=sink.getWriter();
      return exit.promise;
    }},
  };
  const kernel = {
    spawn: async () => { spawns++; return proc; },
    stop: () => { stops++; },
  };
  const context = {
    valid:()=>true,
    registerFileWriter:()=>()=>{releases++;},
    ...program?.context,
  };
  const mount = script.runInNewContext({
    document:{baseURI:'http://127.0.0.1/'}, URL, AbortController, WritableStream, connectTerminal, terminalOutput,
    lock:{disk:{sha256:'fixture'}}, console:{error:(...args)=>errors.push(args)},
    workspaceFs:()=>({pause(){}}),
    load:url=>url.includes('account-home.mjs')
      ? {createAccountHome:()=>({close(){closes++;}})}
      : {createKernel:async()=>{
          ready.resolve();
          if(start) await start;
          if(fail) throw fail;
          return kernel;
        }},
    mountTerminal({terminal}){
      adapter=terminal;
      const detach=adapter.attachTerminalRenderer(1,{
        refreshStatus:()=>transitions.push(adapter.terminalSession().inputStatus().state),
        ...program?.renderer,
      });
      return {element:{querySelector:()=>surface},dispose:detach};
    },
  });
  const view=mount({onDispose(){},...program?.host,
    storage:{...program?.host.storage,workspaceFileContext:async()=>context}});
  return {view,adapter,surface,writes,sizes,transitions,errors,exit,starting:ready.promise,
    status:()=>adapter.terminalSession().inputStatus(),
    counts:()=>[stops,releases,closes,spawns]};
}

test('input starts disabled, uses the latest size and ends with the shell',async()=>{
  const run=launch();
  const {view,adapter,surface,writes,exit}=run;
  assert.equal(run.status().state,'waiting');
  adapter.sendTerminal(1,'early');
  adapter.resizeTerminal(1,60,19);
  await view.ready;
  assert.deepEqual(run.sizes,[[60,19]]);
  assert.equal(surface.dataset.arm64Ready,'true');
  adapter.sendTerminal(1,'ready');
  exit.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(run.transitions,['ready','closed']);
  assert.equal(surface.dataset.arm64Ready,undefined);
  adapter.sendTerminalBytes(1,new Uint8Array([10]));
  assert.deepEqual(writes,['ready']);
  view.dispose();
  assert.deepEqual(run.counts(),[1,1,1,1]);
});

test('a kernel resolving after close is stopped without starting a shell',async()=>{
  const start=Promise.withResolvers();
  const run=launch({start:start.promise});
  await run.starting;
  run.view.dispose();
  start.resolve();
  await run.view.ready;
  assert.deepEqual(run.counts(),[1,1,1,0]);
  assert.deepEqual(run.transitions,[]);
  assert.equal(run.surface.dataset.arm64Ready,undefined);
});

test('startup failure disables input and offers recovery without exposing raw errors',async()=>{
  const run=launch({fail:Error('synthetic internal detail')});
  await run.view.ready;
  assert.equal(run.status().state,'error');
  assert.match(run.status().message,/Reopen Terminal/);
  assert.doesNotMatch(run.status().message,/synthetic/);
  run.adapter.sendTerminal(1,'too late');
  assert.deepEqual(run.writes,[]);
  assert.equal(run.errors.length,1);
  assert.deepEqual(run.counts(),[0,1,1,0]);
});

function signedWindow() {
  const owner='test-account', lifetime=new AbortController();
  const w={id:5,app:'terminal-arm64',workspace:0};
  const p={owner,account:{public:{kind:'registered',sub:owner}},valid:true,lifetime,
    w,disposed:0,reads:0,notes:[],transcript:'',hidden:-1};
  const buffer={viewportY:0,cursorX:1,cursorY:2,getLine:index=>({
    length:8,getCell:()=>({isInvisible:()=>index===p.hidden}),
  })};
  const terminal={rows:3,buffer:{active:buffer},parser:{
    registerCsiHandler(id,handler) {
      assert.equal(id.final,'n');
      p.query=handler;
      return {dispose:()=>{p.query=null;}};
    },
  }};
  p.surface={isConnected:true,getClientRects:()=>[{}],ownerDocument:{hidden:false},terminal};
  p.renderer={
    text() { p.reads++; return p.transcript; },
    write(data,done) { p.transcript=data; done(); },
  };
  p.host={w,desktop:{current:0,windows:[w],active:7},signal:lifetime.signal,
    session:()=>p.account,storage:{signedInSubject:()=>p.owner},
    ui:{feedback:message=>p.notes.push(message)},
    connectProgram(api,signal) {
      p.api=api;
      p.signal=signal;
      return ()=>{p.disposed++;};
    },
  };
  p.context={owner,valid:()=>p.valid};
  return p;
}

const send='terminal-send', read='terminal-read', args={text:'echo $((11*13))'};
const permit=Object.assign(()=>{}, {refresh:async()=>{}});
const aborted={name:'AbortError'};

test('phone chat can use its own paired terminal while the terminal window is hidden', async()=>{
  for(const app of ['ai-chat','open-webui']){
    const program=signedWindow(), {desktop}=program.host;
    const chat={id:7,app,ownerSub:program.owner,workspace:0};
    desktop.windows.push(chat);
    const run=launch({program});
    await run.view.ready;
    run.surface.getClientRects=()=>[];
    assert.equal(program.api.resource(),null);
    desktop.singleApp=true;
    const current=program.api.resource();
    assert.ok(current);
    for(const [key,other] of [['ownerSub','another'],['workspace',1],['app','files'],['minimized',true],['rolled',true]]){
      const original=chat[key];
      chat[key]=other;
      assert.equal(program.api.resource(),null);
      chat[key]=original;
      assert.equal(program.api.resource(),current);
    }
    desktop.active=45;
    assert.equal(program.api.stamp(),null);
    run.view.dispose();
  }
});

test('only eligible signed-in shells register after boot, and exit detaches once', async()=>{
  const program=signedWindow(), start=Promise.withResolvers();
  const r=launch({program,start:start.promise});
  await r.starting;
  assert.equal(program.api,undefined);
  start.resolve();
  await r.view.ready;
  const api=program.api;
  assert.equal(Object.isFrozen(api),true);
  assert.equal(Object.isFrozen(api.commands[0].parameters.properties.text),true);
  assert.deepEqual(api.resource(),{path:null});
  assert.equal(api.resource(),api.resource());
  r.exit.resolve();
  await new Promise(setImmediate);
  assert.equal(api.resource(),null);
  assert.equal(api.stamp(),null);
  assert.ok(program.signal.aborted);
  assert.equal(program.query,null);
  r.view.dispose();
  assert.equal(program.disposed,1);
  for (const disqualify of [
    p=>{p.account.public.kind='anonymous';}, p=>{p.context.owner='different';},
    p=>{p.valid=false;}, p=>{p.w.ownerSub='different';}, p=>{p.owner=null;},
    p=>{p.w.app='terminal';}, p=>{p.host.desktop.windows=[];},
  ]) {
    const p=signedWindow();
    disqualify(p);
    const run=launch({program:p});
    await run.view.ready;
    assert.equal(p.api,undefined);
    run.adapter.sendTerminal(1,'human');
    assert.deepEqual(run.writes,['human']);
    run.view.dispose();
  }
});

test('a stale boot or failed optional connection never binds a new account or disables typing', async()=>{
  const program=signedWindow(), start=Promise.withResolvers();
  const r=launch({program,start:start.promise});
  await r.starting;
  program.account={...program.account};
  start.resolve();
  await r.view.ready;
  assert.equal(program.api,undefined);
  r.view.dispose();
  const p=signedWindow();
  p.host.connectProgram=()=>{throw new Error('synthetic detail');};
  const run=launch({program:p});
  await run.view.ready;
  run.adapter.sendTerminal(1,'human');
  assert.deepEqual(run.writes,['human']);
  assert.equal(p.notes.length,1);
  assert.doesNotMatch(p.notes[0],/synthetic/);
  run.view.dispose();
});

test('review validates one literal without output access or dispatch', async()=>{
  const p=signedWindow(), r=launch({program:p});
  await r.view.ready;
  const {api}=p, stamp=api.stamp();
  assert.deepEqual(api.review(send,args,stamp),{mutation:true,details:args.text,rows:[]});
  assert.equal(api.review(read,{},stamp).mutation,false);
  const text='🌳'.repeat(8000);
  assert.equal(api.review(send,{text},stamp).details,text);
  for (const bad of [null,[],{}, {text:''},{text:3},{text:text+'a'},{...args,extra:true},
      {...args,[Symbol()]:true},{get text(){throw new Error('accessor ran');}},
      ...['\r','\x1b[31m','\x00','\x7f','\u009b','\u202e','\ud800']
        .map(c=>({text:'echo'+c+'19'}))]) {
    assert.throws(()=>api.review(send,bad,stamp),/Check the terminal/);
    await assert.rejects(api.execute(send,bad,stamp,permit),/Check the terminal/);
  }
  assert.throws(()=>api.review('other',{},stamp),/Check the terminal/);
  assert.throws(()=>api.review(read,args,stamp),/Check the terminal/);
  assert.throws(()=>api.review(read,{},null),aborted);
  assert.equal(p.reads,0);
  assert.deepEqual(r.writes,[]);
  r.view.dispose();
});

test('send captures text before refresh and reports only a confirmed dispatch',async()=>{
  const p=signedWindow(), r=launch({program:p});
  await r.view.ready;
  const {api}=p, stamp=api.stamp();
  const order=[], text='echo 3\necho\t4', request={text};
  const check=Object.assign(()=>order.push('check'),{refresh:async()=>{
    order.push('refresh');
    request.text='changed';
  }});
  p.dispatch=()=>order.push('dispatch');
  assert.deepEqual(await api.execute(send,request,stamp,check),{status:'sent'});
  assert.deepEqual(order,['refresh','check','dispatch']);
  assert.deepEqual(r.writes,[text+'\r']);
  assert.equal(api.stamp(),stamp);
  p.dispatch=()=>{throw Error('synthetic detail');};
  await assert.rejects(api.execute(send,args,stamp,permit),/Could not confirm/);
  p.dispatch=()=>{p.account={...p.account};};
  await assert.rejects(api.execute(send,args,stamp,permit),aborted);
  assert.equal(p.reads,0);
  r.view.dispose();
});

test('manual input including bytes changes the stamp, but the guest cursor query does not',async()=>{
  const p=signedWindow(), r=launch({program:p});
  await r.view.ready;
  const {api}=p, stamp=api.stamp();
  let changes=0;
  api.onInput(()=>changes++,p.lifetime.signal);
  const cursor='\x1b[3;2R';
  assert.equal(p.query([6]),false);
  r.adapter.sendTerminal(1,cursor);
  assert.equal(api.stamp(),stamp);
  assert.equal(changes,0);
  p.query([6]);
  await Promise.resolve();
  r.adapter.sendTerminal(1,cursor);
  assert.notEqual(api.stamp(),stamp);
  assert.equal(changes,1);
  const second=api.stamp();
  r.adapter.sendTerminalBytes(1,new Uint8Array([65]));
  assert.notEqual(api.stamp(),second);
  assert.equal(changes,2);
  assert.throws(()=>api.review(read,{},stamp),aborted);
  r.view.dispose();
});

test('pending actions are fenced at refresh, check and dispatch', async()=>{
  for (const interrupt of [
    p=>{p.w.minimized=true;},p=>{p.w.rolled=true;},p=>{p.host.desktop.current=1;},
    p=>{p.account={...p.account};},p=>{p.valid=false;},p=>{p.host.desktop.windows=[{...p.w}];},
    p=>{p.lifetime.abort();},(_,r)=>{r.surface.isConnected=false;},
    (_,r)=>{r.surface.ownerDocument.hidden=true;},(_,r)=>{r.view.dispose();},
    (_,r)=>{r.adapter.attachTerminalRenderer(1,{});},
  ]) {
    const p=signedWindow(), r=launch({program:p});
    await r.view.ready;
    const {api}=p;
    const check=Object.assign(()=>interrupt(p,r),{refresh:async()=>{}});
    await assert.rejects(api.execute(send,args,api.stamp(),check),aborted);
    assert.equal(api.resource(),null);
    assert.deepEqual(r.writes,[]);
    r.view.dispose();
  }
  const p=signedWindow(), r=launch({program:p});
  await r.view.ready;
  const {api}=p;
  const denied=()=>{throw new DOMException('Stopped.','AbortError');};
  for(const check of [Object.assign(()=>{}, {refresh:denied}),Object.assign(denied,{refresh:async()=>{}})])
    await assert.rejects(api.execute(send,args,api.stamp(),check),aborted);
  const hold=Promise.withResolvers();
  const promise=api.execute(send,args,api.stamp(),Object.assign(()=>{},{refresh:()=>hold.promise}));
  r.adapter.sendTerminal(1,'human');
  hold.resolve();
  await assert.rejects(promise,aborted);
  assert.deepEqual(r.writes,['human']);
  r.view.dispose();
});

test('a read waits for xterm, omits history and hidden rows, and caps full Unicode scalars',async()=>{
  const p=signedWindow(), r=launch({program:p});
  await r.view.ready;
  const {api}=p, stamp=api.stamp();
  const reading=api.execute(read,{},stamp,permit);
  await new Promise(setImmediate);
  assert.equal(p.reads,0);
  await p.output.write('history\nhello\nconcealed\nworld\x07\u202e\noffscreen');
  p.surface.terminal.buffer.active.viewportY=1;
  p.hidden=2;
  assert.deepEqual(await reading,{text:'hello\n[Hidden row]\nworld',truncated:true});
  p.surface.terminal.buffer.active.viewportY=0;
  const text='🌳'.repeat(6000);
  await p.output.write('a'+text);
  assert.deepEqual(await api.execute(read,{},stamp,permit),{text,truncated:true});
  await p.output.write('hello');
  assert.deepEqual(await api.execute(read,{},stamp,permit),{text:'hello',truncated:false});
  const check=Object.assign(()=>{p.valid=false;},{refresh:async()=>{}});
  await assert.rejects(api.execute(read,{},stamp,check),aborted);
  assert.equal(p.reads,3);
  r.view.dispose();
});

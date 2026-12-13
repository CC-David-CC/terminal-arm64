import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

// Mount the actual adapter with an isolated display, Files context and kernel.
// The guest process is controlled by the test so that startup can finish late.
const source = readFileSync(new URL('../index.mjs',import.meta.url),'utf8');
const script = new vm.Script(source.slice(source.indexOf('export function mount'))
  .replace('export function mount','function mount').replaceAll('import(new URL(', 'load(new URL(')+'\nmount');

function launch({start,fail}={}) {
  const ready = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const surface = {dataset:{}};
  const writes = [], sizes = [], transitions = [], errors = [];
  let adapter, stops=0, releases=0, closes=0, spawns=0;
  const proc = {
    write: async value => { writes.push(value); },
    resize: (...args) => sizes.push(args),
    output: {pipeTo: () => exit.promise},
  };
  const kernel = {
    spawn: async () => { spawns++; return proc; },
    stop: () => { stops++; },
  };
  const context = {
    valid:()=>true,
    registerFileWriter:()=>()=>{releases++;},
  };
  const mount = script.runInNewContext({
    document:{baseURI:'http://127.0.0.1/'}, URL, AbortController, WritableStream,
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
      });
      return {element:{querySelector:()=>surface},dispose:detach};
    },
  });
  const view=mount({storage:{workspaceFileContext:async()=>context}, onDispose(){}});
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

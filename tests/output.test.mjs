import test from 'node:test';
import assert from 'node:assert/strict';
import {terminalOutput} from '../output.mjs';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
function terminal() {
  const abort=new AbortController(),items=[];
  const view={write(bytes,done){items.push({bytes,done});}};
  const writer=terminalOutput(()=>view,abort.signal).getWriter();
  return {writer,items,abort};
}

test('a burst of redraws reaches xterm in order without a timer for every write',async()=>{
  const {writer,items}=terminal();
  const data=new Uint8Array(1);
  for (let i=0;i<200;i++) {
    data[0]=i;
    await writer.write(data);
  }
  assert.deepEqual(items.map(i=>i.bytes[0]),Array.from({length:200},(_,i)=>i));
  let ended=false;
  const close=writer.close().then(()=>{ended=true;});
  for (const item of items.slice(1)) item.done();
  items[1].done();
  await tick();
  assert.equal(ended,false);
  items[0].done();
  await close;
  assert.equal(ended,true);
});

for (const [size,limit] of [[1,256],[32768,4]]) {
  test('applies backpressure when the batch reaches '+limit+' writes of '+size+' bytes',async()=>{
    const {writer,items}=terminal();
    const burst=Promise.all(Array.from({length:limit+1},()=>writer.write(new Uint8Array(size))));
    await tick();
    assert.equal(items.length,limit);
    for (const {done} of items.slice(0,-1)) done();
    await tick();
    assert.equal(items.length,limit);
    items.at(-1).done();
    await burst;
    assert.equal(items.length,limit+1);
    items.at(-1).done();
    await writer.close();
  });
}

test('closing or losing a session releases pending output and ignores late callbacks',async()=>{
  const {writer,items,abort}=terminal();
  const blocked=writer.write(new Uint8Array(128*1024));
  await tick();
  assert.equal(items.length,1);
  abort.abort();
  await blocked;
  await writer.write(new Uint8Array([9]));
  await writer.close();
  items[0].done();
  assert.equal(items.length,1);
});

test('a renderer failure is reported to the pipe',async()=>{
  const view={write(){throw Error('disconnected');}};
  const writer=terminalOutput(()=>view,new AbortController().signal).getWriter();
  await assert.rejects(writer.write(new Uint8Array([2])),/disconnected/);
});

test('screen readers see a render only after parsing, and none after shutdown',async()=>{
  const items=[],controller=new AbortController();
  let parsed=0;
  const view={write(data,done){items.push({data,done});}};
  const writer=terminalOutput(()=>view,controller.signal,()=>parsed++).getWriter();
  await writer.write('text');
  await writer.write(new Uint8Array([0xc3,0xa9]));
  assert.equal(parsed,0);
  assert.equal(items[0].data,'text');
  items[0].done();
  items[0].done();
  assert.equal(parsed,1);
  const finished=writer.close();
  await tick();
  controller.abort();
  await finished;
  items[1].done();
  assert.equal(parsed,1);
});

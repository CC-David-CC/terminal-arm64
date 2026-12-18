import assert from 'node:assert/strict';
import test from 'node:test';
import {createAccountHome} from '../../../platform/storage/active-system/storage/browser/account-home.mjs';
import {createTemporaryFiles} from '../../../platform/storage/active-system/storage/browser/temporary-files.mjs';
import {workspaceFs} from '../workspace.mjs';

const encoder = new TextEncoder(), decoder = new TextDecoder();

test('WebOS revisions protect an ARM64 file open across an edit in Files', async () => {
  let active = true;
  const valid = () => active;
  const {files} = createTemporaryFiles(valid);
  const home = createAccountHome({files, valid});
  const arm = workspaceFs(home,{valid});
  const path = '/notes.txt';
  const opened = await arm.create(path);
  await opened.write(0, encoder.encode('nano'));
  await opened.close();
  const record = await files.read('notes.txt');
  assert.equal(decoder.decode(record.data),'nano');

  const stale = await arm.open(path,{read:true,write:true});
  await files.write('notes.txt', encoder.encode('x86'), record.sha256);
  await stale.write(0,encoder.encode('wrong'));
  await assert.rejects(stale.fsync(),{code:'ESTALE'});
  await assert.rejects(stale.close(),{code:'ESTALE'});
  assert.equal(decoder.decode((await files.read('notes.txt')).data),'x86');

  const fresh = await arm.open(path,{read:true,write:false});
  assert.equal(decoder.decode(await fresh.read(0,16)),'x86');
  active = false;
  await assert.rejects(fresh.read(0,16),{code:'ESTALE'});
  await fresh.close();
  await assert.rejects(arm.getattr(path),{code:'ESTALE'});
});

test('pausing before account adoption flushes open ARM writes and fences new writes', async () => {
  const valid = () => true;
  const {files} = createTemporaryFiles(valid);
  const bridge = workspaceFs(createAccountHome({files,valid}));
  const handle = await bridge.create('/transfer.txt');
  await handle.write(0,encoder.encode('current'));
  const resume = await bridge.pause();
  assert.equal(decoder.decode((await files.read('transfer.txt')).data),'current');
  assert.throws(() => handle.write(0,encoder.encode('unapproved')),{code:'EBUSY'});
  resume();
  await handle.setattr({size:3});
  await handle.close();
  assert.equal(decoder.decode((await files.read('transfer.txt')).data),'cur');
});

test('cold and warm ls use one fresh listing each, with at most two stats per child', async () => {
  let count = 0, active = true;
  const arm = workspaceFs({
    async list(path) {
      assert.equal(path, '/Documents');
      count++;
      return {entries:[{name:'child', directory:true}, {name:'file', bytes:count}]};
    },
  }, {valid:() => active});
  for (let n = 1; n <= 2; n++) {
    const rows = await arm.readdir('/Documents');
    assert.deepEqual(rows, [{name:'child', type:'dir'}, {name:'file', type:'file'}]);
    for (const row of rows) {
      for (let pass = 0; pass < 2; pass++) {
        const stat = await arm.getattr('/Documents/' + row.name);
        assert.equal(stat.type, row.type);
        if (row.type === 'file') assert.equal(stat.size, n);
      }
    }
    assert.equal(count, n);
  }
  assert.equal((await arm.getattr('/Documents/file')).size, 3);
  await arm.readdir('/Documents');
  active = false;
  await assert.rejects(arm.getattr('/Documents/file'), {code:'ESTALE'});
});

test('a long 9p walk refreshes remaining names together, with no stale metadata or new budget', async t => {
  let now = 0, lists = 0;
  t.mock.method(performance, 'now', () => now);
  const names = Array.from({length:4200}, (_, i) => 'file' + i);
  const arm = workspaceFs({
    list: async () => {
      const bytes = ++lists;
      return {entries:names.map(name => ({name,bytes}))};
    },
  });
  await arm.readdir('/folder');
  for (let i = 0; i < names.length; i++) {
    now = i;
    for (let pass = 0; pass < 2; pass++) {
      assert.equal((await arm.getattr('/folder/' + names[i])).size, 1 + Math.floor(i / 1000));
    }
  }
  assert.equal(lists, 5);
  assert.equal((await arm.getattr('/folder/file0')).size, 6);
  assert.equal((await arm.getattr('/folder/file4199')).size, 7);
});

test('an expired walk drops vanished entries and ignores late refreshes after a change', async t => {
  let now = 0, count = 0;
  t.mock.method(performance, 'now', () => now);
  const late = Promise.withResolvers();
  const rows = n => ({entries:['x','y','z'].map(name => ({name,bytes:n}))});
  const arm = workspaceFs({
    list: async () => {
      if (++count === 2) return {entries:[{name:'x',bytes:2},{name:'z',bytes:2}]};
      if (count === 4) return late.promise;
      return rows(count);
    },
    mkdir: async () => {},
  });
  await arm.readdir('/');
  now = 1000;
  assert.equal((await arm.getattr('/x')).size, 2);
  assert.equal((await arm.getattr('/y')).size, 3);
  now = 2000;
  const pending = arm.getattr('/x');
  await arm.mkdir('/new');
  late.resolve(rows(4));
  await pending;
  assert.equal((await arm.getattr('/z')).size, 5);
});

test('listing cannot hide new files, substitute for opening a file or decide a delete', async () => {
  let entries = [{name:'p', bytes:1}], lists = 0, reads = 0, versions = 0;
  const arm = workspaceFs({
    list:async () => { lists++; return {entries}; },
    read:async () => { reads++; return {data:encoder.encode('latest'), sha256:'current'}; },
    version:async () => { versions++; return {sha256:'newer'}; },
    remove:async (name, version) => {
      assert.equal(name,'/p');
      assert.equal(version,'newer');
      entries = [];
    },
  });
  await arm.readdir('/');
  entries = [{name:'p', bytes:6}, {name:'q', bytes:2}];
  assert.equal((await arm.getattr('/q')).size, 2);
  const handle = await arm.open('/p', {read:true});
  assert.equal(decoder.decode(await handle.read(0,20)), 'latest');
  assert.equal(lists, 3);
  assert.equal(reads, 1);
  await handle.close();
  await arm.remove('/p', false);
  assert.equal(versions, 1);
  await assert.rejects(arm.getattr('/p'), {code:'ENOENT'});
});

test('a late listing cannot repopulate metadata across a save, a transfer or another listing', async () => {
  for (const kind of ['save','transfer','refresh']) {
    const late = Promise.withResolvers();
    let count = 0;
    const arm = workspaceFs({
      list:async () => ++count === 1 ? late.promise : {entries:[{name:'p',bytes:3}]},
      write:async () => ({sha256:'created'}),
    });
    const first = arm.readdir('/');
    if (kind === 'save') await (await arm.create('/other')).close();
    if (kind === 'transfer') (await arm.pause())();
    if (kind === 'refresh') await arm.readdir('/');
    late.resolve({entries:[{name:'p',bytes:1}]});
    await first;
    assert.equal((await arm.getattr('/p')).size, 3);
    assert.equal(count, 2);
  }
});

test('metadata expires promptly and a Files change invalidates it immediately', async t => {
  const original = globalThis.window;
  globalThis.window = new EventTarget();
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  let now = 0, bytes = 0;
  t.mock.method(performance, 'now', () => now);
  const arm = workspaceFs({
    list:async () => ({entries:[{name:'p',bytes:++bytes}]}),
  }, {signal:controller.signal});
  await arm.readdir('/');
  now = 1001;
  assert.equal((await arm.getattr('/p')).size, 2);
  await arm.readdir('/');
  window.dispatchEvent(new Event('codi-guest-files-changed'));
  assert.equal((await arm.getattr('/p')).size, 4);
});

test('only consecutive 9p probes for a known directory share its type briefly', async t => {
  let count = 0, now = 0;
  t.mock.method(performance,'now',() => now);
  const dir = {name:'dir',directory:true};
  const arm = workspaceFs({
    list: async parent => {
      count++;
      return {entries:parent === '/' ? [dir, {name:'file',bytes:count}] : []};
    },
    mkdir: async () => {},
  });
  for (let i=0; i<3; i++) assert.equal((await arm.getattr('/dir')).type, 'dir');
  assert.equal(count, 1);
  await arm.getattr('/dir');
  assert.equal(count, 2);
  now += 101;
  await arm.getattr('/dir');
  assert.equal(count, 3);
  await arm.getattr('/file');
  await arm.getattr('/dir');
  assert.equal(count, 5);
  await arm.mkdir('/new');
  await arm.getattr('/dir');
  assert.equal(count, 6);
  await arm.readdir('/dir');
  await arm.readdir('/dir');
  assert.equal(count, 8);
  await arm.getattr('/dir');
  await assert.rejects(arm.open('/dir', {read:true}), {code:'EISDIR'});
  assert.equal(count, 10);
});

test('a desktop poll preserves a walk while actual changes refresh even an in-flight listing', async t => {
  const original = globalThis.window;
  globalThis.window = new EventTarget();
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  const type = 'codi-guest-files-changed';
  for (const poll of [true, false]) {
    const first = Promise.withResolvers();
    const entries = bytes => ({entries:['a', 'b', 'c'].map(name => ({name, bytes}))});
    let count = 0;
    const arm = workspaceFs({
      list: async () => ++count === 1 ? first.promise : entries(count),
    }, {signal:controller.signal});
    const walk = arm.readdir('/');
    window.dispatchEvent(poll ? new CustomEvent(type,{detail:{reason:'poll'}}) : new Event(type));
    first.resolve(entries(1));
    await walk;
    for (const file of ['a', 'a', 'b', 'b']) {
      assert.equal((await arm.getattr('/' + file)).size, poll ? 1 : 2);
    }
    assert.equal(count, poll ? 1 : 2);
    window.dispatchEvent(new Event(type));
    const expected = count + 1;
    assert.equal((await arm.getattr('/c')).size, expected);
    assert.equal((await arm.getattr('/c')).size, expected);
  }
});

test('hidden-name probes stop locally and ordinary file checks remain fresh', async () => {
  let reads = 0, active = true;
  const fs = workspaceFs({
    list:async () => {
      reads++;
      return {entries:[{name:'notes.txt',bytes:reads}]};
    },
  }, {valid:() => active});
  for (const path of ['/.git','/Documents/.codex','/.agents','/.cursor-plugin']) {
    await assert.rejects(fs.getattr(path), {code:'ENOENT'});
    await assert.rejects(fs.open(path,{read:true}), {code:'ENOENT'});
  }
  assert.equal(reads, 0);
  assert.equal((await fs.getattr('/notes.txt')).size, 1);
  assert.equal((await fs.getattr('/notes.txt')).size, 2);
  active = false;
  await assert.rejects(fs.getattr('/.git'), {code:'ESTALE'});
});

test('only overlapping stat requests share a list, never a failure or a request before a change', async () => {
  const first = Promise.withResolvers();
  let reads = 0;
  const fs = workspaceFs({
    list:async path => {
      reads++;
      if (reads === 1) return first.promise;
      if (reads === 3) throw Object.assign(new Error(), {status:429});
      return {entries:[{name:'a',bytes:reads}]};
    },
    mkdir:async () => {},
  });
  const a = fs.getattr('/a');
  const b = fs.getattr('/b');
  assert.equal(reads, 1);
  await fs.mkdir('/different');
  assert.equal((await fs.getattr('/a')).size, 2);
  first.resolve({entries:[{name:'a',bytes:1}, {name:'b',bytes:8}]});
  assert.equal((await a).size, 1);
  assert.equal((await b).size, 8);
  await assert.rejects(fs.getattr('/a'), {code:'EAGAIN'});
  assert.equal((await fs.getattr('/a')).size, 4);
});

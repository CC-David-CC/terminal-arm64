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

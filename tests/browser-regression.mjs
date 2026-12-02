import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {
  arm, x86, authenticate, byRole, chromium, closeWindow, command, inspectArchitectures,
  launch, newPage, openShell, ready, resizeNano, transcript, waitText,
} from './browser-helpers.mjs';

const [origin, output, only] = process.argv.slice(2);
assert(origin && output, 'Use browser-regression.mjs LOOPBACK_ORIGIN EVIDENCE_DIRECTORY');
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
await mkdir(output, {recursive:true});
const browser = await chromium();
const report = [];
let currentPage, step;
const suffix = randomBytes(4).toString('hex');
const file = 'arm64-shared-' + suffix + '.txt';
const owner = 'armqa' + suffix;
const peer = 'armqb' + suffix;
const password = randomBytes(14).toString('hex');

async function pageFor(size) {
  const context = await browser.createBrowserContext();
  currentPage = await newPage(context, origin, size);
  return {page:currentPage, context};
}

async function checkContentInFiles(page, label) {
  await launch(page, 'System Tools', 'Files');
  const files = '.window:has(.webos-files)';
  await page.waitForSelector(files);
  const destination = path.resolve(output,'files-download-' + label);
  await mkdir(destination, {recursive:true});
  await page.browserContext().setDownloadBehavior({policy:'allow',downloadPath:destination});
  await page.locator(files + ' ::-p-text(' + JSON.stringify(file) + ')').click();
  await page.locator(files + ' ' + byRole('Download','button')).click();
  let bytes;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      bytes = await readFile(path.join(destination,file),'utf8');
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(100);
  }
  assert.equal(bytes,'saved in ARM nano\nedited in x86\n');
}

try {
  for (const viewport of only === '--files-only' ? [] : [[1280,720],[1920,1080],[2560,1440]]) {
    step = 'dual shells at ' + viewport.join('×');
    const {page,context} = await pageFor(viewport);
    await openShell(page,x86);
    await openShell(page,arm);
    await inspectArchitectures(page);
    const bounds = await Promise.all([x86,arm].map(async target => (await page.$(target)).boundingBox()));
    assert(bounds.every(box => box && box.width >= 350 && box.height >= 180));
    assert(bounds[0].x + bounds[0].width <= bounds[1].x + 4 ||
           bounds[1].x + bounds[1].width <= bounds[0].x + 4, JSON.stringify(bounds));
    await page.screenshot({path:path.join(output, 'shells-' + viewport.join('x') + '.png')});
    await command(page,arm,'nano');
    await waitText(page,arm,/GNU nano/);
    const size = await resizeNano(page,arm);
    await control(page,arm,'x');
    await ready(page,arm);
    const [cols,rows] = size.after;
    await command(page,arm,'printf "PTY "; stty size');
    await waitText(page,arm,new RegExp('^PTY ' + rows + ' ' + cols + '$','m'));
    await closeWindow(page,arm);
    await command(page,x86,"printf '%s\\n' x86-after-arm-close");
    await waitText(page,x86,/^x86-after-arm-close$/m);
    report.push({viewport,bounds,nano:size,architecture:['i686','aarch64'],oneCPU:true,x86KeptTyping:true});
    await context.close();
    console.log(step + ' passed');
  }

  step = 'register test owner';
  const registered = await pageFor([1920,1080]);
  await authenticate(registered.page,'register',owner,password);
  await registered.context.close();

  step = 'ARM nano → x86 edit → Files and ARM';
  const guest = await pageFor([1920,1080]);
  const page = guest.page;
  await openShell(page,arm);
  await ready(page,arm);
  await command(page,arm,'nano /workspace/' + file);
  await waitText(page,arm,/GNU nano/);
  await page.keyboard.type('saved in ARM nano');
  await control(page,arm,'o');
  await waitText(page,arm,/Write to File:/);
  await page.keyboard.press('Enter');
  await waitText(page,arm,/Wrote 1 line/);
  await control(page,arm,'x');
  await ready(page,arm);

  await openShell(page,x86);
  await ready(page,x86);
  await command(page,x86,'cat /workspace/' + file);
  await waitText(page,x86,/^saved in ARM nano$/m);
  await command(page,x86,"printf '%s\\n' 'edited in x86' >> /workspace/" + file);
  await command(page,x86,'tail -n 1 /workspace/' + file);
  await waitText(page,x86,/^edited in x86$/m);
  await command(page,arm,'cat /workspace/' + file);
  await waitText(page,arm,/^saved in ARM nano\nedited in x86$/m);
  await checkContentInFiles(page,'guest');

  console.log(step + ' passed');
  step = 'guest files adopted on sign-in';
  await authenticate(page,'signin',owner,password);
  await waitTextAfterSignIn(page);
  await guest.context.close();

  console.log(step + ' passed');
  step = 'fresh login to same account';
  const fresh = await pageFor([1920,1080]);
  await authenticate(fresh.page,'signin',owner,password);
  await waitTextAfterSignIn(fresh.page);
  await checkContentInFiles(fresh.page,'fresh-login');
  await fresh.context.close();

  console.log(step + ' passed');
  step = 'account isolation';
  const other = await pageFor([1920,1080]);
  await authenticate(other.page,'register',peer,password);
  await openShell(other.page,arm);
  await ready(other.page,arm);
  await command(other.page,arm,'if test -e /workspace/' + file + '; then echo leaked; else echo private-ok; fi');
  await waitText(other.page,arm,/^private-ok$/m);
  await openShell(other.page,x86);
  await ready(other.page,x86);
  await command(other.page,x86,'if test -e /workspace/' + file + '; then echo leaked; else echo private-ok; fi');
  await waitText(other.page,x86,/^private-ok$/m);
  await launch(other.page,'System Tools','Files');
  await other.page.waitForSelector('.webos-files .chonky-fileListWrapper', {timeout:10000}).catch(
    () => other.page.waitForSelector('.webos-files [title="Documents"]'));
  assert(!(await other.page.$eval('.webos-files',(el,file) => el.textContent.includes(file),file)));
  report.push({sharedFile:file,armNano:true,x86Modified:true,FilesRead:true,armRead:true,
    existingSignIn:true,freshLogin:true,privateFromSecondAccount:true});
  console.log(step + ' passed');
  await writeFile(path.join(output,'browser-regression.json'),JSON.stringify(report,null,2) + '\n');
} catch (error) {
  console.error('Failed at',step,error.message);
  if (currentPage) {
    for (const target of [x86,arm]) await transcript(currentPage,target).then(
      result => console.error(target,result), () => {});
    await currentPage.screenshot({path:path.join(output,'failure.png')}).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
}

async function waitTextAfterSignIn(page) {
  await openShell(page,arm);
  await ready(page,arm);
  await command(page,arm,'cat /workspace/' + file);
  await waitText(page,arm,/^saved in ARM nano\nedited in x86$/m);
}

async function control(page,target,key) {
  await page.focus(target + ' .terminal-input');
  await page.keyboard.down('Control');
  try { await page.keyboard.press(key); }
  finally { await page.keyboard.up('Control'); }
}

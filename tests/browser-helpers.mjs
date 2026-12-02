import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

export const arm = '.window:has([data-architecture="aarch64"])';
export const x86 = '.window:has([data-serial-view]:not([data-architecture]))';
const buffer = '[data-serial-view]';
export const byRole = (name, role) => '::-p-aria([name=' + JSON.stringify(name) + '][role="' + role + '"])';

export async function chromium() {
  return puppeteer.launch({
    executablePath:process.env.CHROMIUM ?? '/snap/chromium/current/usr/lib/chromium-browser/chrome',
    headless:true, args:['--disable-dev-shm-usage'],
  });
}

export async function newPage(context, origin, [width,height]) {
  const page = await context.newPage();
  await page.setViewport({width,height});
  page.setDefaultTimeout(30000);
  page.on('console', message => {
    if (message.type() === 'error') console.error('Browser:', message.text().slice(0,500));
  });
  page.on('pageerror', error => console.error('Browser:', error.message));
  await page.goto(origin, {waitUntil:'domcontentloaded'});
  await page.waitForSelector(byRole('Session: Anon', 'button'));
  const map = await page.$('.window[aria-label="Weather Maps"] [aria-label="Close"]');
  if (map) await map.click();
  return page;
}

export async function launch(page, group, name) {
  await page.locator('.app-menu-button').click();
  if (group) await page.locator(byRole(group, 'menuitem')).click();
  await page.locator(byRole(name, 'menuitem')).click();
}

export async function openShell(page, target) {
  await launch(page, 'Programming', target === arm ? 'Terminal (ARM64)' : 'Terminal');
  await page.waitForSelector(target + ' ' + buffer);
}

export async function waitText(page, target, pattern, timeout = 30000) {
  await page.waitForFunction((target, pattern, flags) => {
    const term = document.querySelector(target)?.querySelector('[data-serial-view]')?.terminal;
    if (!term) return false;
    const b = term.buffer.active;
    const lines = Array.from({length:b.length}, (_,i) => b.getLine(i)?.translateToString(true) ?? '');
    return new RegExp(pattern, flags).test(lines.join('\n'));
  }, {timeout}, target, pattern.source, pattern.flags);
}

export async function transcript(page, target) {
  return page.$eval(target + ' ' + buffer, node => {
    const b = node.terminal.buffer.active;
    return Array.from({length:b.length}, (_,i) => b.getLine(i)?.translateToString(true) ?? '').join('\n');
  });
}

export async function command(page, target, text) {
  await page.focus(target + ' .terminal-input');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

export async function ready(page, target) {
  if (target === arm) {
    await waitText(page, target, /arm64:\/workspace \$/);
  } else {
    await waitText(page, target, /(?:^|\n)[^\n]*[$#] ?(?:\n|$)/m);
  }
}

export async function closeWindow(page, target) {
  await page.locator(target + ' [aria-label="Close"]').click();
  await page.waitForSelector(target, {hidden:true});
}

export async function authenticate(page, mode, username, password) {
  await page.locator(byRole('Session: Anon', 'button')).click();
  await page.locator('[data-account-action="' + mode + '"]').click();
  await page.locator('.account-form [aria-label="Username"]').fill(username);
  await page.locator('.account-form [aria-label="Password"]').fill(password);
  if (mode === 'register') await page.locator('.account-form [aria-label="Confirm password"]').fill(password);
  await page.locator('.account-form button[type="submit"]').click();
  await page.waitForSelector(byRole('Session: '+username,'button'));
}

export async function inspectArchitectures(page) {
  for (const [target, architecture, elf] of [[x86,'i686',3],[arm,'aarch64',183]]) {
    await ready(page,target);
    await command(page,target,'uname -m; od -An -tu1 -j18 -N2 /bin/busybox; /bin/busybox echo native-elf-ok');
    await waitText(page,target,new RegExp('^'+architecture+'$', 'm'));
    await waitText(page,target,new RegExp('^\\s*'+elf+'\\s+0\\s*$', 'm'));
    await waitText(page,target,/^native-elf-ok$/m);
    await command(page,target,'grep -c ^processor /proc/cpuinfo');
    await waitText(page,target,/^1$/m);
  }
}

export async function resizeNano(page, target) {
  const resize = await page.waitForSelector(target + ' .resize-handle', {visible:true});
  const bounds = await resize.boundingBox();
  assert(bounds);
  const [x,y] = [bounds.x+bounds.width/2,bounds.y+bounds.height/2];
  const before = await page.$eval(target + ' ' + buffer, node => [node.terminal.cols,node.terminal.rows]);
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(x-106,y-52,{steps:9});
  await page.mouse.up();
  await page.waitForFunction((selector, before) => {
    const term = document.querySelector(selector).terminal;
    return term.cols !== before[0] && term.rows !== before[1];
  }, {}, target + ' ' + buffer, before);
  await waitText(page,target,/GNU nano/);
  const after = await page.$eval(target + ' ' + buffer, node => [node.terminal.cols,node.terminal.rows]);
  return {before,after};
}

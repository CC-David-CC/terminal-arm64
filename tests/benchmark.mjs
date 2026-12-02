import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {hostname, cpus} from 'node:os';
import {arm, x86, byRole, chromium, closeWindow, command, newPage, ready, transcript, waitText} from './browser-helpers.mjs';

const [origin, output] = process.argv.slice(2);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
assert(output, 'Use benchmark.mjs LOOPBACK_ORIGIN REPORT_JSON');
const digest = createHash('sha256').update(Buffer.alloc(8 * 1024 * 1024)).digest('hex');
const workloads = {
  true100:'i=0; while [ "$i" -lt 100 ]; do /bin/true || exit 1; i=$((i+1)); done',
  sha8MiB:'dd if=/dev/zero bs=1048576 count=8 2>/dev/null | sha256sum',
};
const data = {x86:[], arm64:[]};
const browser = await chromium();
try {
  for (let run = 0; run < 3; run++) {
    for (const [kind, target, name] of [['x86',x86,'Terminal'],['arm64',arm,'Terminal (ARM64)']]) {
      const context = await browser.createBrowserContext();
      try {
        const page = await newPage(context, origin, [1920,1080]);
        const coldMs = await start(page,target,name);
        await closeWindow(page,target);
        const warmMs = await start(page,target,name);
        await command(page,target,'grep -c ^processor /proc/cpuinfo');
        await waitText(page,target,/^1$/m);
        const readings = {coldMs,warmMs};
        for (const [key, script] of Object.entries(workloads)) {
          // Both Linux guests expose /proc/uptime in hundredths of a second.
          // The workload runs between the two reads, inside the VM.
          const result = 'BENCH_' + key;
          await command(page,target, `read begin idle </proc/uptime; /bin/sh -ec '${script}'; code=$?; read end idle </proc/uptime; printf '\\n%s %s %s %s\\n' ${result} "$begin" "$end" "$code"`);
          const line = new RegExp('^'+result+' ([0-9.]+) ([0-9.]+) ([0-9]+)$','m');
          await waitText(page,target,line,90000);
          const text = await transcript(page,target);
          const [,begin,end,status] = text.match(line);
          assert.equal(status,'0');
          if (key === 'sha8MiB') assert(text.replaceAll('\n','').includes(digest));
          readings[key] = Math.round((Number(end)-Number(begin))*1000);
        }
        data[kind].push(readings);
        console.log(JSON.stringify({kind,run:run+1,...readings}));
      } finally {
        await context.close();
      }
    }
  }
  const median = Object.fromEntries(Object.entries(data).map(([kind,runs]) => [kind,
    Object.fromEntries(Object.keys(runs[0]).map(key => [key,runs.map(row=>row[key]).sort((a,b)=>a-b)[1]]))]));
  await writeFile(output, JSON.stringify({machine:hostname(),cpu:cpus()[0].model, chromium:await browser.version(),
    guestCPUs:1, sha256:digest, data, median},null,2)+'\n');
} finally {
  await browser.close();
}

async function start(page,target,name) {
  await page.locator('.app-menu-button').click();
  await page.locator(byRole('Programming','menuitem')).click();
  const launch = page.locator(byRole(name,'menuitem'));
  const startTime = performance.now();
  await launch.click();
  await ready(page,target);
  return Math.round(performance.now()-startTime);
}

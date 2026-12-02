import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import lock from './runtime-lock.json' with {type:'json'};

const output = path.resolve(process.argv[2] ?? '');
if (process.argv.length !== 3) throw Error('Use node prepare-runtime.mjs NEW_OUTPUT_DIRECTORY');
const scratch = await mkdtemp(path.join(tmpdir(), 'webos-arm64-'));
const verified = async (file, sha256) => {
  const bytes = await readFile(file);
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error('SHA-256 mismatch: ' + file);
  return bytes;
};
async function download({archive, sha256}, name) {
  const file = path.join(scratch, name);
  execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--retry','2',
    '--proto','=https', '--output', file, archive], {stdio:'inherit'});
  return verified(file, sha256);
}

try {
  await download(lock.runtime, 'unkernel.tgz');
  await download(lock.alpine, 'alpine.erofs');
  execFileSync('tar', ['-xzf', path.join(scratch, 'unkernel.tgz'), '-C', scratch]);
  const {createKernel} = await import(pathToFileURL(path.join(scratch, 'package/dist/node.mjs')));
  const packages = {};
  for (const [name, sha256] of Object.entries(lock.packages)) {
    packages[name] = await download({archive:lock.apkSource + name, sha256}, name);
  }
  const vm = await createKernel({distro:path.join(scratch, 'alpine.erofs'), cpus:1, worker:true,
    mounts:{'/mnt/webos-tools':packages}});
  try {
    // Stage an offline, signed APK installation against a copy of the stock
    // lower disk. Export it from Linux so guest ownership and links survive.
    const result = await vm.exec('/bin/sh', ['-ec', `
      mkdir /tmp/disk
      cp -a /run/kw-lower/kw/distro/. /tmp/disk/
      apk --root /tmp/disk --no-network --no-cache --no-scripts --repositories-file /dev/null \\
        --force-non-repository add /mnt/webos-tools/*.apk >&2
      rm -f /tmp/disk/var/log/apk.log
      tar -c -f - -C /tmp/disk .
    `], {user:'root', encoding:'buffer', maxBuffer:32 * 1024 * 1024});
    if (result.exitCode !== 0) throw Error(new TextDecoder().decode(result.stderr));
    await writeFile(path.join(scratch, 'linux.tar'), result.stdout);
  } finally {
    vm.stop();
  }
  execFileSync(process.env.WEBOS_ARM64_MKFS ?? 'mkfs.erofs',
    ['--quiet','--tar=f','--workers=1','-T0','-Lkwroot','-U79e7701a-770d-49d4-a94e-c116f1298447',
      'linux.erofs','linux.tar'], {cwd:scratch, stdio:'inherit'});
  await verified(path.join(scratch, 'linux.erofs'), lock.disk.sha256);
  await mkdir(output);
  // Copy across filesystems when the scratch directory is on tmpfs.
  await writeFile(path.join(output, 'linux.erofs'), await readFile(path.join(scratch, 'linux.erofs')));
  await writeFile(path.join(output, 'unkernel.tgz'), await readFile(path.join(scratch, 'unkernel.tgz')));
  console.log('Verified ARM64 runtime and disk in ' + output);
} finally {
  await rm(scratch, {recursive:true, force:true});
}

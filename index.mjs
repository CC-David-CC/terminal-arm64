import {mount as mountTerminal} from '../terminal/index.mjs';
import {workspaceFs} from './workspace.mjs';
import {connectTerminal} from './program.mjs';
import lock from './runtime-lock.json';

export function mount(host) {
  const runtime = new URL('assets/terminal/arm64/' + lock.disk.sha256 + '/', document.baseURI);
  const lifecycle = new AbortController();
  const size = {cols:80, rows:24};
  const account = typeof host.connectProgram === 'function' ? host.session?.() : null;
  let view, vm, shell, home, releaseWriter, program;
  const renderWrites = new Set();
  let input = {state:'waiting', message:'Starting ARM64 Linux… Input and paste are off until the shell is ready.'};
  const session = {get cols(){ return size.cols; }, get rows(){ return size.rows; }, inputStatus: () => input};

  function setInput(state, message) {
    input = {state, message};
    if (state === 'ready') surface.dataset.arm64Ready = 'true';
    else delete surface.dataset.arm64Ready;
    view?.refreshStatus?.();
  }

  function stop() {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    releaseWriter?.();
    home?.close();
    vm?.stop();
    for (const resolve of renderWrites) resolve();
    renderWrites.clear();
  }
  host.onDispose(stop);

  function report(message) {
    view?.write(message, () => {});
  }

  function send(data) {
    if (!shell || input.state !== 'ready' || lifecycle.signal.aborted) return;
    program?.input(data);
    if (lifecycle.signal.aborted) return;
    void shell.write(data).catch(error => {
      if (!lifecycle.signal.aborted) report('\r\nTerminal input failed: ' + error.message + '\r\n');
    });
  }

  const terminal = {
    accountHome: () => true,
    workspacePath: '/workspace',
    terminalSession: () => session,
    attachTerminalRenderer(_id, renderer) {
      view = renderer;
      return () => { view = null; };
    },
    sendTerminal: (_id, value) => send(value),
    sendTerminalBytes: (_id, value) => send(value),
    resizeTerminal(_id, cols, rows) {
      Object.assign(size, {cols, rows});
      if (shell && !lifecycle.signal.aborted) shell.resize(cols, rows);
    },
  };

  const controls = mountTerminal({...host, terminal});
  const surface = controls.element.querySelector('[data-serial-view]');
  surface.dataset.architecture = 'aarch64';

  async function boot() {
    const signal = lifecycle.signal;
    const [context, {createAccountHome}, {createKernel}] = await Promise.all([
      host.storage.workspaceFileContext(),
      import(new URL('storage/browser/account-home.mjs', document.baseURI).href),
      import(new URL('dist/web.mjs', runtime).href),
    ]);
    signal.throwIfAborted();
    const valid = () => !signal.aborted && context.valid();
    home = createAccountHome({
      ...context,
      valid,
      onChange: () => window.dispatchEvent(new Event('codi-guest-files-changed')),
    });
    const fs = workspaceFs(home, {valid, notifyError(error) {
      if (!signal.aborted) host.ui.feedback('ARM64 Files could not save: ' + error.message);
    }});
    releaseWriter = context.registerFileWriter?.(fs.pause);
    vm = await createKernel({
      distro:new URL('linux.erofs', runtime),
      cpus:1,
      worker:true,
      signal,
      mounts:{'/workspace':fs},
    });
    // Disposal can race with a kernel that finishes starting after its abort.
    if (signal.aborted) { vm.stop(); return; }
    shell = await vm.spawn('/bin/sh', ['-i'], {
      ...size, cwd:'/workspace', env:{PS1:'arm64:/workspace $ '}, signal,
    });
    signal.throwIfAborted();
    shell.resize(size.cols, size.rows);
    setInput('ready', 'Shell ready. Type a command.');
    if (account?.public?.kind === 'registered') {
      try {
        const renderer = view;
        program = connectTerminal({host, account, context, shell, surface, view:renderer, signal,
          ready: () => input.state === 'ready' && renderer && view === renderer});
      } catch {
        // Optional chat controls must never prevent use of the terminal.
        host.ui.feedback('Chat controls are unavailable for this terminal.');
      }
    }
    void shell.output.pipeTo(new WritableStream({
      write: bytes => new Promise(resolve => {
        if (!view || signal.aborted) { resolve(); return; }
        renderWrites.add(resolve);
        view.write(bytes, () => {
          program?.rendered();
          renderWrites.delete(resolve);
          resolve();
        });
      }),
    }), {signal}).then(() => {
      if (signal.aborted) return;
      setInput('closed', 'Shell exited. Reopen Terminal (ARM64) to start a new shell.');
      stop();
    }, failed);
  }

  function failed(error) {
    if (lifecycle.signal.aborted) return;
    setInput('error', 'ARM64 Linux stopped. Reopen Terminal (ARM64) to try again.');
    console.error('Terminal (ARM64):', error);
    stop();
  }
  const ready = boot().catch(failed);
  return {
    ...controls,
    ready,
    focus: () => surface.terminal.focus(),
    dispose() {
      stop();
      controls.dispose();
    },
  };
}

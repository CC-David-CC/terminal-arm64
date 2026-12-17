/** Optional chat controls for exactly one mounted ARM64 guest and its renderer. */
const SEND = 'terminal-send';
const READ = 'terminal-read';
const INPUT_LIMIT = 8000;
const OUTPUT_LIMIT = 6000;
const controls = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

function immutable(value) {
  if (value && typeof value === 'object') {
    for (const field of Object.values(value)) immutable(field);
    Object.freeze(value);
  }
  return value;
}

const commands = immutable([
  {
    id:SEND,
    description:'Type text into this open ARM64 guest terminal and press Enter. Sending input does not confirm that a command finished.',
    parameters:{type:'object',properties:{text:{type:'string',minLength:1,maxLength:INPUT_LIMIT}},
      required:['text'],additionalProperties:false},
  },
  {
    id:READ,
    description:'Read up to 6000 characters currently visible in this open ARM64 guest terminal.',
    parameters:{type:'object',properties:{},required:[],additionalProperties:false},
  },
]);

const changed = () => new DOMException('The terminal changed. Choose the window again.', 'AbortError');
const invalid = () => new Error('Check the terminal action and its text.');

// Only capture literal data. Never retain an arguments object across a wait.
function inputFor(id, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid();
  const prototype = Object.getPrototypeOf(args);
  if (prototype !== Object.prototype && prototype !== null) throw invalid();
  const fields = Object.getOwnPropertyDescriptors(args);
  const keys = Reflect.ownKeys(fields);
  if (id === READ && !keys.length) return null;
  if (id !== SEND || keys.length !== 1 || keys[0] !== 'text' || !fields.text.enumerable) throw invalid();
  const text = fields.text.value;
  if (typeof text !== 'string' || !text || text.length > INPUT_LIMIT*2 ||
      [...text].length > INPUT_LIMIT || controls.test(text.replace(/[\n\t]/g,''))) throw invalid();
  return text;
}

function visibleText(view, term) {
  // text() includes scrollback. Share just the current viewport, never pending
  // writes, the textarea, clipboard, inactive buffer, or hidden terminal cells.
  const buffer = term.buffer.active, first = buffer.viewportY, end = first + term.rows;
  const lines = view.text().split('\n');
  const visible = lines.slice(first, end);
  let truncated = first > 0 || end < lines.length;
  for (let i = 0; i < visible.length; i++) {
    if (!visible[i]) continue;
    const row = buffer.getLine(first + i);
    if (!row) throw changed();
    for (let col = 0; col < row.length; col++) {
      if (row.getCell(col)?.isInvisible()) {
        visible[i] = '[Hidden row]';
        truncated = true;
        break;
      }
    }
  }
  const chars = [...visible.join('\n')].filter(c => c === '\n' || c === '\t' || !controls.test(c));
  return {text:chars.slice(-OUTPUT_LIMIT).join(''),truncated:truncated || chars.length > OUTPUT_LIMIT};
}

export function connectTerminal({host, account, context, shell, surface, view, signal, ready}) {
  const {w, desktop} = host, owner = account.public.sub, windowId = w.id, term = surface.terminal;
  const attached = () => !signal.aborted && !host.signal.aborted && ready() &&
    host.session() === account && account.public.kind === 'registered' && owner &&
    owner === account.public.sub && owner === context.owner && context.valid() &&
    owner === host.storage.signedInSubject() && (!w.ownerSub || w.ownerSub === owner) &&
    w.app === 'terminal-arm64' && host.w === w && w.id === windowId &&
    desktop.windows.includes(w) && surface.terminal === term;
  if (!attached()) return;
  const target = Object.freeze({path:null});
  // Single-app mode hides the paired terminal while its chat has focus.
  // Desktop still requires the selected window, foreground chat and grant.
  const paired = () => desktop.singleApp && desktop.windows.some(chat =>
    chat.id === desktop.active && chat.workspace === w.workspace && chat.ownerSub === owner &&
    !chat.minimized && !chat.rolled && (chat.app === 'ai-chat' || chat.app === 'open-webui'));
  const resource = () => attached() && desktop.current === w.workspace && !w.minimized && !w.rolled &&
    surface.isConnected && (surface.getClientRects().length || paired()) && !surface.ownerDocument.hidden ? target : null;
  const listeners = new EventTarget();
  let token = crypto.randomUUID();
  const stamp = () => resource() ? token : null;
  function ensure(expected) {
    if (!expected || expected !== stamp()) throw changed();
  }

  // A PTY write can settle before even the first echo reaches xterm. Wait for
  // a render callback and a short quiet period, bounded for silent or busy jobs.
  let awaitingRender = true, lastRender = 0;
  async function settle(expected) {
    const until = performance.now() + 800;
    while (performance.now() < until && (awaitingRender || performance.now() - lastRender < 65)) {
      await new Promise(resolve => setTimeout(resolve, 20));
      ensure(expected);
    }
  }
  const adapter = Object.freeze({
    commands, resource, stamp,
    onInput(callback, abortSignal) {
      if (signal.aborted || abortSignal.aborted) return;
      listeners.addEventListener('input', callback, {signal:abortSignal});
    },
    review(id, args, expected) {
      const text = inputFor(id, args);
      ensure(expected);
      return {mutation:id === SEND, details:id === SEND ? text :
        'Share the visible text in this ARM64 terminal with this chat.', rows:[]};
    },
    async execute(id, args, expected, check) {
      const text = inputFor(id, args);
      ensure(expected);
      if (id === READ) await settle(expected);
      await check.refresh();
      check();
      ensure(expected);
      if (id === READ) return visibleText(view, term);
      awaitingRender = true;
      try { await shell.write(text + '\r'); }
      catch { throw new Error('Could not confirm input. Check the terminal before trying again.'); }
      ensure(expected);
      return {status:'sent'};
    },
  });

  // Alpine asks xterm for the cursor position at each prompt. Its synchronous
  // reply also goes through onData. Recognize only the exact response while
  // parsing that query so a human paste with the same bytes still takes over.
  let cursorReply;
  const query = term.parser.registerCsiHandler({final:'n'}, params => {
    if (params.length === 1 && params[0] === 6) {
      const b = term.buffer.active;
      cursorReply = '\x1b[' + (b.cursorY + 1) + ';' + (b.cursorX + 1) + 'R';
      queueMicrotask(() => { cursorReply = null; });
    }
    return false;
  });
  signal.addEventListener('abort', () => query.dispose(), {once:true});
  const disconnect = host.connectProgram(adapter, signal);
  if (signal.aborted) disconnect();
  else signal.addEventListener('abort', disconnect, {once:true});
  return {
    input(data) {
      if (cursorReply && data === cursorReply) {
        cursorReply = null;
        return;
      }
      token = crypto.randomUUID();
      awaitingRender = true;
      listeners.dispatchEvent(new Event('input'));
    },
    rendered() {
      awaitingRender = false;
      lastRender = performance.now();
    },
  };
}

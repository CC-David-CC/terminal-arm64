const limit = 128 * 1024 * 1024;
const errors = {400:'EINVAL', 401:'EACCES', 403:'EACCES', 404:'ENOENT',
  409:'ESTALE', 413:'EFBIG', 429:'EAGAIN', 507:'ENOSPC'};

function fail(code, message) {
  return Object.assign(new Error(message ?? code), {code});
}

function sizeOf(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw fail('EINVAL');
  if (value > limit) throw fail('EFBIG');
  return value;
}

function fileAttr(size) {
  // The 9p client must re-read a file that x86 or Files can change.
  return {type:'file', mode:0o644, size, version:0};
}

export function workspaceFs(home, {signal, valid = () => true, notifyError = () => {}} = {}) {
  let pausing = false;
  const pending = new Set();
  const flushers = new Set();

  // A cold Linux 9p directory walk can stat every child twice. Reuse only
  // metadata during that walk or a repeated directory type probe. Never
  // reuse a missing entry, file contents, a revision or a write decision.
  const lookups = new Map();
  let listing, directoryProbe, generation = 0, updates = 0;
  function invalidate() {
    listing = directoryProbe = undefined;
    lookups.clear();
    generation++;
  }
  function filesChanged(event) {
    // A timer refreshes desktop lists even if no file has changed. Keep
    // that separate from writes, which invalidate all metadata immediately.
    if (event.detail?.reason === 'poll') return;
    updates++;
    directoryProbe = undefined;
    lookups.clear();
    if (listing) listing.until = 0;
  }
  if (signal) globalThis.window?.addEventListener('codi-guest-files-changed', filesChanged, {signal});

  function remember(parent, entries, previous) {
    const items = new Map();
    for (const {name, directory, bytes} of entries) {
      const remaining = previous ? previous.get(name)?.remaining : 2;
      if (remaining) items.set(name, {directory, bytes, remaining});
    }
    listing = {parent, items, until:performance.now() + 1000};
  }

  function listed(parent, name) {
    if (listing?.parent !== parent) return;
    const item = listing.items.get(name);
    if (!item) return;
    if (--item.remaining === 0) listing.items.delete(name);
    if (performance.now() < listing.until) return item;
  }

  async function change(operation) {
    invalidate();
    try { return await call(operation); }
    finally { invalidate(); }
  }

  function track(operation) {
    const work = Promise.resolve().then(operation);
    pending.add(work);
    work.then(() => pending.delete(work), () => pending.delete(work));
    return work;
  }

  function check() {
    if (!valid()) throw fail('ESTALE');
  }

  async function call(operation) {
    check();
    try {
      const result = await operation();
      check();
      return result;
    } catch (error) {
      if (error.name === 'AbortError') throw fail('ESTALE');
      if (typeof error.code === 'string') throw error;
      if (error instanceof TypeError) throw fail('EINVAL', error.message);
      throw fail(errors[error.status] ?? 'EIO', error.message);
    }
  }

  function writable() {
    check();
    if (pausing) throw fail('EBUSY', 'Files are being transferred.');
  }

  // Simultaneous stat calls for different names in the same folder can
  // share one pending request. Drop both successes and failures on settlement.
  function statList(parent) {
    const pending = lookups.get(parent);
    if (pending) return pending;
    const request = call(() => home.list(parent)).then(result => {
      // A large walk can take longer than one second. Refresh the remaining
      // names together without restoring a spent lookup or extending old data.
      if (lookups.get(parent) === request && listing?.parent === parent &&
          performance.now() >= listing.until) {
        remember(parent, result.entries, listing.items);
      }
      return result;
    }).finally(() => {
      if (lookups.get(parent) === request) lookups.delete(parent);
    });
    lookups.set(parent, request);
    return request;
  }

  async function entry(path, stat = false) {
    check();
    // Entering or listing a directory can probe the directory itself up to
    // three times in a row. Keep just its type across that short sequence.
    if (stat && directoryProbe?.path === path && performance.now() < directoryProbe.until) {
      if (--directoryProbe.remaining === 0) directoryProbe = undefined;
      return {directory:true};
    }
    directoryProbe = undefined;
    if (path === '/') return {directory:true};
    const split = path.lastIndexOf('/');
    const name = path.slice(split + 1);
    // WebOS Files excludes dot names. Linux tools probe for .git, .codex
    // and similar entries even while starting or handling a keystroke.
    if (name.startsWith('.')) throw fail('ENOENT');
    const parent = path.slice(0, split) || '/';
    if (stat) {
      const known = listed(parent, name);
      if (known) return known;
    }
    const request = generation, before = updates;
    const {entries} = stat ? await statList(parent) : await call(() => home.list(parent));
    const item = entries.find(value => value.name === name);
    if (!item) throw fail('ENOENT');
    if (stat && item.directory && listing?.parent !== parent && !pausing &&
        request === generation && before === updates) {
      directoryProbe = {path, remaining:2, until:performance.now() + 100};
    }
    return item;
  }

  async function open(path, flags, create = false) {
    if (flags.write) writable();
    if (!create && (await entry(path)).directory) throw fail('EISDIR');
    const saved = create
      ? await change(() => home.write(path, new Uint8Array(), null))
      : await call(() => home.read(path));
    const original = saved.data instanceof Blob ? await saved.data.arrayBuffer() : saved.data;
    let data = !create && !flags.truncate ? new Uint8Array(original) : new Uint8Array();
    let length = data.length;
    let revision = saved.sha256;
    let dirty = !create && flags.truncate;
    let closed = false;
    let tail = Promise.resolve();

    function serialize(operation) {
      const result = tail.then(operation);
      tail = result.catch(() => {});
      return track(() => result);
    }

    async function flush() {
      if (!dirty) return;
      const result = await change(() => home.write(path, data.subarray(0, length), revision));
      revision = result.sha256;
      dirty = false;
    }

    function resize(size) {
      sizeOf(size);
      if (size > data.length) {
        const next = new Uint8Array(Math.max(size, Math.min(data.length * 2, limit)));
        next.set(data.subarray(0, length));
        data = next;
      } else if (size < length) {
        data.fill(0, size, length);
      }
      length = size;
      dirty = true;
    }

    const sync = () => serialize(flush);
    if (flags.write) flushers.add(sync);

    return {
      read: async (offset, count) => {
        if (closed) throw fail('EBADF');
        await tail;
        check();
        return data.slice(offset, Math.min(offset + count, length));
      },
      getattr() { check(); return fileAttr(length); },
      ...(flags.write ? {
        write(offset, bytes) {
          writable();
          return serialize(() => {
            const start = flags.append ? length : sizeOf(offset);
            const end = sizeOf(start + bytes.length);
            if (end > length) resize(end);
            data.set(bytes, start);
            dirty = true;
            return bytes.length;
          });
        },
        setattr({size}) {
          writable();
          return serialize(() => {
            if (size !== undefined) resize(size);
          });
        },
        fsync: sync,
      } : {}),
      async close() {
        try {
          await sync();
        } catch (error) {
          notifyError(error);
          throw error;
        } finally {
          closed = true;
          flushers.delete(sync);
        }
      },
    };
  }

  return {
    async getattr(path) {
      check();
      const item = await entry(path, true);
      check();
      return item.directory ? {type:'dir', mode:0o755, version:0} : fileAttr(item.bytes);
    },
    async readdir(path) {
      invalidate();
      const request = generation, before = updates;
      const {entries} = await call(() => home.list(path));
      if (!pausing && request === generation) {
        remember(path, entries);
        // If Files changed during the request, the next stat must fetch a
        // fresh list. Only the outstanding names and lookup counts survive.
        if (before !== updates) listing.until = 0;
      }
      return entries.map(item => ({name:item.name, type:item.directory ? 'dir' : 'file'}));
    },
    open: (path, flags) => track(() => open(path, flags)),
    create: path => track(() => open(path, {write:true}, true).catch(error => {
      if (error.code === 'ESTALE') throw fail('EEXIST');
      throw error;
    })),
    mkdir: path => track(async () => {
      writable();
      await change(() => home.mkdir(path)).catch(error => {
        if (error.code === 'ESTALE') throw fail('EEXIST');
        throw error;
      });
    }),
    remove: (path, directory) => track(async () => {
      writable();
      if (directory) {
        const {entries} = await call(() => home.list(path));
        if (entries.length) throw fail('ENOTEMPTY');
        await change(() => home.rmdir(path));
      } else {
        const {sha256} = await call(() => home.version(path));
        await change(() => home.remove(path, sha256));
      }
    }),
    rename: (from, to) => track(async () => {
      writable();
      const {sha256} = await call(() => home.version(from));
      await change(() => home.rename(from, to, sha256)).catch(error => {
        if (error.code === 'ESTALE') throw fail('EEXIST');
        throw error;
      });
    }),
    setattr: (path, attr) => track(async () => {
      writable();
      if (attr.size === undefined) return;
      const file = await open(path, {write:true});
      try { await file.setattr(attr); }
      finally { await file.close(); }
    }),
    async pause() {
      invalidate();
      pausing = true;
      try {
        await Promise.allSettled(pending);
        await Promise.all([...flushers].map(flush => flush()));
        return () => { invalidate(); pausing = false; };
      } catch (error) {
        invalidate();
        pausing = false;
        throw error;
      }
    },
  };
}

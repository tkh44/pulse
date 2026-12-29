'use strict';

// Preloaded only in disposable native test processes. A fork may inherit
// execArgv, so consume the private report destination before loading the test.
const report = process.env.PULSE_NATIVE_READ_REPORT;
if (report) {
  delete process.env.PULSE_NATIVE_READ_REPORT;
  track(report);
}

function track(destination) {
  const fs = require('node:fs');
  const { syncBuiltinESMExports, registerHooks } = require('node:module');
  const { fileURLToPath } = require('node:url');
  const { resolve } = require('node:path');
  const { promisify } = require('node:util');
  const { writeFileSync } = fs;
  const paths = new Set();
  let complete = true;
  let bytes = 0;
  function unknown() {
    complete = false;
  }

  function observe(value) {
    if (!complete) return;
    try {
      if (Buffer.isBuffer(value)) {
        const text = value.toString();
        if (!Buffer.from(text).equals(value)) return unknown();
        value = text;
      } else if (value instanceof URL) {
        value = fileURLToPath(value);
      }
      // An anonymous file descriptor, for example, cannot establish a path.
      if (typeof value !== 'string' || !value || value.includes('\0')) return unknown();
      const absolute = resolve(value);
      if (paths.has(absolute)) return;
      bytes += Buffer.byteLength(absolute);
      if (paths.size >= 4096 || bytes > 512 * 1024) return unknown();
      paths.add(absolute);
    } catch {
      // Preserve the original API's behavior on invalid arguments.
      unknown();
    }
  }

  function wrap(fn, record) {
    return new Proxy(fn, {
      apply(target, receiver, args) {
        record(args[0], args[1]);
        return Reflect.apply(target, receiver, args);
      },
    });
  }

  function observeOpen(file, flags) {
    // The test reporter opens its TAP destination write-only.
    if (typeof flags === 'string' && /^[aw]/.test(flags) && !flags.includes('+')) return;
    if (typeof flags === 'number' && (flags & fs.constants.O_WRONLY) !== 0) return;
    observe(file);
  }

  // Observe attempts as well as successful reads. A missing file's future
  // creation can change the path a test takes.
  const names = [
    'access',
    'copyFile',
    'cp',
    'createReadStream',
    'exists',
    'lstat',
    'open',
    'openAsBlob',
    'opendir',
    'readFile',
    'readdir',
    'readlink',
    'realpath',
    'stat',
    'statfs',
    'watch',
    'watchFile',
  ];
  for (const api of [fs, fs.promises]) {
    for (const name of names) {
      for (const method of [name, name + 'Sync']) {
        const original = api[method];
        if (typeof original !== 'function') continue;
        if (original.native) original.native = wrap(original.native, observe);
        api[method] = wrap(original, name === 'open' ? observeOpen : observe);
      }
    }
    for (const name of ['glob', 'globSync']) {
      if (api[name]) api[name] = wrap(api[name], unknown);
    }
  }
  // exists has a non-configurable custom promisifier that closes over the
  // original implementation instead of calling fs.exists.
  const originalExists = fs.exists;
  fs.exists = function exists(path, cb) {
    return originalExists(path, cb);
  };
  fs.exists[promisify.custom] = wrap(originalExists[promisify.custom], observe);
  syncBuiltinESMExports();

  // Track dynamically loaded files too. Addons and other execution contexts
  // can read files without using JavaScript's public fs bindings.
  function checkBuiltin(id) {
    if (typeof id === 'string' && /^(?:node:)?(?:sqlite|wasi|child_process)$/.test(id)) unknown();
  }
  // CommonJS can pass a native addon straight to dlopen without calling
  // the load hook. Files opened inside the addon bypass JavaScript fs.
  process.dlopen = wrap(process.dlopen, unknown);
  // getBuiltinModule bypasses module loader hooks.
  if (process.getBuiltinModule) {
    process.getBuiltinModule = wrap(process.getBuiltinModule, checkBuiltin);
  }
  registerHooks({
    load(url, context, next) {
      if (url.startsWith('file:')) {
        observe(new URL(url));
        if (url.endsWith('.node')) unknown();
      } else checkBuiltin(url);
      return next(url, context);
    },
  });
  process.on('worker', unknown);

  process.once('exit', () => {
    try {
      writeFileSync(destination, JSON.stringify(complete ? [...paths] : null), {
        flag: 'wx',
        mode: 0o600,
      });
    } catch {
      // Missing, partial or unreadable reports disable reuse in the host.
    }
  });
}

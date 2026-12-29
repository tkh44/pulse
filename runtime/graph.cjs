'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { isBuiltin } = require('node:module');
const { fileURLToPath } = require('node:url');
const ts = require('typescript');
const sha = (data) => createHash('sha256').update(data).digest('hex');
const code = /\.[cm]?[jt]sx?$/;
const FS_FUNCS = new Set([
  'readFileSync',
  'readFile',
  'openSync',
  'open',
  'statSync',
  'stat',
  'lstatSync',
  'lstat',
  'existsSync',
  'accessSync',
  'access',
  'readdirSync',
  'readdir',
  'createReadStream',
  'realpathSync',
  'realpath',
  'readlinkSync',
  'readlink',
  'openAsBlob',
  'watch',
  'watchFile',
]);

function isImportMetaProp(n, prop) {
  return (
    ts.isPropertyAccessExpression(n) &&
    n.name.text === prop &&
    ts.isMetaProperty(n.expression) &&
    n.expression.keywordToken === ts.SyntaxKind.ImportKeyword
  );
}
function isDirnameExpr(n) {
  if (ts.isIdentifier(n) && n.text === '__dirname') return true;
  if (isImportMetaProp(n, 'dirname')) return true;
  if (
    ts.isCallExpression(n) &&
    ((ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'dirname') ||
      (ts.isIdentifier(n.expression) && n.expression.text === 'dirname')) &&
    n.arguments.length === 1
  ) {
    const arg = n.arguments[0];
    if (ts.isIdentifier(arg) && arg.text === '__filename') return true;
    if (isImportMetaProp(arg, 'filename')) return true;
    if (
      ts.isCallExpression(arg) &&
      ((ts.isIdentifier(arg.expression) && arg.expression.text === 'fileURLToPath') ||
        (ts.isPropertyAccessExpression(arg.expression) &&
          arg.expression.name.text === 'fileURLToPath')) &&
      arg.arguments.length === 1 &&
      isImportMetaProp(arg.arguments[0], 'url')
    )
      return true;
  }
  return false;
}
function isCwdExpr(n) {
  return (
    ts.isCallExpression(n) &&
    ts.isPropertyAccessExpression(n.expression) &&
    ts.isIdentifier(n.expression.expression) &&
    n.expression.expression.text === 'process' &&
    n.expression.name.text === 'cwd' &&
    n.arguments.length === 0
  );
}
function extractPathExpr(n) {
  if (!n) return null;
  if (ts.isParenthesizedExpression(n)) return extractPathExpr(n.expression);
  if (ts.isStringLiteralLike(n)) return { anchor: 'literal', parts: [n.text] };
  if (ts.isTemplateExpression(n) && n.head.text === '' && n.templateSpans.length === 1) {
    const span = n.templateSpans[0];
    const tail = span.literal.text.replace(/^\/+/, '');
    if (isDirnameExpr(span.expression)) return { anchor: 'file', parts: tail ? [tail] : [] };
    if (isCwdExpr(span.expression)) return { anchor: 'cwd', parts: tail ? [tail] : [] };
    return null;
  }
  if (
    ts.isNewExpression(n) &&
    ts.isIdentifier(n.expression) &&
    n.expression.text === 'URL' &&
    n.arguments?.length
  ) {
    if (
      n.arguments.length === 2 &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      isImportMetaProp(n.arguments[1], 'url')
    )
      return { anchor: 'file', parts: [n.arguments[0].text] };
    if (
      n.arguments.length === 1 &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      n.arguments[0].text.startsWith('file:')
    )
      return { anchor: 'literal', parts: [n.arguments[0].text] };
    return null;
  }
  if (ts.isCallExpression(n)) {
    const e = n.expression;
    const fnName = ts.isIdentifier(e)
      ? e.text
      : ts.isPropertyAccessExpression(e)
        ? e.name.text
        : '';
    if (fnName === 'fileURLToPath' && n.arguments.length === 1) {
      return extractPathExpr(n.arguments[0]);
    }
    if ((fnName === 'join' || fnName === 'resolve') && n.arguments.length >= 1) {
      const args = n.arguments;
      let anchor = null;
      let startIdx = 0;
      if (isDirnameExpr(args[0])) {
        anchor = 'file';
        startIdx = 1;
      } else if (isCwdExpr(args[0])) {
        anchor = 'cwd';
        startIdx = 1;
      }
      const parts = [];
      for (let i = startIdx; i < args.length; i++) {
        if (!ts.isStringLiteralLike(args[i])) return null;
        parts.push(args[i].text);
      }
      if (anchor) return { anchor, parts };
      if (parts.length) return { anchor: 'literal', parts };
    }
  }
  return null;
}

function analyze(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const specs = new Set();
  const fsPaths = [];
  const anchoredPaths = [];
  let dynamic = !!ast.parseDiagnostics.length;
  let unsafe = false;
  function visit(n) {
    if (ts.isTypeNode(n)) return;
    let target;
    // A require passed as a value (including bound or aliased loaders) can
    // execute imports that never appear as a direct call in the syntax tree.
    if (ts.isIdentifier(n) && n.text === 'require') {
      const parent = n.parent;
      const direct = ts.isCallExpression(parent) && parent.expression === n;
      const resolved =
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === n &&
        parent.name.text === 'resolve' &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent;
      if (!direct && !resolved) dynamic = true;
    }
    if (ts.isIdentifier(n) && n.text === 'getBuiltinModule') {
      const member = n.parent;
      if (
        ts.isPropertyAccessExpression(member) &&
        ts.isCallExpression(member.parent) &&
        member.parent.expression === member
      ) {
        target = member.parent.arguments[0];
        if (!target) dynamic = true;
      } else if (!ts.isTypeOfExpression(member.parent)) dynamic = true;
    }
    if (ts.isIdentifier(n) && ['createRequire', 'eval'].includes(n.text)) dynamic = true;
    // C7: new Function(...) / Function(...) / globalThis.Function(...)
    if (ts.isNewExpression(n) || ts.isCallExpression(n)) {
      const e = n.expression;
      if (
        (ts.isIdentifier(e) && e.text === 'Function') ||
        (ts.isPropertyAccessExpression(e) && e.name.text === 'Function')
      )
        unsafe = true;
    }
    if (ts.isElementAccessExpression(n) && ['module', 'process'].includes(n.expression.text))
      dynamic = true;
    // C2: node:test snapshot APIs (t.assert.snapshot, assert.snapshot, fileSnapshot, snapshot serializers)
    if (ts.isPropertyAccessExpression(n)) {
      const prop = n.name.text;
      if (
        prop === 'fileSnapshot' ||
        prop === 'setResolveSnapshotPath' ||
        prop === 'setDefaultSnapshotSerializers'
      ) {
        unsafe = true;
      } else if (
        prop === 'snapshot' &&
        ((ts.isIdentifier(n.expression) && n.expression.text === 'assert') ||
          (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'assert'))
      ) {
        unsafe = true;
      }
    }
    if (ts.isExternalModuleReference(n)) target = n.expression;
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (!n.isTypeOnly && !n.importClause?.isTypeOnly) {
        target = n.moduleSpecifier;
        // import { snapshot } from 'node:test'
        if (
          ts.isImportDeclaration(n) &&
          target &&
          ts.isStringLiteralLike(target) &&
          (target.text === 'node:test' || target.text === 'test') &&
          n.importClause?.namedBindings &&
          ts.isNamedImports(n.importClause.namedBindings)
        ) {
          for (const el of n.importClause.namedBindings.elements) {
            if ((el.propertyName || el.name).text === 'snapshot') unsafe = true;
          }
        }
      }
    }
    // const { snapshot } = require('node:test')
    if (
      ts.isVariableDeclaration(n) &&
      ts.isObjectBindingPattern(n.name) &&
      n.initializer &&
      ts.isCallExpression(n.initializer) &&
      ts.isIdentifier(n.initializer.expression) &&
      n.initializer.expression.text === 'require' &&
      n.initializer.arguments[0] &&
      ts.isStringLiteralLike(n.initializer.arguments[0]) &&
      (n.initializer.arguments[0].text === 'node:test' ||
        n.initializer.arguments[0].text === 'test')
    ) {
      for (const el of n.name.elements) {
        if ((el.propertyName || el.name).text === 'snapshot') unsafe = true;
      }
    }
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      if (
        e.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(e) && e.text === 'require') ||
        (ts.isPropertyAccessExpression(e) &&
          ['require', 'resolve'].includes(e.name.text) &&
          ['require', 'module'].includes(e.expression.text))
      ) {
        target = n.arguments[0];
        if (!target) dynamic = true;
        // C8: require.resolve(spec, { paths }) 2-arg form
        if (
          ts.isPropertyAccessExpression(e) &&
          e.name.text === 'resolve' &&
          ts.isIdentifier(e.expression) &&
          e.expression.text === 'require' &&
          n.arguments.length >= 2
        ) {
          unsafe = true;
        }
      }
      // C12: literal fs path arguments
      const fnName = ts.isIdentifier(e)
        ? e.text
        : ts.isPropertyAccessExpression(e)
          ? e.name.text
          : '';
      if (FS_FUNCS.has(fnName) && n.arguments.length >= 1) {
        const expr = extractPathExpr(n.arguments[0]);
        if (expr) fsPaths.push(expr);
      }
    }
    // C12: anchored path expressions (e.g. const p = path.join(__dirname, '../../../outside.json'))
    if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTemplateExpression(n)) {
      const expr = extractPathExpr(n);
      if (expr && (expr.anchor === 'file' || expr.anchor === 'cwd')) {
        anchoredPaths.push(expr);
      }
    }
    if (target) {
      if (ts.isStringLiteralLike(target)) specs.add(target.text);
      else dynamic = true;
    }
    ts.forEachChild(n, visit);
  }
  visit(ast);
  return { specs: [...specs], dynamic, unsafe, fsPaths, anchoredPaths };
}

function collectMapTargets(val, sub, out) {
  if (typeof val === 'string') {
    out.push(sub != null ? val.replace(/\*/g, sub) : val);
  } else if (Array.isArray(val)) {
    for (const item of val) collectMapTargets(item, sub, out);
  } else if (val && typeof val === 'object') {
    for (const v of Object.values(val)) collectMapTargets(v, sub, out);
  }
}

function matchSubpathMap(map, key) {
  const targets = [];
  if (typeof map === 'string' || Array.isArray(map)) {
    if (key === '.') collectMapTargets(map, null, targets);
    return targets;
  }
  if (!map || typeof map !== 'object') return targets;
  if (Object.hasOwn(map, key)) {
    collectMapTargets(map[key], null, targets);
    return targets;
  }
  const keys = Object.keys(map);
  if (key === '.' && keys.length && !keys.some((k) => k.startsWith('.') || k.startsWith('#'))) {
    collectMapTargets(map, null, targets);
    return targets;
  }
  for (const pattern of keys) {
    const star = pattern.indexOf('*');
    if (star === -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (
      key.startsWith(prefix) &&
      key.endsWith(suffix) &&
      key.length >= prefix.length + suffix.length
    ) {
      const sub = key.slice(prefix.length, suffix.length ? -suffix.length : undefined);
      collectMapTargets(map[pattern], sub, targets);
    }
  }
  return targets;
}

function createGraph(config) {
  const cache = new Map(),
    parsed = new Map(),
    plans = new Map();
  const bounded = (m, k, v) => {
    if (m.size >= 32000) m.delete(m.keys().next().value);
    m.set(k, v);
    return v;
  };
  const normalizedScope = config.scope.map((entry) => {
    const norm = path.posix.normalize(String(entry)).replace(/\/$/, '') || '.';
    return norm;
  });
  function makeScopeChecker(root) {
    const scopeAbs = normalizedScope.map((entry) => path.resolve(root, entry));
    return function inScope(absPath) {
      const resolved = path.resolve(absPath);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) return false;
      const rel = path.relative(root, resolved).split(path.sep).join('/');
      if (
        !rel ||
        rel === 'node_modules' ||
        rel.startsWith('node_modules/') ||
        rel === '.git' ||
        rel.startsWith('.git/')
      ) {
        return false;
      }
      if (config.exclude?.some((ex) => rel === ex || rel.startsWith(ex + '/'))) return false;
      for (const base of scopeAbs) {
        if (base === root || resolved === base || resolved.startsWith(base + path.sep)) {
          return true;
        }
      }
      return false;
    };
  }
  function files(root, inScope) {
    const out = new Map(),
      dirs = new Map();
    const nowMs = Date.now();
    function walk(rel, child = false) {
      const absolute = path.resolve(root, rel);
      // Parent components were checked on descent. Re-resolve configured
      // entries and symlinks instead of resolving every ancestor of every file.
      const st = fs.lstatSync(absolute, { bigint: true });
      const real = !child || st.isSymbolicLink() ? fs.realpathSync.native(absolute) : absolute;
      const allowRoot = rel === '.';
      assert(
        (absolute.startsWith(root + path.sep) || (allowRoot && absolute === root)) &&
          (real.startsWith(root + path.sep) || (allowRoot && real === root)),
        'input outside root: ' + rel
      );
      if (real !== absolute) {
        assert(
          fs.lstatSync(absolute).isSymbolicLink() && fs.statSync(real).isFile(),
          'expected local file link: ' + rel
        );
        const realRel = path.relative(root, real).split(path.sep).join('/');
        out.set(rel, {
          digest: sha(
            JSON.stringify([fs.readlinkSync(absolute), realRel, sha(fs.readFileSync(real))])
          ),
          source: null,
          link: true,
          linkTarget: realRel,
          linkOutsideScope: !inScope(real),
        });
        return;
      }

      if (st.isDirectory()) {
        const list = fs
          .readdirSync(absolute)
          .filter((n) => {
            if (rel === '.' && (n === 'node_modules' || n === '.git')) return false;
            const childRel = rel === '.' ? n : rel + '/' + n;
            return !config.exclude?.includes(childRel);
          })
          .sort();
        dirs.set(rel, list);
        for (const f of list) walk(rel === '.' ? f : rel + '/' + f, true);
        return;
      }
      assert(st.isFile(), 'expected regular file: ' + rel);
      const token = [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join('/');
      const racy =
        Math.abs(nowMs - Number(st.mtimeNs) / 1e6) < 1000 ||
        Math.abs(nowMs - Number(st.ctimeNs) / 1e6) < 1000;
      let item = !racy ? cache.get(absolute) : undefined;
      if (!item || token !== item.token) {
        const data = fs.readFileSync(absolute);
        item = bounded(cache, absolute, {
          token,
          digest: sha(data),
          source: code.test(rel) ? data.toString() : null,
        });
      }
      out.set(rel, item);
    }
    for (const entry of normalizedScope) walk(entry);
    for (const file of [
      'package.json',
      'package-lock.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'tsconfig.json',
      'jsconfig.json',
    ]) {
      if (!out.has(file) && fs.existsSync(path.join(root, file))) walk(file);
    }
    return { out, dirs };
  }
  function snapshot(root, install, selection) {
    const inScope = makeScopeChecker(root);
    const { out, dirs } = files(root, inScope);
    const prev = plans.get(root);
    const catalog = [...out.keys()].sort();
    const digests = new Map(catalog.map((p) => [p, out.get(p).digest]));
    const changed = new Set();
    if (prev) {
      for (const [p, digest] of digests) if (prev.digests.get(p) !== digest) changed.add(p);
      for (const p of prev.digests.keys()) if (!digests.has(p)) changed.add(p);
    }
    const edges = new Map();
    const defaults = catalog.filter((p) =>
      /(^|\/)(package(-lock)?\.json|tsconfig\.json|jsconfig\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(
        p
      )
    );
    const pkgCache = new Map();
    function readPkg(dir) {
      if (pkgCache.has(dir)) return pkgCache.get(dir);
      const p = path.join(dir, 'package.json');
      let parsedPkg = null;
      if (fs.existsSync(p)) {
        try {
          parsedPkg = JSON.parse(fs.readFileSync(p, 'utf8'));
        } catch {
          parsedPkg = { __invalid: true };
        }
      }
      pkgCache.set(dir, parsedPkg);
      return parsedPkg;
    }
    function nearestPkg(fileRel) {
      let dir = path.dirname(path.join(root, fileRel));
      while (true) {
        const p = readPkg(dir);
        if (p) return { pkg: p, dir };
        if (dir === root) break;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      return { pkg: null, dir: root };
    }
    const pkg = readPkg(root) || {};
    const salt = sha(
      JSON.stringify([
        process.version,
        install,
        config,
        defaults.map((p) => [p, out.get(p).digest]),
        [...dirs],
      ])
    );
    // The salt covers directory membership and every package manifest.
    // Never reuse an edge set when resolution could have changed.
    const sameShape = prev?.salt === salt;
    const tests = sameShape
      ? prev.tests
      : catalog.filter((p) => config.patterns.some((pattern) => path.matchesGlob(p, pattern)));
    function resolve(file, ref) {
      const p = path.normalize(path.join(path.dirname(file), ref)).replace(/\/$/, '');
      if (p.startsWith('../') || p === '..') return null;
      const base = p === '.' ? '' : p + '/';
      const directoryOnly = /(^|\/)\.{1,2}$|\/$/.test(ref);
      if (!directoryOnly && out.has(p)) return p;
      // Node's extension search does not implicitly load .cjs, .mjs or
      // TypeScript siblings before a package directory.
      if (!directoryOnly)
        for (const ext of ['.js', '.json', '.node']) if (out.has(p + ext)) return p + ext;
      if (out.has(base + 'package.json')) {
        let main;
        try {
          main = JSON.parse(fs.readFileSync(path.join(root, base + 'package.json'), 'utf8')).main;
        } catch {
          return null;
        }
        if (typeof main === 'string' && main) {
          const target = path.normalize(base + main).replace(/\/$/, '');
          return [target, target + '.js', target + '/index.js'].find((x) => out.has(x)) ?? null;
        }
      }
      return ['index.js', 'index.json', 'index.node'].map((x) => base + x).find((x) => out.has(x));
    }
    function checkPathExprOutsideScope(fileRel, expr) {
      const fileDir = path.dirname(path.join(root, fileRel));
      if (expr.anchor === 'file') {
        return !inScope(path.resolve(fileDir, ...expr.parts));
      }
      if (expr.anchor === 'cwd') {
        return !inScope(path.resolve(root, ...expr.parts));
      }
      const joined = expr.parts.length === 1 ? expr.parts[0] : path.join(...expr.parts);
      if (joined.startsWith('file:')) {
        try {
          return !inScope(fileURLToPath(joined));
        } catch {
          return true;
        }
      }
      if (path.isAbsolute(joined)) return !inScope(joined);
      if (joined.split(/[\\/]/).includes('..')) {
        return !inScope(path.resolve(root, joined)) || !inScope(path.resolve(fileDir, joined));
      }
      return false;
    }
    function checkPackageTargetScope(pkgDir, targets, children) {
      if (!targets.length) return true; // unresolved
      for (const t of targets) {
        if (typeof t !== 'string') return true;
        if (t.startsWith('./') || t.startsWith('../') || t.startsWith('/')) {
          const resolvedAbs = path.resolve(pkgDir, t);
          let finalAbs = resolvedAbs;
          if (fs.existsSync(resolvedAbs)) {
            try {
              finalAbs = fs.realpathSync.native(resolvedAbs);
            } catch {
              return true;
            }
          }
          if (!inScope(finalAbs)) return true;
          const relTarget = path.relative(root, finalAbs).split(path.sep).join('/');
          if (out.has(relTarget)) children.add(relTarget);
        }
      }
      return false;
    }
    function adjacent(p) {
      if (edges.has(p)) return edges.get(p);
      const item = out.get(p),
        children = new Set();
      // C4: Symlink in scope pointing outside scope disables reuse cleanly.
      if (item.link) {
        if (item.linkOutsideScope || !out.has(item.linkTarget)) {
          return { children, opaque: true, unresolved: true };
        }
        children.add(item.linkTarget);
        return { children, opaque: true, unresolved: false };
      }
      // Binary fixtures from a reviewed inputs list are leaves. An unknown
      // extension reached through a loader is handled at the importing edge.
      if (item.source === null) return { children };
      const key = path.extname(p) + item.digest;
      const info = parsed.get(key) ?? bounded(parsed, key, analyze(p, item.source));
      let opaque = info.dynamic || info.unsafe;
      let unresolved = info.unsafe;
      let external = false;
      const near = nearestPkg(p);
      for (const ref of info.specs) {
        if (ref.startsWith('.')) {
          const child = resolve(p, ref);
          if (child) {
            children.add(child);
            if (!code.test(child) && !child.endsWith('.json')) opaque = true;
          } else unresolved = true;
        } else if (path.isAbsolute(ref) || ref.startsWith('file:')) {
          // An absolute target may point into a different checkout.
          unresolved = true;
        } else if (/^(?:node:)?sqlite$/.test(ref)) {
          // C2: node:sqlite / sqlite can read/write arbitrary database files.
          opaque = true;
          unresolved = true;
        } else if (isBuiltin(ref)) {
          if (
            /^(?:node:)?(?:fs(?:\/promises)?|child_process|worker_threads|vm|module|wasi|v8|repl|inspector)$/.test(
              ref
            )
          )
            opaque = true;
        } else if (ref.startsWith('#')) {
          external = true;
          // C3: package.json #imports pointing outside scope disable reuse.
          opaque = true;
          if (!near.pkg || near.pkg.__invalid || !near.pkg.imports) {
            unresolved = true;
          } else {
            const targets = matchSubpathMap(near.pkg.imports, ref);
            if (checkPackageTargetScope(near.dir, targets, children)) unresolved = true;
          }
        } else if (
          (near.pkg?.name && (ref === near.pkg.name || ref.startsWith(near.pkg.name + '/'))) ||
          (pkg?.name && (ref === pkg.name || ref.startsWith(pkg.name + '/')))
        ) {
          // C3: self-referencing package.json exports pointing outside scope disable reuse.
          opaque = true;
          const active =
            near.pkg?.name && (ref === near.pkg.name || ref.startsWith(near.pkg.name + '/'))
              ? near
              : { pkg, dir: root };
          if (!active.pkg || active.pkg.__invalid) {
            unresolved = true;
          } else {
            const subpath =
              ref === active.pkg.name ? '.' : './' + ref.slice(active.pkg.name.length + 1);
            const targets = active.pkg.exports
              ? matchSubpathMap(active.pkg.exports, subpath)
              : subpath === '.'
                ? [active.pkg.main || './index.js']
                : [];
            if (checkPackageTargetScope(active.dir, targets, children)) unresolved = true;
          }
        } else {
          external = true;
          if (ref.startsWith('data:') || ref === 'esbuild') opaque = true;
        }
      }
      // C12: literal fs path arguments (or anchored paths in opaque/fs files) escaping scope.
      if (!unresolved) {
        for (const expr of info.fsPaths) {
          if (checkPathExprOutsideScope(p, expr)) {
            unresolved = true;
            opaque = true;
            break;
          }
        }
      }
      if (!unresolved && opaque) {
        for (const expr of info.anchoredPaths) {
          if (checkPathExprOutsideScope(p, expr)) {
            unresolved = true;
            break;
          }
        }
      }
      const hint = config.extra?.[p];
      if (hint && hint.sha256 === item.digest) {
        for (const target of hint.inputs) {
          assert(out.has(target) || dirs.has(target), 'unknown extra input ' + target);
          if (dirs.has(target))
            for (const file of catalog) {
              if (file.startsWith(target + '/')) children.add(file);
            }
          else children.add(target);
        }
        opaque = unresolved = false;
      } else if (info.dynamic) {
        // A reviewed module can replace its own dynamic imports with
        // declared inputs. Still trace any reachable package imports.
        external = true;
      }
      // A missing local edge may live outside the configured scope. A
      // broader hash cannot prove that file is unchanged, so bypass reuse.
      const result = { children, opaque, unresolved, external };
      edges.set(p, result);
      return result;
    }
    const named = new Map(tests.map((p) => [p, { kind: 'native', entry: p }]));
    for (const [name, t] of Object.entries(config.commands || {})) named.set(name, t);
    assert(tests.length, 'no tests matched');
    const names = selection.length ? selection : [...named.keys()];
    let broadHash;
    const jobs = names.map((name) => {
      const t = named.get(name);
      assert(t && out.has(t.entry), 'unknown suite task ' + name);
      const last = prev?.jobs.get(name);
      if (last && sameShape && (!changed.size || !last.files.some((p) => changed.has(p)))) {
        return { ...last, changes: [], installChanged: false, shapeChanged: false };
      }
      const reached = new Set(),
        todo = [t.entry, ...(t.imports || [])];
      let broad = todo.some((p) => !code.test(p) && !p.endsWith('.json')),
        unresolved = false,
        external = false;
      while (todo.length) {
        const p = todo.pop();
        if (reached.has(p)) continue;
        reached.add(p);
        assert(out.has(p), 'missing graph input ' + p);
        const next = adjacent(p);
        broad ||= !!(next.opaque || next.unresolved);
        unresolved ||= !!next.unresolved;
        external ||= !!next.external;
        for (const dependency of next.children) todo.push(dependency);
      }
      const files = broad ? catalog : [...reached].sort();
      const signature = broad
        ? (broadHash ??= sha(JSON.stringify([...digests])))
        : sha(JSON.stringify(files.map((p) => [p, out.get(p).digest])));
      const version = sha(JSON.stringify([name, salt, signature]));
      const isolated = config.isolated?.includes(name) === true;
      const changes = last
        ? [...changed]
            .filter((p) => !sameShape || reached.has(p) || broad || last.files.includes(p))
            .slice(0, 5)
        : null;
      return {
        name,
        t,
        root,
        version,
        signature,
        files,
        broad,
        isolated,
        unresolved,
        trackReads: external && t.kind === 'native' && !unresolved && config.reuse === true,
        changes,
        shapeChanged: !!last && !sameShape,
        installChanged: !!last && prev.install !== install,
        key: config.reuse === true && !isolated && !unresolved ? version : '',
      };
    });
    plans.set(root, {
      install,
      salt,
      tests,
      digests,
      jobs: new Map(jobs.map((job) => [job.name, job])),
    });
    // Pin this scan's file digests, even for cached plans. Runtime reads
    // need the before-image of files outside the static import closure.
    return jobs.map((job) => (job.trackReads ? { ...job, digests, install, changed } : job));
  }
  return {
    snapshot,
    clear() {
      cache.clear();
      parsed.clear();
      plans.clear();
    },
  };
}
module.exports = { createGraph, sha };

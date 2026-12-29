'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { isBuiltin } = require('node:module');
const ts = require('typescript');
const sha = (data) => createHash('sha256').update(data).digest('hex');
const code = /\.[cm]?[jt]sx?$/;
function analyze(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  const specs = new Set();
  let dynamic = !!ast.parseDiagnostics.length;
  function visit(n) {
    let target;
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (!n.isTypeOnly && !n.importClause?.isTypeOnly) target = n.moduleSpecifier;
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
      }
    }
    if (target) {
      if (ts.isStringLiteralLike(target)) specs.add(target.text);
      else dynamic = true;
    }
    ts.forEachChild(n, visit);
  }
  visit(ast);
  return { specs: [...specs], dynamic };
}
function createGraph(config) {
  const cache = new Map(),
    parsed = new Map();
  const bounded = (m, k, v) => {
    if (m.size >= 32000) m.delete(m.keys().next().value);
    m.set(k, v);
    return v;
  };
  function files(root) {
    const out = new Map(),
      dirs = new Map();
    function walk(rel) {
      const absolute = path.resolve(root, rel);
      const real = fs.realpathSync.native(absolute);
      assert(
        absolute.startsWith(root + path.sep) && real.startsWith(root + path.sep),
        'input outside root: ' + rel
      );
      if (real !== absolute) {
        assert(
          fs.lstatSync(absolute).isSymbolicLink() && fs.statSync(real).isFile(),
          'expected local file link: ' + rel
        );
        out.set(rel, {
          digest: sha(
            JSON.stringify([
              fs.readlinkSync(absolute),
              path.relative(root, real),
              sha(fs.readFileSync(real)),
            ])
          ),
          source: null,
          link: true,
        });
        return;
      }
      const st = fs.statSync(absolute, { bigint: true });
      if (st.isDirectory()) {
        const list = fs
          .readdirSync(absolute)
          .filter((n) => !config.exclude?.includes(rel + '/' + n))
          .sort();
        dirs.set(rel, list);
        for (const f of list) walk(rel + '/' + f);
        return;
      }
      assert(st.isFile(), 'expected regular file: ' + rel);
      const token = [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join('/');
      let item = cache.get(absolute);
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
    for (const entry of config.scope) walk(entry);
    for (const file of [
      'package.json',
      'package-lock.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'tsconfig.json',
      'jsconfig.json',
    ]) {
      if (fs.existsSync(path.join(root, file))) walk(file);
    }
    return { out, dirs };
  }
  function snapshot(root, install, selection) {
    const { out, dirs } = files(root);
    const catalog = [...out.keys()].sort(),
      tests = catalog.filter((p) =>
        config.patterns.some((pattern) => path.matchesGlob(p, pattern))
      );
    const edges = new Map();
    const defaults = catalog.filter((p) =>
      /(^|\/)(package(-lock)?\.json|tsconfig\.json|jsconfig\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(
        p
      )
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const salt = sha(
      JSON.stringify([
        process.version,
        install,
        config,
        defaults.map((p) => [p, out.get(p).digest]),
        [...dirs],
      ])
    );
    function resolve(file, ref) {
      const p = path.normalize(path.join(path.dirname(file), ref)).replace(/\/$/, '');
      if (p.startsWith('../') || p === '..') return null;
      const base = p === '.' ? '' : p + '/';
      if (out.has(p)) return p;
      for (const ext of ['.js', '.json', '.cjs', '.ts', '.mjs'])
        if (out.has(p + ext)) return p + ext;
      if (out.has(base + 'package.json')) {
        const main = JSON.parse(
          fs.readFileSync(path.join(root, base + 'package.json'), 'utf8')
        ).main;
        if (main)
          return [path.normalize(base + main), path.normalize(base + main) + '.js'].find((x) =>
            out.has(x)
          );
      }
      return ['index.js', 'index.json', 'index.ts'].map((x) => base + x).find((x) => out.has(x));
    }
    function adjacent(p) {
      if (edges.has(p)) return edges.get(p);
      const item = out.get(p),
        children = new Set();
      if (item.link) return null;
      if (item.source === null) return children;
      const key = path.extname(p) + item.digest;
      const info = parsed.get(key) ?? bounded(parsed, key, analyze(p, item.source));
      let opaque = info.dynamic;
      for (const ref of info.specs) {
        if (ref.startsWith('.')) {
          const child = resolve(p, ref);
          if (child) children.add(child);
          else opaque = true;
        } else if (isBuiltin(ref)) {
          if (/^(?:node:)?(?:fs(?:\/promises)?|child_process|worker_threads|vm)$/.test(ref))
            opaque = true;
        } else if (
          ref === pkg.name ||
          ref.startsWith(pkg.name + '/') ||
          /^(?:#|\/|file:|data:)/.test(ref) ||
          ref === 'esbuild'
        )
          opaque = true;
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
        opaque = false;
      }
      const result = opaque ? null : children;
      edges.set(p, result);
      return result;
    }
    const named = new Map(tests.map((p) => [p, { kind: 'native', entry: p }]));
    for (const [name, t] of Object.entries(config.commands || {})) named.set(name, t);
    assert(tests.length, 'no tests matched');
    const names = selection.length ? selection : [...named.keys()];
    const broadHash = sha(JSON.stringify(catalog.map((p) => [p, out.get(p).digest])));
    return names.map((name) => {
      const t = named.get(name);
      assert(t && out.has(t.entry), 'unknown suite task ' + name);
      const reached = new Set(),
        todo = [t.entry, ...(t.imports || [])];
      let broad = false;
      while (todo.length) {
        const p = todo.pop();
        if (reached.has(p)) continue;
        reached.add(p);
        assert(out.has(p), 'missing graph input ' + p);
        const next = adjacent(p);
        if (!next) {
          broad = true;
          break;
        }
        for (const dependency of next) todo.push(dependency);
      }
      const files = broad ? catalog : [...reached].sort();
      const signature = broad
        ? broadHash
        : sha(JSON.stringify(files.map((p) => [p, out.get(p).digest])));
      const version = sha(JSON.stringify([name, salt, signature]));
      const isolated = config.isolated?.includes(name) === true;
      return {
        name,
        t,
        root,
        version,
        signature,
        files,
        broad,
        isolated,
        key: config.reuse === true && !isolated ? version : '',
      };
    });
  }
  return {
    snapshot,
    clear() {
      cache.clear();
      parsed.clear();
    },
  };
}
module.exports = { createGraph, sha };

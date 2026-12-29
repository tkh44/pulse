import { expect, test } from 'vitest';
import { resolve } from 'node:path';
import inputs from '../../runtime/inputs.cjs';

const { runtimeInputs, runtimeKey } = inputs;

function checkout(name, value = 'same') {
  const root = resolve(name);
  return {
    root,
    install: root,
    files: ['suite.cjs'],
    trackReads: true,
    key: 'static',
    version: 'static',
    digests: new Map([
      ['suite.cjs', 'code'],
      ['fixture', value],
      ['settings', 'defaults'],
    ]),
  };
}

test('an empty observation differs from a test that has never been traced', () => {
  const tracker = runtimeInputs();
  const job = tracker.plan(checkout('first'));
  const original = job.key;
  tracker.finish(job, { ok: true, observed: [] });
  expect(job.key).not.toBe(original);
  expect(tracker.plan(checkout('second')).key).toBe(job.key);
  tracker.clear();
  expect(tracker.plan(checkout('second')).key).toBe(original);
});

test('learned inputs are relative, unique and independent of read order', () => {
  const tracker = runtimeInputs();
  const job = tracker.plan(checkout('first'));
  const observed = ['settings', 'fixture', 'suite.cjs', 'fixture'].map((file) =>
    resolve(job.root, file)
  );
  tracker.finish(job, { ok: true, observed });
  expect(job.runtimeInputs).toEqual(['fixture', 'settings']);
  expect(job.key).toBe(runtimeKey(checkout('second'), ['fixture', 'settings']));
  expect(tracker.canShare(job, checkout('second', 'changed'))).toBe(false);
  expect(tracker.canShare(job, checkout('third'))).toBe(true);
});

test('two concurrent observations of different branches protect both inputs on the next run', () => {
  const tracker = runtimeInputs();
  const a = tracker.plan(checkout('a'));
  const b = tracker.plan(checkout('b'));
  tracker.finish(a, { ok: true, observed: [resolve(a.root, 'fixture')] });
  tracker.finish(b, { ok: true, observed: [resolve(b.root, 'settings')] });
  const next = tracker.plan(checkout('c'));
  expect(next.runtimeInputs).toEqual(['fixture', 'settings']);
  expect(tracker.unchanged(next, checkout('c', 'changed'))).toBe(false);
});

test('an incomplete observation schedules independent jobs until a clean observation', () => {
  const tracker = runtimeInputs();
  const job = tracker.plan(checkout('a'));
  const result = { ok: true, observed: null };
  tracker.finish(job, result);
  expect(result.usable).toBe(false);
  expect(tracker.canShare(job, checkout('b'))).toBe(false);
  const next = tracker.plan(checkout('b'));
  expect(next.independent).toBe(true);
  tracker.finish(next, { ok: true, observed: [] });
  expect(tracker.plan(checkout('c')).key).toBe(next.key);
});

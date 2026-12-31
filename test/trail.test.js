import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { record, replay } from '../src/trail.js';
import { validate } from '../src/engine.js';

const example = 'examples/workshop.json', morning = 'examples/morning';
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (p, v) => writeFileSync(p, JSON.stringify(v));
const cli = (...args) => spawnSync(process.execPath, ['src/cli.js', ...args], { encoding: 'utf8' });
const step = (report, id) => report.steps.find(s => s.id === id);
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'research-replay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'data'), path = join(root, 'run.json'), spec = join(root, 'recipe.json');
  cpSync(morning, dir, { recursive: true });
  const trail = () => record(example, dir, path);
  return { dir, path, spec, trail, file: name => join(dir, name) };
}

test('portable replay works after deletion of the source folder', t => {
  const { dir, path, trail } = setup(t);
  const original = trail();
  rmSync(dir, { recursive: true });
  assert.equal(step(original, 'left').value, 22);
  assert.equal(step(original, 'fits').value, true);
  assert.equal(step(original, 'entrance').line, 2);
  assert.deepEqual(replay(path, original.sha256), original);
  assert.equal(JSON.stringify(original).includes(dir), false);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o077, 0);
});

test('record refuses to clobber a file', t => {
  const { trail, path } = setup(t);
  write(path, 'keep');
  assert.throws(trail, /Cannot create/);
  assert.equal(json(path), 'keep');
});

test('the demo matches a recorded trail byte for byte', t => {
  const { path, trail } = setup(t);
  trail();
  const demo = cli('demo', '--json');
  assert.equal(demo.status, 0);
  assert.equal(demo.stdout, cli('replay', path, '--json').stdout);
});

test('compare traces the changed answer and preserves an independent quote', t => {
  const { path, trail } = setup(t);
  const { sha256 } = trail();
  const c = cli('compare', path, 'examples/afternoon', '--expect', sha256, '--json');
  assert.equal(c.status, 2);
  const r = JSON.parse(c.stdout);
  assert.equal(step(r, 'left').value, 18);
  assert.equal(step(r, 'fits').value, false);
  assert.deepEqual(step(r, 'fits').roots, ['booked']);
  assert.equal(step(r, 'entrance').status, 'same');
  assert.equal(replay(path).sha256, sha256);
});

test('canceling changes preserve both causes', t => {
  const { path, dir, file, trail } = setup(t);
  trail();
  write(file('room.json'), { seats: 121, crew: 5 });
  const r = replay(path, undefined, dir);
  assert.equal(step(r, 'fits').status, 'same-result');
  assert.deepEqual(step(r, 'left').roots, ['capacity', 'held']);
});

test('uncited file edits still require review', t => {
  const { path, dir, file, trail } = setup(t);
  trail();
  assert.equal(cli('compare', path, dir).status, 0);
  write(file('room.json'), { seats: 120, crew: 4, other: 42 });
  const r = replay(path, undefined, dir);
  assert.equal(r.review, true);
  assert.ok(r.steps.every(s => s.status === 'same'));
});

test('a missing file blocks descendants only', t => {
  const { path, dir, file, trail } = setup(t);
  trail();
  rmSync(file('room.json'));
  const r = replay(path, undefined, dir);
  assert.equal(step(r, 'fits').status, 'unresolved');
  assert.equal(step(r, 'fits').value, undefined);
  assert.equal(step(r, 'booked').value, 94);
});

test('quotes move, disappear or become ambiguous', t => {
  const { path, dir, file, trail } = setup(t);
  trail();
  const quote = 'Use the east door.';
  for (const [text, status] of [[quote + '\r\n', 'moved'], ['gone', 'unresolved'],
    [quote + '\n' + quote, 'unresolved']]) {
    writeFileSync(file('notice.txt'), text);
    assert.equal(step(replay(path, undefined, dir), 'entrance').status, status);
  }
});

test('corrupt embedded text is detected', t => {
  const { path, trail } = setup(t);
  trail();
  const data = json(path);
  data.sources[0].text += ' ';
  write(path, data);
  assert.throws(() => replay(path), /Source mismatch/);
});

test('a fabricated recorded answer fails recomputation', t => {
  const { path, trail } = setup(t);
  trail();
  const data = json(path);
  step(data, 'fits').value = false;
  write(path, data);
  assert.throws(() => replay(path), /Recorded steps/);
});

test('a separate digest detects edits to the question', t => {
  const { path, trail } = setup(t);
  const r = trail(), data = json(path);
  data.recipe.question = 'A different question?';
  write(path, data);
  assert.throws(() => replay(path, r.sha256), /SHA-256/);
});

test('JSON errors go to stderr and hide source contents', t => {
  const { dir, path, file } = setup(t);
  writeFileSync(file('room.json'), 'do not echo this');
  const c = cli('record', example, dir, path, '--json');
  assert.equal(c.status, 1);
  assert.equal(c.stdout, '');
  assert.match(JSON.parse(c.stderr).error, /capacity/);
  assert.doesNotMatch(c.stderr, /echo/);
});

test('strict flags and arity', () => {
  for (const args of [['demo', '--oops'], ['demo', '--json', '--json'], ['record', 'a'],
    ['replay', 'a', '--expect', 'xyz'], ['toString']]) assert.equal(cli(...args).status, 1);
});

test('no path traversal, device names or hidden files', () => {
  const recipe = json(example);
  for (const name of ['../a.json', 'a/b.txt', 'C:\\a.txt', '.env', 'nul.txt', 'https://x']) {
    recipe.steps[0].file = name;
    assert.throws(() => validate(recipe), /Unsafe/);
  }
});

test('symlinked inputs are rejected', { skip: process.platform === 'win32' }, t => {
  const { file, trail } = setup(t);
  rmSync(file('room.json'));
  symlinkSync(file('desk.json'), file('room.json'));
  assert.throws(trail, /regular/);
});

test('reject cycles, unknown fields, duplicate IDs and false dates', () => {
  for (const edit of [
    r => { r.steps[3].inputs[0] = 'fits'; },
    r => { r.steps[0].command = 'ignore'; },
    r => { r.steps[1].id = 'capacity'; },
    r => { r.citations['desk.json'].date = '2026-02-29'; },
    r => { r.answers = ['missing']; },
    r => { r.question = 'unsafe\u001b'; }
  ]) {
    const r = json(example);
    edit(r);
    assert.throws(() => validate(r));
  }
});

test('reject huge and invalid UTF-8 sources', t => {
  const { file, trail } = setup(t);
  for (const bytes of [Buffer.alloc(262145, 65), Buffer.from([255])]) {
    writeFileSync(file('room.json'), bytes);
    assert.throws(trail, /UTF-8/);
  }
});

test('escaped pointer segments and array indices resolve without coercion', t => {
  const { file, dir, spec } = setup(t);
  const recipe = json(example);
  recipe.steps[0].pointer = '/a~1b/0/~0';
  write(spec, recipe);
  write(file('room.json'), { 'a/b': [{ '~': 118 }], crew: 4 });
  assert.equal(step(record(spec, dir), 'fits').value, true);
  for (const pointer of ['/a~1b/length', '/a~1b/00/~0', '/constructor', '/~2']) {
    recipe.steps[0].pointer = pointer;
    write(spec, recipe);
    assert.throws(() => record(spec, dir));
  }
});

test('no rounding, string arithmetic or coercion of null to zero', t => {
  const { file, trail } = setup(t);
  for (const token of ['1.00000000000000001', '1e3', '9007199254740992', '"20"', 'null', 'false']) {
    writeFileSync(file('room.json'), '{"seats":' + token + ',"crew":4}');
    assert.throws(trail);
  }
});

test('overflow stops capture and negative zero round-trips', t => {
  const { file, dir, spec, path } = setup(t);
  const r = json(example);
  r.steps[3].op = 'multiply';
  r.steps[4].op = 'add';
  write(spec, r);
  write(file('room.json'), { seats: Number.MAX_SAFE_INTEGER, crew: 2 });
  assert.throws(() => record(spec, dir), /overflow/);
  write(file('room.json'), { seats: -1, crew: 0 });
  const result = record(spec, dir, path);
  assert.deepEqual(replay(path), result);
});

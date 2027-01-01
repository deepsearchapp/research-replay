import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

// Records steps on one list and compares them with a newer copy of it.
function lists(t, before, after, steps) {
  const { dir, file, path, spec } = setup(t);
  write(file('list.json'), before);
  write(spec, { question: 'How many?', answers: [steps.at(-1).id],
    steps: steps.map(s => s.pointer ? { file: 'list.json', ...s } : s) });
  record(spec, dir, path);
  write(file('list.json'), after);
  return { path, dir, report: replay(path, undefined, dir) };
}
const outages = (...rows) => ({ open: rows.map(([id, people, cause = 'storm']) => ({ id, people, cause })) });

test('a pointer that reads another list entry says where the recorded one went', t => {
  const { path, dir, report } = lists(t, outages(['a', 94], ['b', 7], ['c', 5]), outages(['x', 12], ['a', 98], ['c', 6]), [
    { id: 'first', pointer: '/open/0/people' }, { id: 'cause', pointer: '/open/0/cause' },
    { id: 'second', pointer: '/open/1/people' }, { id: 'third', pointer: '/open/2/people' },
    { id: 'total', op: 'add', inputs: ['first', 'second'] }, { id: 'many', op: 'atLeast', inputs: ['total'], threshold: 50 }]);
  const first = step(report, 'first');
  assert.deepEqual([first.status, first.before, first.value], ['other-entry', 94, 12]);
  assert.deepEqual(first.entry, { by: '/id', is: 'a', pointer: '/open/1/people', value: 98 });
  // The same value can belong to another entry.
  assert.equal(step(report, 'cause').value, 'storm');
  assert.equal(step(report, 'cause').status, 'other-entry');
  assert.deepEqual(step(report, 'second').entry, { by: '/id', is: 'b', pointer: null });
  assert.equal(step(report, 'third').status, 'changed');
  assert.equal(step(report, 'third').entry, undefined);
  assert.deepEqual(step(report, 'many').roots, ['first', 'second']);
  const text = cli('compare', path, dir).stdout;
  assert.match(text, /\(\/id "a"\) is now at \/open\/1\/people with 98\n/);
  assert.match(text, /\(\/id "b"\) is no longer in the list\n/);
  assert.match(text, /3 steps read another list entry/);
});

test('a shorter list still tells where the recorded entry is', t => {
  const { report } = lists(t, outages(['a', 1], ['b', 2]), outages(['b', 3]), [{ id: 'last', pointer: '/open/1/people' }]);
  assert.equal(step(report, 'last').status, 'unresolved');
  assert.equal(step(report, 'last').entry.value, 3);
});

test('positions stay the only guide when nothing else tells the entries apart', t => {
  const people = [{ id: 'p', pointer: '/1/people' }];
  for (const [before, after, why] of [
    [[{ people: 1 }, { people: 2 }], [{ people: 3 }, { people: 4 }], 'no value in common'],
    [[{ rank: 1, people: 5 }, { rank: 2, people: 6 }], [{ rank: 1, people: 8 }, { rank: 2, people: 9 }], 'a position number'],
    [[{ id: 7, people: 5 }, { id: 7, people: 6 }], [{ id: 7, people: 8 }, { id: 7, people: 9 }], 'repeated names'],
    [[{ id: 7, people: 5 }, { id: 8, people: 9 }], [{ id: 8, people: 5 }, { id: 7, people: 9 }], 'fields that disagree']
  ]) assert.equal(step(lists(t, before, after, people).report, 'p').entry, undefined, why);
});

test('follow reads the recorded entry wherever it is', t => {
  const steps = id => [{ id: 'n', pointer: '/open/0/people', follow: '/id' }, { id: 'cause', pointer: '/open/0/cause', follow: '/id' },
    { id: 'double', op: 'add', inputs: ['n', 'n'] }];
  const { path, dir, report } = lists(t, outages(['a', 94], ['b', 7]), outages(['x', 12], ['a', 98]), steps());
  assert.deepEqual([step(report, 'n').status, step(report, 'n').value, step(report, 'n').at], ['changed', 98, '/open/1/people']);
  assert.deepEqual([step(report, 'cause').status, step(report, 'cause').at], ['moved', '/open/1/cause']);
  assert.equal(step(report, 'double').value, 196);
  assert.match(cli('compare', path, dir).stdout, /list\.json#\/open\/1\/people\] changed/);
  for (const [after, error] of [[outages(['x', 94]), /Entry missing: \/id "a"/], [outages(['a', 1], ['a', 2]), /Several entries/],
    [{}, /Entry missing/]]) {
    const n = step(lists(t, outages(['a', 94], ['b', 7]), after, steps()).report, 'n');
    assert.equal(n.status, 'unresolved');
    assert.match(n.error, error);
  }
});

test('entries can be named by a nested field, and lists can sit inside lists', t => {
  const areas = (...rows) => rows.map(([id, ...rooms]) => ({ properties: { id }, rooms: rooms.map(([name, seats]) => ({ name, seats })) }));
  const before = areas([1, ['hall', 10], ['bar', 20]], [2, ['attic', 30]]);
  const after = areas([2, ['attic', 30]], [1, ['bar', 21], ['hall', 10]]);
  const pointer = '/0/rooms/1/seats';
  const { report } = lists(t, before, after, [{ id: 'seen', pointer }, { id: 'followed', pointer, follow: '/properties/id' }]);
  assert.deepEqual(step(report, 'seen').entry, { by: '/properties/id', is: 1, pointer: '/1/rooms/0/seats', value: 21 });
  // The step follows the area. Its room has moved as well, so the report says so.
  assert.equal(step(report, 'followed').at, '/1/rooms/1/seats');
  assert.deepEqual(step(report, 'followed').entry, { by: '/name', is: 'bar', pointer: '/1/rooms/0/seats', value: 21 });
});

test('follow needs a unique value and only works with a pointer', t => {
  const { dir, file, spec } = setup(t);
  write(file('list.json'), outages(['a', 1], ['a', 2]));
  const one = extra => ({ question: 'q', answers: ['n'], steps: [{ id: 'n', file: 'list.json', ...extra }] });
  for (const [extra, error] of [[{ pointer: '/open/0/people', follow: '/id' }, /unique \/id/],
    [{ pointer: '/open/0/people', follow: '/name' }, /unique \/name/], [{ pointer: '/open/0/people', follow: 'id' }, /JSON Pointer/],
    [{ pointer: '/open/0/people', follow: '' }, /JSON Pointer/], [{ quote: 'text', follow: '/id' }, /exactly/]]) {
    write(spec, one(extra));
    assert.throws(() => record(spec, dir), error);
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

test('decimals are read as written and calculated exactly', t => {
  const { dir, file, spec, path } = setup(t);
  const read = id => ({ id, file: 'shop.json', pointer: '/' + id });
  write(spec, { question: 'Is the order large enough?', answers: ['enough'], steps: [read('ticket'), read('people'), read('fee'),
    { id: 'tickets', op: 'multiply', inputs: ['ticket', 'people'] }, { id: 'total', op: 'add', inputs: ['tickets', 'fee'] },
    { id: 'less', op: 'subtract', inputs: ['fee', 'ticket'] }, { id: 'enough', op: 'atLeast', inputs: ['tickets'], threshold: 59.7 }] });
  writeFileSync(file('shop.json'), '{"ticket":19.90,"people":3.0,"fee":0.15}');
  const original = record(spec, dir, path);
  // Plain JavaScript gives 59.699999999999996 for the tickets, which is not enough.
  assert.deepEqual(original.steps.map(s => s.value), [19.9, 3, 0.15, 59.7, 59.85, -19.75, true]);
  assert.deepEqual(replay(path), original);
  assert.match(cli('replay', path).stdout, /enough = true {2}\[atLeast\(tickets, 59\.7\)\]/);
  writeFileSync(file('shop.json'), '{"ticket":19.9,"people":2.5,"fee":0.150}');
  const newer = replay(path, undefined, dir);
  assert.deepEqual(['ticket', 'people', 'fee', 'total'].map(id => step(newer, id).status), ['same', 'changed', 'same', 'changed']);
  assert.equal(step(newer, 'total').value, 49.9);
});

test('a number is kept exactly or refused', t => {
  const { dir, file, spec } = setup(t);
  const steps = [{ id: 'n', file: 'list.json', pointer: '/0' }, { id: 'square', op: 'multiply', inputs: ['n', 'n'] }];
  const ask = (token, answer = 'n') => {
    write(spec, { question: 'q', answers: [answer], steps: answer === 'n' ? steps.slice(0, 1) : steps });
    writeFileSync(file('list.json'), '[' + token + ']');
    return step(record(spec, dir), answer).value;
  };
  for (const [token, value] of [['-0.50', -0.5], ['100.0', 100], ['-0.0', 0], ['0.000001', 0.000001], ['1234567890.12345', 1234567890.12345],
    ['0.30000000000000004', 0.30000000000000004], ['9007199254740991.0', Number.MAX_SAFE_INTEGER]]) assert.equal(ask(token), value, token);
  for (const token of ['0.12345678901234567', '12345678901234.5678', '9007199254740992.0', '0.0000001', '1.5e0', '0.' + '0'.repeat(200000) + '1'])
    assert.throws(() => ask(token), /unsupported number/, token.slice(0, 30));
  assert.equal(ask('1.1', 'square'), 1.21);
  assert.throws(() => ask('1.23456789012345', 'square'), /square: Arithmetic overflow/);
  for (const threshold of ['19.99', 1e21, NaN])
    assert.throws(() => validate({ question: 'q', answers: ['n'], steps: [steps[0], { id: 'many', op: 'atLeast', inputs: ['n'], threshold }] }), /threshold/);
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

test('a mistake in the recipe or a source is named', t => {
  const { dir, file, spec, path } = setup(t);
  const desk = readFileSync(file('desk.json'));
  const source = (bytes, message) => [() => bytes ? writeFileSync(file('desk.json'), bytes) : rmSync(file('desk.json')), message];
  const mistakes = [
    source(undefined, /^booked: Cannot read desk\.json: not found$/),
    source(Buffer.from('\ufeff' + desk, 'utf16le'), /^booked: Cannot read desk\.json: not UTF-8 text/),
    source(Buffer.alloc(262145, 65), /^booked: Cannot read desk\.json: more than 256 KiB/),
    source('{"saturday": {"confirmed": 94,}}', /^booked: desk\.json has invalid .* \(line 1 column 31\)$/),
    [r => { r.steps[2].pointer = '/saturday/confirmd'; }, /^booked: Nothing at \/saturday\/confirmd/],
    [r => { r.steps[6].quote = 'the east door'; }, /^entrance: Quote the whole line 2$/],
    [r => { r.steps[2].note = ''; }, /fields in booked: id, file, pointer$/],
    [r => { r.steps[3].op = 'sum'; }, /^Use add, .* in public$/],
    [r => { r.steps[3].inputs = ['capacity', 'hold']; }, /^public needs the IDs of two earlier steps/],
    [r => JSON.stringify(r).replace('"threshold":20', '"threshold":2e1'), /recipe\.json: 2e1 has an exponent/],
    [r => JSON.stringify(r).replace('"inputs"', '\x1b[2J\n'), /^[^\p{Cc}]*recipe\.json: [^\p{Cc}]*$/u]
  ];
  for (const [change, message] of mistakes) {
    const recipe = json(example), text = change(recipe);
    writeFileSync(spec, typeof text === 'string' ? text : JSON.stringify(recipe));
    assert.throws(() => record(spec, dir, path), { message });
    writeFileSync(file('desk.json'), desk);
  }
});

test('a byte order mark does not get in the way of JSON, quotes or the recipe', t => {
  const { dir, file, spec, path } = setup(t);
  writeFileSync(file('desk.json'), '\ufeff' + readFileSync(file('desk.json'), 'utf8'));
  writeFileSync(file('notice.txt'), '\ufeffUse the east door.');
  writeFileSync(spec, '\ufeff' + readFileSync(example, 'utf8'));
  const report = record(spec, dir, path);
  assert.equal(step(report, 'fits').value, true);
  assert.equal(step(report, 'entrance').line, 1);
  assert.equal(report.sources[1].sha256, createHash('sha256').update(readFileSync(file('desk.json'))).digest('hex'));
  assert.deepEqual(replay(path), report);
});

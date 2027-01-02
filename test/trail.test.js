import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { recipe, record, replay } from '../src/trail.js';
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

test('steps calculate with plain numbers and choose between two values', t => {
  const { dir, file, spec, path } = setup(t);
  const ask = (...steps) => write(spec, { question: 'What do 4 boxes cost?', answers: [steps.at(-1).id],
    steps: [...['price', 'flat', 'freeFrom'].map(id => ({ id, file: 'shop.json', pointer: '/' + id })), ...steps] });
  ask({ id: 'goods', op: 'multiply', inputs: ['price', 4] }, { id: 'free', op: 'atLeast', inputs: ['goods', 'freeFrom'] },
    { id: 'shipping', op: 'choose', inputs: ['free', 0, 'flat'] }, { id: 'total', op: 'add', inputs: ['goods', 'shipping'] });
  write(file('shop.json'), { price: 13.9, flat: 6.9, freeFrom: 60 });
  const original = record(spec, dir, path);
  assert.equal(step(original, 'total').value, 62.5);
  assert.deepEqual(replay(path), original);
  write(file('shop.json'), { price: 15.9, flat: 6.9, freeFrom: 60 });
  assert.match(cli('compare', path, dir).stdout, /shipping = 6\.9 → 0 {2}\[choose\(free, 0, flat\)\] changed via price\n.* = 62\.5 → 63\.6 /);
  for (const [extra, error] of [
    [{ op: 'add', inputs: [4, 5] }, /two earlier steps, or one of them and a number as inputs/],
    [{ op: 'multiply', inputs: ['price', '4'] }, /two earlier steps/],
    [{ op: 'atLeast', inputs: ['price'] }, /two earlier steps/],
    [{ op: 'atLeast', inputs: ['price', 10], threshold: 10 }, /the ID of one earlier step as inputs/],
    [{ op: 'choose', inputs: [1, 'price', 2] }, /an earlier true or false, then a value for each/],
    [{ op: 'choose', inputs: ['price', 1, 2] }, /^x: The first input of choose must be true or false$/]
  ]) {
    ask({ id: 'x', ...extra });
    assert.throws(() => record(spec, dir), { message: error });
  }
});

test('divide rounds to the decimals that the recipe names', t => {
  const { dir, file, spec, path } = setup(t);
  const people = (before, now) => write(file('people.json'), { before, now });
  const ask = (...steps) => write(spec, { question: 'How much did the population grow?', answers: [steps.at(-1).id],
    steps: [...['before', 'now'].map(id => ({ id, file: 'people.json', pointer: '/' + id })), ...steps] });
  ask({ id: 'growth', op: 'subtract', inputs: ['now', 'before'] }, { id: 'hundredfold', op: 'multiply', inputs: ['growth', 100] },
    { id: 'percent', op: 'divide', inputs: ['hundredfold', 'before'], decimals: 2 });
  people(323024, 389444);
  const original = record(spec, dir, path);
  assert.equal(step(original, 'percent').value, 20.56);
  assert.deepEqual(replay(path), original);
  assert.deepEqual(recipe(path), json(spec));
  people(329100, 389444);
  assert.match(cli('compare', path, dir).stdout,
    /\* percent = 20\.56 → 18\.34 {2}\[divide\(hundredfold, before\) rounded to 2 decimals\] changed via before\n/);
  people(0, 389444);
  assert.match(cli('compare', path, dir).stdout, /\* percent = 20\.56 → \? Cannot divide by zero /);
  for (const [before, now, decimals, value] of [
    [2, 5, 0, 3], [2, -5, 0, -3], [-2, 5, 0, -3], [-2, -5, 0, 3], [3, 1, 4, 0.3333], [3, 2, 4, 0.6667], [4, 1, 10, 0.25],
    [1, 1.005, 2, 1.01], [1.005, 1, 2, 1], [0.3, 0.1, 10, 0.3333333333], [1000, -1, 2, 0], [7, 0, 2, 0]
  ]) {
    people(before, now);
    ask({ id: 'x', op: 'divide', inputs: ['now', 'before'], decimals });
    assert.equal(step(record(spec, dir), 'x').value, value, [now, before, decimals].join(' '));
  }
  people(7, 9007199254740991);
  for (const [extra, error] of [
    [{ inputs: ['now', 'before'] }, /^Expected exactly these fields in x: id, op, inputs, decimals$/],
    [{ op: 'multiply', inputs: ['now', 'before'], decimals: 2 }, /^Expected exactly these fields in x: id, op, inputs$/],
    ...[1.5, -1, 11, '2'].map(decimals => [{ inputs: ['now', 'before'], decimals }, /^Expected a whole number from 0 to 10 as decimals in x$/]),
    [{ inputs: [1, 3], decimals: 2 }, /two earlier steps, or one of them and a number as inputs/],
    [{ inputs: ['now', 0], decimals: 2 }, /^x: Cannot divide by zero$/],
    [{ inputs: ['now', 'before'], decimals: 10 }, /^x: Arithmetic overflow: too many digits$/]
  ]) {
    ask({ id: 'x', op: 'divide', ...extra });
    assert.throws(() => record(spec, dir), { message: error });
  }
});

test('a trail records the same procedure for newer files', t => {
  const { dir, file, spec, path } = setup(t), next = path + '.next', date = '2026-06-01';
  const citation = { origin: 'Fictional outage map', date: '2026-05-01' };
  write(spec, { question: 'How many people are affected?', citations: { 'list.json': citation, 'notice.txt': citation }, answers: ['one', 'newest'],
    steps: [{ id: 'one', file: 'list.json', pointer: '/open/0/people', follow: '/id' },
      { id: 'newest', file: 'list.json', pointer: '/open/0/people' }, { id: 'entrance', file: 'notice.txt', quote: 'Use the east door.' }] });
  write(file('list.json'), outages(['a', 94], ['b', 7]));
  const { sha256 } = record(spec, dir, path);
  assert.throws(() => record(spec, dir, next, { date }), /only to record from a trail/);
  // Nothing has changed yet, so the capture dates stay.
  assert.deepEqual(record(path, dir).sources, replay(path).sources);

  write(file('list.json'), outages(['x', 12], ['b', 8], ['a', 98]));
  assert.throws(() => record(path, dir, next), /--date/);
  assert.equal(cli('record', path, dir, next, '--date', '2026-06-31').status, 1);
  assert.throws(() => record(path, dir, next, { date, expected: '0'.repeat(64) }), /SHA-256/);
  const made = cli('record', path, dir, next, '--date', date, '--expect', sha256, '--json');
  assert.equal(made.status, 0, made.stderr);
  const report = JSON.parse(made.stdout);
  assert.deepEqual(['one', 'newest'].map(id => step(report, id).value), [98, 12]);
  assert.deepEqual(report.sources.map(s => s.citation.date), [date, '2026-05-01']);
  assert.deepEqual(replay(next), report);

  write(file('list.json'), outages(['a', 99], ['x', 13]));
  assert.deepEqual(['one', 'newest'].map(id => step(replay(next, undefined, dir), id).value), [99, 99]);
  write(file('list.json'), outages(['x', 13]));
  assert.throws(() => record(next, dir, next + '.2', { date }), /^Error: one: Entry missing: \/id "a"$/);
  assert.equal(existsSync(next + '.2'), false);
});

test('a trail gives its recipe back, so that the procedure can change', t => {
  const { dir, file, spec, path } = setup(t), next = path + '.next', date = '2026-06-01';
  const original = { question: 'What do 40 boxes cost?', citations: { 'shop.json': { origin: 'Fictional price list', date: '2026-05-01' } },
    steps: [{ id: 'price', file: 'shop.json', pointer: '/items/1/price', follow: '/id' }, { id: 'goods', op: 'multiply', inputs: ['price', 40] }],
    answers: ['goods'] };
  const shop = (...items) => write(file('shop.json'), { items: items.map(([id, price, minimum]) => ({ id, price, minimum })) });
  write(spec, original);
  shop(['a', 1], ['b', 2.09]);
  const { sha256 } = record(spec, dir, path);
  assert.deepEqual(recipe(path), original);
  assert.deepEqual(recipe(path, dir), original);

  // The entry has another place in the new list, which also has a minimum order now.
  shop(['b', 2.19, 50], ['a', 1]);
  assert.throws(() => recipe(path, dir), /--date/);
  assert.throws(() => recipe(path, undefined, { date }), /--date only with a source directory/);
  const printed = cli('recipe', path, dir, '--date', date, '--expect', sha256);
  assert.equal(printed.status, 0, printed.stderr);
  const changed = JSON.parse(printed.stdout);
  assert.equal(changed.steps[0].pointer, '/items/0/price');
  assert.equal(changed.citations['shop.json'].date, date);
  changed.steps.splice(1, 1, { id: 'minimum', file: 'shop.json', pointer: '/items/0/minimum', follow: '/id' },
    { id: 'enough', op: 'atLeast', inputs: [40, 'minimum'] }, { id: 'boxes', op: 'choose', inputs: ['enough', 40, 'minimum'] },
    { id: 'goods', op: 'multiply', inputs: ['price', 'boxes'] });
  write(spec, changed);
  assert.equal(step(record(spec, dir, next), 'goods').value, 109.5);

  shop(['a', 1]);
  assert.equal(cli('recipe', path, dir, '--date', date).stderr, 'Error: price: Entry missing: /id "b"\n');
  assert.equal(cli('recipe', path, '--expect', '0'.repeat(64)).status, 1);
  assert.deepEqual(JSON.parse(cli('recipe', path, '--json').stdout), original);
});

test('compare lists everything that changed in a JSON file', t => {
  const changes = (before, after) => lists(t, { n: 1, is: before }, { n: 1, is: after }, [{ id: 'n', pointer: '/n' }]).report.sources[0].changes;
  const entry = is => ({ entry: { by: '/id', is } });
  const a = { id: 'a', seats: 1 }, b = { id: 'b', seats: 1 }, c = { id: 'c', seats: 1 };
  for (const [before, after, expected, why] of [
    [{ open: true, old: null }, { open: 'yes', more: [1] }, [{ kind: 'changed', pointer: '/is/open', before: true, value: 'yes' },
      { kind: 'removed', pointer: '/is/old', before: null }, { kind: 'added', pointer: '/is/more', value: [1] }], 'fields'],
    [[a, b], [c, { ...b, seats: 2 }], [{ kind: 'removed', pointer: '/is/0', before: a, ...entry('a') },
      { kind: 'changed', pointer: '/is/1/seats', before: 1, value: 2, ...entry('b') }, { kind: 'added', pointer: '/is/0', value: c, ...entry('c') }], 'entries with a name'],
    [[a, b], [c], [{ kind: 'removed', pointer: '/is/0', before: a, ...entry('a') }, { kind: 'removed', pointer: '/is/1', before: b, ...entry('b') },
      { kind: 'added', pointer: '/is/0', value: c, ...entry('c') }], 'other entries only'],
    [[a], [b], [{ kind: 'changed', pointer: '/is/0/id', before: 'a', value: 'b' }], 'a single entry with another name'],
    [[a, b, c], [c, a], [{ kind: 'reordered', pointer: '/is' }, { kind: 'removed', pointer: '/is/1', before: b, ...entry('b') }], 'another order'],
    [['x', 'y', 'x'], ['w', 'x', 'y', 'x'], [{ kind: 'added', pointer: '/is/0', value: 'w' }], 'a plain list with a new entry'],
    [[10, 20, 30], [10, 25, 30], [{ kind: 'changed', pointer: '/is/1', before: 20, value: 25 }], 'a plain list with another value'],
    [[12.5, 48.1], [48.1, 12.5], [{ kind: 'reordered', pointer: '/is' }], 'swapped numbers'],
    [[{ x: 1, y: [2] }, { x: 1 }], [{ x: 1 }, { y: [2], x: 1 }, { x: 1 }], [{ kind: 'reordered', pointer: '/is' }, { kind: 'added', pointer: '/is/2', value: { x: 1 } }], 'equal entries'],
    [{ a: 1, b: 2 }, { b: 2, a: 1 }, [], 'another order of fields']
  ]) assert.deepEqual(changes(before, after), expected, why);
  const text = 'word '.repeat(100);
  const [{ before, value }] = changes(text + 'old' + text, text + 'new' + text);
  assert.deepEqual([before.slice(0, 1), before.slice(41, 44), value.slice(41, 44), value.length], ['…', 'old', 'new', 202]);
  assert.deepEqual(changes([a], [a, { ...b, text }]), [{ kind: 'added', pointer: '/is/1', ...entry('b') }]);
});

test('compare lists the changed lines of other files and of broken JSON', t => {
  const { dir, file, path, trail } = setup(t);
  const changes = (name, text) => (writeFileSync(file(name), text), replay(path, undefined, dir).sources.find(s => s.file === name).changes);
  writeFileSync(file('notice.txt'), 'Bring\nUse the east door.\n\nBring\n');
  trail();
  assert.deepEqual(changes('notice.txt', '\ufeffBring\r\n\r\n\r\nUse the east door.\r\nBring'), []);
  assert.deepEqual(changes('notice.txt', 'Bring\nUse the east door.'), [{ kind: 'removed', line: 4, before: 'Bring' }]);
  assert.deepEqual(changes('notice.txt', 'Bring\n\nUse the west door.\nBring\nThanks'),
    [{ kind: 'changed', line: 3, before: 'Use the east door.', value: 'Use the west door.' }, { kind: 'added', line: 5, value: 'Thanks' }]);
  writeFileSync(file('notice.txt'), 'Use the east door.');
  assert.deepEqual(changes('room.json', '{"seats": 120, "crew": }').map(c => [c.kind, c.line]).at(0), ['changed', 1]);
  assert.match(step(replay(path, undefined, dir), 'held').error, /invalid/);
});

test('the changes are readable, limited and safe to print', t => {
  const rows = Array.from({ length: 60 }, (_, i) => ['a' + i, i]);
  const { path, dir, report } = lists(t, outages(...rows), outages(...rows.map(([id, people]) => [id, people + 1, '\x1b[2J\x9b2J'])),
    [{ id: 'n', pointer: '/open/0/people' }]);
  assert.equal(report.sources[0].changes.length, 50);
  assert.equal(report.sources[0].moreChanges, 70);
  const { stdout } = cli('compare', path, dir);
  assert.match(stdout, /^Changed list\.json\n {4}~ \/open\/0\/people \(\/id "a0"\) {2}0 → 1\n/m);
  assert.match(stdout, /\n {4}… and 70 more\n\n\* n = 0 → 1 /);
  assert.doesNotMatch(stdout, /[^\P{Cc}\n]/u);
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

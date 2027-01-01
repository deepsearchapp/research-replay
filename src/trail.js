import { openSync, readSync, closeSync, constants, fstatSync, lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { check, compare, differences, evaluate, number, shape, unmarked, validate } from './engine.js';

const FILE = 256 * 1024, TRAIL = 8 * 1024 * 1024, MOST = 50, ENCODING = 'not UTF-8 text. Save it again as UTF-8.';
const hash = text => createHash('sha256').update(text).digest('hex');

function read(path, limit, name = path) {
  let fd;
  try {
    check(lstatSync(path).isFile(), 'not a regular file');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    check(stat.isFile(), 'not a regular file');
    check(stat.size <= limit, 'more than ' + limit / 1024 + ' KiB of UTF-8 text');
    const buf = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buf.length) {
      const n = readSync(fd, buf, size, buf.length - size);
      if (!n) break;
      size += n;
    }
    check(size === stat.size, 'changed while it was read');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, size));
    check(!text.includes('\0'), ENCODING);
    return text;
  } catch (e) {
    const reason = { ENOENT: 'not found', ERR_ENCODING_INVALID_ENCODED_DATA: ENCODING }[e.code] ?? e.message;
    throw new Error('Cannot read ' + name + ': ' + reason);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A trail contains the sources. Its errors don't show what is in them.
function parse(text, name, secret) {
  try {
    return JSON.parse(unmarked(text), (k, v, ctx) => {
      const value = typeof v === 'number' ? number(ctx.source) : v;
      if (value === undefined) throw new Error(ctx.source.slice(0, 40) + ' has an exponent or too many digits');
      return value;
    });
  } catch (e) {
    const reason = secret ? 'not a valid trail' : e.message.replace(/[\p{C}\p{Z}]+/gu, ' ');
    throw new Error('Cannot read ' + name + ': ' + reason);
  }
}

function load(names, dir) {
  try {
    check(lstatSync(dir).isDirectory(), '');
  } catch {
    throw new Error('Choose a local source directory without a symlink');
  }
  return names.map(file => {
    try {
      const text = read(join(dir, file), FILE, file);
      return { file, sha256: hash(text), text };
    } catch (e) {
      return { file, error: e.message };
    }
  });
}

function run(recipe, ...copies) {
  return evaluate(recipe, ...copies.map(sources => new Map(sources.map(s => [s.file, s]))));
}

function complete(steps) {
  const bad = steps.find(s => s.error);
  if (bad) throw new Error(bad.id + ': ' + bad.error);
}

// The first changes in a file. None means that the same content is written differently.
function changes(source, next) {
  const all = differences(source, next);
  return { changes: all.slice(0, MOST), ...(all.length > MOST && { moreChanges: all.length - MOST }) };
}

function report(data, digest, current) {
  const { recipe, sources, steps } = data;
  const inputs = sources.map((source, i) => {
    const { file, sha256 } = source, known = { file, sha256, citation: recipe.citations?.[file] };
    if (!current) return known;
    const next = current[i], changed = sha256 !== next.sha256;
    return { ...known, current: next.sha256, error: next.error, changed, ...(changed && !next.error && changes(source, next)) };
  });
  const results = current ? compare(steps, run(recipe, current, sources)) : steps;
  return {
    version: 1, question: recipe.question, sha256: digest,
    sources: inputs, steps: results, answers: recipe.answers,
    review: inputs.some(s => s.changed)
  };
}

// The recipe of a trail for newer files. A step that follows an entry now points to where the entry is.
function renew({ recipe, sources: recorded }, sources, date) {
  const steps = run(recipe, sources, recorded);
  complete(steps);
  const next = { ...recipe, steps: recipe.steps.map((s, i) => ({ ...s, ...(steps[i].at && { pointer: steps[i].at }) })) };
  const edited = recorded.filter((s, i) => s.sha256 !== sources[i].sha256).map(s => s.file);
  if (recipe.citations && edited.length) {
    check(date, 'Add --date YYYY-MM-DD, the day you saved the changed files');
    const dated = Object.entries(recipe.citations).map(([file, c]) => [file, edited.includes(file) ? { ...c, date } : c]);
    next.citations = Object.fromEntries(dated);
  }
  validate(next);
  return next;
}

// Starts with a recipe, or with a trail to record the same procedure for newer files.
export function record(path, dir, output, { expected, date } = {}) {
  const text = read(path, TRAIL), trail = /^\s*\{\s*"version"/.test(text);
  check(trail || (expected ?? date) === undefined, 'Use --expect and --date only to record from a trail');
  check(trail || Buffer.byteLength(text) <= FILE, 'Cannot read ' + path + ': more than 256 KiB of UTF-8 text');
  const old = trail && open(text, path, expected).data;
  let recipe = old ? old.recipe : parse(text, path);
  const sources = load(validate(recipe), dir);
  if (old) recipe = renew(old, sources, date);
  const steps = run(recipe, sources);
  complete(steps);
  const data = { version: 1, recipe, sources, steps };
  const bytes = JSON.stringify(data, null, 2) + '\n';
  check(Buffer.byteLength(bytes) <= TRAIL, 'Trail exceeds 8 MiB');
  if (output !== undefined) {
    try {
      writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
    } catch {
      throw new Error('Cannot create trail. Choose a new writable filename.');
    }
  }
  return report(data, hash(bytes));
}

// The recipe of a trail, to change the procedure. With a folder, it fits the files in there.
export function recipe(path, dir, { expected, date } = {}) {
  check(dir !== undefined || date === undefined, 'Use --date only with a source directory');
  const { data, names } = open(read(path, TRAIL), path, expected);
  return dir === undefined ? data.recipe : renew(data, load(names, dir), date);
}

function open(bytes, path, expected) {
  const digest = hash(bytes);
  if (expected !== undefined) check(digest === expected, 'Trail SHA-256 differs from expected value');
  const data = parse(bytes, path, true);
  shape(data, ['version', 'recipe', 'sources', 'steps']);
  check(data.version === 1, 'Unsupported trail version');
  const names = validate(data.recipe);
  check(Array.isArray(data.sources) && data.sources.length === names.length, 'Source list mismatch');
  data.sources.forEach((s, i) => {
    shape(s, ['file', 'sha256', 'text']);
    check(s.file === names[i] && typeof s.text === 'string' && s.text.isWellFormed() &&
      !s.text.includes('\0') && Buffer.byteLength(s.text) <= FILE && hash(s.text) === s.sha256,
    'Source mismatch for ' + names[i]);
  });
  const steps = run(data.recipe, data.sources);
  complete(steps);
  check(isDeepStrictEqual(data.steps, steps), 'Recorded steps differ from replay');
  return { data, digest, names };
}

export function replay(path, expected, dir) {
  const { data, digest, names } = open(read(path, TRAIL), path, expected);
  return report(data, digest, dir === undefined ? undefined : load(names, dir));
}

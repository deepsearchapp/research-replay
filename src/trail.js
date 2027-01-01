import { openSync, readSync, closeSync, constants, fstatSync, lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { check, compare, evaluate, number, shape, validate } from './engine.js';

const FILE = 256 * 1024, TRAIL = 8 * 1024 * 1024;
const hash = text => createHash('sha256').update(text).digest('hex');

function read(path, limit) {
  let fd;
  try {
    if (!lstatSync(path).isFile()) throw Error();
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error();
    const buf = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buf.length) {
      const n = readSync(fd, buf, size, buf.length - size);
      if (!n) break;
      size += n;
    }
    if (size !== stat.size) throw Error();
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, size));
    if (text.includes('\0')) throw Error();
    return text;
  } catch {
    throw new Error('Expected a readable regular UTF-8 file up to ' + limit + ' bytes');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parse(text) {
  try {
    return JSON.parse(text, (k, v, ctx) => {
      const value = typeof v === 'number' ? number(ctx.source) : v;
      if (value === undefined) throw Error();
      return value;
    });
  } catch {
    throw new Error('Expected valid JSON with exact numbers and no exponents');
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
      const text = read(join(dir, file), FILE);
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

function report(data, digest, current) {
  const { recipe, sources, steps } = data;
  const inputs = sources.map(({ file, sha256 }, i) => {
    const source = { file, sha256, citation: recipe.citations?.[file] };
    if (!current) return source;
    const next = current[i];
    return { ...source, current: next.sha256, error: next.error, changed: sha256 !== next.sha256 };
  });
  const results = current ? compare(steps, run(recipe, current, sources)) : steps;
  return {
    version: 1, question: recipe.question, sha256: digest,
    sources: inputs, steps: results, answers: recipe.answers,
    review: inputs.some(s => s.changed)
  };
}

export function record(recipePath, dir, output) {
  const recipe = parse(read(recipePath, FILE));
  const sources = load(validate(recipe), dir);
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

export function replay(path, expected, dir) {
  const bytes = read(path, TRAIL);
  const digest = hash(bytes);
  if (expected !== undefined) check(digest === expected, 'Trail SHA-256 differs from expected value');
  const data = parse(bytes);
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
  return report(data, digest, dir === undefined ? undefined : load(names, dir));
}

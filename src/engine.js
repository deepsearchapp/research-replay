// A recipe is a topological ordering. Only references to earlier steps are legal.
export function check(ok, message) {
  if (!ok) throw new Error(message);
}

export function shape(obj, keys) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k)),
    'Expected exactly these fields: ' + keys.join(', '));
}

const label = s => typeof s === 'string' && s.isWellFormed() && s.trim() && s.length <= 1024 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);

export function validate(recipe) {
  const cited = recipe && Object.hasOwn(recipe, 'citations');
  shape(recipe, ['question', 'steps', 'answers', ...(cited ? ['citations'] : [])]);
  const { question, steps, answers } = recipe;
  check(label(question), 'Expected a one-line question');
  check(Array.isArray(steps) && steps.length && steps.length <= 128, 'Expected 1–128 steps');
  const ids = new Set(), files = new Set();
  for (const s of steps) {
    check(typeof s?.id === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(s.id)
      && !ids.has(s.id), 'Invalid or duplicate step ID');
    if (Object.hasOwn(s, 'file')) {
      const pointer = Object.hasOwn(s, 'pointer');
      shape(s, ['id', 'file', pointer ? 'pointer' : 'quote']);
      check(typeof s.file === 'string' && /^[a-z0-9][a-z0-9_-]{0,80}\.(json|txt|md)$/.test(s.file)
        && !/^(con|prn|aux|nul|com\d|lpt\d)\./.test(s.file), 'Unsafe source name for ' + s.id);
      files.add(s.file);
      if (pointer) {
        check(typeof s.pointer === 'string' && (s.pointer === '' ||
          (label(s.pointer) && s.pointer.startsWith('/') && !/~(?![01])/.test(s.pointer))),
        'Invalid JSON Pointer for ' + s.id);
      } else check(label(s.quote), 'Expected a single line to quote');
    } else {
      const compare = s.op === 'atLeast';
      shape(s, compare ? ['id', 'op', 'inputs', 'threshold'] : ['id', 'op', 'inputs']);
      check(['add', 'subtract', 'multiply', 'atLeast'].includes(s.op), 'Unknown operation');
      if (compare) check(Number.isSafeInteger(s.threshold), 'Expected an integer threshold');
      check(Array.isArray(s.inputs) && s.inputs.length === (compare ? 1 : 2)
        && s.inputs.every(x => ids.has(x)), 'Check prior inputs for ' + s.id);
    }
    ids.add(s.id);
  }
  check(files.size <= 16, 'At most 16 source files');
  check(Array.isArray(answers) && answers.length && new Set(answers).size === answers.length
    && answers.every(x => ids.has(x)), 'Expected unique answer IDs from the recipe');
  if (cited) {
    shape(recipe.citations, [...files]);
    for (const file of files) {
      const { origin, date } = recipe.citations[file] ?? {};
      shape(recipe.citations[file], ['origin', 'date']);
      check(label(origin), 'Expected a short source description');
      check(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date),
      'Use a real YYYY-MM-DD capture date');
    }
  }
  return [...files];
}

function extract(step, text, cache) {
  if ('quote' in step) {
    const lines = text.split(/\r\n?|\n/);
    const index = lines.indexOf(step.quote);
    check(index >= 0, 'Quote missing');
    check(index === lines.lastIndexOf(step.quote), 'Quote appears on several lines');
    return { value: step.quote, line: index + 1 };
  }
  if (!cache.has(step.file)) {
    try {
      cache.set(step.file, JSON.parse(text, (key, v, context) => {
        // Reject rounded fractional or oversized inputs when selected.
        if (typeof v === 'number' && (!Number.isSafeInteger(v) || !/^-?\d+$/.test(context.source))) {
          return undefined;
        }
        return v === 0 ? 0 : v;
      }));
    } catch {
      throw new Error('Invalid or too deeply nested JSON');
    }
  }
  let value = cache.get(step.file);
  for (const part of step.pointer.split('/').slice(1)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    check(value !== null && typeof value === 'object' && Object.hasOwn(value, key) &&
      (!Array.isArray(value) || /^(0|[1-9]\d*)$/.test(key)), 'Missing path or unsupported number');
    value = value[key];
  }
  check(Number.isSafeInteger(value) || typeof value === 'boolean' || label(value),
    'Select a safe integer, boolean or short one-line string');
  return { value: value === 0 ? 0 : value };
}

function calculate(step, rows) {
  const args = step.inputs.map(x => rows.get(x).value);
  check(args.every(Number.isSafeInteger), 'Arithmetic requires safe integers');
  const [a, b] = args;
  if (step.op === 'atLeast') return { value: a >= step.threshold };
  const value = step.op === 'add' ? a + b : step.op === 'subtract' ? a - b : a * b;
  check(Number.isSafeInteger(value), 'Integer overflow');
  return { value: value === 0 ? 0 : value };
}

export function evaluate(recipe, sources) {
  const rows = new Map(), cache = new Map();
  for (const step of recipe.steps) {
    const blocked = step.inputs?.filter(id => rows.get(id).error);
    let result;
    try {
      check(!blocked?.length, 'Blocked by ' + blocked?.join(', '));
      if (step.file) {
        const src = sources.get(step.file);
        check(!src.error, src.error);
        result = extract(step, src.text, cache);
      } else result = calculate(step, rows);
    } catch (e) {
      result = { error: e.message };
    }
    rows.set(step.id, { ...step, ...result });
  }
  return [...rows.values()];
}

// Changes to evidence can cancel out. Keep the input trail even in that case.
export function compare(original, current) {
  const causes = new Map();
  return current.map((row, i) => {
    const old = original[i];
    const changed = row.value !== old.value;
    const roots = row.file ? (changed ? [row.id] : []) :
      [...new Set(row.inputs.flatMap(id => causes.get(id)))];
    causes.set(row.id, roots);
    const status = row.error ? 'unresolved' : changed ? 'changed' : roots.length ? 'same-result' :
      row.line !== old.line ? 'moved' : 'same';
    return { ...row, before: old.value, beforeLine: old.line, status, roots };
  });
}

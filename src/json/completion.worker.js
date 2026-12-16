let source;

function resolve(path) {
  let value = source;
  for (const key of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

function match(key, query, lowerQuery) {
  if (!query) return { rank: 0, ranges: [] };
  const lowerKey = key.toLowerCase();
  const start = lowerKey.indexOf(lowerQuery);
  if (start >= 0) {
    const rank = key === query ? 0 : lowerKey === lowerQuery ? 1 : start === 0 ? 2 : 3;
    return { rank, ranges: [start, Math.min(key.length, start + query.length)] };
  }

  const ranges = [];
  let offset = 0;
  for (const character of lowerQuery) {
    const index = lowerKey.indexOf(character, offset);
    if (index < 0) return null;
    offset = index + character.length;
    ranges.push(index, Math.min(key.length, offset));
  }
  return { rank: 4, ranges };
}

function describe(value) {
  if (Array.isArray(value)) return '数组';
  if (value === null) return 'null';
  const types = { object: '对象', string: '字符串', number: '数字', boolean: '布尔值' };
  return types[typeof value] ?? '';
}

function suggestions(path, query) {
  const value = resolve(path);
  if (value === null || typeof value !== 'object') return [];

  const buckets = [[], [], [], [], []];
  const lowerQuery = query.toLowerCase();
  const keys = Array.isArray(value) ? ['length'] : Object.keys(value);
  for (const key of keys) {
    const hit = match(key, query, lowerQuery);
    if (!hit) continue;
    buckets[hit.rank].push({ key, detail: describe(value[key]), ranges: hit.ranges });
  }
  return buckets.flat();
}

self.addEventListener('message', ({ data }) => {
  if (data.type === 'source') {
    try {
      source = JSON.parse(data.text);
    } catch {
      source = undefined;
    }
    return;
  }
  self.postMessage({ id: data.id, options: suggestions(data.path, data.query) });
});

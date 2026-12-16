import { parser } from '@lezer/json';

const maxInput = 1_000_000;
const maxLines = 30_000;
const maxDistance = 1_400;
const maxJsonRows = 30_000;

function lineEdits(left, right) {
  // Myers shortest edit path. Keep a bounded trace so highly dissimilar files
  // cannot exhaust memory while the worker searches for an exact alignment.
  const trace = [];
  for (let distance = 0; distance <= Math.min(left.length + right.length, maxDistance); distance += 1) {
    const previous = trace.at(-1);
    const frontier = new Int32Array(distance + 1);
    trace.push(frontier);
    for (let index = 0; index <= distance; index += 1) {
      const diagonal = 2 * index - distance;
      const fromRight = index === 0 || (index < distance && previous[index - 1] < previous[index]);
      let x = distance === 0 ? 0 : fromRight ? previous[index] : previous[index - 1] + 1;
      let y = x - diagonal;
      while (x < left.length && y < right.length && left[x] === right[y]) {
        x += 1;
        y += 1;
      }
      frontier[index] = x;
      if (x === left.length && y === right.length) return backtrack(trace, x, y);
    }
  }
  throw new Error('文本差异过多，无法可靠地逐行对齐。请分段比较。');
}

function backtrack(trace, x, y) {
  const edits = [];
  for (let distance = trace.length - 1; distance > 0; distance -= 1) {
    const previous = trace[distance - 1];
    const index = (x - y + distance) / 2;
    const added = index === 0 || (index < distance && previous[index - 1] < previous[index]);
    const previousIndex = added ? index : index - 1;
    const previousX = previous[previousIndex];
    const previousY = previousX - (2 * previousIndex - distance + 1);
    while (x > previousX && y > previousY) {
      edits.push('same');
      x -= 1;
      y -= 1;
    }
    edits.push(added ? 'added' : 'removed');
    x = previousX;
    y = previousY;
  }
  while (x > 0) {
    edits.push('same');
    x -= 1;
  }
  return edits.reverse();
}

function uniqueLines(lines) {
  const positions = new Map();
  lines.forEach((line, index) => {
    if (line.trim()) positions.set(line, positions.has(line) ? 0 : index + 1);
  });
  return positions;
}

function lineChange(left, right) {
  let start = 0;
  let endLeft = left.length;
  let endRight = right.length;
  while (start < Math.min(endLeft, endRight) && left[start] === right[start]) start += 1;
  while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) {
    endLeft -= 1;
    endRight -= 1;
  }
  const shared = (left.slice(0, start) + left.slice(endLeft)).replace(/\s/g, '').length;
  const shorter = Math.min(left.trim().length, right.trim().length);
  if (left.trim() !== right.trim() && (shared < 3 || shared * 2 < shorter)) return;

  // Keep the highlighted range at character boundaries for surrogate pairs.
  if (/[\uD800-\uDBFF]/.test(left[start - 1])) start -= 1;
  if (/[\uDC00-\uDFFF]/.test(left[endLeft])) { endLeft += 1; endRight += 1; }
  const removed = left.slice(start, endLeft);
  const added = right.slice(start, endRight);
  const detail = removed === ',' && !added ? '删除了逗号' : added === ',' && !removed ? '添加了逗号' : undefined;
  return { leftColumns: [start, endLeft], rightColumns: [start, endRight], detail };
}

function compareText(left, right) {
  const split = (text) => text ? text.replace(/\r\n?/g, '\n').split('\n') : [];
  const a = split(left);
  const b = split(right);
  if (a.length > maxLines || b.length > maxLines) throw new Error('单侧文本最多支持 3 万行。');

  const hunks = [];
  let ai = 0;
  let bi = 0;
  let removed = [];
  let added = [];

  function flushChanges() {
    if (!removed.length && !added.length) return;
    hunks.push({ removed, added, leftAnchorLine: Math.min(ai + 1, a.length), rightAnchorLine: Math.min(bi + 1, b.length) });
    removed = [];
    added = [];
  }

  if (!a.length || !b.length) {
    return (a.length ? a : b).map((_, index) => a.length
      ? { kind: 'removed', leftLine: index + 1, rightAnchorLine: 1 }
      : { kind: 'added', rightLine: index + 1, leftAnchorLine: 1 });
  }

  for (const edit of lineEdits(a, b)) {
    if (edit === 'removed') removed.push(++ai);
    else if (edit === 'added') added.push(++bi);
    else {
      flushChanges();
      ai += 1;
      bi += 1;
    }
  }
  flushChanges();
  if (!hunks.length) return [];

  const changes = [];
  const uniqueLeft = uniqueLines(a);
  const uniqueRight = uniqueLines(b);
  const addedLines = new Set(hunks.flatMap((hunk) => hunk.added));
  const moves = new Map();
  const movedTargets = new Set();
  for (const { removed: lines } of hunks) {
    for (const leftLine of lines) {
      const line = a[leftLine - 1];
      const rightLine = uniqueRight.get(line);
      if (uniqueLeft.get(line) !== leftLine || !addedLines.has(rightLine)) continue;
      moves.set(leftLine, rightLine);
      movedTargets.add(rightLine);
    }
  }

  for (const hunk of hunks) {
    const insertions = hunk.added.filter((line) => !movedTargets.has(line));
    let insertion = 0;
    for (const leftLine of hunk.removed) {
      if (moves.has(leftLine)) {
        changes.push({ kind: 'moved', leftLine, rightLine: moves.get(leftLine) });
        continue;
      }
      const rightLine = insertions[insertion];
      const change = rightLine && lineChange(a[leftLine - 1], b[rightLine - 1]);
      if (change) {
        changes.push({ kind: 'changed', leftLine, rightLine, ...change });
        insertion += 1;
      } else {
        changes.push({ kind: 'removed', leftLine, rightAnchorLine: rightLine ?? hunk.rightAnchorLine });
      }
    }
    for (const rightLine of insertions.slice(insertion)) {
      changes.push({ kind: 'added', rightLine, leftAnchorLine: hunk.leftAnchorLine });
    }
  }
  return changes;
}

function jsonError(text, side, from, to, reason) {
  const lines = text.slice(0, from).split(/\r\n?|\n/);
  const column = lines.at(-1).length + 1;
  const label = side === 'left' ? '左侧' : '右侧';
  return Object.assign(new Error(`${label} JSON ${reason}（第 ${lines.length} 行，第 ${column} 列）。`), {
    issue: { side, from, to },
  });
}

function readJson(text, side) {
  const label = side === 'left' ? '左侧' : '右侧';
  const tree = parser.parse(text);
  const cursor = tree.cursor();
  do {
    if (cursor.type.isError) {
      const error = cursor.node;
      const previous = error.prevSibling;
      const closing = error.nextSibling?.name;
      const expectedClosing = { Object: '}', Array: ']' }[error.parent?.name];
      if (error.from === error.to && previous?.name === ',' && expectedClosing && closing === expectedClosing) {
        const container = closing === '}' ? '对象' : '数组';
        throw jsonError(text, side, previous.from, previous.to, `${container}的最后一项后有多余的逗号`);
      }
      throw jsonError(text, side, error.from, error.to, '语法错误');
    }
  } while (cursor.next());

  function read(node, path, depth) {
    if (depth > 150) throw new Error(`${label} JSON 嵌套超过 150 层。`);
    const value = { type: node.name, from: node.from, to: node.to, position: node.from };
    if (node.name === 'Object') {
      value.children = new Map();
      for (let property = node.firstChild; property; property = property.nextSibling) {
        if (property.name !== 'Property') continue;
        const name = property.firstChild;
        const key = JSON.parse(text.slice(name.from, name.to));
        const childPath = keyPath(path, key);
        if (value.children.has(key)) throw jsonError(text, side, name.from, name.to, `中有重复字段 ${preview(childPath)}`);
        const child = read(property.lastChild, childPath, depth + 1);
        child.position = name.from;
        child.keyEnd = name.to;
        value.children.set(key, child);
      }
    } else if (node.name === 'Array') {
      value.children = [];
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === '[' || child.name === ']' || child.name === ',') continue;
        value.children.push(read(child, `${path}[${value.children.length}]`, depth + 1));
      }
    }
    return value;
  }

  if (!tree.topNode.firstChild) throw new Error(`请输入${label} JSON。`);
  return read(tree.topNode.firstChild, '$', 0);
}

function keyPath(parent, key) {
  if (parent.length > 650) throw new Error('JSON 字段路径过长，请缩小对比范围。');
  return /^[a-zA-Z_$][\w$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function preview(text) {
  return text.length > 1000 ? `${text.slice(0, 1000)}…（预览已截断）` : text;
}

function decimalParts(raw) {
  const [mantissa, exponent = '0'] = raw.toLowerCase().split('e');
  const [integer, fraction = ''] = mantissa.replace(/^-/, '').split('.');
  const digits = (integer + fraction).replace(/^0+/, '');
  if (!digits) return ['0', 0n];
  const significant = digits.replace(/0+$/, '');
  const power = BigInt(exponent) + BigInt(digits.length - significant.length - fraction.length);
  return [mantissa.startsWith('-') ? `-${significant}` : significant, power];
}

function equalScalar(type, left, right) {
  if (left === right) return true;
  if (type === 'String') return JSON.parse(left) === JSON.parse(right);
  if (type === 'Number') {
    const [a, ae] = decimalParts(left);
    const [b, be] = decimalParts(right);
    return a === b && ae === be;
  }
  return false;
}

const scalarType = { True: 'Boolean', False: 'Boolean' };

function movedKeys(before, after) {
  const common = [...before.keys()].filter((key) => after.has(key));
  const positions = new Map([...after.keys()].map((key, index) => [key, index]));
  // Keep a longest subsequence in the original order. Mark only keys outside it.
  const tails = [];
  const previous = [];
  common.forEach((key, index) => {
    const position = positions.get(key);
    let start = 0;
    let end = tails.length;
    while (start < end) {
      const middle = (start + end) >> 1;
      if (positions.get(common[tails[middle]]) < position) start = middle + 1;
      else end = middle;
    }
    previous[index] = tails[start - 1];
    tails[start] = index;
  });
  const stationary = new Set();
  for (let index = tails.at(-1); index !== undefined; index = previous[index]) stationary.add(index);
  return common.filter((_, index) => !stationary.has(index));
}

function compareJson(left, right, align) {
  if (!left.trim() || !right.trim()) throw new Error('请在左右两侧各输入一份 JSON。');
  const a = readJson(left, 'left');
  const b = readJson(right, 'right');
  const changes = [];

  function span(node, kind) {
    if (!node) return undefined;
    if (kind === 'order') return { from: node.position, to: node.keyEnd };
    if (kind === 'changed' || kind === 'type') return { from: node.from, to: node.to };
    return { from: node.position, to: node.to };
  }

  function anchor(parent) {
    if (parent?.type === 'Array') return parent.children.at(-1)?.position ?? parent.from;
    return parent?.from;
  }

  function add(kind, path, before, after, parentBefore, parentAfter) {
    if (changes.length >= maxJsonRows) throw new Error('JSON 差异超过 3 万项，请缩小对比范围。');
    changes.push({ kind, path: preview(path), leftRange: span(before, kind), rightRange: span(after, kind),
      leftAnchor: before ? undefined : anchor(parentBefore), rightAnchor: after ? undefined : anchor(parentAfter) });
  }

  function walk(before, after, path, parentBefore, parentAfter) {
    if (!before) return add('added', path, undefined, after, parentBefore);
    if (!after) return add('removed', path, before, undefined, undefined, parentAfter);
    const oldType = scalarType[before.type] || before.type;
    const newType = scalarType[after.type] || after.type;
    if (oldType !== newType) return add('type', path, before, after);

    if (oldType === 'Object') {
      const oldKeys = [...before.children.keys()];
      const newKeys = [...after.children.keys()];
      if (!align) {
        for (const key of movedKeys(before.children, after.children)) {
          add('order', keyPath(path, key), before.children.get(key), after.children.get(key));
        }
      }
      for (const key of new Set([...oldKeys, ...newKeys])) {
        walk(before.children.get(key), after.children.get(key), keyPath(path, key), before, after);
      }
    } else if (oldType === 'Array') {
      const count = Math.max(before.children.length, after.children.length);
      for (let index = 0; index < count; index += 1) {
        walk(before.children[index], after.children[index], `${path}[${index}]`, before, after);
      }
    } else {
      const oldValue = left.slice(before.from, before.to);
      const newValue = right.slice(after.from, after.to);
      if (!equalScalar(oldType, oldValue, newValue)) add('changed', path, before, after);
    }
  }

  walk(a, b, '$');
  return changes;
}

export function compare({ left, right, mode, align }) {
  if (left.length > maxInput || right.length > maxInput) throw new Error('单侧输入最多支持 100 万字符。');
  return mode === 'json' ? compareJson(left, right, align) : compareText(left, right);
}

export function resolveCompareMode(left, right, mode) {
  const container = (text) => {
    const first = text.trimStart()[0];
    return first === '{' || first === '[';
  };
  let canCompareJson = false;
  if (mode !== 'json' && left.length <= maxInput && right.length <= maxInput && container(left) && container(right)) {
    try {
      JSON.parse(left);
      JSON.parse(right);
      canCompareJson = true;
    } catch {
      // Keep automatic mode useful for logs and other text that starts with a bracket.
    }
  }
  return { mode: mode === 'auto' ? (canCompareJson ? 'json' : 'text') : mode, canCompareJson };
}

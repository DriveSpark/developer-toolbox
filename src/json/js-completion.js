import { insertCompletionText, pickedCompletion } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { maxInputLength } from './json-operations.js';

const identifier = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;
const relativeField = /^(\s*)\.([$_\p{ID_Continue}]*)$/u;

function staticKey(state, node) {
  const text = state.sliceDoc(node.from, node.to);
  if (node.name === 'Number' && /^(0|[1-9]\d*)$/.test(text)) return text;
  if (node.name !== 'String') return;
  if (text.startsWith('"')) {
    try { return JSON.parse(text); } catch { return; }
  }
  if (text.startsWith("'") && text.endsWith("'")) {
    const body = text.slice(1, -1);
    if (!/\\(?!['\\])/u.test(body)) return body.replace(/\\(['\\])/gu, '$1');
  }
}

function readPath(state, node) {
  const path = [];
  while (node) {
    if (node.name === 'MemberExpression') {
      const object = node.firstChild;
      let operator = object.nextSibling;
      if (operator?.name === '?.' && operator.nextSibling?.name === '[') operator = operator.nextSibling;
      const property = operator?.nextSibling;
      let key;
      if (property?.name === 'PropertyName') key = state.sliceDoc(property.from, property.to);
      else if (operator?.name === '[' && property?.nextSibling?.name === ']') key = staticKey(state, property);
      if (key === undefined) return null;
      path.push(key);
      node = object;
      continue;
    }
    if (node.name === 'ParenthesizedExpression') {
      node = node.firstChild?.nextSibling;
      continue;
    }
    if (node.name === 'this') return path.reverse();
    if (node.name === 'VariableName') {
      const root = state.sliceDoc(node.from, node.to);
      if (state.sliceDoc(0, node.from).trim() === '.') return [...path, root].reverse();
      if (root === 'data') return path.reverse();
    }
    return null;
  }
  return null;
}

export function completionTarget(state, position) {
  for (let node = syntaxTree(state).resolveInner(position, -1); node; node = node.parent) {
    if (node.name !== 'MemberExpression') continue;
    const object = node.firstChild;
    const operator = object?.nextSibling;
    const property = operator?.nextSibling;
    if (operator?.name !== '.' && operator?.name !== '?.') continue;
    if (position < operator.to || (property && position > property.to)) continue;
    if (property && property.name !== 'PropertyName' && !property.type.isError) continue;

    const path = readPath(state, object);
    if (!path) return null;
    const from = Math.min(property?.from ?? position, position);
    return {
      path, from, to: property?.to ?? position, query: state.sliceDoc(from, position).trim(),
      operator, relativeRoot: false,
    };
  }

  const shortcut = state.sliceDoc(0, position).match(relativeField);
  if (!shortcut) return null;
  const from = shortcut[1].length + 1;
  const suffix = state.sliceDoc(position).match(/^[$_\p{ID_Continue}]*/u)[0];
  return {
    path: [], from, to: position + suffix.length, query: shortcut[2],
    operator: { name: '.', from: from - 1 }, relativeRoot: true,
  };
}

function toOption(item, target) {
  return {
    label: item.key,
    displayLabel: item.key || '""',
    detail: item.detail,
    type: 'property',
    ranges: item.ranges,
    apply(view, completion, from, to) {
      let text = item.key;
      if (!identifier.test(text)) {
        text = `[${JSON.stringify(text)}]`;
        if (target.operator.name === '.') from -= target.from - target.operator.from;
        if (target.relativeRoot) text = `data${text}`;
      }
      view.dispatch({ ...insertCompletionText(view.state, text, from, to), annotations: pickedCompletion.of(completion) });
    },
  };
}

export function createJsonCompletion(readSourceDoc) {
  let worker;
  let sourceDoc;
  let pending;
  let nextId = 0;
  let idleTimer;

  function cancel(request) {
    if (pending !== request) return;
    pending = null;
    request.resolve(null);
  }

  function release() {
    clearTimeout(idleTimer);
    if (pending) cancel(pending);
    worker?.terminate();
    worker = null;
    sourceDoc = null;
  }

  function createWorker() {
    const instance = new Worker(new URL('./completion.worker.js', import.meta.url), { type: 'module' });
    instance.onmessage = ({ data }) => {
      if (worker !== instance || pending?.id !== data.id) return;
      const request = pending;
      pending = null;
      if (request.doc !== readSourceDoc() || !data.options.length) {
        request.resolve(null);
        return;
      }
      request.resolve({
        from: request.target.from,
        to: request.target.to,
        options: data.options.map((item) => toOption(item, request.target)),
        filter: false,
        getMatch: (option) => option.ranges,
      });
    };
    instance.onerror = () => { if (worker === instance) release(); };
    return instance;
  }

  function complete(context) {
    if (context.aborted) return null;
    const target = completionTarget(context.state, context.pos);
    const doc = readSourceDoc();
    if (!target || !doc.length || doc.length > maxInputLength) return null;
    if (pending) cancel(pending);

    return new Promise((resolve) => {
      const request = { id: ++nextId, resolve, target, doc };
      pending = request;
      context.addEventListener('abort', () => cancel(request), { onDocChange: true });
      try {
        worker ??= createWorker();
        if (sourceDoc !== doc) {
          worker.postMessage({ type: 'source', text: doc.toString() });
          sourceDoc = doc;
        }
        worker.postMessage({ id: request.id, path: target.path, query: target.query });
        clearTimeout(idleTimer);
        idleTimer = setTimeout(release, 30_000);
      } catch {
        release();
      }
    });
  }

  return { complete, release };
}

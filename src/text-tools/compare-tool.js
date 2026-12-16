import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, drawSelection, EditorView, keymap, placeholder } from '@codemirror/view';
import './utility.css';
import './analysis-tools.css';

const labels = { added: '新增', removed: '删除', changed: '修改', type: '类型变化', order: '字段移动', moved: '行移动' };
const textLabels = { added: '新增行', removed: '删除行', changed: '行内修改' };
const setHighlights = StateEffect.define();
const setActive = StateEffect.define();
const emptyHighlights = { all: Decoration.none, active: Decoration.none };
const activeLine = Decoration.line({ class: 'compare-active-line' });
const orderLine = Decoration.line({ class: 'compare-order-line' });
const orderKey = Decoration.mark({ attributes: { title: '换序字段' } });
const highlights = StateField.define({
  create: () => emptyHighlights,
  update(value, transaction) {
    if (transaction.docChanged) return emptyHighlights;
    for (const effect of transaction.effects) {
      if (effect.is(setHighlights)) value = { all: effect.value, active: Decoration.none };
      if (effect.is(setActive)) value = { ...value, active: effect.value };
    }
    return value;
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.all),
    EditorView.decorations.from(field, (value) => value.active),
  ],
});

function positionFor(doc, change, side) {
  const range = change[`${side}Range`];
  const lineNumber = change[`${side}Line`];
  if (range) return { ...range, line: doc.lineAt(range.from).number };
  if (lineNumber !== undefined) {
    const line = doc.line(lineNumber);
    const columns = change[`${side}Columns`];
    return columns ? { from: line.from + columns[0], to: line.from + columns[1], line: lineNumber }
      : { from: line.from, line: lineNumber };
  }
  return { from: change[`${side}Anchor`] ?? doc.line(change[`${side}AnchorLine`] ?? 1).from };
}

function decorate(editor, changes, side) {
  const marks = [];
  const orderLines = new Set();
  const doc = editor.state.doc;
  for (const change of changes) {
    const position = change[side];
    if (position.line === undefined) continue;
    if (change.kind === 'order') {
      if (!orderLines.has(position.line)) {
        orderLines.add(position.line);
        marks.push(orderLine.range(doc.line(position.line).from));
      }
      marks.push(orderKey.range(position.from, position.to));
      continue;
    }
    const style = { class: `compare-mark-${change.kind}` };
    if (position.to > position.from) marks.push(Decoration.mark(style).range(position.from, position.to));
    else marks.push(Decoration.line(position.to === undefined ? style : { class: 'compare-mark-nearby' })
      .range(doc.line(position.line).from));
  }
  editor.dispatch({ effects: setHighlights.of(Decoration.set(marks, true)) });
}

export function createCompareTool(panel) {
  panel.append(document.querySelector('#compare-tool-template').content.cloneNode(true));
  const root = panel.querySelector('.compare-tool');
  const select = (selector) => root.querySelector(selector);
  const mode = select('.compare-mode');
  const align = select('.compare-align');
  const runButton = select('.compare-run');
  const previous = select('.compare-prev-change');
  const next = select('.compare-next-change');
  const counter = select('.compare-count');
  const leftPosition = select('.compare-left-position');
  const rightPosition = select('.compare-right-position');
  const legend = select('.compare-legend');
  const status = select('.utility-status');
  const locate = select('.compare-locate');
  const rulerTitle = select('.compare-ruler-title');
  const rulerLines = select('.compare-ruler-lines');
  const hint = select('.compare-hint');
  let worker;
  let timeout;
  let phase = 'idle';
  let changes = [];
  let selected = -1;
  let issue;
  let disposed = false;
  let rulerSide = 'left';
  let rulerFrame = 0;
  const left = sourceEditor('.compare-left', '左侧原文', '粘贴原始文本或 JSON');
  const right = sourceEditor('.compare-right', '右侧原文', '粘贴要对比的文本或 JSON');

  function sourceEditor(selector, label, hint) {
    return new EditorView({
      parent: select(selector),
      extensions: [
        highlights, drawSelection(), placeholder(hint),
        history(), keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.contentAttributes.of({ 'aria-label': label, autocapitalize: 'off', spellcheck: 'false', autocorrect: 'off' }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) invalidate(update.view);
          if (update.focusChanged && update.view.hasFocus) rulerSide = selector === '.compare-left' ? 'left' : 'right';
          if (update.docChanged || update.focusChanged || update.geometryChanged || update.viewportChanged) refreshRuler();
        }),
      ],
    });
  }

  function refreshRuler() {
    if (rulerFrame || disposed) return;
    rulerFrame = requestAnimationFrame(() => {
      rulerFrame = 0;
      const area = rulerLines.getBoundingClientRect();
      if (!area.height) return;
      const aligned = Math.abs(left.documentTop - right.documentTop) < 1;
      const side = aligned ? (left.state.doc.lines >= right.state.doc.lines ? 'left' : 'right') : rulerSide;
      const editor = side === 'left' ? left : right;
      const name = side === 'left' ? '左' : '右';
      rulerTitle.textContent = aligned ? '行号' : `${name}行`;
      rulerTitle.title = aligned ? '共用行号' : `两侧滚动位置不同，当前显示${name}侧行号`;
      const offset = editor.documentTop - area.top;
      const fragment = document.createDocumentFragment();
      for (const block of editor.viewportLineBlocks) {
        const top = offset + block.top;
        if (top + block.height <= 0 || top >= area.height) continue;
        const number = document.createElement('span');
        number.textContent = editor.state.doc.lineAt(block.from).number;
        number.style.top = `${top}px`;
        fragment.append(number);
      }
      rulerLines.replaceChildren(fragment);
    });
  }

  function watchScroll(editor, side) {
    const useSide = () => { rulerSide = side; refreshRuler(); };
    editor.scrollDOM.addEventListener('pointerdown', useSide);
    editor.scrollDOM.addEventListener('wheel', useSide, { passive: true });
    editor.scrollDOM.addEventListener('scroll', refreshRuler, { passive: true });
  }

  function setStatus(message = '', kind = '', location) {
    status.textContent = message;
    status.dataset.kind = kind;
    issue = location;
    locate.hidden = !issue;
  }

  function showIssue(focus = false) {
    if (!issue) return;
    rulerSide = issue.side;
    const editor = issue.side === 'left' ? left : right;
    editor.dispatch({
      selection: { anchor: issue.from, head: issue.to },
      effects: EditorView.scrollIntoView(issue.from, { y: 'center' }),
    });
    if (focus) editor.focus();
    refreshRuler();
  }

  function stop() {
    worker?.terminate();
    worker = undefined;
    clearTimeout(timeout);
    runButton.disabled = false;
    root.removeAttribute('aria-busy');
  }

  function updateCounter(message, kind = '') {
    counter.textContent = message;
    counter.dataset.kind = kind;
    previous.disabled = selected <= 0;
    next.disabled = selected + 1 >= changes.length;
  }

  function resetNavigation(message) {
    changes = [];
    selected = -1;
    leftPosition.textContent = '';
    rightPosition.textContent = '';
    legend.hidden = true;
    updateCounter(message);
  }

  function invalidate(editor) {
    if (phase === 'idle' || phase === 'stale') return;
    const hadHighlights = changes.length > 0;
    stop();
    phase = 'stale';
    resetNavigation('待重新对比');
    setStatus();
    if (hadHighlights) {
      const other = editor === left ? right : left;
      queueMicrotask(() => {
        if (!disposed && phase === 'stale') other.dispatch({ effects: setHighlights.of(Decoration.none) });
      });
    }
  }

  function scrollTo(editor, position, caption) {
    const present = position.line !== undefined;
    const active = present ? Decoration.set(activeLine.range(editor.state.doc.line(position.line).from)) : Decoration.none;
    editor.dispatch({ effects: [setActive.of(active), EditorView.scrollIntoView(position.from, { y: 'center' })] });
    caption.textContent = present ? `第 ${position.line} 行` : '此侧无此项';
  }

  function showChange(index) {
    const change = changes[index];
    if (!change) return;
    selected = index;
    rulerSide = change.left.line === undefined ? 'right' : 'left';
    scrollTo(left, change.left, leftPosition);
    scrollTo(right, change.right, rightPosition);
    updateCounter(`${selected + 1} / ${changes.length}`);
    const location = change.kind === 'order' || change.kind === 'moved'
      ? ` · 左 ${change.left.line} 行 → 右 ${change.right.line} 行` : '';
    const kind = change.path ? labels[change.kind] : textLabels[change.kind] ?? labels[change.kind];
    const detail = change.path ?? change.detail;
    const label = detail ? `${kind} · ${detail}` : kind;
    setStatus(label + location);
    refreshRuler();
  }

  function present(data) {
    phase = 'done';
    updateHint(data.mode, data.canCompareJson);
    if (!data.changes.length) {
      updateCounter('无差异', 'success');
      setStatus();
      return;
    }
    const leftDoc = left.state.doc;
    const rightDoc = right.state.doc;
    changes = data.changes.map((change) => ({
      kind: change.kind, path: change.path, detail: change.detail,
      left: positionFor(leftDoc, change, 'left'), right: positionFor(rightDoc, change, 'right'),
    }));
    decorate(left, changes, 'left');
    decorate(right, changes, 'right');
    legend.hidden = false;
    showChange(0);
  }

  function fail(message, location) {
    phase = 'error';
    updateCounter('对比失败');
    setStatus(message, 'error', location);
    showIssue();
  }

  function run() {
    stop();
    phase = 'running';
    left.dispatch({ effects: setHighlights.of(Decoration.none) });
    right.dispatch({ effects: setHighlights.of(Decoration.none) });
    resetNavigation('正在对比…');
    setStatus();
    try {
      const current = new Worker(new URL('./compare.worker.js', import.meta.url), { type: 'module' });
      worker = current;
      runButton.disabled = true;
      root.setAttribute('aria-busy', 'true');
      current.onmessage = ({ data }) => {
        if (current !== worker) return;
        stop();
        if (data.error) fail(data.error, data.issue);
        else present(data);
      };
      current.onerror = () => {
        if (current !== worker) return;
        stop();
        fail('对比任务启动失败，请重试。');
      };
      timeout = setTimeout(() => {
        stop();
        fail('对比超时，请缩小对比范围。');
      }, 5000);
      current.postMessage({ left: left.state.doc.toString(), right: right.state.doc.toString(), mode: mode.value, align: align.checked });
    } catch {
      stop();
      fail('无法启动对比，请重试。');
    }
  }

  function updateHint(resolved, canCompareJson = false) {
    const automatic = mode.value === 'auto';
    select('.compare-align-option').hidden = mode.value === 'text' || (automatic && resolved === 'text');
    select('.compare-legend [data-kind="order"]').hidden = resolved !== 'json' || align.checked;
    select('.compare-legend [data-kind="moved"]').hidden = resolved !== 'text';
    if (resolved === 'json') hint.textContent = `${automatic ? '已按 JSON 字段比较。' : ''}数组按原始下标比较。`;
    else if (canCompareJson) hint.textContent = '当前按原文逐行比较，逗号也算变化。可切换到 JSON（按字段）查看字段差异。';
    else if (automatic && resolved === 'text') hint.textContent = '已按普通文本逐行比较。';
    else hint.textContent = '';
    hint.hidden = !hint.textContent;
  }

  function updateOptions() {
    updateHint(mode.value);
    if (phase === 'done' || phase === 'running' || phase === 'error') run();
  }

  runButton.addEventListener('click', run);
  locate.addEventListener('click', () => showIssue(true));
  mode.addEventListener('change', updateOptions);
  align.addEventListener('change', updateOptions);
  previous.addEventListener('click', () => showChange(selected - 1));
  next.addEventListener('click', () => showChange(selected + 1));
  watchScroll(left, 'left');
  watchScroll(right, 'right');
  updateOptions();
  refreshRuler();

  return {
    focus: () => left.focus(),
    show: refreshRuler,
    dispose() {
      disposed = true;
      stop();
      cancelAnimationFrame(rulerFrame);
      left.destroy();
      right.destroy();
    },
  };
}

import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { acceptCompletion, autocompletion, closeCompletion } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { HighlightStyle, defaultHighlightStyle, foldGutter, foldKeymap, indentOnInput, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { createJsonCompletion } from './js-completion.js';
import { maxInputLength } from './json-operations.js';
import './json-tool.css';

const labels = {
  format: '已格式化',
  minify: '已压缩',
  validate: 'JSON 格式正确',
  escape: '已转义为 JSON 字符串',
  unescape: '已还原字符串内容',
};
const counts = new Intl.NumberFormat('zh-CN');
const jsonHighlight = HighlightStyle.define([
  { tag: tags.propertyName, class: 'json-token-key' },
  { tag: tags.string, class: 'json-token-string' },
  { tag: tags.number, class: 'json-token-number' },
  { tag: tags.bool, class: 'json-token-boolean' },
  { tag: tags.null, class: 'json-token-null' },
  { tag: [tags.squareBracket, tags.brace, tags.separator], class: 'json-token-punctuation' },
]);

function editorBase(label) {
  return [
    lineNumbers(), foldGutter(), json(), syntaxHighlighting(jsonHighlight),
    search({ top: true }),
    EditorState.phrases.of({
      Find: '查找', Replace: '替换为', next: '下一个', previous: '上一个', all: '选中全部',
      'match case': '区分大小写', regexp: '正则', 'by word': '全词匹配',
      replace: '替换', 'replace all': '全部替换', close: '关闭', unfold: '展开', 'folded code': '已折叠',
    }),
    EditorView.contentAttributes.of({ 'aria-label': label }),
  ];
}

export function createJsonTool(panel) {
  panel.append(document.querySelector('#json-tool-template').content.cloneNode(true));
  const tool = panel.querySelector('.json-tool');
  const status = tool.querySelector('.json-status');
  const documentSize = tool.querySelector('.json-document-size');
  const indent = tool.querySelector('.json-indent');
  const scriptHost = tool.querySelector('.json-script');
  const scriptLabel = tool.querySelector('.json-filter-label');
  const result = tool.querySelector('.json-result');
  const resultTitle = result.querySelector('.json-result-title');
  const resultNotice = result.querySelector('.json-result-notice');
  const resultActions = result.querySelector('.json-result-actions');
  const output = result.querySelector('.json-output');
  const editors = tool.querySelector('.json-editors');
  const stopButton = tool.querySelector('.json-stop');
  const runButton = tool.querySelector('.json-run');
  const stringActions = tool.querySelector('.json-string-actions');
  const snippets = tool.querySelector('.json-snippets');
  const operationButtons = tool.querySelectorAll('button[data-json-action]:not([data-json-action="stop"])');
  const indentPreference = new Compartment();
  let worker;
  let idleTimer;
  let operationTimer;
  let pending;
  let outputEditor;
  let disposed = false;

  scriptLabel.id = `${panel.id}-script-label`;

  function setStatus(text, kind = '') {
    status.textContent = text;
    status.title = text;
    status.dataset.kind = kind;
  }

  function updateSize(doc) {
    documentSize.textContent = `${counts.format(doc.lines)} 行 · ${counts.format(doc.length)} 字符`;
  }

  function indentationOptions(value) {
    return [indentUnit.of(' '.repeat(value)), EditorState.tabSize.of(value)];
  }

  const editor = new EditorView({
    parent: tool.querySelector('.json-input'),
    extensions: [
      ...editorBase('原始 JSON'),
      history(), drawSelection(), highlightActiveLine(), highlightActiveLineGutter(), indentOnInput(),
      placeholder('粘贴或输入 JSON'),
      indentPreference.of(indentationOptions(2)),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          updateSize(update.state.doc);
          if (!pending) setStatus('');
        }
      }),
    ],
  });
  updateSize(editor.state.doc);
  const completion = createJsonCompletion(() => editor.state.doc);
  const script = new EditorView({
    parent: scriptHost,
    extensions: [
      javascript(), history(), drawSelection(), indentOnInput(), syntaxHighlighting(defaultHighlightStyle),
      placeholder('输入 this. 查看 JSON 字段'),
      EditorView.contentAttributes.of({ 'aria-labelledby': scriptLabel.id, spellcheck: 'false', autocorrect: 'off' }),
      autocompletion({
        override: [completion.complete],
        activateOnTypingDelay: 60,
        maxRenderedOptions: 32,
        tooltipClass: () => 'json-field-completions',
      }),
      keymap.of([
        { key: 'Mod-Enter', run: () => { run('filter'); return true; } },
        { key: 'Tab', run: acceptCompletion },
        ...defaultKeymap, ...historyKeymap,
      ]),
    ],
  });
  indent.addEventListener('change', () => {
    editor.dispatch({ effects: indentPreference.reconfigure(indentationOptions(Number(indent.value))) });
  });

  function setBusy(busy) {
    tool.setAttribute('aria-busy', String(busy));
    for (const button of operationButtons) button.disabled = busy;
    runButton.hidden = busy;
    stopButton.hidden = !busy;
  }

  function releaseWorker() {
    clearTimeout(idleTimer);
    worker?.terminate();
    worker = null;
  }

  function stop(message, failed = false) {
    const operation = pending?.name;
    clearTimeout(operationTimer);
    pending = null;
    releaseWorker();
    setBusy(false);
    if (failed) reportFailure(operation, message);
    else if (operation === 'filter') showFilterNotice('stopped', '筛选已停止', message);
    else setStatus(message);
  }

  function replaceInput(text) {
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text }, userEvent: 'input' });
  }

  function showResultPanel(state, title) {
    const hasOutput = state === 'success';
    result.dataset.state = state;
    resultTitle.textContent = title;
    resultNotice.hidden = hasOutput;
    resultActions.hidden = !hasOutput;
    output.hidden = !hasOutput;
    result.hidden = false;
    editors.classList.add('has-result');
  }

  function clearOutput() {
    outputEditor?.destroy();
    outputEditor = null;
  }

  function showFilterNotice(state, title, message) {
    clearOutput();
    showResultPanel(state, title);
    resultNotice.textContent = message.length > 2000 ? `${message.slice(0, 1999)}…` : message;
  }

  function reportFailure(operation, message) {
    if (operation === 'filter') showFilterNotice('error', '筛选失败', message);
    else setStatus(message, 'error');
  }

  function showResult(text) {
    resultNotice.textContent = '';
    showResultPanel('success', '筛选结果');
    outputEditor = new EditorView({
      doc: text,
      parent: output,
      extensions: [
        ...editorBase('筛选结果'),
        EditorState.readOnly.of(true),
        keymap.of([...defaultKeymap, ...searchKeymap, ...foldKeymap]),
      ],
    });
  }

  function hideResult() {
    clearOutput();
    result.hidden = true;
    editors.classList.remove('has-result');
  }

  function finish(message) {
    const operation = pending;
    if (!operation) return;
    pending = null;
    clearTimeout(operationTimer);
    setBusy(false);
    idleTimer = setTimeout(releaseWorker, 30_000);

    if (editor.state.doc !== operation.doc || (operation.name === 'filter' && script.state.doc !== operation.scriptDoc)) {
      const message = '内容已修改，请重新运行。';
      if (operation.name === 'filter') showFilterNotice('stopped', '筛选已取消', message);
      else setStatus(message);
      return;
    }
    if (!message.ok) {
      let detail = message.error;
      if (Number.isInteger(message.position) && message.position <= editor.state.doc.length) {
        editor.dispatch({ selection: { anchor: message.position }, scrollIntoView: true });
        const line = editor.state.doc.lineAt(message.position);
        detail = `第 ${line.number} 行，第 ${message.position - line.from + 1} 列 · ${detail}`;
      }
      reportFailure(operation.name, detail);
      return;
    }
    if (operation.name === 'filter') {
      showResult(message.text);
      setStatus(`筛选完成 · ${counts.format(message.text.length)} 字符`, 'success');
    } else {
      if (message.text !== null) replaceInput(message.text);
      setStatus(labels[operation.name], 'success');
    }
  }

  function run(name) {
    if (pending) return;
    stringActions.open = false;
    snippets.open = false;
    if (name === 'filter') setStatus('');
    const doc = editor.state.doc;
    const scriptDoc = script.state.doc;
    const scriptText = name === 'filter' ? scriptDoc.toString() : '';
    if (doc.length > maxInputLength || doc.length === 0) {
      reportFailure(name, doc.length ? '输入超过 1600 万字符限制。' : '请先输入 JSON。');
      return;
    }
    if (name === 'filter' && !scriptText.trim()) {
      script.focus();
      reportFailure(name, '请输入 JS 表达式或带 return 的代码。');
      return;
    }
    clearTimeout(idleTimer);
    pending = { name, doc, scriptDoc };
    try {
      if (!worker) {
        const currentWorker = new Worker(new URL('./json.worker.js', import.meta.url), { type: 'module' });
        worker = currentWorker;
        currentWorker.onmessage = (event) => {
          if (worker === currentWorker) finish(event.data);
        };
        currentWorker.onerror = (event) => {
          if (worker !== currentWorker) return;
          console.error('JSON worker failed:', event.message);
          if (pending) stop('JSON 后台任务失败，请重试。', true);
          else releaseWorker();
        };
      }
      if (name === 'filter') {
        closeCompletion(script);
        showFilterNotice('loading', '正在筛选', '正在运行 JS 脚本…');
      }
      else setStatus('正在处理…');
      setBusy(true);
      worker.postMessage({ operation: name, text: doc.toString(), indentation: Number(indent.value), script: scriptText });
      operationTimer = setTimeout(() => stop('处理超时，已停止。', true), 15_000);
    } catch {
      stop('无法启动 JSON 后台任务。', true);
    }
  }

  async function copyResult() {
    if (!outputEditor) return;
    try {
      await writeText(outputEditor.state.doc.toString());
      if (!disposed) setStatus('已复制筛选结果', 'success');
    } catch {
      if (!disposed) setStatus('无法复制筛选结果。', 'error');
    }
  }

  const actions = {
    search: () => openSearchPanel(editor),
    copy: copyResult,
    apply() {
      if (!outputEditor) return;
      replaceInput(outputEditor.state.doc.toString());
      editor.focus();
      setStatus('已用筛选结果替换原文，可撤销', 'success');
    },
    'close-result': hideResult,
    stop: () => stop('已停止。'),
  };

  tool.addEventListener('click', (event) => {
    if (!snippets.contains(event.target)) snippets.open = false;
    const action = event.target.closest('button[data-json-action]')?.dataset.jsonAction;
    if (!action) return;
    if (Object.hasOwn(actions, action)) actions[action]();
    else run(action);
  });
  snippets.addEventListener('click', (event) => {
    const code = event.target.closest('button')?.querySelector('code');
    if (!code) return;
    closeCompletion(script);
    script.dispatch({
      changes: { from: 0, to: script.state.doc.length, insert: code.textContent },
      selection: { anchor: 0, head: 'data.data.rows'.length },
      userEvent: 'input',
    });
    snippets.open = false;
    script.focus();
  });
  snippets.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !snippets.open) return;
    snippets.open = false;
    snippets.querySelector('summary').focus();
  });
  return {
    focus: () => editor.focus(),
    hide() {
      snippets.open = false;
      closeCompletion(script);
      completion.release();
    },
    show() {
      editor.requestMeasure();
      script.requestMeasure();
      outputEditor?.requestMeasure();
    },
    dispose() {
      disposed = true;
      clearTimeout(operationTimer);
      releaseWorker();
      completion.release();
      hideResult();
      script.destroy();
      editor.destroy();
    },
  };
}

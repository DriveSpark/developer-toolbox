import './utility.css';
import './analysis-tools.css';

function captureRow(label, value) {
  const row = document.createElement('div');
  const name = document.createElement('strong');
  const code = document.createElement('code');
  name.textContent = label;
  code.textContent = value === null ? '未参与匹配' : value === '' ? '空字符串' : value;
  row.append(name, code);
  return row;
}

function matchDetails(match, text, index) {
  const item = document.createElement('li');
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const sample = text.slice(match.from, Math.min(match.to, match.from + 70));
  summary.textContent = `${index + 1}. ${match.from === match.to ? '零宽匹配' : JSON.stringify(sample)}${match.to - match.from > 70 ? '…' : ''} · 索引 ${match.from}`;
  details.append(summary);
  const captures = document.createElement('div');
  captures.className = 'regex-captures';
  for (const [group, value] of match.groups.entries()) captures.append(captureRow(`$${group + 1}`, value));
  for (const [name, value] of match.named) captures.append(captureRow(`$<${name}>`, value));
  if (!match.groupCount || match.groupCount > match.groups.length) {
    const hint = document.createElement('p');
    hint.className = 'utility-hint';
    hint.textContent = match.groupCount ? `共 ${match.groupCount} 个捕获组，显示前 20 个。` : '此匹配没有捕获组。';
    captures.append(hint);
  }
  details.append(captures);
  item.append(details);
  return item;
}

export function createRegexTool(panel) {
  panel.append(document.querySelector('#regex-tool-template').content.cloneNode(true));
  const root = panel.querySelector('.regex-tool');
  const select = (selector) => root.querySelector(selector);
  const pattern = select('.regex-pattern');
  const sample = select('.regex-text');
  const replace = select('.regex-replace');
  const replacement = select('.regex-replacement');
  const flags = [...root.querySelectorAll('.regex-flags input')];
  const highlighter = select('.regex-highlight');
  const groups = select('.regex-groups');
  const preview = select('.regex-preview');
  const notice = select('.regex-notice');
  const status = select('.utility-status');
  const count = select('.regex-count');
  let worker;
  let debounce;
  let timeout;

  function setStatus(message = '', kind = '') {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function stop() {
    clearTimeout(debounce);
    clearTimeout(timeout);
    worker?.terminate();
    worker = undefined;
    root.removeAttribute('aria-busy');
  }

  function showError(error) {
    notice.textContent = error;
    notice.classList.add('regex-error');
    notice.hidden = false;
    setStatus();
  }

  function render({ matches, truncated, preview: result, previewError }, text) {
    let offset = 0;
    const highlighted = document.createDocumentFragment();
    const details = document.createDocumentFragment();
    matches.forEach((match, index) => {
      highlighted.append(text.slice(offset, match.from));
      const mark = document.createElement('mark');
      mark.textContent = text.slice(match.from, match.to) || '▏';
      mark.title = `${match.from === match.to ? '零宽匹配' : '匹配'} ${index + 1} · 索引 ${match.from}`;
      highlighted.append(mark);
      details.append(matchDetails(match, text, index));
      offset = match.to;
    });
    highlighted.append(text.slice(offset));
    highlighter.replaceChildren(highlighted);
    groups.replaceChildren(details);
    highlighter.hidden = !matches.length;
    groups.hidden = !matches.length;
    notice.hidden = Boolean(matches.length);
    notice.textContent = '没有匹配项。';
    count.textContent = truncated ? '300+ 处' : `${matches.length} 处`;
    preview.hidden = typeof result !== 'string';
    preview.querySelector('pre').textContent = result === '' ? '（空文本）' : result ?? '';
    setStatus(previewError ?? (truncated ? '仅高亮前 300 处匹配。' : ''), previewError ? 'error' : '');
  }

  function run() {
    const text = sample.value;
    try {
      const current = new Worker(new URL('./regex.worker.js', import.meta.url), { type: 'module' });
      worker = current;
      root.setAttribute('aria-busy', 'true');
      current.onmessage = ({ data }) => {
        if (current !== worker) return;
        stop();
        if (data.error) showError(data.error);
        else render(data, text);
      };
      current.onerror = () => {
        if (current !== worker) return;
        stop();
        showError('正则测试启动失败，请修改表达式后重试。');
      };
      timeout = setTimeout(() => {
        stop();
        showError('匹配超时。请简化表达式或缩短测试文本。');
      }, 1600);
      current.postMessage({ text, pattern: pattern.value, flags: flags.filter((flag) => flag.checked).map((flag) => flag.value).join(''),
        replacement: replace.checked ? replacement.value : null });
    } catch {
      stop();
      showError('无法启动正则测试。');
    }
  }

  function update() {
    stop();
    for (const element of [highlighter, groups, preview]) element.hidden = true;
    highlighter.replaceChildren();
    groups.replaceChildren();
    preview.querySelector('pre').textContent = '';
    count.textContent = '';
    notice.classList.remove('regex-error');
    notice.hidden = false;
    notice.textContent = pattern.value ? '正在匹配…' : '输入表达式后显示匹配结果。';
    replacement.hidden = !replace.checked;
    setStatus();
    if (pattern.value) debounce = setTimeout(run, 180);
  }

  for (const input of [pattern, sample, replacement]) input.addEventListener('input', update);
  for (const input of [replace, ...flags]) input.addEventListener('change', update);
  return { focus: () => pattern.focus(), dispose: stop };
}

import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import './utility.css';

const settings = {
  url: {
    inputLabel: 'URL 或文本',
    modeLabel: '编码范围',
    placeholder: '粘贴 URL、查询参数或需要编码的文本',
    modes: [['component', 'URL 参数值'], ['whole', '完整 URL']],
    actions: [['encode', '编码'], ['decode', '解码'], ['query', '解析查询参数']],
  },
  base64: {
    inputLabel: 'UTF-8 文本或 Base64',
    modeLabel: 'Base64 变体',
    placeholder: '粘贴文本进行编码，或粘贴 Base64 进行解码',
    modes: [['standard', '标准 Base64'], ['url-safe', 'URL 安全 Base64']],
    actions: [['encode', '编码'], ['decode', '解码']],
  },
};

export function createCodecTool(panel, kind) {
  const config = settings[kind];
  panel.append(document.querySelector('#codec-tool-template').content.cloneNode(true));
  const root = panel.querySelector('.codec-tool');
  const input = root.querySelector('.codec-input');
  const output = root.querySelector('.codec-output');
  const mode = root.querySelector('.codec-mode');
  const modeLabel = root.querySelector('.codec-mode-label');
  const actions = root.querySelector('.codec-actions');
  const status = root.querySelector('.utility-status');
  const copy = root.querySelector('.codec-copy');
  const clear = root.querySelector('.codec-clear');
  const buttons = [];
  let worker;

  input.id = `${panel.id}-input`;
  const label = root.querySelector('.codec-input-label');
  label.textContent = config.inputLabel;
  label.htmlFor = input.id;
  input.placeholder = config.placeholder;
  modeLabel.textContent = config.modeLabel;
  mode.setAttribute('aria-label', config.modeLabel);
  for (const [value, caption] of config.modes) mode.add(new Option(caption, value));

  function showStatus(message, kind = '') {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function stopWorker() {
    worker?.terminate();
    worker = null;
    for (const button of buttons) button.disabled = false;
    root.removeAttribute('aria-busy');
  }

  function discardOutput() {
    stopWorker();
    output.value = '';
    copy.disabled = true;
    showStatus('');
  }

  function run(action, caption) {
    discardOutput();
    if (input.value.length === 0) {
      showStatus('请先输入内容。', 'error');
      input.focus();
      return;
    }

    try {
      const current = new Worker(new URL('./codec.worker.js', import.meta.url), { type: 'module' });
      worker = current;
      root.setAttribute('aria-busy', 'true');
      for (const button of buttons) button.disabled = true;
      showStatus('正在处理…');

      current.onmessage = ({ data }) => {
        if (worker !== current) return;
        stopWorker();
        if (data.ok) {
          output.value = data.result;
          const noParameters = action === 'query' && data.result === '';
          copy.disabled = noParameters;
          if (noParameters) showStatus('未找到查询参数。');
          else showStatus(`${caption}完成`, 'success');
        } else {
          showStatus(data.error, 'error');
        }
      };
      current.onerror = () => {
        if (worker !== current) return;
        stopWorker();
        showStatus('后台转换失败，请重试。', 'error');
      };
      current.postMessage({ kind, action, mode: mode.value, text: input.value });
    } catch {
      stopWorker();
      showStatus('无法启动后台转换。', 'error');
    }
  }

  for (const [action, caption] of config.actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.codecAction = action;
    button.textContent = caption;
    if (action === 'encode') button.className = 'utility-primary';
    button.addEventListener('click', () => run(action, caption));
    buttons.push(button);
    actions.append(button);
  }

  input.addEventListener('input', discardOutput);
  mode.addEventListener('change', discardOutput);
  clear.addEventListener('click', () => {
    input.value = '';
    discardOutput();
    input.focus();
  });
  copy.addEventListener('click', async () => {
    try {
      await writeText(output.value);
      if (root.isConnected) showStatus('已复制结果', 'success');
    } catch {
      if (root.isConnected) showStatus('无法复制结果。', 'error');
    }
  });

  return { focus: () => input.focus(), dispose: stopWorker };
}

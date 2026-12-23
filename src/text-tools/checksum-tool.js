import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import './utility.css';
import './device-tools.css';

const lengths = { md5: 32, sha1: 40, sha256: 64, sha512: 128 };

function byteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

export function createChecksumTool(panel) {
  panel.append(document.querySelector('#checksum-tool-template').content.cloneNode(true));
  const root = panel.querySelector('.checksum-tool');
  const select = (selector) => root.querySelector(selector);
  const mode = select('.checksum-mode');
  const algorithm = select('.checksum-algorithm');
  const calculate = select('.checksum-calculate');
  const cancel = select('.checksum-cancel');
  const fileSection = select('.checksum-file-section');
  const fileInput = select('.checksum-file');
  const chooseFile = select('.checksum-select-file');
  const fileName = select('.checksum-file-name');
  const fileSize = select('.checksum-file-size');
  const textSection = select('.checksum-text-section');
  const text = select('.checksum-text');
  const progress = select('.checksum-progress');
  const status = select('.checksum-status');
  const result = select('.checksum-result');
  const expected = select('.checksum-expected');
  const verdict = select('.checksum-verdict');
  const copy = select('.checksum-copy');
  let file;
  let worker;
  let generation = 0;

  function setStatus(message = '', kind = '') {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function updateButtons() {
    calculate.disabled = Boolean(worker) || (mode.value === 'file' && !file);
    cancel.hidden = !worker;
    copy.disabled = !result.value;
  }

  function compareExpected() {
    const reference = expected.value.trim().toLowerCase();
    verdict.hidden = !reference;
    verdict.dataset.kind = '';
    const length = lengths[algorithm.value];
    if (!reference) {
      verdict.textContent = '';
    } else if (reference.length !== length || !/^[0-9a-f]+$/.test(reference)) {
      verdict.textContent = `请输入 ${length} 位十六进制校验值。`;
      verdict.dataset.kind = 'error';
    } else if (!result.value) {
      verdict.textContent = '等待计算完成后核对。';
    } else if (result.value === reference) {
      verdict.textContent = '校验通过，两个校验值一致。';
      verdict.dataset.kind = 'success';
    } else {
      verdict.textContent = '校验失败，两个校验值不同。';
      verdict.dataset.kind = 'error';
    }
  }

  function stopWorker() {
    worker?.terminate();
    worker = undefined;
    root.removeAttribute('aria-busy');
    progress.hidden = true;
    updateButtons();
  }

  function resetResult() {
    generation += 1;
    stopWorker();
    result.value = '';
    setStatus();
    compareExpected();
    updateButtons();
  }

  function updateFile() {
    fileName.textContent = file?.name || '尚未选择文件';
    fileSize.textContent = file ? `${byteSize(file.size)} · ${file.size.toLocaleString('zh-CN')} 字节` : '';
  }

  function run() {
    if (worker || mode.value === 'file' && !file) return;
    resetResult();
    try {
      const blob = mode.value === 'file' ? file : new Blob([text.value]);
      const current = new Worker(new URL('./checksum.worker.js', import.meta.url), { type: 'module' });
      worker = current;
      root.setAttribute('aria-busy', 'true');
      progress.hidden = false;
      progress.max = Math.max(1, blob.size);
      progress.value = 0;
      setStatus('正在计算校验值…');
      updateButtons();
      current.onmessage = ({ data }) => {
        if (worker !== current) return;
        if (data.type === 'progress') {
          progress.value = data.loaded;
          const percentage = data.total ? Math.floor(data.loaded / data.total * 100) : 100;
          setStatus(`正在计算… ${percentage}% · ${byteSize(data.loaded)} / ${byteSize(data.total)}`);
        } else if (data.type === 'result') {
          result.value = data.value;
          stopWorker();
          compareExpected();
          setStatus('校验值计算完成。', 'success');
        } else if (data.type === 'error') {
          stopWorker();
          setStatus(`计算失败，请重试。${data.message ? ` ${data.message}` : ''}`, 'error');
        }
      };
      const fail = () => {
        if (worker !== current) return;
        stopWorker();
        setStatus('后台计算失败，请重试。', 'error');
      };
      current.onerror = fail;
      current.onmessageerror = fail;
      current.postMessage({ algorithm: algorithm.value, blob });
    } catch {
      stopWorker();
      setStatus('无法启动校验计算。', 'error');
    }
  }

  mode.addEventListener('change', () => {
    fileSection.hidden = mode.value !== 'file';
    textSection.hidden = mode.value !== 'text';
    resetResult();
  });
  algorithm.addEventListener('change', resetResult);
  chooseFile.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const selected = fileInput.files[0];
    fileInput.value = '';
    if (!selected) return;
    file = selected;
    updateFile();
    resetResult();
  });
  text.addEventListener('input', resetResult);
  expected.addEventListener('input', compareExpected);
  calculate.addEventListener('click', run);
  cancel.addEventListener('click', () => {
    resetResult();
    setStatus('已取消计算。');
  });
  select('.checksum-clear').addEventListener('click', () => {
    file = undefined;
    text.value = '';
    expected.value = '';
    updateFile();
    resetResult();
  });
  copy.addEventListener('click', async () => {
    const ticket = generation;
    try {
      await writeText(result.value);
      if (root.isConnected && ticket === generation) setStatus('已复制校验值。', 'success');
    } catch {
      if (root.isConnected && ticket === generation) setStatus('无法复制校验值。', 'error');
    }
  });

  return {
    focus: () => (mode.value === 'file' ? chooseFile : text).focus(),
    dispose() {
      generation += 1;
      stopWorker();
    },
  };
}

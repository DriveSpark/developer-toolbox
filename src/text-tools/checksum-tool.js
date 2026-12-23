import { Channel, invoke, isTauri, Resource } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { open } from '@tauri-apps/plugin-dialog';
import './utility.css';
import './device-tools.css';

const lengths = { md5: 32, sha1: 40, sha256: 64, sha512: 128 };

function byteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function errorMessage(error) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function closeResource(resource) {
  if (resource) void resource.close().catch(() => {});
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
  const chooseFile = select('.checksum-select-file');
  const filePath = select('.checksum-path');
  const fileName = select('.checksum-file-name');
  const fileSize = select('.checksum-file-size');
  const textSection = select('.checksum-text-section');
  const text = select('.checksum-text');
  const progress = select('.checksum-progress');
  const status = select('.checksum-status');
  const result = select('.checksum-result');
  const uppercase = select('.checksum-uppercase');
  const expected = select('.checksum-expected');
  const verdict = select('.checksum-verdict');
  const copy = select('.checksum-copy');
  const unlisteners = [];
  let file;
  let task;
  let digest = '';
  let generation = 0;
  let selectionGeneration = 0;
  let selecting = false;
  let disposed = false;

  function setStatus(message = '', kind = '') {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function updateButtons() {
    calculate.disabled = Boolean(task) || (mode.value === 'file' && (!file || selecting));
    cancel.hidden = !task;
    copy.disabled = !digest;
    chooseFile.disabled = selecting;
  }

  function renderDigest() {
    result.value = uppercase.checked ? digest.toUpperCase() : digest;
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
    } else if (!digest) {
      verdict.textContent = '等待计算完成后核对。';
    } else if (digest === reference) {
      verdict.textContent = '校验通过，两个校验值一致。';
      verdict.dataset.kind = 'success';
    } else {
      verdict.textContent = '校验失败，两个校验值不同。';
      verdict.dataset.kind = 'error';
    }
  }

  function stopTask() {
    const previous = task;
    task = undefined;
    previous?.worker?.terminate();
    closeResource(previous?.resource);
    root.removeAttribute('aria-busy');
    progress.hidden = true;
    updateButtons();
  }

  function resetResult() {
    generation += 1;
    digest = '';
    renderDigest();
    stopTask();
    setStatus();
    compareExpected();
  }

  function updateFile() {
    filePath.value = file?.path || '';
    filePath.title = filePath.value;
    fileName.hidden = !file;
    fileName.textContent = file?.name || '';
    fileSize.textContent = file ? `${byteSize(file.size)} · ${file.size.toLocaleString('zh-CN')} 字节` : '';
  }

  function isCurrentSelection(ticket) {
    return !disposed && selectionGeneration === ticket;
  }

  function cancelSelection() {
    selectionGeneration += 1;
    selecting = false;
    updateButtons();
  }

  async function selectFile(path) {
    const ticket = ++selectionGeneration;
    selecting = true;
    file = undefined;
    updateFile();
    resetResult();
    setStatus('正在读取文件信息…');
    try {
      const info = await invoke('checksum_file_info', { path });
      if (!isCurrentSelection(ticket)) return;
      file = { path, name: info.name, size: info.size };
      updateFile();
      setStatus();
    } catch (error) {
      if (isCurrentSelection(ticket)) setStatus(`无法选择文件。${errorMessage(error)}`, 'error');
    } finally {
      if (isCurrentSelection(ticket)) {
        selecting = false;
        updateButtons();
      }
    }
  }

  async function pickFile() {
    if (selecting) return;
    const ticket = ++selectionGeneration;
    selecting = true;
    updateButtons();
    try {
      const path = await open({ multiple: false, directory: false, title: '选择要校验的文件' });
      if (isCurrentSelection(ticket) && typeof path === 'string') await selectFile(path);
    } catch (error) {
      if (isCurrentSelection(ticket)) setStatus(`无法打开文件选择窗口。${errorMessage(error)}`, 'error');
    } finally {
      if (isCurrentSelection(ticket)) {
        selecting = false;
        updateButtons();
      }
    }
  }

  function showProgress(current, { loaded, total }) {
    if (task !== current) return;
    progress.max = Math.max(1, total);
    progress.value = loaded;
    if (current.file && file === current.file && file.size !== total) {
      file.size = total;
      updateFile();
    }
    const percentage = total ? Math.floor(loaded / total * 100) : 100;
    setStatus(`正在计算… ${percentage}% · ${byteSize(loaded)} / ${byteSize(total)}`);
  }

  function finish(current, value, error) {
    if (task !== current) return;
    if (error !== undefined) {
      stopTask();
      setStatus(`计算失败，请重试。${errorMessage(error)}`, 'error');
      return;
    }
    digest = value.toLowerCase();
    renderDigest();
    stopTask();
    compareExpected();
    setStatus('校验值计算完成。', 'success');
  }

  async function runFile(current) {
    try {
      const resource = new Resource(await invoke('checksum_create_job', { path: current.file.path }));
      if (task !== current) {
        closeResource(resource);
        return;
      }
      current.resource = resource;
      const onProgress = new Channel((data) => showProgress(current, data));
      const value = await invoke('checksum_run_job', { rid: resource.rid, algorithm: current.algorithm, onProgress });
      finish(current, value);
    } catch (error) {
      finish(current, '', error);
    }
  }

  function runText(current, blob) {
    try {
      const worker = new Worker(new URL('./checksum.worker.js', import.meta.url), { type: 'module' });
      current.worker = worker;
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') showProgress(current, data);
        else if (data.type === 'result') finish(current, data.value);
        else if (data.type === 'error') finish(current, '', data.message || '后台计算失败。');
      };
      const fail = () => finish(current, '', '后台计算失败。');
      worker.onerror = fail;
      worker.onmessageerror = fail;
      worker.postMessage({ algorithm: current.algorithm, blob });
    } catch (error) {
      finish(current, '', error);
    }
  }

  function run() {
    if (task || (mode.value === 'file' && (!file || selecting))) return;
    resetResult();
    const current = { algorithm: algorithm.value, file: mode.value === 'file' ? file : undefined };
    task = current;
    root.setAttribute('aria-busy', 'true');
    const blob = current.file ? undefined : new Blob([text.value]);
    progress.hidden = false;
    progress.max = Math.max(1, current.file?.size ?? blob.size);
    progress.value = 0;
    setStatus('正在计算校验值…');
    updateButtons();
    if (current.file) void runFile(current);
    else runText(current, blob);
  }

  function isDropTarget(position) {
    if (disposed || panel.hidden || mode.value !== 'file') return false;
    const bounds = select('.checksum-input-body').getBoundingClientRect();
    const x = position.x / window.devicePixelRatio;
    const y = position.y / window.devicePixelRatio;
    return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
  }

  function clearDragHighlight() {
    chooseFile.classList.remove('is-drag-over');
  }

  function registerListener(promise) {
    promise.then((unlisten) => {
      if (disposed) return unlisten();
      else unlisteners.push(unlisten);
    }).catch(() => {
      if (!disposed) setStatus('无法启用文件拖放，仍可点击选择文件。', 'error');
    });
  }

  if (isTauri()) {
    registerListener(getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === 'enter' || payload.type === 'over') {
        chooseFile.classList.toggle('is-drag-over', isDropTarget(payload.position));
      } else clearDragHighlight();
    }));
    registerListener(listen('checksum-file-drop', ({ payload }) => {
      clearDragHighlight();
      if (!isDropTarget(payload.position)) return;
      if (payload.paths.length !== 1) {
        setStatus('一次只能拖入一个文件。', 'error');
        return;
      }
      if (!payload.allowed) {
        setStatus('请拖入可访问的普通文件，暂不支持文件夹。', 'error');
        return;
      }
      void selectFile(payload.paths[0]);
    }));
  }

  mode.addEventListener('change', () => {
    cancelSelection();
    clearDragHighlight();
    fileSection.hidden = mode.value !== 'file';
    textSection.hidden = mode.value !== 'text';
    resetResult();
  });
  algorithm.addEventListener('change', resetResult);
  chooseFile.addEventListener('click', pickFile);
  text.addEventListener('input', resetResult);
  expected.addEventListener('input', compareExpected);
  uppercase.addEventListener('change', renderDigest);
  calculate.addEventListener('click', run);
  cancel.addEventListener('click', () => {
    resetResult();
    setStatus('已取消计算。');
  });
  select('.checksum-clear').addEventListener('click', () => {
    cancelSelection();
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
    hide: clearDragHighlight,
    dispose() {
      disposed = true;
      generation += 1;
      cancelSelection();
      stopTask();
      for (const unlisten of unlisteners) void Promise.resolve(unlisten()).catch(() => {});
    },
  };
}

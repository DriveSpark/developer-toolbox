(() => {
  const section = document.querySelector('#shared-files-section');
  const session = section.dataset.session;
  const list = document.querySelector('#shared-files-list');
  const queueList = document.querySelector('#upload-queue');
  const picker = document.querySelector('#file-picker');
  const dropzone = document.querySelector('#file-dropzone');
  const refresh = document.querySelector('#refresh-files');
  const status = document.querySelector('#files-status');
  const files = new Map();
  const queue = [];
  const maxFileBytes = 2 * 1024 ** 3;
  let ready = false;
  let stale = false;
  let refreshing = false;
  let running = false;
  let version = -1;

  function applySnapshot(data) {
    if (data.version < version) return;
    version = data.version;
    files.clear();
    for (const file of data.items) files.set(file.id, file);
    renderFiles();
  }

  function formatSize(size) {
    if (size >= 1024 ** 3) return (size / 1024 ** 3).toFixed(2) + ' GiB';
    if (size >= 1024 ** 2) return (size / 1024 ** 2).toFixed(1) + ' MiB';
    if (size >= 1024) return (size / 1024).toFixed(1) + ' KiB';
    return size + ' B';
  }

  function updateControls() {
    dropzone.disabled = !ready || stale;
    refresh.disabled = refreshing || stale;
    for (const entry of queue) entry.retry.disabled = stale || entry.state !== 'failed' || entry.file.size > maxFileBytes;
  }

  function renderFiles() {
    const fragment = document.createDocumentFragment();
    for (const file of [...files.values()].sort((left, right) => left.id - right.id)) {
      const row = document.createElement('li');
      const info = document.createElement('div');
      const name = document.createElement('strong');
      const size = document.createElement('small');
      const link = document.createElement('a');
      name.textContent = file.name;
      size.textContent = formatSize(file.size);
      info.append(name, size);
      link.className = 'button';
      link.textContent = '下载';
      if (!stale) link.href = '/download/' + file.id + '?session=' + encodeURIComponent(session);
      row.append(info, link);
      fragment.append(row);
    }
    list.replaceChildren(fragment);
  }

  function markStale() {
    if (stale) return;
    stale = true;
    status.textContent = '共享已重新启动，请重新打开共享链接。';
    for (const entry of queue) entry.xhr?.abort();
    renderFiles();
    updateControls();
    window.dispatchEvent(new Event('lan-share-stale'));
  }

  async function get(path) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(path, { signal: controller.signal, cache: 'no-store' });
      const data = response.headers.get('content-type')?.includes('application/json')
        ? await response.json()
        : { message: await response.text() };
      if (data.stale) markStale();
      return { response, data };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function refreshFiles() {
    if (refreshing || stale) return;
    refreshing = true;
    updateControls();
    try {
      const { response, data } = await get('/api/files');
      if (!response.ok) throw Error(data.message || '获取共享文件失败。');
      if (data.session !== session) {
        markStale();
        return;
      }
      applySnapshot(data);
      ready = true;
      status.textContent = files.size ? '' : '暂无共享文件，可上传文件发送到电脑。';
    } catch (error) {
      if (!stale) status.textContent = error.message || '无法获取共享文件，请重试。';
    } finally {
      refreshing = false;
      updateControls();
    }
  }

  function makeId() {
    return [...crypto.getRandomValues(new Uint8Array(16))].map((value) => value.toString(16).padStart(2, '0')).join('');
  }

  function removeEntry(entry) {
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
    entry.row.remove();
  }

  function makeEntry(file) {
    const row = document.createElement('li');
    const info = document.createElement('div');
    const name = document.createElement('strong');
    const detail = document.createElement('small');
    const progress = document.createElement('progress');
    const actions = document.createElement('div');
    actions.className = 'text-actions upload-actions';
    const retry = document.createElement('button');
    retry.className = 'button secondary';
    retry.type = 'button';
    retry.textContent = '重试';
    const cancel = document.createElement('button');
    cancel.className = 'button secondary';
    cancel.type = 'button';
    cancel.textContent = '取消';
    name.textContent = file.name + ' · ' + formatSize(file.size);
    progress.max = Math.max(1, file.size);
    progress.value = 0;
    progress.hidden = true;
    progress.setAttribute('aria-label', file.name + ' 上传进度');
    const entry = { id: makeId(), file, row, detail, progress, retry, cancel, state: 'queued', attempted: false, cancelled: false };
    detail.textContent = '等待上传';
    retry.hidden = true;
    retry.addEventListener('click', () => {
      if (entry.state !== 'failed' || stale || file.size > maxFileBytes) return;
      entry.state = 'queued';
      entry.cancelled = false;
      entry.detail.textContent = '等待重试';
      entry.retry.hidden = true;
      entry.cancel.textContent = '取消';
      void processQueue();
    });
    cancel.addEventListener('click', () => {
      if (entry.state === 'uploading') {
        entry.cancelled = true;
        entry.xhr?.abort();
        entry.cancel.disabled = true;
        entry.detail.textContent = '正在取消…';
      } else removeEntry(entry);
    });
    info.append(name, detail, progress);
    actions.append(retry, cancel);
    row.append(info, actions);
    queueList.append(row);
    return entry;
  }

  function addFiles(selected) {
    if (!ready || stale) return;
    for (const file of selected) {
      const entry = makeEntry(file);
      queue.push(entry);
      if (file.size > maxFileBytes) {
        entry.state = 'failed';
        entry.detail.textContent = '单个文件最大支持 2 GiB';
        entry.cancel.textContent = '移除';
      }
    }
    updateControls();
    void processQueue();
  }

  function upload(entry) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      entry.xhr = xhr;
      xhr.upload.addEventListener('progress', (event) => {
        entry.progress.value = event.loaded;
        if (entry.file.size && event.loaded >= entry.file.size) {
          entry.detail.textContent = '正在保存到电脑…';
        } else if (event.lengthComputable) {
          entry.detail.textContent = '上传中 ' + Math.round(event.loaded / Math.max(1, event.total) * 100) + '%';
        } else {
          entry.detail.textContent = '已上传 ' + formatSize(event.loaded);
        }
      });
      xhr.addEventListener('load', () => {
        let data;
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          data = { message: xhr.responseText };
        }
        if (data.stale) markStale();
        if (xhr.status >= 200 && xhr.status < 300 && data.item) resolve(data);
        else {
          const error = Error(data.message || '上传失败，请重试。');
          error.removed = xhr.status === 410;
          reject(error);
        }
      });
      xhr.addEventListener('error', () => reject(Error('未收到上传结果，重试时会先确认是否已保存。')));
      xhr.addEventListener('abort', () => reject(Error('已取消上传，重试时会先确认接收结果。')));
      xhr.open('POST', '/api/files/upload');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-Share-Session', session);
      xhr.setRequestHeader('X-Upload-Id', entry.id);
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(entry.file.name));
      xhr.setRequestHeader('X-File-Size', String(entry.file.size));
      xhr.send(entry.file);
    });
  }

  async function checkPrevious(entry) {
    const result = await get('/api/files/upload/' + entry.id + '?session=' + encodeURIComponent(session));
    if (result.response.ok && result.data.item) return result.data;
    if (result.response.status === 404) return null;
    const error = Error(result.data.message || '无法确认先前的上传，请稍后重试。');
    error.removed = result.response.status === 410;
    throw error;
  }

  async function processQueue() {
    if (running || stale) return;
    running = true;
    try {
      let entry;
      while (!stale && (entry = queue.find((item) => item.state === 'queued'))) {
        entry.state = 'uploading';
        entry.progress.hidden = false;
        entry.progress.value = 0;
        entry.detail.textContent = entry.attempted ? '正在确认先前的上传…' : '正在上传…';
        try {
          let receipt = entry.attempted ? await checkPrevious(entry) : null;
          if (!receipt) {
            if (entry.cancelled || stale) throw Error('上传已取消。');
            entry.attempted = true;
            receipt = await upload(entry);
          }
          applySnapshot(receipt);
          status.textContent = '已上传 ' + receipt.item.name + '。';
          removeEntry(entry);
        } catch (error) {
          entry.state = 'failed';
          entry.detail.textContent = error.message || '上传失败，请重试。';
          entry.progress.hidden = true;
          entry.retry.hidden = Boolean(error.removed);
          if (error.removed) entry.detail.textContent += ' 如需共享，请重新选择文件。';
          entry.cancel.textContent = '移除';
          entry.cancel.disabled = false;
          updateControls();
        } finally {
          entry.xhr = undefined;
        }
      }
    } finally {
      running = false;
      updateControls();
    }
  }

  picker.addEventListener('change', () => {
    addFiles(picker.files);
    picker.value = '';
  });
  dropzone.addEventListener('click', () => picker.click());
  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (!dropzone.disabled) dropzone.classList.add('is-drag-over');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-drag-over'));
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-drag-over');
    if (dropzone.disabled) return;
    const items = Array.from(event.dataTransfer.items || []).filter((item) => item.kind === 'file');
    if (items.length) {
      let folders = 0;
      const selected = [];
      for (const item of items) {
        if (item.webkitGetAsEntry?.()?.isDirectory) {
          folders += 1;
        } else {
          const file = item.getAsFile();
          if (file) selected.push(file);
        }
      }
      addFiles(selected);
      if (folders) status.textContent = '已跳过文件夹，请选择其中的文件上传。';
    } else addFiles(event.dataTransfer.files);
  });
  document.addEventListener('dragover', (event) => {
    if (Array.from(event.dataTransfer?.types || []).includes('Files')) event.preventDefault();
  });
  document.addEventListener('drop', (event) => {
    if (Array.from(event.dataTransfer?.types || []).includes('Files')) event.preventDefault();
  });
  refresh.addEventListener('click', () => void refreshFiles());
  window.addEventListener('lan-share-stale', markStale);
  void refreshFiles();
})();

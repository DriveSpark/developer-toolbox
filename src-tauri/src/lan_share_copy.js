const section = document.querySelector('#shared-text-section');
const list = document.querySelector('#shared-text-list');
const status = document.querySelector('#texts-status');
const refresh = document.querySelector('#refresh-texts');
const add = document.querySelector('#add-text');
const newText = document.querySelector('#new-text');
const newValue = document.querySelector('#new-text-value');
const submit = document.querySelector('#submit-text');
const cancel = document.querySelector('#cancel-text');
const newStatus = document.querySelector('#new-text-status');
const session = section.dataset.session;
const rows = new Map();
let busy = false;
let ready = false;
let stale = false;
let requestId;

function isDirty(row) {
  return row.textarea.value !== row.savedValue;
}

function updateControls() {
  const locked = busy || stale || !ready;
  refresh.disabled = busy || stale;
  add.disabled = locked || !newText.hidden;
  newValue.readOnly = locked;
  submit.disabled = locked || newValue.value.length === 0;
  cancel.disabled = busy;
  for (const row of rows.values()) {
    row.textarea.readOnly = locked;
    row.save.disabled = locked || row.removed || !isDirty(row) || Boolean(row.remote);
    row.latest.hidden = !row.remote && !row.removed;
    row.latest.textContent = row.removed ? '关闭草稿' : '读取最新版';
    row.latest.disabled = locked;
    if (stale || row.removed) row.download.removeAttribute('href');
  }
}

function setBusy(value) {
  busy = value;
  updateControls();
}

function markStale() {
  if (stale) return;
  stale = true;
  status.textContent = '共享已重新启动。请复制需要保留的输入，再重新打开共享链接。';
  updateControls();
  window.dispatchEvent(new Event('lan-share-stale'));
}

async function request(path, payload) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  const options = { signal: controller.signal, mode: 'cors', cache: 'no-store' };
  if (payload) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify({ session, ...payload });
  }
  try {
    const response = await fetch(path, options);
    const data = response.headers.get('content-type')?.includes('application/json')
      ? await response.json()
      : { message: await response.text() };
    if (data.stale) markStale();
    return { ok: response.ok, data };
  } finally {
    clearTimeout(timeout);
  }
}

function selectAndCopy(textarea) {
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

async function copyText(row) {
  let copied = false;
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(row.textarea.value);
      copied = true;
    } catch {
      // Continue with the selection-based fallback.
    }
  }
  if (!copied) copied = selectAndCopy(row.textarea);
  const message = copied ? '已复制文本。' : '已选中文本，请手动复制。';
  row.status.textContent = row.removed ? message + ' 该共享文本已被移除。' : row.remote
    ? message + ' 此文本已被其他设备更新，可读取最新版。'
    : isDirty(row) ? message + ' 当前修改尚未保存。' : message;
}

function applyItem(row, item, message = '') {
  row.revision = item.revision;
  row.textarea.value = item.value;
  row.savedValue = row.textarea.value;
  row.remote = undefined;
  row.status.textContent = message;
}

function showConflict(row, item) {
  row.remote = item;
  row.status.textContent = '此文本已被其他设备修改，当前输入已保留。读取最新版前可以先复制你的修改。';
}

function removeRow(row) {
  rows.delete(row.id);
  row.node.remove();
}

function markRemoved(row) {
  if (!isDirty(row)) {
    removeRow(row);
    return;
  }
  row.removed = true;
  row.remote = undefined;
  row.status.textContent = '该文本已被共享方移除，当前草稿已保留。可复制后通过「添加文本」重新提交。';
}

function syncItem(item) {
  const current = rows.get(item.id);
  if (current) {
    if (current.removed) return;
    if (item.revision <= current.revision || item.revision < (current.remote?.revision ?? 0)) return;
    if (isDirty(current)) showConflict(current, item);
    else applyItem(current, item);
    return;
  }
  const node = document.querySelector('#shared-text-template').content.firstElementChild.cloneNode(true);
  const row = {
    id: item.id,
    node,
    textarea: node.querySelector('textarea'),
    save: node.querySelector('.save-text'),
    latest: node.querySelector('.load-latest'),
    download: node.querySelector('.download-text'),
    status: node.querySelector('.copy-status'),
  };
  const label = '文本 ' + (item.id + 1);
  node.dataset.id = String(item.id);
  node.querySelector('h3').textContent = label;
  row.textarea.setAttribute('aria-label', label);
  row.download.href = '/download/text/' + item.id + '?session=' + encodeURIComponent(session);
  row.textarea.addEventListener('input', () => {
    if (row.removed) markRemoved(row);
    else if (row.remote) showConflict(row, row.remote);
    else row.status.textContent = isDirty(row) ? '有未保存的修改。' : '';
    updateControls();
  });
  row.save.addEventListener('click', () => void saveText(row));
  row.latest.addEventListener('click', () => {
    if (row.removed) removeRow(row);
    else if (row.remote) applyItem(row, row.remote, '已读取最新版。');
    updateControls();
  });
  node.querySelector('.copy-text').addEventListener('click', () => void copyText(row));
  applyItem(row, item);
  const next = [...list.children].find((child) => Number(child.dataset.id) > item.id);
  list.insertBefore(node, next ?? null);
  rows.set(item.id, row);
}

async function refreshTexts() {
  if (busy || stale) return;
  setBusy(true);
  status.textContent = '正在刷新共享文本…';
  try {
    const { ok, data } = await request('/api/texts');
    if (!ok) {
      status.textContent = data.message || '获取共享文本失败，请重试。';
      return;
    }
    if (data.session !== session) {
      markStale();
      return;
    }
    const live = new Set(data.items.map((item) => item.id));
    for (const row of rows.values()) {
      if (!live.has(row.id)) markRemoved(row);
    }
    for (const item of data.items) syncItem(item);
    ready = true;
    status.textContent = rows.size ? '' : '暂无共享文本，点击「添加文本」即可发送。';
  } catch {
    status.textContent = '无法获取共享文本，请确认共享服务仍在运行后重试。';
  } finally {
    setBusy(false);
  }
}

async function saveText(row) {
  if (busy || stale || row.removed || row.remote || !isDirty(row)) return;
  const value = row.textarea.value;
  setBusy(true);
  row.status.textContent = '正在保存…';
  try {
    const { ok, data } = await request('/api/texts/' + row.id, { revision: row.revision, value });
    if (ok) applyItem(row, data.item, '已保存修改。');
    else if (data.removed) markRemoved(row);
    else if (data.item) showConflict(row, data.item);
    else row.status.textContent = data.message || '保存失败，当前修改已保留。';
  } catch {
    row.status.textContent = '未收到保存结果，当前修改已保留，可以重试。';
  } finally {
    setBusy(false);
  }
}

function makeRequestId() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((value) => value.toString(16).padStart(2, '0')).join('');
}

function closeNewText() {
  newValue.value = '';
  newStatus.textContent = '';
  newText.hidden = true;
  requestId = undefined;
  updateControls();
}

async function submitText() {
  if (busy || stale || !ready || !newValue.value.length) return;
  setBusy(true);
  newStatus.textContent = '正在提交…';
  try {
    const { ok, data } = await request('/api/texts', { requestId, value: newValue.value });
    if (ok) {
      syncItem(data.item);
      closeNewText();
      status.textContent = '已添加文本 ' + (data.item.id + 1) + '。';
    } else if (data.removed) {
      requestId = makeRequestId();
      newStatus.textContent = '此前提交的文本已被共享方移除，当前输入已保留。再次点击提交可添加新文本。';
    } else if (data.item) {
      syncItem(data.item);
      requestId = makeRequestId();
      newStatus.textContent = (data.message || '此前的提交已保存。') + ' 再次点击提交可添加当前文本。';
    } else newStatus.textContent = data.message || '提交失败，当前输入已保留。';
  } catch {
    newStatus.textContent = '未收到提交结果，当前输入已保留，可以重试。';
  } finally {
    setBusy(false);
  }
}

refresh.addEventListener('click', () => void refreshTexts());
add.addEventListener('click', () => {
  requestId = makeRequestId();
  newText.hidden = false;
  updateControls();
  newValue.focus();
});
newValue.addEventListener('input', updateControls);
submit.addEventListener('click', () => void submitText());
cancel.addEventListener('click', closeNewText);
window.addEventListener('lan-share-stale', markStale);
void refreshTexts();

import { Channel, invoke, isTauri, Resource } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { open } from '@tauri-apps/plugin-dialog';
import QRCode from 'qrcode';
import './text-tools/utility.css';
import './text-tools/device-tools.css';
import './text-tools/lan-share.css';

function formatSize(size) {
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(2)} GiB`;
  if (size >= 1024 ** 2) return `${(size / 1024 ** 2).toFixed(1)} MiB`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${size} B`;
}

function errorMessage(error) {
  return (error && typeof error.message === 'string' ? error.message : String(error)).slice(0, 300);
}

function closeResource(resource) {
  if (resource) void resource.close().catch(() => {});
}

export function createLanShareTool(panel) {
  panel.append(document.querySelector('#lan-share-tool-template').content.cloneNode(true));
  const root = panel.querySelector('.lan-share-tool');
  const select = (selector) => root.querySelector(selector);
  const ip = select('.lan-share-ip');
  const port = select('.lan-share-port');
  const refresh = select('.lan-share-refresh');
  const start = select('.lan-share-start');
  const stop = select('.lan-share-stop');
  const link = select('.lan-share-link');
  const copy = select('.lan-share-copy');
  const qr = select('.lan-share-qr');
  const qrCanvas = select('.lan-share-qr-canvas');
  const state = select('.lan-share-state');
  const status = select('.lan-share-status');
  const clearFiles = select('.lan-share-clear-files');
  const clearText = select('.lan-share-clear-text');
  const addText = select('.lan-share-add-text');
  const add = select('.lan-share-add');
  const fileSection = select('.lan-share-files');
  const receiveDir = select('.lan-share-receive-dir');
  const list = select('.lan-share-file-list');
  const empty = select('.lan-share-empty');
  const textList = select('.lan-share-text-list');
  const unlisteners = [];
  let files = [];
  let texts = [{ value: '' }];
  let phase = 'idle';
  let current;
  let picking = false;
  let dropPending = false;
  let fileMutation;
  let textMutation;
  let refreshing = false;
  let disposed = false;

  function setStatus(message = '', kind = '') {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  const canEdit = () => phase === 'idle' || phase === 'sharing';
  const fileBusy = () => picking || dropPending || Boolean(fileMutation);
  const stillEditing = (session) => !disposed && current === session && canEdit();
  const newTextDraft = () => ({ value: '', savedValue: '' });
  const isDirty = (text) => text.value !== (text.savedValue ?? '');

  function updateControls() {
    const settingsLocked = phase !== 'idle';
    const contentsLocked = !canEdit();
    const sharing = phase === 'sharing';
    ip.disabled = settingsLocked || refreshing || !ip.value;
    port.disabled = settingsLocked;
    refresh.disabled = settingsLocked || refreshing;
    add.disabled = contentsLocked || fileBusy();
    clearFiles.disabled = contentsLocked || fileBusy() || !files.length;
    addText.disabled = contentsLocked || Boolean(textMutation);
    clearText.disabled = contentsLocked || Boolean(textMutation) || (texts.length === 1 && texts[0].id === undefined && !texts[0].value.length);
    for (const text of texts) {
      if (!text.view) continue;
      const locked = contentsLocked || Boolean(textMutation);
      text.view.textarea.readOnly = locked;
      text.view.remove.disabled = locked;
      text.view.save.hidden = !sharing;
      text.view.save.disabled = locked || Boolean(text.remote) || !isDirty(text);
      text.view.latest.hidden = !sharing || !text.remote;
      text.view.latest.disabled = locked;
    }
    for (const button of list.querySelectorAll('button')) button.disabled = contentsLocked || fileBusy();
    start.disabled = settingsLocked || refreshing || fileBusy() || Boolean(textMutation) || !ip.value;
    start.hidden = phase === 'sharing' || phase === 'stopping';
    start.textContent = phase === 'starting' ? '正在启动…' : '开始共享';
    stop.hidden = !start.hidden;
    stop.disabled = phase === 'stopping';
    stop.textContent = phase === 'stopping' ? '正在停止…' : '停止共享';
    copy.disabled = phase !== 'sharing' || !link.value;
    qr.hidden = phase !== 'sharing' || !current?.qrReady;
    state.dataset.active = String(phase === 'sharing');
    state.textContent = { idle: '尚未共享', starting: '启动中', sharing: '共享中', stopping: '停止中' }[phase];
  }

  function renderFiles() {
    const content = document.createDocumentFragment();
    for (const file of files) {
      const row = document.createElement('li');
      const details = document.createElement('div');
      const name = document.createElement('strong');
      const info = document.createElement('small');
      name.textContent = file.name;
      info.textContent = `${formatSize(file.size)} · ${file.path}`;
      details.append(name, info);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '移除';
      remove.setAttribute('aria-label', `移除 ${file.name}`);
      remove.title = '从共享列表移除，保留电脑中的文件';
      remove.addEventListener('click', () => void removeFiles(file));
      row.append(details, remove);
      content.append(row);
    }
    list.replaceChildren(content);
    empty.hidden = files.length > 0;
    updateControls();
  }

  function mergeFiles(items) {
    const before = files.length;
    const merged = new Map(files.map((file) => [file.path, file]));
    for (const item of items) merged.set(item.path, item);
    files = [...merged.values()];
    renderFiles();
    return files.length - before;
  }

  function applyFileSnapshot(session, snapshot) {
    if (!snapshot || snapshot.version <= session.fileVersion) return false;
    session.fileVersion = snapshot.version;
    files = snapshot.files;
    renderFiles();
    return true;
  }

  async function removeFiles(file) {
    if (!canEdit() || fileBusy()) return;
    if (phase === 'idle') {
      files = file ? files.filter((item) => item !== file) : [];
      renderFiles();
      setStatus(file ? '已移除文件。' : '已清空文件列表。', 'success');
      return;
    }
    const session = current;
    const operation = {};
    fileMutation = operation;
    updateControls();
    try {
      const snapshot = await invoke('lan_share_remove_files', { rid: session.resource.rid, id: file?.id ?? null });
      if (!stillEditing(session)) return;
      applyFileSnapshot(session, snapshot);
      setStatus(file ? '已移除共享文件，原文件已保留。' : '已清空共享文件，原文件已保留。', 'success');
    } catch (error) {
      if (stillEditing(session)) setStatus(`无法移除共享文件。${errorMessage(error)}`, 'error');
    } finally {
      if (fileMutation === operation) fileMutation = undefined;
      if (!disposed) updateControls();
    }
  }

  function ensureTextDraft() {
    if (!texts.length) texts.push({ ...newTextDraft(), placeholder: true });
  }

  function createTextView(text) {
    const row = document.createElement('section');
    row.className = 'lan-share-text-item';
    const heading = document.createElement('div');
    heading.className = 'lan-share-text-heading';
    const title = document.createElement('strong');
    const actions = document.createElement('div');
    actions.className = 'codec-actions';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'utility-primary lan-share-text-save';
    save.textContent = '保存修改';
    save.addEventListener('click', () => void saveText(text));
    const latest = document.createElement('button');
    latest.type = 'button';
    latest.textContent = '读取最新版';
    latest.addEventListener('click', () => {
      if (text.remote && phase === 'sharing' && !textMutation) {
        applyTextItem(text, text.remote, '已读取最新版。');
        renderTexts();
      }
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '移除';
    remove.addEventListener('click', () => void removeTexts(text));
    actions.append(latest, save, remove);
    heading.append(title, actions);
    const textarea = document.createElement('textarea');
    textarea.className = 'lan-share-text';
    textarea.placeholder = '输入或粘贴要共享的文本';
    textarea.spellcheck = false;
    textarea.autocomplete = 'off';
    textarea.rows = 4;
    const note = document.createElement('small');
    note.className = 'lan-share-text-note';
    note.setAttribute('role', 'status');
    textarea.addEventListener('input', () => {
      text.value = textarea.value;
      text.placeholder = false;
      if (phase === 'sharing') {
        text.note = text.remote
          ? '此文本已被其他设备修改，当前输入已保留。'
          : isDirty(text) ? '有未保存的修改。' : '';
      }
      note.textContent = text.note || '';
      updateControls();
    });
    row.append(heading, textarea, note);
    return { row, title, textarea, save, latest, remove, note };
  }

  function renderTexts() {
    ensureTextDraft();
    const activeNodes = new Set();
    for (const text of texts) {
      text.view ??= createTextView(text);
      activeNodes.add(text.view.row);
    }
    for (const child of [...textList.children]) {
      if (!activeNodes.has(child)) child.remove();
    }
    for (const [index, text] of texts.entries()) {
      const view = text.view;
      const label = phase === 'sharing'
        ? text.id === undefined ? '新文本' : '文本 ' + (text.id + 1)
        : '文本 ' + (index + 1);
      view.title.textContent = label;
      view.save.textContent = text.id === undefined ? '提交文本' : '保存修改';
      view.remove.setAttribute('aria-label', '移除' + label);
      view.textarea.setAttribute('aria-label', label);
      if (view.textarea.value !== text.value) view.textarea.value = text.value;
      view.note.textContent = text.note || '';
      if (textList.children[index] !== view.row) {
        textList.insertBefore(view.row, textList.children[index] ?? null);
      }
    }
    updateControls();
  }

  function applyTextItem(text, item, note = '') {
    text.id = item.id;
    text.revision = item.revision;
    text.value = item.value;
    text.savedValue = item.value;
    text.remote = undefined;
    text.placeholder = false;
    text.note = note;
  }

  function receiveFile(session, snapshot) {
    if (disposed || current !== session || session.ended) return;
    if (applyFileSnapshot(session, snapshot)) setStatus('已收到其他设备上传的文件。', 'success');
  }

  function receiveText(session, item) {
    if (disposed || current !== session || session.ended) return;
    if (!session.textReady) {
      session.pendingTexts.push(item);
      return;
    }
    if (session.removed.has(item.id) || (session.revisions.get(item.id) ?? 0) >= item.revision) return;
    session.revisions.set(item.id, item.revision);
    let existing = texts.find((text) => text.id === item.id);
    if (existing && isDirty(existing) && existing.value !== item.value) {
      existing.remote = item;
      existing.note = '此文本已被其他设备修改，当前输入已保留。';
    } else if (existing) {
      applyTextItem(existing, item);
    } else {
      if (texts.length === 1 && texts[0].placeholder && !texts[0].value.length) texts = [];
      existing = newTextDraft();
      applyTextItem(existing, item);
      const position = texts.findIndex((text) => text.id === undefined || text.id > item.id);
      if (position < 0) texts.push(existing);
      else texts.splice(position, 0, existing);
    }
    renderTexts();
    setStatus('收到其他设备提交的文本 ' + (item.id + 1) + '。', 'success');
  }

  function newRequestId() {
    return [...crypto.getRandomValues(new Uint8Array(16))].map((value) => value.toString(16).padStart(2, '0')).join('');
  }

  async function saveText(text) {
    if (phase !== 'sharing' || textMutation || text.remote || !isDirty(text)) return;
    const session = current;
    const operation = {};
    textMutation = operation;
    if (text.id === undefined) text.requestId ??= newRequestId();
    text.note = '正在保存…';
    renderTexts();
    try {
      const item = await invoke('lan_share_save_text', {
        rid: session.resource.rid,
        id: text.id ?? null,
        revision: text.revision ?? null,
        requestId: text.requestId ?? null,
        value: text.value,
      });
      if (!stillEditing(session)) return;
      // A browser can modify the saved item before this invocation returns.
      const duplicate = texts.find((entry) => entry !== text && entry.id === item.id);
      const newer = [text.remote, duplicate?.remote, duplicate && {
        id: duplicate.id, revision: duplicate.revision, value: duplicate.savedValue,
      }].filter((entry) => entry && entry.revision > item.revision)
        .sort((left, right) => right.revision - left.revision)[0];
      if (duplicate) texts = texts.filter((entry) => entry !== duplicate);
      applyTextItem(text, newer ?? item, newer ? '已保存，其他设备随后更新了文本。' : '已保存至共享。');
      session.revisions.set(item.id, Math.max(session.revisions.get(item.id) ?? 0, text.revision));
      text.requestId = undefined;
    } catch (error) {
      if (!stillEditing(session)) return;
      if (error?.removed) {
        if (text.id !== undefined) session.removed.add(text.id);
        text.id = undefined;
        text.revision = undefined;
        text.savedValue = '';
        text.remote = undefined;
        text.requestId = newRequestId();
        text.note = '原共享文本已被移除，可将当前内容保存为新文本。';
      } else if (error?.item && text.id !== undefined) {
        if (!text.remote || error.item.revision > text.remote.revision) text.remote = error.item;
        text.note = '此文本已被其他设备修改，当前输入已保留。';
      } else if (error?.item) {
        receiveText(session, error.item);
        text.requestId = newRequestId();
        text.note = '此前提交已保存，再次保存可添加当前文本。';
      } else {
        text.note = '保存失败：' + errorMessage(error);
      }
    } finally {
      if (textMutation === operation) textMutation = undefined;
      if (stillEditing(session)) renderTexts();
    }
  }

  async function removeTexts(text) {
    if (!canEdit() || textMutation) return;
    if (phase === 'idle' || (text && text.id === undefined)) {
      texts = text ? texts.filter((item) => item !== text) : [];
      ensureTextDraft();
      renderTexts();
      setStatus(text ? '已移除文本。' : '已清空文本。', 'success');
      return;
    }
    const session = current;
    const operation = {};
    textMutation = operation;
    updateControls();
    try {
      const removed = await invoke('lan_share_remove_texts', { rid: session.resource.rid, id: text?.id ?? null });
      if (!stillEditing(session)) return;
      for (const item of removed) {
        session.removed.add(item.id);
        session.revisions.set(item.id, item.revision);
      }
      texts = texts.filter((item) => item.id === undefined ? Boolean(text) : !session.removed.has(item.id));
      ensureTextDraft();
      renderTexts();
      setStatus(text ? '已移除共享文本。' : '已清空共享文本。', 'success');
    } catch (error) {
      if (stillEditing(session)) setStatus('无法移除共享文本。' + errorMessage(error), 'error');
    } finally {
      if (textMutation === operation) textMutation = undefined;
      if (!disposed) updateControls();
    }
  }

  function applyFinalState(snapshot, session) {
    let extra = [];
    if (snapshot.texts) {
      if (session.textReady) {
        const items = snapshot.texts.items;
        const finalById = new Map(items.map((item) => [item.id, item]));
        const finalByRequest = new Map(items.filter((item) => item.requestId).map((item) => [item.requestId, item]));
        extra = texts.filter((text) => isDirty(text) && !text.placeholder && (
          text.id === undefined ? finalByRequest.get(text.requestId)?.value !== text.value
            : finalById.get(text.id)?.value !== text.value
        )).map((text) => text.value);
      }
      texts = [...snapshot.texts.drafts, ...extra].map((value) => ({ value }));
      ensureTextDraft();
    } else {
      texts = texts.map((text) => ({ value: text.value }));
    }
    if (snapshot.fileSnapshot) files = snapshot.fileSnapshot.files;
    return extra.length;
  }

  async function refreshAddresses() {
    if (phase !== 'idle' || refreshing) return;
    refreshing = true;
    const previous = ip.value;
    updateControls();
    try {
      const addresses = await invoke('lan_share_interfaces');
      if (disposed) return;
      const options = addresses.map(({ ip: address, name }) => {
        const option = new Option(name ? `${address} · ${name}` : address, address);
        option.title = option.textContent;
        return option;
      });
      ip.replaceChildren(...(options.length ? options : [new Option('未找到可用的 IPv4 地址', '')]));
      if (addresses.some((entry) => entry.ip === previous)) ip.value = previous;
      if (!options.length) setStatus('未找到可用网络地址，请连接网络后刷新。', 'error');
      else setStatus();
    } catch (error) {
      if (!disposed) {
        ip.replaceChildren(new Option('获取地址失败', ''));
        setStatus(`获取本机 IP 失败。${errorMessage(error)}`, 'error');
      }
    } finally {
      refreshing = false;
      if (!disposed) updateControls();
    }
  }

  async function pickFiles() {
    if (!canEdit() || fileBusy()) return;
    const session = current;
    picking = true;
    updateControls();
    try {
      const selected = await open({ multiple: true, directory: false, title: '选择要共享的文件' });
      if (!stillEditing(session) || !selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (session) {
        const snapshot = await invoke('lan_share_add_files', { rid: session.resource.rid, paths });
        if (!stillEditing(session)) return;
        applyFileSnapshot(session, snapshot);
        setStatus(snapshot.added ? `已添加 ${snapshot.added} 个共享文件。` : '所选文件已在共享列表中。', 'success');
      } else {
        const items = await invoke('lan_share_files_info', { paths });
        if (!stillEditing(session)) return;
        mergeFiles(items);
        setStatus();
      }
    } catch (error) {
      if (stillEditing(session)) setStatus(`无法选择共享文件。${errorMessage(error)}`, 'error');
    } finally {
      picking = false;
      if (!disposed) updateControls();
    }
  }

  function isDropTarget(position) {
    if (disposed || panel.hidden || !canEdit() || fileBusy()) return false;
    const bounds = fileSection.getBoundingClientRect();
    const x = position.x / window.devicePixelRatio;
    const y = position.y / window.devicePixelRatio;
    return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
  }

  function clearDragHighlight() {
    add.classList.remove('is-drag-over');
  }

  function registerListener(promise) {
    promise.then((unlisten) => {
      if (disposed) return unlisten();
      unlisteners.push(unlisten);
    }).catch(() => {
      if (!disposed) setStatus('无法启用文件拖放，仍可点击选择文件。', 'error');
    });
  }

  async function acceptDrop(id) {
    const session = current;
    dropPending = true;
    updateControls();
    try {
      const result = await invoke('lan_share_accept_drop', { id });
      if (!stillEditing(session)) return;
      let message;
      if (session) {
        if (result.files.length) {
          const snapshot = await invoke('lan_share_add_files', { rid: session.resource.rid, paths: result.files.map((file) => file.path) });
          if (!stillEditing(session)) return;
          applyFileSnapshot(session, snapshot);
          message = snapshot.added ? `已添加 ${snapshot.added} 个共享文件。` : '所选文件已在共享列表中。';
        } else message = '没有可添加的文件。';
      } else {
        message = `已添加 ${mergeFiles(result.files)} 个文件。`;
      }
      setStatus(result.rejected ? `${message} ${result.rejected} 项无法添加（仅支持可访问的普通文件）。` : message,
        result.rejected ? 'error' : 'success');
    } catch (error) {
      if (stillEditing(session)) setStatus(`无法添加拖入的文件。${errorMessage(error)}`, 'error');
    } finally {
      dropPending = false;
      if (!disposed) updateControls();
    }
  }

  if (isTauri()) {
    registerListener(getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === 'enter' || payload.type === 'over') {
        add.classList.toggle('is-drag-over', isDropTarget(payload.position));
      } else clearDragHighlight();
    }));
    registerListener(listen('lan-share-file-drop', ({ payload }) => {
      clearDragHighlight();
      if (isDropTarget(payload.position)) void acceptDrop(payload.id);
    }));
  }

  function clearSession(message = '', kind = '') {
    current = undefined;
    phase = 'idle';
    fileMutation = undefined;
    textMutation = undefined;
    link.value = '';
    qrCanvas.width = qrCanvas.height = 1;
    setStatus(message, kind);
    renderFiles();
    renderTexts();
  }

  async function renderQr(session) {
    const canvas = document.createElement('canvas');
    try {
      await QRCode.toCanvas(canvas, link.value, { width: 256, margin: 4, errorCorrectionLevel: 'M' });
      if (disposed || current !== session || phase !== 'sharing') return;
      qrCanvas.width = canvas.width;
      qrCanvas.height = canvas.height;
      qrCanvas.getContext('2d').drawImage(canvas, 0, 0);
      session.qrReady = true;
      updateControls();
    } catch {
      if (current === session && !disposed && phase === 'sharing') {
        setStatus('二维码生成失败，仍可复制共享链接。', 'error');
      }
    }
  }

  async function startSharing() {
    if (start.disabled || phase !== 'idle') return;
    const portNumber = Number(port.value);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      setStatus('请输入有效的端口（1—65535）。', 'error');
      return;
    }
    const session = { revisions: new Map(), removed: new Set(), fileVersion: -1, pendingTexts: [], textReady: false };
    current = session;
    phase = 'starting';
    setStatus();
    updateControls();
    const onEnded = new Channel((ended) => {
      if (current !== session || disposed) return;
      session.ended = ended;
      if (phase === 'sharing') {
        const drafts = applyFinalState(ended, session);
        closeResource(session.resource);
        clearSession(`共享服务已停止。${errorMessage(ended.error)}${drafts ? ` 已保留 ${drafts} 条未提交草稿。` : ''}`, 'error');
      }
    });
    const onTextChanged = new Channel((item) => receiveText(session, item));
    const onFileReceived = new Channel((file) => receiveFile(session, file));
    try {
      const info = await invoke('lan_share_start', {
        ip: ip.value,
        port: portNumber,
        paths: files.map((file) => file.path),
        texts: texts.map((text) => text.value),
        onEnded,
        onTextChanged,
        onFileReceived,
      });
      session.resource = new Resource(info.rid);
      if (disposed || current !== session) {
        closeResource(session.resource);
        return;
      }
      if (session.ended) {
        const drafts = applyFinalState(session.ended, session);
        closeResource(session.resource);
        clearSession(`共享服务已停止。${errorMessage(session.ended.error)}${drafts ? ` 已保留 ${drafts} 条未提交草稿。` : ''}`, 'error');
        return;
      }
      applyFileSnapshot(session, info.fileSnapshot);
      texts = info.texts.map((item) => {
        const text = newTextDraft();
        applyTextItem(text, item);
        session.revisions.set(item.id, item.revision);
        return text;
      });
      ensureTextDraft();
      link.value = info.url;
      port.value = String(info.port);
      if (info.port !== portNumber) setStatus(`端口 ${portNumber} 不可用，已自动使用 ${info.port}。`, 'success');
      receiveDir.querySelector('span').textContent = info.receiveDir;
      receiveDir.hidden = false;
      phase = 'sharing';
      session.textReady = true;
      renderTexts();
      for (const item of session.pendingTexts) receiveText(session, item);
      session.pendingTexts = [];
      void renderQr(session);
    } catch (error) {
      if (current === session && !disposed) clearSession(`无法开始共享。${errorMessage(error)}`, 'error');
    }
  }

  async function stopSharing() {
    if (phase !== 'sharing' || !current?.resource) return;
    const session = current;
    phase = 'stopping';
    updateControls();
    try {
      const snapshot = await invoke('lan_share_stop', { rid: session.resource.rid });
      if (current === session && !disposed) {
        const drafts = applyFinalState(snapshot, session);
        clearSession(`共享已停止。${drafts ? ` 已保留 ${drafts} 条未提交草稿。` : ''}`, 'success');
      }
    } catch (error) {
      if (current !== session || disposed) return;
      if (session.ended) {
        const drafts = applyFinalState(session.ended, session);
        closeResource(session.resource);
        clearSession(`共享服务已停止。${errorMessage(session.ended.error)}${drafts ? ` 已保留 ${drafts} 条未提交草稿。` : ''}`, 'error');
        return;
      }
      phase = 'sharing';
      setStatus(`停止共享失败，请重试。${errorMessage(error)}`, 'error');
      updateControls();
      if (!session.qrReady) void renderQr(session);
    }
  }

  ip.addEventListener('change', updateControls);
  add.addEventListener('click', pickFiles);
  addText.addEventListener('click', () => {
    if (!canEdit() || textMutation) return;
    texts.push(newTextDraft());
    renderTexts();
    textList.querySelector('.lan-share-text-item:last-child textarea').focus();
  });
  refresh.addEventListener('click', refreshAddresses);
  clearFiles.addEventListener('click', () => void removeFiles());
  clearText.addEventListener('click', () => void removeTexts());
  start.addEventListener('click', startSharing);
  stop.addEventListener('click', stopSharing);
  async function copyLink() {
    if (phase !== 'sharing' || !link.value) return;
    const session = current;
    try {
      await writeText(link.value);
      if (current === session && !disposed) setStatus('已复制共享链接。', 'success');
    } catch {
      if (current === session && !disposed) setStatus('无法复制链接，请手动选中地址复制。', 'error');
    }
  }
  copy.addEventListener('click', copyLink);
  qr.addEventListener('click', copyLink);

  renderTexts();
  void refreshAddresses();
  return {
    focus: () => add.focus(),
    hide: clearDragHighlight,
    dispose() {
      disposed = true;
      closeResource(current?.resource);
      current = undefined;
      for (const unlisten of unlisteners) void Promise.resolve(unlisten()).catch(() => {});
    },
  };
}

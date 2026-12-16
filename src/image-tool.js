import { readText, writeImage } from '@tauri-apps/plugin-clipboard-manager';
import { isImageLink, requestImage } from './image-request.js';
import { createImageViewport } from './image-viewport.js';

const panelTemplate = document.querySelector('#panel-template');
const imageMenu = document.querySelector('#image-menu');
const copyButton = imageMenu.querySelector('button');
let menuOwner = null;

function closeImageMenu() {
  imageMenu.hidden = true;
  menuOwner = null;
}

function showImageMenu(event, owner, viewport) {
  event.preventDefault();
  menuOwner = owner;
  imageMenu.hidden = false;
  const bounds = viewport.getBoundingClientRect();
  const x = event.clientX || bounds.left + bounds.width / 2;
  const y = event.clientY || bounds.top + bounds.height / 2;
  imageMenu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - imageMenu.offsetWidth - 4))}px`;
  imageMenu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - imageMenu.offsetHeight - 4))}px`;
  copyButton.focus({ preventScroll: true });
}

async function copyPixels(image) {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext('2d').drawImage(image, 0, 0);
  const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('PNG encoding failed');
  await writeImage(await png.arrayBuffer());
}

copyButton.addEventListener('click', () => {
  const owner = menuOwner;
  closeImageMenu();
  owner?.focusViewport();
  void owner?.copy();
});

document.addEventListener('pointerdown', (event) => {
  if (!imageMenu.contains(event.target)) closeImageMenu();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !menuOwner) return;
  const owner = menuOwner;
  closeImageMenu();
  owner.focusViewport();
});

window.addEventListener('blur', closeImageMenu);
window.addEventListener('resize', closeImageMenu);

function describeBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function createPanel(panel, label) {
  panel.append(panelTemplate.content.cloneNode(true));
  panel.querySelector('.panel-label').textContent = label;
  const form = panel.querySelector('.open-form');
  const input = form.querySelector('input');
  const inputAction = form.querySelector('button');
  const viewport = panel.querySelector('.viewport');
  const controls = createImageViewport(panel);
  const toolbar = panel.querySelector('.toolbar');
  const info = panel.querySelector('.image-info');
  const message = panel.querySelector('.message');
  const title = message.querySelector('strong');
  const detail = message.querySelector('span');
  const feedback = panel.querySelector('.feedback');
  let activeRequest = null;
  let activeImage = null;
  let activeObjectUrl = null;
  let revision = 0;
  let feedbackTimeout;
  let copying = false;

  input.setAttribute('aria-label', `${label}链接`);

  function setMessage(state, heading, body) {
    message.dataset.state = state;
    title.textContent = heading;
    detail.textContent = body;
    message.hidden = false;
  }

  function showFeedback(text) {
    clearTimeout(feedbackTimeout);
    feedback.textContent = text;
    feedbackTimeout = setTimeout(() => { feedback.textContent = ''; }, 2600);
  }

  function updateInputAction() {
    inputAction.textContent = input.value ? '清空' : '粘贴';
  }

  function clearPreview() {
    activeRequest?.abort();
    activeRequest = null;
    if (menuOwner === api) closeImageMenu();
    controls.clear();
    viewport.removeAttribute('tabindex');
    activeImage = null;
    if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = null;
    toolbar.hidden = true;
    clearTimeout(feedbackTimeout);
    feedback.textContent = '';
  }

  function reset() {
    revision += 1;
    input.value = '';
    updateInputAction();
    clearPreview();
    setMessage('idle', '粘贴链接查看图片', '支持 HTTP 和 HTTPS 图片链接');
  }

  async function openImage() {
    const value = input.value.trim();
    clearPreview();
    if (!isImageLink(value)) {
      setMessage('error', '链接格式有误', '请输入完整的 HTTP 或 HTTPS 图片链接。');
      return;
    }

    const controller = new AbortController();
    activeRequest = controller;
    const timeout = setTimeout(() => controller.abort(new Error('读取图片超时，请重试。')), 25_000);
    let objectUrl = null;
    setMessage('loading', '正在加载图片', '');
    try {
      const blob = await requestImage(value, controller.signal);
      objectUrl = URL.createObjectURL(blob);
      const image = new Image();
      image.src = objectUrl;
      try {
        await image.decode();
      } catch {
        throw new Error('链接返回的内容无法识别为受支持的图片。');
      }
      controller.signal.throwIfAborted();
      if (activeRequest !== controller) return;

      message.hidden = true;
      info.textContent = `${image.naturalWidth} × ${image.naturalHeight} 像素 · ${describeBytes(blob.size)}`;
      toolbar.hidden = false;
      controls.setImage(image);
      viewport.tabIndex = 0;
      activeImage = image;
      activeObjectUrl = objectUrl;
      objectUrl = null;
    } catch (error) {
      if (activeRequest !== controller) return;
      const reason = controller.signal.aborted ? controller.signal.reason : error;
      setMessage('error', '无法打开图片', reason.message);
    } finally {
      clearTimeout(timeout);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (activeRequest === controller) activeRequest = null;
    }
  }

  async function copy() {
    const image = activeImage;
    if (!image || copying) return;
    copying = true;
    try {
      await copyPixels(image);
      if (activeImage === image) showFeedback('已复制图片');
    } catch {
      if (activeImage === image) showFeedback('无法复制图片');
    } finally {
      copying = false;
    }
  }

  const api = {
    reset,
    focus: () => input.focus(),
    focusViewport: () => viewport.focus({ preventScroll: true }),
    copy,
    dispose() {
      revision += 1;
      clearPreview();
      controls.dispose();
    },
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void openImage();
  });

  input.addEventListener('input', () => {
    revision += 1;
    updateInputAction();
  });

  input.addEventListener('paste', () => {
    setTimeout(() => {
      if (!panel.hidden && isImageLink(input.value.trim())) void openImage();
    }, 0);
  });

  inputAction.addEventListener('click', async () => {
    if (input.value) {
      reset();
      input.focus();
      return;
    }

    const pasteRevision = ++revision;
    try {
      const text = (await readText()).trim();
      if (revision !== pasteRevision || panel.hidden) return;
      if (!text) {
        setMessage('error', '剪贴板中没有链接', '复制一个图片链接后再点击粘贴。');
        input.focus();
        return;
      }
      input.value = text;
      updateInputAction();
      input.focus();
      void openImage();
    } catch {
      if (revision !== pasteRevision || panel.hidden) return;
      setMessage('error', '无法读取剪贴板', '可以用 Ctrl+V 或 ⌘+V 粘贴链接。');
      input.focus();
    }
  });

  viewport.addEventListener('contextmenu', (event) => {
    if (activeImage && (controls.isImagePoint(event) || event.clientX === 0 && event.clientY === 0)) {
      showImageMenu(event, api, viewport);
    }
  });

  return api;
}

export function createImageTool(panel) {
  panel.append(document.querySelector('#image-tool-template').content.cloneNode(true));
  const workspace = panel.querySelector('.workspace');
  const compareToggle = panel.querySelector('.compare-button');
  const mainPanel = createPanel(panel.querySelector('.image-main-panel'), '主图');
  const comparePanelElement = panel.querySelector('.image-compare-panel');
  const comparePanel = createPanel(comparePanelElement, '对比图');
  comparePanelElement.id = `${panel.id}-compare`;
  compareToggle.setAttribute('aria-controls', comparePanelElement.id);

  compareToggle.addEventListener('click', () => {
    const comparing = comparePanelElement.hidden;
    comparePanelElement.hidden = !comparing;
    workspace.classList.toggle('is-comparing', comparing);
    compareToggle.setAttribute('aria-expanded', String(comparing));
    compareToggle.textContent = comparing ? '关闭对比' : '添加对比图';
    if (comparing) comparePanel.focus();
    else comparePanel.reset();
  });

  return {
    focus: mainPanel.focus,
    hide: closeImageMenu,
    dispose() {
      mainPanel.dispose();
      comparePanel.dispose();
    },
  };
}

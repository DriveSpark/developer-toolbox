import QRCode from 'qrcode';
import { readImage, writeImage, writeText } from '@tauri-apps/plugin-clipboard-manager';
import { fitQrImage, maxClipboardPixels, maxQrImageFileBytes } from './qr-operations.js';
import './utility.css';
import './device-tools.css';

const maxQrCharacters = 7089;

function setStatus(element, text = '', kind = '') {
  element.textContent = text;
  element.dataset.kind = kind;
}

function showCanvas(canvas, visible) {
  canvas.hidden = !visible;
  canvas.parentElement.querySelector('p').hidden = visible;
  if (!visible) canvas.width = canvas.height = 1;
}

function loadLocalImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('无法读取图片，请选择有效的图片文件。'));
    image.src = url;
  });
}

export function createQrTool(panel) {
  panel.append(document.querySelector('#qr-tool-template').content.cloneNode(true));
  const root = panel.querySelector('.qr-tool');
  const select = (selector) => root.querySelector(selector);
  const input = select('.qr-input');
  const level = select('.qr-level');
  const generate = select('.qr-generate');
  const generated = select('.qr-generated');
  const copyImage = select('.qr-copy-image');
  const generateStatus = select('.qr-generate-status');
  const fileInput = select('.qr-file');
  const reader = select('.qr-reader');
  const preview = select('.qr-source');
  const result = select('.qr-result');
  const copyResult = select('.qr-copy-result');
  const readStatus = select('.qr-read-status');
  let generation = 0;
  let recognition = 0;
  let worker;
  let timeout;

  function resetGenerated() {
    generation += 1;
    showCanvas(generated, false);
    copyImage.disabled = true;
    generate.disabled = false;
    setStatus(generateStatus);
  }

  async function generateQr() {
    resetGenerated();
    const ticket = generation;
    const text = input.value;
    if (!text.length) {
      setStatus(generateStatus, '请先输入二维码内容。', 'error');
      return;
    }
    if (text.length > maxQrCharacters) {
      setStatus(generateStatus, '内容超过二维码可容纳的长度。', 'error');
      return;
    }
    generate.disabled = true;
    const canvas = document.createElement('canvas');
    try {
      await QRCode.toCanvas(canvas, text, { width: 512, margin: 4, errorCorrectionLevel: level.value });
      if (ticket !== generation || !root.isConnected) return;
      generated.width = canvas.width;
      generated.height = canvas.height;
      generated.getContext('2d').drawImage(canvas, 0, 0);
      showCanvas(generated, true);
      copyImage.disabled = false;
      setStatus(generateStatus, '二维码已生成。', 'success');
    } catch {
      if (ticket === generation && root.isConnected) setStatus(generateStatus, '无法生成二维码，请缩短内容或降低纠错等级。', 'error');
    } finally {
      if (ticket === generation) generate.disabled = false;
    }
  }

  function stopWorker() {
    worker?.terminate();
    worker = undefined;
    clearTimeout(timeout);
  }

  function startRecognition() {
    recognition += 1;
    stopWorker();
    showCanvas(preview, false);
    result.value = '';
    copyResult.disabled = true;
    setStatus(readStatus, '正在读取图片…');
    return recognition;
  }

  function isCurrent(ticket) {
    return ticket === recognition && root.isConnected;
  }

  function scan(drawable, width, height, ticket) {
    if (!isCurrent(ticket)) return;
    const fitted = fitQrImage(width, height);
    preview.width = fitted.width;
    preview.height = fitted.height;
    const context = preview.getContext('2d', { willReadFrequently: true });
    context.fillStyle = 'white';
    context.fillRect(0, 0, fitted.width, fitted.height);
    context.drawImage(drawable, 0, 0, fitted.width, fitted.height);
    showCanvas(preview, true);
    const pixels = context.getImageData(0, 0, fitted.width, fitted.height).data;
    const current = new Worker(new URL('./qr.worker.js', import.meta.url), { type: 'module' });
    worker = current;
    setStatus(readStatus, '正在识别二维码…');
    current.onmessage = ({ data }) => {
      if (worker !== current || !isCurrent(ticket)) return;
      stopWorker();
      if (!data.ok) {
        setStatus(readStatus, '图片识别失败，请重试。', 'error');
      } else if (!data.found) {
        setStatus(readStatus, fitted.scaled ? '未识别到二维码，请裁剪二维码区域后重试。' : '未识别到二维码，请检查图片清晰度。', 'error');
      } else {
        result.value = data.value;
        copyResult.disabled = !data.value.length;
        setStatus(readStatus, data.value ? '识别成功。' : '已识别到二维码，内容为空。', 'success');
      }
    };
    const fail = () => {
      if (worker !== current || !isCurrent(ticket)) return;
      stopWorker();
      setStatus(readStatus, '图片识别失败，请重试。', 'error');
    };
    current.onerror = fail;
    current.onmessageerror = fail;
    timeout = setTimeout(() => {
      if (worker !== current || !isCurrent(ticket)) return;
      stopWorker();
      setStatus(readStatus, '识别超时，请裁剪二维码区域后重试。', 'error');
    }, 15_000);
    current.postMessage({ pixels: pixels.buffer, width: fitted.width, height: fitted.height }, [pixels.buffer]);
  }

  async function recognizeFile(file) {
    if (!file) return;
    const ticket = startRecognition();
    let url;
    try {
      if (file.size > maxQrImageFileBytes) throw new Error('图片超过 32 MB，请裁剪后重试。');
      url = URL.createObjectURL(file);
      const image = await loadLocalImage(url);
      scan(image, image.naturalWidth, image.naturalHeight, ticket);
    } catch (error) {
      if (isCurrent(ticket)) {
        stopWorker();
        setStatus(readStatus, error instanceof Error ? error.message : '无法读取图片。', 'error');
      }
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }

  async function recognizeClipboard() {
    const ticket = startRecognition();
    let image;
    try {
      image = await readImage();
      if (!isCurrent(ticket)) return;
      const { width, height } = await image.size();
      if (!isCurrent(ticket)) return;
      fitQrImage(width, height);
      if (width * height > maxClipboardPixels) throw new Error('剪贴板图片尺寸过大，请裁剪二维码区域后重试。');
      const rgba = await image.rgba();
      if (!isCurrent(ticket)) return;
      if (rgba.byteLength !== width * height * 4) throw new Error('剪贴板图片数据不完整。');
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
      canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
      scan(canvas, width, height, ticket);
      canvas.width = canvas.height = 1;
    } catch (error) {
      if (isCurrent(ticket)) {
        stopWorker();
        const message = error instanceof Error ? error.message : '剪贴板中没有可读取的图片。';
        setStatus(readStatus, message, 'error');
      }
    } finally {
      if (image) await image.close().catch(() => {});
    }
  }

  input.addEventListener('input', resetGenerated);
  level.addEventListener('change', resetGenerated);
  generate.addEventListener('click', generateQr);
  copyImage.addEventListener('click', async () => {
    const ticket = generation;
    try {
      const png = await new Promise((resolve) => generated.toBlob(resolve, 'image/png'));
      if (ticket !== generation || !root.isConnected) return;
      if (!png) throw new Error('PNG encoding failed');
      const bytes = await png.arrayBuffer();
      if (ticket !== generation || !root.isConnected) return;
      await writeImage(bytes);
      if (ticket === generation && root.isConnected) setStatus(generateStatus, '已复制二维码图片。', 'success');
    } catch {
      if (ticket === generation && root.isConnected) setStatus(generateStatus, '无法复制二维码图片。', 'error');
    }
  });
  select('.qr-select-image').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    void recognizeFile(file);
  });
  select('.qr-paste-image').addEventListener('click', recognizeClipboard);
  reader.addEventListener('paste', (event) => {
    const image = [...(event.clipboardData?.items ?? [])].find((item) => item.kind === 'file' && item.type.startsWith('image/'));
    if (!image) return;
    event.preventDefault();
    void recognizeFile(image.getAsFile());
  });
  copyResult.addEventListener('click', async () => {
    const ticket = recognition;
    try {
      await writeText(result.value);
      if (isCurrent(ticket)) setStatus(readStatus, '已复制识别内容。', 'success');
    } catch {
      if (isCurrent(ticket)) setStatus(readStatus, '无法复制识别内容。', 'error');
    }
  });

  return {
    focus: () => input.focus(),
    dispose() {
      generation += 1;
      recognition += 1;
      stopWorker();
    },
  };
}

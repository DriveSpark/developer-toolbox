import { BundleType, getBundleType } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { check } from '@tauri-apps/plugin-updater';

const releasePage = 'https://github.com/DriveSpark/developer-toolbox/releases/latest';
const checkTimeout = 30_000;
const downloadTimeout = 600_000;

function closeUpdate(result) {
  if (result) void result.close().catch(() => {});
}

function formatError(error) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 240);
}

export function bindUpdateControls(dialog) {
  const element = (selector) => dialog.querySelector(selector);
  const status = element('#update-status');
  const notes = element('#update-notes');
  const progress = element('#update-progress');
  const hint = element('#update-install-hint');
  const checkButton = element('#update-check');
  const copyButton = element('#update-copy-release');
  const installButton = element('#update-install');
  const closeButton = element('#about-close');
  let update;
  let generation = 0;
  let checking = false;
  let installing = false;

  function setStatus(text = '', kind = '') {
    status.textContent = text;
    status.dataset.kind = kind;
  }

  function reset() {
    generation += 1;
    checking = false;
    closeUpdate(update);
    update = undefined;
    notes.textContent = '';
    notes.hidden = true;
    progress.hidden = true;
    progress.removeAttribute('value');
    hint.hidden = true;
    copyButton.hidden = true;
    installButton.hidden = true;
    checkButton.disabled = false;
    closeButton.disabled = false;
    setStatus();
  }

  function manualDownload(message) {
    setStatus(message);
    copyButton.hidden = false;
  }

  async function checkUpdate() {
    if (checking || installing) return;
    reset();
    const request = generation;
    checking = true;
    checkButton.disabled = true;
    setStatus('正在检查更新…');
    try {
      if (!isTauri() || await getBundleType() !== BundleType.Nsis) {
        if (request === generation) manualDownload('自动更新目前支持 Windows 安装版，可从 GitHub 发布页获取安装包。');
        return;
      }
      if (request !== generation) return;
      const result = await check({ timeout: checkTimeout });
      if (request !== generation) {
        closeUpdate(result);
        return;
      }
      if (!result) {
        setStatus('当前已是最新版本。', 'success');
        return;
      }
      update = result;
      setStatus(`发现新版本 v${update.version}`);
      notes.textContent = update.body || '';
      notes.hidden = !notes.textContent;
      installButton.hidden = false;
      hint.hidden = false;
    } catch (error) {
      if (request === generation) {
        setStatus(`检查更新失败，请重试。\n${formatError(error)}`, 'error');
        copyButton.hidden = false;
      }
    } finally {
      if (request === generation) {
        checking = false;
        checkButton.disabled = false;
      }
    }
  }

  async function installUpdate() {
    if (!update || checking || installing) return;
    installing = true;
    installButton.disabled = true;
    checkButton.disabled = true;
    closeButton.disabled = true;
    progress.hidden = false;
    progress.removeAttribute('value');
    setStatus('正在下载安装包…');
    let downloaded = 0;
    let total;
    try {
      await update.downloadAndInstall(({ event, data }) => {
        if (event === 'Started') {
          total = data.contentLength;
          downloaded = 0;
        } else if (event === 'Progress') {
          downloaded += data.chunkLength;
          if (total > 0) {
            progress.max = total;
            progress.value = Math.min(downloaded, total);
            setStatus(`正在下载… ${Math.min(100, Math.floor(downloaded / total * 100))}%`);
          } else {
            setStatus(`正在下载… ${(downloaded / (1024 * 1024)).toFixed(1)} MB`);
          }
        } else if (event === 'Finished') {
          progress.removeAttribute('value');
          setStatus('下载完成，正在验证并启动安装程序…');
        }
      }, { timeout: downloadTimeout });
      setStatus('安装程序已启动。', 'success');
    } catch (error) {
      setStatus(`更新失败，请重新检查更新后再试。\n${formatError(error)}`, 'error');
    } finally {
      closeUpdate(update);
      update = undefined;
      installing = false;
      installButton.disabled = false;
      installButton.hidden = true;
      checkButton.disabled = false;
      closeButton.disabled = false;
      progress.hidden = true;
      hint.hidden = true;
    }
  }

  checkButton.addEventListener('click', checkUpdate);
  installButton.addEventListener('click', installUpdate);
  copyButton.addEventListener('click', async () => {
    const request = generation;
    try {
      await writeText(releasePage);
      if (dialog.open && request === generation) setStatus('已复制 GitHub 发布页链接。', 'success');
    } catch {
      if (dialog.open && request === generation) setStatus(releasePage);
    }
  });
  dialog.addEventListener('cancel', (event) => { if (installing) event.preventDefault(); });
  dialog.addEventListener('close', () => { if (!dialog.open && !installing) reset(); });
  return { reset };
}

import { getVersion } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import { bindUpdateControls } from './update-controls.js';
import { version as buildVersion } from '../src-tauri/tauri.conf.json';
import imageViewerIcon from './assets/image-viewer.png?no-inline';
import jsonEditorIcon from './assets/json-editor.png?no-inline';
import urlCodecIcon from './assets/url-codec.png?no-inline';
import base64Icon from './assets/base64.png?no-inline';
import timestampIcon from './assets/timestamp.png?no-inline';
import textCompareIcon from './assets/text-compare.png?no-inline';
import regexIcon from './assets/regex.png?no-inline';
import qrIcon from './assets/qr-code.png?no-inline';
import fileChecksumIcon from './assets/file-checksum.png?no-inline';
import lanShareIcon from './assets/lan-share.png?no-inline';

const tools = [
  {
    name: '图片查看器',
    icon: imageViewerIcon,
    description: '使用图片链接预览、放大和并排对比。',
    async create(panel) {
      const { createImageTool } = await import('./image-tool.js');
      if (panel.isConnected) return createImageTool(panel);
    },
  },
  {
    name: 'JSON 编辑器',
    icon: jsonEditorIcon,
    description: '编辑、格式化和校验 JSON，用 JS 提取和筛选数据。',
    async create(panel) {
      const { createJsonTool } = await import('./json/json-tool.js');
      if (panel.isConnected) return createJsonTool(panel);
    },
  },
  {
    name: 'URL 编解码',
    icon: urlCodecIcon,
    description: '转换 URL 和参数值，解析查询参数。',
    async create(panel) {
      const { createCodecTool } = await import('./text-tools/codec-tool.js');
      if (panel.isConnected) return createCodecTool(panel, 'url');
    },
  },
  {
    name: 'Base64 编解码',
    icon: base64Icon,
    description: '转换 UTF-8 文本，支持标准和 URL 安全 Base64。',
    async create(panel) {
      const { createCodecTool } = await import('./text-tools/codec-tool.js');
      if (panel.isConnected) return createCodecTool(panel, 'base64');
    },
  },
  {
    name: '时间戳转换',
    icon: timestampIcon,
    description: '在秒、毫秒时间戳和日期时间之间转换。',
    async create(panel) {
      const { createTimestampTool } = await import('./text-tools/timestamp-tool.js');
      if (panel.isConnected) return createTimestampTool(panel);
    },
  },
  {
    name: '文本对比',
    icon: textCompareIcon,
    description: '用颜色标出文本和 JSON 的差异，支持忽略对象字段顺序。',
    async create(panel) {
      const { createCompareTool } = await import('./text-tools/compare-tool.js');
      if (panel.isConnected) return createCompareTool(panel);
    },
  },
  {
    name: '正则测试',
    icon: regexIcon,
    description: '实时高亮 JavaScript 正则匹配，查看捕获组和替换预览。',
    async create(panel) {
      const { createRegexTool } = await import('./text-tools/regex-tool.js');
      if (panel.isConnected) return createRegexTool(panel);
    },
  },
  {
    name: '二维码工具',
    icon: qrIcon,
    description: '生成文本和链接二维码，从图片中识别内容。',
    async create(panel) {
      const { createQrTool } = await import('./text-tools/qr-tool.js');
      if (panel.isConnected) return createQrTool(panel);
    },
  },
  {
    name: '文件校验',
    icon: fileChecksumIcon,
    description: '计算文件或文本的 MD5、SHA 校验值，核对预期哈希。',
    async create(panel) {
      const { createChecksumTool } = await import('./text-tools/checksum-tool.js');
      if (panel.isConnected) return createChecksumTool(panel);
    },
  },
  {
    name: '局域网共享',
    icon: lanShareIcon,
    description: '共享文件或文本，同一局域网的设备可通过浏览器下载。',
    async create(panel) {
      const { createLanShareTool } = await import('./lan-share-tool.js');
      if (panel.isConnected) return createLanShareTool(panel);
    },
  },
];

const tabList = document.querySelector('#tool-tabs');
const content = document.querySelector('#tool-content');
const launcher = document.querySelector('#tool-launcher');
const homeButton = document.querySelector('#tool-home');
const picker = document.querySelector('#tool-picker');
const addButton = document.querySelector('#add-tool');
const menu = document.querySelector('#tool-menu');
const about = document.querySelector('#about-dialog');
const aboutVersion = document.querySelector('#about-version');
const aboutButton = document.querySelector('#tool-about');
const updateControls = bindUpdateControls(about, aboutButton);
const tabs = [];
let active;
let nextId = 0;

function createToolIcon(tool) {
  const icon = document.createElement('img');
  icon.className = 'tool-icon';
  icon.src = tool.icon;
  icon.alt = '';
  icon.draggable = false;
  return icon;
}

function setMenu(open) {
  menu.hidden = !open;
  addButton.setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector('button').focus();
}

function select(tab) {
  const tabbable = tab ?? active ?? tabs[0];
  if (active !== tab) active?.instance?.hide?.();
  active = tab;
  for (const item of tabs) {
    const selected = item === tab;
    item.panel.hidden = !selected;
    item.element.classList.toggle('is-active', selected);
    item.button.setAttribute('aria-selected', String(selected));
    item.button.tabIndex = item === tabbable ? 0 : -1;
  }
  launcher.hidden = Boolean(tab);
  content.hidden = !tab;
  homeButton.setAttribute('aria-pressed', String(!tab));
  if (tab) {
    tab.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    tab.instance?.show?.();
  }
}

function close(tab) {
  const index = tabs.indexOf(tab);
  tabs.splice(index, 1);
  tab.instance?.hide?.();
  tab.instance?.dispose?.();
  tab.element.remove();
  tab.panel.remove();

  if (active === tab) select(tabs[index] ?? tabs[index - 1]);
  else if (!active) select();
  if (active) active.button.focus();
  else homeButton.focus();
}

function handleTabKey(event, tab) {
  const index = tabs.indexOf(tab);
  const previous = (index - 1 + tabs.length) % tabs.length;
  const following = (index + 1) % tabs.length;
  const destinations = { ArrowLeft: previous, ArrowRight: following, Home: 0, End: tabs.length - 1 };
  if (event.key === 'Delete') {
    event.preventDefault();
    close(tab);
  } else if (Object.hasOwn(destinations, event.key)) {
    event.preventDefault();
    const next = tabs[destinations[event.key]];
    select(next);
    next.button.focus();
  }
}

function add(tool) {
  setMenu(false);
  const id = `tool-${++nextId}`;
  const element = document.createElement('div');
  element.className = 'tool-tab';
  element.setAttribute('role', 'presentation');
  const button = document.createElement('button');
  button.className = 'tab-select';
  button.id = `${id}-tab`;
  button.type = 'button';
  button.setAttribute('role', 'tab');
  button.setAttribute('aria-controls', `${id}-panel`);
  button.append(createToolIcon(tool), tool.name);

  const closeButton = document.createElement('button');
  closeButton.className = 'tab-close';
  closeButton.type = 'button';
  closeButton.textContent = '×';
  closeButton.title = `关闭${tool.name}`;
  closeButton.setAttribute('aria-label', closeButton.title);
  closeButton.tabIndex = -1;
  element.append(button, closeButton);
  tabList.append(element);

  const panel = document.createElement('section');
  panel.className = 'tool-panel';
  panel.id = `${id}-panel`;
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', button.id);
  content.append(panel);

  const tab = { button, element, panel, instance: null };
  tabs.push(tab);
  select(tab);
  button.addEventListener('click', () => select(tab));
  button.addEventListener('keydown', (event) => handleTabKey(event, tab));
  closeButton.addEventListener('click', () => close(tab));
  element.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    close(tab);
  });

  Promise.resolve().then(() => tool.create(panel)).then((instance) => {
    if (!panel.isConnected) return instance?.dispose?.();
    tab.instance = instance;
    if (active === tab) instance?.focus?.();
  }).catch(() => {
    if (panel.isConnected) {
      const message = document.createElement('p');
      message.className = 'tool-load-error';
      message.textContent = '工具加载失败，请关闭此标签后重新打开。';
      panel.replaceChildren(message);
    }
  });
}

const launcherGrid = launcher.querySelector('.tool-launcher-grid');
for (const tool of tools) {
  const action = document.createElement('button');
  action.type = 'button';
  action.append(createToolIcon(tool), tool.name);
  action.addEventListener('click', () => add(tool));
  menu.append(action);

  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'tool-launcher-card';
  const title = document.createElement('strong');
  title.textContent = tool.name;
  const description = document.createElement('span');
  description.textContent = tool.description;
  const copy = document.createElement('div');
  copy.className = 'tool-launcher-copy';
  copy.append(title, description);
  card.append(createToolIcon(tool), copy);
  card.addEventListener('click', () => add(tool));
  launcherGrid.append(card);
}

homeButton.addEventListener('click', () => {
  setMenu(false);
  select();
});
addButton.addEventListener('click', () => setMenu(menu.hidden));
aboutButton.addEventListener('click', async () => {
  setMenu(false);
  aboutVersion.textContent = buildVersion;
  about.showModal();
  if (isTauri()) {
    try {
      aboutVersion.textContent = await getVersion();
    } catch {
      aboutVersion.textContent = buildVersion;
    }
  }
});
document.addEventListener('pointerdown', (event) => {
  if (!picker.contains(event.target) && !menu.hidden) setMenu(false);
});
document.addEventListener('keydown', (event) => {
  if (about.open) return;
  if (event.key === 'Escape' && !menu.hidden) {
    setMenu(false);
    addButton.focus();
  } else if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === 't' || (key === 'w' && active)) {
      event.preventDefault();
      if (key === 't') setMenu(true);
      else close(active);
    }
  }
});

select();
window.setTimeout(updateControls.checkAtStartup, 800);

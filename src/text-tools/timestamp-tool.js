import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { describeTimestamp, readDateTime, readTimestamp } from './timestamp.js';
import './utility.css';

export function createTimestampTool(panel) {
  panel.append(document.querySelector('#timestamp-tool-template').content.cloneNode(true));
  const root = panel.querySelector('.timestamp-tool');
  const timestamp = root.querySelector('.timestamp-value');
  const timestampUnit = root.querySelector('.timestamp-unit');
  const date = root.querySelector('.timestamp-date');
  const zone = root.querySelector('.timestamp-zone');
  const result = root.querySelector('.timestamp-result');
  const status = root.querySelector('.utility-status');
  const values = root.querySelectorAll('[data-timestamp-value]');

  function showStatus(message, kind = '') {
    status.textContent = message;
    status.dataset.kind = kind;
  }

  function showResult(summary) {
    for (const value of values) value.textContent = summary[value.dataset.timestampValue];
    result.hidden = false;
  }

  function submit(form, convert) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      result.hidden = true;
      try {
        convert();
      } catch (error) {
        showStatus(error.message, 'error');
      }
    });
  }

  submit(root.querySelector('.timestamp-from-number'), () => {
    const { milliseconds, unit } = readTimestamp(timestamp.value, timestampUnit.value);
    showResult(describeTimestamp(milliseconds));
    showStatus(unit === 'ms' ? '已按毫秒转换' : '已按秒转换', 'success');
  });

  submit(root.querySelector('.timestamp-from-date'), () => {
    const milliseconds = readDateTime(date.value, zone.value);
    showResult(describeTimestamp(milliseconds));
    showStatus('已转换日期时间', 'success');
  });

  root.querySelector('.timestamp-now').addEventListener('click', () => {
    const summary = describeTimestamp(Date.now());
    timestamp.value = summary.ms;
    timestampUnit.value = 'ms';
    date.value = summary[zone.value].slice(0, 23);
    showResult(summary);
    showStatus('已取当前时间', 'success');
  });

  result.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-copy-timestamp]');
    if (!button) return;
    const value = button.parentElement.querySelector('[data-timestamp-value]').textContent;
    try {
      await writeText(value);
      if (root.isConnected) showStatus('已复制', 'success');
    } catch {
      if (root.isConnected) showStatus('无法复制结果。', 'error');
    }
  });

  return { focus: () => timestamp.focus() };
}

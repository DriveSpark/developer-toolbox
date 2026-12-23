import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

const releaseBase = 'https://github.com/DriveSpark/developer-toolbox/releases/download';
const [installerPath, notesPath] = process.argv.slice(2);
const config = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
const version = config.version;
const filename = `developer-toolbox_${version}_x64-setup.exe`;

if (!installerPath || basename(installerPath) !== filename) {
  throw new Error(`请传入已签名的 Release 安装包 ${filename}。旁边需要有对应的 .sig 文件。`);
}

const installer = resolve(installerPath);
const info = await stat(installer);
if (!info.isFile() || !info.size) throw new Error('安装包为空或无效。');
const signature = (await readFile(`${installer}.sig`, 'utf8')).trim();
if (!signature) throw new Error('更新签名为空。');

const manifest = {
  version,
  notes: notesPath ? await readFile(resolve(notesPath), 'utf8') : `开发工具箱 v${version}`,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': {
      signature,
      url: `${releaseBase}/v${version}/${filename}`,
    },
  },
};

const output = resolve(dirname(installer), 'latest.json');
await writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`已生成 ${output}`);

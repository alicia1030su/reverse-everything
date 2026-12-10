import { readFile, readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist', 'desktop');
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const entries = await readdir(out, { withFileTypes: true });
const setupZip = entries.find(entry => entry.isFile() && /^Reverse-Everything-Setup-.*-win-x64\.zip$/.test(entry.name));
if (!setupZip) throw new Error('Windows setup zip was not produced');
const portableName = `Reverse-Everything-Portable-${version}-win-x64.zip`;
await rename(path.join(out, setupZip.name), path.join(out, portableName));
console.log(path.join(out, portableName));

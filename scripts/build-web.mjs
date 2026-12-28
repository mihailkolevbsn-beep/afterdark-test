// Copies the website's files into an app folder and adds that app's native script.
//   node scripts/build-web.mjs mobile
//   node scripts/build-web.mjs desktop
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const target = process.argv[2];
if (!['mobile', 'desktop'].includes(target)) {
  console.error('Usage: node scripts/build-web.mjs mobile|desktop');
  process.exit(1);
}
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, target, 'www');

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const file of ['app.js', 'config.js', 'styles.css', 'vendor']) {
  await cp(path.join(root, file), path.join(out, file), { recursive: true });
}

let html = await readFile(path.join(root, 'index.html'), 'utf8');
if (target === 'mobile') {
  const { build } = await import(new URL('../mobile/node_modules/esbuild/lib/main.js', import.meta.url));
  await build({
    entryPoints: [path.join(root, 'mobile', 'native.js')],
    outfile: path.join(out, 'native.js'),
    bundle: true, external: ['firebase/*'], minify: true, format: 'iife', target: ['es2020'], logLevel: 'warning'
  });
  const tag = '<script src="./config.js"></script>';
  if (!html.includes(tag)) throw new Error('index.html no longer contains the config.js script tag.');
  html = html.replace(tag, `<script src="./native.js"></script>${tag}`);
}
await writeFile(path.join(out, 'index.html'), html);
console.log(`Built ${path.relative(root, out)}`);

// Stops a store build while required details are still missing.
import { readFile } from 'node:fs/promises';

const problems = [];
for (const file of ['privacy.html', 'terms.html', 'support.html', 'delete-account.html']) {
  const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
  for (const placeholder of text.match(/\[(YOUR|SUPPORT)[^\]]*\]/g) || []) problems.push(`${file}: replace ${placeholder}`);
}
if (problems.length) {
  console.error('Not ready for a store release:\n- ' + [...new Set(problems)].join('\n- '));
  process.exit(1);
}
console.log('Release details are complete.');

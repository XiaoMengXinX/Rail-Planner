import {readFileSync} from 'node:fs';
import {fillTemplate, htmlParts, renderers} from './format.mjs';

const [kind, format] = process.argv.slice(2);
if (!['plan', 'route', 'tickets', 'results'].includes(kind) || !['html', 'markdown'].includes(format)) {
  console.error('Usage: node render-result.mjs <plan|route|tickets|results> <html|markdown> < result.json');
  process.exit(1);
}

const result = JSON.parse(readFileSync(0, 'utf8'));
const template = () => readFileSync(new URL('./skill/rail-trip/assets/result.html', import.meta.url), 'utf8');
const output = format === 'html' ? fillTemplate(template(), htmlParts(kind, result)) : renderers[kind].markdown(result);
process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);

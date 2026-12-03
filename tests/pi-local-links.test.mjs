import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderLocalLinks } from '../extensions/lib/local-links.ts';

const root = process.env.PI_PACKAGE_ROOT;
const native = file => import(pathToFileURL(resolve(root, file)).href);
const label = '[Benchmark **notes**](notes%20%23%20clip(1).md)';

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-local-links-')));
  const file = join(dir, 'notes # clip(1).md');
  writeFileSync(file, 'Fixture\n');
  const require = createRequire(join(root, 'package.json'));
  const { lexer } = createRequire(require.resolve('@earendil-works/pi-tui'))('marked');
  return { dir, file, dirUrl: pathToFileURL(dir + sep).href, fileUrl: pathToFileURL(file).href, lexer };
}

test('assistant local links: file and one folder link, directory only once, preserves label/web', { skip: !root }, () => {
  const { dir, dirUrl, fileUrl, lexer } = fixture();
  const markdown = `Open ${label} · [cwd](./) · [Web](https://example.com/test)\n\nAnother paragraph.`;
  assert.equal(renderLocalLinks(markdown, dir, lexer),
    `Open [Benchmark **notes**](<${fileUrl}>) [📁](<${dirUrl}>) · [cwd](<${dirUrl}>) · [Web](https://example.com/test)\n\nAnother paragraph.`);
  assert.equal(renderLocalLinks(`[notes](<${fileUrl}>)`, dir, lexer), `[notes](<${fileUrl}>) [📁](<${dirUrl}>)`);
  assert.equal(renderLocalLinks(`- ${label}\n- [cwd](./)\n`, dir, lexer),
    `- [Benchmark **notes**](<${fileUrl}>) [📁](<${dirUrl}>)\n- [cwd](<${dirUrl}>)\n`);
});

test('assistant local links: untouched code/quotes/reference links; unresolved and executable files are plain text', { skip: !root }, () => {
  const { dir, lexer } = fixture();
  writeFileSync(join(dir, 'program.exe'), 'not a program');
  const block = `\`\`\`md\n${label}\n\`\`\`\n\n\`${label}\`\n\n> ${label}\n\n[By reference][r]\n\n[r]: notes%20%23%20clip(1).md\n`;
  assert.equal(renderLocalLinks(block, dir, lexer), block);
  assert.equal(renderLocalLinks(`${block}\n${label}`, dir, lexer).slice(0, block.length), block, 'rewrite only the verified real link, not matching literal examples');
  const ambiguous = '[network](file://server/share/song.mp4) [anchor](#hello) [protocol](mailto:k@example.com)';
  assert.equal(renderLocalLinks(ambiguous, dir, lexer), ambiguous);
  const text = renderLocalLinks('[gone](missing.md) [program](program.exe)', dir, lexer);
  assert.match(text, /gone .*missing\.md.*program .*program\.exe/);
  assert.doesNotMatch(text, /file:\/|📁/);
});

test('native: Pi loads the actual transformer; rendered OSC 8 contains a file target and an independent folder target', { skip: !root }, async () => {
  const { dir, fileUrl, dirUrl } = fixture();
  const { loadExtensions } = await native('dist/core/extensions/loader.js');
  const ext = await loadExtensions([resolve('extensions/pi-local-links.ts')], process.cwd());
  assert.deepEqual(ext.errors, []);
  const extension = ext.extensions[0];
  for (const handler of extension.handlers.get('session_start') ?? []) handler({}, { cwd: dir });
  const transformer = extension.markdownTransformer;
  assert.deepEqual([...transformer.messageTypes], ['assistant']);
  const opts = { messageType: 'assistant', isStreaming: false, availableWidth: 80 };
  assert.equal(transformer.transformer(label, { ...opts, isStreaming: true }), label);
  const require = createRequire(join(root, 'package.json'));
  const { Markdown, setCapabilityOverrides } = await import(pathToFileURL(require.resolve('@earendil-works/pi-tui')).href);
  const theme = new Proxy({}, { get: () => s => s });
  setCapabilityOverrides({ hyperlinks: true });
  try {
    const before = new Markdown(label, 0, 0, theme).render(80).join('\n');
    assert.ok(!before.includes(fileUrl), 'stock renderer emits the unresolved path');
    const lines = new Markdown(label, 0, 0, theme, undefined, { transform: text => transformer.transformer(text, opts) }).render(80);
    const screen = lines.join('\n');
    assert.ok(screen.includes(`\x1b]8;;${fileUrl}\x1b\\`), 'file link hit target');
    assert.ok(screen.includes(`\x1b]8;;${dirUrl}\x1b\\📁`), 'folder link hit target');
  } finally { setCapabilityOverrides({}); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function trackedMarkdownFiles() {
  const raw = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  });
  return raw
    .split('\0')
    .filter((f) => f && f.endsWith('.md') && fs.existsSync(path.join(root, f)));
}

function extractRelativeLinks(markdownText) {
  const withoutFences = markdownText.replace(/```[\s\S]*?```/g, '');
  const found = [];
  const re = /(?<!!)\[[^\]]+\]\(([^)]+)\)/g;
  for (const match of withoutFences.matchAll(re)) {
    const raw = match[1].trim();
    if (!raw || /^(?:https?:|mailto:|#)/i.test(raw)) continue;
    const dest = raw.split('#', 1)[0];
    if (dest) found.push(dest);
  }
  return found;
}

test('all active tracked markdown docs resolve local relative links (zero hardcoded lists)', () => {
  const files = trackedMarkdownFiles();
  assert.ok(files.length > 0, 'Expected tracked markdown files');
  const errors = [];

  for (const rel of files) {
    if (rel.startsWith('docs/archive/')) continue;
    const abs = path.join(root, rel);
    const text = fs.readFileSync(abs, 'utf8');
    for (const target of extractRelativeLinks(text)) {
      const resolved = path.resolve(path.dirname(abs), decodeURIComponent(target));
      if (!fs.existsSync(resolved)) {
        errors.push(`${rel}: broken link -> ${target}`);
      }
    }
  }

  assert.deepEqual(errors, []);
});

test('local-only governance files are never tracked by git', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const leaked = tracked.filter(
    (f) => f === 'AGENTS.md' || f === '.sdd.json' || f.startsWith('specs/') || f.startsWith('product/'),
  );
  assert.deepEqual(leaked, []);
});

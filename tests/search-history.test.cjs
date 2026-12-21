const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const ts = require('typescript');

// search-history.ts only imports types, so it runs on its own.
const code = ts.transpileModule(fs.readFileSync('src/api/search-history.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const mod = { exports: {} };
new Function('module', 'exports', 'require', code)(mod, mod.exports, () => ({}));
const { searchNote } = mod.exports;

const search = {
  query: 'Example domains',
  results: [{ title: 'Example', url: 'https://example.org/' }],
};

test('a search note retains the query and links, with external text quoted', () => {
  const note = searchNote(search);
  assert.match(note, /Web search for "Example domains" completed/);
  assert.ok(note.includes('"Example" "https://example.org/"'));
  const external = searchNote({ query: 'q', results: [{ title: 'a\nb', url: 'https://example.org/\nc' }] });
  assert.equal(external.split('\n').length, 3);
});

test('failed and empty searches are distinct from pages omitted to save space', () => {
  const empty = { query: 'q', results: [] };
  assert.match(searchNote(empty), /returned no pages/);
  assert.match(searchNote({ ...empty, error: 'max_uses_exceeded' }), /failed \(max_uses_exceeded\)/);
});

test('oversized results cannot swamp a later request or truncate a URL', () => {
  const huge = 'x'.repeat(10000);
  const note = searchNote({
    query: huge,
    results: [{ title: huge, url: 'https://long.example/' + huge }, ...Array(1000).fill(search.results[0])],
  });
  assert.ok(note.length < 2600);
  assert.doesNotMatch(note, /long.example/);
  assert.ok(note.includes('https://example.org/'));
});

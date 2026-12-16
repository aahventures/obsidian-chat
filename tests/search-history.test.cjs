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
const { searchNote, withoutSearchResults, searchesAsText } = mod.exports;

const search = {
  type: 'web_search',
  query: 'ANT valuation',
  results: [{ title: 'A page', url: 'https://a.example/x' }],
  raw: [{ type: 'server_tool_use' }, { type: 'web_search_tool_result' }],
};
const history = [
  { role: 'user', content: 'value?' },
  { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, search, { type: 'text', text: 'P/S is 40.' }] },
];

test('a search leaves a note of its query and pages', () => {
  const note = searchNote(search);
  assert.match(note, /web search ran here for "ANT valuation"/);
  assert.match(note, /A page \(https:\/\/a\.example\/x\)/);
  assert.match(searchNote({ type: 'web_search', query: 'q', error: 'max_uses_exceeded' }), /failed \(max_uses_exceeded\)/);
});

test('dropping results keeps the search where it ran, without its blocks', () => {
  const out = withoutSearchResults(history);
  const kept = out[1].content[1];
  assert.equal(kept.type, 'web_search');
  assert.equal(kept.raw, undefined);
  assert.deepEqual(kept.results, search.results);
  assert.ok(history[1].content[1].raw, 'the original is left alone');
  assert.equal(withoutSearchResults(out), out, 'nothing to drop: same array');
});

test('another provider gets each search as text, in place', () => {
  const out = searchesAsText(history);
  assert.deepEqual(out[1].content.map(b => b.type), ['text', 'text', 'text']);
  assert.match(out[1].content[1].text, /ANT valuation/);
  assert.equal(out[0], history[0]);
});

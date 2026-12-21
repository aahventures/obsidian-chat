const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

// Run the session, agent, tool executor and provider adapters together. Only
// Obsidian's APIs and the retry delay are stubbed. Capture the actual JSON sent.
const bundle = buildSync({
  stdin: {
    contents: 'export { SessionStore } from "./src/sessions"; export { DEFAULT_SETTINGS } from "./src/types";',
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, format: 'cjs', external: ['obsidian'],
}).outputFiles[0].text;

function fixture(...responses) {
  const requests = [];
  const obsidian = {
    normalizePath: path => path,
    async requestUrl({ body }) {
      requests.push(JSON.parse(body));
      const response = responses.shift();
      if (!response) throw new Error('Unexpected request');
      return response;
    },
  };
  const mod = { exports: {} };
  new Function('module', 'require', 'setTimeout', bundle)(mod, name => {
    assert.equal(name, 'obsidian');
    return obsidian;
  }, setImmediate);
  const { SessionStore, DEFAULT_SETTINGS } = mod.exports;
  const settings = { ...DEFAULT_SETTINGS };
  const file = { path: 'Synthetic.md' };
  const edits = [];
  const app = {
    workspace: { getActiveFile: () => file },
    vault: {
      getName: () => 'Test', getMarkdownFiles: () => [file],
      getFileByPath: path => path === file.path ? file : null,
      cachedRead: async () => edits.at(-1) ?? 'TODO',
      process: async (_, change) => edits.push(change(await app.vault.cachedRead())),
    },
  };
  const store = new SessionStore(app, settings);
  const session = store.create();
  const run = (text = 'Please check this.') => store.run(session.id, text, null);
  return { store, session, settings, requests, edits, run };
}

const ok = json => ({ status: 200, json });
const reply = (content, stop_reason = content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn') =>
  ok({ content, stop_reason });
const text = text => ({ type: 'text', text });
const call = id => ({ type: 'server_tool_use', id, name: 'web_search', input: { query: 'query ' + id } });
const page = { title: 'Sample', url: 'https://example.org/' };
const result = (id, content = [{ type: 'web_search_result', ...page, encrypted_content: 'opaque-result', page_age: null }]) =>
  ({ type: 'web_search_tool_result', tool_use_id: id, content });
const read = id => ({ type: 'tool_use', id, name: 'read_document', input: {} });
const edit = { type: 'tool_use', id: 'edit', name: 'edit_document',
  input: { operation: 'find_replace', find: 'TODO', content: 'Sourced fact' } };
const done = reply([text('Done.')]);
const rawFields = /encrypted_content|encrypted_index|server_tool_use|web_search_tool_result|opaque-|signature|redacted_thinking/;

test('an edit and a second local step see the original search, citations and thinking in order', async () => {
  const blocks = [
    { type: 'thinking', thinking: 'Thinking', signature: 'opaque-signature' },
    text('Looking. '), call('a'), call('b'), result('b'), result('a'),
    { ...text('Fact.'), citations: [{ type: 'web_search_result_location', ...page,
      encrypted_index: 'opaque-index', cited_text: 'quoted' }] },
    { type: 'redacted_thinking', data: 'opaque-redacted' }, edit,
  ];
  const f = fixture(reply(blocks), reply([read('read')]), done, done);
  await f.run();
  assert.deepEqual(f.edits, ['Sourced fact']);
  assert.equal(f.requests.length, 3);
  for (const { messages } of f.requests.slice(1)) {
    assert.deepEqual(messages[1], { role: 'assistant', content: blocks });
    assert.deepEqual(messages[2].content.map(b => b.tool_use_id), ['edit']);
  }
  assert.match(f.requests[2].messages.at(-1).content[0].content, /Sourced fact/);
  const rows = f.session.chatHistory;
  assert.deepEqual(rows.filter(r => r.toolName === 'web_search').map(r => r.toolInput.query), ['query b', 'query a']);
  assert.deepEqual(rows.find(r => r.cites)?.cites, [{ at: 'Looking. Fact.'.length, source: 0, quote: 'quoted' }]);
  const saved = JSON.stringify(f.store.toPersisted());
  assert.doesNotMatch(saved, rawFields);
  assert.doesNotMatch(f.session.agent.exportTranscript(), rawFields);
  assert.match(f.session.agent.exportTranscript(), /query a/);
  await f.run('What did you find?');
  const later = f.requests[3].messages[1].content;
  assert.doesNotMatch(JSON.stringify(later), rawFields);
  assert.deepEqual(later.map(b => b.type), ['text', 'text', 'text', 'text', 'tool_use']);
  assert.match(later[1].text, /query b/);
  assert.match(later[2].text, /query a/);
});

test('a deferred search runs after parallel client results, with the query matched across responses', async () => {
  const first = [call('deferred'), read('r1'), read('r2')];
  const next = [result('deferred'), text('Found it.'), edit];
  const f = fixture(reply(first), reply(next), done);
  await f.run();
  assert.equal(f.requests.length, 3);
  const messages = f.requests[2].messages;
  assert.deepEqual(messages[1].content, first);
  assert.deepEqual(messages[2].content.map(b => [b.type, b.tool_use_id]), [['tool_result', 'r1'], ['tool_result', 'r2']]);
  assert.deepEqual(messages[3].content, next);
  assert.deepEqual(f.session.chatHistory.filter(r => r.toolName === 'web_search').map(r => r.toolInput.query), ['query deferred']);
  assert.match(f.session.agent.exportTranscript(), /query deferred/);
});

test('the last compaction replaces older searches, including those in the same response', async () => {
  const summary = content => ({ type: 'compaction', content });
  const kept = [summary('Latest'), call('current'), result('current'), edit];
  const f = fixture(reply([call('old'), result('old'), read('r')]),
    reply([summary('Earlier'), call('middle'), result('middle'), ...kept]), done, done);
  await f.run();
  assert.deepEqual(f.requests[2].messages[0], { role: 'assistant', content: kept });
  assert.equal(f.requests[2].messages.length, 2);
  const saved = JSON.stringify(f.store.toPersisted());
  assert.doesNotMatch(saved, rawFields);
  f.store.restore(JSON.parse(saved));
  f.settings.model = 'claude-haiku-4-5';
  await f.run('Continue.');
  const later = f.requests[3].messages;
  assert.match(later[0].content[0].text, /Latest/);
  assert.match(later[1].content[0].text, /query current/);
  assert.doesNotMatch(JSON.stringify(later), /Earlier|query old|query middle|opaque-/);
});

const ask = { type: 'tool_use', id: 'ask', name: 'ask_user', input: { question: 'Continue?' } };

async function parked(f) {
  const running = f.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.session.pendingQuestion, 'Continue?');
  return { running };
}

test('saving during ask_user keeps a usable history and leaves the live continuation intact', async () => {
  const blocks = [call('q'), result('q'), ask];
  const f = fixture(reply(blocks), done, done);
  const { running } = await parked(f);
  const saved = JSON.stringify(f.store.toPersisted());
  assert.doesNotMatch(saved, rawFields);
  const history = JSON.parse(saved).sessions[0].agentMessages;
  assert.deepEqual(history[1].content.map(b => b.type), ['text']);
  await f.run('Yes.');
  await running;
  assert.deepEqual(f.requests[1].messages[1].content, blocks);
  assert.equal(f.requests[1].messages[2].content[0].content, 'Yes.');
  f.store.restore(JSON.parse(saved));
  await f.run('Continue.');
  assert.match(f.requests[2].messages[1].content[0].text, /query q/);
});

test('Stop in the middle of a tool leaves no outstanding calls or replay on the next turn', async () => {
  const f = fixture(reply([call('q'), result('q'), call('pending'), edit, ask]), done);
  const { running } = await parked(f);
  f.store.abort(f.session.id);
  await running;
  await f.run('New question.');
  const history = f.requests[1].messages;
  assert.match(history[1].content[0].text, /query q/);
  assert.deepEqual(history[1].content.slice(1), [edit]);
  assert.deepEqual(history[2].content.map(b => b.tool_use_id), ['edit']);
  assert.doesNotMatch(JSON.stringify(history), /ask_user|pending|opaque-/);
});

for (const target of ['openai', 'custom', 'search disabled', 'different model']) {
  test('switching to ' + target + ' mid-reply sends only the note', async () => {
    const next = target === 'openai' ? ok({ id: 'resp_1', output: [{ type: 'message',
      content: [{ type: 'output_text', text: 'Done.' }] }] })
      : target === 'custom' ? ok({ choices: [{ message: { content: 'Done.' } }] }) : done;
    const f = fixture(reply([call('q'), result('q'), ask]), next, next);
    const { running } = await parked(f);
    if (target === 'search disabled') f.settings.enableWebSearch = false;
    else if (target === 'different model') f.settings.model = 'claude-haiku-4-5';
    else Object.assign(f.settings, { provider: target, model: '' });
    await f.run('Yes.');
    await running;
    const req = f.requests[1];
    const history = JSON.stringify(req.input ?? req.messages);
    assert.match(history, /query q/);
    assert.match(history, /example.org/);
    assert.doesNotMatch(history, rawFields);
    if (target === 'search disabled') assert.ok(!req.tools.some(t => t.name === 'web_search'));
    if (target === 'openai') {
      assert.equal(req.previous_response_id, undefined);
      await f.run('Follow up.');
      assert.equal(f.requests[2].previous_response_id, 'resp_1');
      assert.equal(f.requests[2].input.length, 1);
    }
  });
}

test('a failed search is replayed as an error, including across a failed client edit', async () => {
  const failure = result('q', { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' });
  const blocks = [call('q'), failure, { ...edit, input: { ...edit.input, find: 'missing' } }];
  const f = fixture(reply(blocks), done);
  await f.run();
  assert.deepEqual(f.requests[1].messages[1].content, blocks);
  assert.equal(f.requests[1].messages[2].content[0].is_error, true);
  assert.equal(f.session.chatHistory.find(r => r.toolName === 'web_search').toolResult.isError, true);
  assert.match(f.session.agent.exportTranscript(), /failed \(max_uses_exceeded\)/);
});

test('retrying a rate-limited continuation repeats the request without repeating the edit', async () => {
  const blocks = [call('q'), result('q'), edit];
  const f = fixture(reply(blocks), { status: 429, json: { error: { message: 'Rate limit' } } }, done);
  await f.run();
  assert.deepEqual(f.requests[2], f.requests[1]);
  assert.deepEqual(f.requests[2].messages[1].content, blocks);
  assert.deepEqual(f.edits, ['Sourced fact']);
  assert.equal(f.session.chatHistory.at(-1).text, 'Done.');
});

test('a rejected continuation is reported once and the next turn can still use the note', async () => {
  const f = fixture(reply([call('q'), result('q'), edit]),
    { status: 400, json: { error: { message: 'Bad request' } } }, done);
  await f.run();
  assert.match(f.session.chatHistory.at(-1).text, /400.*Bad request/);
  await f.run('Try again.');
  assert.deepEqual(f.edits, ['Sourced fact']);
  const history = JSON.stringify(f.requests[2].messages);
  assert.match(history, /query q/);
  assert.doesNotMatch(history, rawFields);
});

test('a paused search-only response keeps completed searches, never an unfinished one or empty assistant', async () => {
  const f = fixture(reply([call('q'), result('q', []), call('pending')], 'pause_turn'), done);
  await f.run();
  assert.match(f.session.chatHistory.at(-1).text, /stopped before an answer/);
  assert.match(f.session.chatHistory.find(r => r.toolName === 'web_search').toolResult.result, /no pages/);
  assert.equal(f.requests.length, 1);
  await f.run('Continue.');
  const message = f.requests[1].messages[1];
  assert.equal(message.content.length, 1);
  assert.match(message.content[0].text, /query q.*returned no pages/);
});

test('incomplete search blocks fall back to text without dropping the local tool', async () => {
  const missingIndex = { ...text('Claim'), citations: [{ type: 'web_search_result_location', ...page }] };
  for (const blocks of [
    [result('unknown')],
    [call('q'), result('q', [page])],
    [call('q'), result('q'), missingIndex],
  ]) {
    const f = fixture(reply([...blocks, read('r')]), done);
    await f.run();
    const content = f.requests[1].messages[1].content;
    assert.ok(content.slice(0, -1).every(b => b.type === 'text'));
    assert.deepEqual(content.at(-1), read('r'));
    assert.match(content[0].text, /example.org/);
    assert.doesNotMatch(JSON.stringify(content), rawFields);
  }
});

test('a missing deferred result cannot leave an unresolved server call in later steps', async () => {
  const f = fixture(reply([call('pending'), read('r')]), reply([edit]), done);
  await f.run();
  assert.deepEqual(f.requests[1].messages[1].content[0], call('pending'));
  assert.deepEqual(f.requests[2].messages[1].content, [read('r')]);
  assert.ok(!f.session.chatHistory.some(r => r.toolName === 'web_search'));
});

test('a null compaction keeps the original search and the next continuation intact', async () => {
  const first = [call('q'), result('q'), read('r')];
  const f = fixture(reply(first), reply([{ type: 'compaction', content: null }, edit]), done);
  await f.run();
  assert.deepEqual(f.requests[2].messages[1].content, first);
  assert.equal(f.session.agent.startsFromSummary, false);
  assert.match(f.session.agent.exportTranscript(), /query q/);
});

test('OpenAI native searches stay on their own response chain', async () => {
  const f = fixture(ok({ id: 'resp_search', output: [
    { type: 'web_search_call', action: { type: 'search', query: 'openai test', sources: [page] } },
    { type: 'function_call', call_id: 'read', name: 'read_document', arguments: '{}' },
  ] }), ok({ id: 'resp_end', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }] }));
  Object.assign(f.settings, { provider: 'openai', model: '' });
  await f.run();
  assert.equal(f.requests[1].previous_response_id, 'resp_search');
  assert.deepEqual(f.requests[1].input.map(b => b.type), ['function_call_output']);
  assert.equal(f.session.chatHistory.find(r => r.toolName === 'web_search').toolInput.query, 'openai test');
  assert.doesNotMatch(JSON.stringify(f.session.agent.exportMessages()), /Web search for/);
});

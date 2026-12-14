const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

// The real modules, transpiled, with `obsidian` stubbed: what each adapter
// sends for attached files, the loop's handling of them, and which files the
// cleanup keeps.
function loader(obsidian) {
  const cache = new Map();
  const context = vm.createContext({ console, btoa, TextDecoder, Blob, URL, setTimeout, clearTimeout });
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const fn = vm.runInContext(`(function (exports, require, module) {${code}\n})`, context);
    fn(module.exports, (name) => {
      if (name === 'obsidian') return obsidian;
      const base = path.resolve(path.dirname(file), name);
      for (const candidate of [base + '.ts', path.join(base, 'index.ts')]) {
        if (fs.existsSync(candidate)) return load(candidate);
      }
      throw new Error('Unexpected import: ' + name);
    }, module);
    return module.exports;
  }
  return (file) => load(path.resolve(file));
}

function withRequests(responses) {
  const requests = [];
  const obsidian = {
    normalizePath: (p) => p,
    requestUrl: async (req) => {
      requests.push(JSON.parse(req.body));
      const next = responses.shift();
      return typeof next === 'function' ? next() : next;
    },
  };
  return { requests, load: loader(obsidian) };
}

const image = { kind: 'image', name: 'cat.png', mediaType: 'image/png', size: 3, store: 'chat', path: 'a.png', data: 'AAAA' };
const pdf = { kind: 'pdf', name: 'doc.pdf', mediaType: 'application/pdf', size: 3, store: 'vault', path: 'doc.pdf', data: 'BBBB' };
const gone = { kind: 'image', name: 'old.png', mediaType: 'image/png', size: 3, store: 'chat', path: 'x.png' };
const settings = (provider, extra = {}) => ({ provider, apiKey: 'k', model: '', enableWebSearch: false, compactAt: 200000, baseUrl: '', ...extra });
const ok = (json) => ({ status: 200, json });

test('Anthropic sends files ahead of the text, files a tool read inside its result, and a note for a missing file', async () => {
  const { requests, load } = withRequests([ok({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' })]);
  const { sendAnthropicMessage } = load('src/api/anthropic.ts');
  await sendAnthropicMessage(settings('anthropic', { model: 'claude-3-haiku' }), [
    { role: 'user', content: 'look', attachments: [image, pdf, gone] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'p.png' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'attached', attachments: [image] }] },
  ], [], 'system');
  const [first, , last] = requests[0].messages;
  assert.deepEqual(first.content.map((b) => b.type), ['image', 'document', 'text', 'text']);
  assert.deepEqual(first.content[0].source, { type: 'base64', media_type: 'image/png', data: 'AAAA' });
  assert.equal(first.content[1].title, 'doc.pdf');
  assert.match(first.content[2].text, /old\.png.*no longer available/);
  assert.equal(first.content[3].text, 'look');
  const result = last.content[0];
  assert.deepEqual(result.content.map((b) => b.type), ['text', 'image']);
  assert.equal(result.content[0].text, 'attached');
});

test('a message without files is sent exactly as before', async () => {
  const { requests, load } = withRequests([ok({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' })]);
  const { sendAnthropicMessage } = load('src/api/anthropic.ts');
  await sendAnthropicMessage(settings('anthropic', { model: 'claude-3-haiku' }), [{ role: 'user', content: 'plain' }], [], 's');
  assert.deepEqual(requests[0].messages[0].content, [{ type: 'text', text: 'plain', cache_control: { type: 'ephemeral' } }]);
});

test('OpenAI sends input_image and input_file parts, and a tool\'s files as a user message after its output', async () => {
  const response = ok({ id: 'r1', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] });
  const { requests, load } = withRequests([response, response]);
  const { sendOpenAIMessage } = load('src/api/openai.ts');
  const state = { previousResponseId: null };
  await sendOpenAIMessage(settings('openai'), [{ role: 'user', content: 'look', attachments: [image, pdf] }], [], 's', state);
  const item = requests[0].input[0];
  assert.deepEqual(item.content, [
    { type: 'input_text', text: 'look' },
    { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
    { type: 'input_file', filename: 'doc.pdf', file_data: 'data:application/pdf;base64,BBBB' },
  ]);
  // Chained: only the tool's output, then what it read.
  await sendOpenAIMessage(settings('openai'), [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'attached', attachments: [image] }] },
  ], [], 's', state);
  const [output, files] = requests[1].input;
  assert.equal(output.type, 'function_call_output');
  assert.equal(files.role, 'user');
  assert.deepEqual(files.content.map((p) => p.type), ['input_text', 'input_image']);
});

test('a custom model that refuses images gets the request again without them, and later ones skip them', async () => {
  const reply = ok({ choices: [{ message: { content: 'ok' } }] });
  const { requests, load } = withRequests([{ status: 400, json: { error: { message: 'unknown variant image_url' } } }, reply, reply]);
  const { sendCustomMessage } = load('src/api/custom.ts');
  const messages = [{ role: 'user', content: 'look', attachments: [image, pdf] }];
  const s = settings('custom', { baseUrl: 'https://example.test', model: 'text-only' });
  await sendCustomMessage(s, messages, [], 's');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].messages[1].content.map((p) => p.type), ['text', 'image_url', 'text']);
  assert.match(requests[0].messages[1].content[2].text, /can't read PDFs/);
  assert.deepEqual(requests[1].messages[1].content.map((p) => p.type), ['text', 'text', 'text']);
  assert.match(requests[1].messages[1].content[1].text, /doesn't take images/);
  await sendCustomMessage(s, messages, [], 's');
  assert.equal(requests.length, 3);
  assert.ok(!requests[2].messages[1].content.some((p) => p.type === 'image_url'));
});

test('a rate limit with images is not taken for a model without vision', async () => {
  const { load } = withRequests([{ status: 429, json: { error: { message: 'slow down' } } }]);
  const { sendCustomMessage } = load('src/api/custom.ts');
  await assert.rejects(
    sendCustomMessage(settings('custom', { model: 'm' }), [{ role: 'user', content: 'x', attachments: [image] }], [], 's'),
    /429/
  );
});

test('the loop puts text files in the message, keeps images by reference, and loads their bytes only for the request', async () => {
  const sent = [];
  const files = new Map([['.obsidian/plugins/obsidian-chat/attachments/a.png', new Uint8Array([1, 2, 3]).buffer]]);
  const obsidian = {
    normalizePath: (p) => p,
    requestUrl: async (req) => {
      sent.push(JSON.parse(req.body));
      return ok({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' });
    },
  };
  const load = loader(obsidian);
  const { AgentLoop } = load('src/agent/loop.ts');
  const app = {
    workspace: { getActiveFile: () => null, activeEditor: null },
    vault: {
      configDir: '.obsidian',
      getName: () => 'v',
      getMarkdownFiles: () => [],
      getFileByPath: () => null,
      adapter: {
        stat: async (p) => (files.has(p) ? { mtime: 1, size: 3 } : null),
        readBinary: async (p) => files.get(p),
      },
    },
  };
  const loop = new AgentLoop(app, settings('anthropic', { model: 'claude-3-haiku', skillsFolder: '' }));
  const noop = () => {};
  const callbacks = { onThinking: noop, onToolCall: noop, onToolResult: noop, onResponse: noop, onAskUser: async () => '', onError: (e) => { throw new Error(e); } };
  const { text: _t, data: _d, ...stored } = image;
  await loop.run('what is this?', callbacks, null, [
    { kind: 'text', name: 'notes.csv', mediaType: 'text/csv', size: 9, text: 'a,b\n```x' },
    stored,
  ]);
  const turn = loop.exportMessages()[0];
  assert.match(turn.content, /The user attached the file "notes\.csv"/);
  assert.match(turn.content, /````\na,b\n```x\n````/);
  assert.ok(turn.content.endsWith('\n\nwhat is this?'));
  // Saved by reference only.
  assert.equal(JSON.stringify(turn.attachments), JSON.stringify([stored]));
  assert.equal(JSON.stringify(loop.exportMessages()).includes('AQID'), false);
  // Sent with its bytes.
  const blocks = sent[0].messages[0].content;
  assert.equal(blocks[0].type, 'image');
  assert.equal(blocks[0].source.data, 'AQID');
});

test('cleanup keeps every attachments-folder file a saved chat names, wherever it appears', () => {
  const load = loader({ normalizePath: (p) => p });
  const { referencedAttachments } = load('src/attachments.ts');
  const state = {
    sessions: [
      {
        chatHistory: [
          { type: 'user', text: '', attachments: [{ store: 'chat', path: 'one.jpg' }, { kind: 'text', name: 'a.txt' }] },
          { type: 'tool-call', toolResult: { attachments: [{ store: 'vault', path: 'Notes/pic.png' }] } },
        ],
        agentMessages: [{ role: 'user', content: 'x', attachments: [{ store: 'chat', path: 'two.pdf' }] }],
      },
    ],
  };
  assert.deepEqual([...referencedAttachments(state)].sort(), ['one.jpg', 'two.pdf']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { complete, completeTurn } from '../src/model.ts';

function server(handler) {
  return new Promise((resolve) => {
    const s = createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
  });
}

test('Responses 返回 404 时退回 Chat Completions，并记住选择', async () => {
  const hits = [];
  const s = await server((req, res) => {
    hits.push(req.url);
    if (req.url === '/responses') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"not found"}}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'chat 回落成功' } }],
      usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 6 }, completion_tokens_details: { reasoning_tokens: 2 } },
    }));
  });
  const endpoint = { baseUrl: `http://127.0.0.1:${s.address().port}`, model: 'fake', apiKey: 'k', source: 'test' };
  const opts = { instructions: 'hi', messages: [{ role: 'user', text: '你好' }], maxTokens: 16, temperature: 0.5, timeoutMs: 5000 };

  const first = await complete(endpoint, opts);
  assert.equal(first.text, 'chat 回落成功');
  assert.deepEqual(first.usage, { promptTokens: 10, completionTokens: 4, cacheHitTokens: 6, cacheMissTokens: 4, reasoningTokens: 2 });
  assert.deepEqual(hits, ['/responses', '/chat/completions']);

  const second = await complete(endpoint, opts);
  assert.equal(second.text, 'chat 回落成功');
  assert.deepEqual(hits, ['/responses', '/chat/completions', '/chat/completions'], '第二次直接走 chat');
  s.close();
});

test('Responses 正常时解析 output_text 与用量', async () => {
  const s = await server((req, res) => {
    assert.equal(req.url, '/responses');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'r1', object: 'response', model: 'fake', status: 'completed',
      output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第一行' }, { type: 'output_text', text: '第二行' }] },
      ],
      usage: { input_tokens: 20, output_tokens: 8, input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 3 } },
    }));
  });
  const endpoint = { baseUrl: `http://127.0.0.1:${s.address().port}`, model: 'fake', apiKey: 'k', source: 'test' };
  const result = await complete(endpoint, { instructions: 'hi', messages: [{ role: 'user', text: '你好' }], maxTokens: 16, temperature: 0.5, timeoutMs: 5000 });
  assert.equal(result.text, '第一行\n第二行');
  assert.deepEqual(result.usage, { promptTokens: 20, completionTokens: 8, cacheHitTokens: 5, cacheMissTokens: 15, reasoningTokens: 3 });
  s.close();
});

test('HTTP 401 不重试，错误里带状态与原因', async () => {
  let calls = 0;
  const s = await server((req, res) => {
    calls++;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{"error":{"message":"bad key"}}');
  });
  const endpoint = { baseUrl: `http://127.0.0.1:${s.address().port}`, model: 'fake', apiKey: 'k', source: 'test' };
  await assert.rejects(
    () => complete(endpoint, { instructions: 'hi', messages: [{ role: 'user', text: '你好' }], maxTokens: 16, temperature: 0.5, timeoutMs: 5000 }),
    /HTTP 401.*bad key/s,
  );
  assert.equal(calls, 1);
  s.close();
});

test('work 档：Responses 的 function_call 解析与往返格式', async () => {
  const bodies = [];
  const s = await server(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    bodies.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (bodies.length === 1) {
      res.end(JSON.stringify({
        id: 'r1', object: 'response', model: 'fake', status: 'completed',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '我先看看文件。' }] },
          { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      }));
    } else {
      res.end(JSON.stringify({
        id: 'r2', object: 'response', model: 'fake', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '读到了 42。' }] }],
        usage: { input_tokens: 12, output_tokens: 4 },
      }));
    }
  });
  const endpoint = { baseUrl: `http://127.0.0.1:${s.address().port}`, model: 'fake', apiKey: 'k', source: 'test' };

  const first = await completeTurn(endpoint, {
    instructions: 'hi',
    messages: [{ role: 'user', text: '读 a.txt' }],
    tools: [{ name: 'read_file', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
    maxTokens: 16,
    temperature: 0.5,
    timeoutMs: 5000,
  });
  assert.equal(first.text, '我先看看文件。');
  assert.deepEqual(first.toolCalls, [{ id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' }]);
  assert.equal(bodies[0].tools[0].name, 'read_file');
  assert.equal(bodies[0].tool_choice, 'auto');

  const second = await completeTurn(endpoint, {
    instructions: 'hi',
    messages: [
      { role: 'user', text: '读 a.txt' },
      { role: 'assistant', text: '我先看看文件。', toolCalls: [{ id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
      { role: 'tool', callId: 'call_1', name: 'read_file', text: '42' },
    ],
    tools: [{ name: 'read_file', description: '读文件', parameters: { type: 'object' } }],
    maxTokens: 16,
    temperature: 0.5,
    timeoutMs: 5000,
  });
  assert.equal(second.text, '读到了 42。');
  const input = bodies[1].input;
  assert.ok(input.some((item) => item.type === 'function_call' && item.call_id === 'call_1'));
  assert.ok(input.some((item) => item.type === 'function_call_output' && item.call_id === 'call_1' && item.output === '42'));
  const assistant = input.find((item) => item.type === 'message' && item.role === 'assistant');
  assert.equal(assistant.content[0].text, '我先看看文件。');
  s.close();
});

test('work 档：Chat Completions 的 tool_calls 解析与回传', async () => {
  const bodies = [];
  const s = await server(async (req, res) => {
    if (req.url === '/responses') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"not found"}}');
      return;
    }
    const body = JSON.parse(await readBody(req));
    bodies.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (bodies.length === 1) {
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } }],
          },
        }],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '好了，b.txt 是 7。' } }] }));
    }
  });
  const endpoint = { baseUrl: `http://127.0.0.1:${s.address().port}`, model: 'fake', apiKey: 'k', source: 'test' };
  const tools = [{ name: 'read_file', description: '读文件', parameters: { type: 'object' } }];

  const first = await completeTurn(endpoint, {
    instructions: 'hi', messages: [{ role: 'user', text: '读 b.txt' }], tools, maxTokens: 16, temperature: 0.5, timeoutMs: 5000,
  });
  assert.deepEqual(first.toolCalls, [{ id: 'c1', name: 'read_file', arguments: '{"path":"b.txt"}' }]);

  const second = await completeTurn(endpoint, {
    instructions: 'hi',
    messages: [
      { role: 'user', text: '读 b.txt' },
      { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"b.txt"}' }] },
      { role: 'tool', callId: 'c1', name: 'read_file', text: '7' },
    ],
    tools,
    maxTokens: 16,
    temperature: 0.5,
    timeoutMs: 5000,
  });
  assert.equal(second.text, '好了，b.txt 是 7。');
  const messages = bodies[1].messages;
  assert.ok(messages.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls[0].id === 'c1'));
  assert.ok(messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1' && m.content === '7'));
  s.close();
});

test('work 档：空文本且没有工具调用 → 失败类别 empty', async () => {
  const s = await server((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ output: [{ type: 'message', role: 'assistant', content: [] }] }));
  });
  const endpoint = { baseUrl: `http://127.0.0.1:${s.address().port}`, model: 'fake', apiKey: 'k', source: 'test' };
  await assert.rejects(
    () => completeTurn(endpoint, { instructions: 'hi', messages: [{ role: 'user', text: 'x' }], tools: [], maxTokens: 8, temperature: 0, timeoutMs: 5000 }),
    (error) => error.kind === 'empty',
  );
  s.close();
});

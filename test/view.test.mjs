import test from 'node:test';
import assert from 'node:assert/strict';
import { followConversation } from '../view.mjs';

// 拦截 process.stdout.write 与 close 事件，验证 followConversation 渲染结果并在首轮输出后优雅退出。
async function captureFollow({ messages, lang }) {
  const chunks = [];
  const origWrite = process.stdout.write;
  let reads = 0;
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    if (typeof rest.at(-1) === 'function') rest.at(-1)();
    return true;
  };
  try {
    await followConversation({
      read: async () => {
        reads += 1;
        if (reads >= 2) process.stdout.emit('close');
        return messages;
      },
      id: 'omp:view-test',
      title: 'Live view',
      lang,
      style: text => text,
      quote: s => String(s),
      multiline: s => String(s),
    });
  } finally {
    process.stdout.write = origWrite;
  }
  return chunks.join('');
}

test('followConversation renders progress entries in English and Chinese without throwing', async () => {
  const messages = [
    { role: 'user', text: 'run checks' },
    { role: 'progress', text: '[running] 3 tool call(s) in progress (latest: bash).' },
    { role: 'assistant', text: 'all green' },
  ];
  const en = await captureFollow({ messages, lang: 'en' });
  assert.match(en, /\[user\] run checks/);
  assert.match(en, /\[progress\] \[running\] 3 tool call\(s\) in progress/);
  assert.match(en, /\[assistant\] all green/);

  const zh = await captureFollow({ messages, lang: 'zh' });
  assert.match(zh, /\[用户\] run checks/);
  assert.match(zh, /\[进度\] \[running\] 3 tool call\(s\) in progress/);
  assert.match(zh, /\[助手\] all green/);
});

test('followConversation still rejects unsupported message roles', async () => {
  await assert.rejects(
    captureFollow({ messages: [{ role: 'system', text: 'unexpected' }], lang: 'en' }),
    /Invalid conversation history/,
  );
});

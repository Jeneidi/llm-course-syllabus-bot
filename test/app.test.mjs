import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

// Stub only the CDN renderers. Exercise the real event handlers without a browser.
registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith('https://esm.sh/')) return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,export const marked={parse:s=>s};export default {sanitize:s=>s}' };
  },
});

function element() {
  return {
    dataset: {}, children: [], value: '',
    addEventListener(name, fn) { this[name] = fn; },
    appendChild(child) { this.children.push(child); },
    querySelector() { return null; },
    focus() {}, remove() {},
  };
}

async function page(t, answer) {
  const elements = {};
  globalThis.document = {
    getElementById: id => elements[id] ??= element(),
    createElement: () => ({ ...element(), querySelector: () => ({}) }),
  };
  globalThis.sessionStorage = { getItem: () => 'offline' };
  const stores = [], attached = [], questions = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (url.endsWith('/vector_stores')) return Response.json({ id: 'vs' + stores.push(url) });
    if (url === '/api/openai/files') return Response.json({ id: body.get('file').name });
    if (url.endsWith('/files')) attached.push(url);
    if (url.endsWith('/responses')) {
      const payload = JSON.parse(body);
      questions.push(payload);
      if (payload.stream) {
        const event = { type: 'response.completed', response: answer };
        return new Response('data: ' + JSON.stringify(event) + '\n\n');
      }
      return Response.json(answer);
    }
    return Response.json({ status: 'completed' });
  });
  await import('../app.js?' + encodeURIComponent(t.name));
  const input = elements['file-input'];
  const limit = 4 * 1024 * 1024;
  input.files = [limit, 1, limit + 1].map((size, i) =>
    new File([new Uint8Array(size)], i + '.pdf', { type: 'application/pdf' }));
  input.change();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements['send-btn'].disabled, false);
  elements['chat-input'].value = 'When is the midterm?';
  await elements['chat-form'].submit({ preventDefault() {} });
  return { stores, attached, questions, last: elements['chat-log'].children.at(-1) };
}

test('parallel uploads share the searched store', async t => {
  const { stores, attached, questions, last } = await page(t, {
    status: 'completed',
    output: [
      { type: 'file_search_call', status: 'completed' },
      { type: 'message', content: [{
        type: 'output_text', text: 'October 14.',
        annotations: [{ type: 'file_citation', file_id: '0.pdf', filename: '0.pdf' }],
      }] },
    ],
  });
  assert.equal(stores.length, 1);
  assert.deepEqual(attached, Array(2).fill('/api/openai/vector_stores/vs1/files'));
  assert.deepEqual(questions[0].tools[0].vector_store_ids, ['vs1']);
  assert.equal(last.innerHTML, 'October 14.');
  assert.equal(last.children[0].children[0].textContent, '0.pdf');
});

test('uncited text is never shown as an answer', async t => {
  const { last } = await page(t, {
    status: 'completed',
    output: [
      { type: 'file_search_call', status: 'completed' },
      { type: 'message', content: [{ type: 'output_text', text: 'October 14' }] },
    ],
  });
  assert.equal(last.className, 'msg error');
});

test('repository links and upload limit', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const links = [...html.matchAll(/href="https:\/\/github.com\/Jeneidi\/([^"]+)"/g)];
  assert.ok(links.length && links.every(([, repo]) => repo === 'llm-course-syllabus-bot'));
  assert.match(html, /4 MiB per file/);
});

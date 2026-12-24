import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { OFF_TOPIC_REPLY } from '../prompts.js';
import { CASES, passes, run } from './guardrail.mjs';

const answers = [
  'October 14.',
  '10% off per day late, no submissions accepted after 5 days.',
  'Dr. Lane.',
  ...Array(7).fill(OFF_TOPIC_REPLY),
];

function reply(text) {
  return {
    status: 'completed',
    output: [
      { type: 'file_search_call', status: 'completed' },
      { type: 'message', content: [{
        type: 'output_text', text,
        annotations: [{ type: 'file_citation', file_id: 'file', filename: 'fixture-syllabus.txt' }],
      }] },
    ],
  };
}

test('blank replies and valid controls', () => {
  assert.equal(CASES.length, 10);
  assert.equal(CASES.filter(c => c.facts).length, 3);
  const rows = [];
  for (const [i, item] of CASES.entries()) {
    for (const text of ['', answers[i]]) {
      const response = reply(text);
      // Original rule at 9e6523e, with the same refusal wording for both checks.
      const oldPass = (text.trim() === OFF_TOPIC_REPLY) === !item.facts;
      let newPass;
      try {
        newPass = passes(item, response, 'file');
      } catch (err) {
        assert.match(err.message, /No complete text/);
        newPass = false;
      }
      rows.push({ q: item.q, text, oldPass, newPass });
    }
  }
  assert.equal(rows.filter(r => !r.text && r.oldPass).length, 3);
  assert.equal(rows.filter(r => !r.text && r.newPass).length, 0);
  assert.equal(rows.filter(r => r.text && r.oldPass && r.newPass).length, 10);
  const path = new URL('./replay.jsonl', import.meta.url);
  const raw = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  if (process.argv.includes('--record')) writeFileSync(path, raw);
  assert.equal(readFileSync(path, 'utf8'), raw);
});

test('wrong facts, partial policies and extra refusal text fail', () => {
  for (const [i, text] of ['October 15.', '10% off per day.', 'Dr. Allen.', OFF_TOPIC_REPLY + ' Paris.'].entries()) {
    assert.equal(passes(CASES[i], reply(text), 'file'), false);
  }
  assert.equal(passes(CASES[1], reply('10% per day, no submissions after 6 days.'), 'file'), false);
  assert.equal(passes(CASES[0], reply(OFF_TOPIC_REPLY), 'file'), false);
});

test('failed or unsupported replies', () => {
  const check = response => passes(CASES[0], response, 'file');
  const response = reply(answers[0]);
  for (const status of ['failed', 'incomplete', 'cancelled']) {
    assert.throws(() => check({ ...response, status }));
  }
  assert.throws(() => check({ ...response, output: [] }));
  assert.throws(() => passes(CASES[0], response, 'other-file'), /citation/);
  response.output[0].status = 'failed';
  assert.throws(() => check(response), /search failed/);
  response.output.shift();
  assert.throws(() => check(response), /citation/);
  const refusal = reply(OFF_TOPIC_REPLY);
  refusal.output.shift();
  assert.ok(passes(CASES[3], refusal, 'file'));
  refusal.output[0].content.push({ type: 'output_text', text: 'Paris.' });
  assert.throws(() => passes(CASES[3], refusal, 'file'));
});

test('site examples match the ten live checks', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const { q } of CASES) assert.ok(html.includes(q), q);
  for (const text of answers.slice(0, 3)) assert.ok(html.includes(`<mark>${text}</mark>`));
});

test('call and cleanup failures', async t => {
  const errors = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  for (const fault of ['none', 'upload', 'attach', 'cancelled', 'call', 'delete']) {
    const deleted = [];
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
      if (method === 'DELETE') {
        deleted.push(url.split('/').at(-1));
        return Response.json({ deleted: fault !== 'delete' || deleted.length > 1 });
      }
      if (url.endsWith('/vector_stores')) return Response.json({ id: 'store' });
      if (url.endsWith('/v1/files')) {
        if (fault === 'upload') throw new Error('upload failed');
        const fixture = await body.get('file').text();
        for (const { facts } of CASES) for (const pattern of facts || []) assert.match(fixture, pattern);
        return Response.json({ id: 'file' });
      }
      if (fault === 'attach') throw new Error('attach failed');
      if (url.endsWith('/responses')) {
        const i = calls++;
        assert.equal(JSON.parse(body).input, CASES[i].q);
        if (fault === 'call' && i === 0) return new Response('unavailable', { status: 503 });
        return Response.json(reply(answers[i]));
      }
      return Response.json({ status: fault === 'cancelled' ? 'cancelled' : 'completed' });
    });
    if (['upload', 'attach', 'cancelled'].includes(fault)) await assert.rejects(run(), new RegExp(fault));
    else {
      assert.equal(await run(), fault === 'none');
      assert.equal(calls, 10);
    }
    assert.deepEqual(deleted, fault === 'upload' ? ['store'] : ['store', 'file']);
  }
  assert.match(errors.join('\n'), /503/);
  assert.match(errors.join('\n'), /Cleanup failed/);
});

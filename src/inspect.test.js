import { test } from 'node:test';
import assert from 'node:assert/strict';
import { definiteReason, finalReason, linkKind, parsePostStatus } from './inspect.js';

const post = (code, msg) => ({ url: 'x', kind: 'post', http: 200, status: { code, msg } });

test('причина читается со страницы поста', () => {
  assert.deepEqual(parsePostStatus('{"statusCode":10204,"statusMsg":"item doesn\'t exist","x":1}'), { code: 10204, msg: "item doesn't exist" });
  assert.equal(parsePostStatus('<html>captcha</html>'), null);
});

test('каждая причина TikTok даёт свой текст (ответы взяты с живых страниц 18.12.2026)', () => {
  assert.match(definiteReason(post(10204, 'content_classification,status_deleted')), /удалено из TikTok/);
  assert.match(definiteReason(post(10204, "item doesn't exist")), /Такого видео/);
  assert.match(definiteReason(post(10204, 'status_self_see')), /скрыл/);
  assert.match(definiteReason(post(10204, 'author_status,status_self_see')), /скрыл/);
  assert.match(definiteReason(post(10222, '')), /закрыты/);
  assert.equal(definiteReason(post(0, '')), null);
  assert.equal(definiteReason(post(10999, 'new_thing')), null);
});

test('ссылка не на видео', () => {
  assert.equal(linkKind('https://www.tiktok.com/@a/photo/123?_r=1'), 'post');
  assert.equal(linkKind('https://www.tiktok.com/@a/video/123'), 'post');
  assert.equal(linkKind('https://www.tiktok.com/@a/live'), 'live');
  assert.equal(linkKind('https://www.tiktok.com/@a'), 'profile');
  assert.equal(linkKind('https://www.tiktok.com/?_r=1'), 'other');
  assert.match(definiteReason({ kind: 'profile' }), /профиль/);
});

test('«ограничил» только когда TikTok действительно ограничил', () => {
  assert.match(finalReason({ kind: 'post', http: 429, status: null }).text, /ограничил/);
  assert.doesNotMatch(finalReason(post(0, ''), 'No video formats found').text, /ограничил/);
  assert.match(finalReason(post(0, ''), 'No video formats found').text, /не отдаёт/);
  assert.match(finalReason({ kind: null, http: 0, status: null }).text, /не отвечает/);
  assert.match(finalReason(post(10999, 'new_thing')).text, /10999/);
});

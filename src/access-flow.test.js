import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-test-'));
process.env.BOT_TOKEN = '1:test';
process.env.OWNER_ID = '100';
process.env.TMP_DIR = path.join(tmp, 'tmp');
process.env.CHANNEL = '@TestChannel';
delete process.env.TELEGRAM_API_ROOT;

const { bot } = await import('./bot.js');
const access = await import('./access.js');
const { cutText, downloadUrlToFile, FileTooLargeError } = await import('./tikwm.js');
const { parseSsstikVideoUrl } = await import('./ssstik.js');
const { mapYtDlpError } = await import('./errors.js');

bot.botInfo = { id: 1, is_bot: true, first_name: 't', username: 'test_bot' };
let sent = [];
let status = 'member';
// Вся сеть Telegram подменена: наружу ничего не уходит.
bot.api.config.use(async (_prev, method, payload) => {
  if (method === 'getChatMember') {
    if (status === 'error') return { ok: false, error_code: 400, description: 'no rights' };
    return { ok: true, result: { status } };
  }
  sent.push({ method, ...payload });
  return { ok: true, result: { message_id: 1, chat: { id: payload.chat_id } } };
});
beforeEach(() => { sent = []; });

let n = 0;
const say = (id, text) => bot.handleUpdate({
  update_id: ++n,
  message: {
    message_id: n, date: 0, text, chat: { id, type: 'private' }, from: { id, is_bot: false, first_name: 'u' },
    entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.length }] : [],
  },
});
const press = (id, data) => bot.handleUpdate({
  update_id: ++n,
  callback_query: { id: '1', chat_instance: '1', data, from: { id, is_bot: false, first_name: 'u' },
    message: { message_id: 1, date: 0, text: 'x', chat: { id, type: 'private' } } },
});
const texts = (id) => sent.filter((s) => s.method === 'sendMessage' && s.chat_id === id).map((s) => s.text).join('|');

test('подписчик сразу допущен, владельца не беспокоим', async () => {
  status = 'member';
  await say(1, '/start');
  assert.match(texts(1), /скачивание разрешено.*Привет/s);
  assert.equal(access.isAllowed(1), true);
  assert.equal(sent.some((s) => String(s.chat_id) === '100'), false);
  sent = [];
  await say(1, '/start');
  assert.doesNotMatch(texts(1), /разрешено/); // второй раз не повторяем
});

test('не подписан → просим подписаться; подписался и нажал кнопку → доступ', async () => {
  status = 'left';
  await say(2, '/start');
  assert.match(texts(2), /подпишись/);
  assert.equal(access.isAllowed(2), false);
  await press(2, 'subcheck');
  assert.equal(access.isAllowed(2), false);
  status = 'member';
  await press(2, 'subcheck');
  assert.match(texts(2), /скачивание разрешено/);
  assert.equal(access.isAllowed(2), true);
});

test('подписку не проверить → доступа нет, владельцу карточка', async () => {
  status = 'error';
  await press(3, 'subcheck');
  await say(3, '/start');
  assert.equal(access.isAllowed(3), false);
  assert.equal(access.isPending(3), true);
});

test('отозванного подписка не возвращает, «Разрешить» возвращает', async () => {
  status = 'member';
  await say(4, '/start');
  access.revoke(4);
  await say(4, '/start');
  await press(4, 'subcheck');
  assert.equal(access.isAllowed(4), false);
  access.approve(4);
  assert.equal(access.isAllowed(4), true);
});

test('ошибка «нет форматов» больше не называется временным ограничением', () => {
  assert.doesNotMatch(mapYtDlpError('ERROR: No video formats found!').userMessage, /временно/);
  assert.match(mapYtDlpError('HTTP Error 429: Too Many Requests').userMessage, /временно/);
  assert.match(mapYtDlpError('Your IP address is blocked from accessing this post').userMessage, /регионе/);
});

test('ссылка ssstik достаётся из ответа', () => {
  const html = '<a href="https://tikcdn.io/ssstik/m/1">mp3</a><a href="https://tikcdn.io/ssstik/77?st=a&amp;e=1">v</a>';
  assert.equal(parseSsstikVideoUrl(html), 'https://tikcdn.io/ssstik/77?st=a&e=1');
  assert.equal(parseSsstikVideoUrl(''), null);
});

test('обрезка подписи не рвёт эмодзи', () => {
  assert.equal(cutText('aaa😀', 4), 'aaa');
  assert.equal(cutText('  '), undefined);
});

let server, base;
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/declared') res.setHeader('content-length', 5000);
    res.end(Buffer.alloc(5000));
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('загрузка потоком: целый файл и отказ по размеру', async () => {
  const dest = path.join(tmp, 'f');
  await downloadUrlToFile(base + '/x', dest, 5000);
  assert.equal(fs.statSync(dest).size, 5000);
  await assert.rejects(downloadUrlToFile(base + '/x', dest, 4999), FileTooLargeError);
  await assert.rejects(downloadUrlToFile(base + '/declared', dest, 100), FileTooLargeError);
});

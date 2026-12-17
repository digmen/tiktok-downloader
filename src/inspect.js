// Что TikTok сам говорит о ссылке. Загрузчики врут о причине: yt-dlp на любой код 10204
// пишет «Your IP address is blocked», хотя это и удалённое, и скрытое автором видео
// (проверено 18.12.2026). Настоящая причина лежит в данных страницы: statusCode + statusMsg.
import { fetchWithTimeout } from './tikwm.js';

/** Код и причина из HTML страницы поста; null, если данных поста на странице нет. */
export function parsePostStatus(html) {
  const m = html.match(/"statusCode":(\d+),"statusMsg":("(?:[^"\\]|\\.)*")/);
  if (!m) return null;
  return { code: Number(m[1]), msg: JSON.parse(m[2]) };
}

/** Куда ведёт ссылка: post | live | profile | music | other. */
export function linkKind(url) {
  const p = new URL(url).pathname;
  if (/\/(video|photo)\/\d+/i.test(p) || /^\/v\/\d+/i.test(p)) return 'post';
  if (/\/live\/?$/i.test(p)) return 'live';
  if (/^\/music\//i.test(p)) return 'music';
  if (/^\/@[^/]+\/?$/.test(p)) return 'profile';
  return 'other';
}

/** @returns {Promise<{url: string, kind: string|null, http: number, status: {code:number,msg:string}|null}>} */
export async function inspectLink(url) {
  try {
    const res = await fetchWithTimeout(url);
    const finalUrl = res.url || url;
    // Короткая ссылка, которая никуда не перевела, ни о чём не говорит.
    const kind = /^(vm|vt)\./i.test(new URL(finalUrl).hostname) ? null : linkKind(finalUrl);
    let status = null;
    if (kind === 'post') {
      status = parsePostStatus(await res.text());
      // На странице /photo/ данных поста нет, они есть по тому же номеру в /video/.
      if (!status && /\/photo\//i.test(finalUrl)) {
        status = parsePostStatus(await (await fetchWithTimeout(finalUrl.replace(/\/photo\//i, '/video/'))).text());
      }
    }
    return { url: finalUrl, kind, http: res.status, status };
  } catch (e) {
    console.error('[inspect] страница TikTok не открылась:', e.message);
    return { url, kind: null, http: 0, status: null };
  }
}

const LINK_MESSAGES = {
  live: '🔴 Это ссылка на прямой эфир. Бот скачивает только готовые видео и фото-посты.',
  profile: '👤 Это ссылка на профиль, а не на видео. Открой нужное видео → «Поделиться» → «Копировать ссылку».',
  music: '🎵 Это ссылка на звук, а не на видео. Пришли ссылку на само видео.',
  other: '🔗 Ссылка не ведёт на видео: она устарела или скопирована не полностью. Скопируй её заново в TikTok.',
};

const STATUS_RULES = [
  [/status_deleted/, '🗑 Видео удалено из TikTok.'],
  [/doesn.?t exist/, '❌ Такого видео в TikTok нет: оно удалено или в ссылке ошибка.'],
  [/self_see/, '🔒 Автор скрыл это видео: его видит только он сам.'],
  [/friend/, '🔒 Автор открыл это видео только для друзей.'],
  [/secret|private/, '🔒 У автора закрытый аккаунт: видео видят только его подписчики.'],
  [/review|audit/, '🕓 TikTok ещё проверяет это видео или не пропустил его, поэтому не показывает.'],
  [/cross_border|geo|region/, '🌍 TikTok не показывает это видео в стране, где стоит сервер бота.'],
  [/author_status/, '👤 Аккаунт автора удалён или заблокирован, видео недоступно.'],
  [/classification/, '🔞 TikTok показывает это видео только после входа в аккаунт (возрастное ограничение).'],
];

/**
 * Окончательная причина, при которой искать видео дальше бесполезно, или null.
 * Незнакомый код — не окончательная причина: пробуем остальные источники.
 */
export function definiteReason(info) {
  if (info.kind && info.kind !== 'post') return LINK_MESSAGES[info.kind];
  const st = info.status;
  if (!st || st.code === 0) return null;
  for (const [re, text] of STATUS_RULES) if (re.test(st.msg)) return text;
  if (st.code === 10216 || st.code === 10222) return '🔒 Видео или аккаунт автора закрыты, поэтому скачать нельзя.';
  return null;
}

/** Причина, когда не сработал ни один источник. ytError — текст ошибки yt-dlp. */
export function finalReason(info, ytError = '') {
  if (info.status && info.status.code !== 0) {
    return { text: `❌ TikTok не показывает это видео (код ${info.status.code}).`, alert: true };
  }
  if (info.http === 429 || info.http === 403 || /captcha|too many requests|HTTP Error 429/i.test(ytError)) {
    return { text: '⏳ TikTok временно ограничил запросы от бота. Попробуй через несколько минут.', alert: true };
  }
  if (info.status?.code === 0 && /no video formats|no audio formats/i.test(ytError)) {
    return { text: '😕 Видео в TikTok есть, но файл TikTok не отдаёт (так бывает с рекламой). Скачать не получится.', alert: true };
  }
  if (info.status?.code === 0) {
    return { text: '🔧 Видео в TikTok есть, но скачать его сейчас не вышло: сбой на стороне бота. Попробуй через несколько минут.', alert: true };
  }
  if (info.http >= 200 && info.http < 400) {
    return { text: '😕 Скачать не вышло, а причину TikTok не сообщил. Попробуй через несколько минут или пришли другую ссылку.', alert: true };
  }
  return { text: '📡 TikTok сейчас не отвечает боту. Попробуй через несколько минут.', alert: true };
}

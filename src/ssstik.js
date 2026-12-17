// Третий источник: ssstik.io. Нужен для роликов, у которых веб-версия TikTok отдаёт
// описание без самого файла (пустой playAddr): tikwm отвечает «Url parsing is failed»,
// yt-dlp — «No video formats found». Найдено 17.12.2026 на рекламе мини-сериалов.
// Только видео: слайдшоу сюда не доходят.
import { downloadUrlToFile, fetchWithTimeout } from './tikwm.js';

const HOME = 'https://ssstik.io/en';
// При частых запросах сервис отвечает 200 с пустым телом — ждём и повторяем.
const RETRY_DELAYS_MS = [0, 8_000, 20_000];

export class SourceUnavailableError extends Error {}

/** Прямая ссылка на видео из HTML-ответа ssstik или null. */
export function parseSsstikVideoUrl(html) {
  for (const m of html.matchAll(/href="(https:\/\/[^"]+)"/g)) {
    const url = m[1].replace(/&amp;/g, '&');
    if (/^https:\/\/tikcdn\.io\/ssstik\/\d/.test(url)) return url;
  }
  return null;
}

async function requestOnce(url) {
  const page = await fetchWithTimeout(HOME);
  if (!page.ok) throw new Error(`ssstik HTTP ${page.status}`);
  const token = (await page.text()).match(/s_tt\s*=\s*'([^']+)'/)?.[1];
  if (!token) throw new Error('ssstik: не найден токен страницы');
  const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  const res = await fetchWithTimeout('https://ssstik.io/abc?url=dl', {
    method: 'POST',
    headers: { 'HX-Request': 'true', Referer: HOME, Cookie: cookie },
    body: new URLSearchParams({ id: url, locale: 'en', tt: token }),
  }, 30_000);
  if (!res.ok) throw new Error(`ssstik HTTP ${res.status}`);
  return res.text();
}

// Запросы строго по одному: параллельные сразу упираются в ограничение частоты.
let chain = Promise.resolve();

export function resolveSsstik(url) {
  const task = chain.then(async () => {
    let last;
    for (const delay of RETRY_DELAYS_MS) {
      if (delay) await new Promise((r) => setTimeout(r, delay));
      try {
        const html = await requestOnce(url);
        const videoUrl = parseSsstikVideoUrl(html);
        if (videoUrl) return videoUrl;
        if (/currently unavailable/i.test(html)) throw new SourceUnavailableError('ssstik: видео недоступно');
        last = new Error(html ? 'ssstik: в ответе нет видео' : 'ssstik: пустой ответ');
      } catch (e) {
        if (e instanceof SourceUnavailableError) throw e;
        last = e;
      }
    }
    throw last;
  });
  chain = task.catch(() => {});
  return task;
}

export async function downloadViaSsstik(url, dest, maxBytes) {
  return downloadUrlToFile(await resolveSsstik(url), dest, maxBytes);
}

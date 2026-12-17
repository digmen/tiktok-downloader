import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Резолвер TikTok через бесплатный API tikwm.com. Используется как основной
// источник (даёт ВСЕ картинки слайдшоу и видео без водяного знака), а yt-dlp
// остаётся запасным вариантом на случай, если tikwm недоступен.

const API = 'https://tikwm.com/api/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export async function fetchWithTimeout(url, opts = {}, timeoutMs = 20_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, ...(opts.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

// Обрезка по символам, а не по половинкам эмодзи: иначе Telegram отвечает
// «strings must be encoded in UTF-8» и не принимает сообщение.
export function cutText(text, max) {
  const s = String(text || '').trim().toWellFormed();
  const cut = s.length <= max ? s : s.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  return cut || undefined;
}

// Абсолютный URL: tikwm иногда отдаёт относительные пути.
function abs(u) {
  if (!u) return null;
  return u.startsWith('/') ? 'https://tikwm.com' + u : u;
}

/**
 * Запрашивает у tikwm данные поста. Бросает ошибку при любой неудаче —
 * вызывающий код тогда откатывается на yt-dlp.
 * @returns {Promise<
 *   | { type: 'photo', title?: string, imageUrls: string[], audioUrl: string|null }
 *   | { type: 'video', title?: string, videoUrl: string, audioUrl: string|null, duration?: number }
 * >}
 */
export async function resolveTikwm(url) {
  const res = await fetchWithTimeout(`${API}?hd=1&url=${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error(`tikwm HTTP ${res.status}`);
  const json = await res.json();
  if (json.code !== 0 || !json.data) {
    throw new Error(`tikwm code=${json.code} msg=${json.msg || ''}`);
  }
  const d = json.data;
  const title = cutText(d.title, 200);

  if (Array.isArray(d.images) && d.images.length) {
    return {
      type: 'photo',
      title,
      imageUrls: d.images.map(abs).filter(Boolean),
      audioUrl: abs(d.music),
    };
  }

  const videoUrl = abs(d.hdplay || d.play || d.wmplay);
  if (!videoUrl) throw new Error('tikwm: нет ссылки на видео');
  return { type: 'video', title, videoUrl, audioUrl: abs(d.music), duration: d.duration };
}

export class FileTooLargeError extends Error {}

// Обрываем, если данные не идут столько времени. Общего предела нет: большой файл
// может качаться долго, важно лишь, что он качается.
const STALL_MS = 45_000;

/**
 * Скачивает URL в файл потоком (файл до 1,9 ГБ в память не помещается).
 * Размер проверяется по Content-Length и по факту. Возвращает путь.
 */
export async function downloadUrlToFile(url, dest, maxBytes) {
  const ctrl = new AbortController();
  let timer;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(new Error('download stalled')), STALL_MS);
  };
  alive();
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`download HTTP ${res.status}`);

    const declared = Number(res.headers.get('content-length'));
    if (maxBytes && declared > maxBytes) {
      throw new FileTooLargeError(`file too large (${declared} bytes)`);
    }

    let total = 0;
    const guard = new Transform({
      transform(chunk, _enc, cb) {
        alive();
        total += chunk.length;
        if (maxBytes && total > maxBytes) cb(new FileTooLargeError(`file too large (>${maxBytes} bytes)`));
        else cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), guard, createWriteStream(dest), { signal: ctrl.signal });
    if (!total) throw new Error('download: пустой файл');
    return dest;
  } finally {
    clearTimeout(timer);
    ctrl.abort(); // закрыть соединение, если вышли раньше конца файла
  }
}

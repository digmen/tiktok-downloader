import { Bot, InlineKeyboard, InputFile, InputMediaBuilder } from 'grammy';
import { autoRetry } from '@grammyjs/auto-retry';
import { config } from './config.js';
import { extractTikTokUrl } from './urls.js';
import { checkUserLimit, refundUserLimit } from './limits.js';
import { enqueueDownload, queuePosition, queueStats } from './queue.js';
import { cleanupJob, hasEnoughDisk } from './downloader.js';
import { UserFacingError } from './errors.js';
import { addPending, approve, deny, isAllowed, isBlocked, isPending, listAllowed, revoke } from './access.js';
import { PROMO, checkSubscribed, sendSubscribePrompt, subscriptionGate } from './channel.js';
import { logUsage, usageStats, usersByActivity } from './usage.js';

export const bot = new Bot(config.botToken, {
  // Отправка файла в 1,9 ГБ не укладывается в обычный предел grammY (500 секунд).
  client: config.telegramApiRoot ? { apiRoot: config.telegramApiRoot, timeoutSeconds: 1800 } : undefined,
});

// Автоповтор при 429 (Too Many Requests) и временных сбоях Telegram.
bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }));

// Вход через подписку на канал — раньше доступа: неподписанному не нужна карточка владельцу.
// Только личка. 07.12.2026: в личных сообщениях канала боты-админы отвечали друг другу
// «подпишись на канал» без остановки.
bot.use((ctx, next) => (ctx.chat && ctx.chat.type !== 'private' ? undefined : next()));
subscriptionGate(bot, {
  onSubscribed: (id) => {
    if (isBlocked(id)) return false;
    approve(id);
    return true;
  },
});

// Подписан на канал → доступ сразу (просьба владельца 17.12.2026). Карточка владельцу
// остаётся на случай, когда Telegram не дал проверить подписку. Кому владелец отказал
// или отозвал доступ, тех подписка не возвращает.
bot.use(async (ctx, next) => {
  const from = ctx.from;
  if (!from) return;
  if (isAllowed(from.id)) return next();
  if (ctx.callbackQuery) return next();
  if (isBlocked(from.id)) {
    await ctx.reply('🚫 Доступ закрыт автором бота.');
    return;
  }

  if (config.channel) {
    const st = await checkSubscribed(ctx.api, from.id);
    if (st === 'yes') {
      approve(from.id);
      // На /start следом придёт приветствие, реклама уже в нём.
      const start = ctx.message?.text?.startsWith('/start');
      await ctx.reply('✅ Вижу подписку на канал — скачивание разрешено!' + (start ? '' : `\n\n${PROMO}`));
      return next();
    }
    if (st === 'no') return sendSubscribePrompt(ctx);
  }

  if (isPending(from.id)) {
    await ctx.reply('⏳ Запрос уже отправлен автору бота — жди подтверждения.');
    return;
  }
  addPending(from.id, { username: from.username, firstName: from.first_name });
  await ctx.reply('📨 Запрос отправлен автору бота. Подтвердит — напишу тебе.');
  const who = from.username ? '@' + from.username : from.first_name || `id ${from.id}`;
  await bot.api
    .sendMessage(config.ownerId, `🆕 Хочет пользоваться TikTok-ботом: ${who} (id ${from.id})`, {
      reply_markup: new InlineKeyboard().text('✅ Разрешить', `allow:${from.id}`).text('🚫 Отклонить', `deny:${from.id}`),
    })
    .catch(() => {});
});

bot.callbackQuery(/^allow:(\d+)$/, async (ctx) => {
  if (String(ctx.from.id) !== String(config.ownerId)) return ctx.answerCallbackQuery();
  const id = ctx.match[1];
  approve(id);
  await ctx.answerCallbackQuery({ text: 'Разрешено' });
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await ctx.editMessageText(`${ctx.callbackQuery.message.text}\n\n✅ Разрешено`).catch(() => {});
  await bot.api.sendMessage(id, `✅ Доступ открыт! Пришли ссылку на TikTok-видео.\n\n${PROMO}`).catch(() => {});
});

bot.callbackQuery(/^deny:(\d+)$/, async (ctx) => {
  if (String(ctx.from.id) !== String(config.ownerId)) return ctx.answerCallbackQuery();
  const id = ctx.match[1];
  deny(id);
  await ctx.answerCallbackQuery({ text: 'Отклонено' });
  await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  await ctx.editMessageText(`${ctx.callbackQuery.message.text}\n\n🚫 Отклонено`).catch(() => {});
  await bot.api.sendMessage(id, '🚫 Доступ не дали.').catch(() => {});
});

bot.command('users', (ctx) => {
  if (String(ctx.from?.id) !== String(config.ownerId)) return;
  const list = listAllowed();
  ctx.reply(list.length ? '👥 Разрешены:\n' + list.join('\n') : 'Пока никого, кроме тебя.');
});
bot.command('revoke', (ctx) => {
  if (String(ctx.from?.id) !== String(config.ownerId)) return;
  const id = (ctx.match ?? '').trim();
  if (!id) return ctx.reply('/revoke <id>');
  revoke(id);
  ctx.reply(`Отозвано: ${id}`);
});

const WELCOME = [
  '👋 Привет!',
  'Я скачиваю видео из TikTok в лучшем качестве.',
  '',
  'Просто пришли мне ссылку на видео — и я верну его файлом.',
  '',
  'Поддерживаются ссылки вида tiktok.com/... и короткие vm.tiktok.com / vt.tiktok.com',
  '',
  PROMO,
].join('\n');

// Уведомление админа (например, о признаках блокировки по IP).
async function alertAdmin(text) {
  if (!config.adminChatId) return;
  try {
    await bot.api.sendMessage(config.adminChatId, `⚠️ ${text}`);
  } catch (e) {
    console.error('[bot] Не удалось уведомить админа:', e.message);
  }
}

bot.command('start', (ctx) => ctx.reply(WELCOME));
bot.command('help', (ctx) => ctx.reply(WELCOME));

// --- Простая статистика (in-memory, сбрасывается при рестарте) ---
const startedAt = Date.now();
const stats = { ok: 0, fail: 0 };

function isAdmin(ctx) {
  return config.adminChatId && String(ctx.from?.id) === String(config.adminChatId);
}

function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [d ? `${d}д` : '', h ? `${h}ч` : '', `${m}м`].filter(Boolean).join(' ');
}

// /ping — быстрая проверка, что бот жив (доступно всем).
bot.command('ping', (ctx) => ctx.reply('🏓 pong'));

// /stats — статистика сервера (только для админа). Верх — с рестарта процесса
// (как раньше), низ — persisted (переживает рестарт, из usage.jsonl).
bot.command('stats', (ctx) => {
  if (!isAdmin(ctx)) return; // молча игнорируем чужих
  const q = queueStats();
  const total = stats.ok + stats.fail;
  const u = usageStats();
  const text = [
    '📊 Статистика (с рестарта)',
    `⏱ Аптайм: ${formatUptime(Date.now() - startedAt)}`,
    `✅ Успешно: ${stats.ok}`,
    `❌ С ошибкой: ${stats.fail}`,
    `📈 Всего запросов: ${total}`,
    `⏳ В очереди: ${q.size}, качается сейчас: ${q.pending}`,
    '',
    '📊 За всё время',
    `👥 Уникальных пользователей: ${u.uniqueUsersAllTime}`,
    `📈 Всего скачиваний: ${u.totalEvents} (✅ ${u.ok} · ❌ ${u.fail})`,
    `🗓 Активны за 7 дней: ${u.last7d.users} чел., ${u.last7d.events} загрузок`,
    `🗓 Активны за 30 дней: ${u.last30d.users} чел., ${u.last30d.events} загрузок`,
  ].join('\n');
  return ctx.reply(text);
});

// /activeusers — кто реально скачивал (не путать с /users — там просто допущенные),
// отсортировано по последней активности, самые свежие сверху.
bot.command('activeusers', (ctx) => {
  if (!isAdmin(ctx)) return;
  const list = usersByActivity();
  if (!list.length) return ctx.reply('Пока никто ничего не скачивал.');
  const lines = list.slice(0, 50).map((u) => {
    const who = u.username ? '@' + u.username : `id ${u.userId}`;
    const last = new Date(u.lastTs).toISOString().slice(0, 16).replace('T', ' ');
    return `${who} — ${u.events} загрузок (✅${u.ok}), последний раз ${last}`;
  });
  const more = list.length > 50 ? `\n…и ещё ${list.length - 50}` : '';
  return ctx.reply(`👥 Активные пользователи (${list.length}):\n` + lines.join('\n') + more);
});

// Задача целиком (скачать + отправить) не дольше этого. Иначе одна повисшая
// загрузка держит пользователя вечно (так было 08.11.2026: видео скачалось,
// а отправка в Telegram зависла без ошибки).
const JOB_TIMEOUT_MS = (config.downloadTimeoutSec + (config.telegramApiRoot ? 2400 : 600)) * 1000;

class JobTimeoutError extends UserFacingError {
  constructor() {
    super('⏱️ Видео не успело скачаться и отправиться за отведённое время. Попробуй ещё раз.');
    this.name = 'JobTimeoutError';
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new JobTimeoutError()), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Основной обработчик текстовых сообщений со ссылкой.
// Работу НЕ ждём: grammY берёт следующее сообщение только когда обработчик
// вернулся, и 08.11.2026 одна зависшая отправка остановила бота на 4,5 дня.
// Теперь обработчик сразу отпускает очередь, а сама задача живёт отдельно
// (параллельность всё равно ограничивает очередь загрузок).
bot.on('message:text', (ctx) => {
  handleLink(ctx).catch((e) => console.error('[bot] Задача упала мимо обработчика:', e));
});

async function handleLink(ctx) {
  const userId = ctx.from.id;
  const parsed = extractTikTokUrl(ctx.message.text);

  if (!parsed.ok) {
    const messages = {
      no_url: '🔗 Пришлите, пожалуйста, ссылку на видео из TikTok.',
      bad_domain: '🚫 Я умею скачивать только видео из TikTok. Пришлите ссылку tiktok.com',
      too_long: '🔗 Эта ссылка слишком длинная и выглядит некорректной.',
    };
    return ctx.reply(messages[parsed.reason] || messages.no_url);
  }

  // Проверка свободного места на диске.
  if (!(await hasEnoughDisk())) {
    await alertAdmin('Мало места на диске — загрузки приостановлены.');
    return ctx.reply('💾 На сервере бота закончилось место, загрузки на паузе. Автор уже знает, попробуй позже.');
  }

  // Rate-limit на пользователя.
  const limit = checkUserLimit(userId);
  if (!limit.allowed) {
    return ctx.reply(
      `⏳ Вы достигли лимита загрузок. Попробуйте снова через ${limit.retryAfterMin} мин.`,
    );
  }

  let statusMsg;
  try {
    const position = queuePosition();
    const queueNote = position > 1 ? ` (в очереди: ${position})` : '';
    statusMsg = await ctx.reply(`⏳ Принял ссылку${queueNote}. Скачиваю…`);
  } catch (e) {
    console.error('[bot] Не удалось отправить статус:', e.message);
  }

  let job;
  try {
    await withTimeout((async () => {
      job = await enqueueDownload(parsed.url);
      // Одну загрузку могут ждать двое: папку удаляет последний, кто отправил.
      job.users = (job.users || 0) + 1;
      await editStatus(ctx, statusMsg, '📤 Загружаю в Telegram…');
      if (job.type === 'photo') await sendPhotoPost(ctx, job);
      else await sendVideoFile(ctx, job);
    })(), JOB_TIMEOUT_MS);
    await deleteStatus(ctx, statusMsg);
    stats.ok++;
    logUsage({ userId, username: ctx.from.username, ok: true });
  } catch (err) {
    stats.fail++;
    logUsage({ userId, username: ctx.from.username, ok: false });
    // Загрузка не состоялась — возвращаем «попытку» пользователю обратно.
    refundUserLimit(userId);

    if (err instanceof UserFacingError) {
      if (err.alertAdmin) await alertAdmin(`Проблема загрузки: ${err.userMessage}\n${parsed.url}`);
      await editStatus(ctx, statusMsg, err.userMessage);
    } else {
      console.error('[bot] Непредвиденная ошибка:', err);
      await alertAdmin(`${job ? 'Telegram не принял файл' : 'Сбой бота'}: ${err.message}\n${parsed.url}`);
      await editStatus(
        ctx,
        statusMsg,
        job
          ? '📤 Видео скачано, но Telegram не принял файл. Автор уже знает, попробуй ещё раз позже.'
          : '🔧 Сбой в самом боте, с видео всё в порядке. Автор уже знает, попробуй позже.',
      );
    }
  } finally {
    // После таймаута повисшая загрузка может ещё держать папку — её уберёт
    // cleanupOrphans при следующем запуске.
    if (job?.jobDir && --job.users === 0) await cleanupJob(job.jobDir);
  }
}

// Отправка видеофайла с корректными метаданными + звук отдельным сообщением.
async function sendVideoFile(ctx, job) {
  const { filePath, audioPath, meta, title } = job;
  const isMp4 = /\.mp4$/i.test(filePath);
  const caption = title ? title.slice(0, 1024) : undefined;
  // Путь, а не поток: grammY сам открывает файл и при повторе (auto-retry)
  // открывает заново. Уже прочитанный поток при повторе отправить нельзя.
  const input = new InputFile(filePath);

  if (isMp4) {
    await ctx.replyWithVideo(input, {
      caption,
      width: meta.width,
      height: meta.height,
      duration: meta.duration,
      supports_streaming: true,
    });
  } else {
    // Нестандартный контейнер — отправляем документом, чтобы точно дошло.
    await ctx.replyWithDocument(input, { caption });
  }

  // Отдельным сообщением — звук из видео (как просили).
  if (audioPath) {
    try {
      await ctx.replyWithAudio(new InputFile(audioPath), {
        title,
        duration: meta.duration,
      });
    } catch (e) {
      console.error('[bot] Не удалось отправить звук из видео:', e.message);
    }
  }
}

// Отправка фото-поста TikTok: все картинки слайдшоу (альбомом) + звук (mp3).
async function sendPhotoPost(ctx, job) {
  const { audioPath, images = [], title } = job;
  const caption = title ? title.slice(0, 1024) : undefined;

  try {
    if (images.length === 1) {
      await ctx.replyWithPhoto(new InputFile(images[0]), { caption });
    } else if (images.length > 1) {
      // Telegram альбом — до 10 фото за раз, поэтому бьём на пачки.
      for (let i = 0; i < images.length; i += 10) {
        const chunk = images.slice(i, i + 10);
        const media = chunk.map((p, idx) =>
          InputMediaBuilder.photo(new InputFile(p), i === 0 && idx === 0 ? { caption } : {}),
        );
        await ctx.replyWithMediaGroup(media);
      }
    }
  } catch (e) {
    console.error('[bot] Не удалось отправить картинки:', e.message);
  }

  // Звук поста — отдельным сообщением.
  if (audioPath) {
    try {
      await ctx.replyWithAudio(new InputFile(audioPath), { title });
    } catch (e) {
      console.error('[bot] Не удалось отправить звук:', e.message);
    }
  }
}

async function editStatus(ctx, statusMsg, text) {
  if (!statusMsg) {
    try {
      await ctx.reply(text);
    } catch { }
    return;
  }
  try {
    await ctx.api.editMessageText(statusMsg.chat.id, statusMsg.message_id, text);
  } catch {
    // Сообщение могло быть удалено/не изменилось — не критично.
  }
}

async function deleteStatus(ctx, statusMsg) {
  if (!statusMsg) return;
  try {
    await ctx.api.deleteMessage(statusMsg.chat.id, statusMsg.message_id);
  } catch { }
}

// Глобальный перехватчик ошибок grammY — бот не должен падать.
bot.catch((err) => {
  console.error('[bot] Ошибка в обработчике:', err.error || err);
});

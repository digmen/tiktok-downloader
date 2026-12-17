// Ошибка с готовым текстом для пользователя. Причины по ссылке — в inspect.js.
// Пользователь никогда не видит "кишки" stderr — только дружелюбный текст.

// Специальный класс ошибки, несущий готовое сообщение для пользователя.
export class UserFacingError extends Error {
  /**
   * @param {string} userMessage  текст для пользователя
   * @param {object} [opts]
   * @param {boolean} [opts.alertAdmin]  нужно ли уведомить админа (напр. rate-limit по IP)
   */
  constructor(userMessage, opts = {}) {
    super(userMessage);
    this.name = 'UserFacingError';
    this.userMessage = userMessage;
    this.alertAdmin = Boolean(opts.alertAdmin);
  }
}

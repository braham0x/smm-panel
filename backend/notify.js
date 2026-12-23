'use strict';
// Telegram notification hook (optional). No-op unless BOTH
// TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set in the environment.
// Token is never logged. Failures never break payment handling.

function makeNotifier({ botToken, chatId, fetchImpl } = {}) {
  const enabled = Boolean(botToken && chatId);
  const doFetch = fetchImpl || fetch;
  return {
    enabled,
    async notify(text) {
      if (!enabled) return { sent: false, reason: 'not configured' };
      try {
        const res = await doFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 4000) }),
        });
        return { sent: res.ok };
      } catch {
        return { sent: false, reason: 'request failed' };
      }
    },
  };
}

module.exports = { makeNotifier };

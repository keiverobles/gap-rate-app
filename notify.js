const fs = require('fs');
const path = require('path');

const TIMEZONE = 'America/Caracas';
const GAP_THRESHOLD = 30;
const ALERT_HOUR_START = 8;
const ALERT_HOUR_END = 20;
const CHECK_INTERVAL_MS = 60_000;
const STATE_FILE = path.join(__dirname, 'data', 'alert-state.json');

const DEFAULT_STATE = {
  lastAlertDate: null,
  lastAlertAt: null,
  lastAlertGap: null,
  alertBlocked: false,
};

let notifyInFlight = false;

function getCaracasParts() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    hour12: false,
  }).formatToParts(new Date());

  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: parseInt(get('hour'), 10),
  };
}

function isWithinAlertWindow() {
  const { hour } = getCaracasParts();
  return hour >= ALERT_HOUR_START && hour <= ALERT_HOUR_END;
}

function readAlertState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      const state = { ...DEFAULT_STATE, ...raw };
      const { date } = getCaracasParts();
      if (state.lastAlertDate && state.lastAlertDate !== date) {
        state.alertBlocked = false;
      }
      if (
        raw.lastAlertDate === date &&
        raw.alertBlocked === undefined
      ) {
        state.alertBlocked = true;
      }
      return state;
    }
  } catch {
    /* ignore corrupt state */
  }
  return { ...DEFAULT_STATE };
}

function writeAlertState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function isAlertBlocked() {
  const { date } = getCaracasParts();
  const state = readAlertState();
  return state.alertBlocked && state.lastAlertDate === date;
}

function markAlertSent(gapPercent) {
  const { date } = getCaracasParts();
  const prev = readAlertState();
  writeAlertState({
    ...prev,
    lastAlertDate: date,
    lastAlertAt: new Date().toISOString(),
    lastAlertGap: gapPercent,
    alertBlocked: true,
  });
}

function getAlertStatus() {
  const state = readAlertState();
  const { date } = getCaracasParts();
  const alertedToday = state.lastAlertDate === date;

  return {
    blocked: state.alertBlocked && alertedToday,
    lastAlertDate: state.lastAlertDate,
    lastAlertAt: alertedToday ? state.lastAlertAt : null,
    lastAlertGap: alertedToday ? state.lastAlertGap : null,
    threshold: GAP_THRESHOLD,
  };
}

function setAlertBlocked(blocked) {
  const state = readAlertState();
  const { date } = getCaracasParts();

  if (blocked) {
    writeAlertState({
      ...state,
      lastAlertDate: state.lastAlertDate || date,
      alertBlocked: true,
    });
  } else {
    writeAlertState({
      ...state,
      alertBlocked: false,
    });
  }

  return getAlertStatus();
}

function formatRate(value) {
  return value.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

async function sendTelegramMessage(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    console.warn('[notify] Telegram no configurado (falta TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID)');
    return false;
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Telegram HTTP ${response.status}: ${body}`);
  }

  return true;
}

function buildAlertMessage(bcv, binance, gapPercent) {
  const sign = gapPercent > 0 ? '+' : '';
  return (
    `🚨 <b>Gap Rate — alerta</b>\n\n` +
    `📈 Gap: <b>${sign}${gapPercent.toFixed(2)} %</b>\n` +
    `🏛️ BCV USD/VES: ${formatRate(bcv)}\n` +
    `💱 Binance USDT/VES: ${formatRate(binance)}`
  );
}

async function notifyFromRates(data) {
  if (!isWithinAlertWindow()) {
    return false;
  }

  if (isAlertBlocked()) {
    return false;
  }

  if (notifyInFlight) {
    return false;
  }

  const gap = data?.gap?.percent;
  const bcv = data?.bcv?.value;
  const binance = data?.binance?.value;

  if (gap == null || bcv == null || binance == null) {
    return false;
  }

  if (gap < GAP_THRESHOLD) {
    return false;
  }

  notifyInFlight = true;
  try {
    const sent = await sendTelegramMessage(buildAlertMessage(bcv, binance, gap));
    if (sent) {
      markAlertSent(gap);
      console.log(`[notify] Alerta enviada — gap ${gap.toFixed(2)}%`);
      return true;
    }
  } catch (err) {
    console.error('[notify] Error al enviar:', err.message);
  } finally {
    notifyInFlight = false;
  }

  return false;
}

async function checkAndNotify(fetchRates) {
  try {
    const data = await fetchRates({ recordHistory: false });
    await notifyFromRates(data);
  } catch (err) {
    console.error('[notify] Error en revisión:', err.message);
  }
}

function startAlertScheduler(fetchRates) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    console.warn('[notify] Scheduler desactivado — configura .env');
    return;
  }

  console.log(
    `[notify] Scheduler activo — cada 60 s, gap >= ${GAP_THRESHOLD}%, ${ALERT_HOUR_START}:00–${ALERT_HOUR_END}:00 ${TIMEZONE}`
  );

  setTimeout(() => checkAndNotify(fetchRates), 10_000);
  setInterval(() => checkAndNotify(fetchRates), CHECK_INTERVAL_MS);
}

module.exports = {
  startAlertScheduler,
  checkAndNotify,
  notifyFromRates,
  buildAlertMessage,
  getAlertStatus,
  setAlertBlocked,
  GAP_THRESHOLD,
  CHECK_INTERVAL_MS,
};

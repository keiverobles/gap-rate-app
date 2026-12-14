const express = require('express');
const https = require('https');
const cheerio = require('cheerio');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

const {
  startAlertScheduler,
  getAlertStatus,
  setAlertBlocked,
  notifyFromRates,
} = require('./notify');

const PORT = process.env.PORT || 3847;
const CACHE_TTL_MS = 60_000;
const HISTORY_MAX = 5;

// BCV publishes once a day (~17:00) and only occasionally in the morning,
// so we don't want to hammer the site every minute.
const BCV_TIMEZONE = 'America/Caracas';
const BCV_QUIET_START_HOUR = Number(process.env.BCV_QUIET_START_HOUR ?? 9); // inclusive
const BCV_QUIET_END_HOUR = Number(process.env.BCV_QUIET_END_HOUR ?? 18); // exclusive
const BCV_TTL_MS = Number(process.env.BCV_TTL_MINUTES ?? 60) * 60 * 1000;
const BCV_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const BCV_CACHE_FILE = path.join(__dirname, 'data', 'bcv-cache.json');

const DEFAULT_PAY_TYPES = [
  'BancoDeVenezuela',
  'Mercantil',
  'PagoMovil',
];

const PAY_TYPE_LABELS = {
  BancoDeVenezuela: 'Banco de Venezuela',
  Mercantil: 'Mercantil',
  PagoMovil: 'Pago Móvil',
};

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Content-Type': 'application/json',
};

const bcvAgent = new https.Agent({ rejectUnauthorized: false });

let cache = null;
const history = [];

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function parseVenezuelanNumber(text) {
  const cleaned = text.trim().replace(/\./g, '').replace(',', '.');
  const value = parseFloat(cleaned);
  if (Number.isNaN(value)) {
    throw new Error(`Invalid number: ${text}`);
  }
  return value;
}

function calcGapPercent(bcv, binance) {
  if (bcv == null || binance == null || bcv === 0) return null;
  return ((binance - bcv) / bcv) * 100;
}

function pushHistory(entry) {
  history.unshift(entry);
  if (history.length > HISTORY_MAX) {
    history.length = HISTORY_MAX;
  }
}

async function fetchBcvHtml() {
  return new Promise((resolve, reject) => {
    const req = https.get(
      'https://www.bcv.org.ve',
      {
        agent: bcvAgent,
        headers: { 'User-Agent': BROWSER_HEADERS['User-Agent'] },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`BCV HTTP ${res.statusCode}`));
          res.resume();
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('BCV request timeout'));
    });
  });
}

function parseBcvRate(html, elementId) {
  const $ = cheerio.load(html);
  const block = $(`#${elementId} strong`).first().text();

  if (!block) {
    const match = html.match(
      new RegExp(`id="${elementId}"[\\s\\S]*?<strong[^>]*>\\s*([\\d.,]+)`, 'i')
    );
    if (!match) {
      return null;
    }
    return parseVenezuelanNumber(match[1]);
  }

  return parseVenezuelanNumber(block);
}

async function fetchBcvRates() {
  const html = await fetchBcvHtml();
  const usd = parseBcvRate(html, 'dolar');
  const eur = parseBcvRate(html, 'euro');

  if (usd == null) {
    throw new Error('BCV: #dolar element not found');
  }

  return { usd, eur };
}

function getBcvHour() {
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: BCV_TIMEZONE,
    hour: 'numeric',
    hourCycle: 'h23',
  }).format(new Date());
  return parseInt(hour, 10);
}

function isBcvQuietWindow() {
  const hour = getBcvHour();
  return hour >= BCV_QUIET_START_HOUR && hour < BCV_QUIET_END_HOUR;
}

let bcvCache = null;
let bcvInFlight = null;
let bcvLastFailureMs = null;

function loadBcvCache() {
  if (bcvCache) return bcvCache;

  let parsed = {};
  try {
    if (fs.existsSync(BCV_CACHE_FILE)) {
      parsed = JSON.parse(fs.readFileSync(BCV_CACHE_FILE, 'utf8')) || {};
    }
  } catch (err) {
    console.warn('[bcv] Caché ilegible, se ignora:', err.message);
  }

  const fetchedAt = typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : null;
  bcvCache = {
    usd: Number.isFinite(parsed.usd) ? parsed.usd : null,
    eur: Number.isFinite(parsed.eur) ? parsed.eur : null,
    fetchedAt,
    fetchedMs: fetchedAt ? Date.parse(fetchedAt) : null,
  };

  if (bcvCache.usd != null) {
    console.log(`[bcv] Último valor en caché: ${bcvCache.usd} (${fetchedAt})`);
  }

  return bcvCache;
}

function saveBcvCache(usd, eur, fetchedAt) {
  bcvCache = { usd, eur, fetchedAt, fetchedMs: Date.parse(fetchedAt) };
  try {
    fs.mkdirSync(path.dirname(BCV_CACHE_FILE), { recursive: true });
    fs.writeFileSync(
      BCV_CACHE_FILE,
      JSON.stringify({ usd, eur, fetchedAt }, null, 2)
    );
  } catch (err) {
    console.warn('[bcv] No se pudo guardar el caché:', err.message);
  }
}

function isBcvCacheFresh(cache) {
  return (
    cache.usd != null &&
    cache.fetchedMs != null &&
    Date.now() - cache.fetchedMs < BCV_TTL_MS
  );
}

function bcvSnapshot(source, note = null, error = null) {
  const cache = loadBcvCache();
  return {
    usd: cache.usd,
    eur: cache.eur,
    fetchedAt: cache.fetchedAt,
    source,
    note,
    error,
  };
}

// Single entry point for the BCV rate: applies the quiet-hours window and the
// 60 min TTL, and shares one in-flight request between every caller.
// `force` is only used by the manual refresh button (GET /api/rates?refresh=1):
// it is the only path allowed to hit the BCV during the quiet window, before
// the TTL expires or while a failed attempt is cooling down.
async function getBcvRates({ force = false } = {}) {
  const cache = loadBcvCache();

  if (!force) {
    if (isBcvQuietWindow()) {
      return bcvSnapshot(
        'quiet-hours',
        `Sin consultas al BCV entre ${BCV_QUIET_START_HOUR}:00 y ${BCV_QUIET_END_HOUR}:00`,
        cache.usd == null
          ? `BCV: sin valor en caché dentro de la ventana de ${BCV_QUIET_START_HOUR}:00 a ${BCV_QUIET_END_HOUR}:00`
          : null
      );
    }

    if (isBcvCacheFresh(cache)) {
      const ttlMin = Math.round(BCV_TTL_MS / 60_000);
      return bcvSnapshot('cache', `Valor en caché (se consulta al BCV cada ${ttlMin} min)`);
    }

    if (bcvLastFailureMs && Date.now() - bcvLastFailureMs < BCV_RETRY_COOLDOWN_MS) {
      const min = Math.ceil((BCV_RETRY_COOLDOWN_MS - (Date.now() - bcvLastFailureMs)) / 60_000);
      return bcvSnapshot(
        'stale',
        `BCV sin respuesta; nuevo intento en ~${min} min`,
        cache.usd == null ? 'BCV: no disponible' : null
      );
    }
  }

  if (bcvInFlight) return bcvInFlight;

  bcvInFlight = (async () => {
    try {
      const { usd, eur } = await fetchBcvRates();
      const fetchedAt = new Date().toISOString();
      saveBcvCache(usd, eur, fetchedAt);
      bcvLastFailureMs = null;
      console.log(
        `[bcv] Actualizado${force ? ' (manual)' : ''}: USD ${usd} — EUR ${eur ?? '—'}`
      );
      return { usd, eur, fetchedAt, source: 'live', note: null, error: null };
    } catch (err) {
      bcvLastFailureMs = Date.now();
      if (cache.usd != null) {
        console.warn('[bcv] Falló la consulta, se usa el último valor:', err.message);
        return bcvSnapshot('stale', 'No se pudo consultar el BCV, se muestra el último valor', null);
      }
      return {
        usd: null,
        eur: null,
        fetchedAt: null,
        source: 'unavailable',
        note: null,
        error: err.message,
      };
    } finally {
      bcvInFlight = null;
    }
  })();

  return bcvInFlight;
}

async function fetchBinanceUsdtVes(payTypes = DEFAULT_PAY_TYPES) {
  const response = await fetch(
    'https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search',
    {
      method: 'POST',
      headers: BROWSER_HEADERS,
      body: JSON.stringify({
        asset: 'USDT',
        fiat: 'VES',
        tradeType: 'SELL',
        page: 1,
        rows: 20,
        publisherType: null,
        payTypes,
        filterType: 'all',
        countries: [],
        proMerchantAds: false,
        shieldMerchantAds: false,
        periods: [],
        additionalKycVerifyFilter: 0,
        classifies: ['mass', 'profession', 'fiat_trade'],
      }),
    }
  );

  if (!response.ok) {
    throw new Error(`Binance HTTP ${response.status}`);
  }

  const json = await response.json();
  const ads = json?.data;

  if (!ads?.length) {
    throw new Error('Binance: no ads returned');
  }

  const bestPrice = ads.reduce((max, item) => {
    const price = parseFloat(item?.adv?.price);
    return price > max ? price : max;
  }, 0);

  if (!bestPrice) {
    throw new Error('Binance: no valid price in ads');
  }

  return bestPrice;
}

async function fetchRates({ recordHistory = true, forceBcv = false } = {}) {
  const fetchedAt = new Date().toISOString();
  const [bcvResult, binanceResult] = await Promise.allSettled([
    getBcvRates({ force: forceBcv }),
    fetchBinanceUsdtVes(),
  ]);

  const bcv =
    bcvResult.status === 'fulfilled'
      ? bcvResult.value
      : {
          usd: null,
          eur: null,
          fetchedAt: null,
          source: 'unavailable',
          note: null,
          error: bcvResult.reason?.message || 'BCV: error desconocido',
        };

  const bcvValue = bcv.usd;
  const bcvEurValue = bcv.eur;
  const binanceValue =
    binanceResult.status === 'fulfilled' ? binanceResult.value : null;

  const bcvError = bcv.error;
  const binanceError =
    binanceResult.status === 'rejected' ? binanceResult.reason.message : null;

  const gapPercent = calcGapPercent(bcvValue, binanceValue);

  if (recordHistory && bcvValue != null && binanceValue != null) {
    pushHistory({
      fetchedAt,
      bcv: bcvValue,
      binance: binanceValue,
      gapPercent,
    });
  }

  return {
    bcv: {
      label: 'BCV USD/VES',
      value: bcvValue,
      eur: {
        label: 'EUR/VES',
        value: bcvEurValue,
      },
      error: bcvError,
      note: bcv.note,
      source: bcv.source,
      stale: bcv.source !== 'live',
      fetchedAt: bcv.fetchedAt,
    },
    binance: {
      label: 'Binance USDT/VES',
      value: binanceValue,
      error: binanceError,
      fetchedAt,
      payTypes: DEFAULT_PAY_TYPES,
      payTypeLabels: DEFAULT_PAY_TYPES.map((id) => PAY_TYPE_LABELS[id] || id),
    },
    gap: {
      percent: gapPercent,
      formula: '(binance - bcv) / bcv * 100',
    },
    refreshedAt: fetchedAt,
    fromCache: false,
    history: [...history],
  };
}

app.get('/api/alert-status', (_req, res) => {
  res.json(getAlertStatus());
});

app.put('/api/alert-status', (req, res) => {
  if (typeof req.body?.blocked !== 'boolean') {
    return res.status(400).json({ error: 'blocked (boolean) required' });
  }
  res.json(setAlertBlocked(req.body.blocked));
});

app.get('/api/rates', async (req, res) => {
  const forceRefresh = req.query.refresh === '1';

  if (
    !forceRefresh &&
    cache &&
    Date.now() - cache.timestamp < CACHE_TTL_MS
  ) {
    return res.json({
      ...cache.data,
      fromCache: true,
      history: [...history],
    });
  }

  try {
    // forceRefresh comes from the UI button: it bypasses the BCV policy too.
    const data = await fetchRates({ forceBcv: forceRefresh });
    cache = { data, timestamp: Date.now() };

    // Fire Telegram on each real rates update (not cache), without blocking the response.
    notifyFromRates(data).catch((err) => {
      console.error('[notify] Error post-update:', err.message);
    });

    if (data.bcv.error && data.binance.error) {
      return res.status(502).json(data);
    }

    res.json(data);
  } catch (err) {
    res.status(502).json({
      error: err.message,
      history: [...history],
    });
  }
});

app.listen(PORT, () => {
  console.log(`Gap Rate App running at http://localhost:${PORT}`);
  const ttlMin = Math.round(BCV_TTL_MS / 60_000);
  console.log(
    `[bcv] Sin consultas al BCV de ${BCV_QUIET_START_HOUR}:00 a ${BCV_QUIET_END_HOUR}:00 (${BCV_TIMEZONE}); fuera de esa ventana cada ${ttlMin} min`
  );
  startAlertScheduler(fetchRates);
});

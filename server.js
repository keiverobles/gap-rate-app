const express = require('express');
const https = require('https');
const cheerio = require('cheerio');
const path = require('path');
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

async function fetchRates({ recordHistory = true } = {}) {
  const fetchedAt = new Date().toISOString();
  const [bcvResult, binanceResult] = await Promise.allSettled([
    fetchBcvRates(),
    fetchBinanceUsdtVes(),
  ]);

  const bcvValue =
    bcvResult.status === 'fulfilled' ? bcvResult.value.usd : null;
  const bcvEurValue =
    bcvResult.status === 'fulfilled' ? bcvResult.value.eur : null;
  const binanceValue =
    binanceResult.status === 'fulfilled' ? binanceResult.value : null;

  const bcvError =
    bcvResult.status === 'rejected' ? bcvResult.reason.message : null;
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
      fetchedAt,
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
    const data = await fetchRates();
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
  startAlertScheduler(fetchRates);
});

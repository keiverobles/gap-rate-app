const REFRESH_INTERVAL_MS = 60_000;

const els = {
  bcv: document.getElementById('value-bcv'),
  bcvEur: document.getElementById('value-bcv-eur'),
  binance: document.getElementById('value-binance'),
  gap: document.getElementById('value-gap'),
  gapBlock: document.getElementById('gap-block'),
  noteBcv: document.getElementById('note-bcv'),
  errorBcv: document.getElementById('error-bcv'),
  errorBinance: document.getElementById('error-binance'),
  cardBcv: document.getElementById('card-bcv'),
  cardBinance: document.getElementById('card-binance'),
  sublabelBinance: document.getElementById('sublabel-binance'),
  filtersBinance: document.getElementById('filters-binance'),
  updatedAt: document.getElementById('updated-at'),
  historyBody: document.getElementById('history-body'),
  btnRefresh: document.getElementById('btn-refresh'),
  alertPanel: document.getElementById('alert-panel'),
  alertBlocked: document.getElementById('alert-blocked'),
  alertTitle: document.getElementById('alert-title'),
  alertDetail: document.getElementById('alert-detail'),
};

let alertUpdateInFlight = false;

function formatNumber(value, decimals = 2) {
  if (value == null) return '—';
  return value.toLocaleString('es-VE', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function formatTime(isoString) {
  if (!isoString) return '—';
  return new Date(isoString).toLocaleTimeString('es-VE', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatDateTime(isoString) {
  if (!isoString) return '—';
  return new Date(isoString).toLocaleString('es-VE', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatGap(value) {
  if (value == null) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)} %`;
}

function getGapColorClass(gap) {
  if (gap == null) return 'neutral';
  if (gap <= 5) return 'negative';
  if (gap <= 15) return 'warning';
  if (gap <= 30) return 'elevated';
  return 'positive';
}

function setLoading(loading) {
  els.cardBcv.classList.toggle('loading', loading);
  els.cardBinance.classList.toggle('loading', loading);
  els.btnRefresh.disabled = loading;
}

function renderAlertStatus(status) {
  if (!status) return;

  els.alertBlocked.checked = status.blocked;
  els.alertPanel.classList.toggle('blocked', status.blocked);
  els.alertPanel.classList.toggle('armed', !status.blocked);

  if (status.blocked && status.lastAlertAt != null) {
    const gapText = formatGap(status.lastAlertGap);
    els.alertTitle.textContent = 'Alerta enviada hoy';
    els.alertDetail.textContent =
      `${formatTime(status.lastAlertAt)} · ${gapText} — Desmarcar para volver a alertar`;
  } else if (status.blocked) {
    els.alertTitle.textContent = 'Alertas pausadas hoy';
    els.alertDetail.textContent = 'Desmarcar para reactivar notificaciones';
  } else {
    els.alertTitle.textContent = 'Alertas activas';
    els.alertDetail.textContent = `Gap ≥ ${status.threshold} % · revisión ~60 s · 8:00–20:00 · Marcar para pausar hoy`;
  }
}

async function loadAlertStatus() {
  try {
    const res = await fetch('/api/alert-status');
    const status = await res.json();
    renderAlertStatus(status);
  } catch {
    /* ignore */
  }
}

async function setAlertBlocked(blocked) {
  if (alertUpdateInFlight) return;
  alertUpdateInFlight = true;
  els.alertBlocked.disabled = true;

  try {
    const res = await fetch('/api/alert-status', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocked }),
    });
    const status = await res.json();
    if (!res.ok) throw new Error(status.error || 'Error al actualizar');
    renderAlertStatus(status);
  } catch (err) {
    els.alertDetail.textContent = `Error: ${err.message}`;
    await loadAlertStatus();
  } finally {
    els.alertBlocked.disabled = false;
    alertUpdateInFlight = false;
  }
}

function renderRates(data) {
  els.bcv.textContent = data.bcv?.error
    ? 'Error'
    : formatNumber(data.bcv?.value);
  els.bcvEur.textContent = data.bcv?.error
    ? '—'
    : formatNumber(data.bcv?.eur?.value);
  els.binance.textContent = data.binance?.error
    ? 'Error'
    : formatNumber(data.binance?.value);
  els.errorBcv.textContent = data.bcv?.error || '';
  els.errorBinance.textContent = data.binance?.error || '';

  const bcv = data.bcv;
  if (bcv?.value != null && bcv.source !== 'live') {
    els.noteBcv.textContent = `Dato del ${formatDateTime(bcv.fetchedAt)}`;
    els.noteBcv.title = bcv.note || '';
  } else {
    els.noteBcv.textContent = '';
    els.noteBcv.title = '';
  }

  const payLabels = data.binance?.payTypeLabels;
  els.filtersBinance.textContent = payLabels?.length
    ? payLabels.join(' · ')
    : '';

  const gap = data.gap?.percent;
  els.gap.textContent = formatGap(gap);
  els.gap.className = `gap-value ${getGapColorClass(gap)}`;

  const ts = data.refreshedAt || data.binance?.fetchedAt;
  const cacheNote = data.fromCache ? ' (cache)' : '';
  els.updatedAt.textContent = ts
    ? `Actualizado: ${formatTime(ts)}${cacheNote}`
    : 'Sin datos';
}

function renderHistory(entries) {
  if (!entries || entries.length === 0) {
    els.historyBody.innerHTML =
      '<tr><td colspan="4" class="empty">Sin datos aún</td></tr>';
    return;
  }

  els.historyBody.innerHTML = entries
    .map((row) => {
      const gapClass = getGapColorClass(row.gapPercent);
      const gapClassMap = {
        positive: 'gap-positive',
        elevated: 'gap-elevated',
        warning: 'gap-warning',
        negative: 'gap-negative',
        neutral: '',
      };
      return `<tr>
        <td>${formatTime(row.fetchedAt)}</td>
        <td>${formatNumber(row.bcv)}</td>
        <td>${formatNumber(row.binance)}</td>
        <td class="${gapClassMap[gapClass] || ''}">${formatGap(row.gapPercent)}</td>
      </tr>`;
    })
    .join('');
}

async function loadRates(force = false) {
  setLoading(true);
  try {
    const url = force ? '/api/rates?refresh=1' : '/api/rates';
    const res = await fetch(url);
    const data = await res.json();

    if (data.error && !data.bcv) {
      els.updatedAt.textContent = `Error: ${data.error}`;
      return;
    }

    renderRates(data);
    renderHistory(data.history);
    await loadAlertStatus();
  } catch (err) {
    els.updatedAt.textContent = `Error de conexión: ${err.message}`;
  } finally {
    setLoading(false);
  }
}

els.btnRefresh.addEventListener('click', () => loadRates(true));
els.alertBlocked.addEventListener('change', () => {
  setAlertBlocked(els.alertBlocked.checked);
});
loadRates();
loadAlertStatus();
setInterval(() => loadRates(), REFRESH_INTERVAL_MS);

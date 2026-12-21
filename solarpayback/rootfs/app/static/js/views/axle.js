// HA SolarPayBack — Axle Earnings View
// Replicates the functionality of the community "axle-energy-earnings-card"
// (peterbuch4) inside the add-on's own UI — but computes everything from the
// app's own grid_events table, so no HA helper entities are needed.
//   • Today's earnings + current month + lifetime tracked earnings
//   • 12-month bar chart (missing months shown as a dash, never counted as zero)
//   • Best tracked month (incl. current estimate) + average completed month
//   • Event status line when Axle VPP sensors exist (optional)
// Referral payments (notes containing "referral") are excluded, matching the
// card's guidance and this install's treatment of referrals as non-earnings.

import { storage } from '../storage.js?v=1.4.5';
import { Utils } from '../utils.js?v=1.4.5';

// Axle VPP integration (deanhalllincoln/ha-axle-vpp) entity names — the
// integration publishes unprefixed ids (sensor.axle_event_window_state), while
// the community card's docs show the device-prefixed variant. Try both.
const AXLE_EVENT_SENSORS = [
  { status: 'sensor.axle_event_window_state', start: 'sensor.axle_event_start_time', end: 'sensor.axle_event_end_time' },
  { status: 'sensor.axle_vpp_axle_event_window_state', start: 'sensor.axle_vpp_axle_start_time', end: 'sensor.axle_vpp_axle_end_time' },
];

const monthKeyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const shiftMonth = (key, n) => {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const monthLabel = (key, long) => {
  const [y, m] = key.split('-').map(Number);
  const name = new Date(y, m - 1, 1).toLocaleString('en-GB', { month: long ? 'long' : 'short' });
  return long ? `${name} ${y}` : name;
};
const pounds = (v) => (typeof v === 'number' && Number.isFinite(v) ? `£${v.toFixed(2)}` : '—');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, x =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[x]));

export class AxleView {
  constructor(app) { this.app = app; }

  async render() {
    const host = document.getElementById('axleCard');
    if (!host) return;

    let events = [];
    try { events = await storage.getAllGridEvents(); } catch { /* server error -> empty */ }
    // Exclude referral payments (case-insensitive) — they are not event earnings.
    events = events.filter(e => !/referral/i.test(e.notes || ''));

    const now = new Date();
    const current = monthKeyOf(now);
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    // Aggregate by month (and today)
    let today = 0, monthly = NaN;
    const byMonth = new Map();
    for (const e of events) {
      const key = (e.date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
      const amount = Number(e.amount);
      if (!(amount >= 0)) continue;
      const mk = key.slice(0, 7);
      byMonth.set(mk, (byMonth.get(mk) || 0) + amount);
      if (key === todayKey) today += amount;
    }
    if (byMonth.has(current)) monthly = byMonth.get(current);

    // Completed months (before the current one), sorted
    const completed = [...byMonth.entries()].filter(([k]) => k < current).sort(([a], [b]) => a.localeCompare(b));
    // Exclude leading placeholder zero months before the first paid month (card rule)
    const firstIdx = completed.findIndex(([, v]) => v > 0);
    const past = firstIdx < 0 ? [] : completed.slice(firstIdx);

    const all = [...past];
    if (Number.isFinite(monthly)) all.push([current, monthly]);
    const historyIndex = new Map(all);

    // Chart window: at least 6 slots (padding backwards with "—" no-data months
    // that contribute nothing to any figure), growing one bar per month up to a
    // rolling 12. Never shows future months.
    const MIN_BARS = 6;
    const firstMonth = all[0]?.[0] || current;
    const earliest = [firstMonth, shiftMonth(current, -(MIN_BARS - 1))].sort().at(0);
    const startMonth = [earliest, shiftMonth(current, -11)].sort().at(-1);
    const history = [];
    for (let k = startMonth; k <= current; k = shiftMonth(k, 1)) {
      history.push({ key: k, value: historyIndex.has(k) ? historyIndex.get(k) : null });
    }

    const lifetime = Number.isFinite(monthly) ? all.reduce((s, [, v]) => s + v, 0) : NaN;
    const best = all.length ? all.reduce((a, b) => (b[1] > a[1] ? b : a)) : null;
    const average = past.length ? past.reduce((s, [, v]) => s + v, 0) / past.length : NaN;

    // Optional event-status line (only if an Axle VPP integration provides sensors)
    let eventLine = '';
    try {
      for (const sensors of AXLE_EVENT_SENSORS) {
        const st = await storage.haGetState(sensors.status);
        const state = (st?.state || '').toLowerCase();
        if (!state || ['unknown', 'unavailable'].includes(state)) continue;
        if (['active', 'in_progress', 'on'].includes(state)) {
          let until = '';
          try {
            const end = await storage.haGetState(sensors.end);
            const d = new Date(end?.state);
            if (!Number.isNaN(d.getTime())) until = ` · ends ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
          } catch { /* ignore */ }
          eventLine = `⚡ EVENT ACTIVE${until}`;
        } else if (state === 'upcoming') {
          let when = '';
          try {
            const start = await storage.haGetState(sensors.start);
            const d = new Date(start?.state);
            if (!Number.isNaN(d.getTime())) {
              when = d.toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
            }
          } catch { /* ignore */ }
          eventLine = when ? `Next event ${when}` : 'Event upcoming';
        }
        break; // first candidate set that yields a usable state wins
      }
    } catch { /* integration absent — stay silent */ }

    // Referral tracker — a standalone manual total, kept in Settings so it never
    // mixes with the earnings figures above (grid events already exclude referrals).
    let referralTotal = 0;
    try {
      const settings = await storage.getAllSettings();
      referralTotal = parseFloat(settings.referralTotal) || 0;
    } catch { /* settings unavailable — default 0 */ }

    const notice = !Number.isFinite(monthly)
      ? 'No earnings recorded yet this month; lifetime total is withheld.'
      : '';

    host.innerHTML = this.renderCard({ today, monthly, lifetime, best, average, history, current, eventLine, notice, referralTotal });
    this.renderChart(host.querySelector('#axleChart'), { history, current, best });

    // Referral tracker save (standalone total; deliberately not part of any
    // earnings/payback figure — grid events already exclude referral payments).
    const refInput = host.querySelector('#axleReferralInput');
    const refBtn = host.querySelector('#axleReferralSave');
    if (refInput && refBtn) {
      refBtn.addEventListener('click', async () => {
        const value = parseFloat(refInput.value);
        if (Number.isNaN(value) || value < 0) { this.app.showToast('Enter a valid amount', true); return; }
        try {
          await storage.setSetting('referralTotal', value);
          host.querySelector('#axleReferralValue').textContent = pounds(value);
          this.app.showToast('Referral total saved');
        } catch (e) {
          console.error('Referral save failed:', e);
          this.app.showToast('Save failed', true);
        }
      });
    }
  }

  renderCard(d) {
    const monthName = monthLabel(d.current, true);
    return `
      <div class="axle-card">
        <div class="axle-header"><span class="axle-bolt">⚡</span> Axle Energy</div>
        ${d.eventLine ? `<div class="axle-event">${esc(d.eventLine)}</div>` : ''}
        <div class="axle-metrics">
          <div class="axle-metric">
            <div class="axle-caption">Today's earnings</div>
            <div class="axle-amount">${pounds(d.today)}</div>
            <div class="axle-detail">Event + payment entries dated today</div>
          </div>
          <div class="axle-metric">
            <div class="axle-caption">${monthName}</div>
            <div class="axle-amount">${pounds(d.monthly)}</div>
            <div class="axle-detail">Month to date (estimate)</div>
          </div>
          <div class="axle-metric">
            <div class="axle-caption">Lifetime tracked</div>
            <div class="axle-amount">${Number.isFinite(d.lifetime) ? pounds(d.lifetime) : '—'}</div>
            <div class="axle-detail">Completed months + current</div>
          </div>
        </div>
        <div class="axle-divider"></div>
        <div class="axle-caption axle-chart-title">Monthly earnings</div>
        <div id="axleChart"></div>
        <div class="axle-divider axle-lower"></div>
        <div class="axle-stats">
          <div class="axle-stat">
            <div class="axle-caption">Best tracked month</div>
            <div class="axle-amount">${d.best ? `${pounds(d.best[1])}` : '—'}</div>
            <div class="axle-detail">${d.best ? monthLabel(d.best[0], true) : 'No tracked months yet'}</div>
          </div>
          <div class="axle-stat">
            <div class="axle-caption">Average completed month</div>
            <div class="axle-amount">${Number.isFinite(d.average) ? pounds(d.average) : '—'}</div>
            <div class="axle-detail">${Number.isFinite(d.average) ? 'Across paid completed months' : 'Not enough data yet'}</div>
          </div>
        </div>
        <div class="axle-note">Computed from this app's Grid Events (referrals excluded). Add or edit payments under Settings → Grid Events.</div>
        ${d.notice ? `<div class="axle-note axle-warn">${esc(d.notice)}</div>` : ''}
        <div class="axle-divider"></div>
        <div class="axle-referral">
          <div class="axle-caption">Referral payments — tracker only</div>
          <div class="axle-referral-row">
            <div class="axle-amount" id="axleReferralValue">${pounds(d.referralTotal)}</div>
            <input type="number" id="axleReferralInput" step="0.01" min="0" placeholder="New total (£)" value="${Number.isFinite(d.referralTotal) ? d.referralTotal : ''}">
            <button type="button" class="btn-secondary axle-referral-save" id="axleReferralSave">Save</button>
          </div>
          <div class="axle-note">A running total of referral income, kept separately and <strong>not included</strong> in any earnings or payback figure above. Update it as referrals arrive.</div>
        </div>
      </div>`;
  }

  // 12-month bar chart in the axle amber-on-navy style.
  renderChart(host, d) {
    if (!host) return;
    if (!d.history.length) { host.innerHTML = '<p class="muted" style="padding:16px 0;">No data yet.</p>'; return; }
    const W = 600, H = 190, L = 42, R = 12, T = 22, B = 27;
    const plotW = W - L - R, plotH = H - T - B;
    const max = Math.max(0, ...d.history.map(p => p.value ?? 0));
    const step = Math.max(5, Math.ceil(max / 4 / 5) * 5);
    const yMax = Math.max(step, Math.ceil(max / step) * step);
    const ticks = Math.min(5, Math.round(yMax / step));
    const y = v => T + (1 - v / yMax) * plotH;
    const bottom = y(0);
    const spacing = plotW / d.history.length;
    const barW = Math.min(48, spacing * 0.62);

    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Monthly axle earnings in pounds">
      <defs><linearGradient id="axleBarFill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="var(--sun)" stop-opacity=".95"/><stop offset="100%" stop-color="var(--sun)" stop-opacity=".25"/>
      </linearGradient></defs>`;
    for (let i = 0; i <= ticks; i++) {
      const v = i * step, yy = y(v);
      const label = v >= 1000 ? `£${(v / 1000).toFixed(1)}k` : `£${v}`;
      svg += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="var(--line)" stroke-opacity="${i === 0 ? 1 : 0.6}" stroke-dasharray="${i === 0 ? '0' : '3 4'}"/>
              <text x="${L - 7}" y="${yy + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${label}</text>`;
    }
    for (const p of d.history) {
      const cx = L + spacing * (d.history.indexOf(p) + .5);
      const isBest = d.best?.[0] === p.key;
      const label = p.key.slice(0, 4) !== d.current.slice(0, 4) ? `${monthLabel(p.key)} ${p.key.slice(2, 4)}` : monthLabel(p.key);
      const amount = typeof p.value === 'number' ? pounds(p.value) : '—';
      if (p.value === null) {
        svg += `<text x="${cx}" y="${bottom - 7}" text-anchor="middle" font-size="11" fill="var(--muted)">—</text>
                <text x="${cx}" y="${H - 9}" text-anchor="middle" font-size="11" fill="var(--muted)">${label}</text>`;
      } else {
        const yy = y(p.value), h = bottom - yy;
        svg += `<rect x="${cx - barW / 2}" y="${yy}" width="${barW}" height="${h}" rx="4" fill="url(#axleBarFill)" stroke="var(--sun)" stroke-opacity="${isBest ? 1 : .45}" stroke-width="${isBest ? 1.5 : .8}"><title>${monthLabel(p.key, true)}: ${amount}${p.key === d.current ? ' (estimate)' : ''}</title></rect>
                <text x="${cx}" y="${yy - 7}" text-anchor="middle" font-size="${d.history.length > 9 ? 10 : 12}" font-weight="700" fill="var(--ink)">${amount}</text>
                <text x="${cx}" y="${H - 9}" text-anchor="middle" font-size="11" fill="var(--muted)">${label}</text>`;
      }
    }
    svg += '</svg>';
    host.innerHTML = svg;
  }
}

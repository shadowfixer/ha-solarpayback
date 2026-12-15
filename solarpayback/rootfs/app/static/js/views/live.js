// HA SolarPayBack — Live View (polling-based, no WebSocket)

import { Utils } from '../utils.js';
import { storage } from '../storage.js';
import { api } from '../api.js';

export class LiveView {
  constructor(app) {
    this.app = app;
    this.pollInterval = null;
    this.diagramInterval = null;
    this.batCharge = 0;
    this.batDischarge = 0;
    
    // Entity IDs to poll (configurable via settings later)
    this.entityIds = [
      'sensor.garage_foxess_pv_power',
      'sensor.garage_foxess_solar_power',
      'sensor.garage_foxess_feedin_power',
      'sensor.garage_foxess_grid_consumption_power',
      'sensor.garage_foxess_bat_charge_power',
      'sensor.garage_foxess_bat_discharge_power',
      'sensor.garage_foxess_load_power',
      'sensor.garage_foxess_bat_soc',
      'sensor.garage_foxess_inverter'
    ];
  }

  async render() {
      await this.loadInitial();
      this.renderDiagram(); // render immediately (not just after the 5s interval)
      this.startPolling();
      this.diagramInterval = setInterval(() => this.renderDiagram(), 5000);
    }

  async loadInitial() {
    try {
      const states = await api.haGetStates();
      this.updateDisplayFromStates(states);
    } catch (e) {
      console.error('Failed to load live data:', e);
    }
  }

  startPolling() {
    // Poll every 20 seconds for live updates
    this.pollInterval = setInterval(async () => {
      try {
        const states = await api.haGetStates();
        this.updateDisplayFromStates(states);
      } catch (e) {
        console.error('Polling failed:', e);
      }
    }, 20000);
  }

  updateDisplayFromStates(states) {
        if (!Array.isArray(states)) return;

        // Exact entity IDs we care about (not substrings — so bat_soc1/bat_soc2 and
        // the feed-in/grid-consumption pair can't overwrite the real value).
        const SOLAR = ['sensor.garage_foxess_pv_power', 'sensor.garage_foxess_solar_power'];
        const FEEDIN = ['sensor.garage_foxess_feedin_power'];
        const GRIDIMP = ['sensor.garage_foxess_grid_consumption_power'];
        const BAT_CHG = ['sensor.garage_foxess_bat_charge_power'];
        const BAT_DIS = ['sensor.garage_foxess_bat_discharge_power'];
        const LOAD = ['sensor.garage_foxess_load_power'];
        const SOC = ['sensor.garage_foxess_bat_soc'];

        let gridImport = 0;
        let gridExport = 0;

        states.forEach(state => {
          const id = state?.entity_id;
          const val = parseFloat(state?.state) || 0;
          if (!id) return;

          if (SOLAR.includes(id)) {
            this.updateValue('livePV', { state: val });
          } else if (FEEDIN.includes(id)) {
            gridExport = val;           // kW exported to grid
          } else if (GRIDIMP.includes(id)) {
            gridImport = val;           // kW imported from grid
          } else if (BAT_CHG.includes(id)) {
            this.batCharge = val;
            this.updateBatteryDisplay();
          } else if (BAT_DIS.includes(id)) {
            this.batDischarge = val;
            this.updateBatteryDisplay();
          } else if (LOAD.includes(id)) {
            this.updateValue('liveLoad', { state: val });
          } else if (SOC.includes(id)) {
            this.updateValue('liveSoc', { state: val }, 'soc');
          }
        });

        // Net grid: positive = importing, negative = exporting. Passes a signed value.
        const net = gridImport - gridExport;
        this.gridValue = net;
        this.updateValue('liveGrid', { state: net });

        this.renderDiagram();
        this.updateSavingNow();
      }

  updateValue(elementId, state, type = 'power') {
    const el = document.getElementById(elementId);
    if (!el) return;

    const val = parseFloat(state?.state) || 0;
    if (type === 'soc') {
      el.textContent = Utils.fmtPct(val);
    } else if (type === 'power') {
      el.textContent = Utils.fmtPower(val * 1000); // HA gives kW
    }
  }

  updateBatteryDisplay() {
    const net = (this.batDischarge || 0) - (this.batCharge || 0); // positive = discharging
    const el = document.getElementById('liveBat');
    if (el) el.textContent = Utils.fmtPower(net * 1000);
  }

  async updateSavingNow() {
    // Calculate current saving rate using current tariff and live power values
    // Get current tariff from storage
    try {
      const tariff = await this.loadCurrentTariff();
      if (!tariff) {
        const el = document.getElementById('liveSaving');
        if (el) el.textContent = '£—/h (no tariff)';
        return;
      }

      const dayRate = tariff.day / 100;      // £/kWh
      const nightRate = tariff.night / 100;  // £/kWh
      const exportRate = tariff.export / 100; // £/kWh

      // Get live power values in kW
      const pv = this.getPowerValue('livePV');       // kW
      const grid = this.getPowerValue('liveGrid');   // kW (positive = import, negative = export)
      const load = this.getPowerValue('liveLoad');   // kW

      // Estimate hourly saving:
      // - Self-consumed PV: min(PV, load) * dayRate (avoids buying at day rate)
      // - Export: max(0, -grid) * exportRate (income from export)
      const selfUsed = Math.min(pv, load);  // kW
      const exportPower = Math.max(0, -grid); // kW (grid negative = export)

      const savingPerHour = (selfUsed * dayRate) + (exportPower * exportRate);

      const el = document.getElementById('liveSaving');
      if (el) {
        if (savingPerHour > 0) {
          el.textContent = '£' + savingPerHour.toFixed(2) + '/h';
          el.classList.add('positive');
          el.classList.remove('negative');
        } else {
          el.textContent = '£' + savingPerHour.toFixed(2) + '/h';
          el.classList.add('negative');
          el.classList.remove('positive');
        }
      }
    } catch (e) {
      const el = document.getElementById('liveSaving');
      if (el) el.textContent = '£—/h (error)';
    }
  }

  async loadCurrentTariff() {
    const tariffs = await storage.getAllTariffs();
    if (tariffs.length > 0) {
      return tariffs[tariffs.length - 1];
    }
    // Default fallback matching Octopus Agile/Tracker
    return {
      day: 29.82,
      night: 7.62,
      export: 0
    };
  }

  renderDiagram() {
        const svg = document.getElementById('liveDiagram');
        if (!svg) return;

        const pv = this.getPowerValue('livePV');                       // kW (>=0)
        const grid = this.gridValue != null ? this.gridValue : this.getPowerValue('liveGrid'); // kW signed (+=import, -=export)
        const load = this.getPowerValue('liveLoad');                   // kW
        const batNet = this.getPowerValue('liveBat');                  // kW signed (+=discharge)
        const batChargeKw = this.batCharge || 0;                       // kW charging
        const batDischargeKw = this.batDischarge || 0;                 // kW discharging
        const soc = parseFloat(document.getElementById('liveSoc')?.textContent) || 0;

        const importing = grid > 0;
        const exporting = grid < 0;
        const charging = batChargeKw > 0;
        const discharging = batDischargeKw > 0;

        const w = 660, h = 460;

        // Node centres (HA energy-distribution style: Solar up top, Grid & Battery at the
        // sides, Home large in the middle-bottom).
        const N = {
                  solar: { x: 330, y: 92 },
                  grid:  { x: 122, y: 300 },
                  batt:  { x: 538, y: 300 },
                  home:  { x: 330, y: 392 }
                };
                const R = { solar: 54, grid: 54, batt: 54, home: 86 };

        const fmt = (kw) => Utils.fmtPower(Math.abs(kw) * 1000);
        const col = {
          solar: 'var(--sun)',
          grid:  'var(--export)',
          batt:  'var(--battery, var(--good))',
          home:  'var(--bad)'
        };

        // ---- node circle + label helper: icon, big value, node name, then a status line ----
                const node = (key, icon, value, name, status) => `
                  <g>${''}
                    <circle cx="${N[key].x}" cy="${N[key].y}" r="${R[key]}"
                      fill="${key==='home' ? 'var(--home-fill, var(--paper))' : 'var(--surface)'}"
                      stroke="${col[key]}" stroke-width="3"/>
                    <text x="${N[key].x}" y="${N[key].y - 20}" text-anchor="middle" fill="${col[key]}" font-size="20">${icon}</text>
                    <text x="${N[key].x}" y="${N[key].y + 4}" text-anchor="middle" fill="var(--on-panel)" font-weight="700" font-size="22">${value}</text>
                    <text x="${N[key].x}" y="${N[key].y + 24}" text-anchor="middle" fill="var(--panel-line)" font-size="12">${name}</text>
                    ${status || ''}
                  </g>`;

        // ---- flow lines + animated dots: build each link's edges from the node
                // geometry (N/R) so every line anchors to the correct node border. Each pair
                // chooses which edge of each node to use, then we draw a cubic bezier with a
                // mid control point pushed away from the nodes (clear of their borders).
                // Edge picks: 't','b','l','r'. 'home' always receives at its top or nearest side.
                const flowPath = (a, ea, b, eb) => {
                  const s = (k, e) => e === 't' ? [N[k].x, N[k].y - R[k]]
                                  : e === 'b' ? [N[k].x, N[k].y + R[k]]
                                  : e === 'l' ? [N[k].x - R[k], N[k].y]
                                  :           [N[k].x + R[k], N[k].y];
                  const [ax, ay] = s(a, ea), [bx, by] = s(b, eb);
                  const cx = (ax + bx) / 2;
                  const cy = (ay + by) / 2 - 40;   // gentle upward bow, clear of borders
                  return `M ${ax} ${ay} C ${cx} ${cy} ${cx} ${cy} ${bx} ${by}`;
                };
                const LINKS = {
                  'grid-home':    ['grid', 'r', 'home', 'l'],
                  'solar-home':   ['solar', 'b', 'home', 't'],
                  'batt-home':    ['batt', 'l', 'home', 'r'],
                  'home-grid':    ['home', 'l', 'grid', 'r'],
                  'solar-grid':   ['solar', 'l', 'grid', 't'],
                  'solar-batt':   ['solar', 'r', 'batt', 't'],
                  'grid-batt':    ['grid', 'b', 'batt', 'b'],
                };
                const flow = (a, b, active, dots, dur=2.4) => {
                  const d = flowPath(...LINKS[`${a}-${b}`]);
                  const anims = active
                    ? Array.from({ length: dots }, (_, i) =>
                        `<circle r="7" fill="${col[b]}">
                           <animateMotion dur="${dur}s" repeatCount="indefinite"
                             begin="${(i * dur / dots).toFixed(2)}s" path="${d}"/>
                         </circle>`).join('')
                    : '';
                  return `
                    <path d="${d}" stroke="${col[b]}" stroke-width="${active ? 4 : 1.5}"
                      fill="none" opacity="${active ? 0.9 : 0.18}" stroke-linecap="round"/>
                    ${anims}`;
                };

                const flows = [
                  flow('grid', 'home', importing, 4),
                  flow('solar', 'home', pv > 0, 3),
                  flow('batt', 'home', discharging, 3),
                  flow('home', 'grid', exporting, 4),
                  flow('solar', 'grid', exporting, 3),       // PV exporting
                  flow('solar', 'batt', charging && pv > 0, 3),
                  flow('grid', 'batt', charging && !(pv > 0), 3),  // charging from grid
                ].join('');

        svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        svg.innerHTML = `
          <defs>
            <style>
              @media (prefers-reduced-motion: reduce) { animateMotion { animation: none; } }
            </style>
          </defs>

          <!-- connecting flows (drawn first, under the nodes) -->
          <g>${flows}</g>

          <!-- nodes -->
          ${node('solar', '☀', fmt(pv), 'Solar', '')}
                    ${node('grid', '⚡', fmt(grid), 'Grid',
                           `<text x="${N.grid.x}" y="${N.grid.y+40}" text-anchor="middle" font-size="12" fill="${grid>0?'var(--bad)':'var(--good)'}">${importing?'Importing':'Exporting'}</text>`)}
                    ${node('batt', '🔋', fmt(batNet), 'Battery',
                           `<text x="${N.batt.x}" y="${N.batt.y+36}" text-anchor="middle" font-size="12" fill="${soc>50?'var(--good)':soc>20?'var(--sun)':'var(--bad)'}">SoC ${soc.toFixed(0)}%</text>
                            <rect x="${N.batt.x-26}" y="${N.batt.y+44}" width="52" height="4" rx="2" fill="var(--panel-line)"/>
                            <rect x="${N.batt.x-26}" y="${N.batt.y+44}" width="${52*(Math.max(0,Math.min(100,soc))/100)}" height="4" rx="2" fill="${soc>50?'var(--good)':soc>20?'var(--sun)':'var(--bad)'}"/>`)}
                    ${node('home', '🏠', fmt(load), 'Home', '')}
        `;
      }

    getPowerValue(elementId) {
      const text = document.getElementById(elementId)?.textContent || '0 W';
      const match = text.match(/([+-]?\d+\.?\d*)\s*(W|kW)/);
      if (!match) return 0;
      const val = parseFloat(match[1]);
      return match[2] === 'kW' ? val : val / 1000;
    }

  destroy() {
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.diagramInterval) clearInterval(this.diagramInterval);
  }
}
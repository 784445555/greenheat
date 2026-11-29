/* GreenHeat Almaty: UI */
(function () {
  'use strict';
  const H = window.HeatTwin;
  const $ = (id) => document.getElementById(id);
  const fmt = (v, d) => (v === null || v === undefined || isNaN(v)) ? '–' : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const NS = H.NS, NP = H.NP, NC = H.NC;
  const CO2 = 0.35, SEASON_H = 4392; // assumed kg CO2 per kWh of heat (coal CHP); Almaty heating season hours

  const pipeDesc = (p) => {
    const P = H.PIPES[p];
    const end = (id) => id === 'PL' ? 'plant' : id.startsWith('C') ? H.CONS[+id.slice(1) - 1].name : 'junction ' + id;
    return `${P.id} (${end(P.from)} → ${end(P.to)}, ${P.cls}, ${P.L} m)`;
  };
  const sensorDesc = (k) => { const s = H.SENSORS[k]; return `${s.name}, ${s.loc}`; };

  // ---------- state ----------
  let det, P, M, hist, inHist, diag, alarmAt, injected, running = true, speed = 3, acc = 0, lastT = 0, stepsSinceDiag = 0, alarmSteps = 0;
  const MAXH = 144;
  let selPipe = 3;

  function simClock(hour) {
    const base = new Date(Date.UTC(2026, 10, 29, 0, 0));
    const d = new Date(base.getTime() + hour * 3600e3);
    const mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
    return `${d.getUTCDate()} ${mo} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  }

  function log(cls, msg) {
    const el = document.createElement('div');
    el.innerHTML = `<span class="t">${simClock(P ? P.hour : 14)}</span><span class="${cls}"></span>`;
    el.lastChild.textContent = msg;
    const L = $('log'); L.prepend(el);
    while (L.children.length > 60) L.lastChild.remove();
  }

  function reset() {
    P = H.makePlant(4242, { hour: 14 });
    M = H.makeMonitor(det);
    hist = { A: [], Fs: [], FsT: [], dp: [], t: [] };
    inHist = []; diag = null; alarmAt = null; injected = null; alarmSteps = 0;
    $('log').innerHTML = '';
    log('ai', `Detector ready. Trained on ${det.trainN} normal scans (7 days simulated). No fault examples used.`);
    // warm-up 2 h so charts have history
    for (let k = 0; k < 24; k++) step(true);
    render();
  }


  // ---------- alarm sound (generated in the browser, no audio files) ----------
  let soundOn = true, actx = null;
  function audioCtx() {
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); } catch (e) { actx = null; }
    return actx;
  }
  function beep(kind) {
    if (!soundOn) return;
    const ac = audioCtx(); if (!ac) return;
    const now = ac.currentTime + 0.02;
    const seq = kind === 'alarm'
      ? [[880, 0, 0.16], [660, 0.22, 0.16], [880, 0.44, 0.16], [660, 0.66, 0.24]]
      : [[523, 0, 0.12], [784, 0.15, 0.22]];
    seq.forEach(([f, t, d]) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = kind === 'alarm' ? 'square' : 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, now + t);
      g.gain.exponentialRampToValueAtTime(kind === 'alarm' ? 0.16 : 0.22, now + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + t + d);
      o.connect(g); g.connect(ac.destination); o.start(now + t); o.stop(now + t + d + 0.03);
    });
  }

  // ---------- simulation step ----------
  let last = null;
  function step(silent) {
    const o = H.plantStep(P);
    const r = H.monitorStep(M, o);
    inHist.push(o.inputs); if (inHist.length > 24) inHist.shift();
    const dpMeas = []; for (let i = 0; i < NC; i++) dpMeas.push(o.meas[4 + 3 * i + 1] - o.meas[4 + 3 * i + 2]);
    hist.A.push(r.score); hist.Fs.push(o.meas[0]); hist.FsT.push(r.twinY[0]); hist.dp.push(Math.min.apply(null, dpMeas)); hist.t.push(o.hour);
    for (const k in hist) if (hist[k].length > MAXH) hist[k].shift();
    last = { o, r, dpMeas };
    if (r.raised) {
      if (!silent) beep('alarm');
      alarmAt = o.hour; alarmSteps = 0; stepsSinceDiag = 99;
      const dt = injected ? Math.round((o.hour - injected.hour) * 60) : null;
      log('crit', `ALARM: anomaly index ${fmt(r.score, 2)} for 3 consecutive scans${dt !== null ? ` (${dt} min after injection)` : ''}.`);
    }
    if (M.alarm) {
      alarmSteps++; stepsSinceDiag++;
      const win = 12;
      // collect ~1 h of evidence before naming a location, then refresh hourly
      if (alarmSteps >= 10 && (!diag || stepsSinceDiag >= 12)) {
        const prev = diag && diag.cands[0];
        diag = H.diagnose(det, M.zHist.slice(-win), inHist.slice(-win));
        diag.win = win; diag.hour = o.hour;
        stepsSinceDiag = 0;
        const c = diag.cands[0];
        if (!prev && !silent) beep('diag');
        if (!prev || prev.type !== c.type || prev.loc !== c.loc) log('ai', `Diagnosis: ${candTitle(c)} (${Math.round(c.p * 100)}%), window ${win * 5} min.`);
      }
    }
    if (r.cleared) { log('ok', 'Residuals back in the normal band. Alarm cleared.'); diag = null; alarmAt = null; }
    if (!silent) acc = acc;
  }

  // ---------- candidate text ----------
  function sevText(c) {
    if (c.type === 'leak') return `≈ ${fmt(c.sev / 0.962, 2)} L/s (${fmt(c.sev / 0.962 * 3600, 0)} L/h)`;
    if (c.type === 'block') return `extra resistance ζ ≈ ${fmt(c.sev, 0)}`;
    if (c.type === 'insul') return `heat loss ×${fmt(1 + c.sev, 1)} on that pipe`;
    const s = H.SENSORS[c.loc]; return `offset ${c.sev >= 0 ? '+' : ''}${fmt(c.sev, s.unit === 'bar' ? 3 : s.unit === 'kW' ? 0 : 2)} ${s.unit}`;
  }
  function candTitle(c) {
    if (c.type === 'sensor') return `Sensor drift: ${sensorDesc(c.loc)}`;
    return `${H.FAULT_TYPES[c.type].label} on ${H.PIPES[c.loc].id}`;
  }

  // ---------- network drawing ----------
  const POS = { PL: [85, 195], J1: [240, 195], J2: [400, 195], J3: [560, 195], J4: [715, 195], C1: [240, 330], C2: [400, 62], C3: [560, 330], C4: [715, 62], C5: [880, 195] };
  const NET = { pipes: [], cons: [], plant: null };
  function svgEl(tag, attrs, parent) { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.appendChild(e); return e; }
  function buildNet() {
    const svg = $('net'); svg.innerHTML = '';
    const gP = svgEl('g', {}, svg), gN = svgEl('g', {}, svg), gM = svgEl('g', {}, svg);
    H.PIPES.forEach((p, i) => {
      const [x1, y1] = POS[p.from], [x2, y2] = POS[p.to];
      const dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy), nx = -dy / L, ny = dx / L, o = 3.5;
      const g = svgEl('g', { 'data-p': i, tabindex: 0, role: 'button', 'aria-label': 'Select pipe ' + p.id }, gP);
      const ret = svgEl('line', { x1: x1 - nx * o, y1: y1 - ny * o, x2: x2 - nx * o, y2: y2 - ny * o, stroke: 'var(--return)', 'stroke-linecap': 'round' }, g);
      const sup = svgEl('line', { x1: x1 + nx * o, y1: y1 + ny * o, x2: x2 + nx * o, y2: y2 + ny * o, stroke: 'var(--supply)', 'stroke-linecap': 'round' }, g);
      svgEl('line', { x1, y1, x2, y2, class: 'pipe-hit' }, g);
      const mx = x1 + dx * 0.5, my = y1 + dy * 0.5;
      const horiz = Math.abs(dy) < 1;
      const lbl = svgEl('text', { x: horiz ? mx : mx + 12, y: horiz ? my - 12 : my + 4, class: 'lbl', 'text-anchor': horiz ? 'middle' : 'start' }, g);
      lbl.textContent = `${p.id} · ${p.cls}`;
      const sel = svgEl('rect', { x: Math.min(x1, x2) - 9, y: Math.min(y1, y2) - 9, width: Math.abs(dx) + 18, height: Math.abs(dy) + 18, rx: 9, fill: 'none', stroke: 'var(--muted)', 'stroke-dasharray': '3 3', opacity: 0 }, g);
      g.addEventListener('click', () => selectPipe(i));
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectPipe(i); } });
      const at = (f) => [x1 + dx * f, y1 + dy * f];
      NET.pipes.push({ sup, ret, sel, at, mx, my });
    });
    ['J1', 'J2', 'J3', 'J4'].forEach(j => svgEl('circle', { cx: POS[j][0], cy: POS[j][1], r: 5, class: 'node' }, gN));
    // plant
    const [px, py] = POS.PL;
    const pr = svgEl('rect', { x: px - 62, y: py - 38, width: 124, height: 76, rx: 6, class: 'cbox', style: 'stroke:var(--supply)' }, gN);
    const t1 = svgEl('text', { x: px, y: py - 18, 'text-anchor': 'middle', 'font-weight': 700, 'font-size': 13 }, gN); t1.textContent = 'Heat source';
    const t2 = svgEl('text', { x: px, y: py, 'text-anchor': 'middle', class: 'lbl' }, gN);
    const t3 = svgEl('text', { x: px, y: py + 16, 'text-anchor': 'middle', class: 'lbl' }, gN);
    const t4 = svgEl('text', { x: px, y: py + 31, 'text-anchor': 'middle', class: 'lbl' }, gN);
    NET.plant = { box: pr, t2, t3, t4 };
    H.CONS.forEach((c, i) => {
      const [x, y] = POS[c.node]; const w = 140, h = 62;
      const box = svgEl('rect', { x: x - w / 2, y: y - h / 2, width: w, height: h, rx: 6, class: 'cbox' }, gN);
      const a = svgEl('text', { x, y: y - 12, 'text-anchor': 'middle', 'font-weight': 600, 'font-size': 12 }, gN); a.textContent = c.name;
      const b = svgEl('text', { x, y: y + 5, 'text-anchor': 'middle', class: 'lbl' }, gN);
      const d = svgEl('text', { x, y: y + 20, 'text-anchor': 'middle', class: 'lbl' }, gN);
      NET.cons.push({ box, b, d, x, y, w, h });
    });
    NET.marks = gM;
  }
  function selectPipe(i) {
    selPipe = i;
    if ($('fType').value === 'sensor') { $('fType').value = 'leak'; fillLoc(); }
    $('fLoc').value = String(i); updSev(); drawNet();
  }

  // marker position along a pipe: pipes ending at a building box stop short of it
  function markFrac(type, p) { const toCons = H.PIPES[p].to.startsWith('C'); return type === 'leak' ? (toCons ? 0.45 : 0.78) : (toCons ? 0.4 : 0.5); }
  function drawNet() {
    if (!last) return;
    const tw = last.r.twin, o = last.o, meas = o.meas;
    H.PIPES.forEach((p, i) => {
      const N = NET.pipes[i];
      const w = 1.6 + 5.5 * Math.min(1.2, tw.ms[i] / 12);
      N.sup.setAttribute('stroke-width', w); N.ret.setAttribute('stroke-width', w);
      N.sel.setAttribute('opacity', (i === selPipe && $('fType').value !== 'sensor') ? 1 : 0);
    });
    const pS0 = o.inputs.pS0, pR0 = o.inputs.pR0;
    NET.plant.t2.textContent = `${fmt(meas[3], 0)} kW · ${fmt(meas[0], 2)} L/s`;
    NET.plant.t3.textContent = `${fmt(o.inputs.Ts0, 1)} / ${fmt(meas[2], 1)} °C`;
    NET.plant.t4.textContent = `pump Δp ${fmt(pS0 - pR0, 2)} bar`;
    H.CONS.forEach((c, i) => {
      const N = NET.cons[i];
      const dp = last.dpMeas[i];
      const q = o.truth.Qdel[i];
      N.b.textContent = `Δp ${fmt(dp, 2)} bar · ${fmt(q, 0)} kW`;
      N.d.textContent = `supply ${fmt(meas[4 + 3 * i], 1)} °C`;
      const def = o.truth.deficit[i] > 1;
      N.box.style.stroke = def ? 'var(--crit)' : dp < H.DP_LIMIT ? 'var(--warn)' : 'var(--line)';
      N.box.style.strokeWidth = (def || dp < H.DP_LIMIT) ? 2.5 : 1.5;
    });
    // markers
    const g = NET.marks; g.innerHTML = '';
    if ($('showTruth').checked && injected) {
      if (injected.type === 'sensor') {
        const s = H.SENSORS[injected.loc];
        const [x, y] = s.ci !== undefined ? [NET.cons[s.ci].x, NET.cons[s.ci].y] : POS.PL;
        svgEl('circle', { cx: x + 60, cy: y - 30, r: 6, fill: 'var(--warn)' }, g);
      } else {
        const [x, y] = NET.pipes[injected.loc].at(markFrac(injected.type, injected.loc));
        if (injected.type === 'leak') svgEl('circle', { cx: x, cy: y, r: 6, fill: 'none', stroke: 'var(--warn)', 'stroke-width': 2, class: 'pulse' }, g);
        svgEl('circle', { cx: x, cy: y, r: 5, fill: 'var(--warn)' }, g);
      }
    }
    if (diag && M.alarm) {
      const c = diag.cands[0];
      if (c.type === 'sensor') {
        const s = H.SENSORS[c.loc];
        if (s.ci !== undefined) { const N = NET.cons[s.ci]; svgEl('rect', { x: N.x - N.w / 2 - 6, y: N.y - N.h / 2 - 6, width: N.w + 12, height: N.h + 12, rx: 9, class: 'ai-ring' }, g); }
        else svgEl('rect', { x: POS.PL[0] - 68, y: POS.PL[1] - 44, width: 136, height: 88, rx: 9, class: 'ai-ring' }, g);
      } else {
        const N = NET.pipes[c.loc];
        const [x, y] = N.at(markFrac(c.type, c.loc));
        svgEl('circle', { cx: x, cy: y, r: 17, class: 'ai-ring' }, g);
        const P_ = H.PIPES[c.loc], vert = POS[P_.from][0] === POS[P_.to][0];
        const t = svgEl('text', vert ? { x: x - 24, y: y + 4, class: 'lbl', style: 'fill:var(--accent);font-weight:600', 'text-anchor': 'end' } : { x, y: y + 36, class: 'lbl', style: 'fill:var(--accent);font-weight:600', 'text-anchor': 'middle' }, g);
        t.textContent = 'AI: ' + H.FAULT_TYPES[c.type].label.toLowerCase();
      }
    }
  }

  // ---------- charts ----------
  function chart(cv, series, opts) {
    const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, Hh = cv.clientHeight;
    if (!W) return;
    cv.width = W * dpr; cv.height = Hh * dpr;
    const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, Hh);
    const padL = 40, padR = 8, padT = 8, padB = 18;
    let lo = Infinity, hi = -Infinity;
    series.forEach(s => s.data.forEach(v => { if (v < lo) lo = v; if (v > hi) hi = v; }));
    (opts.hlines || []).forEach(h => { lo = Math.min(lo, h.y); hi = Math.max(hi, h.y); });
    if (opts.min !== undefined) lo = Math.min(lo, opts.min);
    if (opts.max !== undefined) hi = Math.max(hi, opts.max);
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    const span = (hi - lo) || 1; lo -= span * 0.08; hi += span * 0.08;
    const n = MAXH;
    const X = (i, len) => padL + (W - padL - padR) * (i + (n - len)) / (n - 1);
    const Y = (v) => padT + (Hh - padT - padB) * (1 - (v - lo) / (hi - lo));
    x.font = '10.5px "IBM Plex Mono", monospace'; x.fillStyle = css('--muted'); x.strokeStyle = css('--line'); x.lineWidth = 1;
    for (let k = 0; k <= 3; k++) {
      const v = lo + (hi - lo) * k / 3, y = Y(v);
      x.beginPath(); x.moveTo(padL, y); x.lineTo(W - padR, y); x.stroke();
      x.fillText(v.toFixed(opts.dec === undefined ? 2 : opts.dec), 2, y + 3);
    }
    const t = hist.t, len = t.length;
    for (let i = 0; i < len; i++) {
      const h = t[i] % 24;
      if (Math.abs(h - Math.round(h)) < 1e-6 && Math.round(h) % 3 === 0) {
        const xx = X(i, len); x.fillText(String(Math.round(h)).padStart(2, '0') + ':00', xx - 14, Hh - 4);
        x.beginPath(); x.moveTo(xx, padT); x.lineTo(xx, Hh - padB); x.stroke();
      }
    }
    (opts.hlines || []).forEach(h => { x.save(); x.setLineDash([5, 4]); x.strokeStyle = css(h.color); x.lineWidth = 1.5; x.beginPath(); x.moveTo(padL, Y(h.y)); x.lineTo(W - padR, Y(h.y)); x.stroke(); x.restore(); });
    series.forEach(s => {
      const d = s.data; if (!d.length) return;
      if (s.fill) {
        x.beginPath(); x.moveTo(X(0, d.length), Y(lo)); d.forEach((v, i) => x.lineTo(X(i, d.length), Y(v))); x.lineTo(X(d.length - 1, d.length), Y(lo)); x.closePath();
        x.globalAlpha = 0.14; x.fillStyle = css(s.color); x.fill(); x.globalAlpha = 1;
      }
      x.beginPath(); d.forEach((v, i) => i ? x.lineTo(X(i, d.length), Y(v)) : x.moveTo(X(i, d.length), Y(v)));
      x.strokeStyle = css(s.color); x.lineWidth = s.w || 1.6; x.setLineDash(s.dash || []); x.stroke(); x.setLineDash([]);
      if (s.end) { const i = d.length - 1; x.beginPath(); x.arc(X(i, d.length), Y(d[i]), 3, 0, 7); x.fillStyle = css(s.color); x.fill(); }
    });
  }

  // ---------- render ----------
  function setPill(cls, txt) { const p = $('statePill'); p.className = 'pill ' + cls; p.textContent = txt; }
  function render() {
    if (!last) return;
    const { o, r } = last, meas = o.meas, tw = r.twin;
    $('clk').textContent = simClock(o.hour);
    $('amb').textContent = (o.Ta < 0 ? '−' : '') + fmt(Math.abs(o.Ta), 1) + ' °C';
    $('kQp').innerHTML = `${fmt(meas[3], 0)}<small>kW</small>`;
    $('kQps').textContent = `twin expects ${fmt(r.twinY[3], 0)} kW`;
    $('kFs').innerHTML = `${fmt(meas[0], 2)}<small>L/s</small>`;
    $('kFss').textContent = `twin expects ${fmt(r.twinY[0], 2)} L/s`;
    const mdp = Math.min.apply(null, last.dpMeas);
    $('kDp').innerHTML = `<span style="color:${mdp < H.DP_LIMIT ? 'var(--crit)' : 'inherit'}">${fmt(mdp, 2)}</span><small>bar</small>`;
    $('kLoss').innerHTML = `${fmt(tw.lossTot, 1)}<small>kW</small>`;
    $('kLosss').textContent = `twin estimate, ${fmt(tw.lossTot / Math.max(1, meas[3]) * 100, 2)}% of output`;
    const imb = (meas[0] * H.rho(o.inputs.Ts0) - meas[1] * H.rho(meas[2])) / H.rho(o.inputs.Ts0) * 3600;
    $('kLeak').innerHTML = `${fmt(imb, 0)}<small>L/h</small>`;
    $('kA').innerHTML = `<span style="color:${r.score > 1 ? 'var(--crit)' : 'inherit'}">${fmt(r.score, 2)}</span>`;
    const deficit = o.truth.deficitTot > 1;
    if (M.alarm) { setPill('crit', 'Anomaly'); $('stateSub').textContent = diag ? candTitle(diag.cands[0]) : 'diagnosing…'; }
    else if (mdp < H.DP_LIMIT || deficit) { setPill('warn', 'Non-compliant'); $('stateSub').textContent = 'Δp below 3.5 bar'; }
    else if (r.score > 1) { setPill('warn', 'Watch'); $('stateSub').textContent = 'index above 1, confirming'; }
    else { setPill('ok', 'Normal'); $('stateSub').textContent = 'AI watching 19 sensors'; }

    chart($('chA'), [{ data: hist.A, color: '--accent', w: 2, fill: true, end: true }], { hlines: [{ y: 1, color: '--crit' }], min: 0, max: 1.3, dec: 1 });
    chart($('chF'), [{ data: hist.FsT, color: '--muted', w: 1.4, dash: [4, 3] }, { data: hist.Fs, color: '--supply', w: 1.8, end: true }], { dec: 2 });
    chart($('chP'), [{ data: hist.dp, color: '--return', w: 1.8, end: true }], { hlines: [{ y: H.DP_LIMIT, color: '--warn' }], dec: 2 });

    // residual bars
    const grid = $('resGrid');
    if (!grid.children.length) {
      H.SENSORS.forEach((s, k) => {
        const d = document.createElement('div'); d.className = 'res';
        const short = s.ci !== undefined ? `${s.id.split('_')[0]} ${H.CONS[s.ci].name.replace(/ St| Bi/g, '')}` : s.name.replace('Plant ', 'Plant ');
        d.innerHTML = `<span title="${sensorDesc(k)}"></span><div class="rb"><i></i></div>`;
        d.firstChild.textContent = short;
        grid.appendChild(d);
      });
    }
    r.ewma.forEach((z, k) => {
      const i = grid.children[k].querySelector('i');
      const v = Math.max(-8, Math.min(8, z)) / 8 * 50;
      i.className = v >= 0 ? 'pos' : '';
      i.style.left = (v >= 0 ? 50 : 50 + v) + '%'; i.style.width = Math.abs(v) + '%';
      grid.children[k].title = `${sensorDesc(k)}: ${fmt(z, 1)} σ`;
    });
    renderAlert();
    drawNet();
  }

  function renderAlert() {
    const box = $('alertBox');
    if (!M.alarm) {
      box.className = 'alert';
      box.innerHTML = `<h3 style="color:var(--ok)">No anomaly</h3><div class="muted" style="font-size:13px">All 19 sensors agree with the physics twin within their normal spread. Detector: Isolation Forest (150 trees) plus max-|z| and RMS tests, 3-scan confirmation.</div>`;
      return;
    }
    box.className = 'alert on';
    const since = injected ? Math.round((alarmAt - injected.hour) * 60) : null;
    if (!diag) { box.innerHTML = `<h3 style="color:var(--crit)">Anomaly detected · ${simClock(alarmAt)}</h3><div class="muted">Collecting evidence before naming a location: ${Math.min(50, alarmSteps * 5)} of 50 min. Then 46 fault hypotheses are tested.</div>`; return; }
    const c = diag.cands[0], top = diag.cands.slice(0, 3);
    let html = `<h3 style="color:var(--crit)">Anomaly detected · ${simClock(alarmAt)}</h3>`;
    html += `<div class="muted" style="font-size:12px;margin-bottom:6px">${since !== null ? `${since} min after the fault was injected (demo only). ` : ''}Physics explains ${fmt(Math.max(0, diag.explained) * 100, 0)}% of the residual signal · window ${diag.win * 5} min</div>`;
    top.forEach(h => { html += `<div class="hyp"><div><b></b><div class="muted mono" style="font-size:11.5px"></div></div><div class="bar"><i style="width:${Math.max(2, h.p * 100)}%"></i></div><div class="mono" style="text-align:right">${Math.round(h.p * 100)}%</div></div>`; });
    const fc1 = c.type !== 'sensor' ? H.forecast(c, diag.inp, P.dpSet, 1) : null;
    const fc2 = c.type !== 'sensor' ? H.forecast(c, diag.inp, P.dpSet, 2) : null;
    if (fc1) {
      const comp = (v) => v >= H.DP_LIMIT ? `<span style="color:var(--ok)">${fmt(v, 2)} bar</span>` : `<span style="color:var(--crit)">${fmt(v, 2)} bar</span>`;
      html += `<div class="facts">
        <div class="fact"><div class="l">Min Δp now</div><div class="v">${comp(fc1.s.minDp)}</div></div>
        <div class="fact"><div class="l">If fault doubles</div><div class="v">${comp(fc2.s.minDp)}</div></div>
        <div class="fact"><div class="l">Extra heat</div><div class="v">${fmt(fc1.extraHeat, 1)} kW</div></div>
        ${c.type === 'leak' ? `<div class="fact"><div class="l">Water lost</div><div class="v">${fmt(fc1.waterLh / 1000 * 24, 1)} m³/day</div></div>` : `<div class="fact"><div class="l">Pump head change</div><div class="v">${fc1.dH >= 0 ? '+' : ''}${fmt(fc1.dH, 3)} bar</div></div>`}
        <div class="fact"><div class="l">CO₂ per season*</div><div class="v">${fmt(fc1.extraHeat * SEASON_H * CO2 / 1000, 1)} t</div></div>
        <div class="fact"><div class="l">Deficit if doubles</div><div class="v">${fmt(fc2.s.deficitTot, 1)} kW</div></div></div>`;
    } else html += `<div class="facts"><div class="fact"><div class="l">Network</div><div class="v" style="color:var(--ok)">physically OK</div></div><div class="fact"><div class="l">Suspect sensor</div><div class="v">${H.SENSORS[c.loc].id}</div></div></div>`;
    html += `<div class="reco"></div>`;
    if (fc1) html += `<div class="muted" style="font-size:11px;margin-top:6px">* assumes 0.35 kg CO₂ per kWh of heat (coal CHP) and a 183-day heating season.</div>`;
    box.innerHTML = html;
    box.querySelectorAll('.hyp').forEach((el, i) => { el.querySelector('b').textContent = candTitle(top[i]); el.querySelector('.mono').textContent = sevText(top[i]); });
    box.querySelector('.reco').textContent = recommendation(c, fc1, fc2, top);
  }

  function recommendation(c, fc1, fc2, top) {
    let t;
    if (c.type === 'leak') t = `Send a crew to ${pipeDesc(c.loc)}. About ${fmt(fc1.waterLh, 0)} L/h of 95 °C water is lost and replaced with cold make-up water.`;
    else if (c.type === 'block') t = `Check the valves and strainer on ${pipeDesc(c.loc)}. The pump is compensating with ${fmt(fc1.dH, 3)} bar more head. If resistance doubles, min Δp becomes ${fmt(fc2.s.minDp, 2)} bar${fc2.s.minDp < H.DP_LIMIT ? ', below the 3.5 bar limit' : ''}.`;
    else if (c.type === 'insul') t = `Schedule a thermal-imaging survey of ${pipeDesc(c.loc)}. The insulation is probably wet or damaged: ${fmt(fc1.extraHeat, 1)} kW extra loss, about ${fmt(fc1.extraHeat * 24 * 30 / 1000, 1)} MWh per month.`;
    else t = `No network fault matches. ${sensorDesc(c.loc)} reads ${sevText(c).replace('offset ', '')} off. Recalibrate it and keep it out of control logic until it is fixed.`;
    const alt = top.slice(1).find(h => h.p > 0.12 && h.type !== c.type);
    if (c.p < 0.8 && alt) {
      const sensor = c.type === 'sensor' ? c : alt.type === 'sensor' ? alt : null;
      t += ` Ambiguous with "${candTitle(alt)}"${sensor ? `: check ${sensorDesc(sensor.loc).toLowerCase()} with a portable gauge before dispatch` : ''}.`;
    }
    return t;
  }

  // ---------- fault injection UI ----------
  const SEV = {
    leak: { f: (x) => 0.03 * Math.pow(1.0 / 0.03, x), txt: (v) => `${fmt(v, 2)} L/s (${fmt(v * 3600, 0)} L/h)` },
    block: { f: (x) => 5 * Math.pow(100, x), txt: (v) => `ζ = ${fmt(v, 0)} (partly closed valve)` },
    insul: { f: (x) => 3 * Math.pow(20, x), txt: (v) => `heat loss ×${fmt(v, 1)}` },
    sensor: { f: (x) => 3 + 22 * x, txt: (v, k) => { const s = H.SENSORS[k]; const b = v * det.sd[k]; return `+${fmt(b, s.unit === 'bar' ? 3 : s.unit === 'kW' ? 0 : 2)} ${s.unit} (${fmt(v, 0)} σ)`; } }
  };
  function fillLoc() {
    const t = $('fType').value, sel = $('fLoc'); sel.innerHTML = '';
    if (t === 'sensor') H.SENSORS.forEach((s, k) => sel.add(new Option(`${s.id} · ${sensorDesc(k)}`, k)));
    else H.PIPES.forEach((p, i) => sel.add(new Option(pipeDesc(i), i)));
    if (t !== 'sensor') sel.value = String(selPipe);
    updSev();
  }
  function curSev() { const t = $('fType').value, x = $('fSev').value / 100; return SEV[t].f(x); }
  function updSev() { const t = $('fType').value; $('fSevTxt').textContent = SEV[t].txt(curSev(), +$('fLoc').value); if (last) drawNet(); }
  function inject(type, loc, sevUser) {
    let sev = sevUser;
    if (type === 'leak') sev = sevUser * 0.962;
    if (type === 'insul') sev = sevUser - 1;
    const F = { type, loc, sev, sign: 1 };
    H.injectFault(P, F, det);
    injected = { type, loc, hour: P.hour };
    const where = type === 'sensor' ? sensorDesc(loc) : pipeDesc(loc);
    log('warn', `Injected (demo): ${type === 'sensor' ? 'sensor drift' : H.FAULT_TYPES[type].label.toLowerCase()}, ${where}, ${SEV[type].txt(sevUser, loc)}.`);
    if (type !== 'sensor') { selPipe = loc; }
    render();
  }
  function setupPresets() {
    const list = [
      { t: 'Leak near Isaev St 30', type: 'leak', loc: 3, x: 0.8 },
      { t: 'Stuck valve on P7', type: 'block', loc: 6, x: 0.6 },
      { t: 'Wet insulation on P2', type: 'insul', loc: 1, x: 0.6 },
      { t: 'Thermometer drift, Chokin 129', type: 'sensor', loc: 4 + 3 * 3, x: 0.4 }
    ];
    const box = $('presets');
    list.forEach(p => {
      const b = document.createElement('button'); b.className = 'btn'; b.textContent = p.t;
      b.addEventListener('click', () => {
        $('fType').value = p.type; if (p.type !== 'sensor') selPipe = p.loc; fillLoc(); $('fLoc').value = String(p.loc); $('fSev').value = Math.round(p.x * 100); updSev();
        inject(p.type, p.loc, SEV[p.type].f(p.x));
      });
      box.appendChild(b);
    });
  }

  // ---------- validation tab ----------
  function errBadge(ours, ref) {
    if (!ref) return Math.abs(ours) < 1e-6 ? '<span class="err g">0</span>' : '';
    const e = (ours - ref) / ref * 100;
    return `<span class="err ${Math.abs(e) < 1 ? 'g' : 'y'}">${e >= 0 ? '+' : ''}${e.toFixed(Math.abs(e) < 1 ? 2 : 1)}%</span>`;
  }
  function buildValidation() {
    const cols = [['del', 'Delivered heat, kW', 1], ['out', 'Plant output, kW', 1], ['flow', 'Plant flow, L/s', 3], ['minDp', 'Min. Δp, bar', 3], ['minTs', 'Min. supply T, °C', 2], ['loss', 'Heat loss, kW', 3], ['def', 'Deficit, kW', 1]];
    let h = '<thead><tr><th>Scenario</th>' + cols.map(c => `<th>${c[1]}</th>`).join('') + '</tr></thead><tbody>';
    const extra = [];
    H.PAPER.forEach(sc => {
      const r = H.runScenario(sc);
      h += `<tr><td>${sc.name}</td>` + cols.map(([k, , d]) => `<td><b>${fmt(r[k], d)}</b><div class="muted" style="font-size:11px">paper ${fmt(sc[k], d)}${errBadge(r[k], sc[k])}</div></td>`).join('') + '</tr>';
      if (sc.maxV) extra.push({ sc, r });
    });
    h += '</tbody>';
    h += '<thead><tr><th>Table 8 indicators</th><th>Max. velocity, m/s</th><th>Max. unit loss, bar/km</th><th>Max. consumer Δp, bar</th><th colspan="4"></th></tr></thead><tbody>';
    extra.forEach(({ sc, r }) => {
      h += `<tr><td>${sc.name}</td>` + [['maxV', 3], ['maxUnit', 3], ['maxDp', 3]].map(([k, d]) => `<td><b>${fmt(r[k], d)}</b><div class="muted" style="font-size:11px">paper ${fmt(sc[k], d)}${errBadge(r[k], sc[k])}</div></td>`).join('') + '<td colspan="4"></td></tr>';
    });
    h += '</tbody>';
    $('valTable').innerHTML = h;
    const t0 = performance.now(); let n = 0;
    while (performance.now() - t0 < 60) { H.solve(H.baseInp()); n++; }
    const ms = (performance.now() - t0) / n;
    $('spTwin').textContent = ms < 1 ? `${fmt(ms * 1000, 0)} µs` : `${fmt(ms, 2)} ms`;
  }
  function whatIf() {
    const dem = +$('wDem').value, Ts = +$('wTs').value, dp = $('wDp').value / 10;
    $('wDemT').textContent = dem + '%'; $('wTsT').textContent = Ts + ' °C'; $('wDpT').textContent = dp.toFixed(1) + ' bar';
    const s = H.solve(H.baseInp({ Ts0: Ts, dpSet: dp, Qreq: H.designLoads(dem / 100) }));
    const ok = s.minDp >= H.DP_LIMIT && s.deficitTot < 1;
    const f = (l, v) => `<div class="fact"><div class="l">${l}</div><div class="v">${v}</div></div>`;
    $('wOut').innerHTML = f('Status', `<span class="pill ${ok ? 'ok' : 'crit'}">${ok ? 'Compliant' : 'Non-compliant'}</span>`) +
      f('Plant output', fmt(s.Qp, 0) + ' kW') + f('Plant flow', fmt(s.Fs, 2) + ' L/s') + f('Pump head', fmt(s.H, 2) + ' bar') +
      f('Min. Δp', fmt(s.minDp, 2) + ' bar') + f('Max. velocity', fmt(Math.max.apply(null, s.vS), 2) + ' m/s') +
      f('Max. unit loss', fmt(Math.max.apply(null, s.unitS), 2) + ' bar/km') + f('Heat loss', fmt(s.lossTot, 2) + ' kW') + f('Heat deficit', fmt(s.deficitTot, 1) + ' kW');
  }

  // ---------- benchmark ----------
  let benchDone = false, benchRunning = false;
  function runBench() {
    if (benchRunning) return; benchRunning = true;
    $('btnBench').disabled = true;
    const types = ['leak', 'block', 'insul', 'sensor', 'none'], PER = 50;
    const jobs = []; const rng = H.mulberry32(20261129);
    types.forEach((ty, ti) => { for (let e = 0; e < PER; e++) jobs.push({ ty, F: ty === 'none' ? null : H.randomFault(rng, ty), seed: 90000 + ti * 1000 + e }); });
    const R = {}; types.forEach(t => R[t] = { n: 0, det: 0, delay: 0, fa: 0, typeOk: 0, locOk: 0, top3: 0, nd: 0 });
    let i = 0; const t0 = performance.now();
    function chunk() {
      const until = performance.now() + 30;
      while (i < jobs.length && performance.now() < until) {
        const j = jobs[i++]; const o = H.runEpisode(det, j.seed, j.F); const r = R[j.ty];
        r.n++; if (o.falseAlarm) r.fa++;
        if (o.detStep >= 0) { r.det++; r.delay += o.delay; }
        if (o.diag) { r.nd++; const c = o.diag.cands; if (c[0].type === j.F.type) r.typeOk++; if (c[0].type === j.F.type && c[0].loc === j.F.loc) r.locOk++; if (c.slice(0, 3).some(x => x.type === j.F.type && x.loc === j.F.loc)) r.top3++; }
      }
      $('benchProg').style.width = (i / jobs.length * 100) + '%';
      $('benchStatus').textContent = `${i} / ${jobs.length} episodes`;
      if (i < jobs.length) setTimeout(chunk, 0); else finish();
    }
    function finish() {
      benchRunning = false; benchDone = true; $('btnBench').disabled = false;
      $('benchStatus').textContent = `${jobs.length} episodes in ${fmt((performance.now() - t0) / 1000, 1)} s`;
      const ranges = { leak: '0.05–0.42 L/s', block: 'ζ 20–200', insul: 'loss ×11–41', sensor: '6–15 σ drift (1 h ramp)' };
      const names = { leak: 'Leak', block: 'Partial blockage', insul: 'Insulation damage', sensor: 'Sensor drift' };
      let h = '<thead><tr><th>Fault type</th><th>Severity range</th><th>Episodes</th><th>Detected</th><th>Mean time to detect</th><th>Top-1 type</th><th>Top-1 location</th><th>Top-3 location</th></tr></thead><tbody>';
      let det_ = 0, nF = 0, delay = 0, top3 = 0, nd = 0;
      ['leak', 'block', 'insul', 'sensor'].forEach(t => {
        const r = R[t]; det_ += r.det; nF += r.n; delay += r.delay; top3 += r.top3; nd += r.nd;
        const pc = (a, b) => b ? Math.round(a / b * 100) + '%' : '–';
        h += `<tr><td>${names[t]}</td><td>${ranges[t]}</td><td>${r.n}</td><td>${pc(r.det, r.n)}</td><td>${r.det ? fmt(r.delay / r.det * 5, 0) + ' min' : '–'}</td><td>${pc(r.typeOk, r.nd)}</td><td>${pc(r.locOk, r.nd)}</td><td>${pc(r.top3, r.nd)}</td></tr>`;
      });
      const hoursNormal = R.none.n * 8 + nF * 1.5;
      const fa = R.none.fa + ['leak', 'block', 'insul', 'sensor'].reduce((a, t) => a + R[t].fa, 0);
      h += `<tr><td>No fault</td><td>normal operation</td><td>${R.none.n}</td><td colspan="5" style="text-align:left">${R.none.fa} false alarms in ${R.none.n * 8} h</td></tr></tbody>`;
      $('benchTable').innerHTML = h;
      const k = (l, v, s) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div><div class="s">${s}</div></div>`;
      $('benchKpis').innerHTML = k('Faults detected', Math.round(det_ / nF * 100) + '%', `${det_} of ${nF} episodes`) +
        k('False alarms', fmt(fa / hoursNormal * 24, 2) + '<small>per day</small>', `${fa} in ${fmt(hoursNormal, 0)} h of normal operation`) +
        k('Mean time to detect', fmt(delay / Math.max(1, det_) * 5, 0) + '<small>min</small>', '5-min SCADA scan') +
        k('Correct pipe or sensor in top 3', Math.round(top3 / Math.max(1, nd) * 100) + '%', 'out of 46 hypotheses');
    }
    chunk();
  }

  // ---------- architecture ----------
  function buildArch() {
    const s = $('archSvg'); s.innerHTML = '';
    const box = (x, y, w, h, t1, t2, kind) => {
      svgEl('rect', { x, y, width: w, height: h, rx: 6, fill: kind === 'ai' ? 'var(--accent-soft)' : kind === 'future' ? 'none' : 'var(--soft)', stroke: kind === 'ai' ? 'var(--accent)' : 'var(--line)', 'stroke-width': 1.5, 'stroke-dasharray': kind === 'future' ? '5 4' : '' }, s);
      const a = svgEl('text', { x: x + w / 2, y: y + h / 2 - 3, 'text-anchor': 'middle', 'font-weight': 600 }, s); a.textContent = t1;
      const b = svgEl('text', { x: x + w / 2, y: y + h / 2 + 13, 'text-anchor': 'middle', style: 'fill:var(--muted);font-size:11px' }, s); b.textContent = t2;
    };
    const arrow = (x1, y1, x2, y2, color) => {
      svgEl('line', { x1, y1, x2, y2, stroke: color || 'var(--muted)', 'stroke-width': 1.5, 'marker-end': 'url(#ah)' }, s);
    };
    const defs = svgEl('defs', {}, s); const m = svgEl('marker', { id: 'ah', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, defs);
    svgEl('path', { d: 'M0,0 L10,5 L0,10 z', fill: 'var(--muted)' }, m);
    const lab = (x, y, t, c) => { const e = svgEl('text', { x, y, style: `font-size:11px;letter-spacing:.06em;font-weight:700;fill:${c}` }, s); e.textContent = t; };
    lab(10, 18, 'PUBLISHED SIL TESTBED · APPL. SCI. 2026', 'var(--muted)');
    box(10, 30, 150, 56, 'District heating network', 'field sensors (next stage)', 'future');
    box(200, 30, 150, 56, 'Virtual PLC S7-1500', 'S7-PLCSIM Advanced V8', '');
    box(390, 30, 150, 56, 'OPC UA', 'bidirectional tags', '');
    box(580, 30, 160, 56, 'Python integration', 'validation · mapping', '');
    box(780, 30, 200, 56, 'Fluidit Heat', 'high-fidelity model · 23.5 s', '');
    box(200, 120, 150, 50, 'WinCC SCADA', 'operator screens', '');
    arrow(160, 58, 198, 58); arrow(350, 58, 388, 58); arrow(540, 58, 578, 58); arrow(740, 58, 778, 58); arrow(275, 86, 275, 118);
    lab(10, 214, 'ADDED IN GREENHEAT MVP · AI LAYER', 'var(--accent)');
    box(10, 220, 170, 60, 'Physics twin', 'reduced-order, < 1 ms', 'ai');
    box(210, 220, 170, 60, 'Residuals', '19 sensors, σ-normalised', 'ai');
    box(410, 220, 170, 60, 'Anomaly detection', 'Isolation Forest + tests', 'ai');
    box(610, 220, 170, 60, 'Diagnosis', '46 fault hypotheses', 'ai');
    box(810, 220, 170, 60, 'Operator advisory', 'consequences + action', 'ai');
    arrow(180, 250, 208, 250); arrow(380, 250, 408, 250); arrow(580, 250, 608, 250); arrow(780, 250, 808, 250);
    const path = (d, color) => svgEl('path', { d, fill: 'none', stroke: color, 'stroke-width': 1.5, 'marker-end': 'url(#ah)' }, s);
    path('M660,86 V192 H95 V218', 'var(--accent)');
    path('M895,220 V145 H352', 'var(--accent)');
    const n1 = svgEl('text', { x: 670, y: 186, style: 'font-size:11px;fill:var(--accent)' }, s); n1.textContent = 'live tags every 5 min (OPC UA)';
    const n2 = svgEl('text', { x: 560, y: 139, style: 'font-size:11px;fill:var(--accent)' }, s); n2.textContent = 'alarm + advice back to SCADA';
  }

  // ---------- tabs & controls ----------
  function showView(v) {
    document.querySelectorAll('.tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.v === v)));
    document.querySelectorAll('main > section').forEach(s => { s.hidden = s.id !== 'v-' + v; });
    if (v === 'benchmark' && !benchDone) runBench();
    if (v === 'live') render();
    try { history.replaceState(null, '', '#' + v); } catch (e) { /* ignore */ }
  }
  function loop(t) {
    if (!lastT) lastT = t;
    const dt = Math.min(0.5, (t - lastT) / 1000); lastT = t;
    if (running && !$('v-live').hidden) {
      acc += dt * 2 * speed;
      let n = 0;
      while (acc >= 1 && n < 40) { step(); acc -= 1; n++; }
      if (n) render();
    }
    requestAnimationFrame(loop);
  }

  function init() {
    det = H.makeDetector(101);
    buildNet(); buildArch(); setupPresets();
    $('fType').addEventListener('change', fillLoc);
    $('fLoc').addEventListener('change', () => { if ($('fType').value !== 'sensor') selPipe = +$('fLoc').value; updSev(); });
    $('fSev').addEventListener('input', updSev);
    $('btnInject').addEventListener('click', () => inject($('fType').value, +$('fLoc').value, curSev()));
    $('btnClear').addEventListener('click', () => { H.injectFault(P, null, det); if (injected) log('ok', 'Fault removed (demo). Waiting for residuals to settle.'); injected = null; render(); });
    $('btnPlay').addEventListener('click', () => { running = !running; $('btnPlay').textContent = running ? 'Pause' : 'Play'; $('btnPlay').setAttribute('aria-pressed', String(running)); });
    $('speed').addEventListener('change', () => { speed = +$('speed').value; });
    $('btnReset').addEventListener('click', reset);
    $('btnSound').addEventListener('click', () => { soundOn = !soundOn; $('btnSound').textContent = soundOn ? '🔊 Sound' : '🔇 Muted'; $('btnSound').setAttribute('aria-pressed', String(soundOn)); if (soundOn) beep('diag'); });
    document.addEventListener('pointerdown', audioCtx, { once: true });
    $('showTruth').addEventListener('change', drawNet);
    $('btnBench').addEventListener('click', runBench);
    ['wDem', 'wTs', 'wDp'].forEach(id => $(id).addEventListener('input', whatIf));
    document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => showView(t.dataset.v)));
    window.addEventListener('resize', render);
    window.addEventListener('hashchange', () => { const v = (location.hash || '').slice(1); if (['live', 'validation', 'benchmark', 'how'].includes(v)) showView(v); });
    fillLoc(); buildValidation(); whatIf(); reset();
    const h = (location.hash || '').slice(1);
    showView(['live', 'validation', 'benchmark', 'how'].includes(h) ? h : 'live');
    requestAnimationFrame(loop);
  }
  init();
})();

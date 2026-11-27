/* GreenHeat core: reduced-order thermohydraulic twin of the TK-2-C3-1 section,
   synthetic "field" plant, residual-based Isolation Forest detector and
   physics-based fault diagnosis. No dependencies; runs in browser and Node. */
(function (root) {
  'use strict';

  // ---------- constants & network data (from Seitbekova et al., Appl. Sci. 2026, Tables 6, 7, A1) ----------
  const CP = 4.19;          // kJ/(kg K)
  const GCAL = 1163;        // kW per Gcal/h
  const T_MAKEUP = 10;      // make-up water temperature, C
  const TG = 10;            // ground temperature, C (Table 7)
  const T_DESIGN = -20.1;   // design outdoor temperature, C (Table 7)
  const DP_LIMIT = 3.5;     // hydraulic criterion, bar

  const CONS = [
    { id: 'C1', name: 'Isaeva St 28', heat: 0.221234, dhw: 0.05616, node: 'C1' },
    { id: 'C2', name: 'Isaev St 30', heat: 0.235181, dhw: 0.06048, node: 'C2' },
    { id: 'C3', name: 'Kazybek Bi St 183', heat: 0.373059, dhw: 0.141456, node: 'C3' },
    { id: 'C4', name: 'Chokin St 129', heat: 0.470968, dhw: 0.100389, node: 'C4' },
    { id: 'C5', name: 'Aiteke Bi St 194', heat: 0.305275, dhw: 0.07344, node: 'C5' }
  ];
  // Reduced-order topology: 1 plant, 4 junctions, 9 pipes, 5 consumers.
  // Diameters are inner diameters of the pipe classes listed in Table A1; roughness 0.1 mm.
  const PIPES = [
    { id: 'P1', from: 'PL', to: 'J1', cls: 'TP125', D: 0.1325, L: 38, U: 0.180 },
    { id: 'P2', from: 'J1', to: 'J2', cls: 'TP100', D: 0.1071, L: 52, U: 0.165 },
    { id: 'P3', from: 'J1', to: 'C1', cls: 'TP65', D: 0.0703, L: 22, U: 0.130 },
    { id: 'P4', from: 'J2', to: 'C2', cls: 'TP50', D: 0.0545, L: 16, U: 0.115 },
    { id: 'P5', from: 'J2', to: 'J3', cls: 'TP100', D: 0.1071, L: 44, U: 0.165 },
    { id: 'P6', from: 'J3', to: 'C3', cls: 'TP80', D: 0.0825, L: 30, U: 0.145 },
    { id: 'P7', from: 'J3', to: 'J4', cls: 'TP80', D: 0.0825, L: 48, U: 0.145 },
    { id: 'P8', from: 'J4', to: 'C4', cls: 'TP80', D: 0.0825, L: 21, U: 0.145 },
    { id: 'P9', from: 'J4', to: 'C5', cls: 'TP65', D: 0.0703, L: 36, U: 0.130 }
  ];
  const NP = PIPES.length, NC = CONS.length;

  // topology helpers
  const pipeByTo = {};
  PIPES.forEach((p, i) => { pipeByTo[p.to] = i; });
  const children = PIPES.map(p => PIPES.map((q, j) => (q.from === p.to ? j : -1)).filter(j => j >= 0));
  const consAtPipe = PIPES.map(p => CONS.findIndex(c => c.node === p.to));
  const ancestors = PIPES.map((p, i) => { const a = []; let k = i; while (k !== undefined) { a.push(k); k = pipeByTo[PIPES[k].from]; } return a; });
  const consPath = CONS.map(c => ancestors[pipeByTo[c.node]]);
  // downstream consumers of each pipe
  const downCons = PIPES.map((p, i) => CONS.map((c, ci) => (consPath[ci].includes(i) ? ci : -1)).filter(x => x >= 0));

  // ---------- water properties ----------
  function rho(T) { return 1000 * (1 - ((T + 288.9414) / (508929.2 * (T + 68.12963))) * (T - 3.9863) * (T - 3.9863)); }
  function mu(T) { return 2.414e-5 * Math.pow(10, 247.8 / (T + 133.15)); }
  function lambdaSJ(v, D, eps, T) {
    const Re = Math.max(v * D * rho(T) / mu(T), 1);
    if (Re < 2300) return 64 / Re;
    const a = Math.log10(eps / (3.7 * D) + 5.74 / Math.pow(Re, 0.9));
    return 0.25 / (a * a);
  }

  const NOMINAL = { eps: 0.0001, kU: 1.0, Hmax: 6.5, dpReq: 1.0, zetaJ: 1.0 };

  function emptyFault() { return { leakPipe: -1, leak: 0, zeta: new Array(NP).fill(0), uMul: new Array(NP).fill(1) }; }

  /* solve(inp, par, flt)
     inp: { Ts0, pR0, Tr[5], Qreq[5] (kW) | mCons[5] (kg/s), dpSet | H (bar) }
     returns full state */
  function solve(inp, par, flt) {
    par = par || NOMINAL; flt = flt || emptyFault();
    const Ts0 = inp.Ts0, Tr = inp.Tr;
    const givenFlows = !!inp.mCons;
    let m = new Array(NC);
    for (let i = 0; i < NC; i++) m[i] = givenFlows ? inp.mCons[i] : inp.Qreq[i] / (CP * Math.max(Ts0 - 0.3 - Tr[i], 1));
    let st = null;
    const iters = givenFlows ? 2 : 6;
    for (let it = 0; it < iters; it++) {
      st = evalState(inp, par, flt, m);
      if (givenFlows) break;
      // update consumer flows from requested heat and hydraulic availability
      let changed = 0;
      for (let i = 0; i < NC; i++) {
        const mReq = inp.Qreq[i] / (CP * Math.max(st.Ts[i] - Tr[i], 1));
        const dp = st.dp[i];
        const mNew = dp >= par.dpReq ? mReq : mReq * Math.sqrt(Math.max(dp, 0) / par.dpReq);
        changed = Math.max(changed, Math.abs(mNew - m[i]));
        m[i] = it < 2 ? mNew : 0.5 * m[i] + 0.5 * mNew;
      }
      if (changed < 1e-7 && it > 1) break;
    }
    st = evalState(inp, par, flt, m);
    if (!givenFlows) {
      st.Qreq = inp.Qreq.slice();
      st.deficit = inp.Qreq.map((q, i) => Math.max(0, q - st.Qdel[i]));
    } else {
      st.Qreq = st.Qdel.slice(); st.deficit = new Array(NC).fill(0);
    }
    st.deficitTot = st.deficit.reduce((a, b) => a + b, 0);
    return st;
  }

  function evalState(inp, par, flt, m) {
    const Ts0 = inp.Ts0, Tr = inp.Tr;
    // supply mass flows
    const ms = new Array(NP).fill(0), mr = new Array(NP).fill(0);
    for (let p = 0; p < NP; p++) for (const ci of downCons[p]) { ms[p] += m[ci]; mr[p] += m[ci]; }
    if (flt.leakPipe >= 0 && flt.leak > 0) for (const a of ancestors[flt.leakPipe]) ms[a] += flt.leak;
    // supply temperatures
    const Tnode = { PL: Ts0 };
    const lossS = new Array(NP).fill(0), TsIn = new Array(NP), TsOut = new Array(NP);
    for (let p = 0; p < NP; p++) {
      const P = PIPES[p];
      const Tin = Tnode[P.from];
      const UL = P.U * P.L * par.kU * flt.uMul[p];
      let Tout = Tin;
      if (ms[p] > 1e-6) Tout = TG + (Tin - TG) * Math.exp(-UL / (ms[p] * CP * 1000));
      lossS[p] = ms[p] > 1e-6 ? ms[p] * CP * (Tin - Tout) : UL * (Tin - TG) / 1000;
      TsIn[p] = Tin; TsOut[p] = Tout; Tnode[P.to] = Tout;
    }
    const Ts = CONS.map(c => Tnode[c.node]);
    // return temperatures (bottom-up)
    const TrIn = new Array(NP), TrOut = new Array(NP), lossR = new Array(NP).fill(0);
    for (let p = NP - 1; p >= 0; p--) {
      const P = PIPES[p];
      let Tin;
      const ci = consAtPipe[p];
      if (ci >= 0) Tin = Tr[ci];
      else {
        let s = 0, w = 0;
        for (const c of children[p]) { s += mr[c] * TrOut[c]; w += mr[c]; }
        Tin = w > 1e-9 ? s / w : Tr[0];
      }
      const UL = P.U * P.L * par.kU;
      let Tout = Tin;
      if (mr[p] > 1e-6) Tout = TG + (Tin - TG) * Math.exp(-UL / (mr[p] * CP * 1000));
      lossR[p] = mr[p] > 1e-6 ? mr[p] * CP * (Tin - Tout) : UL * (Tin - TG) / 1000;
      TrIn[p] = Tin; TrOut[p] = Tout;
    }
    const Tr0 = TrOut[0];
    // hydraulics
    const dpS = new Array(NP), dpR = new Array(NP), vS = new Array(NP), unitS = new Array(NP);
    for (let p = 0; p < NP; p++) {
      const P = PIPES[p], A = Math.PI * P.D * P.D / 4;
      const Tm = 0.5 * (TsIn[p] + TsOut[p]);
      const rs = rho(Tm); const v = ms[p] / rs / A;
      const lam = lambdaSJ(v, P.D, par.eps, Tm);
      const dyn = rs * v * v / 2;
      unitS[p] = lam / P.D * dyn / 1e5 * 1000; // bar/km
      dpS[p] = (lam * P.L / P.D + par.zetaJ + flt.zeta[p]) * dyn / 1e5;
      vS[p] = v;
      const Tmr = 0.5 * (TrIn[p] + TrOut[p]);
      const rr = rho(Tmr); const vr = mr[p] / rr / A;
      const lamr = lambdaSJ(vr, P.D, par.eps, Tmr);
      dpR[p] = (lamr * P.L / P.D + par.zetaJ) * rr * vr * vr / 2 / 1e5;
    }
    const pathS = consPath.map(path => path.reduce((a, k) => a + dpS[k], 0));
    const pathR = consPath.map(path => path.reduce((a, k) => a + dpR[k], 0));
    let H;
    if (inp.H !== undefined && inp.H !== null) H = inp.H;
    else {
      let mx = 0; for (let i = 0; i < NC; i++) mx = Math.max(mx, pathS[i] + pathR[i]);
      H = Math.min(par.Hmax, inp.dpSet + mx);
    }
    const pR0 = inp.pR0;
    const pS = pathS.map(x => pR0 + H - x), pR = pathR.map(x => pR0 + x);
    const dp = pS.map((x, i) => x - pR[i]);
    const Qdel = m.map((mi, i) => CP * mi * (Ts[i] - Tr[i]));
    const leak = (flt.leakPipe >= 0) ? flt.leak : 0;
    const Qp = CP * (ms[0] * Ts0 - mr[0] * Tr0 - leak * T_MAKEUP);
    const lossTot = lossS.reduce((a, b) => a + b, 0) + lossR.reduce((a, b) => a + b, 0);
    return {
      m: m.slice(), ms, mr, Ts, Tr: Tr.slice(), Tr0, Ts0, pS, pR, dp, H, pS0: pR0 + H, pR0,
      Qdel, QdelTot: Qdel.reduce((a, b) => a + b, 0), Qp, lossS, lossR, lossTot, leak,
      Fs: ms[0] / rho(Ts0) * 1000, Fr: mr[0] / rho(Tr0) * 1000,
      vS, unitS, dpS, dpR,
      minDp: Math.min.apply(null, dp), maxDp: Math.max.apply(null, dp), minTs: Math.min.apply(null, Ts)
    };
  }

  // ---------- calibration: one parameter (insulation factor kU) to the baseline network heat loss ----------
  function designLoads(mult, hMult, dMult) {
    hMult = hMult === undefined ? 1 : hMult; dMult = dMult === undefined ? 1 : dMult;
    return CONS.map(c => (c.heat * hMult + c.dhw * dMult) * GCAL * mult);
  }
  const TR_DESIGN = 47;
  function baseInp(opts) {
    opts = opts || {};
    return { Ts0: opts.Ts0 || 95, pR0: 3.45, Tr: new Array(NC).fill(TR_DESIGN), Qreq: opts.Qreq || designLoads(1), dpSet: opts.dpSet || 4 };
  }
  (function calibrate() {
    const s = solve(baseInp(), { ...NOMINAL, kU: 1 });
    NOMINAL.kU = 7.298 / s.lossTot;
  })();

  // ---------- validation scenarios (Table 5 & Table 8) ----------
  const PAPER = [
    { key: 'SH', name: 'Space heating', h: 1, d: 0, Ts0: 95, dp: 4, req: 1867.45, del: 1867.51, out: 1875.01, flow: 9.692, minDp: 4.000, minTs: 94.57, loss: 7.503, def: 0 },
    { key: 'DHW', name: 'Domestic hot water', h: 0, d: 1, Ts0: 95, dp: 4, req: 502.33, del: 502.39, out: 510.09, flow: 2.637, minDp: 4.000, minTs: 93.24, loss: 7.697, def: 0 },
    { key: 'BASE', name: 'Heating + DHW (baseline)', h: 1, d: 1, Ts0: 95, dp: 4, req: 2369.78, del: 2369.84, out: 2377.14, flow: 12.288, minDp: 4.000, minTs: 94.65, loss: 7.298, def: 0, maxV: 1.192, maxUnit: 1.338, maxDp: 4.402 },
    { key: 'T90', name: 'Low supply temperature 90 °C', h: 1, d: 1, Ts0: 90, dp: 4, req: 2369.78, del: 2369.83, out: 2376.65, flow: 13.664, minDp: 4.000, minTs: 89.71, loss: 6.820, def: 0 },
    { key: 'DP3', name: 'Low differential pressure 3 bar', h: 1, d: 1, Ts0: 95, dp: 3, req: 2369.78, del: 2369.82, out: 2377.12, flow: 12.288, minDp: 3.000, minTs: 94.65, loss: 7.298, def: 0 },
    { key: 'D120', name: 'High demand 120%', h: 1.2, d: 1.2, Ts0: 95, dp: 4, req: 2843.73, del: 2843.79, out: 2850.80, flow: 14.737, minDp: 4.000, minTs: 94.71, loss: 6.996, def: 0, maxV: 1.430, maxUnit: 1.912, maxDp: 4.572 }
  ];
  function runScenario(sc) {
    const s = solve(baseInp({ Ts0: sc.Ts0, dpSet: sc.dp, Qreq: designLoads(1, sc.h, sc.d) }));
    return {
      req: s.Qreq.reduce((a, b) => a + b, 0), del: s.QdelTot, out: s.Qp, flow: s.Fs, minDp: s.minDp, minTs: s.minTs,
      loss: s.lossTot, def: s.deficitTot, maxV: Math.max.apply(null, s.vS), maxUnit: Math.max.apply(null, s.unitS), maxDp: s.maxDp
    };
  }

  // ---------- random ----------
  function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function gauss(rng) { let u = 0, v = 0; while (u === 0) u = rng(); v = rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }

  // ---------- sensors ----------
  const SENSORS = [
    { id: 'F_s', name: 'Plant supply flow', unit: 'L/s', loc: 'Plant' },
    { id: 'F_r', name: 'Plant return flow', unit: 'L/s', loc: 'Plant' },
    { id: 'T_r0', name: 'Plant return temperature', unit: '°C', loc: 'Plant' },
    { id: 'Q_p', name: 'Plant heat meter', unit: 'kW', loc: 'Plant' }
  ];
  CONS.forEach((c, i) => {
    SENSORS.push({ id: 'Ts_' + c.id, name: 'Supply temperature', unit: '°C', loc: c.name, ci: i });
    SENSORS.push({ id: 'pS_' + c.id, name: 'Supply pressure', unit: 'bar', loc: c.name, ci: i });
    SENSORS.push({ id: 'pR_' + c.id, name: 'Return pressure', unit: 'bar', loc: c.name, ci: i });
  });
  const NS = SENSORS.length; // 19 monitored outputs
  // inputs measured: Ts0, pS0, pR0, per-consumer flow & return temp (heat meters) -> 13 more channels
  const N_INPUT_SENSORS = 3 + 2 * NC;

  function stateToVec(s) {
    const y = [s.Fs, s.Fr, s.Tr0, s.Qp];
    for (let i = 0; i < NC; i++) y.push(s.Ts[i], s.pS[i], s.pR[i]);
    return y;
  }
  function sensorNoise(y) {
    // standard deviations of measurement noise
    const sd = [y[0] * 0.0025, y[1] * 0.0025, 0.03, Math.max(y[3], 50) * 0.003];
    for (let i = 0; i < NC; i++) sd.push(0.03, 0.008, 0.008);
    return sd;
  }

  // ---------- synthetic field plant ("truth") ----------
  const TRUTH_PAR = { eps: 0.00011, kU: 0, Hmax: 6.5, dpReq: 1.0, zetaJ: 1.0 };

  function ambientAt(h, base) { return base + 4 * Math.cos(2 * Math.PI * (h - 15) / 24); }
  function dhwProfile(h) {
    const g = (x, mu0, s) => Math.exp(-((x - mu0) * (x - mu0)) / (2 * s * s));
    const hh = ((h % 24) + 24) % 24;
    return 0.35 + 1.25 * g(hh, 7.5, 1.3) + 1.45 * g(hh, 20.5, 1.8) + 0.4 * g(hh, 13, 2.5);
  }

  function makePlant(seed, opts) {
    opts = opts || {};
    const rng = mulberry32(seed);
    const P = {
      rng, step: 0, dt: 5 / 60, hour: opts.hour === undefined ? 14 : opts.hour,
      Tbase: opts.Tbase === undefined ? -6 : opts.Tbase,
      Ts0set: 95, dpSet: 4, demandMult: 1,
      bld: new Array(NC).fill(0), trw: new Array(NC).fill(0),
      fault: emptyFault(), sensorFault: null, // {k, target (in sigma units), onsetStep, rampSteps}
      faultInfo: null,
      par: { ...TRUTH_PAR, kU: NOMINAL.kU * 1.05 }
    };
    return P;
  }

  function plantStep(P) {
    const rng = P.rng;
    P.step++; P.hour += P.dt;
    const Ta = ambientAt(P.hour, P.Tbase) + 0.3 * gauss(rng);
    const fH = Math.max(0, (20 - Ta) / (20 - T_DESIGN));
    const fD = dhwProfile(P.hour);
    const Qreq = [], Tr = [];
    for (let i = 0; i < NC; i++) {
      P.bld[i] = 0.97 * P.bld[i] + 0.006 * gauss(rng);
      P.trw[i] = 0.98 * P.trw[i] + 0.06 * gauss(rng);
      const c = CONS[i];
      Qreq.push(Math.max(1, (c.heat * fH + c.dhw * fD) * GCAL * P.demandMult * (1 + P.bld[i])));
      Tr.push(TR_DESIGN + P.trw[i]);
    }
    const Ts0 = P.Ts0set + 0.05 * gauss(rng);
    const st = solve({ Ts0, pR0: 3.45 + 0.01 * gauss(rng), Tr, Qreq, dpSet: P.dpSet }, P.par, P.fault);
    // measurements
    const y = stateToVec(st), sd = sensorNoise(y);
    const meas = y.map((v, k) => v + sd[k] * gauss(rng));
    if (P.sensorFault) {
      const f = P.sensorFault;
      const frac = Math.min(1, Math.max(0, (P.step - f.onsetStep) / f.rampSteps));
      meas[f.k] += frac * f.bias;
    }
    const inputs = {
      Ts0: Ts0 + 0.03 * gauss(rng),
      pS0: st.pS0 + 0.005 * gauss(rng), pR0: st.pR0 + 0.005 * gauss(rng),
      mCons: st.m.map(x => x * (1 + 0.003 * gauss(rng))),
      Tr: st.Tr.map(x => x + 0.03 * gauss(rng))
    };
    return { Ta, truth: st, meas, inputs, hour: P.hour, step: P.step };
  }

  // ---------- digital twin prediction ----------
  function twinPredict(inputs, flt) {
    const s = solve({ Ts0: inputs.Ts0, pR0: inputs.pR0, Tr: inputs.Tr, mCons: inputs.mCons, H: inputs.pS0 - inputs.pR0 }, NOMINAL, flt);
    return { s, y: stateToVec(s) };
  }

  // ---------- Isolation Forest ----------
  function cFactor(n) { if (n <= 1) return 0; if (n === 2) return 1; return 2 * (Math.log(n - 1) + 0.5772156649) - 2 * (n - 1) / n; }
  function IsolationForest(X, opts) {
    opts = opts || {};
    const nTrees = opts.nTrees || 150, psi = Math.min(opts.psi || 256, X.length), rng = mulberry32(opts.seed || 7);
    const maxDepth = Math.ceil(Math.log2(psi));
    const d = X[0].length;
    function build(idx, depth) {
      if (depth >= maxDepth || idx.length <= 1) return { n: idx.length };
      for (let tries = 0; tries < 8; tries++) {
        const q = Math.floor(rng() * d);
        let lo = Infinity, hi = -Infinity;
        for (const i of idx) { const v = X[i][q]; if (v < lo) lo = v; if (v > hi) hi = v; }
        if (hi - lo < 1e-12) continue;
        const p = lo + rng() * (hi - lo);
        const L = [], R = [];
        for (const i of idx) (X[i][q] < p ? L : R).push(i);
        return { q, p, l: build(L, depth + 1), r: build(R, depth + 1) };
      }
      return { n: idx.length };
    }
    const trees = [];
    for (let t = 0; t < nTrees; t++) {
      const idx = []; for (let k = 0; k < psi; k++) idx.push(Math.floor(rng() * X.length));
      trees.push(build(idx, 0));
    }
    const cn = cFactor(psi);
    function pathLen(x, node, depth) {
      while (node.n === undefined) { node = x[node.q] < node.p ? node.l : node.r; depth++; }
      return depth + cFactor(node.n);
    }
    return {
      score(x) { let s = 0; for (const t of trees) s += pathLen(x, t, 0); return Math.pow(2, -(s / trees.length) / cn); },
      nTrees, psi
    };
  }

  // ---------- detector: residuals -> z -> EWMA -> Isolation Forest + persistence ----------
  const EWMA_A = 0.25, PERSIST = 3, DIAG_WIN = 12;
  // compact feature vector for the forest: plant channels + group RMS + global max/RMS
  function features(e) {
    const g = (off) => { let s = 0; for (let i = 0; i < NC; i++) s += e[4 + 3 * i + off] * e[4 + 3 * i + off]; return Math.sqrt(s / NC); };
    let mx = 0, ss = 0; for (let j = 0; j < NS; j++) { mx = Math.max(mx, Math.abs(e[j])); ss += e[j] * e[j]; }
    return [e[0], e[1], e[2], e[3], g(0), g(1), g(2), mx, Math.sqrt(ss / NS)];
  }
  function makeDetector(seed) {
    // train on simulated normal operation (7 days, 5-min steps)
    const P = makePlant(seed || 101, { hour: 0 });
    const R = [];
    const N = 2016;
    for (let k = 0; k < N; k++) {
      // vary operating conditions during training
      if (k % 288 === 0) P.Tbase = -12 + 12 * P.rng();
      const o = plantStep(P);
      const tw = twinPredict(o.inputs);
      R.push(o.meas.map((v, j) => v - tw.y[j]));
    }
    const mean = new Array(NS).fill(0), sd = new Array(NS).fill(0);
    R.forEach(r => r.forEach((v, j) => { mean[j] += v / N; }));
    R.forEach(r => r.forEach((v, j) => { sd[j] += (v - mean[j]) * (v - mean[j]) / (N - 1); }));
    for (let j = 0; j < NS; j++) sd[j] = Math.sqrt(sd[j]) || 1e-6;
    const Z = R.map(r => r.map((v, j) => (v - mean[j]) / sd[j]));
    const E = []; let e = new Array(NS).fill(0);
    Z.forEach((z, k) => { e = e.map((v, j) => (1 - EWMA_A) * v + EWMA_A * z[j]); if (k > 20) E.push(features(e)); });
    const forest = IsolationForest(E, { nTrees: 150, psi: 256, seed: 11 });
    const quant = (arr, q) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.floor(q * (a.length - 1))]; };
    // ensemble: Isolation Forest score + statistical residual tests (max |z|, RMS z)
    const thrIF = quant(E.map(x => forest.score(x)), 0.998) + 0.015;
    const thrMax = quant(E.map(x => x[7]), 0.999) * 1.15;
    const thrRms = quant(E.map(x => x[8]), 0.999) * 1.15;
    const det = { mean, sd, forest, thrIF, thrMax, thrRms, threshold: 1, trainN: N };
    const idx = E.map(x => anomalyIndex(det, x)).sort((a, b) => a - b);
    det.trainIndex = idx; det.scoreP50 = idx[Math.floor(idx.length / 2)];
    return det;
  }

  function anomalyIndex(det, f) {
    return Math.max(det.forest.score(f) / det.thrIF, f[7] / det.thrMax, f[8] / det.thrRms);
  }
  function makeMonitor(det) {
    return { det, ewma: new Array(NS).fill(0), above: 0, below: 0, alarm: false, zHist: [], n: 0 };
  }
  function monitorStep(M, obs) {
    const tw = twinPredict(obs.inputs);
    const z = obs.meas.map((v, j) => (v - tw.y[j] - M.det.mean[j]) / M.det.sd[j]);
    M.ewma = M.ewma.map((v, j) => (1 - EWMA_A) * v + EWMA_A * z[j]);
    M.zHist.push(z); if (M.zHist.length > 24) M.zHist.shift();
    M.n++;
    const score = M.n > 6 ? anomalyIndex(M.det, features(M.ewma)) : M.det.scoreP50;
    const over = score > M.det.threshold;
    let raised = false, cleared = false;
    if (over) { M.above++; M.below = 0; } else { M.below++; M.above = 0; }
    if (!M.alarm && M.above >= PERSIST) { M.alarm = true; raised = true; }
    if (M.alarm && M.below >= 12) { M.alarm = false; cleared = true; }
    return { z, ewma: M.ewma.slice(), score, over, raised, cleared, alarm: M.alarm, twin: tw.s, twinY: tw.y };
  }

  // ---------- physics-based diagnosis ----------
  const FAULT_TYPES = {
    leak: { label: 'Leak', lo: Math.log(0.003), hi: Math.log(2.0) },
    block: { label: 'Partial blockage', lo: Math.log(0.5), hi: Math.log(3000) },
    insul: { label: 'Insulation damage', lo: Math.log(0.3), hi: Math.log(150) }
  };
  function applyCandidate(type, p, sev) {
    const f = emptyFault();
    if (type === 'leak') { f.leakPipe = p; f.leak = sev; }
    if (type === 'block') f.zeta[p] = sev;
    if (type === 'insul') f.uMul[p] = 1 + sev;
    return f;
  }
  function meanInputs(list) {
    const n = list.length, a = list[0];
    const r = { Ts0: 0, pS0: 0, pR0: 0, mCons: new Array(NC).fill(0), Tr: new Array(NC).fill(0) };
    list.forEach(x => { r.Ts0 += x.Ts0 / n; r.pS0 += x.pS0 / n; r.pR0 += x.pR0 / n; for (let i = 0; i < NC; i++) { r.mCons[i] += x.mCons[i] / n; r.Tr[i] += x.Tr[i] / n; } });
    return r;
  }
  /* diagnose(det, zWindow, inputsWindow) -> ranked candidates with probability and severity */
  function diagnose(det, zWin, inWin) {
    const n = zWin.length;
    const rbar = new Array(NS).fill(0);
    zWin.forEach(z => z.forEach((v, j) => { rbar[j] += v / n; }));
    const inp = meanInputs(inWin);
    const y0 = twinPredict(inp).y;
    const cands = [];
    function sse(type, p, logS) {
      const y = twinPredict(inp, applyCandidate(type, p, Math.exp(logS))).y;
      let s = 0; for (let j = 0; j < NS; j++) { const d = rbar[j] - (y[j] - y0[j]) / det.sd[j]; s += d * d; }
      return s;
    }
    for (const type of Object.keys(FAULT_TYPES)) {
      const T = FAULT_TYPES[type];
      for (let p = 0; p < NP; p++) {
        // coarse grid then golden-section refinement
        let best = T.lo, bestV = Infinity;
        const G = 14;
        for (let g = 0; g <= G; g++) { const x = T.lo + (T.hi - T.lo) * g / G; const v = sse(type, p, x); if (v < bestV) { bestV = v; best = x; } }
        let a = Math.max(T.lo, best - (T.hi - T.lo) / G), b = Math.min(T.hi, best + (T.hi - T.lo) / G);
        const gr = 0.6180339887;
        let c = b - gr * (b - a), d = a + gr * (b - a), fc = sse(type, p, c), fd = sse(type, p, d);
        for (let it = 0; it < 14; it++) {
          if (fc < fd) { b = d; d = c; fd = fc; c = b - gr * (b - a); fc = sse(type, p, c); }
          else { a = c; c = d; fc = fd; d = a + gr * (b - a); fd = sse(type, p, d); }
        }
        const x = fc < fd ? c : d, v = Math.min(fc, fd, bestV);
        cands.push({ type, loc: p, sev: Math.exp(v === bestV ? best : x), sse: v });
      }
    }
    // single-sensor bias: closed form
    let tot = 0; for (let j = 0; j < NS; j++) tot += rbar[j] * rbar[j];
    for (let k = 0; k < NS; k++) cands.push({ type: 'sensor', loc: k, sev: rbar[k] * det.sd[k], sse: tot - rbar[k] * rbar[k] });
    // probabilities (chi-square likelihood with tempering)
    const minS = Math.min.apply(null, cands.map(c => c.sse));
    const tau = Math.max(1, n * minS / NS);
    cands.forEach(c => { c.logL = -0.5 * n * (c.sse - minS) / tau; });
    let Z = 0; cands.forEach(c => { c.p = Math.exp(c.logL); Z += c.p; });
    cands.forEach(c => { c.p /= Z; });
    cands.sort((a, b) => b.p - a.p);
    return { cands, rbar, inp, explained: tot > 0 ? 1 - cands[0].sse / tot : 0 };
  }

  // consequence forecast for a diagnosed fault (pump control active, current demand)
  function forecast(cand, inp, dpSet, mult) {
    const Qreq = inp.mCons.map((m, i) => m * CP * Math.max(95 - 0.3 - inp.Tr[i], 1));
    const base = solve({ Ts0: inp.Ts0, pR0: inp.pR0, Tr: inp.Tr, Qreq, dpSet }, NOMINAL);
    const f = cand.type === 'sensor' ? emptyFault() : applyCandidate(cand.type, cand.loc, cand.sev * (mult || 1));
    const s = solve({ Ts0: inp.Ts0, pR0: inp.pR0, Tr: inp.Tr, Qreq, dpSet }, NOMINAL, f);
    return { base, s, extraHeat: s.Qp - base.Qp, waterLh: s.leak / rho(inp.Ts0) * 1000 * 3600, dH: s.H - base.H };
  }

  // ---------- benchmark ----------
  function randomFault(rng, type) {
    if (type === 'leak') return { type, loc: Math.floor(rng() * NP), sev: 0.05 + 0.35 * rng() };
    if (type === 'block') return { type, loc: Math.floor(rng() * NP), sev: Math.exp(Math.log(20) + (Math.log(200) - Math.log(20)) * rng()) };
    if (type === 'insul') return { type, loc: Math.floor(rng() * NP), sev: 10 + 30 * rng() };
    if (type === 'sensor') { const k = Math.floor(rng() * NS); return { type, loc: k, sev: 6 + 9 * rng() }; }
    return null;
  }
  function injectFault(P, F, det) {
    P.fault = emptyFault(); P.sensorFault = null;
    if (!F) return;
    if (F.type === 'leak') { P.fault.leakPipe = F.loc; P.fault.leak = F.sev; }
    if (F.type === 'block') P.fault.zeta[F.loc] = F.sev;
    if (F.type === 'insul') P.fault.uMul[F.loc] = 1 + F.sev;
    if (F.type === 'sensor') P.sensorFault = { k: F.loc, bias: F.sev * det.sd[F.loc] * (F.sign || 1), onsetStep: P.step, rampSteps: 12 };
  }

  function runEpisode(det, seed, F) {
    const P = makePlant(seed, { hour: 0 });
    const rng = P.rng;
    P.hour = 24 * rng(); P.Tbase = -12 + 12 * rng();
    const M = makeMonitor(det);
    const onset = 18, len = 96;
    let detStep = -1, falseAlarm = false, diag = null;
    const inHist = [];
    if (F && F.type === 'sensor') F.sign = rng() < 0.5 ? -1 : 1;
    for (let k = 0; k < len; k++) {
      if (k === onset && F) injectFault(P, F, det);
      const o = plantStep(P);
      const r = monitorStep(M, o);
      inHist.push(o.inputs); if (inHist.length > 24) inHist.shift();
      if (r.raised) {
        if (k < onset || !F) { falseAlarm = true; if (!F) break; }
        else if (detStep < 0) detStep = k;
      }
      if (detStep >= 0 && k === detStep + DIAG_WIN) {
        diag = diagnose(det, M.zHist.slice(-DIAG_WIN), inHist.slice(-DIAG_WIN));
        break;
      }
    }
    return { F, detStep, delay: detStep >= 0 ? detStep - onset + 1 : null, falseAlarm, diag };
  }

  const api = {
    CONS, PIPES, SENSORS, NS, NP, NC, NOMINAL, PAPER, DP_LIMIT, GCAL, CP, TG, N_INPUT_SENSORS, FAULT_TYPES,
    solve, designLoads, baseInp, runScenario, rho,
    makePlant, plantStep, twinPredict, makeDetector, makeMonitor, monitorStep, diagnose, forecast,
    randomFault, injectFault, runEpisode, emptyFault, mulberry32, stateToVec, consPath, downCons, ancestors
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.HeatTwin = api;
})(typeof window !== 'undefined' ? window : globalThis);

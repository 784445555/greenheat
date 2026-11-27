# GreenHeat: AI digital twin for district heating

**Live demo:** https://784445555.github.io/greenheat/

GreenHeat finds leaks, blockages, insulation damage and faulty sensors in a district heating network. A fast physics twin checks every sensor against physics every 5 minutes. An AI detector flags anomalies and ranks their likely causes, and the operator gets a concrete action.

Built for the **SDG Impact Hackathon 2026** (KBTU, Almaty), track *Smart and Sustainable Cities*.

---

## The problem

In Kazakhstan, heat-supply equipment is 61% worn on average, 27.4% of heat networks need replacement, and up to 20% of generated heat can be lost in distribution. Most networks are still monitored by hand. SCADA alarms fire only when a value crosses a fixed limit, so a small leak or a half-closed valve can go unnoticed for weeks.

## How it works

```
SCADA / OPC UA tags ──► Physics twin ──► Residuals ──► Anomaly detection ──► Diagnosis ──► Operator advisory
   (every 5 min)        (< 1 ms/run)     (19 sensors)   (Isolation Forest)    (46 hypotheses)  (consequences + action)
```

1. **Physics twin.** A reduced-order thermohydraulic model of the section: Darcy–Weisbach hydraulics, exponential heat loss per pipe, and a pump controlling Δp at the critical consumer. It runs from boundary measurements (plant temperature and pressures, building heat-meter flows).
2. **Residuals.** For 19 sensors, measured minus predicted, normalised by the spread seen in normal operation, then EWMA-smoothed.
3. **Detection.** An Isolation Forest trained only on normal operation (no fault labels needed), combined with max-|z| and RMS residual tests. An alarm needs 3 consecutive scans.
4. **Diagnosis.** The twin tests 46 hypotheses: a leak, blockage or insulation damage on each of 9 pipes, or a drift in each of 19 sensors. It estimates the size of each fault and ranks the hypotheses.
5. **Advisory.** The twin re-runs with the diagnosed fault, now and at double severity. It reports Δp compliance, heat deficit, extra heat, water loss and CO₂, plus a recommended action.

## Validation against the published Fluidit Heat model

Same inputs as Seitbekova et al. (2026), Tables 5–8. One parameter (the insulation factor) is fitted to the baseline heat loss; all other values are predicted.

| Indicator | Fluidit Heat | GreenHeat | Deviation |
|---|---:|---:|---:|
| Plant flow, baseline, L/s | 12.288 | 12.279 | −0.07% |
| Plant flow at 90 °C, L/s | 13.664 | 13.655 | −0.07% |
| Plant flow at 120% demand, L/s | 14.737 | 14.729 | −0.05% |
| Max. consumer Δp, bar | 4.402 | 4.409 | +0.16% |
| Max. supply velocity, m/s | 1.192 | 1.178 | −1.2% |
| Max. unit pressure loss, bar/km | 1.338 | 1.447 | +8.1% (worst) |

One network calculation takes under 1 ms in a browser, against 23.5 s for the Fluidit SIL cycle.

## AI benchmark (250 simulated episodes)

| Fault | Detected | Mean time to detect | Top-1 type | Top-3 location |
|---|---:|---:|---:|---:|
| Leak (0.05–0.42 L/s) | 100% | 16 min | 100% | 88% |
| Partial blockage (ζ 20–200) | 94% | 24 min | 47% | 100% |
| Insulation damage (×11–41) | 100% | 15 min | 60% | 100% |
| Sensor drift (6–15 σ) | 100% | 33 min | 96% | 100% |
| No fault | 1 false alarm in 706 h | | | |

The benchmark runs in the browser, so the **AI benchmark** tab reproduces these numbers.

## Limitations

- In this demo, the "field" data is **synthetic**: a simulated plant with deliberate model mismatch (pipe roughness 0.11 mm instead of 0.10 mm, insulation +5%) and sensor noise. The network topology, loads and boundary conditions come from published SCADA-derived values.
- The model is reduced: 9 pipes and 5 consumers, against 18 pipes and 8 connections in Fluidit.
- A blockage or insulation fault on a single-building branch can look like a drift of that building's sensor. The system shows both hypotheses and asks for a portable-gauge check.
- The system is **advisory only**: it never sends setpoints to pumps or valves.

**Next step:** a read-only shadow test on one heating season of archived SCADA data.

## Run locally

No build and no dependencies. Download the repository and open `index.html` in a browser, or serve the folder:

```
python -m http.server 8000
```

| File | Purpose |
|---|---|
| `core.js` | physics twin, synthetic plant, Isolation Forest, diagnosis, benchmark |
| `app.js` | dashboard UI |
| `index.html` | page and styles |

## Research base

This project builds on:

> Seitbekova, A.; Utepbergenov, I.; Abzhanova, L.; Julayeva, Z.; Skliarova, I.; Orunbekov, M. *Development and Software-in-the-Loop Validation of a Digital Twin Architecture for District Heating Networks.* Applied Sciences **2026**, 16, 10206. https://doi.org/10.3390/app162010206

That paper built and validated the SIL testbed (Siemens S7-1500 virtual PLC, WinCC, OPC UA, Python, Fluidit Heat) for section TK-2-C3-1 of the Almaty network. It lists AI anomaly detection as future work. GreenHeat implements that AI layer.

## SDGs

6 Clean water · 7 Affordable and clean energy · 9 Industry, innovation and infrastructure · 11 Sustainable cities · 13 Climate action

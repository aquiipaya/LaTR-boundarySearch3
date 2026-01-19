import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import './index.css';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
} from 'recharts';
import { SimulationEngine } from './simulationEngine';
import { CompareStats, SweepResult, SweepStatus, SweepPoint, UserConfig, Mode } from './types';

type RunResult = {
  inflowRate: number;
  consumptionRate: number;
  seed: number;
  L: number;
  survived: boolean;
};

type CellSummary = {
  inflowRate: number;
  consumptionRate: number;
  n: number;
  surviveRate: number;
  medianL: number;
};

type FineRow = {
  delta: number;
  I: number;
  C: number;
  surviveRate: number;
  medianL: number;
  n: number;
};

function median(values: number[]) {
  if (values.length === 0) return 0;
  const a = [...values].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 === 1 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

function linspace(min: number, max: number, n: number) {
  if (n <= 1) return [min];
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    out.push(min + t * (max - min));
  }
  return out;
}

/** いつでもCSVを吐ける（画面表示不要） */
function downloadCSV(filename: string, rows: Record<string, any>[]) {
  if (!rows || rows.length === 0) return;

  const headers = Object.keys(rows[0]);
  const csv =
    headers.join(",") +
    "\n" +
    rows
      .map((r) => headers.map((h) => JSON.stringify(r[h] ?? "")).join(","))
      .join("\n");

  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function nowStamp() {
  // ファイル名に使える安全な形式
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(
    d.getSeconds()
  )}`;
}

function summarizeRuns(runs: RunResult[]): CellSummary {
  const n = runs.length;
  const surviveRate = n === 0 ? 0 : runs.filter((r) => r.survived).length / n;
  const med = median(runs.map((r) => r.L));
  return {
    inflowRate: runs[0]?.inflowRate ?? 0,
    consumptionRate: runs[0]?.consumptionRate ?? 0,
    n,
    surviveRate,
    medianL: med,
  };
}

function runOne(config: UserConfig, mode: Mode, Tmax: number): { L: number; survived: boolean } {
  const eng = new SimulationEngine(config);
  const master = eng.generateMasterState(config);
  eng.importState(master, mode);

  for (let t = 0; t < Tmax; t++) {
    eng.update({ ...config, mode });
    if (eng.agents.length === 0) return { L: t, survived: false };
  }
  return { L: Tmax, survived: true };
}

async function scanGrid(params: {
  base: Omit<UserConfig, "inflowRate" | "consumptionRate" | "seed">;
  inflowValues: number[];
  consumptionValues: number[];
  seeds: number[];
  mode: Mode;
  Tmax: number;
  yieldEvery?: number;
  onProgress?: (done: number, total: number) => void;
  shouldStop?: () => boolean;
}): Promise<{ cellSummaries: CellSummary[]; raw: RunResult[] }> {
  const { base, inflowValues, consumptionValues, seeds, mode, Tmax, yieldEvery = 40, onProgress, shouldStop } = params;

  const raw: RunResult[] = [];
  const total = inflowValues.length * consumptionValues.length * seeds.length;
  let done = 0;

  for (const inflowRate of inflowValues) {
    for (const consumptionRate of consumptionValues) {
      for (const seed of seeds) {
        if (shouldStop?.()) return { cellSummaries: [], raw: [] };

        const cfg: UserConfig = { ...base, inflowRate, consumptionRate, seed };
        const { L, survived } = runOne(cfg, mode, Tmax);
        raw.push({ inflowRate, consumptionRate, seed, L, survived });

        done++;
        onProgress?.(done, total);
        if (done % yieldEvery === 0) await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  const cellSummaries: CellSummary[] = [];
  for (const inflowRate of inflowValues) {
    for (const consumptionRate of consumptionValues) {
      const cell = raw.filter((r) => r.inflowRate === inflowRate && r.consumptionRate === consumptionRate);
      if (cell.length > 0) cellSummaries.push(summarizeRuns(cell));
    }
  }

  return { cellSummaries, raw };
}

function pickBoundaryCandidates(cellSummaries: CellSummary[], target = 0.5, pickCount = 10) {
  return [...cellSummaries]
    .map((c) => ({ c, score: Math.abs(c.surviveRate - target) }))
    .sort((a, b) => a.score - b.score)
    .slice(0, pickCount)
    .map((x) => x.c);
}

function estimateLocalNormal(cellSummaries: CellSummary[], I0: number, C0: number, inflowStep: number, consStep: number) {
  const find = (I: number, C: number) => cellSummaries.find((c) => c.inflowRate === I && c.consumptionRate === C);

  const cxp = find(I0 + inflowStep, C0);
  const cxm = find(I0 - inflowStep, C0);
  const cyp = find(I0, C0 + consStep);
  const cym = find(I0, C0 - consStep);

  const dS_dI =
    cxp && cxm ? (cxp.surviveRate - cxm.surviveRate) / (2 * inflowStep) : cxp ? (cxp.surviveRate - 0.5) / inflowStep : 0;
  const dS_dC =
    cyp && cym ? (cyp.surviveRate - cym.surviveRate) / (2 * consStep) : cyp ? (cyp.surviveRate - 0.5) / consStep : 0;

  let nx = dS_dI;
  let ny = dS_dC;
  const norm = Math.hypot(nx, ny) || 1;
  nx /= norm;
  ny /= norm;
  return { nx, ny };
}

async function orthogonalSweep(params: {
  base: Omit<UserConfig, "inflowRate" | "consumptionRate" | "seed">;
  boundaryPoint: { inflowRate: number; consumptionRate: number };
  normal: { nx: number; ny: number };
  deltas: number[];
  stepScale: { inflowStep: number; consStep: number };
  seeds: number[];
  mode: Mode;
  Tmax: number;
  bounds: { inflowMin: number; inflowMax: number; consMin: number; consMax: number };
  yieldEvery?: number;
  onProgress?: (done: number, total: number) => void;
  shouldStop?: () => boolean;
}): Promise<{ rows: FineRow[]; raw: RunResult[] }> {
  const { base, boundaryPoint, normal, deltas, stepScale, seeds, mode, Tmax, bounds, yieldEvery = 40, onProgress, shouldStop } = params;

  const raw: RunResult[] = [];
  const rows: FineRow[] = [];

  const total = deltas.length * seeds.length;
  let done = 0;

  for (const delta of deltas) {
    if (shouldStop?.()) return { rows: [], raw: [] };

    const I = boundaryPoint.inflowRate + delta * normal.nx * stepScale.inflowStep;
    const C = boundaryPoint.consumptionRate + delta * normal.ny * stepScale.consStep;
    const Icl = clamp(I, bounds.inflowMin, bounds.inflowMax);
    const Ccl = clamp(C, bounds.consMin, bounds.consMax);

    const local: RunResult[] = [];
    for (const seed of seeds) {
      if (shouldStop?.()) return { rows: [], raw: [] };

      const cfg: UserConfig = { ...base, inflowRate: Icl, consumptionRate: Ccl, seed };
      const { L, survived } = runOne(cfg, mode, Tmax);

      const rr: RunResult = { inflowRate: Icl, consumptionRate: Ccl, seed, L, survived };
      raw.push(rr);
      local.push(rr);

      done++;
      onProgress?.(done, total);
      if (done % yieldEvery === 0) await new Promise((r) => setTimeout(r, 0));
    }

    const sum = summarizeRuns(local);
    rows.push({ delta, I: Icl, C: Ccl, surviveRate: sum.surviveRate, medianL: sum.medianL, n: sum.n });
  }

  return { rows, raw };
}

export default function App() {
  const stopFlagRef = useRef(false);
  const runningRef = useRef(false);

  // Base config
  const [gridSize, setGridSize] = useState(64);
  const [diffusionSpeed, setDiffusionSpeed] = useState(0.25);
  const [diffusionCap, setDiffusionCap] = useState(1.0);
  const [initialAgents, setInitialAgents] = useState(200);
  const [initialSpread, setInitialSpread] = useState(10);
  const [mode, setMode] = useState<Mode>("life");

  // Coarse scan params
  const [inflowMin, setInflowMin] = useState(0.2);
  const [inflowMax, setInflowMax] = useState(2.0);
  const [consMin, setConsMin] = useState(0.2);
  const [consMax, setConsMax] = useState(2.0);
  const [gridN, setGridN] = useState(15);
  const [TmaxCoarse, setTmaxCoarse] = useState(2000);
  const [seedsCoarse, setSeedsCoarse] = useState(30);
  const [boundaryPickCount, setBoundaryPickCount] = useState(8);

  // Fine sweep params
  const [deltaK, setDeltaK] = useState(8);
  const [deltaStepScale, setDeltaStepScale] = useState(1.0);
  const [TmaxFine, setTmaxFine] = useState(8000);
  const [seedsFine, setSeedsFine] = useState(200);

  // UI state
  const [progress, setProgress] = useState("idle");
  const [cellSummaries, setCellSummaries] = useState<CellSummary[] | null>(null);
  const [boundaryCandidates, setBoundaryCandidates] = useState<CellSummary[] | null>(null);
  const [selectedBoundaryIndex, setSelectedBoundaryIndex] = useState(0);
  const [fineRows, setFineRows] = useState<FineRow[] | null>(null);

  const baseConfig: Omit<UserConfig, "inflowRate" | "consumptionRate" | "seed"> = useMemo(
    () => ({
      gridSize,
      diffusionSpeed,
      diffusionCap,
      initialAgents,
      initialSpread,
      inflowRate: 0,
      consumptionRate: 0,
      seed: 0,
    }),
    [gridSize, diffusionSpeed, diffusionCap, initialAgents, initialSpread]
  );

  const inflowValues = useMemo(() => linspace(inflowMin, inflowMax, gridN), [inflowMin, inflowMax, gridN]);
  const consumptionValues = useMemo(() => linspace(consMin, consMax, gridN), [consMin, consMax, gridN]);

  const seedsListCoarse = useMemo(() => Array.from({ length: seedsCoarse }, (_, i) => i + 1), [seedsCoarse]);
  const seedsListFine = useMemo(() => Array.from({ length: seedsFine }, (_, i) => 1000 + i + 1), [seedsFine]);

  const deltas = useMemo(() => Array.from({ length: 2 * deltaK + 1 }, (_, i) => i - deltaK), [deltaK]);

  function stopNow() {
    stopFlagRef.current = true;
    setProgress("stopping...");
  }

  async function doCoarseScan() {
    if (runningRef.current) return;
    runningRef.current = true;
    stopFlagRef.current = false;

    setFineRows(null);
    setCellSummaries(null);
    setBoundaryCandidates(null);

    try {
      setProgress("coarse scanning...");
      const { cellSummaries, raw } = await scanGrid({
        base: baseConfig,
        inflowValues,
        consumptionValues,
        seeds: seedsListCoarse,
        mode,
        Tmax: TmaxCoarse,
        yieldEvery: 30,
        onProgress: (d, t) => setProgress(`coarse scanning... ${d}/${t}`),
        shouldStop: () => stopFlagRef.current,
      });

      if (stopFlagRef.current) {
        setProgress("stopped.");
        return;
      }

      setCellSummaries(cellSummaries);
      const b = pickBoundaryCandidates(cellSummaries, 0.5, boundaryPickCount);
      setBoundaryCandidates(b);
      setSelectedBoundaryIndex(0);

      // ▼ coarse raw を自動保存（不要なら消してOK）
      const stamp = nowStamp();
      (window as any).__LATR_LAST_COARSE_RAW = raw;
      downloadCSV(`latr_coarse_raw_${stamp}.csv`, raw);

      setProgress(`coarse done. boundary candidates: ${b.length} | coarse raw saved`);
    } catch (e: any) {
      console.error(e);
      setProgress(`error: ${String(e?.message ?? e)}`);
    } finally {
      runningRef.current = false;
    }
  }

  async function doFineSweep() {
    if (runningRef.current) return;
    if (!cellSummaries || !boundaryCandidates || boundaryCandidates.length === 0) {
      setProgress("run coarse scan first.");
      return;
    }

    runningRef.current = true;
    stopFlagRef.current = false;
    setFineRows(null);

    try {
      setProgress("fine sweeping...");
      const bp = boundaryCandidates[selectedBoundaryIndex] ?? boundaryCandidates[0];

      const inflowStep = (inflowMax - inflowMin) / Math.max(1, gridN - 1);
      const consStep = (consMax - consMin) / Math.max(1, gridN - 1);
      const normal = estimateLocalNormal(cellSummaries, bp.inflowRate, bp.consumptionRate, inflowStep, consStep);

      const { rows, raw } = await orthogonalSweep({
        base: baseConfig,
        boundaryPoint: { inflowRate: bp.inflowRate, consumptionRate: bp.consumptionRate },
        normal,
        deltas,
        stepScale: { inflowStep: inflowStep * deltaStepScale, consStep: consStep * deltaStepScale },
        seeds: seedsListFine,
        mode,
        Tmax: TmaxFine,
        bounds: { inflowMin, inflowMax, consMin, consMax },
        yieldEvery: 30,
        onProgress: (d, t) => setProgress(`fine sweeping... ${d}/${t}`),
        shouldStop: () => stopFlagRef.current,
      });

      if (stopFlagRef.current) {
        setProgress("stopped.");
        return;
      }

      setFineRows(rows);

      // ▼ 画面が出なくても救出できるように退避
      (window as any).__LATR_LAST_FINE_ROWS = rows;
      (window as any).__LATR_LAST_FINE_RAW = raw;

      // ▼ CSVを自動保存（表示不要）
      const stamp = nowStamp();
      downloadCSV(`latr_fine_summary_${stamp}.csv`, rows);
      downloadCSV(`latr_fine_raw_${stamp}.csv`, raw);

      const best = rows.reduce((a, b) => (b.medianL > a.medianL ? b : a), rows[0]);
      setProgress(
        `fine done. peak @ delta=${best.delta} | medianL=${best.medianL.toFixed(0)} | surviveRate=${best.surviveRate.toFixed(
          2
        )} | fine csv saved`
      );
    } catch (e: any) {
      console.error(e);
      setProgress(`error: ${String(e?.message ?? e)}`);
    } finally {
      runningRef.current = false;
    }
  }

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", padding: 16, maxWidth: 1100, margin: "0 auto" }}>
      <h2>LaTR sweep（CSV自動保存版）</h2>

      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 10 }}>
        <button onClick={doCoarseScan} disabled={runningRef.current}>
          1) 粗スキャン（coarse raw をCSV保存）
        </button>
        <button onClick={doFineSweep} disabled={runningRef.current || !boundaryCandidates || boundaryCandidates.length === 0}>
          2) 境界直交 Δ走査（fine summary/raw をCSV保存）
        </button>
        <button onClick={stopNow} disabled={!runningRef.current}>
          Stop
        </button>
        <span style={{ marginLeft: 10, padding: "6px 10px", border: "1px solid #eee", borderRadius: 10 }}>{progress}</span>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <div style={{ border: "1px solid #ddd", borderRadius: 12, padding: 12 }}>
          <h3 style={{ marginTop: 0 }}>Base</h3>
          <label>
            mode{" "}
            <select value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
              <option value="life">life</option>
              <option value="random">random</option>
              <option value="off">off</option>
            </select>
          </label>

          <div style={{ marginTop: 10, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <label>
              gridSize <input type="number" value={gridSize} onChange={(e) => setGridSize(Number(e.target.value))} />
            </label>
            <label>
              initialAgents <input type="number" value={initialAgents} onChange={(e) => setInitialAgents(Number(e.target.value))} />
            </label>
            <label>
              initialSpread <input type="number" value={initialSpread} onChange={(e) => setInitialSpread(Number(e.target.value))} />
            </label>
            <label>
              diffusionSpeed{" "}
              <input type="number" step="0.01" value={diffusionSpeed} onChange={(e) => setDiffusionSpeed(Number(e.target.value))} />
            </label>
            <label>
              diffusionCap{" "}
              <input type="number" step="0.1" value={diffusionCap} onChange={(e) => setDiffusionCap(Number(e.target.value))} />
            </label>
          </div>
        </div>

        <div style={{ border: "1px solid #ddd", borderRadius: 12, padding: 12 }}>
          <h3 style={{ marginTop: 0 }}>Coarse</h3>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <label>
              inflowMin <input type="number" step="0.01" value={inflowMin} onChange={(e) => setInflowMin(Number(e.target.value))} />
            </label>
            <label>
              inflowMax <input type="number" step="0.01" value={inflowMax} onChange={(e) => setInflowMax(Number(e.target.value))} />
            </label>
            <label>
              consMin <input type="number" step="0.01" value={consMin} onChange={(e) => setConsMin(Number(e.target.value))} />
            </label>
            <label>
              consMax <input type="number" step="0.01" value={consMax} onChange={(e) => setConsMax(Number(e.target.value))} />
            </label>
          </div>

          <div style={{ marginTop: 8, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <label>
              gridN <input type="number" value={gridN} onChange={(e) => setGridN(Number(e.target.value))} />
            </label>
            <label>
              TmaxCoarse <input type="number" value={TmaxCoarse} onChange={(e) => setTmaxCoarse(Number(e.target.value))} />
            </label>
            <label>
              seedsCoarse <input type="number" value={seedsCoarse} onChange={(e) => setSeedsCoarse(Number(e.target.value))} />
            </label>
            <label>
              boundaryPickCount <input type="number" value={boundaryPickCount} onChange={(e) => setBoundaryPickCount(Number(e.target.value))} />
            </label>
          </div>
        </div>
      </div>

      <div style={{ marginTop: 12, border: "1px solid #ddd", borderRadius: 12, padding: 12 }}>
        <h3 style={{ marginTop: 0 }}>Boundary candidates</h3>
        {boundaryCandidates && boundaryCandidates.length > 0 ? (
          <label>
            selected{" "}
            <select value={selectedBoundaryIndex} onChange={(e) => setSelectedBoundaryIndex(Number(e.target.value))}>
              {boundaryCandidates.map((b, i) => (
                <option key={i} value={i}>
                  #{i} I={b.inflowRate.toFixed(4)} C={b.consumptionRate.toFixed(4)} survive={b.surviveRate.toFixed(2)} medL=
                  {b.medianL.toFixed(0)}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div style={{ color: "#666" }}>粗スキャン後に表示</div>
        )}
      </div>

      <div style={{ marginTop: 12, border: "1px solid #ddd", borderRadius: 12, padding: 12 }}>
        <h3 style={{ marginTop: 0 }}>Fine</h3>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 8, alignItems: "end" }}>
          <label>
            ΔK <input type="number" value={deltaK} onChange={(e) => setDeltaK(Number(e.target.value))} />
          </label>
          <label>
            deltaStepScale <input type="number" step="0.1" value={deltaStepScale} onChange={(e) => setDeltaStepScale(Number(e.target.value))} />
          </label>
          <label>
            TmaxFine <input type="number" value={TmaxFine} onChange={(e) => setTmaxFine(Number(e.target.value))} />
          </label>
          <label>
            seedsFine <input type="number" value={seedsFine} onChange={(e) => setSeedsFine(Number(e.target.value))} />
          </label>
        </div>

        {fineRows && (
          <div style={{ marginTop: 10 }}>
            <div style={{ color: "#555" }}>
              fineRows: <b>{fineRows.length}</b>（0でもCSVは保存されるが、0なら設定かStop/例外を疑う）
            </div>
            {fineRows.length > 0 && (
              <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 8 }}>
                <thead>
                  <tr>
                    {["delta", "I", "C", "surviveRate", "medianL", "n"].map((h) => (
                      <th key={h} style={{ textAlign: "left", borderBottom: "1px solid #eee", padding: "6px 8px" }}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {fineRows.map((r) => (
                    <tr key={r.delta}>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid #f4f4f4" }}>{r.delta}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid #f4f4f4" }}>{r.I.toFixed(5)}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid #f4f4f4" }}>{r.C.toFixed(5)}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid #f4f4f4" }}>{r.surviveRate.toFixed(2)}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid #f4f4f4" }}>{r.medianL.toFixed(0)}</td>
                      <td style={{ padding: "6px 8px", borderBottom: "1px solid #f4f4f4" }}>{r.n}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>

      <div style={{ marginTop: 14, color: "#444", lineHeight: 1.5 }}>
        <h3>明日の手順（最短）</h3>
        <ol>
          <li>この App.tsx に差し替える</li>
          <li>「1) 粗スキャン」→ 終わったら自動で <b>latr_coarse_raw_....csv</b> が落ちる</li>
          <li>「2) Δ走査」→ 終わったら自動で <b>latr_fine_summary_....csv</b> と <b>latr_fine_raw_....csv</b> が落ちる</li>
        </ol>
        <div style={{ color: "#666" }}>
          ※もし何も落ちない場合、ブラウザが「自動ダウンロードをブロック」している可能性が高いので、サイト設定でダウンロード許可にする。
        </div>
      </div>
    </div>
  );
}

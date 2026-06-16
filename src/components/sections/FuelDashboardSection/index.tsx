import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import type { FuelDashboardData, WeeklySnapshot, RegionalPrices } from '../../../utils/eia-client';
import { REGION_SHORT } from '../../../utils/eia-client';

// ─── Types & Constants ────────────────────────────────────────────────────────

const GRADE_META = {
    regular: { color: '#2563eb', bg: 'bg-blue-500', text: 'text-blue-700', label: 'Regular', icon: '🔵' },
    midgrade: { color: '#7c3aed', bg: 'bg-purple-500', text: 'text-purple-700', label: 'Midgrade', icon: '🟣' },
    premium: { color: '#d97706', bg: 'bg-amber-500', text: 'text-amber-700', label: 'Premium', icon: '🟡' },
    diesel: { color: '#16a34a', bg: 'bg-green-600', text: 'text-green-700', label: 'Diesel', icon: '🟢' }
} as const;

type GradeKey = keyof typeof GRADE_META;
const ALL_GRADES = Object.keys(GRADE_META) as GradeKey[];
const REGIONS = ['NUS', 'R10', 'R20', 'R30', 'R40', 'R50'] as const;
type RegionKey = (typeof REGIONS)[number];

// ─── Formatters ───────────────────────────────────────────────────────────────

const fmtP = (v: number) => `$${v.toFixed(3)}`;
const fmtC = (v: number) => `${v >= 0 ? '+' : ''}$${v.toFixed(3)}`;
const fmtDate = (p: string) =>
    new Date(`${p}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const fmtDateLong = (p: string) =>
    new Date(`${p}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
const fmtPct = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;

// ─── Chart geometry ───────────────────────────────────────────────────────────

const VW = 800, VH = 260;
const PAD = { top: 24, right: 28, bottom: 48, left: 62 };
const PW = VW - PAD.left - PAD.right;
const PH = VH - PAD.top - PAD.bottom;

function smoothPath(pts: [number, number][]): string {
    if (pts.length < 2) return '';
    let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
    for (let i = 1; i < pts.length; i++) {
        const mx = ((pts[i - 1][0] + pts[i][0]) / 2).toFixed(1);
        d += ` C ${mx} ${pts[i - 1][1].toFixed(1)} ${mx} ${pts[i][1].toFixed(1)} ${pts[i][0].toFixed(1)} ${pts[i][1].toFixed(1)}`;
    }
    return d;
}

function niceYTicks(min: number, max: number): number[] {
    const range = max - min || 0.2;
    const rawStep = range / 5;
    const step = Math.ceil(rawStep / 0.05) * 0.05;
    const start = Math.floor(min / step) * step;
    const ticks: number[] = [];
    for (let t = start; t <= max + step * 0.5; t = Math.round((t + step) * 1000) / 1000) {
        ticks.push(t);
        if (ticks.length > 8) break;
    }
    return ticks.filter((t) => t >= min - step * 0.2 && t <= max + step * 0.2);
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function Sparkline({ data, color }: { data: number[]; color: string }) {
    if (data.length < 2) return null;
    const mn = Math.min(...data);
    const mx = Math.max(...data);
    const rng = mx - mn || 0.01;
    const W = 72,
        H = 28;
    const pts: [number, number][] = data.map((v, i) => [
        (i / (data.length - 1)) * W,
        H - ((v - mn) / rng) * H * 0.82 - H * 0.06
    ]);
    return (
        <svg width={W} height={H} className="opacity-70 shrink-0">
            <path d={smoothPath(pts)} fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
        </svg>
    );
}

function TrendBadge({ change }: { change: number }) {
    if (Math.abs(change) < 0.002)
        return <span className="text-gray-400 text-sm font-medium">— Flat</span>;
    const up = change > 0;
    return (
        <span className={`text-sm font-semibold ${up ? 'text-red-500' : 'text-emerald-600'}`}>
            {up ? '▲' : '▼'} {fmtC(change)}
        </span>
    );
}

function KPICard({
    label,
    value,
    sub,
    change,
    spark,
    sparkColor,
    accent
}: {
    label: string;
    value: string;
    sub?: string;
    change?: number;
    spark?: number[];
    sparkColor?: string;
    accent: string;
}) {
    return (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-5 flex flex-col gap-1 hover:shadow-md transition-shadow">
            <p className="text-xs font-semibold text-gray-400 uppercase tracking-widest">{label}</p>
            <div className="flex items-end justify-between mt-1">
                <p className={`text-2xl font-bold ${accent}`}>{value}</p>
                {spark && sparkColor && <Sparkline data={spark} color={sparkColor} />}
            </div>
            {change !== undefined && (
                <div className="mt-0.5">
                    <TrendBadge change={change} />
                </div>
            )}
            {sub && <p className="text-xs text-gray-400 mt-0.5">{sub}</p>}
        </div>
    );
}

// ─── Line Chart ───────────────────────────────────────────────────────────────

function LineChart({
    history,
    activeGrades,
    onHoverChange
}: {
    history: WeeklySnapshot[];
    activeGrades: Record<GradeKey, boolean>;
    onHoverChange: (idx: number | null) => void;
}) {
    const svgRef = useRef<SVGSVGElement>(null);
    const [hoverIdx, setHoverIdx] = useState<number | null>(null);

    const visibleGrades = ALL_GRADES.filter((g) => activeGrades[g]);

    const { yMin, yMax, yTicks } = useMemo(() => {
        const vals = history.flatMap((s) => visibleGrades.map((g) => s[g]));
        if (!vals.length) return { yMin: 3, yMax: 4, yTicks: [3.0, 3.2, 3.4, 3.6, 3.8, 4.0] };
        const lo = Math.min(...vals);
        const hi = Math.max(...vals);
        const pad = Math.max((hi - lo) * 0.12, 0.08);
        const ticks = niceYTicks(lo - pad, hi + pad);
        return { yMin: ticks[0], yMax: ticks[ticks.length - 1], yTicks: ticks };
    }, [history, visibleGrades]);

    const xS = (i: number) => PAD.left + (i / Math.max(history.length - 1, 1)) * PW;
    const yS = (v: number) => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * PH;

    const pts = (g: GradeKey): [number, number][] => history.map((s, i) => [xS(i), yS(s[g])]);

    // Moving average (4-week) for trend overlay
    const maData: [number, number][] = useMemo(() => {
        if (history.length < 4) return [];
        return history
            .map((_, i): [number, number] | null => {
                if (i > history.length - 4) return null;
                const avg = history.slice(i, i + 4).reduce((s, x) => s + x.regular, 0) / 4;
                return [xS(i + 1.5), yS(avg)];
            })
            .filter(Boolean) as [number, number][];
    }, [history, yMin, yMax]);

    const handleMouseMove = useCallback(
        (e: React.MouseEvent<SVGRectElement>) => {
            if (!svgRef.current || !history.length) return;
            const rect = svgRef.current.getBoundingClientRect();
            const svgX = ((e.clientX - rect.left) / rect.width) * VW;
            const frac = Math.max(0, Math.min(1, (svgX - PAD.left) / PW));
            const idx = Math.round(frac * (history.length - 1));
            setHoverIdx(idx);
            onHoverChange(idx);
        },
        [history.length, onHoverChange]
    );

    const handleLeave = useCallback(() => {
        setHoverIdx(null);
        onHoverChange(null);
    }, [onHoverChange]);

    // X axis: show up to 8 evenly spaced labels
    const step = Math.max(1, Math.floor(history.length / 7));
    const xLabels = history.map((s, i) => ({ i, label: fmtDate(s.period) })).filter((_, i) => i % step === 0);

    return (
        <svg ref={svgRef} viewBox={`0 0 ${VW} ${VH}`} className="w-full h-auto select-none">
            <defs>
                {ALL_GRADES.map((g) => (
                    <linearGradient key={g} id={`fill-${g}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor={GRADE_META[g].color} stopOpacity="0.18" />
                        <stop offset="100%" stopColor={GRADE_META[g].color} stopOpacity="0" />
                    </linearGradient>
                ))}
                <linearGradient id="fill-ma" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#64748b" stopOpacity="0.08" />
                    <stop offset="100%" stopColor="#64748b" stopOpacity="0" />
                </linearGradient>
            </defs>

            {/* Horizontal grid lines + Y labels */}
            {yTicks.map((t) => (
                <g key={t}>
                    <line
                        x1={PAD.left}
                        y1={yS(t)}
                        x2={PAD.left + PW}
                        y2={yS(t)}
                        stroke="#e5e7eb"
                        strokeWidth="1"
                        strokeDasharray={t === yTicks[0] ? '0' : '4 3'}
                    />
                    <text x={PAD.left - 7} y={yS(t) + 4} textAnchor="end" fontSize="10" fill="#9ca3af">
                        ${t.toFixed(2)}
                    </text>
                </g>
            ))}

            {/* Bottom axis baseline */}
            <line x1={PAD.left} y1={PAD.top + PH} x2={PAD.left + PW} y2={PAD.top + PH} stroke="#e5e7eb" strokeWidth="1" />

            {/* X axis labels */}
            {xLabels.map(({ i, label }) => (
                <text key={i} x={xS(i)} y={VH - 6} textAnchor="middle" fontSize="10" fill="#9ca3af">
                    {label}
                </text>
            ))}

            {/* Area fills */}
            {visibleGrades.map((g) => {
                const p = pts(g);
                const open = smoothPath(p);
                const closed =
                    open +
                    ` L ${p[p.length - 1][0].toFixed(1)} ${(PAD.top + PH).toFixed(1)}` +
                    ` L ${p[0][0].toFixed(1)} ${(PAD.top + PH).toFixed(1)} Z`;
                return <path key={`a-${g}`} d={closed} fill={`url(#fill-${g})`} />;
            })}

            {/* 4-week MA overlay */}
            {activeGrades.regular && maData.length > 1 && (
                <path d={smoothPath(maData)} fill="none" stroke="#94a3b8" strokeWidth="1.5" strokeDasharray="5 3" opacity="0.7" />
            )}

            {/* Grade lines */}
            {visibleGrades.map((g) => (
                <path
                    key={`l-${g}`}
                    d={smoothPath(pts(g))}
                    fill="none"
                    stroke={GRADE_META[g].color}
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                />
            ))}

            {/* Hover crosshair */}
            {hoverIdx !== null && (
                <>
                    <line
                        x1={xS(hoverIdx)}
                        y1={PAD.top}
                        x2={xS(hoverIdx)}
                        y2={PAD.top + PH}
                        stroke="#94a3b8"
                        strokeWidth="1"
                        strokeDasharray="3 2"
                    />
                    {visibleGrades.map((g) => (
                        <circle
                            key={`dot-${g}`}
                            cx={xS(hoverIdx)}
                            cy={yS(history[hoverIdx][g])}
                            r="4.5"
                            fill={GRADE_META[g].color}
                            stroke="white"
                            strokeWidth="1.5"
                        />
                    ))}
                </>
            )}

            {/* Invisible hover capture rect */}
            <rect
                x={PAD.left}
                y={PAD.top}
                width={PW}
                height={PH}
                fill="transparent"
                style={{ cursor: 'crosshair' }}
                onMouseMove={handleMouseMove}
                onMouseLeave={handleLeave}
            />
        </svg>
    );
}

// ─── Regional Bar Chart ───────────────────────────────────────────────────────

function RegionalBars({ snap }: { snap: WeeklySnapshot }) {
    const nat = snap.regions.NUS;
    const sorted = (REGIONS as readonly RegionKey[])
        .map((r) => ({ r, price: snap.regions[r], delta: snap.regions[r] - nat }))
        .sort((a, b) => b.price - a.price);
    const maxPrice = Math.max(...sorted.map((x) => x.price));

    function barColor(delta: number): string {
        if (delta > 0.3) return '#ef4444';
        if (delta > 0.1) return '#f97316';
        if (delta < -0.1) return '#22c55e';
        if (delta < -0.04) return '#34d399';
        return '#3b82f6';
    }

    return (
        <div className="space-y-3">
            {sorted.map(({ r, price, delta }) => {
                const pct = (price / maxPrice) * 100;
                const isNat = r === 'NUS';
                return (
                    <div key={r} className="flex items-center gap-3">
                        <div className="w-24 shrink-0 text-right text-xs font-semibold text-gray-600">
                            {REGION_SHORT[r as keyof RegionalPrices]}
                        </div>
                        <div className="flex-1 relative h-7 bg-gray-100 rounded-full overflow-hidden">
                            <div
                                className="h-full rounded-full transition-all duration-700"
                                style={{ width: `${pct}%`, backgroundColor: barColor(delta), opacity: isNat ? 1 : 0.82 }}
                            />
                        </div>
                        <div className="w-28 shrink-0 flex items-baseline gap-1.5">
                            <span className="text-sm font-bold text-gray-800 font-mono">{fmtP(price)}</span>
                            {!isNat && (
                                <span
                                    className={`text-xs font-semibold ${delta >= 0 ? 'text-red-500' : 'text-emerald-600'}`}
                                >
                                    {fmtC(delta)}
                                </span>
                            )}
                            {isNat && <span className="text-xs text-gray-400">avg</span>}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

// ─── Fuel Type Cards ──────────────────────────────────────────────────────────

function FuelTypeCards({ cur, prev }: { cur: WeeklySnapshot; prev?: WeeklySnapshot }) {
    return (
        <div className="space-y-3">
            {ALL_GRADES.map((g) => {
                const m = GRADE_META[g];
                const spread = g !== 'regular' ? cur[g] - cur.regular : null;
                const wow = prev ? cur[g] - prev[g] : null;
                return (
                    <div key={g} className="flex items-center gap-4 p-3.5 rounded-xl bg-gray-50 hover:bg-gray-100 transition-colors">
                        <div
                            className={`w-10 h-10 rounded-xl ${m.bg} flex items-center justify-center text-lg shrink-0`}
                        >
                            {m.icon}
                        </div>
                        <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between">
                                <span className="font-semibold text-gray-800 text-sm">{m.label}</span>
                                <span className="text-xl font-bold text-gray-900 font-mono">{fmtP(cur[g])}</span>
                            </div>
                            <div className="flex items-center justify-between mt-0.5">
                                <span className="text-xs text-gray-400">
                                    {spread !== null ? `+${fmtP(spread)} vs regular` : 'Base grade'}
                                </span>
                                {wow !== null && Math.abs(wow) > 0.0005 && (
                                    <span
                                        className={`text-xs font-semibold ${wow > 0 ? 'text-red-500' : 'text-emerald-600'}`}
                                    >
                                        {fmtC(wow)} w/w
                                    </span>
                                )}
                            </div>
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

// ─── History Table ────────────────────────────────────────────────────────────

function HistoryTable({ history }: { history: WeeklySnapshot[] }) {
    const [expanded, setExpanded] = useState(false);
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
    const rows = expanded ? history : history.slice(0, 10);

    const toggleSort = () => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    const sorted = sortDir === 'asc' ? rows : [...rows].reverse();

    return (
        <div>
            <div className="overflow-x-auto rounded-xl border border-gray-100">
                <table className="w-full text-sm min-w-[540px]">
                    <thead>
                        <tr className="bg-gray-50 text-gray-500 text-xs font-semibold uppercase tracking-wider">
                            <th className="px-4 py-3 text-left">
                                <button
                                    onClick={toggleSort}
                                    className="flex items-center gap-1 hover:text-gray-700"
                                >
                                    Week Of {sortDir === 'asc' ? '↓' : '↑'}
                                </button>
                            </th>
                            <th className="px-4 py-3 text-right">Regular</th>
                            <th className="px-4 py-3 text-right">Midgrade</th>
                            <th className="px-4 py-3 text-right">Premium</th>
                            <th className="px-4 py-3 text-right">Diesel</th>
                            <th className="px-4 py-3 text-right">W/W Chg</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                        {sorted.map((s, i) => {
                            const isLatest = s.period === history[0].period;
                            const chg = s.weekOverWeekChange;
                            return (
                                <tr
                                    key={s.period}
                                    className={`transition-colors ${isLatest ? 'bg-blue-50/60' : 'hover:bg-gray-50'}`}
                                >
                                    <td className="px-4 py-2.5 font-medium text-gray-700 whitespace-nowrap">
                                        {fmtDateLong(s.period)}
                                        {isLatest && (
                                            <span className="ml-2 text-xs bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded-full">
                                                Latest
                                            </span>
                                        )}
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono text-gray-700">
                                        {fmtP(s.regular)}
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono text-gray-600">
                                        {fmtP(s.midgrade)}
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono text-gray-600">
                                        {fmtP(s.premium)}
                                    </td>
                                    <td className="px-4 py-2.5 text-right font-mono text-gray-600">
                                        {fmtP(s.diesel)}
                                    </td>
                                    <td
                                        className={`px-4 py-2.5 text-right font-mono font-semibold ${
                                            Math.abs(chg) < 0.001
                                                ? 'text-gray-400'
                                                : chg > 0
                                                  ? 'text-red-600'
                                                  : 'text-emerald-600'
                                        }`}
                                    >
                                        {fmtC(chg)}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            {history.length > 10 && (
                <button
                    onClick={() => setExpanded((e) => !e)}
                    className="mt-3 text-sm text-blue-600 hover:text-blue-800 font-semibold flex items-center gap-1"
                >
                    {expanded ? '▲ Show less' : `▼ Show all ${history.length} weeks`}
                </button>
            )}
        </div>
    );
}

// ─── Loading Skeleton ─────────────────────────────────────────────────────────

function Skeleton() {
    return (
        <div className="animate-pulse space-y-6 max-w-6xl mx-auto px-4 py-16">
            <div className="h-9 bg-gray-200 rounded-lg w-80" />
            <div className="h-4 bg-gray-100 rounded w-96" />
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {[...Array(4)].map((_, i) => (
                    <div key={i} className="h-28 bg-gray-200 rounded-2xl" />
                ))}
            </div>
            <div className="h-16 bg-gray-200 rounded-2xl" />
            <div className="h-72 bg-gray-200 rounded-2xl" />
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="h-56 bg-gray-200 rounded-2xl" />
                <div className="h-56 bg-gray-200 rounded-2xl" />
            </div>
        </div>
    );
}

// ─── Main Dashboard ───────────────────────────────────────────────────────────

export default function FuelDashboardSection(_props: Record<string, unknown>) {
    const [data, setData] = useState<FuelDashboardData | null>(null);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [timeframe, setTimeframe] = useState<12 | 26 | 52>(52);
    const [activeGrades, setActiveGrades] = useState<Record<GradeKey, boolean>>({
        regular: true,
        midgrade: false,
        premium: true,
        diesel: false
    });
    const [hoverIdx, setHoverIdx] = useState<number | null>(null);

    // Fetch data + auto-refresh every 5 min
    useEffect(() => {
        let cancelled = false;
        async function load() {
            setLoading(true);
            setFetchError(null);
            try {
                const res = await fetch('/api/fuel/prices');
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const json: FuelDashboardData = await res.json();
                if (!cancelled) setData(json);
            } catch (err: unknown) {
                if (!cancelled) setFetchError(err instanceof Error ? err.message : 'Unknown error');
            } finally {
                if (!cancelled) setLoading(false);
            }
        }
        load();
        const timer = setInterval(load, 5 * 60 * 1000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, []);

    const history = useMemo(() => (data?.history ?? []).slice(0, timeframe), [data, timeframe]);
    const cur = history[0];
    const prev = history[1];

    const stats = useMemo(() => {
        if (!data || data.history.length < 12) return null;
        const h = data.history;
        const avg4 = h.slice(0, 4).reduce((s, x) => s + x.regular, 0) / 4;
        const avg12 = h.slice(0, 12).reduce((s, x) => s + x.regular, 0) / 12;
        const yearAgo = h[Math.min(51, h.length - 1)];
        const high52 = Math.max(...h.map((x) => x.regular));
        const low52 = Math.min(...h.map((x) => x.regular));
        const trend: 'rising' | 'falling' | 'stable' =
            avg4 > avg12 + 0.005 ? 'rising' : avg4 < avg12 - 0.005 ? 'falling' : 'stable';
        return { avg4, avg12, yearAgo, high52, low52, trend };
    }, [data]);

    // Spark data: last 12 weeks oldest-first
    const spark = useMemo(
        () => (data?.history ?? []).slice(0, 12).map((x) => x.regular).reverse(),
        [data]
    );

    const toggleGrade = (g: GradeKey) => {
        setActiveGrades((prev) => {
            const next = { ...prev, [g]: !prev[g] };
            return Object.values(next).some(Boolean) ? next : prev;
        });
    };

    const hovered = hoverIdx !== null ? history[hoverIdx] : null;

    if (loading) return <Skeleton />;

    if (fetchError) {
        return (
            <div className="py-32 flex flex-col items-center justify-center gap-4 text-center px-4">
                <span className="text-5xl">⛽</span>
                <p className="text-red-600 font-semibold text-lg">Failed to load fuel data</p>
                <p className="text-gray-500 text-sm">{fetchError}</p>
                <button
                    onClick={() => window.location.reload()}
                    className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-semibold hover:bg-blue-700"
                >
                    Retry
                </button>
            </div>
        );
    }

    if (!cur) return null;

    return (
        <section className="bg-gray-50 min-h-screen py-12 px-4">
            <div className="max-w-6xl mx-auto space-y-6">

                {/* ── Header ─────────────────────────────────────────────── */}
                <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                    <div>
                        <div className="flex items-center gap-3">
                            <span className="text-3xl">⛽</span>
                            <h1 className="text-3xl font-bold text-gray-900 tracking-tight">
                                US Fuel Price Dashboard
                            </h1>
                        </div>
                        <p className="text-sm text-gray-500 mt-1.5 ml-1">
                            Weekly retail prices ·{' '}
                            <span
                                className={`font-semibold ${data?.source === 'eia' ? 'text-emerald-600' : 'text-amber-600'}`}
                            >
                                {data?.source === 'eia'
                                    ? 'Live · U.S. Energy Information Administration'
                                    : 'Demo data — set EIA_API_KEY env var for live EIA feed'}
                            </span>
                        </p>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-gray-400 pb-0.5">
                        <span className="w-2 h-2 rounded-full bg-emerald-400 inline-block animate-pulse" />
                        Updated {data?.updatedAt ? new Date(data.updatedAt).toLocaleTimeString() : '—'}
                    </div>
                </div>

                {/* ── KPI Cards ──────────────────────────────────────────── */}
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                    <KPICard
                        label="National Avg · Regular"
                        value={fmtP(cur.regular)}
                        change={cur.weekOverWeekChange}
                        sub={`Week of ${fmtDate(cur.period)}`}
                        spark={spark}
                        sparkColor="#2563eb"
                        accent="text-blue-700"
                    />
                    <KPICard
                        label="Premium"
                        value={fmtP(cur.premium)}
                        change={prev ? cur.premium - prev.premium : undefined}
                        sub={`${fmtP(cur.premium - cur.regular)} spread vs regular`}
                        accent="text-amber-600"
                    />
                    <KPICard
                        label="Diesel"
                        value={fmtP(cur.diesel)}
                        change={prev ? cur.diesel - prev.diesel : undefined}
                        sub={`${fmtP(cur.diesel - cur.regular)} spread vs regular`}
                        accent="text-emerald-700"
                    />
                    {stats ? (
                        <KPICard
                            label="52-Week Range"
                            value={`${fmtP(stats.low52)}–${fmtP(stats.high52)}`}
                            sub={`Year ago: ${fmtP(stats.yearAgo.regular)}`}
                            accent={
                                cur.regular > stats.yearAgo.regular ? 'text-red-600' : 'text-emerald-700'
                            }
                        />
                    ) : (
                        <KPICard label="Midgrade" value={fmtP(cur.midgrade)} accent="text-purple-700" />
                    )}
                </div>

                {/* ── Trend Analysis Bar ─────────────────────────────────── */}
                {stats && (
                    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm px-6 py-5">
                        <div className="flex flex-wrap gap-6 items-center justify-between">
                            {[
                                {
                                    lbl: '4-Week Avg',
                                    val: fmtP(stats.avg4),
                                    clr:
                                        stats.avg4 > stats.avg12
                                            ? 'text-red-600'
                                            : 'text-emerald-600'
                                },
                                { lbl: '12-Week Avg', val: fmtP(stats.avg12), clr: 'text-gray-700' },
                                { lbl: '1-Year Ago', val: fmtP(stats.yearAgo.regular), clr: 'text-gray-500' },
                                {
                                    lbl: 'vs. Year Ago',
                                    val: fmtC(cur.regular - stats.yearAgo.regular),
                                    clr: cur.regular > stats.yearAgo.regular ? 'text-red-600' : 'text-emerald-600'
                                },
                                {
                                    lbl: 'YTD Change',
                                    val: fmtPct((cur.regular - stats.yearAgo.regular) / stats.yearAgo.regular),
                                    clr: cur.regular > stats.yearAgo.regular ? 'text-red-600' : 'text-emerald-600'
                                }
                            ].map(({ lbl, val, clr }) => (
                                <div key={lbl} className="flex flex-col items-center text-center min-w-[80px]">
                                    <p className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">
                                        {lbl}
                                    </p>
                                    <p className={`text-lg font-bold mt-0.5 ${clr}`}>{val}</p>
                                </div>
                            ))}
                            <div className="flex items-center gap-2 ml-auto">
                                <span className="text-xs text-gray-500 font-medium">Price Trend:</span>
                                <span
                                    className={`px-3 py-1.5 rounded-full text-sm font-bold ${
                                        stats.trend === 'rising'
                                            ? 'bg-red-100 text-red-700'
                                            : stats.trend === 'falling'
                                              ? 'bg-emerald-100 text-emerald-700'
                                              : 'bg-gray-100 text-gray-600'
                                    }`}
                                >
                                    {stats.trend === 'rising'
                                        ? '📈 Rising'
                                        : stats.trend === 'falling'
                                          ? '📉 Falling'
                                          : '📊 Stable'}
                                </span>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── Price History Chart ─────────────────────────────────── */}
                <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6">
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 mb-5">
                        <div>
                            <h2 className="text-lg font-bold text-gray-900">Price History</h2>
                            <p className="text-xs text-gray-400 mt-0.5">
                                {hovered
                                    ? `${fmtDateLong(hovered.period)} — ${ALL_GRADES.filter((g) => activeGrades[g])
                                          .map((g) => `${GRADE_META[g].label}: ${fmtP(hovered[g])}`)
                                          .join(' · ')}`
                                    : 'Hover over chart to inspect prices · Dashed line = 4-week moving avg'}
                            </p>
                        </div>
                        <div className="flex flex-wrap gap-2 shrink-0">
                            {/* Timeframe */}
                            {([12, 26, 52] as const).map((t) => (
                                <button
                                    key={t}
                                    onClick={() => setTimeframe(t)}
                                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                                        timeframe === t
                                            ? 'bg-blue-600 text-white'
                                            : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                                    }`}
                                >
                                    {t}W
                                </button>
                            ))}
                            <span className="w-px bg-gray-200 mx-0.5" />
                            {/* Grade toggles */}
                            {ALL_GRADES.map((g) => (
                                <button
                                    key={g}
                                    onClick={() => toggleGrade(g)}
                                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                                        activeGrades[g] ? 'text-white shadow-sm' : 'bg-gray-100 text-gray-400'
                                    }`}
                                    style={activeGrades[g] ? { backgroundColor: GRADE_META[g].color } : {}}
                                >
                                    {GRADE_META[g].label}
                                </button>
                            ))}
                        </div>
                    </div>
                    <LineChart history={history} activeGrades={activeGrades} onHoverChange={setHoverIdx} />
                </div>

                {/* ── Regional + Fuel Types ──────────────────────────────── */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6">
                        <h2 className="text-lg font-bold text-gray-900 mb-1">Regional Prices</h2>
                        <p className="text-xs text-gray-400 mb-5">
                            Regular gasoline · Week of {fmtDate(cur.period)} · Offset vs national avg
                        </p>
                        <RegionalBars snap={cur} />
                    </div>
                    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6">
                        <h2 className="text-lg font-bold text-gray-900 mb-1">Fuel Type Breakdown</h2>
                        <p className="text-xs text-gray-400 mb-5">
                            National averages · Week of {fmtDate(cur.period)}
                        </p>
                        <FuelTypeCards cur={cur} prev={prev} />
                    </div>
                </div>

                {/* ── Historical Table ───────────────────────────────────── */}
                <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-6">
                    <h2 className="text-lg font-bold text-gray-900 mb-5">Weekly Historical Data</h2>
                    <HistoryTable history={data?.history ?? []} />
                </div>

                {/* ── Footer ─────────────────────────────────────────────── */}
                <p className="text-center text-xs text-gray-400 pb-6">
                    Prices in USD per gallon · Weekly retail averages ·{' '}
                    {data?.source === 'eia'
                        ? 'Live data from U.S. Energy Information Administration (EIA)'
                        : 'Demonstration data — configure EIA_API_KEY for live feed'}{' '}
                    · Auto-refreshes every 5 minutes
                </p>
            </div>
        </section>
    );
}

export interface RegionalPrices {
    NUS: number; // National Average
    R10: number; // East Coast (PADD 1)
    R20: number; // Midwest (PADD 2)
    R30: number; // Gulf Coast (PADD 3)
    R40: number; // Rocky Mountain (PADD 4)
    R50: number; // West Coast (PADD 5)
}

export interface WeeklySnapshot {
    period: string; // "2026-05-19" (Monday of week)
    regular: number; // national avg $/gallon
    midgrade: number;
    premium: number;
    diesel: number;
    regions: RegionalPrices;
    weekOverWeekChange: number; // change in regular vs prior week
}

export interface FuelDashboardData {
    history: WeeklySnapshot[]; // [0] = most recent week
    updatedAt: string;
    source: 'eia' | 'mock';
}

export const REGION_NAMES: Record<keyof RegionalPrices, string> = {
    NUS: 'National Average',
    R10: 'East Coast (PADD 1)',
    R20: 'Midwest (PADD 2)',
    R30: 'Gulf Coast (PADD 3)',
    R40: 'Rocky Mountain (PADD 4)',
    R50: 'West Coast (PADD 5)'
};

export const REGION_SHORT: Record<keyof RegionalPrices, string> = {
    NUS: 'National',
    R10: 'East Coast',
    R20: 'Midwest',
    R30: 'Gulf Coast',
    R40: 'Rocky Mtn',
    R50: 'West Coast'
};

function seededRand(seed: number): number {
    const x = Math.sin(seed + 1) * 10000;
    return x - Math.floor(x);
}

// Realistic 52-week price profile ending 2026-05-19
// Seasonal pattern: summer peak Jun-Jul, winter trough Dec-Jan, spring recovery
const BASE_PRICES_52W: number[] = [
    3.56, 3.58, 3.61, 3.64, 3.67, 3.69, 3.71, 3.72, 3.71, 3.69, // weeks 0-9  (May-Jul 2025)
    3.67, 3.63, 3.59, 3.55, 3.5, 3.44, 3.39, 3.34, 3.29, 3.24, // weeks 10-19 (Aug-Oct 2025)
    3.19, 3.15, 3.13, 3.1, 3.08, 3.09, 3.11, 3.13, 3.15, 3.18, // weeks 20-29 (Nov 2025–Jan 2026)
    3.21, 3.24, 3.27, 3.3, 3.33, 3.36, 3.38, 3.4, 3.42, 3.43, // weeks 30-39 (Feb–Apr 2026)
    3.44, 3.44, 3.43, 3.43, 3.42, 3.42, 3.42, 3.41, 3.41, 3.41, // weeks 40-49 (Apr–May 2026)
    3.41, 3.41 // weeks 50-51
];

export function generateMockData(): FuelDashboardData {
    const snapshots: WeeklySnapshot[] = [];

    for (let i = 0; i < 52; i++) {
        // Compute date: week i is (51-i)*7 days before 2026-05-19
        const date = new Date('2026-05-19T00:00:00Z');
        date.setUTCDate(date.getUTCDate() - (51 - i) * 7);

        const noise = (seededRand(i * 7 + 3) - 0.5) * 0.014;
        const reg = Math.round((BASE_PRICES_52W[i] + noise) * 1000) / 1000;
        const prevReg = i > 0 ? snapshots[i - 1].regular : reg;

        const r10Off = 0.08 + (seededRand(i + 100) - 0.5) * 0.018;
        const r20Off = -0.15 + (seededRand(i + 200) - 0.5) * 0.018;
        const r30Off = -0.1 + (seededRand(i + 300) - 0.5) * 0.018;
        const r40Off = 0.03 + (seededRand(i + 400) - 0.5) * 0.016;
        const r50Off = 0.55 + (seededRand(i + 500) - 0.5) * 0.03;

        snapshots.push({
            period: date.toISOString().split('T')[0],
            regular: reg,
            midgrade: Math.round((reg + 0.38) * 1000) / 1000,
            premium: Math.round((reg + 0.68) * 1000) / 1000,
            diesel: Math.round((reg + 0.42) * 1000) / 1000,
            regions: {
                NUS: reg,
                R10: Math.round((reg + r10Off) * 1000) / 1000,
                R20: Math.round((reg + r20Off) * 1000) / 1000,
                R30: Math.round((reg + r30Off) * 1000) / 1000,
                R40: Math.round((reg + r40Off) * 1000) / 1000,
                R50: Math.round((reg + r50Off) * 1000) / 1000
            },
            weekOverWeekChange: Math.round((reg - prevReg) * 1000) / 1000
        });
    }

    return {
        history: snapshots.reverse(), // [0] = most recent
        updatedAt: new Date().toISOString(),
        source: 'mock'
    };
}

let _cache: { data: FuelDashboardData; ts: number } | null = null;
const CACHE_TTL = 60 * 60 * 1000; // 1 hour

async function fetchFromEIA(apiKey: string): Promise<FuelDashboardData> {
    const products = ['EPD2D', 'EPD2F', 'EPMM', 'EPOBDE'];
    const areas = ['NUS', 'R10', 'R20', 'R30', 'R40', 'R50'];

    const params = new URLSearchParams({
        api_key: apiKey,
        frequency: 'weekly',
        'data[0]': 'value',
        'sort[0][column]': 'period',
        'sort[0][direction]': 'desc',
        length: '60'
    });
    products.forEach((p) => params.append('facets[product][]', p));
    areas.forEach((a) => params.append('facets[duoarea][]', a));

    const res = await fetch(`https://api.eia.gov/v2/petroleum/pri/gnd/data/?${params}`);
    if (!res.ok) throw new Error(`EIA API responded with ${res.status}`);

    const json = await res.json();
    const records: Array<{ period: string; duoarea: string; product: string; value: string }> = json.response?.data ?? [];

    const byPeriod: Record<string, Record<string, number>> = {};
    for (const r of records) {
        if (r.value == null) continue;
        (byPeriod[r.period] ??= {})[`${r.duoarea}_${r.product}`] = parseFloat(r.value);
    }

    const periods = Object.keys(byPeriod).sort().reverse().slice(0, 52);

    const snapshots: WeeklySnapshot[] = periods.map((period, idx) => {
        const d = byPeriod[period];
        const reg = d['NUS_EPD2D'] ?? 3.4;
        const prevReg = idx < periods.length - 1 ? (byPeriod[periods[idx + 1]]?.['NUS_EPD2D'] ?? reg) : reg;
        return {
            period,
            regular: reg,
            midgrade: d['NUS_EPMM'] ?? reg + 0.38,
            premium: d['NUS_EPD2F'] ?? reg + 0.68,
            diesel: d['NUS_EPOBDE'] ?? reg + 0.42,
            regions: {
                NUS: reg,
                R10: d['R10_EPD2D'] ?? reg + 0.08,
                R20: d['R20_EPD2D'] ?? reg - 0.15,
                R30: d['R30_EPD2D'] ?? reg - 0.1,
                R40: d['R40_EPD2D'] ?? reg + 0.03,
                R50: d['R50_EPD2D'] ?? reg + 0.55
            },
            weekOverWeekChange: Math.round((reg - prevReg) * 1000) / 1000
        };
    });

    return { history: snapshots, updatedAt: new Date().toISOString(), source: 'eia' };
}

export async function fetchFuelData(): Promise<FuelDashboardData> {
    if (_cache && Date.now() - _cache.ts < CACHE_TTL) return _cache.data;

    const apiKey = process.env.EIA_API_KEY;
    if (apiKey) {
        try {
            const data = await fetchFromEIA(apiKey);
            _cache = { data, ts: Date.now() };
            return data;
        } catch (err) {
            console.warn('[eia-client] EIA API failed, using mock data:', err);
        }
    }

    const data = generateMockData();
    _cache = { data, ts: Date.now() };
    return data;
}

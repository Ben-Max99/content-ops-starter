import type { NextApiRequest, NextApiResponse } from 'next';
import { fetchFuelData } from '../../../utils/eia-client';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== 'GET') {
        return res.status(405).json({ error: 'Method not allowed' });
    }
    try {
        const data = await fetchFuelData();
        res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
        return res.status(200).json(data);
    } catch (err) {
        console.error('[api/fuel/prices] Error:', err);
        return res.status(500).json({ error: 'Failed to fetch fuel price data' });
    }
}

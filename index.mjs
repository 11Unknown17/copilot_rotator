// Copilot Rotator - server plugin
// Reads a Custom API key from the user's secrets.json ON THE SERVER, asks GitHub for the
// Copilot quota, and returns ONLY the usage numbers. The token never goes back to the browser.
//
// Route: POST /api/plugins/copilot-rotator/quota   body: { ids: { A: "<secret id>", ... } }
//        GET  /api/plugins/copilot-rotator/ping
// Needs: enableServerPlugins: true in config.yaml

import fs from 'node:fs';
import express from 'express';
import path from 'node:path';

const SECRET_KEY = 'api_key_custom';
const QUOTA_URL = 'https://api.github.com/copilot_internal/user';

export const info = {
    id: 'copilot-rotator',
    name: 'Copilot Rotator (quota)',
    description: 'Checks GitHub Copilot quota for keys stored in secrets.json without exposing them.',
};

function readToken(directories, id) {
    const file = path.join(directories.root, 'secrets.json');
    if (!fs.existsSync(file)) return '';
    const secrets = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = secrets?.[SECRET_KEY];
    if (!Array.isArray(list)) return '';
    const entry = list.find(e => e && e.id === id);
    return typeof entry?.value === 'string' ? entry.value.trim() : '';
}

function parseUsage(data) {
    const snaps = data?.quota_snapshots ?? {};
    const entries = Object.entries(snaps).filter(([, v]) => v && !v.unlimited);
    const picked = entries.find(([k]) => k === 'premium_interactions') ?? entries[0];
    const plan = typeof data?.copilot_plan === 'string' ? data.copilot_plan : null;
    const resetDate = typeof data?.quota_reset_date === 'string' ? data.quota_reset_date : null;
    if (!picked) return { used: null, name: null, plan, resetDate };
    const [name, snap] = picked;
    let remainingPct = null;
    if (typeof snap.percent_remaining === 'number') {
        remainingPct = snap.percent_remaining;
    } else if (typeof snap.entitlement === 'number' && snap.entitlement > 0 && typeof snap.remaining === 'number') {
        remainingPct = (snap.remaining / snap.entitlement) * 100;
    }
    return {
        used: remainingPct === null ? null : Math.max(0, 100 - remainingPct),
        name,
        plan,
        resetDate,
        // numbers only, for debugging the percentage math
        remaining: typeof snap.remaining === 'number' ? snap.remaining : null,
        entitlement: typeof snap.entitlement === 'number' ? snap.entitlement : null,
    };
}

async function fetchQuota(token) {
    let status = 0;
    for (const scheme of ['token', 'Bearer']) {
        const res = await fetch(QUOTA_URL, {
            headers: {
                Authorization: `${scheme} ${token}`,
                Accept: 'application/json',
                'X-GitHub-Api-Version': '2024-11-01',
                'User-Agent': 'SillyTavern-Copilot-Rotator',
            },
        });
        if (res.ok) return parseUsage(await res.json());
        status = res.status;
        if (status !== 401) break;
    }
    return { error: `HTTP ${status}` };
}

export async function init(router) {
    router.get('/ping', (_req, res) => res.json({ ok: true }));

    router.post('/quota', express.json(), async (req, res) => {
        try {
            const directories = req.user?.directories;
            if (!directories?.root) return res.status(500).json({ error: 'user directories not available' });
            const ids = req.body?.ids ?? {};
            const out = {};
            for (const [letter, id] of Object.entries(ids)) {
                if (!/^[A-D]$/.test(letter) || typeof id !== 'string' || !id) continue;
                const token = readToken(directories, id);
                if (!token) {
                    out[letter] = { error: 'key not found' };
                    continue;
                }
                try {
                    out[letter] = await fetchQuota(token);
                } catch (err) {
                    out[letter] = { error: String(err?.message ?? err) };
                }
            }
            return res.json(out);
        } catch (err) {
            console.error('[copilot-rotator]', err);
            return res.status(500).json({ error: 'internal error' });
        }
    });

    console.log('[copilot-rotator] server plugin loaded');
}

export async function exit() {}

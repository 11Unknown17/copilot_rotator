// Copilot Rotator v2
// Main chat: switches which saved Custom API key is ACTIVE (SillyTavern secret rotate).
// Extensions (translation / long-term memory): one slot connection profile whose
// bound key id is rewritten. Presets are never touched.

const MODULE_NAME = 'copilot_rotator';
const SECRET_KEY = 'api_key_custom';
const LETTERS = ['A', 'B', 'C', 'D'];

const ctx = SillyTavern.getContext();
const {
    extensionSettings,
    saveSettingsDebounced,
    eventSource,
    event_types,
    SlashCommandParser,
    SlashCommand,
} = ctx;

const defaultSettings = Object.freeze({
    // Tokens are NOT kept here. They live only in ST's secrets.json; the server plugin
    // reads them there for quota checks.
    labelPrefix: 'Copilot-',
    secretIds: {}, // { A: '<secret id>', ... }
    extSlot: '확장용',
    autoByDate: true,
    switchDay: 16,
    period: 'ab', // 'ab' or 'cd'
    swapped: false,
    handledKey: '',
    resetKey: '', // UTC year-month of the last quota reset we reacted to
    anchorIndex: null,
    anchorPeriod: 'ab',
    autoQuota: true,
    threshold: 80,
    checkMinutes: 10,
    editorVersion: '1.131.0',
    injectHeaders: true,
    showSettings: false, // compact view by default: only usage + recent calls
    singleMode: false, // one account per set (e.g. Copilot Max): ext uses the same key as main
    lastUsage: {},
});

function getSettings() {
    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    const s = extensionSettings[MODULE_NAME];
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(s, key)) s[key] = structuredClone(defaultSettings[key]);
    }
    return s;
}

// ---------- Secrets (server: /api/secrets/*) ----------
function requestHeaders() {
    if (typeof ctx.getRequestHeaders === 'function') return ctx.getRequestHeaders();
    throw new Error('getRequestHeaders를 찾을 수 없습니다 (ST 버전 확인 필요).');
}

async function secretsApi(path, body = {}) {
    const res = await fetch(`/api/secrets/${path}`, {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`/api/secrets/${path} → HTTP ${res.status}`);
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
}

// Refresh ST's own key display after we change things behind its back.
async function refreshSecretUi() {
    try {
        const mod = await import('/scripts/secrets.js');
        await mod.readSecretState?.();
    } catch (err) {
        console.debug('[Copilot Rotator] could not refresh secret UI', err);
    }
}

// Pull a clean GitHub token out of whatever was pasted (quotes, "Bearer ", spaces, newlines, duplicates).
function cleanToken(raw) {
    const text = String(raw ?? '').trim();
    const m = text.match(/(?:gh[opsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/);
    return m ? m[0] : text.replace(/^(bearer|token)\s+/i, '').replace(/^["']|["']$/g, '').trim();
}

function maskToken(t) {
    if (!t) return '비어 있음';
    return `${t.slice(0, 6)}…${t.slice(-4)} (${t.length}자)`;
}

// Tokens typed/pasted in the UI, kept only in memory until "키 등록".
const pendingTokens = {};

function labelOf(letter) {
    return `${getSettings().labelPrefix}${letter}`;
}

// Saves tokens A-D into ST's Custom key list. A filled field always REPLACES the stored key
// (so fixing a wrong token and pressing the button again works). Empty fields reuse an
// existing "Copilot-X" entry if there is one.
async function registerKeys() {
    const s = getSettings();
    const state = await secretsApi('read');
    const existing = Array.isArray(state?.[SECRET_KEY]) ? state[SECRET_KEY] : [];
    let saved = 0;
    let reused = 0;
    for (const letter of LETTERS) {
        const token = cleanToken(pendingTokens[letter]);
        if (token) {
            await storeKey(letter, token);
            delete pendingTokens[letter];
            $(`#cr_token${letter}`).val('');
            saved++;
            continue;
        }
        const found = existing.find(e => e.label === labelOf(letter));
        if (found) {
            s.secretIds[letter] = found.id;
            reused++;
        }
    }
    await applyRotation({ silent: true });
    toastr.success(`저장 ${saved}개, 기존 키 사용 ${reused}개 (토큰은 실리 키 보관함에만 저장됨)`, 'Copilot Rotator');
    await checkQuota({ manual: true });
}

// ---------- Token issuing (GitHub device flow, same client as GCM) ----------
// Needs enableCorsProxy: true in config.yaml (github.com/login/* has no CORS).
const DEVICE_CLIENT_ID = '01ab8ac9400c4e429b23';
const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const DEVICE_TOKEN_URL = 'https://github.com/login/oauth/access_token';

async function proxyPostJson(url, body) {
    const res = await fetch(`/proxy/${encodeURIComponent(url)}`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'omit',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} (config.yaml의 enableCorsProxy 확인)`);
    return res.json();
}

const issuing = {}; // letter -> true while polling

function showIssueBox(letter, html) {
    const $box = $('#cr_issue_box');
    if (html === null) {
        $box.find(`[data-letter="${letter}"]`).remove();
        if (!$box.children().length) $box.hide();
        return;
    }
    let $row = $box.find(`[data-letter="${letter}"]`);
    if (!$row.length) {
        $row = $(`<div class="cr-issue-row" data-letter="${letter}"></div>`);
        $box.append($row);
    }
    $row.html(html);
    $box.show();
}

// Replace (or create) the ST key entry for one letter with a new token value.
async function storeKey(letter, token) {
    const s = getSettings();
    const oldId = s.secretIds?.[letter];
    if (oldId) {
        try { await secretsApi('delete', { key: SECRET_KEY, id: oldId }); } catch (err) { console.warn(err); }
    } else {
        const state = await secretsApi('read');
        const old = (state?.[SECRET_KEY] ?? []).find(e => e.label === labelOf(letter));
        if (old) {
            try { await secretsApi('delete', { key: SECRET_KEY, id: old.id }); } catch (err) { console.warn(err); }
        }
    }
    const result = await secretsApi('write', { key: SECRET_KEY, value: token, label: labelOf(letter), activate: false });
    if (!result?.id) throw new Error('키 저장 실패');
    s.secretIds[letter] = result.id;
    saveSettingsDebounced();
}

async function issueToken(letter) {
    if (issuing[letter]) return;
    issuing[letter] = true;
    try {
        const dc = await proxyPostJson(DEVICE_CODE_URL, { client_id: DEVICE_CLIENT_ID, scope: 'read:user user:email copilot' });
        const { user_code, verification_uri, device_code } = dc;
        let delay = (Number(dc.interval) || 5) * 1000;
        const expiresAt = Date.now() + (Number(dc.expires_in) || 900) * 1000;
        if (!device_code) throw new Error('코드를 받지 못했습니다');

        showIssueBox(letter, `
            <b>${letter}</b> 계정으로 로그인한 상태에서 아래 코드 입력
            <div class="cr-issue-code"><code>${user_code}</code>
            <button type="button" class="menu_button cr-mini" data-copy="${user_code}"><i class="fa-solid fa-copy"></i></button>
            <a class="menu_button cr-mini" href="${verification_uri}" target="_blank" rel="noopener"><i class="fa-solid fa-arrow-up-right-from-square"></i></a></div>
            <small>대기 중…</small>`);
        try { await navigator.clipboard?.writeText(user_code); } catch { /* ignore */ }
        window.open(verification_uri, '_blank', 'noopener');

        while (Date.now() < expiresAt) {
            await new Promise(r => setTimeout(r, delay));
            let data;
            try {
                data = await proxyPostJson(DEVICE_TOKEN_URL, {
                    client_id: DEVICE_CLIENT_ID,
                    device_code,
                    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                });
            } catch (err) {
                console.warn('[Copilot Rotator] poll error', err);
                continue;
            }
            if (data.access_token) {
                await storeKey(letter, data.access_token);
                delete pendingTokens[letter];
                $(`#cr_token${letter}`).val('');
                showIssueBox(letter, null);
                toastr.success(`${letter} 토큰 발급·등록 완료`, 'Copilot Rotator');
                await applyRotation({ silent: true });
                await checkQuota({ manual: true });
                return;
            }
            if (data.error === 'authorization_pending') continue;
            if (data.error === 'slow_down') { delay += 5000; continue; }
            throw new Error(data.error_description || data.error || '알 수 없는 오류');
        }
        throw new Error('시간 초과');
    } catch (err) {
        showIssueBox(letter, null);
        toastr.error(`${letter} 발급 실패: ${err.message ?? err}`, 'Copilot Rotator');
    } finally {
        issuing[letter] = false;
    }
}

function idOf(letter) {
    const id = getSettings().secretIds?.[letter];
    if (!id) throw new Error(`${letter} 키가 등록되지 않았습니다. "키 등록"을 먼저 누르세요.`);
    return id;
}

// ---------- Rotation ----------
// Main chat: use ST's own /secret-id command. For the Custom source it re-binds the
// connection's credential (bindCustomCredential); a plain /api/secrets/rotate does NOT
// change which key a bound Custom connection uses.
// After a preset/profile switch ST re-applies the connection and drops the status, and the
// Connect button is ignored while that transition is still running. Doing what the user does
// by hand (pick the key again, then connect) brings it back. Retries a few times, then gives up.
let ensuring = false;
let lastEnsureAt = 0;
const COPILOT_HOST = /githubcopilot\.com/i;

// Main chat is a Custom connection pointed at Copilot. Anything else is left alone.
function isCustomMain() {
    const c = SillyTavern.getContext();
    const cc = c.chatCompletionSettings;
    return c.mainApi === 'openai' && cc?.chat_completion_source === 'custom' && COPILOT_HOST.test(String(cc?.custom_url || ''));
}

function profileUrl(p) {
    return String(p?.['custom-connection']?.settings?.custom_url ?? p?.['api-url'] ?? '');
}

function isCopilotProfile(p) {
    return COPILOT_HOST.test(profileUrl(p));
}
function isConnected() {
    const st = SillyTavern.getContext().onlineStatus;
    return !!st && st !== 'no_connection';
}
async function ensureConnected() {
    if (ensuring || !isCustomMain()) return;
    if (Date.now() - lastEnsureAt < 5000) return;
    ensuring = true;
    lastEnsureAt = Date.now();
    try {
        const s = getSettings();
        const cm = extensionSettings.connectionManager;
        const selected = cm?.profiles?.find(x => x.id === cm.selectedProfile);
        // On the extension-slot profile, reconnect with that profile's key, not the main one.
        const slotCred = selected?.name === s.extSlot ? selected['custom-connection']?.credential : null;
        const id = slotCred?.id ?? s.secretIds?.[currentLetters(s).main];
        for (let attempt = 0; attempt < 6; attempt++) {
            await new Promise(r => setTimeout(r, 800 + attempt * 700));
            if (!isCustomMain() || isConnected()) return;
            if (id) {
                try {
                    const m = await import('/scripts/openai.js');
                    if (typeof m.bindCustomCredential === 'function') await m.bindCustomCredential(SECRET_KEY, id);
                } catch (err) {
                    console.debug('[Copilot Rotator] re-pick key failed (will retry)', err);
                }
            }
            $('#api_button_openai').trigger('click');
        }
        if (!isConnected()) console.warn('[Copilot Rotator] could not reconnect automatically');
    } finally {
        ensuring = false;
    }
}
function reconnect() {
    lastEnsureAt = 0;
    ensureConnected();
}

async function bindMainKey(secretId) {
    // Newer ST (custom_provider_state): bind the key to the Custom connection itself.
    const cc = SillyTavern.getContext().chatCompletionSettings;
    if (cc?.chat_completion_source === 'custom' && cc?.custom_provider_state) {
        try {
            const m = await import('/scripts/openai.js');
            if (typeof m.bindCustomCredential === 'function') {
                await m.bindCustomCredential(SECRET_KEY, secretId);
                if (cc.custom_provider_state?.active?.credential?.id === secretId) return;
            }
        } catch (err) {
            console.debug('[Copilot Rotator] bindCustomCredential not usable', err);
        }
        try {
            const cp = await import('/scripts/custom-providers.js');
            cp.ensureCustomProviderState?.(cc);
            const active = cc.custom_provider_state?.active;
            if (active) {
                const endpoint = cp.normalizeCustomEndpoint ? cp.normalizeCustomEndpoint(cc.custom_url) : cc.custom_url;
                active.credential = { mode: 'reference', key: SECRET_KEY, id: secretId, endpoint };
                saveSettingsDebounced();
                try { await secretsApi('rotate', { key: SECRET_KEY, id: secretId }); } catch { /* display only */ }
                return;
            }
        } catch (err) {
            console.warn('[Copilot Rotator] direct credential bind failed', err);
        }
    }
    const { executeSlashCommandsWithOptions } = ctx;
    if (typeof executeSlashCommandsWithOptions === 'function') {
        try {
            const result = await executeSlashCommandsWithOptions(`/secret-id quiet=true ${secretId}`, { handleParserErrors: false, handleExecutionErrors: false });
            const returned = String(result?.pipe ?? '');
            if (!result?.isError && returned === secretId) return;
            console.warn('[Copilot Rotator] /secret-id returned', result);
        } catch (err) {
            console.warn('[Copilot Rotator] /secret-id failed, falling back to rotate', err);
        }
    }
    await secretsApi('rotate', { key: SECRET_KEY, id: secretId });
}

function currentLetters(s) {
    const pair = s.period === 'cd' ? ['C', 'D'] : ['A', 'B'];
    if (s.singleMode) return { main: pair[0], ext: pair[0] };
    return s.swapped ? { main: pair[1], ext: pair[0] } : { main: pair[0], ext: pair[1] };
}

// Letters that are used at all in the current mode
function activeLetters(s) {
    return s.singleMode ? ['A', 'C'] : LETTERS;
}

function bindSlotProfile(slotName, secretId) {
    const profiles = extensionSettings.connectionManager?.profiles;
    const slot = profiles?.find(p => p.name === slotName);
    if (!slot) {
        toastr.warning(`"${slotName}" 프로필이 없어서 확장용 키는 바꾸지 않았습니다.`, 'Copilot Rotator');
        return false;
    }
    if (!isCopilotProfile(slot)) {
        console.info(`[Copilot Rotator] "${slotName}" is not a Copilot profile, leaving it alone`);
        return false;
    }
    const cred = slot['custom-connection']?.credential;
    if (cred) {
        if (cred.mode === 'unbound' || cred.mode === 'none') {
            // newer ST: pin the profile to this key
            slot['custom-connection'].credential = {
                mode: 'reference',
                key: SECRET_KEY,
                id: secretId,
                endpoint: slot['custom-connection']?.settings?.custom_url ?? slot['api-url'],
            };
        } else {
            cred.id = secretId;
        }
    }
    slot['secret-id'] = secretId;
    console.debug('[Copilot Rotator] slot profile after bind', structuredClone(slot));
    return true;
}

async function applyRotation({ silent = false } = {}) {
    const s = getSettings();
    const l = currentLetters(s);
    try {
        if (isCustomMain()) await bindMainKey(idOf(l.main));
        if (s.secretIds?.[l.ext]) bindSlotProfile(s.extSlot, s.secretIds[l.ext]);
        saveSettingsDebounced();
        await refreshSecretUi();
        reconnect();
        await verifyMain({ fix: true });
        if (!mainCheck.ok) toastr.warning(`본채팅 키가 ${l.main}로 바뀌지 않았습니다 (지금: ${mainCheck.text}). "다시 적용"을 눌러보세요.`, 'Copilot Rotator');

    } catch (err) {
        console.warn('[Copilot Rotator]', err);
        if (!silent) toastr.error(String(err.message ?? err), 'Copilot Rotator');
    }
}

async function swapInSet() {
    const s = getSettings();
    if (s.singleMode) return;
    const l = currentLetters(s);
    if (!s.secretIds?.[l.ext]) {
        toastr.warning(`${l.ext} 키가 없어서 맞바꾸지 않았습니다.`, 'Copilot Rotator');
        return;
    }
    s.swapped = !s.swapped;
    await applyRotation();
}

function lettersOf(period) {
    return period === 'cd' ? ['C', 'D'] : ['A', 'B'];
}

function missingKeys(period) {
    const s = getSettings();
    const letters = s.singleMode ? lettersOf(period).slice(0, 1) : lettersOf(period);
    return letters.filter(x => !s.secretIds?.[x]);
}

async function switchSet() {
    const s = getSettings();
    const target = otherPeriod(s.period);
    const missing = missingKeys(target);
    if (missing.length) {
        toastr.warning(`${missing.join(', ')} 키가 없어서 세트를 바꾸지 않았습니다.`, 'Copilot Rotator');
        return;
    }
    s.period = target;
    s.swapped = false;
    setAnchor(s.period);
    await applyRotation();
}

// ---------- Date-based set switch (checked once at startup, asks first) ----------
// Billing plan: one set is subscribed on the switch day and cancelled right away, so it stays
// active until the day before the next switch day. Sets alternate every month on the switch day:
//   AB: 16th (month N) ~ 15th (N+1)  →  CD: 16th (N+1) ~ 15th (N+2)  →  AB ...
// "Cycle index" counts these one-month windows. Day boundary is 00:00 UTC (= 09:00 KST),
// which is also when Copilot quota resets on the 1st.
const GITHUB_BILLING_URL = 'https://github.com/settings/billing/licensing';
const GITHUB_PAY_URL = 'https://github.com/settings/billing';

function cycleIndex(s, date = new Date()) {
    const idx = date.getUTCFullYear() * 12 + date.getUTCMonth();
    return date.getUTCDate() >= Number(s.switchDay) ? idx : idx - 1;
}

function otherPeriod(p) {
    return p === 'ab' ? 'cd' : 'ab';
}

function setAnchor(period) {
    const s = getSettings();
    s.anchorIndex = cycleIndex(s);
    s.anchorPeriod = period;
    s.handledKey = String(s.anchorIndex);
    saveSettingsDebounced();
}

function expectedPeriod(s) {
    if (typeof s.anchorIndex !== 'number') return s.period;
    const diff = cycleIndex(s) - s.anchorIndex;
    return Math.abs(diff) % 2 === 0 ? s.anchorPeriod : otherPeriod(s.anchorPeriod);
}

// Quota resets at 00:00 UTC on the 1st (= 09:00 KST). After that, an 80% swap from last month
// is no longer needed, so go back to the normal layout (main = first account of the set).
async function checkMonthlyReset() {
    const s = getSettings();
    const now = new Date();
    const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    if (s.resetKey === ym) return;
    const first = !s.resetKey;
    s.resetKey = ym;
    saveSettingsDebounced();
    if (first || !s.swapped) return;
    s.swapped = false;
    await applyRotation({ silent: true });
    toastr.info(`사용량이 초기화돼서 본채팅을 ${currentLetters(s).main}로 되돌렸습니다.`, 'Copilot Rotator');
}

async function checkDate() {
    await checkMonthlyReset();
    const s = getSettings();
    if (typeof s.anchorIndex !== 'number') {
        setAnchor(s.period); // first run: current state is the baseline
        return;
    }
    if (!s.autoByDate) return;
    const idx = cycleIndex(s);
    if (s.handledKey === String(idx)) return;
    const want = expectedPeriod(s);
    if (want === s.period) {
        s.handledKey = String(idx);
        saveSettingsDebounced();
        return;
    }
    // Target set has no keys (e.g. only 2 accounts used): don't ask, keep the current set.
    if (missingKeys(want).length) {
        console.info(`[Copilot Rotator] ${want} set has no keys, staying on ${s.period}`);
        setAnchor(s.period);
        return;
    }
    const name = p => (p === 'ab' ? 'A/B' : 'C/D');
    let ok = false;
    try {
        ok = !!(await ctx.Popup.show.confirm(
            'Copilot Rotator',
            `${s.switchDay}일이에요. ${name(want)} 세트 구독하러 갈까요?<br>` +
            `<small>확인을 누르면 구독 관리 페이지가 열리고 ${name(want)} 세트로 바뀝니다. ` +
            '나중에를 누르면 지금 세트를 유지하고, 바꿀 때는 "세트 전환" 버튼을 쓰세요.</small>',
            { okButton: '구독 관리 열기', cancelButton: '나중에' },
        ));
    } catch (err) {
        console.warn('[Copilot Rotator] popup failed', err);
        toastr.info(`${name(want)} 세트 차례입니다. "세트 전환" 버튼으로 바꾸세요.`, 'Copilot Rotator');
        return;
    }
    if (ok) {
        window.open(GITHUB_BILLING_URL, '_blank', 'noopener');
        s.period = want;
        s.swapped = false;
        setAnchor(want);
        await applyRotation();
    } else {
        setAnchor(s.period);
    }
}

// ---------- Quota check via server plugin (token never leaves the server) ----------
const PLUGIN_BASE = '/api/plugins/copilot-rotator';
const COPILOT_URL = 'https://api.githubcopilot.com';

function headersText() {
    const v = String(getSettings().editorVersion || '1.131.0').trim();
    return `Copilot-Integration-Id: vscode-chat\nEditor-Version: vscode/${v}`;
}

async function fetchQuotaFromServer(letters) {
    const s = getSettings();
    const ids = {};
    for (const letter of letters) if (s.secretIds?.[letter]) ids[letter] = s.secretIds[letter];
    if (!Object.keys(ids).length) throw new Error('등록된 키가 없습니다');
    const res = await fetch(`${PLUGIN_BASE}/quota`, {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ ids }),
    });
    if (res.status === 404) throw new Error('서버 플러그인이 없습니다 (plugins 폴더 설치 + config.yaml의 enableServerPlugins: true 확인)');
    if (!res.ok) throw new Error(`서버 플러그인 오류 HTTP ${res.status}`);
    return res.json();
}

function describeError(err) {
    if (err === 'HTTP 401') return '401 토큰 거부됨 (토큰이 틀리거나 취소됨)';
    if (err === 'HTTP 404') return '404 (코파일럿 구독 없음 또는 권한 부족)';
    if (err === 'key not found') return '실리 키 보관함에 키가 없음 (키 등록 다시)';
    return err;
}

let quotaBusy = false;
async function checkQuota({ manual = false } = {}) {
    const s = getSettings();
    if (quotaBusy) return;
    if (!manual && !s.autoQuota) return;
    quotaBusy = true;
    try {
        const l = currentLetters(s);
        const results = {};
        let data = {};
        try {
            data = await fetchQuotaFromServer([...new Set([l.main, l.ext])]);
        } catch (err) {
            console.warn('[Copilot Rotator] quota check failed', err);
            if (manual) toastr.error(`사용량 확인 실패: ${err.message ?? err}`, 'Copilot Rotator');
        }
        console.debug('[Copilot Rotator] quota', data);
        for (const letter of [l.main, l.ext]) {
            const r = data?.[letter];
            if (!r) continue;
            if (r.error) {
                if (manual) toastr.error(`${letter}: ${describeError(r.error)}`, 'Copilot Rotator');
                continue;
            }
            s.lastUsage[letter] = {
                used: r.used, name: r.name, plan: r.plan, at: Date.now(),
                remaining: typeof r.remaining === 'number' ? r.remaining : null,
                entitlement: typeof r.entitlement === 'number' ? r.entitlement : null,
                resetDate: r.resetDate ?? null,
            };
            results[letter] = r.used;
        }
        saveSettingsDebounced();
        updateStatus();

        const mainUsed = results[l.main];
        const extUsed = results[l.ext];
        if (manual && mainUsed == null && extUsed == null) {
            toastr.warning('사용량을 읽지 못했습니다. 콘솔(F12)의 [Copilot Rotator] quota 로그를 확인하세요.', 'Copilot Rotator');
        }
        if (!s.singleMode && l.main !== l.ext && typeof mainUsed === 'number' && mainUsed >= Number(s.threshold)) {
            if (typeof extUsed === 'number' && extUsed >= Number(s.threshold)) {
                // warn at most once every 6 hours
                if (manual || Date.now() - (s.bothHighWarnedAt ?? 0) > 6 * 3600 * 1000) {
                    s.bothHighWarnedAt = Date.now();
                    saveSettingsDebounced();
                    toastr.warning(`${l.main}, ${l.ext} 둘 다 ${s.threshold}% 이상 사용했습니다.`, 'Copilot Rotator');
                }
            } else if (s.secretIds?.[l.ext] && typeof extUsed === 'number') {
                toastr.info(`${l.main} 사용량 ${mainUsed.toFixed(0)}% → 본채팅을 ${l.ext}로 바꿉니다.`, 'Copilot Rotator');
                await swapInSet();
            }
        }
    } finally {
        quotaBusy = false;
    }
}

let quotaTimer = null;
let lastQuotaAt = 0;
function quotaIntervalMs() {
    return Math.max(1, Number(getSettings().checkMinutes) || 10) * 60 * 1000;
}
// Background tabs don't need fresh numbers; check again when the tab is visible.
function timedQuotaCheck() {
    if (document.hidden) return;
    lastQuotaAt = Date.now();
    checkQuota();
}
function startQuotaTimer() {
    if (quotaTimer) clearInterval(quotaTimer);
    quotaTimer = setInterval(timedQuotaCheck, quotaIntervalMs());
}

// ---------- UI ----------
function usageInfo(s, letter) {
    const u = s.lastUsage?.[letter];
    if (!u || typeof u.used !== 'number') return { pct: null, text: '—', time: '' };
    return { pct: u.used, text: `${u.used.toFixed(0)}%`, time: new Date(u.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) };
}

function renderSlot(role, letter) {
    const s = getSettings();
    const u = usageInfo(s, letter);
    const $row = $(`#cr_row_${role}`);
    $row.find('.cr-letter').text(letter);
    $row.find('.cr-pct').text(u.text);
    const width = u.pct === null ? 0 : Math.min(100, u.pct);
    const level = u.pct === null ? '' : u.pct >= Number(s.threshold) ? 'hot' : u.pct >= Number(s.threshold) * 0.75 ? 'warm' : 'ok';
    $row.find('.cr-bar-fill').css('width', `${width}%`).attr('data-level', level);
    $row.attr('title', u.time ? `마지막 확인 ${u.time} · 누르면 자세히` : '아직 확인 안 함');
    const d = s.lastUsage?.[letter];
    const fmt = n => Number(n).toLocaleString();
    let detail = '아직 확인 안 함';
    if (d && typeof d.used === 'number') {
        const amount = typeof d.remaining === 'number' && typeof d.entitlement === 'number'
            ? `남음 ${fmt(d.remaining)} / 전체 ${fmt(d.entitlement)}` : '남은 양 정보 없음';
        const reset = d.resetDate ? ` · 초기화 ${new Date(d.resetDate).toLocaleDateString()}` : '';
        detail = `${labelOf(letter)}: ${amount} (${d.used.toFixed(1)}% 사용)${d.plan ? ' · ' + d.plan : ''}${reset} · ${u.time} 확인`;
    }
    $(`#cr_detail_${role}`).text(detail);
}

// Which key main chat REALLY uses right now.
// Custom source with a credential binding → the bound id; otherwise the active key.
async function readMainKeyId() {
    const cc = SillyTavern.getContext().chatCompletionSettings;
    const cred = cc?.custom_provider_state?.active?.credential;
    if (cred?.mode === 'reference' && cred.id) return { id: cred.id, how: 'bound' };
    if (cred?.mode === 'legacy-custom' && cred.id) return { id: cred.id, how: 'legacy' };
    // Newer ST: an unbound Custom connection does NOT fall back to the active key.
    if (cc?.chat_completion_source === 'custom' && cc?.custom_provider_state && (!cred || cred.mode === 'unbound' || cred.mode === 'none')) {
        return { id: null, how: 'unbound' };
    }
    const state = await secretsApi('read');
    const active = (state?.[SECRET_KEY] ?? []).find(e => e.active);
    return { id: active?.id ?? null, how: 'active' };
}

let mainCheck = { text: '확인 전', ok: null };
let verifying = false;
let lastFixAt = 0; // avoid fix loops if re-binding keeps failing
// Compare the real main-chat key with what the rotator expects; fix once if they differ.
async function verifyMain({ fix = false } = {}) {
    if (verifying) return;
    verifying = true;
    try {
        const s = getSettings();
        if (!isCustomMain()) {
            mainCheck = { text: '코파일럿 연결 아님 (건드리지 않음)', ok: null };
            return;
        }
        const want = currentLetters(s).main;
        let { id } = await readMainKeyId();
        let letter = LETTERS.find(x => s.secretIds?.[x] === id);
        // User deliberately loaded the extension-slot profile into main chat: leave it alone.
        const cm = extensionSettings.connectionManager;
        const selected = cm?.profiles?.find(x => x.id === cm.selectedProfile);
        if (selected && selected.name === s.extSlot) {
            mainCheck = { text: `"${s.extSlot}" 프로필 사용 중 (${letter ? labelOf(letter) : '키 없음'})`, ok: null };
            return;
        }
        if (fix && letter !== want && s.secretIds?.[want] && Date.now() - lastFixAt > 15000) {
            lastFixAt = Date.now();
            console.warn(`[Copilot Rotator] main chat uses ${letter ?? id}, expected ${want} → re-binding`);
            await bindMainKey(s.secretIds[want]);
            await refreshSecretUi();
            reconnect();
            ({ id } = await readMainKeyId());
            letter = LETTERS.find(x => s.secretIds?.[x] === id);
        }
        mainCheck = letter
            ? { text: labelOf(letter), ok: letter === want }
            : { text: id ? '등록 안 된 키' : '선택된 키 없음', ok: false };
    } catch (err) {
        console.warn('[Copilot Rotator] verifyMain failed', err);
        mainCheck = { text: '확인 실패', ok: false };
    } finally {
        verifying = false;
        updateStatus();
    }
}

function slotBinding(s) {
    const slot = extensionSettings.connectionManager?.profiles?.find(p => p.name === s.extSlot);
    if (!slot) return { text: `"${s.extSlot}" 프로필 없음`, ok: false };
    if (!isCopilotProfile(slot)) return { text: '코파일럿 연결 아님 (건드리지 않음)', ok: true, other: true };
    const cred = slot['custom-connection']?.credential;
    // legacy-custom carries its own id in current ST, so treat it like a pinned key.
    if (cred?.mode === 'legacy-custom' && !cred.id) return { text: '활성 키를 따라감 (본채팅과 같음)', ok: false };
    const id = cred?.id ?? slot['secret-id'];
    const letter = LETTERS.find(x => s.secretIds?.[x] && s.secretIds[x] === id);
    if (!letter) return { text: id ? '등록 안 된 키' : '키 지정 없음', ok: false };
    return { text: labelOf(letter), ok: true, letter };
}

function updateStatus() {
    const s = getSettings();
    const l = currentLetters(s);
    $('#cr_set_pill').text(s.period === 'ab' ? 'A / B 세트' : 'C / D 세트');
    $('#cr_swapped_pill').toggle(!!s.swapped && !s.singleMode);
    $('#cr_mode').text(s.singleMode ? '78' : '100')
        .attr('title', s.singleMode
            ? '지금: Max 모드 (A·C만, 세트마다 Max 1개). 누르면 Pro+ 모드(세트마다 2개)로'
            : '지금: Pro+ 모드 (세트마다 2개). 누르면 Max 모드(A·C만)로');
    $('#cr_swap').toggle(!s.singleMode);
    // One account: one usage row is enough
    $('#cr_row_ext').toggle(!s.singleMode);
    if (s.singleMode) $('#cr_detail_ext').hide();
    $('#cr_label_main').text(s.singleMode ? '사용량' : '본채팅');
    $('.cr-actions').toggleClass('cr-odd', !s.singleMode);
    for (const x of ['B', 'D']) {
        $(`#cr_token${x}`).closest('.cr-field').toggle(!s.singleMode);
        $(`#cr_hint${x}`).toggle(!s.singleMode);
    }
    $('#cr_autoQuota').siblings('span').text(s.singleMode ? '사용량 자동 확인' : '사용량 자동 확인 후 맞바꾸기');
    $('#cr_label_ext').text(s.extSlot);
    renderSlot('main', l.main);
    renderSlot('ext', l.ext);
    for (const x of LETTERS) {
        const pend = pendingTokens[x];
        const plan = s.lastUsage?.[x]?.plan;
        $(`#cr_hint${x}`).text(pend ? `입력됨 ${maskToken(pend)} — "키 등록"을 눌러 저장` : s.secretIds?.[x] ? `✓ 등록됨 (${labelOf(x)})${plan ? ' · ' + plan : ''}` : '미등록');
    }
    const b = slotBinding(s);
    // one-account setup (ext key empty): any registered key on the profile is fine
    const match = b.ok && (b.other || b.letter === l.ext || !s.secretIds?.[l.ext]);
    $('#cr_bind').text(`${s.extSlot} 프로필 실제 키: ${b.text}`).attr('data-ok', match ? '1' : '0');
    $('#cr_bind_main').text(`본채팅 실제 키: ${mainCheck.text}`).attr('data-ok', mainCheck.ok === null ? '' : mainCheck.ok ? '1' : '0');
    // Compact view: settings hidden; key lines only appear when something is wrong
    $('#cr_more').toggle(!!s.showSettings);
    $('#cr_gear').toggleClass('on', !!s.showSettings);
    $('#cr_bind_main').toggle(!!s.showSettings || mainCheck.ok === false);
    $('#cr_bind').toggle(!!s.showSettings || !match);
    const chips = activeLetters(s).map(x => `<span class="cr-chip ${s.secretIds?.[x] ? 'on' : ''}">${x}</span>`).join('');
    $('#cr_chips').html(chips);
}

function buildUi() {
    const s = getSettings();
    const tokenRow = (letter) => `
        <label class="cr-field" for="cr_token${letter}">
            <span class="cr-field-label">${letter}</span>
            <input id="cr_token${letter}" class="text_pole" type="password" autocomplete="off" placeholder="gho_...">
            <button type="button" class="menu_button cr-mini cr-issue" data-letter="${letter}" title="${letter} 토큰 발급"><i class="fa-solid fa-key"></i></button>
        </label>
        <div class="cr-token-hint" id="cr_hint${letter}"></div>`;
    const slotRow = (role, label) => `
        <div id="cr_row_${role}" class="cr-slot">
            <span class="cr-slot-label" id="cr_label_${role}">${label}</span>
            <span class="cr-letter">?</span>
            <div class="cr-bar"><div class="cr-bar-fill"></div></div>
            <span class="cr-pct">—</span>
        </div>`;

    const html = `
    <div id="copilot_rotator_settings" class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>Copilot Rotator</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="cr-card">
                <div class="cr-card-head">
                    <span id="cr_set_pill" class="cr-pill"></span>
                    <span id="cr_swapped_pill" class="cr-pill cr-pill-alt">맞바꿈</span>
                    <span class="cr-spacer"></span>
                    <span id="cr_chips" class="cr-chips" title="키 등록 상태"></span>
                    <button id="cr_quota" type="button" class="cr-mode cr-refresh" title="사용량 확인"><i class="fa-solid fa-rotate-right"></i></button>
                    <button id="cr_mode" type="button" class="cr-mode"></button>
                    <button id="cr_gear" type="button" class="cr-mode cr-refresh" title="설정 보이기/숨기기"><i class="fa-solid fa-gear"></i></button>
                </div>
                ${slotRow('main', '본채팅')}
                <div id="cr_detail_main" class="cr-detail" style="display:none"></div>
                ${slotRow('ext', '확장용')}
                <div id="cr_detail_ext" class="cr-detail" style="display:none"></div>
                <div id="cr_bind_main" class="cr-bind"></div>
                <div id="cr_bind" class="cr-bind"></div>
                <div id="cr_recent" class="cr-recent" style="display:none"></div>
            </div>

            <div id="cr_more">
            <div class="cr-manage">
                    <div class="cr-actions">
                        <button id="cr_swap" class="menu_button cr-btn" type="button"><i class="fa-solid fa-right-left"></i><span>맞바꾸기</span></button>
                        <button id="cr_switch" class="menu_button cr-btn" type="button"><i class="fa-solid fa-layer-group"></i><span>세트 전환</span></button>
                        <button id="cr_apply" class="menu_button cr-btn" type="button"><i class="fa-solid fa-rotate"></i><span>다시 적용</span></button>
                        <a class="menu_button cr-btn cr-link" href="${GITHUB_BILLING_URL}" target="_blank" rel="noopener"><i class="fa-solid fa-id-card"></i><span>구독 관리</span></a>
                        <a class="menu_button cr-btn cr-link" href="${GITHUB_PAY_URL}" target="_blank" rel="noopener"><i class="fa-solid fa-chart-column"></i><span>크레딧 사용 내역</span></a>
                    </div>
            </div>

            <details class="cr-section">
                <summary><i class="fa-solid fa-key"></i> 토큰 · 키 등록</summary>
                <div class="cr-section-body">
                    <div class="cr-tokens">
                        ${tokenRow('A')}${tokenRow('B')}${tokenRow('C')}${tokenRow('D')}
                    </div>
                    <div id="cr_issue_box" class="cr-issue-box" style="display:none"></div>
                    <button id="cr_register" class="menu_button cr-btn cr-btn-wide" type="button"><i class="fa-solid fa-floppy-disk"></i><span>키 등록</span></button>
                    <p class="cr-note">🔑: 발급 후 바로 등록 · 직접 붙여넣었다면 "키 등록"</p>
                    <p class="cr-note"><a href="https://github.com/settings/applications" target="_blank" rel="noopener">토큰 완전히 취소 (GitHub)</a> — 로그인된 계정의 토큰 전부와 VS Code 로그인까지 무효가 됩니다.</p>
                </div>
            </details>

            <details class="cr-section">
                <summary><i class="fa-solid fa-plug"></i> 연결 정보 (복사용)</summary>
                <div class="cr-section-body">
                    <div class="cr-copy-label">사용자 정의 엔드포인트 (기본 URL)</div>
                    <div class="cr-copy-row">
                        <code class="cr-copy-text">${COPILOT_URL}</code>
                        <button type="button" class="menu_button cr-mini" data-copy="${COPILOT_URL}" title="복사"><i class="fa-solid fa-copy"></i></button>
                    </div>
                    <label class="checkbox_label cr-check"><input id="cr_injectHeaders" type="checkbox"><span>코파일럿 헤더 자동으로 달기 (본채팅·확장 전부)</span></label>
                    <div class="cr-inline">
                        <span>VS Code 버전</span><input id="cr_editorVersion" class="text_pole" type="text" style="width:7em">
                    </div>
                    <p class="cr-note">최신 모델이 model_not_supported로 막히면 버전 숫자만 올리세요.</p>
                    <div id="cr_manual_headers">
                        <div class="cr-copy-label">자동 달기를 끈 경우: Additional Parameters → Include Request Headers에 붙여넣기</div>
                        <div class="cr-copy-row">
                            <pre id="cr_headers_text" class="cr-copy-text"></pre>
                            <button type="button" id="cr_copy_headers" class="menu_button cr-mini" title="복사"><i class="fa-solid fa-copy"></i></button>
                        </div>
                    </div>
                    <label class="checkbox_label cr-check"><input id="cr_bindPreset" type="checkbox"><span>연결 고정 (프리셋을 바꿔도 키·주소·모델 유지)</span></label>
                    <p class="cr-note">켜면 프리셋을 바꿔도 연결이 끊기지 않습니다.</p>
                </div>
            </details>

            <details class="cr-section">
                <summary><i class="fa-solid fa-sliders"></i> 자동 설정</summary>
                <div class="cr-section-body">
                    <label class="checkbox_label cr-check"><input id="cr_autoQuota" type="checkbox"><span>사용량 자동 확인 후 맞바꾸기</span></label>
                    <div class="cr-inline">
                        <span>기준</span><input id="cr_threshold" class="text_pole" type="number" min="1" max="100"><span>%</span>
                        <span class="cr-gap"></span>
                        <span>주기</span><input id="cr_checkMinutes" class="text_pole" type="number" min="1" max="120"><span>분</span>
                    </div>
                    <label class="checkbox_label cr-check"><input id="cr_autoByDate" type="checkbox"><span>전환일 확인 후 물어보기</span></label>
                    <div class="cr-inline">
                        <span>전환일</span><input id="cr_switchDay" class="text_pole" type="number" min="2" max="28"><span>일</span>
                    </div>
                    <p class="cr-note">전환일 오전 9시(한국)부터 A/B ↔ C/D 교대</p>
                    <label class="cr-field" for="cr_extSlot">
                        <span class="cr-field-label wide">확장용 프로필</span>
                        <input id="cr_extSlot" class="text_pole" type="text">
                    </label>
                </div>
            </details>
            </div>
        </div>
    </div>`;
    $('#extensions_settings').append(html);

    for (const letter of LETTERS) {
        const key = `token${letter}`;
        $(`#cr_${key}`).val(pendingTokens[letter] ?? '').on('change', function () {
            const raw = String($(this).val());
            const clean = cleanToken(raw);
            if (clean) pendingTokens[letter] = clean; else delete pendingTokens[letter];
            $(this).val(clean);
            updateStatus();
        });
    }
    $('#cr_extSlot').val(s.extSlot).on('change', function () {
        s.extSlot = String($(this).val()).trim();
        saveSettingsDebounced();
        updateStatus();
    });
    $('#cr_autoQuota').prop('checked', s.autoQuota).on('change', function () {
        s.autoQuota = $(this).prop('checked');
        saveSettingsDebounced();
    });
    $('#cr_threshold').val(s.threshold).on('change', function () {
        s.threshold = Math.min(100, Math.max(1, Number($(this).val()) || 80));
        saveSettingsDebounced();
        updateStatus();
    });
    $('#cr_checkMinutes').val(s.checkMinutes).on('change', function () {
        s.checkMinutes = Math.min(120, Math.max(1, Number($(this).val()) || 10));
        saveSettingsDebounced();
        startQuotaTimer();
    });
    $('#cr_autoByDate').prop('checked', s.autoByDate).on('change', function () {
        s.autoByDate = $(this).prop('checked');
        saveSettingsDebounced();
    });
    $('#cr_switchDay').val(s.switchDay).on('change', function () {
        s.switchDay = Number($(this).val()) || 16;
        saveSettingsDebounced();
    });
    $('#copilot_rotator_settings').on('click', '.cr-issue', function (e) {
        e.preventDefault();
        issueToken($(this).data('letter'));
    });
    $('#copilot_rotator_settings').on('click', '[data-copy]', function (e) {
        e.preventDefault();
        navigator.clipboard?.writeText($(this).data('copy')).then(() => toastr.info('복사됨'));
    });
    // Mirror of ST's own #bind_preset_to_connection checkbox (uses ST's handler).
    const $stBind = $('#bind_preset_to_connection');
    if ($stBind.length) {
        // "연결 고정" ON = ST's binding OFF
        $('#cr_bindPreset').prop('checked', !$stBind.prop('checked')).on('change', function () {
            $stBind.prop('checked', !$(this).prop('checked')).trigger('input').trigger('change');
        });
        $stBind.on('change', () => $('#cr_bindPreset').prop('checked', !$stBind.prop('checked')));
    } else {
        $('#cr_bindPreset').closest('label').hide().next('.cr-note').hide();
    }
    $('#cr_manual_headers').toggle(!s.injectHeaders);
    $('#cr_injectHeaders').prop('checked', s.injectHeaders).on('change', function () {
        s.injectHeaders = $(this).prop('checked');
        $('#cr_manual_headers').toggle(!s.injectHeaders);
        saveSettingsDebounced();
    });
    $('#cr_headers_text').text(headersText());
    $('#cr_editorVersion').val(s.editorVersion).on('change', function () {
        s.editorVersion = String($(this).val()).replace(/^vscode\//i, '').trim() || '1.131.0';
        $(this).val(s.editorVersion);
        $('#cr_headers_text').text(headersText());
        saveSettingsDebounced();
    });
    $('#cr_copy_headers').on('click', (e) => {
        e.preventDefault();
        navigator.clipboard?.writeText(headersText()).then(() => toastr.info('헤더 복사됨'));
    });
    $('#cr_register').on('click', () => registerKeys().catch(err => toastr.error(String(err.message ?? err), 'Copilot Rotator')));
    $('#cr_gear').on('click', (e) => {
        e.preventDefault();
        s.showSettings = !s.showSettings;
        saveSettingsDebounced();
        updateStatus();
    });
    $('#cr_quota').on('click', async (e) => {
        e.preventDefault();
        const $i = $('#cr_quota i').addClass('fa-spin');
        try { await checkQuota({ manual: true }); } finally { $i.removeClass('fa-spin'); }
    });
    $('#cr_mode').on('click', async (e) => {
        e.preventDefault();
        s.singleMode = !s.singleMode;
        s.swapped = false;
        saveSettingsDebounced();
        updateStatus();
        await applyRotation({ silent: true });
    });
    $('#cr_row_main, #cr_row_ext').css('cursor', 'pointer').on('click', function () {
        $(`#cr_detail_${this.id.replace('cr_row_', '')}`).slideToggle(120);
    });
    $('#cr_swap').on('click', swapInSet);
    $('#cr_switch').on('click', switchSet);
    $('#cr_apply').on('click', () => applyRotation());
    updateStatus();
}

function registerCommands() {
    const cmds = [
        ['apiswap', swapInSet, '세트 안에서 본채팅/확장 키를 맞바꿉니다.'],
        ['apiset', switchSet, 'A/B 세트와 C/D 세트를 전환합니다.'],
        ['apiapply', () => applyRotation(), '현재 상태를 다시 적용합니다.'],
        ['apiquota', () => checkQuota({ manual: true }), '사용량을 확인하고 기준을 넘으면 맞바꿉니다.'],
    ];
    for (const [name, fn, help] of cmds) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name,
            callback: async () => { await fn(); return ''; },
            helpString: `<div>${help}</div>`,
        }));
    }
}

// Copilot headers for EVERY Copilot request (main chat, profiles, other extensions).
// Without Copilot-Integration-Id, Copilot treats the caller as "vscode-nl" and blocks newer
// models (model_not_available_for_integrator / model_not_supported). With the switch on, any
// existing Copilot-Integration-Id / Editor-Version is replaced so the version stays in one place.
function withCopilotHeaders(current) {
    const v = String(getSettings().editorVersion || '1.131.0').trim();
    const ours = { 'Copilot-Integration-Id': 'vscode-chat', 'Editor-Version': `vscode/${v}` };
    const isOurs = k => ['copilot-integration-id', 'editor-version'].includes(String(k).trim().toLowerCase());
    if (current && typeof current === 'object') {
        const kept = Object.fromEntries(Object.entries(current).filter(([k]) => !isOurs(k)));
        return { ...kept, ...ours };
    }
    const kept = String(current || '').split('\n').filter(line => line.trim() && !isOurs(line.split(':')[0]));
    return [...kept, ...Object.entries(ours).map(([k, val]) => `${k}: ${val}`)].join('\n');
}

// ---------- Recent calls: cost + cache hit, read from the response itself (no extra requests) ----------
const recentCalls = []; // newest first, max 5
const NANO_PER_CREDIT = 1e9;   // copilot_usage.total_nano_aiu → AI credits (assumed 1 AIU = 1 credit)
const USD_PER_CREDIT = 0.01;   // Pro+ $39 = 3,900 base credits

function letterForRequest(body) {
    const s = getSettings();
    const id = body?.secret_id;
    const byId = id && LETTERS.find(x => s.secretIds?.[x] === id);
    return byId || currentLetters(s).main;
}

function recordUsage(letter, data) {
    const nano = data?.copilot_usage?.total_nano_aiu;
    const prompt = data?.usage?.prompt_tokens;
    if (typeof nano !== 'number' && typeof prompt !== 'number') return;
    const cached = data?.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    recentCalls.unshift({
        letter,
        usd: typeof nano === 'number' ? (nano / NANO_PER_CREDIT) * USD_PER_CREDIT : null,
        cache: prompt > 0 ? Math.round((cached / prompt) * 100) : null,
    });
    recentCalls.length = Math.min(recentCalls.length, 5);
    renderRecentCalls();
}

// Pull usage out of a JSON body or an SSE stream (the last chunk that carries it wins).
async function readUsageFromResponse(response, stream) {
    if (!stream) return response.json();
    const text = await response.text();
    let found = null;
    for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (!payload || payload === '[DONE]' || !payload.includes('usage')) continue;
        try {
            const obj = JSON.parse(payload);
            if (obj?.usage || obj?.copilot_usage) found = { ...(found || {}), ...obj };
        } catch { /* partial chunk */ }
    }
    return found;
}

function renderRecentCalls() {
    const $box = $('#cr_recent');
    if (!$box.length) return;
    if (!recentCalls.length) { $box.hide(); return; }
    const rows = recentCalls.map(c => {
        const usd = c.usd === null ? '—' : `$${c.usd.toFixed(c.usd < 0.1 ? 3 : 2)}`;
        const cache = c.cache === null ? '—' : `${c.cache}%`;
        return `<div class="cr-call"><b>${c.letter}</b><span>${usd}</span><span>캐시 ${cache}</span></div>`;
    }).join('');
    $box.html(`<div class="cr-recent-head">최근 호출 <span>${recentOpen ? '▾' : '▸'}</span></div>`
        + `<div class="cr-recent-rows" style="${recentOpen ? '' : 'display:none'}">${rows}</div>`).show();
}

let recentOpen = false; // folded by default
$(document).on('click', '#cr_recent .cr-recent-head', () => {
    recentOpen = !recentOpen;
    renderRecentCalls();
});

function installHeaderInjector() {
    if (globalThis.__copilotRotatorFetchWrapped) return;
    globalThis.__copilotRotatorFetchWrapped = true;
    const originalFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = function (input, init) {
        let track = null;
        try {
            const url = typeof input === 'string' ? input : input?.url;
            if (url && init && typeof init.body === 'string'
                && /\/api\/backends\/chat-completions\/(generate|status)/.test(url)) {
                const body = JSON.parse(init.body);
                if (body?.chat_completion_source === 'custom' && /githubcopilot\.com/i.test(String(body.custom_url || ''))) {
                    if (getSettings().injectHeaders) {
                        body.custom_include_headers = withCopilotHeaders(body.custom_include_headers);
                        init = { ...init, body: JSON.stringify(body) };
                    }
                    if (url.includes('/generate')) track = { letter: letterForRequest(body), stream: !!body.stream };
                }
            }
        } catch (err) {
            console.debug('[Copilot Rotator] request hook skipped', err);
        }
        const result = originalFetch(input, init);
        if (track) {
            result.then(res => {
                if (!res.ok) return;
                readUsageFromResponse(res.clone(), track.stream)
                    .then(data => recordUsage(track.letter, data))
                    .catch(() => { /* not JSON or aborted */ });
            }).catch(() => {});
        }
        return result;
    };
}

(function init() {
    installHeaderInjector();
    getSettings();
    registerCommands();
    eventSource.on(event_types.APP_READY, async () => {
        buildUi();
        await checkDate();
        setInterval(() => { if (!document.hidden) checkDate(); }, 30 * 60 * 1000); // switch day while ST stays open
        startQuotaTimer();
        timedQuotaCheck();
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) return;
            checkDate();
            if (Date.now() - lastQuotaAt >= quotaIntervalMs()) timedQuotaCheck();
        });
        // Keep main chat on the expected key even if something else changes the connection.
        // Several of these events fire together on one switch, so collapse them into one check.
        await verifyMain({ fix: true });
        let recheckTimer = null;
        let needReconnect = false;
        const recheck = (reconnectToo) => {
            needReconnect ||= reconnectToo;
            clearTimeout(recheckTimer);
            recheckTimer = setTimeout(async () => {
                const doReconnect = needReconnect;
                needReconnect = false;
                await verifyMain({ fix: true });
                if (doReconnect) { lastEnsureAt = 0; ensureConnected(); }
            }, 500);
        };
        // Preset or profile switch can also leave main chat disconnected even with the right key.
        const reconnectEvents = ['OAI_PRESET_CHANGED_AFTER', 'PRESET_CHANGED', 'CONNECTION_PROFILE_LOADED'];
        for (const ev of ['MAIN_API_CHANGED', 'CHATCOMPLETION_SOURCE_CHANGED', 'SECRET_ROTATED', 'SECRET_WRITTEN', 'SETTINGS_LOADED_AFTER', ...reconnectEvents]) {
            if (event_types[ev]) eventSource.on(event_types[ev], () => recheck(reconnectEvents.includes(ev)));
        }
    });
})();

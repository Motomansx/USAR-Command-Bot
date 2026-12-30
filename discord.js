const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, MessageFlags, EmbedBuilder, AttachmentBuilder } = require('discord.js');
const noblox = require('noblox.js');
const { Pool } = require('pg');
const { createCanvas } = require('canvas');
const crypto = require('crypto');

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// GuildMessages + MessageContent: the bot reads rank requests the game posts through the #rank-requests webhook.
// MessageContent is a privileged intent: turn it on in the Discord Developer Portal → Bot → Message Content Intent.
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
const GROUP_ID = 34395815;
const OWNER_DISCORD_ID = '1192582006639448185';
const SETRANK_ROLE_ID = '1582783022846050314';
const MAIN_GUILD_ID = '1518101681072508949';
const HQ_GUILD_ID = '1543638529735786687';
const LOG_CHANNEL_ID = '1548155269001904229';
const XP_LOG_CHANNEL_ID = '1548166411266822144';

async function canUseSetRank(interaction) {
    if (interaction.user.id === OWNER_DISCORD_ID) return true;
    if (!interaction.guild) return false;

    const member = interaction.member?.roles?.cache
        ? interaction.member
        : await interaction.guild.members.fetch(interaction.user.id).catch(() => null);

    return Boolean(member?.roles?.cache?.has(SETRANK_ROLE_ID));
}

// ───────── Game bridge (Discord → Roblox via Open Cloud MessagingService) ─────────

const UNIVERSE_ID = process.env.ROBLOX_UNIVERSE_ID || '10785049264';
const API_KEY = process.env.ROBLOX_OPEN_CLOUD_KEY;
const TOPIC = 'DiscordBridge'; // must match the topic in DiscordBridgeService

// Same format DataService.Ban parses: 7D, 12H, 1W:2D ... (M = 28-day month, there is no minutes unit)
const DURATION_RE = /^\d+[WMDHSwmdhs]?(:\d+[WMDHSwmdhs]?)*$/;

const userOpt = o => o.setName('user').setDescription('Roblox username or User ID').setRequired(true);
const reasonOpt = (required = true) => o =>
    o.setName('reason').setDescription('Reason').setRequired(required).setMaxLength(200);

// ───────── UCMJ articles (same list as the game's ReplicatedStorage.Shared.UCMJ) ─────────
const UCMJ_ARTICLES = [
    ['A', 'Admin Privilege Malpractice'], ['B', 'Exploitation'], ['C', 'Accessory After the Fact'], ['D', 'Conspiracy'],
    ['E', 'Solicitation'], ['F', 'Treason'], ['G', 'Fraudulent Enlistment'], ['H', 'Unlawful Enlistment'], ['I', 'Desertion'],
    ['J', 'AWOL'], ['K-1', 'Resisting / Fleeing Arrest'], ['K-2', 'Obstruction of Justice'], ['L', 'Contempt Toward Officials'],
    ['M', 'Disrespect to Officer'], ['M-1', 'Disrespect to NCO'], ['N', 'Assault/Disobeying Officer'], ['O', 'Failure to Obey Order'],
    ['Q', 'Unlawful Detention'], ['R', 'ROE Violation'], ['S', 'Misbehaviour Before Enemy'], ['T', 'Improper Countersign Use'],
    ['U', 'Abuse of LE Privileges'], ['V-1', 'Abuse of Rank Privileges'], ['W', 'Aiding the Enemy'], ['Y-1', 'Misconduct'],
    ['Y-2', 'Conduct Unbecoming'], ['Y-3', 'Misuse of Equipment'], ['Z', 'Espionage'], ['AA-1', 'False Statement/Evidence'],
    ['AA-2', 'Slander'], ['AB', 'Neglecting Duties'], ['AD', 'Rioting Against the US'], ['AE', 'Murder'], ['AF', 'Manslaughter'],
    ['AI-1', 'Forgery'], ['AI-2', 'Selling Military Property'], ['AJ', 'Threats'], ['AK', 'False Arrest'],
    ['AL', 'Unauthorized Insignia/Uniform'], ['AM', 'Extortion'], ['AN', 'Exploiting'], ['AO', 'Attempted Murder'],
    ['AP', 'Trespassing'], ['AQ', 'Buildering'], ['AR', 'Stolen Valor'], ['AS', 'Impersonation'], ['AT', 'Creating False Doctrine'],
    ['AX', 'Misuse of Emergency Systems'],
];
const UCMJ_BY_KEY = new Map(UCMJ_ARTICLES.map(([code, title]) => [code.replace(/-/g, '').toUpperCase(), { code, title }]));
// "AE O R" / "AE, O, R" / "Article AE + K-1" -> { label: "Article AE, O, R", list: [...] } ; throws on unknown codes
function parseCharges(text) {
    const cleaned = String(text || '').replace(/articles?/gi, ' ').replace(/\bart\.?(?=\s)/gi, ' ');
    const tokens = cleaned.match(/[A-Za-z0-9-]+/g) || [];
    const list = [], bad = [];
    for (const t of tokens) {
        const hit = UCMJ_BY_KEY.get(t.replace(/-/g, '').toUpperCase());
        if (!hit) { bad.push(t); continue; }
        if (!list.some(x => x.code === hit.code) && list.length < 8) list.push(hit);
    }
    if (bad.length) throw new Error(`Not a UCMJ article: ${bad.join(', ')}. Use codes like AE O R (see the list in autocomplete).`);
    if (!list.length) throw new Error('Give at least one UCMJ article, e.g. AE O R');
    return { label: `Article ${list.map(x => x.code).join(', ')}`, list };
}

const gameCommand = new SlashCommandBuilder()
    .setName('game')
    .setDescription('Issue moderation actions inside the Roblox game')
    .addSubcommand(s => s.setName('ban').setDescription('Ban a player from the game')
        .addStringOption(userOpt)
        .addStringOption(reasonOpt())
        .addStringOption(o => o.setName('duration')
            .setDescription('e.g. 7D, 12H, 1W:2D (M = 28-day month). Leave blank for permanent')))
    .addSubcommand(s => s.setName('unban').setDescription('Lift a player\'s in-game ban')
        .addStringOption(userOpt))
    .addSubcommand(s => s.setName('blacklist').setDescription('Permanently blacklist a player from the game')
        .addStringOption(userOpt)
        .addStringOption(reasonOpt()))
    .addSubcommand(s => s.setName('unblacklist').setDescription('Remove a player from the game blacklist')
        .addStringOption(userOpt))
    .addSubcommand(s => s.setName('warrant').setDescription('Issue an arrest warrant on a player')
        .addStringOption(userOpt)
        .addStringOption(o => o.setName('charges').setDescription('UCMJ articles, e.g. AE O R (the arrest will be for exactly these)')
            .setRequired(true).setMaxLength(60).setAutocomplete(true)))
    .addSubcommand(s => s.setName('clearwarrant').setDescription('Clear a player\'s warrant')
        .addStringOption(userOpt))
    .addSubcommand(s => s.setName('kick').setDescription('Kick a player from whatever server they\'re in')
        .addStringOption(userOpt)
        .addStringOption(reasonOpt()))
    .addSubcommand(s => s.setName('fling').setDescription('Fling a player across the map')
        .addStringOption(userOpt)
        .addIntegerOption(o => o.setName('power').setDescription('Strength 10-1000 (default 150)')
            .setMinValue(10).setMaxValue(1000)))
    .addSubcommand(s => s.setName('restart').setDescription('Restart game servers (players get a countdown, then rejoin)')
        .addIntegerOption(o => o.setName('delay').setDescription('Seconds of warning (0-300, default 30)')
            .setMinValue(0).setMaxValue(300))
        .addStringOption(o => o.setName('server').setDescription('Specific server JobId (leave blank for ALL servers)'))
        .addStringOption(reasonOpt(false)));

const STYLE = {
    ban:          { title: '🔨 Game Ban Issued',        color: 0xE74C3C },
    unban:        { title: '✅ Game Ban Lifted',         color: 0x2ECC71 },
    blacklist:    { title: '⛔ Game Blacklist Issued',   color: 0x992D22 },
    unblacklist:  { title: '✅ Game Blacklist Removed',  color: 0x2ECC71 },
    warrant:      { title: '🚨 Warrant Issued',          color: 0xE67E22 },
    clearwarrant: { title: '📄 Warrant Cleared',         color: 0x3498DB },
    kick:         { title: '👢 Player Kicked',           color: 0xF1C40F },
    fling:        { title: '💫 Player Flung',            color: 0x1ABC9C },
    restart:      { title: '🔄 Server Restart Triggered', color: 0x9B59B6 },
};

// ───────── Open Cloud transport ─────────
// Retrying is safe for both calls we make:
//   • queue write  — entryKey is a fresh UUID, so a retry stores the same payload again
//   • live publish — DiscordBridgeService dedupes by `id` (its `handled` table)

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function postJson(url, body, { headers = {}, tries = 3 } = {}) {
    let lastError;

    for (let attempt = 1; attempt <= tries; attempt++) {
        let res;
        try {
            res = await fetch(url, {
                method: 'POST',
                headers: { 'x-api-key': API_KEY, 'Content-Type': 'application/json', ...headers },
                body,
            });
        } catch (err) {
            lastError = new Error(`Network error: ${err.message}`);
            lastError.status = 0;
            if (attempt === tries) break;
            await sleep(400 * attempt);
            continue;
        }

        if (res.ok) return res;

        const detail = (await res.text().catch(() => '')).slice(0, 300);
        lastError = new Error(`Roblox API ${res.status}: ${detail || res.statusText}`);
        lastError.status = res.status;
        lastError.detail = detail;

        if (!RETRY_STATUSES.has(res.status) || attempt === tries) break;

        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 400 * attempt);
    }

    throw lastError;
}

async function publish(payload) {
    const message = JSON.stringify(payload);
    if (Buffer.byteLength(message) > 950) throw new Error('Command too large for MessagingService (1 KB limit).');

    // Group-owned API keys are refused by the old v1 messaging endpoint ("User cannot manage universe"),
    // so publish through the Open Cloud v2 endpoint first and only fall back to v1 for older user keys.
    try {
        await postJson(
            `https://apis.roblox.com/cloud/v2/universes/${UNIVERSE_ID}:publishMessage`,
            JSON.stringify({ topic: TOPIC, message })
        );
    } catch (e) {
        if (e.status !== 404 && e.status !== 400) throw e;
        await postJson(
            `https://apis.roblox.com/messaging-service/v1/universes/${UNIVERSE_ID}/topics/${TOPIC}`,
            JSON.stringify({ message })
        );
    }
}

// ───────── Rank signal ─────────
// Every time the bot changes someone's rank in the main group (BCT queue, Rank Console, /rank, /promote, ...)
// it tells the game "this player was ranked", so the server they're in refreshes their tag, team and
// rank tabs on the spot — no rejoin needed. Done by wrapping noblox.setRank once, so every command gets it.
let groupRolesCache = null;
async function groupRoleName(rank) {
    if (!groupRolesCache) groupRolesCache = await noblox.getRoles(GROUP_ID).catch(() => null);
    const role = (groupRolesCache || []).find(r => r.rank === Number(rank));
    return role ? role.name : null;
}
async function sendRankSignal(userId, rank) {
    if (!API_KEY) return;
    const payload = { id: crypto.randomUUID(), action: 'refreshrank', userId: Number(userId), rank: Number(rank), by: 'Rank bot' };
    const role = await groupRoleName(rank);
    if (role) payload.role = role;
    try {
        await publish(payload);
        console.log(`[Rank Signal] told the game ${userId} is now rank ${rank}`);
    } catch (err) {
        console.error(`[Rank Signal] couldn't reach the game for ${userId}: ${err.message}`);
    }
}
const _setRank = noblox.setRank.bind(noblox);
noblox.setRank = async (groupId, userId, rank, ...rest) => {
    const result = await _setRank(groupId, userId, rank, ...rest);
    if (Number(groupId) === GROUP_ID) {
        // noblox may return the new role object; use its rank if it did
        const newRank = result && typeof result === 'object' && result.rank != null ? result.rank : rank;
        sendRankSignal(userId, newRank).catch(() => {});
    }
    return result;
};

// Commands that must still apply when no server is online are also saved to a DataStore queue.
// Servers drain it when they start up (and once a minute) — see DiscordBridgeService.
const QUEUEABLE = new Set(['ban', 'unban', 'blacklist', 'unblacklist', 'warrant', 'clearwarrant']);
const QUEUE_STORE = 'DiscordPending_v1';

// The key can't create new entries in DiscordPending_v1 (Roblox answers INSUFFICIENT_SCOPE), but it can
// write RankRequests_v1. So offline commands go into ONE entry there ("BridgeQueue": { [id]: payload }),
// which every game server drains (DiscordBridgeService). One server claims each command, runs it, removes it.
const BRIDGE_QUEUE_STORE = 'RankRequests_v1';
const BRIDGE_QUEUE_KEY = 'BridgeQueue';
async function queueCommand(payload) {
    await dsUpdate(BRIDGE_QUEUE_STORE, BRIDGE_QUEUE_KEY, old => {
        const map = old && typeof old === 'object' && !Array.isArray(old) ? old : {};
        const cutoff = Math.floor(Date.now() / 1000) - 7 * 86400;      // drop week-old leftovers
        for (const [k, v] of Object.entries(map)) if (!v || (Number(v.ts) || 0) < cutoff) delete map[k];
        map[String(payload.id)] = { ...payload, ts: Number(payload.ts) || Math.floor(Date.now() / 1000) };
        return map;
    });
}

// ───────── Open Cloud DataStore helpers (warrant database + rank requests) ─────────
// The API key needs Data Stores: read entry, write entry, delete entry and list entry keys
// for universe ROBLOX_UNIVERSE_ID.

const DS_BASE = `https://apis.roblox.com/datastores/v1/universes/${UNIVERSE_ID}/standard-datastores/datastore`;

async function dsRequest(method, path, { body, headers = {}, tries = 3 } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= tries; attempt++) {
        let res;
        try {
            res = await fetch(`${DS_BASE}${path}`, {
                method,
                headers: { 'x-api-key': API_KEY, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
                body,
            });
        } catch (err) {
            lastError = new Error(`Network error: ${err.message}`);
            lastError.status = 0;
            if (attempt === tries) break;
            await sleep(400 * attempt);
            continue;
        }
        if (res.ok || res.status === 404) return res;
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        lastError = new Error(`Roblox DataStore ${res.status}: ${detail || res.statusText}`);
        lastError.status = res.status;
        if (!RETRY_STATUSES.has(res.status) || attempt === tries) break;
        await sleep(400 * attempt);
    }
    throw lastError;
}

const q = (store, key) => `?datastoreName=${encodeURIComponent(store)}&entryKey=${encodeURIComponent(key)}`;

// returns { value, version } or { value: null, version: null } when the key doesn't exist
async function dsGet(store, key) {
    const res = await dsRequest('GET', `/entries/entry${q(store, key)}`);
    if (res.status === 404) return { value: null, version: null };
    const raw = await res.text();
    let value = null;
    try { value = raw ? JSON.parse(raw) : null; } catch { value = null; }
    if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* plain string value */ } }
    return { value, version: res.headers.get('roblox-entry-version') };
}

async function dsSet(store, key, value, matchVersion) {
    const body = JSON.stringify(value);
    const md5 = crypto.createHash('md5').update(body).digest('base64');
    const extra = matchVersion ? `&matchVersion=${encodeURIComponent(matchVersion)}` : '';
    await dsRequest('POST', `/entries/entry${q(store, key)}${extra}`, { body, headers: { 'content-md5': md5 }, tries: 1 });
}

async function dsDelete(store, key) {
    await dsRequest('DELETE', `/entries/entry${q(store, key)}`);
}

async function dsListKeys(store, limit = 50) {
    const res = await dsRequest('GET', `/entries?datastoreName=${encodeURIComponent(store)}&limit=${limit}`);
    if (res.status === 404) return [];
    const data = await res.json();
    return (data.keys || []).map(k => k.key);
}

// Read-modify-write with a version check, so a server editing the same list at the same time isn't overwritten.
async function dsUpdate(store, key, transform, tries = 4) {
    for (let attempt = 1; attempt <= tries; attempt++) {
        const { value, version } = await dsGet(store, key);
        const next = transform(value);
        try {
            await dsSet(store, key, next, version);
            return next;
        } catch (err) {
            if ((err.status === 409 || err.status === 412) && attempt < tries) { await sleep(300 * attempt); continue; }
            throw err;
        }
    }
}

// ───────── Saved warrant database (same store the game's RecordsService uses) ─────────
// One entry "Active" in MPC_Warrants_v1 holds every live warrant keyed by UserId:
//   { "<userId>": { Name, Reason, Officer, Time } }
// Writing here means the warrant exists even when no server is running and the player is offline;
// every server picks it up within a minute and applies it the moment the player joins.
const WARRANT_STORE = 'MPC_Warrants_v1';
const WARRANT_KEY = 'Active';

// The game stores the warrant list as a Lua table. An EMPTY Lua table comes back from Roblox as a JSON array ([]),
// and setting list["2628388452"] on an array makes it billions long (that was the "Invalid string length" crash).
// Always work on a plain object keyed by UserId.
function asWarrantMap(old) {
    if (!old || typeof old !== 'object') return {};
    if (Array.isArray(old)) {
        const map = {};
        old.forEach((v, i) => { if (v && typeof v === 'object') map[String(i + 1)] = v; });
        return map;
    }
    return old;
}

async function saveWarrantToDatabase(userId, username, reason, officer) {
    await dsUpdate(WARRANT_STORE, WARRANT_KEY, old => {
        const list = asWarrantMap(old);
        list[String(userId)] = { Name: username, Reason: reason || 'N/A', Officer: `${officer} (Discord)`, Time: Math.floor(Date.now() / 1000) };
        return list;
    });
}

async function clearWarrantFromDatabase(userId) {
    let existed = false;
    await dsUpdate(WARRANT_STORE, WARRANT_KEY, old => {
        const list = asWarrantMap(old);
        existed = Boolean(list[String(userId)]);
        delete list[String(userId)];
        return list;
    });
    return existed;
}

// ───────── Roblox platform ban (user restrictions) ─────────
// Lifts a ban that was put on Roblox's own ban list (Players:BanAsync). Needs the API key permission
// "user-restrictions": universe.user-restriction:read + universe.user-restriction:write for Game Demo.
async function liftRobloxBan(userId) {
    const url = `https://apis.roblox.com/cloud/v2/universes/${UNIVERSE_ID}/user-restrictions/${userId}?updateMask=gameJoinRestriction`;
    const res = await fetch(url, {
        method: 'PATCH',
        headers: { 'x-api-key': API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameJoinRestriction: { active: false } }),
    });
    if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        const err = new Error(`Roblox ${res.status}: ${detail || res.statusText}`);
        err.status = res.status;
        throw err;
    }
}

// ───────── Ban records (same format the game's BanService uses) ─────────
const BAN_STORE = 'GameBans_v1';
const BAN_UNITS = { S: 1, MIN: 60, H: 3600, D: 86400, W: 604800, M: 2592000, MO: 2592000, Y: 31536000 };
function parseBanDuration(value) {
    if (value == null || value === '') return null;
    const v = String(value).toUpperCase().replace(/\s/g, '');
    if (['PERM', 'PERMANENT', '0', '-1'].includes(v)) return null;
    let total = 0, matched = false;
    for (const m of v.matchAll(/(\d+)([A-Z]*)/g)) {
        matched = true;
        const unit = m[2] || 'S';
        const mult = BAN_UNITS[unit] || BAN_UNITS[unit[0]];
        if (!mult) throw new Error(`Couldn't read the ban length "${value}". Use like 7D, 12H, 1W:2D or perm`);
        total += Number(m[1]) * mult;
    }
    if (!matched || total <= 0) throw new Error(`Couldn't read the ban length "${value}". Use like 7D, 12H, 1W:2D or perm`);
    return Math.min(total, 365 * 86400);
}
async function saveBanRecord(userId, action, reason, by, duration) {
    const now = Math.floor(Date.now() / 1000);
    const seconds = action === 'ban' ? parseBanDuration(duration) : null;
    let wasActive = false;
    await dsUpdate(BAN_STORE, String(userId), old => {
        const entry = old && typeof old === 'object' && !Array.isArray(old) ? old : {};
        entry.History = Array.isArray(entry.History) ? entry.History : [];
        wasActive = entry.Active === true && (!entry.Expires || now < entry.Expires);
        const who = `${by} (Discord)`;
        if (action === 'ban') {
            entry.Active = true;
            entry.Reason = (reason || 'N/A').slice(0, 200);
            entry.By = who;
            entry.Time = now;
            if (seconds) entry.Expires = now + seconds; else delete entry.Expires;
            entry.History.unshift({ Action: 'BAN', Reason: entry.Reason, By: who, Time: now, Expires: entry.Expires });
        } else {
            entry.Active = false;
            entry.History.unshift({ Action: 'UNBAN', By: who, Time: now });
        }
        entry.History = entry.History.slice(0, 25);
        return entry;
    });
    if (action === 'ban') return seconds ? `Banned for ${Math.round(seconds / 3600 * 10) / 10}h — blocked on join in every server, even if none are running` : 'Permanent ban — blocked on join in every server, even if none are running';
    return wasActive ? 'Unbanned — they can join right now, no server needed' : 'They had no active ban record (cleared any old ones too) — they can join';
}

// Turns the real HTTP status into a one-line cause, instead of always blaming permissions.
function describeQueueFailure(err) {
    switch (err && err.status) {
        case 401: return 'API key rejected (bad key or IP allowlist)';
        case 403: return `Roblox refused the save (403): ${String((err && (err.detail || err.message)) || '').slice(0, 160)}`;
        case 404: return `Data Store API unreachable for universe ${UNIVERSE_ID}`;
        case 409: return 'queue entry already exists';
        case 429: return 'Roblox rate limit — try again in a moment';
        default: return (err && err.message) || 'unknown error';
    }
}

async function handleGameCommand(interaction, { logChannel } = {}) {
    await interaction.deferReply();
    const action = interaction.options.getSubcommand();

    try {
        if (!API_KEY) throw new Error('ROBLOX_OPEN_CLOUD_KEY is not set.');

        const payload = {
            id: crypto.randomUUID(),
            ts: Math.floor(Date.now() / 1000),
            action,
            by: interaction.user.username,
        };
        let reason = interaction.options.getString('reason');
        if (action === 'warrant') {
            // warrants are UCMJ articles: "AE O R" -> "Article AE, O, R" (the game arrests for exactly these)
            const parsed = parseCharges(interaction.options.getString('charges') || reason);
            reason = parsed.label;
            payload.charges = parsed.list.map(x => x.code);
        }
        if (reason) payload.reason = reason;

        const style = STYLE[action];
        const embed = new EmbedBuilder()
            .setTitle(style.title)
            .setColor(style.color)
            .addFields({ name: 'Issued By', value: `<@${interaction.user.id}>`, inline: true })
            .setTimestamp();

        if (action === 'restart') {
            payload.delay = interaction.options.getInteger('delay') ?? 30;
            const rawServer = (interaction.options.getString('server') || '').trim();
            const jobId = rawServer && rawServer.toLowerCase() !== 'all' ? rawServer : null;
            if (jobId) payload.jobId = jobId;
            embed.addFields(
                { name: 'Scope', value: jobId ? `Server \`${jobId}\`` : 'All servers', inline: true },
                { name: 'Warning', value: `${payload.delay}s`, inline: true }
            );
        } else {
            const input = interaction.options.getString('user').trim();
            const userId = /^\d+$/.test(input) ? parseInt(input, 10) : await noblox.getIdFromUsername(input);
            if (!userId) throw new Error(`Couldn't find a Roblox user for "${input}".`);
            const username = await noblox.getUsernameFromId(userId);
            payload.userId = userId;

            embed.addFields({
                name: 'Player',
                value: `[${username}](https://www.roblox.com/users/${userId}/profile) (\`${userId}\`)`,
                inline: true,
            });

            if (action === 'ban') {
                const duration = interaction.options.getString('duration');
                if (duration) {
                    if (!DURATION_RE.test(duration) || duration.length > 24) {
                        throw new Error('Bad duration. Use units W, D, H, S (or M = 28-day month), e.g. `7D`, `12H`, `1W:2D`.');
                    }
                    payload.duration = duration;
                }
                embed.addFields({ name: 'Duration', value: duration ? duration.toUpperCase() : 'Permanent', inline: true });
            }

            if (action === 'fling') {
                const power = interaction.options.getInteger('power') ?? 150;
                payload.power = power;
                embed.addFields({ name: 'Power', value: `${power}`, inline: true });
            }
        }

        if (reason) embed.addFields({ name: 'Reason', value: reason, inline: false });

        // Bans / unbans are written straight into the game's ban records (GameBans_v1, the store the game's
        // BanService checks on every join), so they work even when no server is running.
        if (action === 'ban' || action === 'unban') {
            try {
                const r = await saveBanRecord(payload.userId, action, reason, interaction.user.username, payload.duration);
                payload.direct = true;
                embed.addFields({ name: 'Ban record', value: r, inline: false });
                if (action === 'unban') {
                    try {
                        await liftRobloxBan(payload.userId);
                        embed.addFields({ name: 'Roblox ban list', value: 'Cleared (if they were on it)', inline: false });
                    } catch (e) {
                        console.error(`[Game Bridge] Roblox ban list unban failed: ${e.message}`);
                        embed.addFields({ name: 'Roblox ban list', value: e.status === 403 || e.status === 401
                            ? 'Not cleared: add **user-restrictions** (read + write) for Game Demo to the API key'
                            : `Not cleared: ${e.message.slice(0, 150)}`, inline: false });
                    }
                }
            } catch (e) {
                console.error(`[Game Bridge] ban record write failed (${e.status ?? 'n/a'}): ${e.message}`);
                embed.addFields({ name: 'Ban record', value: `Not saved directly (${describeQueueFailure(e)}). Using the server queue instead.`, inline: false });
            }
        }

        // Warrants are written straight into the game's saved warrant database, so they don't depend on
        // a server being online or the player being in one.
        let savedToDb = null;
        let dbOk = false;
        if (action === 'warrant' || action === 'clearwarrant') {
            try {
                if (action === 'warrant') {
                    const username = await noblox.getUsernameFromId(payload.userId);
                    await saveWarrantToDatabase(payload.userId, username, reason, interaction.user.username);
                    savedToDb = 'Saved to the warrant database — active in every server and on join';
                    dbOk = true;
                } else {
                    const existed = await clearWarrantFromDatabase(payload.userId);
                    savedToDb = existed ? 'Removed from the warrant database' : 'No saved warrant was on file';
                    dbOk = true;
                }
            } catch (e) {
                // full stack in the console so we can see exactly which call failed
                console.error('[Game Bridge] warrant database write failed:', e && e.stack ? e.stack : e);
                savedToDb = `Warrant database not updated: ${describeQueueFailure(e)}`
                    + (e && !e.status && e.name ? ` (${e.name} in ${(String(e.stack || '').split('\n')[1] || '').trim().slice(0, 120)})` : '');
            }
            embed.addFields({ name: 'Database', value: savedToDb, inline: false });
        }

        let queued = false;
        let queueError = null;
        if (QUEUEABLE.has(action)) {
            try {
                await queueCommand(payload); // saved WITHOUT the q flag
                queued = true;
                payload.q = true;            // tells live servers this command is also in the queue
            } catch (e) {
                queueError = e;
                console.error(`[Game Bridge] queue write failed (${e.status ?? 'n/a'}): ${e.message}`);
            }
        }

        let live = false;
        let liveError = null;
        try {
            await publish(payload);
            live = true;
        } catch (e) {
            liveError = e;
            console.error(`[Game Bridge] live publish failed (${e.status ?? 'n/a'}): ${e.message}`);
        }

        if (!queued && !live && !dbOk) {
            throw new Error(
                `Live: ${(liveError && liveError.message) || 'n/a'} | `
                + `Queue: ${queueError ? describeQueueFailure(queueError) : 'n/a'}`
            );
        }

        let footer;
        if (!QUEUEABLE.has(action)) {
            footer = (action === 'kick' || action === 'fling')
                ? 'Sent live — applies now if the player is in a running server'
                : 'Sent to live servers — executes within a few seconds';
        } else if (queued && live) {
            footer = 'Sent live + queued — applies at the next server start if nobody is online';
        } else if (dbOk) {
            footer = live ? 'Saved + sent live' : 'Saved — every server picks it up within a minute';
        } else if (queued) {
            footer = 'No live delivery — queued, applies when a server starts';
        } else if (live) {
            footer = `Sent live only — not queued: ${describeQueueFailure(queueError)}`;
        } else {
            footer = 'Not delivered';
        }
        embed.setFooter({ text: footer });

        await interaction.editReply({ embeds: [embed] });
        if (logChannel) await logChannel.send({ embeds: [embed] }).catch(() => {});
    } catch (error) {
        console.error('[Game Bridge]', error);
        await interaction.editReply({ content: `❌ Failed to send to game: ${error.message}` });
    }
}

// ───────── In-game promotions (BCT) ─────────
// The game writes { UserId, Name, TargetRank, Reason, Time } to RankRequests_v1 (key = UserId) when a
// recruit passes BCT (hosted or Auto BCT). We poll it, rank them, log it, and delete the entry.
const RANK_REQUEST_STORE = 'RankRequests_v1';
const MAX_AUTO_RANK = 231;        // [E2] Private Second Class — the game can never ask for more than this
const RANK_POLL_MS = 30 * 1000;
let rankPollBusy = false;

// The game keeps every pending promotion in ONE entry ("Pending" in RankRequests_v1):
//   { "<userId>": { UserId, Name, TargetRank, Reason, Time, JobId } }
// so the bot only needs Read + Update on Data Stores (the same permissions the warrant database uses).
const RANK_PENDING_KEY = 'Pending';

// Who may change ranks from the in-game Rank Console (checked again here against their REAL group rank,
// so a request can never do more than the officer could do on the group page)
const RANK_CONSOLE_MIN = 245;               // O4 Major and above
const RANK_CONSOLE_NEVER = new Set([250]);  // Bots
function rankCeiling(rank) {
    if (rank >= 255) return 254;
    if (rank >= 252) return 249;            // DEV / CSM / DCG
    return rank - 1;
}

async function promoteFromRequest(req) {
    const userId = Number(req.UserId);
    const manual = req.Kind === 'Manual';
    let current = await noblox.getRankInGroup(GROUP_ID, userId);
    const username = await noblox.getUsernameFromId(userId).catch(() => req.Name || String(userId));
    let target = Number(req.TargetRank) || MAX_AUTO_RANK;
    let requesterLine = null;

    let result, ok = false;
    if (manual) {
        const requesterId = Number(req.RequesterId);
        const requesterRank = requesterId ? await noblox.getRankInGroup(GROUP_ID, requesterId) : 0;
        const requesterName = await noblox.getUsernameFromId(requesterId).catch(() => req.RequesterName || String(requesterId));
        requesterLine = `[${requesterName}](https://www.roblox.com/users/${requesterId}/profile)`;
        if (requesterRank < RANK_CONSOLE_MIN || requesterRank === 250) {
            result = 'Refused — requester is below Major';
        } else if (requesterId === userId) {
            result = 'Refused — you can\'t change your own rank';
        } else if (target > rankCeiling(requesterRank) || RANK_CONSOLE_NEVER.has(target)) {
            result = 'Refused — that rank is above what the requester can give';
        } else if (current >= requesterRank && requesterRank < 255) {
            result = 'Refused — target is the requester\'s rank or higher';
        } else if (current === 0) {
            result = 'Not in the group — skipped';
        } else if (current === target) {
            result = 'Already has that rank';
            ok = true;
        } else {
            await noblox.setRank(GROUP_ID, userId, target);
            ok = true;
        }
    } else {
        target = Math.min(target, MAX_AUTO_RANK);     // BCT can only ever ask for PV2
        if (current === 0) {
            // passed BCT but not in the group yet: accept their pending join request, then rank them
            try {
                await noblox.handleJoinRequest(GROUP_ID, userId, true);
                current = await noblox.getRankInGroup(GROUP_ID, userId);
            } catch (e) {
                console.log(`[Rank Queue] no join request to accept for ${userId}: ${e.message}`);
            }
        }
        if (current === 0) {
            result = 'Not in the group and no join request to accept — they need to request to join, then pass again or use /rank';
        } else if (current >= target) {
            result = 'Already at or above that rank — skipped';
        } else {
            await noblox.setRank(GROUP_ID, userId, target);
            ok = true;
        }
    }
    const roles = await noblox.getRoles(GROUP_ID).catch(() => []);
    const roleName = r => (roles.find(x => x.rank === r) || {}).name || `rank ${r}`;
    if (ok && !result) result = `${target > current ? 'Promoted' : 'Demoted'} to ${roleName(target)}`;
    console.log(`[Rank Queue] ${username} (${userId}): ${result}`);

    const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
    if (logChannel) {
        const thumb = await noblox.getPlayerThumbnail(userId, '420x420', 'png', false, 'Headshot').catch(() => []);
        const fields = [
            { name: 'Player', value: `[${username}](https://www.roblox.com/users/${userId}/profile) (\`${userId}\`)`, inline: false },
            { name: 'From', value: current ? roleName(current) : 'Not in group', inline: true },
            { name: 'To', value: roleName(target), inline: true },
        ];
        if (requesterLine) fields.push({ name: 'Requested by', value: requesterLine, inline: true });
        fields.push({ name: 'Reason', value: String(req.Reason || 'In-game request').slice(0, 200), inline: false });
        fields.push({ name: 'Result', value: result, inline: false });
        const embed = new EmbedBuilder()
            .setTitle(manual ? '🎖️ Rank Console' : '🎖️ In-Game Promotion')
            .setColor(ok ? 0x2ECC71 : 0xC0392B)
            .setThumbnail(thumb[0]?.imageUrl || null)
            .addFields(fields)
            .setTimestamp();
        await logChannel.send({ embeds: [embed] }).catch(() => {});
    }
    return { Ok: ok, Result: result, Time: Math.floor(Date.now() / 1000), TargetRank: target };
}

// Heartbeat the game (and Studio) can read: proves the bot is running this version and shows its last error.
const BOT_VERSION = 'rank-signal-1';
let lastStatusWrite = 0;
async function writeBotStatus(info) {
    const now = Date.now();
    if (info.Ok && !info.Processed && now - lastStatusWrite < 120000) return; // quiet polls: every 2 min
    lastStatusWrite = now;
    let cookieUser = null;
    try { const me = await noblox.getAuthenticatedUser(); cookieUser = me && (me.name || me.UserName || me.username); } catch { cookieUser = 'cookie invalid'; }
    const status = { ...info, Time: Math.floor(now / 1000), Version: BOT_VERSION, RankAccount: cookieUser };
    try { await dsSet(RANK_REQUEST_STORE, 'BotStatus', status); } catch (e) { console.error('[Rank Queue] status write failed:', e.message); }
}

// ───────── Rank requests from the game, delivered by Discord webhook ─────────
// The game posts a message through ONE private webhook (env RANK_WEBHOOK_URL, the same link that's pasted into the
// game's Webhooks module as RankBot). The message holds a JSON request:  RANKREQ {"userId":..,"rank":231,"kind":"BCT",...}
// Only messages sent by THAT webhook are trusted; everyone else posting "RANKREQ" is ignored.
const RANK_WEBHOOK_URL = process.env.RANK_WEBHOOK_URL || '';
const RANK_WEBHOOK_ID = (RANK_WEBHOOK_URL.match(/webhooks\/(\d+)\//) || [])[1] || process.env.RANK_WEBHOOK_ID || '1587558905125535744'; // #rank-requests webhook
const seenRankMessages = new Set();
// The game sends each request twice (Pending data store + webhook) with the same id: handle it once.
const handledRankIds = new Map(); // id -> time
function claimRankId(id) {
    if (!id) return true;
    const now = Date.now();
    for (const [k, t] of handledRankIds) if (now - t > 3600000) handledRankIds.delete(k);
    if (handledRankIds.has(id)) return false;
    handledRankIds.set(id, now);
    return true;
}

async function handleRankRequestMessage(message) {
    if (!RANK_WEBHOOK_ID || message.webhookId !== RANK_WEBHOOK_ID) return;
    if (seenRankMessages.has(message.id)) return;
    seenRankMessages.add(message.id);
    const m = (message.content || '').match(/RANKREQ\s*(\{[\s\S]*\})/);
    if (!m) return;
    let data;
    try { data = JSON.parse(m[1]); } catch { await message.react('❓').catch(() => {}); return; }
    // too old = a retry the game already gave up on
    if (data.t && Math.abs(Date.now() / 1000 - Number(data.t)) > 900) { await message.react('⌛').catch(() => {}); return; }
    const req = {
        UserId: Number(data.userId),
        Name: data.name,
        TargetRank: Number(data.rank),
        Reason: data.reason || (data.kind === 'BCT' ? 'Passed BCT' : 'In-game request'),
        Kind: data.kind === 'Manual' ? 'Manual' : 'BCT',
        RequesterId: data.requesterId ? Number(data.requesterId) : undefined,
        RequesterName: data.requesterName,
    };
    if (!req.UserId || !req.TargetRank) { await message.react('❓').catch(() => {}); return; }
    if (!claimRankId(data.id)) { await message.react('👍').catch(() => {}); return; } // already done from the data store
    try {
        const res = await promoteFromRequest(req);
        await message.react(res.Ok ? '✅' : '❌').catch(() => {});
        await message.reply({ content: `${res.Ok ? '✅' : '❌'} **${req.Name || req.UserId}** — ${res.Result}`, allowedMentions: { parse: [] } }).catch(() => {});
    } catch (err) {
        console.error(`[Rank Webhook] ${req.UserId} failed: ${err.message}`);
        await message.react('⚠️').catch(() => {});
        await message.reply({ content: `⚠️ Couldn't rank **${req.Name || req.UserId}**: ${String(err.message).slice(0, 300)}`, allowedMentions: { parse: [] } }).catch(() => {});
    }
}
client.on('messageCreate', message => { handleRankRequestMessage(message).catch(e => console.error('[Rank Webhook]', e.message)); });

// ───────── Game log outbox ─────────
// Discord blocks/rate-limits Roblox game servers, so the game hands its Discord logs (arrests, warrants, BCT,
// citations, rank console) to the bot through the "Outbox" entry of the GameLogs_v1 data store.
// The bot posts each one to its webhook from here, then removes it. Only discord.com webhook URLs are allowed.
const LOG_STORE = 'GameLogs_v1';
const LOG_POLL_MS = 10_000;
let logPollBusy = false, logPollWarned = false;
const postedLogIds = new Set();
async function pollLogOutbox() {
    if (logPollBusy || !API_KEY) return;
    logPollBusy = true;
    try {
        const { value } = await dsGet(LOG_STORE, 'Outbox');
        const list = Array.isArray(value) ? value : (value && typeof value === 'object' ? Object.values(value) : []);
        const done = [];
        for (const item of list) {
            if (!item || !item.Id) continue;
            if (postedLogIds.has(item.Id)) { done.push(item.Id); continue; }
            if (!/^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(String(item.Url || ''))) { done.push(item.Id); continue; }
            if (item.Time && Date.now() / 1000 - Number(item.Time) > 86400) { done.push(item.Id); continue; }
            const res = await fetch(item.Url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: item.Body });
            if (res.status === 429) {
                const wait = Number((await res.json().catch(() => ({}))).retry_after || 2);
                await sleep(Math.min(wait, 10) * 1000);
                break; // try the rest next poll
            }
            if (res.ok || (res.status >= 400 && res.status < 500)) {
                // 4xx other than 429 = bad webhook/body: drop it so it doesn't block the queue
                if (!res.ok) console.error(`[Game Logs] ${item.Log} rejected by Discord (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`);
                postedLogIds.add(item.Id);
                done.push(item.Id);
            }
            await sleep(400);
        }
        if (done.length) {
            const gone = new Set(done);
            await dsUpdate(LOG_STORE, 'Outbox', old => (Array.isArray(old) ? old : []).filter(v => v && !gone.has(v.Id)));
            if (postedLogIds.size > 2000) postedLogIds.clear();
        }
        logPollWarned = false;
    } catch (err) {
        if (!logPollWarned) {
            logPollWarned = true;
            console.error(`[Game Logs] outbox poll failed (${err.status ?? 'n/a'}): ${err.message}`);
        }
    } finally {
        logPollBusy = false;
    }
}

let rankPollWarned = false;
async function pollRankRequests() {
    if (rankPollBusy || !API_KEY) return;
    rankPollBusy = true;
    try {
        const { value } = await dsGet(RANK_REQUEST_STORE, RANK_PENDING_KEY);
        const pending = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        const done = [];
        const results = {};
        for (const [key, req] of Object.entries(pending)) {
            if (!req || !req.UserId) { done.push(key); continue; }
            if (req.Time && Date.now() / 1000 - Number(req.Time) > 86400) { done.push(key); continue; } // stale
            if (!claimRankId(req.Id)) { done.push(key); continue; }   // already done from the webhook
            try {
                results[key] = await promoteFromRequest(req);
                done.push(key);
            } catch (err) {
                // leave it so the next poll retries; record why so it can be seen from the game
                console.error(`[Rank Queue] ${req.Name || key} failed: ${err.message}`);
                if (req.Id) handledRankIds.delete(req.Id);
                results[key] = { Ok: false, Result: `Bot error: ${String(err.message).slice(0, 150)}`, Time: Math.floor(Date.now() / 1000), Retrying: true };
            }
        }
        if (done.length) {
            await dsUpdate(RANK_REQUEST_STORE, RANK_PENDING_KEY, old => {
                const map = old && typeof old === 'object' && !Array.isArray(old) ? old : {};
                for (const k of done) delete map[k];
                return map;
            });
        }
        if (Object.keys(results).length) {
            // the game reads this back to show the officer what happened; keep the last day only
            await dsUpdate(RANK_REQUEST_STORE, 'Results', old => {
                const map = old && typeof old === 'object' && !Array.isArray(old) ? old : {};
                const cutoff = Math.floor(Date.now() / 1000) - 86400;
                for (const [k, v] of Object.entries(map)) if (!v || (v.Time || 0) < cutoff) delete map[k];
                return Object.assign(map, results);
            });
        }
        rankPollWarned = false;
        await writeBotStatus({ Ok: true, Processed: done.length, Results: results });
    } catch (err) {
        if (!rankPollWarned) {
            rankPollWarned = true;
            console.error(`[Rank Queue] poll failed (${err.status ?? 'n/a'}): ${err.message} — check the API key has Data Stores Read + Update for Game Demo`);
        }
        await writeBotStatus({ Ok: false, Error: `${err.status ?? 'n/a'} ${err.message}` });
    } finally {
        rankPollBusy = false;
    }
}

// Channel Restriction IDs
const XP_CHANNEL_ID = '1526039744700743821';
const SETRANK_CHANNEL_ID = '1526041058553630730';
const BACKGROUND_CHANNEL_ID = '1548441081786663072';

client.once('clientReady', async () => {
    if (!RANK_WEBHOOK_ID) console.warn('[Rank Webhook] RANK_WEBHOOK_URL is not set — in-game rank requests will be ignored.');
    else console.log(`[Rank Webhook] listening for rank requests from webhook ${RANK_WEBHOOK_ID}`);
    console.log(`[USAR Command] Logged in as ${client.user.tag}`);

    try {
        await noblox.setCookie(process.env.ROBLOSECURITY);
        const currentUser = await noblox.getCurrentUser();
        console.log(`[USAR Command] 🟢 ACTIVE ROBLOX BOT ACCOUNT: Username -> ${currentUser.UserName} | ID -> ${currentUser.UserID}`);
    } catch (err) {
        console.error('[USAR Command] Failed to log into Roblox with cookie:', err);
    }

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS user_xp (
                discord_id VARCHAR(32) PRIMARY KEY,
                roblox_id BIGINT,
                xp INT DEFAULT 0
            );
            ALTER TABLE user_xp ADD COLUMN IF NOT EXISTS roblox_id BIGINT;

            CREATE TABLE IF NOT EXISTS xp_ranks (
                min_xp INT PRIMARY KEY,
                rank_value INT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS discharges (
                id SERIAL PRIMARY KEY,
                roblox_username VARCHAR(64),
                discord_id VARCHAR(32),
                position VARCHAR(64),
                company VARCHAR(64),
                time_logged VARCHAR(32),
                notes TEXT,
                reason TEXT,
                type VARCHAR(32)
            );

            CREATE TABLE IF NOT EXISTS awards (
                id SERIAL PRIMARY KEY,
                roblox_username VARCHAR(64),
                discord_id VARCHAR(32),
                award_name VARCHAR(128),
                category VARCHAR(64),
                reason TEXT,
                awarded_by VARCHAR(32),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE awards ADD COLUMN IF NOT EXISTS category VARCHAR(64);

            CREATE TABLE IF NOT EXISTS award_board_config (
                guild_id VARCHAR(32) PRIMARY KEY,
                channel_id VARCHAR(32),
                message_id VARCHAR(32)
            );
        `);
        console.log('[USAR Command] Database setup verified.');
    } catch (err) {
        console.error('[USAR Command] Database setup error:', err);
    }

    const commands = [
        new SlashCommandBuilder()
            .setName('setrank')
            .setDescription('Set the rank of a user in the group')
            .addStringOption(option =>
                option.setName('user').setDescription('Roblox Username or User ID').setRequired(true))
            .addStringOption(option =>
                option.setName('rank')
                    .setDescription('Select group rank from dropdown')
                    .setRequired(true)
                    .setAutocomplete(true)),
        new SlashCommandBuilder()
            .setName('givexp')
            .setDescription('Award event XP to a member')
            .addStringOption(option => option.setName('user').setDescription('Roblox Username or User ID').setRequired(true))
            .addUserOption(option => option.setName('discord').setDescription('Discord user').setRequired(true))
            .addIntegerOption(option => option.setName('amount').setDescription('Amount of XP to give').setRequired(true)),
        new SlashCommandBuilder()
            .setName('revokexp')
            .setDescription('Revoke/remove XP from a member')
            .addStringOption(option => option.setName('user').setDescription('Roblox Username or User ID').setRequired(true))
            .addUserOption(option => option.setName('discord').setDescription('Discord user').setRequired(true))
            .addIntegerOption(option => option.setName('amount').setDescription('Amount of XP to revoke').setRequired(true)),
        new SlashCommandBuilder()
            .setName('xp')
            .setDescription('View user XP profile')
            .addUserOption(option =>
                option.setName('user').setDescription('Discord user to check').setRequired(false)),
        new SlashCommandBuilder()
            .setName('xpranks')
            .setDescription('View the current rank threshold requirements'),
        new SlashCommandBuilder()
            .setName('grouproles')
            .setDescription('List all Roblox group roles and their exact rank numbers'),
        new SlashCommandBuilder()
            .setName('discharge')
            .setDescription('Log a member discharge record into the database')
            .addStringOption(option => option.setName('user').setDescription('Roblox Username or User ID').setRequired(true))
            .addUserOption(option => option.setName('discord').setDescription('Discord user').setRequired(true))
            .addStringOption(option => option.setName('position').setDescription('Position').setRequired(true))
            .addStringOption(option => option.setName('company').setDescription('Company').setRequired(true))
            .addStringOption(option => option.setName('time').setDescription('Time').setRequired(true))
            .addStringOption(option => option.setName('notes').setDescription('Additional notes').setRequired(true))
            .addStringOption(option => option.setName('reason').setDescription('Reason for discharge').setRequired(true))
            .addStringOption(option =>
                option.setName('type')
                    .setDescription('Select discharge type')
                    .setRequired(true)
                    .addChoices(
                        { name: 'Honorable', value: 'Honorable' },
                        { name: 'General', value: 'General' },
                        { name: 'Dishonorable', value: 'Dishonorable' }
                    )),
        new SlashCommandBuilder()
            .setName('updatedischarge')
            .setDescription('Update an existing discharge record type or reason')
            .addIntegerOption(option => option.setName('record_id').setDescription('The Discharge Record ID number').setRequired(true))
            .addStringOption(option =>
                option.setName('type')
                    .setDescription('New discharge type choice')
                    .setRequired(true)
                    .addChoices(
                        { name: 'Honorable', value: 'Honorable' },
                        { name: 'General', value: 'General' },
                        { name: 'Dishonorable', value: 'Dishonorable' }
                    ))
            .addStringOption(option => option.setName('reason').setDescription('New Reason update').setRequired(true)),
        new SlashCommandBuilder()
            .setName('removedischarge')
            .setDescription('Completely remove/wipe a discharge record by its ID')
            .addIntegerOption(option => option.setName('record_id').setDescription('The Discharge Record ID number to delete').setRequired(true)),
        new SlashCommandBuilder()
            .setName('viewdischarges')
            .setDescription('View all logged member discharge records')
            .addUserOption(option => option.setName('user').setDescription('Filter by specific Discord user').setRequired(false)),
        new SlashCommandBuilder()
            .setName('giveaward')
            .setDescription('Award a medal/ribbon/badge to a member')
            .addStringOption(option => option.setName('user').setDescription('Roblox Username or User ID').setRequired(true))
            .addUserOption(option => option.setName('discord').setDescription('Discord user').setRequired(true))
            .addStringOption(option => option.setName('award').setDescription('Award Name (e.g. Combat Action Badge)').setRequired(true))
            .addStringOption(option =>
                option.setName('category')
                    .setDescription('Award Category Tab')
                    .setRequired(true)
                    .addChoices(
                        { name: 'Badges Database', value: 'Badges Database' },
                        { name: 'Ribbons Database', value: 'Ribbons Database' },
                        { name: 'Foreign Awards Database', value: 'Foreign Awards Database' },
                        { name: 'Unit Awards', value: 'Unit Awards' }
                    ))
            .addStringOption(option => option.setName('reason').setDescription('Reason for award').setRequired(true)),
        new SlashCommandBuilder()
            .setName('revokeaward')
            .setDescription('Revoke an award record by ID and update the visual board')
            .addIntegerOption(option => option.setName('award_id').setDescription('The Award Record ID to remove').setRequired(true)),
        new SlashCommandBuilder()
            .setName('postawardboard')
            .setDescription('Posts the persistent live image-rendered Award Board in this channel'),
        new SlashCommandBuilder()
            .setName('background')
            .setDescription('Run a full background screening check on a member')
            .addStringOption(option =>
                option.setName('user').setDescription('Roblox Username or User ID').setRequired(true))
            .addUserOption(option =>
                option.setName('discord').setDescription('Discord user to cross-reference').setRequired(true)),
        new SlashCommandBuilder()
            .setName('auditlogs')
            .setDescription('View recent Roblox group audit logs')
            .addIntegerOption(option =>
                option.setName('limit').setDescription('Number of logs to fetch (default 10, max 50)').setRequired(false)),
        new SlashCommandBuilder()
            .setName('botaccount')
            .setDescription('Check which Roblox account the bot is currently using to rank people'),
        new SlashCommandBuilder()
            .setName('setnickname')
            .setDescription('Changes the bot nickname in this server')
            .addStringOption(option =>
                option.setName('name').setDescription('New nickname for the bot').setRequired(true)),
        gameCommand
    ].map(command => command.toJSON());

    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN);

    try {
        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commands },
        );
        console.log('[USAR Command] Slash commands registered.');
    } catch (error) {
        console.error(error);
    }

    // in-game BCT promotions
    pollRankRequests();
    setInterval(pollRankRequests, RANK_POLL_MS);
    pollLogOutbox();
    setInterval(pollLogOutbox, LOG_POLL_MS);
    console.log('[USAR Command] Rank request queue polling started.');
});

// Canvas Image Generator for Spreadsheet Grid
async function generateSpreadsheetImage() {
    const awardsRes = await pool.query('SELECT * FROM awards ORDER BY id ASC LIMIT 15');
    const awards = awardsRes.rows;

    const width = 900;
    const height = 180 + Math.max(awards.length, 1) * 35;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    // Background (Army Green Theme)
    ctx.fillStyle = '#1e382b';
    ctx.fillRect(0, 0, width, height);

    // Border Frame
    ctx.strokeStyle = '#8c8c8c';
    ctx.lineWidth = 6;
    ctx.strokeRect(15, 15, width - 30, height - 30);

    // Header Box
    ctx.fillStyle = '#14261c';
    ctx.fillRect(40, 40, width - 80, 70);
    ctx.strokeStyle = '#c0c0c0';
    ctx.lineWidth = 2;
    ctx.strokeRect(40, 40, width - 80, 70);

    // Header Text
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('ARMY QUARTERMASTER CORPS | DECORATIONS DATABASE', width / 2, 82);

    // Table Columns Header
    let startY = 135;
    ctx.fillStyle = '#2d4d3c';
    ctx.fillRect(40, startY, width - 80, 35);
    ctx.strokeRect(40, startY, width - 80, 35);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 13px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('ID', 55, startY + 22);
    ctx.fillText('ROBLOX USERNAME', 110, startY + 22);
    ctx.fillText('AWARD / DECORATION', 350, startY + 22);
    ctx.fillText('CATEGORY', 640, startY + 22);

    // Table Rows
    startY += 35;
    if (awards.length === 0) {
        ctx.fillStyle = '#3a3a3a';
        ctx.fillRect(40, startY, width - 80, 35);
        ctx.strokeRect(40, startY, width - 80, 35);
        ctx.fillStyle = '#dddddd';
        ctx.font = 'italic 13px sans-serif';
        ctx.fillText('No awards currently logged in database.', 60, startY + 22);
    } else {
        awards.forEach((a, index) => {
            const rowY = startY + (index * 35);
            ctx.fillStyle = index % 2 === 0 ? '#333b37' : '#2b332f';
            ctx.fillRect(40, rowY, width - 80, 35);
            ctx.strokeRect(40, rowY, width - 80, 35);

            ctx.fillStyle = '#ffffff';
            ctx.font = '13px sans-serif';
            ctx.fillText(`#${a.id}`, 55, rowY + 22);
            ctx.fillText(a.roblox_username || 'Unknown', 110, rowY + 22);
            ctx.fillText(a.award_name || 'N/A', 350, rowY + 22);
            ctx.fillText(a.category || 'General', 640, rowY + 22);
        });
    }

    return canvas.toBuffer();
}

async function updateAwardBoard(guild) {
    try {
        const configRes = await pool.query('SELECT channel_id, message_id FROM award_board_config WHERE guild_id = $1', [guild.id]);
        if (configRes.rows.length === 0) return;

        const { channel_id, message_id } = configRes.rows[0];
        const channel = await guild.channels.fetch(channel_id).catch(() => null);
        if (!channel) return;

        const message = await channel.messages.fetch(message_id).catch(() => null);
        if (!message) return;

        const imageBuffer = await generateSpreadsheetImage();
        const attachment = new AttachmentBuilder(imageBuffer, { name: 'decorations_database.png' });

        const embed = new EmbedBuilder()
            .setTitle('🏛️ USAR MASTER DECORATIONS SPREADSHEET BOARD')
            .setColor(0x1E4620)
            .setImage('attachment://decorations_database.png')
            .setFooter({ text: 'Live Synchronized Database • Auto-Updates on /giveaward' })
            .setTimestamp();

        await message.edit({ embeds: [embed], files: [attachment] });
    } catch (err) {
        console.error('Failed to update Image Spreadsheet Board:', err);
    }
}

client.on('interactionCreate', async interaction => {
    if (interaction.isAutocomplete()) {
        if (interaction.commandName === 'game' && interaction.options.getFocused(true).name === 'charges') {
            // suggest the next article: keep what's typed, complete the last code
            const typed = interaction.options.getFocused();
            const parts = typed.split(/[\s,+]+/);
            const last = (parts.pop() || '').toUpperCase().replace(/-/g, '');
            const before = parts.filter(Boolean).join(' ');
            const options = UCMJ_ARTICLES
                .filter(([code, title]) => !last || code.replace(/-/g, '').startsWith(last) || title.toUpperCase().includes(last))
                .slice(0, 25)
                .map(([code, title]) => {
                    const value = (before ? `${before} ${code}` : code).slice(0, 60);
                    return { name: `${value}  —  ${title}`.slice(0, 100), value };
                });
            return interaction.respond(options).catch(() => {});
        }
        if (interaction.commandName === 'setrank') {
            if (!(await canUseSetRank(interaction))) {
                return interaction.respond([]).catch(() => {});
            }
            const focusedValue = interaction.options.getFocused().toLowerCase();
            try {
                const roles = await noblox.getRoles(GROUP_ID);
                const filtered = roles
                    .filter(role => role.name.toLowerCase().includes(focusedValue))
                    .slice(0, 25);

                await interaction.respond(
                    filtered.map(role => ({ name: role.name, value: role.rank.toString() }))
                );
            } catch (err) {
                console.error('Failed to fetch autocomplete roles:', err);
            }
        }
        return;
    }

    if (!interaction.isChatInputCommand()) return;

    const { commandName } = interaction;

    if (commandName === 'setrank') {
        if (!(await canUseSetRank(interaction))) {
            return interaction.reply({ content: `🤷‍♂️`, flags: MessageFlags.Ephemeral });
        }
    } else if (interaction.user.id !== OWNER_DISCORD_ID) {
        return interaction.reply({ content: `🤷‍♂️`, flags: MessageFlags.Ephemeral });
    }

    if (commandName === 'game') {
        const logChannel = interaction.guildId === MAIN_GUILD_ID
            ? await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null)
            : null;
        return handleGameCommand(interaction, { logChannel });
    }

    if (commandName === 'setnickname') {
        const newName = interaction.options.getString('name');
        try {
            await interaction.guild.members.me.setNickname(newName);
            await interaction.reply({ content: `✅ Successfully changed bot nickname to **${newName}** in this server.`, flags: MessageFlags.Ephemeral });
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: `❌ Failed to change nickname: ${error.message}`, flags: MessageFlags.Ephemeral });
        }
        return;
    }

    if (commandName === 'botaccount') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const currentUser = await noblox.getCurrentUser();
            const headshotThumb = await noblox.getPlayerThumbnail(currentUser.UserID, '420x420', 'png', false, 'Headshot').catch(() => []);
            const thumbUrl = headshotThumb[0]?.imageUrl || null;

            const embed = new EmbedBuilder()
                .setTitle('🤖 Active Bot Roblox Account')
                .setColor(0x3498DB)
                .setThumbnail(thumbUrl)
                .addFields(
                    { name: 'Username', value: `[${currentUser.UserName}](https://www.roblox.com/users/${currentUser.UserID}/profile)`, inline: true },
                    { name: 'User ID', value: `\`${currentUser.UserID}\``, inline: true }
                )
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `Failed to fetch bot Roblox account info: ${error.message}` });
        }
        return;
    }

    async function resolveRobloxId(input) {
        if (/^\d+$/.test(input)) {
            return parseInt(input, 10);
        } else {
            return await noblox.getIdFromUsername(input);
        }
    }

    if (commandName === 'postawardboard') {
        await interaction.deferReply();
        try {
            const imageBuffer = await generateSpreadsheetImage();
            const attachment = new AttachmentBuilder(imageBuffer, { name: 'decorations_database.png' });

            const embed = new EmbedBuilder()
                .setTitle('🏛️ USAR MASTER DECORATIONS SPREADSHEET BOARD')
                .setColor(0x1E4620)
                .setImage('attachment://decorations_database.png')
                .setTimestamp();

            const boardMsg = await interaction.channel.send({ embeds: [embed], files: [attachment] });

            await pool.query(`
                INSERT INTO award_board_config (guild_id, channel_id, message_id)
                VALUES ($1, $2, $3)
                ON CONFLICT (guild_id)
                DO UPDATE SET channel_id = $2, message_id = $3;
            `, [interaction.guildId, interaction.channelId, boardMsg.id]);

            await interaction.editReply({ content: '✅ Visual Spreadsheet Image Board created and linked to this channel!' });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `❌ Failed to create Image Board: ${error.message}` });
        }
        return;
    }

    if (commandName === 'giveaward') {
        await interaction.deferReply();
        const userInput = interaction.options.getString('user');
        const targetDiscord = interaction.options.getUser('discord');
        const awardName = interaction.options.getString('award');
        const category = interaction.options.getString('category');
        const reason = interaction.options.getString('reason');

        try {
            const robloxUserId = await resolveRobloxId(userInput);
            const robloxUsername = await noblox.getUsernameFromId(robloxUserId);

            const res = await pool.query(`
                INSERT INTO awards (roblox_username, discord_id, award_name, category, reason, awarded_by)
                VALUES ($1, $2, $3, $4, $5, $6)
                RETURNING id;
            `, [robloxUsername, targetDiscord.id, awardName, category, reason, interaction.user.id]);

            const awardId = res.rows[0].id;
            await updateAwardBoard(interaction.guild);

            const embed = new EmbedBuilder()
                .setTitle('🎖️ Award Logged & Spreadsheet Board Updated')
                .setColor(0x1E4620)
                .addFields(
                    { name: 'Award ID', value: `#${awardId}`, inline: true },
                    { name: 'Recipient', value: `<@${targetDiscord.id}> (\`${robloxUsername}\`)`, inline: true },
                    { name: 'Award Name', value: awardName, inline: false },
                    { name: 'Category', value: category, inline: true },
                    { name: 'Reason', value: reason, inline: false }
                )
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `❌ Failed to give award: ${error.message}` });
        }
        return;
    }

    if (commandName === 'revokeaward') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const awardId = interaction.options.getInteger('award_id');

        try {
            const check = await pool.query('SELECT * FROM awards WHERE id = $1', [awardId]);
            if (check.rows.length === 0) {
                return await interaction.editReply({ content: `❌ No award record found with ID **#${awardId}**.` });
            }

            await pool.query('DELETE FROM awards WHERE id = $1', [awardId]);
            await updateAwardBoard(interaction.guild);

            await interaction.editReply({ content: `✅ Successfully removed award **#${awardId}** and updated the visual board image.` });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `❌ Failed to revoke award: ${error.message}` });
        }
        return;
    }

    if (commandName === 'auditlogs') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const limit = interaction.options.getInteger('limit') || 10;

        try {
            const response = await noblox.getAuditLog(GROUP_ID, Math.min(limit, 50)).catch(() => null);
            const logs = Array.isArray(response) ? response : (response?.data || response?.items || []);

            if (!logs || logs.length === 0) {
                return await interaction.editReply({ content: `📂 Note: Roblox's group audit log endpoint returned no items or is restricted for this bot account configuration.` });
            }

            let description = `Showing the last **${logs.length}** audit log entries:\n\n`;

            for (const log of logs) {
                const actorName = log.actor?.user?.username || log.agent?.username || 'Unknown User';
                const actionType = log.actionType || log.type || 'Unknown Action';
                const targetInfo = log.description?.TargetName || log.description?.NewValue || log.target || '';
                const date = log.created ? new Date(log.created).toLocaleString() : 'Unknown Date';

                description += `🔹 **[${date}]** \n• **Actor:** \`${actorName}\`\n• **Action:** \`${actionType}\``;
                if (targetInfo) {
                    description += `\n• **Details:** \`${typeof targetInfo === 'object' ? JSON.stringify(targetInfo) : targetInfo}\``;
                }
                description += `\n\n`;
            }

            if (description.length > 4000) {
                description = description.substring(0, 3996) + '...';
            }

            const embed = new EmbedBuilder()
                .setTitle(`📜 Roblox Group Audit Logs`)
                .setColor(0x3498DB)
                .setDescription(description)
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `❌ Failed to fetch audit logs: ${error.message}` });
        }
        return;
    }

    if (commandName === 'discharge') {
        await interaction.deferReply();
        const userInput = interaction.options.getString('user');
        const targetDiscord = interaction.options.getUser('discord');
        const position = interaction.options.getString('position');
        const company = interaction.options.getString('company');
        const timeLogged = interaction.options.getString('time');
        const notes = interaction.options.getString('notes');
        const reason = interaction.options.getString('reason');
        const type = interaction.options.getString('type');

        try {
            const robloxUserId = await resolveRobloxId(userInput);
            const robloxUsername = await noblox.getUsernameFromId(robloxUserId);

            const res = await pool.query(`
                INSERT INTO discharges (roblox_username, discord_id, position, company, time_logged, notes, reason, type)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                RETURNING id;
            `, [robloxUsername, targetDiscord.id, position, company, timeLogged, notes, reason, type]);

            const recordId = res.rows[0].id;

            const embed = new EmbedBuilder()
                .setTitle(`🚨 Discharge Logged Successfully (ID: #${recordId})`)
                .setColor(0xE74C3C)
                .addFields(
                    { name: 'Name', value: robloxUsername, inline: true },
                    { name: 'Discord ID', value: targetDiscord.id, inline: true },
                    { name: 'Position', value: position, inline: true },
                    { name: 'Company', value: company, inline: true },
                    { name: 'Time', value: timeLogged, inline: true },
                    { name: 'Notes', value: notes, inline: true },
                    { name: 'Reason', value: reason, inline: false },
                    { name: 'Type', value: type, inline: true }
                )
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `Failed to log discharge: ${error.message}` });
        }
        return;
    }

    if (commandName === 'updatedischarge') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const recordId = interaction.options.getInteger('record_id');
        const newType = interaction.options.getString('type');
        const newReason = interaction.options.getString('reason');

        try {
            const check = await pool.query('SELECT * FROM discharges WHERE id = $1', [recordId]);
            if (check.rows.length === 0) {
                return await interaction.editReply({ content: `❌ No discharge record found with ID **#${recordId}**.` });
            }

            await pool.query(
                'UPDATE discharges SET type = $1, reason = $2 WHERE id = $3',
                [newType, newReason, recordId]
            );

            await interaction.editReply({ content: `✅ Successfully updated discharge record **#${recordId}** to **Type: ${newType}**.` });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `❌ Failed to update discharge record: ${error.message}` });
        }
        return;
    }

    if (commandName === 'removedischarge') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const recordId = interaction.options.getInteger('record_id');

        try {
            const check = await pool.query('SELECT * FROM discharges WHERE id = $1', [recordId]);
            if (check.rows.length === 0) {
                return await interaction.editReply({ content: `❌ No discharge record found with ID **#${recordId}**.` });
            }

            await pool.query('DELETE FROM discharges WHERE id = $1', [recordId]);

            await interaction.editReply({ content: `✅ Successfully wiped/removed discharge record **#${recordId}** from the database.` });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `❌ Failed to remove discharge record: ${error.message}` });
        }
        return;
    }

    if (commandName === 'viewdischarges') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const targetUser = interaction.options.getUser('user');

        try {
            let query = 'SELECT * FROM discharges';
            let params = [];

            if (targetUser) {
                query += ' WHERE discord_id = $1';
                params.push(targetUser.id);
            }
            query += ' ORDER BY id DESC LIMIT 20';

            const res = await pool.query(query, params);
            const discharges = res.rows;

            if (discharges.length === 0) {
                return await interaction.editReply({ content: `📂 No discharge records found in the database.` });
            }

            let description = `Found **${discharges.length}** discharge record(s):\n\n`;
            for (const d of discharges) {
                description += `> **[ID: #${d.id}]**\n> Name: ${d.roblox_username} | Discord: <@${d.discord_id}>\n> Position: ${d.position} (${d.company}) | Type: **${d.type}**\n> Notes: ${d.notes || 'N/A'}\n> Reason: ${d.reason}\n\n`;
            }

            const embed = new EmbedBuilder()
                .setTitle(`📋 Disciplinary Discharge Database`)
                .setColor(0xE67E22)
                .setDescription(description)
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `❌ Failed to fetch discharge logs: ${error.message}` });
        }
        return;
    }

    if (commandName === 'setrank') {
        await interaction.deferReply();
        const userInput = interaction.options.getString('user');
        const rankValue = parseInt(interaction.options.getString('rank'), 10);

        try {
            const robloxUserId = await resolveRobloxId(userInput);
            const targetUsername = await noblox.getUsernameFromId(robloxUserId);
            const headshotThumb = await noblox.getPlayerThumbnail(robloxUserId, '420x420', 'png', false, 'Headshot');
            const thumbUrl = headshotThumb[0]?.imageUrl || null;

            const roles = await noblox.getRoles(GROUP_ID);
            const targetRole = roles.find(r => r.rank === rankValue);
            const rankName = targetRole ? targetRole.name : `Rank ${rankValue}`;

            await noblox.setRank(GROUP_ID, robloxUserId, rankValue);
            await interaction.editReply(`Successfully updated Roblox user **${targetUsername}** (${robloxUserId}) to **${rankName}**.`);

            if (interaction.guildId === MAIN_GUILD_ID) {
                const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
                if (logChannel) {
                    const embed = new EmbedBuilder()
                        .setTitle('📋 Rank Updated')
                        .setColor(0x00FF00)
                        .setThumbnail(thumbUrl)
                        .addFields(
                            { name: 'Target User', value: `[${targetUsername}](https://www.roblox.com/users/${robloxUserId}/profile) (\`${robloxUserId}\`)`, inline: false },
                            { name: 'New Rank', value: `${rankName} (\`${rankValue}\`)`, inline: true },
                            { name: 'Ranked By', value: `<@${interaction.user.id}>`, inline: true }
                        )
                        .setTimestamp();

                    await logChannel.send({ embeds: [embed] });
                }
            }
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `Failed to update rank: ${error.message}` });
        }
    }

    if (commandName === 'givexp') {
        await interaction.deferReply();
        const userInput = interaction.options.getString('user');
        const targetDiscord = interaction.options.getUser('discord');
        const amount = interaction.options.getInteger('amount');

        try {
            const robloxUserId = await resolveRobloxId(userInput);
            const query = `
                INSERT INTO user_xp (discord_id, roblox_id, xp)
                VALUES ($1, $2, $3)
                ON CONFLICT (discord_id)
                DO UPDATE SET xp = user_xp.xp + $3, roblox_id = $2
                RETURNING xp;
            `;
            const result = await pool.query(query, [targetDiscord.id, robloxUserId, amount]);
            const newTotalXp = result.rows[0].xp;
            const targetUsername = await noblox.getUsernameFromId(robloxUserId).catch(() => 'Unknown');

            let rankPromotionText = '';
            let promotedRankName = null;

            const rankCheck = await pool.query('SELECT rank_value FROM xp_ranks WHERE min_xp <= $1 ORDER BY min_xp DESC LIMIT 1', [newTotalXp]);
            if (rankCheck.rows.length > 0) {
                const targetRankVal = rankCheck.rows[0].rank_value;
                try {
                    await noblox.setRank(GROUP_ID, robloxUserId, targetRankVal);
                    const roles = await noblox.getRoles(GROUP_ID);
                    const matchedRole = roles.find(r => r.rank === targetRankVal);
                    promotedRankName = matchedRole ? matchedRole.name : `Rank ${targetRankVal}`;
                    rankPromotionText = ` 🎉 XP requirement met! Automatically promoted to **${promotedRankName}**.`;
                } catch (rankErr) {
                    console.error('Auto-rank error:', rankErr);
                    rankPromotionText = ` ⚠️ (Reached XP threshold but failed auto-rank: ${rankErr.message})`;
                }
            }

            await interaction.editReply(`Successfully awarded **${amount} XP** to <@${targetDiscord.id}>. Total XP: **${newTotalXp}**${rankPromotionText}`);

            if (interaction.guildId === MAIN_GUILD_ID) {
                const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
                if (logChannel) {
                    const headshotThumb = await noblox.getPlayerThumbnail(robloxUserId, '420x420', 'png', false, 'Headshot').catch(() => []);
                    const thumbUrl = headshotThumb[0]?.imageUrl || null;

                    const embed = new EmbedBuilder()
                        .setTitle('⭐ XP Awarded')
                        .setColor(0x3498DB)
                        .setThumbnail(thumbUrl)
                        .addFields(
                            { name: 'Member', value: `<@${targetDiscord.id}> ([${targetUsername}](https://www.roblox.com/users/${robloxUserId}/profile))` },
                            { name: 'XP Added', value: `+${amount} XP (Total: ${newTotalXp})`, inline: true },
                            { name: 'Awarded By', value: `<@${interaction.user.id}>`, inline: true }
                        )
                        .setTimestamp();

                    if (promotedRankName) {
                        embed.addFields({ name: '🎖️ XP Requirement Met', value: `Promoted to **${promotedRankName}** due to reaching the XP threshold.` });
                    }

                    await logChannel.send({ embeds: [embed] });
                }

                const xpLogChannel = await client.channels.fetch(XP_LOG_CHANNEL_ID).catch(() => null);
                if (xpLogChannel) {
                    const xpEmbed = new EmbedBuilder()
                        .setTitle('📈 XP Log Entry')
                        .setColor(0xE67E22)
                        .addFields(
                            { name: 'Recipient', value: `<@${targetDiscord.id}> (\`${targetUsername}\`)`, inline: true },
                            { name: 'XP Amount', value: `+${amount} XP`, inline: true },
                            { name: 'New Total', value: `**${newTotalXp} XP**`, inline: true },
                            { name: 'Awarded By', value: `<@${interaction.user.id}>`, inline: false }
                        )
                        .setTimestamp();
                    await xpLogChannel.send({ embeds: [xpEmbed] });
                }
            }

        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `Failed to award XP: ${error.message}` });
        }
    }

    if (commandName === 'revokexp') {
        await interaction.deferReply();
        const userInput = interaction.options.getString('user');
        const targetDiscord = interaction.options.getUser('discord');
        const amount = interaction.options.getInteger('amount');

        try {
            const robloxUserId = await resolveRobloxId(userInput);
            const targetUsername = await noblox.getUsernameFromId(robloxUserId).catch(() => 'Unknown');

            const query = `
                INSERT INTO user_xp (discord_id, roblox_id, xp)
                VALUES ($1, $2, 0)
                ON CONFLICT (discord_id)
                DO UPDATE SET xp = GREATEST(0, user_xp.xp - $3), roblox_id = $2
                RETURNING xp;
            `;
            const result = await pool.query(query, [targetDiscord.id, robloxUserId, amount]);
            const newTotalXp = result.rows[0].xp;

            await interaction.editReply(`Successfully revoked **${amount} XP** from <@${targetDiscord.id}>. Total XP: **${newTotalXp}**`);

            if (interaction.guildId === MAIN_GUILD_ID) {
                const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
                if (logChannel) {
                    const embed = new EmbedBuilder()
                        .setTitle('⚠️ XP Revoked')
                        .setColor(0xE74C3C)
                        .addFields(
                            { name: 'Member', value: `<@${targetDiscord.id}> ([${targetUsername}](https://www.roblox.com/users/${robloxUserId}/profile))`, inline: false },
                            { name: 'XP Removed', value: `-${amount} XP (Total: ${newTotalXp})`, inline: true },
                            { name: 'Revoked By', value: `<@${interaction.user.id}>`, inline: true }
                        )
                        .setTimestamp();
                    await logChannel.send({ embeds: [embed] });
                }

                const xpLogChannel = await client.channels.fetch(XP_LOG_CHANNEL_ID).catch(() => null);
                if (xpLogChannel) {
                    const xpEmbed = new EmbedBuilder()
                        .setTitle('📉 XP Log Entry (Revoked)')
                        .setColor(0xC0392B)
                        .addFields(
                            { name: 'Recipient', value: `<@${targetDiscord.id}> (\`${targetUsername}\`)`, inline: true },
                            { name: 'XP Revoked', value: `-${amount} XP`, inline: true },
                            { name: 'New Total', value: `**${newTotalXp} XP**`, inline: true },
                            { name: 'Revoked By', value: `<@${interaction.user.id}>`, inline: false }
                        )
                        .setTimestamp();
                    await xpLogChannel.send({ embeds: [xpEmbed] });
                }
            }

        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `Failed to revoke XP: ${error.message}` });
        }
    }

    if (commandName === 'xp') {
        const targetUser = interaction.options.getUser('user') || interaction.user;

        try {
            const result = await pool.query('SELECT xp, roblox_id FROM user_xp WHERE discord_id = $1', [targetUser.id]);
            const userData = result.rows[0];
            const userXp = userData ? userData.xp : 0;
            const robloxId = userData ? userData.roblox_id : null;

            let robloxName = 'Not Linked';
            let thumbUrl = null;
            if (robloxId) {
                robloxName = await noblox.getUsernameFromId(robloxId).catch(() => 'Unknown');
                const headshotThumb = await noblox.getPlayerThumbnail(robloxId, '420x420', 'png', false, 'Headshot').catch(() => []);
                thumbUrl = headshotThumb[0]?.imageUrl || null;
            }

            const nextRankQuery = await pool.query('SELECT min_xp, rank_value FROM xp_ranks WHERE min_xp > $1 ORDER BY min_xp ASC LIMIT 1', [userXp]);
            let nextRankText = 'Max Rank Reached 🎉';
            if (nextRankQuery.rows.length > 0) {
                const nextThreshold = nextRankQuery.rows[0].min_xp;
                const neededXp = nextThreshold - userXp;
                const roles = await noblox.getRoles(GROUP_ID).catch(() => []);
                const matchedRole = roles.find(r => r.rank === nextRankQuery.rows[0].rank_value);
                const nextRoleName = matchedRole ? matchedRole.name : `Rank ID ${nextRankQuery.rows[0].rank_value}`;
                nextRankText = `**${neededXp} XP** needed for **${nextRoleName}** (${nextThreshold} XP threshold)`;
            }

            const embed = new EmbedBuilder()
                .setTitle(`📊 XP Profile: ${targetUser.username}`)
                .setColor(0xF1C40F)
                .setThumbnail(thumbUrl)
                .addFields(
                    { name: 'Discord User', value: `<@${targetUser.id}>`, inline: true },
                    { name: 'Current XP', value: `**${userXp} XP**`, inline: true },
                    { name: 'Progress to Next Rank', value: nextRankText, inline: false },
                    { name: 'Roblox Account', value: robloxId ? `[${robloxName}](https://www.roblox.com/users/${robloxId}/profile) (\`${robloxId}\`)` : 'None linked via givexp', inline: false }
                )
                .setTimestamp();

            await interaction.reply({ embeds: [embed] });
        } catch (error) {
            console.error('XP Command Error Details:', error);
            await interaction.reply({ content: `Database error fetching XP profile: ${error.message}`, flags: MessageFlags.Ephemeral });
        }
    }

    if (commandName === 'xpranks') {
        try {
            const ranksResult = await pool.query('SELECT min_xp, rank_value FROM xp_ranks ORDER BY min_xp ASC');
            const roles = await noblox.getRoles(GROUP_ID).catch(() => []);

            let description = 'Here is how much XP you need to reach each rank:\n\n';
            if (ranksResult.rows.length === 0) {
                description += 'No rank thresholds have been added to the database yet.';
            } else {
                for (const row of ranksResult.rows) {
                    const matchedRole = roles.find(r => r.rank === row.rank_value);
                    const roleName = matchedRole ? matchedRole.name : `Rank ID ${row.rank_value}`;
                    description += `🔹 **${roleName}** ➔ Requires **${row.min_xp} XP**\n`;
                }
            }

            const embed = new EmbedBuilder()
                .setTitle('🎖️ Ranks')
                .setColor(0x2ECC71)
                .setDescription(description)
                .setTimestamp();

            await interaction.reply({ embeds: [embed] });
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: 'Failed to fetch rank requirements.', flags: MessageFlags.Ephemeral });
        }
    }

    if (commandName === 'grouproles') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const roles = await noblox.getRoles(GROUP_ID);
            roles.sort((a, b) => a.rank - b.rank);

            let description = 'Here are all the group roles and their exact rank numbers:\n\n';
            for (const role of roles) {
                description += `• **${role.name}** ➔ Rank Value: \`${role.rank}\`\n`;
            }

            const embed = new EmbedBuilder()
                .setTitle('📋 Roblox Group Roles & Rank Numbers')
                .setColor(0x3498DB)
                .setDescription(description)
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `Failed to fetch group roles: ${error.message}` });
        }
    }

    if (commandName === 'background') {
        await interaction.deferReply();
        const userInput = interaction.options.getString('user');
        const targetDiscord = interaction.options.getUser('discord');
        const member = await interaction.guild.members.fetch(targetDiscord.id).catch(() => null);

        try {
            const robloxUserId = await resolveRobloxId(userInput);
            const targetUsername = await noblox.getUsernameFromId(robloxUserId);

            const playerInfo = await noblox.getPlayerInfo(robloxUserId).catch(() => null);
            const joinDate = playerInfo?.joinDate ? new Date(playerInfo.joinDate) : null;
            const robloxAgeDays = joinDate ? Math.floor((Date.now() - joinDate.getTime()) / (1000 * 60 * 60 * 24)) : 'Unknown';

            const headshotThumb = await noblox.getPlayerThumbnail(robloxUserId, '420x420', 'png', false, 'Headshot');
            const thumbUrl = headshotThumb[0]?.imageUrl || null;
            const currentRankInGroup = await noblox.getRankNameInGroup(GROUP_ID, robloxUserId);

            const pastUsernames = playerInfo?.oldNames ? playerInfo.oldNames : [];

            let badgeCount = 0;
            let cursor = '';
            try {
                const cookie = noblox.cookie || process.env.ROBLOSECURITY;
                const headers = cookie ? { 'Cookie': `.ROBLOSECURITY=${cookie}` } : {};

                do {
                    const url = `https://badges.roblox.com/v1/users/${robloxUserId}/badges?limit=100&sortOrder=Asc${cursor ? `&cursor=${cursor}` : ''}`;
                    const response = await fetch(url, { headers });
                    const data = await response.json();

                    if (data && Array.isArray(data.data)) {
                        badgeCount += data.data.length;
                        cursor = data.nextPageCursor;
                    } else {
                        break;
                    }
                } while (cursor);
            } catch (err) {
                console.error('Failed to fetch full badge list:', err);
                badgeCount = 'Unknown';
            }

            const discordCreated = Math.floor(targetDiscord.createdTimestamp / 1000);
            const joinedServer = member ? Math.floor(member.joinedTimestamp / 1000) : 'Unknown';
            const rolesList = member ? member.roles.cache.filter(r => r.id !== interaction.guild.id).map(r => `<@&${r.id}>`).join(', ') || 'None' : 'Not in server';

            const dbResult = await pool.query('SELECT xp FROM user_xp WHERE discord_id = $1', [targetDiscord.id]);
            const userXp = dbResult.rows.length > 0 ? dbResult.rows[0].xp : 0;

            const dischargeQuery = await pool.query(
                'SELECT * FROM discharges WHERE discord_id = $1 OR LOWER(roblox_username) = LOWER($2)',
                [targetDiscord.id, targetUsername]
            );

            let dischargeSection = '• **Discharge Records:** None found 🟢';
            if (dischargeQuery.rows.length > 0) {
                let recordsText = '';
                for (const d of dischargeQuery.rows) {
                    recordsText += `\n> **[Record ID: #${d.id}]**\n> Name: ${d.roblox_username}\n> Discord ID: ${d.discord_id}\n> Position: ${d.position}\n> Company: ${d.company}\n> Time: ${d.time_logged}\n> Notes: ${d.notes || 'N/A'}\n> Reason: ${d.reason}\n> Type: ${d.type}\n`;
                }
                dischargeSection = `📋 **DISCHARGE RECORDS FOUND:**${recordsText}`;
            }

            const ageDisplay = typeof robloxAgeDays === 'number' ? `~${Math.floor(robloxAgeDays / 365)} years (${robloxAgeDays} days)` : 'Unknown';

            let hazardStatus = '🟢 **Status: GOOD (Low Risk)**';
            let embedColor = 0x2ECC71;

            const isAltAccount = typeof robloxAgeDays === 'number' && robloxAgeDays < 30;
            const discordAccountAgeDays = Math.floor((Date.now() - targetDiscord.createdTimestamp) / (1000 * 60 * 60 * 24));
            const isDiscordAlt = discordAccountAgeDays < 30;

            const hasDishonorable = dischargeQuery.rows.some(d => d.type.toLowerCase() === 'dishonorable');

            if (isAltAccount || isDiscordAlt) {
                hazardStatus = '⚠️ **Status: HAZARD (Potential Alt / New Account)**';
                embedColor = 0xE67E22;
            }

            if ((isAltAccount && isDiscordAlt) || hasDishonorable) {
                hazardStatus = '🚨 **Status: HIGH HAZARD (Severe Risk / Dishonorable Discharge)**';
                embedColor = 0xE74C3C;
            }

            const embed = new EmbedBuilder()
                .setTitle(`🛡️ CLASSIFIED BACKGROUND CHECK: ${targetUsername}`)
                .setColor(embedColor)
                .setThumbnail(thumbUrl)
                .addFields(
                    { name: '🔍 Security Evaluation', value: hazardStatus, inline: false },
                    { name: '👤 Roblox Identity', value: `[Profile Link](https://www.roblox.com/users/${robloxUserId}/profile)\n• **ID:** \`${robloxUserId}\`\n• **Account Age:** ${ageDisplay}\n• **Badges Earned:** ${badgeCount}`, inline: false },
                    { name: '🎖️ Group Status', value: `• **Current Rank:** ${currentRankInGroup || 'Civilian / Unranked'}\n• **Total Recorded XP:** ${userXp} XP`, inline: false },
                    { name: '⚠️ Disciplinary Records', value: dischargeSection, inline: false },
                    { name: '💬 Discord Identity', value: `• **User:** <@${targetDiscord.id}>\n• **Account Created:** <t:${discordCreated}:R>\n• **Server Join:** <t:${joinedServer}:R>`, inline: false },
                    { name: '📋 Clearance & Roles', value: rolesList, inline: false },
                    { name: '📜 Alias History', value: pastUsernames.length > 0 ? pastUsernames.join(', ') : 'No recorded name changes', inline: false }
                )
                .setFooter({ text: `Checked by ${interaction.user.tag} • Security Division` })
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            console.error(error);
            await interaction.editReply({ content: `Background check failed: ${error.message}` });
        }
    }
});

client.login(process.env.DISCORD_BOT_TOKEN);
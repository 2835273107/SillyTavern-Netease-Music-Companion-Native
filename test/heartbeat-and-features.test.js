import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { exit as exitPlugin, init as initPlugin } from '../plugin/index.js';

function createMiniRouter() {
    const routes = [];
    const register = (method, pattern, handler) => {
        const paramNames = [];
        const regexSource = pattern.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
            paramNames.push(name);
            return '([^/]+)';
        });
        routes.push({ method, regex: new RegExp(`^${regexSource}$`), paramNames, handler });
    };
    return {
        get: (pattern, handler) => register('GET', pattern, handler),
        post: (pattern, handler) => register('POST', pattern, handler),
        async invoke(method, rawUrl, { body = {}, headers = {} } = {}) {
            const parsed = new URL(rawUrl, 'http://127.0.0.1');
            for (const route of routes) {
                if (route.method !== method.toUpperCase()) continue;
                const match = parsed.pathname.match(route.regex);
                if (!match) continue;
                const params = {};
                route.paramNames.forEach((name, idx) => { params[name] = decodeURIComponent(match[idx + 1]); });
                const query = Object.fromEntries(parsed.searchParams.entries());
                return await new Promise(resolve => {
                    let statusCode = 200;
                    const response = {
                        headersSent: false,
                        status(code) { statusCode = code; return this; },
                        setHeader() {},
                        json(payload) { this.headersSent = true; resolve({ status: statusCode, body: payload }); },
                        end() { this.headersSent = true; resolve({ status: statusCode, body: null }); },
                    };
                    route.handler({ method: method.toUpperCase(), path: parsed.pathname, params, query, body, headers }, response, () => {});
                });
            }
            return { status: 404, body: { error: 'not found' } };
        },
    };
}

test('GET /intelligence-list auto-resolves liked playlist & seed song, unwraps songInfo, deduplicates seed, and returns 400 when liked list is empty', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmc-heartbeat-'));
    const configPath = path.join(tempDir, 'config.json');
    let likedIds = [555];
    let lastIntelligenceQuery = null;

    const neteaseMock = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const url = new URL(req.url, 'http://127.0.0.1');
            const body = raw ? JSON.parse(raw) : {};
            const query = { ...Object.fromEntries(url.searchParams.entries()), ...body };
            res.setHeader('Content-Type', 'application/json');

            if (url.pathname === '/user/account') {
                res.end(JSON.stringify({
                    code: 200,
                    profile: { userId: 10001, nickname: '测试员' },
                }));
                return;
            }
            if (url.pathname === '/user/playlist') {
                res.end(JSON.stringify({
                    code: 200,
                    playlist: [
                        { id: 8888, name: '我喜欢的音乐', specialType: 5, trackCount: likedIds.length },
                        { id: 9999, name: '普通歌单', specialType: 0, trackCount: 3 },
                    ],
                }));
                return;
            }
            if (url.pathname === '/likelist') {
                res.end(JSON.stringify({ code: 200, ids: likedIds }));
                return;
            }
            if (url.pathname === '/playlist/track/all') {
                res.end(JSON.stringify({
                    code: 200,
                    songs: likedIds.map(id => ({
                        id,
                        name: '红心歌',
                        ar: [{ name: '歌手A' }],
                        al: { name: '专A', picUrl: 'https://p1.music.126.net/a.jpg' },
                        dt: 180000,
                    })),
                }));
                return;
            }
            if (url.pathname === '/song/detail') {
                res.end(JSON.stringify({
                    code: 200,
                    songs: [{
                        id: 555,
                        name: '红心种子',
                        ar: [{ name: '歌手A' }],
                        al: { name: '专A', picUrl: 'https://p1.music.126.net/a.jpg' },
                        dt: 180000,
                    }],
                }));
                return;
            }
            if (url.pathname === '/playmode/intelligence/list') {
                lastIntelligenceQuery = query;
                res.end(JSON.stringify({
                    code: 200,
                    data: [
                        {
                            id: 555,
                            recommended: false,
                            songInfo: {
                                id: 555,
                                name: '红心种子重复',
                                ar: [{ name: '歌手A' }],
                                al: { name: '专A', picUrl: 'https://p1.music.126.net/a.jpg' },
                                dt: 180000,
                            },
                        },
                        {
                            id: 777,
                            recommended: true,
                            songInfo: {
                                id: 777,
                                name: '心动推荐新歌',
                                ar: [{ name: '歌手B' }],
                                al: { name: '专B', picUrl: 'https://p2.music.126.net/b.jpg' },
                                dt: 210000,
                            },
                        },
                    ],
                }));
                return;
            }
            res.end(JSON.stringify({ code: 200 }));
        });
    });

    await new Promise(resolve => neteaseMock.listen(0, '127.0.0.1', resolve));
    const port = neteaseMock.address().port;
    fs.writeFileSync(configPath, JSON.stringify({
        api_base: `http://127.0.0.1:${port}`,
        neteaseApi: { autoStart: false },
        activeAccountId: 'default',
        accounts: {
            default: {
                music_u: 'test_music_u_cookie',
                csrf: 'test_csrf',
                label: '默认账号',
                nickname: '测试员',
                userId: '10001',
                currentPlaylist: { id: '', name: '' },
            },
        },
    }));

    const prevConfig = process.env.NETEASE_NATIVE_CONFIG_FILE;
    const prevApi = process.env.NETEASE_NATIVE_API_BASE;
    process.env.NETEASE_NATIVE_CONFIG_FILE = configPath;
    process.env.NETEASE_NATIVE_API_BASE = `http://127.0.0.1:${port}`;
    try {
        const router = createMiniRouter();
        await initPlugin(router);

        const okRes = await router.invoke('GET', '/intelligence-list');
        assert.equal(okRes.status, 200);
        assert.equal(okRes.body.playlistId, '8888');
        assert.equal(okRes.body.seedSongId, '555');
        assert.equal(okRes.body.seedSong?.name, '红心种子');
        assert.equal(lastIntelligenceQuery?.id, '555');
        assert.equal(lastIntelligenceQuery?.pid, '8888');
        assert.equal(okRes.body.songs.length, 1);
        assert.equal(okRes.body.songs[0].id, '777');
        assert.equal(okRes.body.songs[0].name, '心动推荐新歌');
        assert.equal(okRes.body.songs[0].recommended, true);

        likedIds = [];
        const emptyRes = await router.invoke('GET', '/intelligence-list');
        assert.equal(emptyRes.status, 400);
        assert.match(String(emptyRes.body?.error || ''), /我喜欢的音乐.*暂无歌曲/);
    } finally {
        await exitPlugin();
        if (prevConfig === undefined) delete process.env.NETEASE_NATIVE_CONFIG_FILE;
        else process.env.NETEASE_NATIVE_CONFIG_FILE = prevConfig;
        if (prevApi === undefined) delete process.env.NETEASE_NATIVE_API_BASE;
        else process.env.NETEASE_NATIVE_API_BASE = prevApi;
        await new Promise(resolve => neteaseMock.close(resolve));
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

import vm from 'node:vm';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = path.join(ROOT_DIR, 'index.js');

function loadFrontendHelpers() {
    const source = fs.readFileSync(INDEX_PATH, 'utf8');
    const start = source.indexOf('const MAX_CHARACTER_RECOMMENDATIONS = 200;');
    const end = source.indexOf('// --- END_COMPANION_PURE_HELPERS ---');
    assert.ok(start > 0 && end > start, 'pure helper markers not found in index.js');
    const context = { URL };
    vm.createContext(context);
    vm.runInContext(`${source.slice(start, end)}
        this.helpers = {
            MAX_CHARACTER_RECOMMENDATIONS,
            shouldShowFloatingBall,
            extractPersistedRecommendationReason,
            computeFloatingBarShiftPx,
            normalizeCharacterRecommendationRecord,
            normalizeCharacterRecommendations,
            mergeCharacterRecommendations,
            findSongRecommendation,
            buildHeartbeatQueue,
        };`, context);
    return context.helpers;
}

function loadHeartbeatFlowHarness({ apiImpl }) {
    const source = fs.readFileSync(INDEX_PATH, 'utf8');
    const pureStart = source.indexOf('const MAX_CHARACTER_RECOMMENDATIONS = 200;');
    const pureEnd = source.indexOf('// --- END_COMPANION_PURE_HELPERS ---');
    const hbStart = source.indexOf('function resetHeartbeatState()');
    const hbEnd = source.indexOf('// --- END_HEARTBEAT_FLOW ---');
    assert.ok(hbStart > 0 && hbEnd > hbStart, 'heartbeat flow markers not found in index.js');

    const messages = [];
    const state = {
        statusLoaded: true,
        loggedIn: true,
        accountEpoch: 1,
        heartbeatBusy: false,
        heartbeatToken: 0,
        heartbeatPlaylistId: '',
        playerPlaylists: [{ id: '8888', name: '我喜欢的音乐', isLiked: true }],
        playerPlaylistTracks: [],
        playerSong: null,
        playerQueue: [],
        playerQueueIndex: 0,
        playerSelectionSource: 'playlist',
    };
    let mode = 'loop';
    const context = {
        URL,
        URLSearchParams,
        DAILY_PLAYLIST_ID: 'daily',
        state,
        currentPlayMode: () => mode,
        heartbeatEnabled: () => mode === 'heartbeat',
        setPlayMode: next => {
            mode = next;
            if (next !== 'heartbeat') {
                state.heartbeatBusy = false;
                state.heartbeatToken += 1;
            }
        },
        setMessage: (text, kind) => { messages.push({ text, kind }); },
        api: apiImpl,
        loadPlayerSong: async (song, opts) => {
            state.playerSong = song;
            if (Array.isArray(opts?.queue)) {
                state.playerQueue = opts.queue;
            }
        },
        renderPlayerPlaylistTrackChoices: () => {},
    };
    vm.createContext(context);
    vm.runInContext(`${source.slice(pureStart, pureEnd)}\n${source.slice(hbStart, hbEnd)}
        this.flow = { resetHeartbeatState, activateHeartbeatMode, refillHeartbeatQueueIfNeeded };`, context);
    return { state, messages, getMode: () => mode, setMode: m => context.setPlayMode(m), ...context.flow };
}

test('ST Native shouldShowFloatingBall yields to floatingLyrics without mutating floatingBall preference', () => {
    const { shouldShowFloatingBall } = loadFrontendHelpers();
    const bothEnabled = { floatingBall: true, floatingLyrics: true };
    assert.equal(shouldShowFloatingBall(bothEnabled), false);
    assert.equal(bothEnabled.floatingBall, true);
    assert.equal(shouldShowFloatingBall({ floatingBall: true, floatingLyrics: false }), true);
    assert.equal(shouldShowFloatingBall({ floatingBall: false, floatingLyrics: false }), false);
});

test('ST Native character recommendation helpers sanitize XSS/URLs, deduplicate, cap at 200, and prefer active character', () => {
    const {
        MAX_CHARACTER_RECOMMENDATIONS,
        normalizeCharacterRecommendations,
        mergeCharacterRecommendations,
        findSongRecommendation,
    } = loadFrontendHelpers();

    const sanitized = normalizeCharacterRecommendations([
        null,
        { songId: '', reason: '空ID' },
        {
            songId: '186016',
            songName: '晴天<script>alert(1)</script>',
            artist: '周杰伦',
            coverUrl: 'javascript:alert(1)',
            reason: '我想把这首晴天放给你听',
            characterName: '夏以昼',
            source: 'create',
            createdAt: 1700000100000,
        },
        {
            songId: '186017',
            songName: '七里香',
            artist: '周杰伦',
            coverUrl: 'https://p2.music.126.net/ok.jpg',
            reason: '这句词很适合今晚的你和我',
            characterName: '祁煜',
            source: 'invalid',
            createdAt: 1700000200000,
        },
    ]);
    assert.equal(sanitized.length, 2);
    assert.equal(sanitized[0].songName, '晴天');
    assert.equal(sanitized[0].coverUrl, '');
    assert.equal(sanitized[1].coverUrl, 'https://p2.music.126.net/ok.jpg');

    const multiChar = mergeCharacterRecommendations(sanitized, [{
        songId: '186017',
        songName: '七里香',
        reason: '我听见窗外有风，就想切这首给你',
        characterName: '沈星回',
        source: 'autoNext',
        createdAt: 1700000400000,
    }]);
    assert.equal(multiChar.length, 3);
    assert.equal(findSongRecommendation(multiChar, '186017', '祁煜')?.characterName, '祁煜');
    assert.equal(findSongRecommendation(multiChar, '186017', '路人')?.characterName, '沈星回');

    const many = Array.from({ length: 215 }, (_, idx) => ({
        songId: String(1000 + idx),
        songName: `歌${idx}`,
        reason: `我挑给你的第${idx}首`,
        characterName: '角色A',
        createdAt: 1700000000000 + idx,
    }));
    assert.equal(mergeCharacterRecommendations([], many).length, MAX_CHARACTER_RECOMMENDATIONS);
});

test('ST Native buildHeartbeatQueue places seedSong first and deduplicates repeated track IDs', () => {
    const { buildHeartbeatQueue } = loadFrontendHelpers();
    const queue = buildHeartbeatQueue({ id: '101', name: '种子' }, [
        { id: '101', name: '种子重复' },
        { id: '202', name: '新歌1' },
        { id: '202', name: '新歌1重复' },
    ]);
    assert.deepEqual(Array.from(queue, s => s.id), ['101', '202']);
});

test('ST Native index.js wires floating lyrics panel button, single-line pill mode, 4-state heartbeat playMode, accountEpoch guard, and recommendation history UI', () => {
    const source = fs.readFileSync(INDEX_PATH, 'utf8');
    assert.match(source, /data-float-action="panel"/);
    assert.match(source, /data-float-action="single"/);
    assert.match(source, /id="nmcnativeFloatingLyricsSingleLine"/);
    assert.match(source, /data-single-line/);
    assert.match(source, /shouldShowFloatingBall\(/);
    assert.match(source, /shuffle:\s*\{[\s\S]{0,160}next:\s*'heartbeat'/);
    assert.match(source, /heartbeat:\s*\{[\s\S]{0,160}label:\s*'心动模式'[\s\S]{0,160}next:\s*'loop'/);
    assert.match(source, /id="nmcnativeTracksHeartbeat"/);
    assert.match(source, /\/intelligence-list/);
    assert.match(source, /async function activateHeartbeatMode[\s\S]{0,2200}state\.accountEpoch !== startEpoch/);
    assert.match(source, /async function activateHeartbeatMode[\s\S]{0,2600}setPlayMode\('loop'/);
    assert.match(source, /id="nmcnativeRecHistoryDetails"/);
    assert.match(source, /id="nmcnativeRecHistoryCount"/);
    assert.match(source, /id="nmcnativeRecHistoryList"/);
    assert.match(source, /id="nmcnativeRecClearBtn"/);
    assert.match(source, /id="nmcnativePlayerRecNote"/);
    assert.match(source, /source:\s*'create'/);
    assert.match(source, /source:\s*'add'/);
    assert.match(source, /source:\s*'autoNext'/);
});

test('ST Native Important #1 & #2: activateHeartbeatMode rejects empty songs[] without wiping active queue, and isolates accountEpoch switches & rapid mode toggles', async () => {
    const h1 = loadHeartbeatFlowHarness({
        apiImpl: async () => ({ playlistId: '8888', seedSongId: '10', songs: [] }),
    });
    h1.state.playerSong = { id: '10', name: '现播曲' };
    h1.state.playerQueue = [{ id: '10', name: '现播曲' }, { id: '20', name: '原队列下一首' }];
    await h1.activateHeartbeatMode({ fromLikedDrawer: false });
    assert.equal(h1.getMode(), 'loop');
    assert.equal(h1.state.playerQueue.length, 2);
    assert.equal(h1.state.playerQueue[1].id, '20');

    let rejectFirst;
    const h2 = loadHeartbeatFlowHarness({
        apiImpl: () => new Promise((_, reject) => { rejectFirst = reject; }),
    });
    const pendingSwitch = h2.activateHeartbeatMode({ fromLikedDrawer: false });
    h2.state.heartbeatPlaylistId = '8888';
    h2.state.accountEpoch += 1;
    h2.resetHeartbeatState();
    assert.equal(h2.state.heartbeatBusy, false);
    assert.equal(h2.state.heartbeatPlaylistId, '');
    const msgCountBeforeReject = h2.messages.length;
    rejectFirst(new Error('旧账号请求超时'));
    await pendingSwitch;
    assert.equal(h2.messages.length, msgCountBeforeReject);

    let resolveThird;
    const h3 = loadHeartbeatFlowHarness({
        apiImpl: () => new Promise(resolve => { resolveThird = resolve; }),
    });
    h3.state.playerSong = { id: '10', name: '现播曲' };
    h3.state.playerQueue = [{ id: '10', name: '现播曲' }, { id: '20', name: '原队列2' }];
    const pendingToggle = h3.activateHeartbeatMode({ fromLikedDrawer: false });
    h3.setMode('loop');
    resolveThird({ playlistId: '8888', seedSongId: '10', songs: [{ id: '99', name: '迟到心动曲' }] });
    await pendingToggle;
    assert.equal(h3.getMode(), 'loop');
    assert.equal(h3.state.playerQueue[1].id, '20');
});

test('ST Native Important #3, #4, #5: preserves >40-char real reasons without canned fabrication, clamps single-line float bar within viewport, and captures startCharacterName pre-await', () => {
    const { extractPersistedRecommendationReason, computeFloatingBarShiftPx } = loadFrontendHelpers();

    const longQuote = '我刚才听见前奏里的吉他声，一下子就想起昨晚和你并肩走过那条安静的街，所以想把副歌这句放给你听。';
    assert.equal(extractPersistedRecommendationReason(longQuote), longQuote);
    assert.equal(extractPersistedRecommendationReason('   '), '');
    assert.equal(extractPersistedRecommendationReason('这首歌非常贴合角色设定与气质'), '');

    const leftShift = computeFloatingBarShiftPx({ left: 8, width: 112 }, 320, 390, 14);
    assert.equal(8 + 56 - 160 + leftShift, 14);
    const rightShift = computeFloatingBarShiftPx({ left: 270, width: 112 }, 320, 390, 14);
    assert.equal(270 + 56 + 160 + rightShift, 390 - 14);

    const source = fs.readFileSync(INDEX_PATH, 'utf8');
    assert.doesNotMatch(source, /\.scrollIntoView\?\.\(/);
    assert.match(source, /async function playNextPlayerSong[\s\S]{0,600}const startCharacterName = activeCharacterName\(\)/);
    assert.match(source, /async function runCreateFlow[\s\S]{0,300}const startCharacterName = activeCharacterName\(\)/);
    assert.match(source, /async function runAddToCurrentFlow[\s\S]{0,300}const startCharacterName = activeCharacterName\(\)/);
});

test('ST Native Secondary API configuration lives in Settings (data-nmcnative-settings-panel="ai") and is removed from Player tab', () => {
    const source = fs.readFileSync(INDEX_PATH, 'utf8');
    assert.match(source, /data-nmcnative-settings-tab="ai"[^>]*>副 API</);
    assert.match(source, /data-nmcnative-settings-panel="ai"/);
    assert.doesNotMatch(source, /<summary>播放偏好与副 AI<\/summary>/);
    assert.match(source, /<summary>播放偏好<\/summary>/);

    const playerStart = source.indexOf('data-nmcnative-panel="player"');
    const discoverStart = source.indexOf('data-nmcnative-panel="discover"');
    const accountStart = source.indexOf('data-nmcnative-panel="account"');
    assert.ok(playerStart > 0 && discoverStart > playerStart && accountStart > discoverStart);

    const playerHtml = source.slice(playerStart, discoverStart);
    const settingsHtml = source.slice(accountStart);
    assert.doesNotMatch(playerHtml, /id="nmcnativeSecondaryAiUrl"/);
    assert.doesNotMatch(playerHtml, /id="nmcnativeSecondaryAiSave"/);
    assert.match(settingsHtml, /id="nmcnativeSecondaryAiUrl"/);
    assert.match(settingsHtml, /id="nmcnativeSecondaryAiKey"/);
    assert.match(settingsHtml, /id="nmcnativeSecondaryAiSave"/);
});

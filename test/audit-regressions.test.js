import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
    apiHealthCheck,
    exit as exitPlugin,
    init as initPlugin,
    parseResolvedPlaybackEntry,
} from '../plugin/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontendSource = fs.readFileSync(path.join(root, 'index.js'), 'utf8');

function createMiniRouter() {
    const routes = [];
    const register = (method, pattern, handler) => {
        const paramNames = [];
        const regexSource = pattern.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
            paramNames.push(name);
            return '([^/]+)';
        });
        routes.push({
            method,
            regex: new RegExp(`^${regexSource}$`),
            paramNames,
            handler,
        });
    };
    return {
        get: (pattern, handler) => register('GET', pattern, handler),
        post: (pattern, handler) => register('POST', pattern, handler),
        async invoke(method, rawUrl, { body = {}, headers = {} } = {}) {
            const parsed = new URL(rawUrl, 'http://127.0.0.1');
            const normalizedHeaders = Object.fromEntries(
                Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
            );
            for (const route of routes) {
                if (route.method !== method.toUpperCase()) {
                    continue;
                }
                const match = parsed.pathname.match(route.regex);
                if (!match) {
                    continue;
                }
                const params = {};
                route.paramNames.forEach((name, idx) => {
                    params[name] = decodeURIComponent(match[idx + 1]);
                });
                const query = Object.fromEntries(parsed.searchParams.entries());
                return await new Promise(resolve => {
                    let statusCode = 200;
                    const responseHeaders = {};
                    const response = {
                        headersSent: false,
                        status(code) {
                            statusCode = code;
                            return this;
                        },
                        setHeader(name, value) {
                            responseHeaders[name.toLowerCase()] = value;
                        },
                        json(payload) {
                            this.headersSent = true;
                            resolve({ status: statusCode, body: payload, headers: responseHeaders });
                        },
                        end() {
                            this.headersSent = true;
                            resolve({ status: statusCode, body: null, headers: responseHeaders });
                        },
                    };
                    route.handler(
                        {
                            method: method.toUpperCase(),
                            path: parsed.pathname,
                            params,
                            query,
                            body,
                            headers: normalizedHeaders,
                        },
                        response,
                        () => {},
                    );
                });
            }
            return { status: 404, body: { error: `route not found: ${method} ${parsed.pathname}` } };
        },
    };
}

function sliceFunction(source, signature, nextSignature) {
    const start = source.indexOf(signature);
    const end = source.indexOf(nextSignature, start);
    assert.ok(start >= 0 && end > start, `could not slice ${signature} .. ${nextSignature}`);
    return source.slice(start, end);
}

test('backend regressions: multi-device account/playlist isolation, search 503 resilience, QR re-login UID guard, account deletion, room leave/cache/song sync, and health check', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmcnative-audit-'));
    const tempConfig = path.join(tempDir, 'config.json');

    const upstreamCalls = [];
    let liveRoomId = 'room-preexisting';
    let liveStatusSong = { id: '101', name: '第一首', artist: '歌手A' };
    let livePlayCommandSongId = '102';
    let failAllLyrics = false;

    const neteaseMock = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => {
            raw += chunk;
        });
        req.on('end', () => {
            const parsedUrl = new URL(req.url, 'http://127.0.0.1');
            const body = raw ? JSON.parse(raw) : {};
            const cookie = req.headers.cookie || body.cookie || '';
            upstreamCalls.push({
                pathname: parsedUrl.pathname,
                query: Object.fromEntries(parsedUrl.searchParams.entries()),
                body,
                cookie,
            });
            res.setHeader('Content-Type', 'application/json');

            if (parsedUrl.pathname === '/inner/version') {
                res.end(JSON.stringify({ code: 200, data: { version: '4.32.0' } }));
                return;
            }
            if (parsedUrl.pathname === '/comment') {
                res.end(JSON.stringify({ code: 200, comment: { commentId: 'c1' } }));
                return;
            }
            if (parsedUrl.pathname === '/send/text') {
                res.end(JSON.stringify({ code: 200 }));
                return;
            }
            if (parsedUrl.pathname === '/playlist/detail') {
                res.end(JSON.stringify({ code: 200, playlist: { trackIds: [] } }));
                return;
            }
            if (parsedUrl.pathname === '/playlist/tracks') {
                res.end(JSON.stringify({ code: 200 }));
                return;
            }
            if (parsedUrl.pathname === '/search') {
                res.end(JSON.stringify({
                    code: 200,
                    result: {
                        songs: [
                            { id: 201, name: '晴空', ar: [{ name: '乐队甲' }] },
                            { id: 202, name: '小河', ar: [{ name: '乐队乙' }] },
                        ],
                    },
                }));
                return;
            }
            if (parsedUrl.pathname === '/lyric') {
                if (failAllLyrics) {
                    res.writeHead(503);
                    res.end(JSON.stringify({ code: 503, message: 'lyric service unavailable' }));
                    return;
                }
                res.end(JSON.stringify({ code: 200, lrc: { lyric: '[00:01.00]测试歌词' } }));
                return;
            }
            if (parsedUrl.pathname === '/login/qr/check') {
                res.end(JSON.stringify({
                    code: 803,
                    cookie: 'MUSIC_U=token_C; __csrf=csrf_C',
                }));
                return;
            }
            if (parsedUrl.pathname === '/user/account') {
                const uid = cookie.includes('token_C')
                    ? '3003'
                    : cookie.includes('token_B')
                        ? '2002'
                        : '1001';
                const nick = uid === '3003' ? '新号C' : uid === '2002' ? '角色B' : '奥利薇亚A';
                res.end(JSON.stringify({
                    code: 200,
                    profile: { userId: uid, nickname: nick },
                }));
                return;
            }
            if (parsedUrl.pathname === '/listentogether/status') {
                res.end(JSON.stringify({
                    code: 200,
                    data: {
                        inRoom: Boolean(liveRoomId),
                        roomInfo: liveRoomId ? { roomId: liveRoomId } : null,
                        playingInfo: {
                            songId: liveStatusSong.id,
                            songName: liveStatusSong.name,
                            artist: liveStatusSong.artist,
                            progress: 12000,
                        },
                    },
                }));
                return;
            }
            if (parsedUrl.pathname === '/listentogether/sync/playlist/get') {
                res.end(JSON.stringify({
                    code: 200,
                    data: {
                        playlist: { displayList: ['101', '102'] },
                        playCommand: {
                            targetSongId: livePlayCommandSongId,
                            playStatus: 'PLAY',
                            progress: 5000,
                            clientSeq: 3,
                        },
                    },
                }));
                return;
            }
            if (parsedUrl.pathname === '/song/detail') {
                const requestedId = String(parsedUrl.searchParams.get('ids') || body.ids || '');
                const catalog = {
                    '101': { id: 101, name: '第一首', ar: [{ name: '歌手A' }], dt: 180000 },
                    '102': { id: 102, name: '第二首', ar: [{ name: '歌手B' }], dt: 200000 },
                };
                res.end(JSON.stringify({
                    code: 200,
                    songs: catalog[requestedId] ? [catalog[requestedId]] : [],
                }));
                return;
            }
            if (parsedUrl.pathname === '/listentogether/end') {
                res.end(JSON.stringify({ code: 200 }));
                return;
            }
            if (parsedUrl.pathname === '/listentogether/play/command') {
                res.end(JSON.stringify({ code: 200 }));
                return;
            }
            res.end(JSON.stringify({ code: 200 }));
        });
    });

    await new Promise(resolve => neteaseMock.listen(0, '127.0.0.1', resolve));
    const apiPort = neteaseMock.address().port;

    // Separate server simulating an unrelated app occupying a port and returning 404 (Bug 22)
    const nonNeteaseServer = http.createServer((_req, res) => {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
    });
    await new Promise(resolve => nonNeteaseServer.listen(0, '127.0.0.1', resolve));
    const occupiedPort = nonNeteaseServer.address().port;

    fs.writeFileSync(tempConfig, JSON.stringify({
        api_base: `http://127.0.0.1:${apiPort}`,
        neteaseApi: { autoStart: false },
        enableTogetherListen: true,
        user_netease_id: '90',
        activeAccountId: 'A',
        accounts: {
            A: {
                music_u: 'token_A',
                csrf: 'csrf_A',
                label: '奥利薇亚',
                nickname: '奥利薇亚A',
                userId: '1001',
                currentPlaylist: { id: '11', name: '歌单11' },
            },
            B: {
                music_u: 'token_B',
                csrf: 'csrf_B',
                label: '另一角色',
                nickname: '角色B',
                userId: '2002',
                currentPlaylist: { id: '44', name: '歌单44' },
            },
        },
    }, null, 2));

    const prevConfigEnv = process.env.NETEASE_NATIVE_CONFIG_FILE;
    const prevApiEnv = process.env.NETEASE_NATIVE_API_BASE;
    process.env.NETEASE_NATIVE_CONFIG_FILE = tempConfig;
    process.env.NETEASE_NATIVE_API_BASE = `http://127.0.0.1:${apiPort}`;

    const router = createMiniRouter();
    try {
        await initPlugin(router);

        // Bug 22: Health check rejects 404 non-NetEase port and accepts real NeteaseCloudMusicApi
        assert.equal(await apiHealthCheck(`http://127.0.0.1:${occupiedPort}`, 800), false);
        assert.equal(await apiHealthCheck(`http://127.0.0.1:${apiPort}`, 800), true);

        // Bug 12: parseResolvedPlaybackEntry strictly rejects ID-less entries when expectedSongId is set
        assert.equal(
            parseResolvedPlaybackEntry(
                {
                    data: [
                        { url: 'https://m10.music.126.net/no-id-wrong.mp3' },
                        { id: 102, url: 'https://m10.music.126.net/exact-102.mp3' },
                    ],
                },
                'standard',
                '102',
            )?.url,
            'https://m10.music.126.net/exact-102.mp3',
        );
        assert.equal(
            parseResolvedPlaybackEntry(
                { data: [{ url: 'https://m10.music.126.net/no-id-only.mp3' }] },
                'standard',
                '102',
            ),
            null,
        );

        // Bug 1: Phone switches global active account to B and playlist to 44, while PC stays on A + playlist 11
        await router.invoke('POST', '/switch-account', { body: { accountId: 'B' } });
        await router.invoke('POST', '/set-current-playlist', {
            headers: { 'x-nmcnative-account': 'A' },
            body: { playlist_id: '44', name: '歌单44' },
        });

        upstreamCalls.length = 0;
        const pcComment = await router.invoke('POST', '/song-comments/101', {
            headers: { 'x-nmcnative-account': 'A', 'x-nmcnative-account-uid': '1001' },
            body: { content: '奥利薇亚的乐评', accountId: 'A', expectedAccountUid: '1001', expectedSongId: '101' },
        });
        assert.equal(pcComment.status, 200);
        assert.equal(pcComment.body.accountId, 'A');
        assert.match(upstreamCalls.at(-1).cookie, /MUSIC_U=token_A/);

        const pcDm = await router.invoke('POST', '/together/send-message', {
            headers: { 'x-nmcnative-account': 'A', 'x-nmcnative-account-uid': '1001' },
            body: { message: '你好呀', userId: '90', expectedRecipientId: '90', accountId: 'A', expectedAccountUid: '1001' },
        });
        assert.equal(pcDm.status, 200);
        assert.equal(pcDm.body.accountId, 'A');
        assert.match(upstreamCalls.at(-1).cookie, /MUSIC_U=token_A/);

        const pcAddTracks = await router.invoke('POST', '/add-tracks', {
            headers: { 'x-nmcnative-account': 'A', 'x-nmcnative-account-uid': '1001' },
            body: { playlist_id: '11', expected_playlist_id: '11', track_ids: ['201'], accountId: 'A', expectedAccountUid: '1001' },
        });
        assert.equal(pcAddTracks.status, 200);
        assert.equal(pcAddTracks.body.playlist_id, '11');
        const addCall = upstreamCalls.find(call => call.pathname === '/playlist/tracks');
        assert.equal(addCall.body.pid, '11');
        assert.match(addCall.cookie, /MUSIC_U=token_A/);

        // Bug 7: Lyric endpoint returning 503 for all songs does not drop search results
        failAllLyrics = true;
        const searchRes = await router.invoke('POST', '/search-with-lyric', {
            headers: { 'x-nmcnative-account': 'A' },
            body: { keyword: '晴空', limit: 5 },
        });
        failAllLyrics = false;
        assert.equal(searchRes.status, 200);
        assert.equal(searchRes.body.length, 2);
        assert.equal(searchRes.body[0].id, '201');
        assert.equal(searchRes.body[0].lyric_snippet, '');

        // Bug 13: Leaving pre-existing room after restart (empty roomCache) actually calls /listentogether/end
        upstreamCalls.length = 0;
        const leaveRes = await router.invoke('POST', '/together/leave', {
            headers: { 'x-nmcnative-account': 'A' },
            body: { accountId: 'A' },
        });
        assert.equal(leaveRes.status, 200);
        assert.equal(leaveRes.body.left, true);
        assert.equal(leaveRes.body.roomId, 'room-preexisting');
        const endCall = upstreamCalls.find(call => call.pathname === '/listentogether/end');
        assert.ok(endCall, 'expected /listentogether/end to be called');
        assert.equal(endCall.body.roomId, 'room-preexisting');

        // Bug 16 & Bug 17: Live room ID overrides stale cache, and track switch fetches Song 2's metadata instead of keeping Song 1's title
        liveRoomId = 'room-old';
        await router.invoke('GET', '/together/status', { headers: { 'x-nmcnative-account': 'A' } });
        liveRoomId = 'room-new';
        liveStatusSong = { id: '101', name: '第一首', artist: '歌手A' };
        livePlayCommandSongId = '102';
        upstreamCalls.length = 0;

        const nowPlayingRes = await router.invoke('GET', '/together/now-playing', {
            headers: { 'x-nmcnative-account': 'A' },
        });
        assert.equal(nowPlayingRes.status, 200);
        assert.equal(nowPlayingRes.body.roomId, 'room-new');
        assert.equal(nowPlayingRes.body.songId, '102');
        assert.equal(nowPlayingRes.body.songName, '第二首');
        assert.equal(nowPlayingRes.body.artist, '歌手B');

        const controlRes = await router.invoke('POST', '/together/control', {
            headers: { 'x-nmcnative-account': 'A' },
            body: { command: 'next', mode: 'local', accountId: 'A' },
        });
        assert.equal(controlRes.status, 200);
        assert.equal(controlRes.body.roomId, 'room-new');

        // Bug 20 & Bug 2: Add Account C with activate=true, QR login into A with new NetEase UID blocks stale UID mutations
        const addAccRes = await router.invoke('POST', '/add-account', {
            body: { accountId: 'C', label: '新角色C', activate: true },
        });
        assert.equal(addAccRes.status, 200);
        assert.equal(addAccRes.body.activeAccountId, 'C');

        const qrCheckRes = await router.invoke('GET', '/login/qr/check?key=testkey&targetAccountId=A');
        assert.equal(qrCheckRes.status, 200);
        assert.equal(qrCheckRes.body.code, 803);
        assert.equal(qrCheckRes.body.userId, '3003');
        assert.equal(qrCheckRes.body.identityChanged, true);
        assert.equal(qrCheckRes.body.activeAccountId, 'A');

        // Stale tab expecting old UID 1001 on slot A is blocked with 409
        const staleDm = await router.invoke('POST', '/together/send-message', {
            headers: { 'x-nmcnative-account': 'A', 'x-nmcnative-account-uid': '1001' },
            body: { message: '旧账号残留私信', userId: '90', accountId: 'A', expectedAccountUid: '1001' },
        });
        assert.equal(staleDm.status, 409);

        // Bug 21: Deleting the currently active account succeeds when >= 2 accounts exist and falls back cleanly
        const removeActiveRes = await router.invoke('POST', '/remove-account', {
            body: { accountId: 'A' },
        });
        assert.equal(removeActiveRes.status, 200);
        assert.equal(removeActiveRes.body.ok, true);
        assert.notEqual(removeActiveRes.body.activeAccountId, 'A');
    } finally {
        await exitPlugin();
        if (prevConfigEnv === undefined) {
            delete process.env.NETEASE_NATIVE_CONFIG_FILE;
        } else {
            process.env.NETEASE_NATIVE_CONFIG_FILE = prevConfigEnv;
        }
        if (prevApiEnv === undefined) {
            delete process.env.NETEASE_NATIVE_API_BASE;
        } else {
            process.env.NETEASE_NATIVE_API_BASE = prevApiEnv;
        }
        await new Promise(resolve => neteaseMock.close(resolve));
        await new Promise(resolve => nonNeteaseServer.close(resolve));
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('frontend regressions: empty/malformed JSON guard, auto-next loop & 500-song sampling, secondary AI full persona & chat, song switch comment/lyric sync, commented song dedup, recipient guard, and tool autoplay failure', async () => {
    const snippet = [
        'const TOGETHER_REPLY_CHAR_LIMIT = 60;',
        'const SPEAK_SONG_CHAR_LIMIT = 80;',
        'const SONG_COMMENT_CHAR_LIMIT = 120;',
        'const SONG_COMMENT_SENTENCE_OVERFLOW = 20;',
        "const REASONING_TAG_NAMES = 'thinking|think|analysis|reasoning|scratchpad';",
        'const DECORATIVE_FOOTER_PATTERN = /^[✧✦⋆☆★][^\\n]{1,100}[✧✦⋆☆★]$/u;',
        sliceFunction(frontendSource, 'function escapePromptVariable(', 'function renderPrompt('),
        sliceFunction(frontendSource, 'function stripReasoningArtifacts(', 'function backendBase('),
        sliceFunction(frontendSource, 'function extractFirstJsonValue(', 'function characterWorldbookNames('),
        sliceFunction(frontendSource, 'function looksLikeRawJsonArtifact(', 'async function sendCharacterPrivateMessage('),
        sliceFunction(frontendSource, 'function pickAutoNextCandidates(', 'async function playNextPlayerSong('),
        sliceFunction(frontendSource, 'function normalizeSongMatchText(', 'function existingSongsPrompt('),
        sliceFunction(frontendSource, 'function commentedTracksForActiveAccount(', 'function assertSongCommentAvailable('),
        sliceFunction(frontendSource, 'function secondaryAiCharacterContext(', 'async function quiet('),
        sliceFunction(frontendSource, 'function selectedPlayerSong(', 'async function addSelectedPlayerSongToRoom('),
    ].join('\n\n');

    let mockContext = {
        characterId: 0,
        name1: '测试玩家',
        name2: '奥利薇亚',
        characters: [
            {
                name: '奥利薇亚',
                description: 'CARD_DESC_MARKER：古典小提琴手，外表冷淡但内心敏锐。',
                personality: 'CARD_PERSONALITY_MARKER：克制、毒舌、慢热。',
                scenario: 'CARD_SCENARIO_MARKER：雨夜琴房。',
                mes_example: 'CARD_EXAMPLE_MARKER',
            },
        ],
        powerUserSettings: {
            persona_description: 'USER_PERSONA_MARKER',
        },
        chat: [
            { is_user: true, name: '测试玩家', mes: 'RECENT_CHAT_USER_MARKER：今晚雨好大。' },
            { is_user: false, name: '奥利薇亚', mes: '<thinking>hidden</thinking>RECENT_CHAT_CHAR_MARKER：把窗户关上吧。' },
        ],
    };

    const elements = new Map();
    const sandbox = {
        state: {
            activeAccountId: 'A',
            activeAccountUid: '1001',
            recentAutoPlayedIds: [],
            commentedSongIds: new Set(['A:501']),
            commentedSongsMeta: new Map([['A:501', { id: '501', name: '晴空', artist: '乐队甲' }]]),
            playerSelectionSource: 'playlist',
            playerSong: null,
            playerPlaylistTracks: [
                { id: '101', name: '晴空' },
                { id: '102', name: '小河' },
            ],
            playerSearchResults: [],
        },
        element: id => elements.get(id) || null,
        getContext: () => mockContext,
        activeCharacterName: () => '奥利薇亚',
        activeUserName: () => '测试玩家',
        substituteParams: text => String(text || '')
            .replaceAll('{{char}}', '奥利薇亚')
            .replaceAll('{{user}}', '测试玩家'),
    };
    vm.createContext(sandbox);
    vm.runInContext(`${snippet};
        this.exports = {
            parseCharacterMessages,
            extractGeneratedSingleText,
            pickAutoNextCandidates,
            filterNewSongCandidates,
            commentedTracksForActiveAccount,
            secondaryAiCharacterContext,
            selectedPlayerSong,
        };`, sandbox);
    const fn = sandbox.exports;

    // Bug 5: Empty JSON {"messages":[]} or malformed JSON must NEVER fall back to sending JSON code as DM
    assert.deepEqual(Array.from(fn.parseCharacterMessages('{"messages":[]}')), []);
    assert.deepEqual(Array.from(fn.parseCharacterMessages('```json\n{"messages":[]}\n```')), []);
    assert.deepEqual(Array.from(fn.parseCharacterMessages('<thinking>先想一下</thinking>{"messages":["", "   "]}')), []);
    assert.deepEqual(Array.from(fn.parseCharacterMessages('{}')), []);
    assert.deepEqual(Array.from(fn.parseCharacterMessages('[]')), []);
    assert.deepEqual(Array.from(fn.parseCharacterMessages('{"messages":["你好')), []);
    assert.equal(fn.extractGeneratedSingleText('{"messages":[]}'), '');
    assert.equal(fn.extractGeneratedSingleText('{}'), '');
    assert.equal(fn.extractGeneratedSingleText('{"comment":"这句词像雨夜的光。"}'), '这句词像雨夜的光。');
    assert.deepEqual(Array.from(fn.parseCharacterMessages('{"messages":["今晚也还在听这首？"]}')), ['今晚也还在听这首？']);

    // Bug 3: After switching songs (state.playerSong becomes 102 while hidden select still had 101), selectedPlayerSong returns 102
    elements.set('nmcnativePlayerPlaylistTrack', { value: '101' });
    sandbox.state.playerSong = { id: '102', name: '小河' };
    assert.equal(fn.selectedPlayerSong().id, '102');

    // Bug 9 & Bug 19: Auto-next candidates never contain currentId and sample beyond the first 8 songs in a 500-song playlist
    const bigQueue = Array.from({ length: 500 }, (_, idx) => ({
        id: String(idx + 1),
        name: `Song ${idx + 1}`,
    }));
    const sampledAcrossRuns = new Set();
    for (let run = 0; run < 10; run += 1) {
        const picked = fn.pickAutoNextCandidates(bigQueue, '1', 0, 8);
        assert.equal(picked.length, 8);
        assert.equal(picked.some(song => song.id === '1'), false, 'must never include current song 1');
        picked.forEach(song => sampledAcrossRuns.add(Number(song.id)));
    }
    assert.ok(
        [...sampledAcrossRuns].some(num => num > 20),
        'expected auto-next sampling on a 500-song queue to reach songs beyond index 20',
    );

    // Bug 10: Commented songs (and cover/version variants) are excluded from new playlist / song selection candidates
    const excluded = fn.commentedTracksForActiveAccount();
    const deduped = fn.filterNewSongCandidates(
        [
            { id: '501', name: '晴空', artist: '乐队甲' },
            { id: '999', name: '晴空 (Live版)', artist: '乐队甲' },
            { id: '502', name: '长夜', artist: '乐队丙' },
        ],
        excluded,
    );
    assert.deepEqual(Array.from(deduped, item => item.id), ['502']);

    // Bug 18: Secondary AI context receives character description, personality, scenario, user persona, and recent chat history
    const secondaryContext = fn.secondaryAiCharacterContext();
    assert.match(secondaryContext, /CARD_DESC_MARKER/);
    assert.match(secondaryContext, /CARD_PERSONALITY_MARKER/);
    assert.match(secondaryContext, /CARD_SCENARIO_MARKER/);
    assert.match(secondaryContext, /USER_PERSONA_MARKER/);
    assert.match(secondaryContext, /RECENT_CHAT_USER_MARKER/);
    assert.match(secondaryContext, /RECENT_CHAT_CHAR_MARKER/);
    assert.doesNotMatch(secondaryContext, /<thinking>/);

    // Structural checks for Bugs 2, 4, 6, 8, 11, 14, 15, 20, 21 in index.js
    assert.match(frontendSource, /state\.lyricSongId = '';\s*state\.lyricLines = \[\];/);
    assert.match(frontendSource, /String\(state\.lyricSongId \|\| ''\) === songId && state\.lyricLines\.length/);
    assert.match(frontendSource, /if \(!playback\?\.ok\)\s*\{\s*return \{\s*ok: false,/);
    assert.match(frontendSource, /for \(const selectId of \['nmcnativeTargetPlaylist', 'nmcnativePlayerPlaylist'\]\)/);
    assert.match(frontendSource, /result\.nativeInviteSent === true/);
    assert.match(frontendSource, /\/together\/native\/stop/);
    assert.doesNotMatch(frontendSource, /preferred\?\.id \|\| state\.messageContacts\[0\]\?\.id/);
});

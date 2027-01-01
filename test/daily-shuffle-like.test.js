import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { exit as exitPlugin, init as initPlugin } from '../plugin/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontend = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
const backend = fs.readFileSync(path.join(root, 'plugin', 'index.js'), 'utf8');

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

test('GET /discover/search returns both songs and playlists together and supports pagination scopes', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmc-discover-search-'));
    const configPath = path.join(tempDir, 'config.json');
    const neteaseMock = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const url = new URL(req.url, 'http://127.0.0.1');
            const body = raw ? JSON.parse(raw) : {};
            const query = { ...Object.fromEntries(url.searchParams.entries()), ...body };
            res.setHeader('Content-Type', 'application/json');
            if (url.pathname === '/cloudsearch' && String(query.type) === '1') {
                res.end(JSON.stringify({
                    code: 200,
                    result: {
                        songCount: 45,
                        songs: [{
                            id: 186016,
                            name: '晴天',
                            ar: [{ name: '周杰伦' }],
                            al: { name: '叶惠美', picUrl: 'https://p2.music.126.net/cover.jpg' },
                            dt: 269000,
                        }],
                    },
                }));
                return;
            }
            if (url.pathname === '/cloudsearch' && String(query.type) === '1000') {
                res.end(JSON.stringify({
                    code: 200,
                    result: {
                        playlistCount: 60,
                        playlists: [{
                            id: 987654,
                            name: '周杰伦经典珍藏',
                            coverImgUrl: 'https://p1.music.126.net/pl.jpg',
                            trackCount: 38,
                            playCount: 128000,
                        }],
                    },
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
    }));
    const prevConfig = process.env.NETEASE_NATIVE_CONFIG_FILE;
    const prevApi = process.env.NETEASE_NATIVE_API_BASE;
    process.env.NETEASE_NATIVE_CONFIG_FILE = configPath;
    process.env.NETEASE_NATIVE_API_BASE = `http://127.0.0.1:${port}`;
    try {
        const router = createMiniRouter();
        await initPlugin(router);
        const allRes = await router.invoke('GET', '/discover/search?keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6&type=all');
        assert.equal(allRes.status, 200);
        assert.equal(allRes.body.songs.length, 1);
        assert.equal(allRes.body.songs[0].name, '晴天');
        assert.equal(allRes.body.songs[0].coverUrl, 'https://p2.music.126.net/cover.jpg');
        assert.equal(allRes.body.songMore, true);
        assert.equal(allRes.body.playlists.length, 1);
        assert.equal(allRes.body.playlists[0].name, '周杰伦经典珍藏');
        assert.equal(allRes.body.playlistMore, true);

        const songsOnly = await router.invoke('GET', '/discover/search?keyword=%E5%91%A8%E6%9D%B0%E4%BC%A6&type=songs&offset=20');
        assert.equal(songsOnly.status, 200);
        assert.equal(songsOnly.body.songs[0].id, '186016');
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

test('backend exposes discover routes including unified song and playlist search', () => {
    for (const route of ['/discover/categories', '/discover/playlists', '/discover/search']) {
        assert.ok(backend.includes(`router.get('${route}'`), route);
    }
    for (const upstream of ['/recommend/resource', '/personalized', '/toplist', '/top/playlist', '/cloudsearch', '/playlist/hot']) {
        assert.ok(backend.includes(`requestNetease('${upstream}'`), upstream);
    }
});

test('backend exposes daily recommendation, liked ids and like toggle routes', () => {
    assert.match(backend, /router\.get\('\/recommend-songs'/);
    assert.match(backend, /requestNetease\('\/recommend\/songs'/);
    assert.match(backend, /router\.get\('\/liked-song-ids'/);
    assert.match(backend, /requestNetease\('\/likelist'/);
    // Liking writes to the account, so it must verify the expected account uid.
    assert.match(backend, /router\.post\('\/like-song', wrapRoute\(async \(request, response\) => \{\s*const \{ accountId, cookie \} = requestCookieOrThrow\(request, \{ verifyAccountUid: true \}\)/);
});

test('frontend wires dedicated discover tab with unified song+playlist search, compact daily hero, prompts in settings, play mode and like button', () => {
    assert.match(frontend, /id="nmcnativePlayerLike"/);
    assert.match(frontend, /id="nmcnativePlayMode"/);
    assert.match(frontend, /id="nmcnativeTabDiscover"/);
    assert.match(frontend, /data-nmcnative-panel="discover"/);
    assert.match(frontend, /id="nmcnativeDailyHero"/);
    assert.match(frontend, /id="nmcnativeDailyPlayBtn"/);
    assert.match(frontend, /id="nmcnativeDiscoverSearchView"/);
    assert.match(frontend, /data-nmcnative-search-scope="all"/);
    assert.match(frontend, /data-nmcnative-search-scope="songs"/);
    assert.match(frontend, /data-nmcnative-search-scope="playlists"/);
    assert.match(frontend, /data-nmcnative-settings-tab="prompts"/);
    assert.match(frontend, /data-nmcnative-settings-panel="prompts"/);
    assert.doesNotMatch(frontend, /id="nmcnativeSourceDiscover"/);
    assert.doesNotMatch(frontend, /id="nmcnativeSourceSearch"/);
    assert.doesNotMatch(frontend, /id="nmcnativePlayerSearchInput"/);
    assert.doesNotMatch(frontend, /id="nmcnativeTabPrompts"/);
    assert.match(frontend, /audio\.loop = currentPlayMode\(\) === 'one'/);
    assert.match(frontend, /playlistId === DAILY_PLAYLIST_ID\s*\? await api\('\/recommend-songs'\)/);
    assert.match(frontend, /api\(`\/discover\/playlists\?/);
    assert.match(frontend, /api\(`\/discover\/search\?/);
    // Like results must be discarded if the account changed mid-request.
    assert.match(frontend, /await api\('\/like-song'[\s\S]{0,400}assertSameAccount\(startEpoch, accountId, accountUid\)/);
});

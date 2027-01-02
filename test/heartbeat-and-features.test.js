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

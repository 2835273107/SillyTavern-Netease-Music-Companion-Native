import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveSongPlaybackUrl } from '../plugin/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('resolveSongPlaybackUrl bypasses NeteaseCloudMusicApi POST apicache and never leaks cookies in URLs', async () => {
    const requests = [];
    // Simulate NeteaseCloudMusicApi's apicache (keys by url + cookie across all methods unless bypassed).
    const simulatedApiCache = new Map();

    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => {
            raw += chunk;
        });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
            requests.push({ url: req.url, pathname, method: req.method, headers: req.headers, body });
            res.setHeader('Content-Type', 'application/json');

            const bypassHeader = Boolean(
                req.headers['x-apicache-bypass'] || req.headers['x-apicache-force-fetch'],
            );
            const cacheKey = `${req.url}::${req.headers.cookie || ''}`;
            if (!bypassHeader && simulatedApiCache.has(cacheKey)) {
                res.writeHead(200);
                res.end(simulatedApiCache.get(cacheKey));
                return;
            }

            const respondOk = payload => {
                const serialized = JSON.stringify(payload);
                if (!bypassHeader) {
                    simulatedApiCache.set(cacheKey, serialized);
                }
                res.writeHead(200);
                res.end(serialized);
            };

            if (pathname === '/song/url/v1' && body.crypto === 'weapi' && body.id === '10001') {
                respondOk({
                    code: 200,
                    data: [{ id: 10001, url: 'https://m10.music.126.net/test-10001.mp3', level: 'standard', type: 'mp3', size: 12345 }],
                });
                return;
            }
            if (pathname === '/song/url/v1' && body.crypto === 'weapi' && body.id === '10002' && body.cookie) {
                res.writeHead(400);
                res.end(JSON.stringify({ code: -460, message: '检测到您的网络环境存在风险，请稍后再试' }));
                return;
            }
            if (pathname === '/song/url/v1' && body.checkToken === true && body.id === '10002') {
                respondOk({
                    code: 200,
                    data: [{ id: 10002, url: 'https://m10.music.126.net/test-10002.mp3', level: 'standard', type: 'mp3', size: 54321 }],
                });
                return;
            }
            // Simulate a broken upstream returning song 10001's data when song 10003 was requested on weapi,
            // then returning the right song 10003 on checkToken fallback.
            if (pathname === '/song/url/v1' && body.crypto === 'weapi' && body.id === '10003') {
                respondOk({
                    code: 200,
                    data: [{ id: 10001, url: 'https://m10.music.126.net/wrong-10001.mp3', level: 'standard', type: 'mp3', size: 12345 }],
                });
                return;
            }
            if (pathname === '/song/url/v1' && body.checkToken === true && body.id === '10003') {
                respondOk({
                    code: 200,
                    data: [{ id: 10003, url: 'https://m10.music.126.net/right-10003.mp3', level: 'standard', type: 'mp3', size: 67890 }],
                });
                return;
            }
            res.writeHead(400);
            res.end(JSON.stringify({ code: -460, message: 'blocked' }));
        });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const previousApiBase = process.env.NETEASE_NATIVE_API_BASE;
    process.env.NETEASE_NATIVE_API_BASE = `http://127.0.0.1:${port}`;
    try {
        const first = await resolveSongPlaybackUrl('10001', 'MUSIC_U=dummy_secret_token', 'standard', {
            cacheKey: 'test:10001:standard',
            bypassCache: true,
        });
        assert.equal(first.url, 'https://m10.music.126.net/test-10001.mp3');
        assert.equal(requests[0].body.crypto, 'weapi');
        assert.equal(requests[0].headers['x-apicache-bypass'], 'true');
        assert.equal(requests[0].url.includes('dummy_secret_token'), false);
        assert.equal(requests[0].url.includes('MUSIC_U'), false);
        assert.equal(requests[0].url.includes('id=10001'), true);

        const cached = await resolveSongPlaybackUrl('10001', 'MUSIC_U=dummy_secret_token', 'standard', {
            cacheKey: 'test:10001:standard',
        });
        assert.equal(cached.fromCache, true);
        assert.equal(requests.length, 1);

        const secondSong = await resolveSongPlaybackUrl('10002', 'MUSIC_U=dummy_secret_token', 'standard', {
            cacheKey: 'test:10002:standard',
            bypassCache: true,
        });
        assert.equal(secondSong.url, 'https://m10.music.126.net/test-10002.mp3');

        const mismatchedGuard = await resolveSongPlaybackUrl('10003', 'MUSIC_U=dummy_secret_token', 'standard', {
            cacheKey: 'test:10003:standard',
            bypassCache: true,
        });
        assert.equal(mismatchedGuard.url, 'https://m10.music.126.net/right-10003.mp3');
    } finally {
        if (previousApiBase === undefined) {
            delete process.env.NETEASE_NATIVE_API_BASE;
        } else {
            process.env.NETEASE_NATIVE_API_BASE = previousApiBase;
        }
        await new Promise(resolve => server.close(resolve));
    }
});

test('places quick playlist drawer button next to play controls, auto-plays playlists, and supports floating lyrics drag & lock', () => {
    const frontend = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    assert.match(
        frontend,
        /<div class="nmcnative-transport-bar">[\s\S]*?nmcnativePlayerToggle[\s\S]*?nmcnativePlaylistDrawerToggle[\s\S]*?<\/div>\s*<div class="nmcnative-together-sync-wrap">/,
    );
    assert.match(frontend, /id="nmcnativePlaylistDrawer"/);
    assert.match(frontend, /class="nmcnative-playlist-vlist"/);
    assert.match(frontend, /loadPlayerPlaylistTracks\(\{\s*autoplay:\s*true\s*\}\)/);
    assert.match(frontend, /id="nmcnativeFloatingLyricsLockToggle"/);
    assert.match(frontend, /id="nmcnativeFloatingLyricsLock"/);
    assert.match(frontend, /data-float-action="lock"/);
    assert.match(frontend, /data-float-action="unlock"/);
    assert.match(frontend, /\.nmcnative-floating-lyrics\.nmcnative-float-locked\s*\{[\s\S]*?pointer-events:\s*none;/);
    assert.match(frontend, /showPeekUnlock\(/);
    assert.doesNotMatch(
        frontend,
        /@media\s*\(\s*hover:\s*none\s*\)\s*\{\s*\.nmcnative-floating-lyrics\.nmcnative-float-locked\s+\.nmcnative-float-unlock-btn/,
    );
});

import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { searchSongsResilient } from '../plugin/index.js';

async function withMockApi(handler, run) {
    const requests = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => {
            raw += chunk;
        });
        req.on('end', () => {
            const url = new URL(req.url, 'http://127.0.0.1');
            const body = raw ? JSON.parse(raw) : {};
            const query = { ...Object.fromEntries(url.searchParams.entries()), ...body };
            requests.push({ pathname: url.pathname, query, hasCookie: Boolean(req.headers.cookie) });
            res.setHeader('Content-Type', 'application/json');
            handler(url.pathname, query, req, res);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const previous = process.env.NETEASE_NATIVE_API_BASE;
    process.env.NETEASE_NATIVE_API_BASE = `http://127.0.0.1:${server.address().port}`;
    try {
        await run(requests);
    } finally {
        if (previous === undefined) {
            delete process.env.NETEASE_NATIVE_API_BASE;
        } else {
            process.env.NETEASE_NATIVE_API_BASE = previous;
        }
        await new Promise(resolve => server.close(resolve));
    }
}

const upstream502 = res => {
    res.writeHead(502);
    res.end(JSON.stringify({ code: 502, msg: 'Request failed with status code 405' }));
};

test('song search falls back when NeteaseCloudMusicApi /search returns 502', async () => {
    await withMockApi((pathname, query, req, res) => {
        if (pathname === '/search') {
            upstream502(res);
            return;
        }
        if (pathname === '/cloudsearch') {
            res.end(JSON.stringify({
                code: 200,
                result: { songs: [{ id: 301, name: '晴天', ar: [{ name: '周杰伦' }], al: { name: '叶惠美' } }] },
            }));
            return;
        }
        res.writeHead(404);
        res.end('{}');
    }, async requests => {
        const songs = await searchSongsResilient('晴天', 5, 'MUSIC_U=dummy');
        assert.equal(songs.length, 1);
        assert.equal(songs[0].id, '301');
        assert.equal(songs[0].artist, '周杰伦');
        assert.deepEqual(requests.map(r => r.pathname), ['/search', '/cloudsearch']);
    });
});

test('song search falls back to anonymous search when logged-in requests are rejected', async () => {
    await withMockApi((pathname, query, req, res) => {
        if (req.headers.cookie) {
            upstream502(res);
            return;
        }
        res.end(JSON.stringify({ code: 200, result: { songs: [{ id: 401, name: '小河', artists: [{ name: '乐队乙' }] }] } }));
    }, async requests => {
        const songs = await searchSongsResilient('小河', 3, 'MUSIC_U=dummy');
        assert.equal(songs[0].id, '401');
        assert.equal(requests.at(-1).hasCookie, false);
        assert.ok(requests.some(r => r.query.crypto === 'weapi'));
    });
});

test('song search surfaces the real upstream reason when every attempt fails', async () => {
    await withMockApi((pathname, query, req, res) => upstream502(res), async requests => {
        await assert.rejects(
            () => searchSongsResilient('任意', 3, 'MUSIC_U=dummy'),
            error => /Request failed with status code 405/.test(error.message) && error.status === 502,
        );
        assert.equal(requests.length, 5);
    });
});

test('a clean empty search result is returned without extra retries', async () => {
    await withMockApi((pathname, query, req, res) => {
        res.end(JSON.stringify({ code: 200, result: { songs: [] } }));
    }, async requests => {
        const songs = await searchSongsResilient('不存在的歌名xyz', 3, 'MUSIC_U=dummy');
        assert.deepEqual(songs, []);
        assert.equal(requests.length, 1);
    });
});

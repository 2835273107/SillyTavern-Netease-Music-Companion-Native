import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontend = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
const backend = fs.readFileSync(path.join(root, 'plugin', 'index.js'), 'utf8');

test('backend exposes discover routes', () => {
    for (const route of ['/discover/categories', '/discover/playlists']) {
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

test('frontend wires dedicated discover tab with daily hero card, prompts inside settings, play mode and like button', () => {
    assert.match(frontend, /id="nmcnativePlayerLike"/);
    assert.match(frontend, /id="nmcnativePlayMode"/);
    assert.match(frontend, /id="nmcnativeTabDiscover"/);
    assert.match(frontend, /data-nmcnative-panel="discover"/);
    assert.match(frontend, /id="nmcnativeDailyHero"/);
    assert.match(frontend, /id="nmcnativeDailyPlayBtn"/);
    assert.match(frontend, /data-nmcnative-settings-tab="prompts"/);
    assert.match(frontend, /data-nmcnative-settings-panel="prompts"/);
    assert.doesNotMatch(frontend, /id="nmcnativeSourceDiscover"/);
    assert.doesNotMatch(frontend, /id="nmcnativeTabPrompts"/);
    assert.match(frontend, /audio\.loop = currentPlayMode\(\) === 'one'/);
    assert.match(frontend, /playlistId === DAILY_PLAYLIST_ID\s*\? await api\('\/recommend-songs'\)/);
    assert.match(frontend, /api\(`\/discover\/playlists\?/);
    // Like results must be discarded if the account changed mid-request.
    assert.match(frontend, /await api\('\/like-song'[\s\S]{0,400}assertSameAccount\(startEpoch, accountId, accountUid\)/);
});

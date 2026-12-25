import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { exit as exitPlugin, init as initPlugin } from '../plugin/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontendSource = fs.readFileSync(path.join(root, 'index.js'), 'utf8');

function loadDeviceDiagnostics() {
    const start = frontendSource.indexOf('function detectClientDevice(');
    const end = frontendSource.indexOf('function isMobileClient(');
    assert.ok(start > 0 && end > start, 'device diagnostics slice not found');
    const context = vm.createContext({});
    vm.runInContext(
        `${frontendSource.slice(start, end)}
        this.exports = { detectClientDevice, diagnoseTogetherAccess };`,
        context,
    );
    return context.exports;
}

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
                    const response = {
                        headersSent: false,
                        status(code) {
                            statusCode = code;
                            return this;
                        },
                        setHeader() {},
                        json(payload) {
                            this.headersSent = true;
                            resolve({ status: statusCode, body: payload });
                        },
                        end() {
                            this.headersSent = true;
                            resolve({ status: statusCode, body: null });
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
            return { status: 404, body: { error: 'not found' } };
        },
    };
}

test('detectClientDevice distinguishes phones (including desktop-site mode) from desktop PCs and touch laptops', () => {
    const { detectClientDevice } = loadDeviceDiagnostics();

    assert.equal(
        detectClientDevice({
            userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
            maxTouchPoints: 5,
        }),
        'mobile',
    );
    assert.equal(
        detectClientDevice({
            userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
            userAgentDataMobile: true,
            maxTouchPoints: 5,
        }),
        'mobile',
    );
    // iPadOS Safari desktop UA
    assert.equal(
        detectClientDevice({
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
            maxTouchPoints: 5,
        }),
        'mobile',
    );
    // Android Chrome with "Request Desktop Site" enabled
    assert.equal(
        detectClientDevice({
            userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
            userAgentDataMobile: false,
            maxTouchPoints: 5,
            coarseNoHover: true,
            viewportWidth: 980,
            screenWidth: 393,
        }),
        'mobile',
    );

    // Windows desktop PC
    assert.equal(
        detectClientDevice({
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
            userAgentDataMobile: false,
            maxTouchPoints: 0,
            coarseNoHover: false,
            viewportWidth: 1920,
            screenWidth: 1920,
        }),
        'desktop',
    );
    // Windows touch laptop (has touchscreen, but Windows NT & trackpad hover)
    assert.equal(
        detectClientDevice({
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
            userAgentDataMobile: false,
            maxTouchPoints: 10,
            coarseNoHover: false,
            viewportWidth: 1440,
            screenWidth: 1440,
        }),
        'desktop',
    );
    // macOS desktop/laptop
    assert.equal(
        detectClientDevice({
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
            userAgentDataMobile: false,
            maxTouchPoints: 0,
            coarseNoHover: false,
            viewportWidth: 1512,
            screenWidth: 1512,
        }),
        'desktop',
    );
});

test('diagnoseTogetherAccess reports device unsupported without logging on mobile, and specific causes on desktop', () => {
    const { diagnoseTogetherAccess } = loadDeviceDiagnostics();

    // Mobile always says device unsupported and never logs
    const mobileIssue = diagnoseTogetherAccess({
        device: 'mobile',
        togetherEnabled: true,
        loggedIn: true,
    });
    assert.equal(mobileIssue.code, 'mobile_unsupported');
    assert.equal(mobileIssue.supported, false);
    assert.equal(mobileIssue.blocking, true);
    assert.equal(mobileIssue.shouldLog, false);
    assert.match(mobileIssue.message, /设备不支持/);

    // Desktop: backend down
    const backendDown = diagnoseTogetherAccess({
        device: 'desktop',
        backendReachable: false,
        backendError: '请求超时',
    });
    assert.equal(backendDown.code, 'backend_unreachable');
    assert.equal(backendDown.shouldLog, true);
    assert.match(backendDown.detail, /enableServerPlugins: true/);

    // Desktop: NeteaseCloudMusicApi down
    const apiDown = diagnoseTogetherAccess({
        device: 'desktop',
        neteaseApi: { ready: false, error: '端口 3000 被占用' },
    });
    assert.equal(apiDown.code, 'netease_api_down');
    assert.equal(apiDown.shouldLog, true);
    assert.match(apiDown.detail, /端口 3000 被占用/);

    // Desktop: enableTogetherListen false + missing user_netease_id
    const configOff = diagnoseTogetherAccess({
        device: 'desktop',
        togetherEnabled: false,
        diagnostics: { userNeteaseIdConfigured: false, userNeteaseIdValid: false },
    });
    assert.equal(configOff.code, 'config_disabled_and_no_uid');
    assert.equal(configOff.shouldLog, true);
    assert.match(configOff.detail, /plugins\/netease-music-companion-native\/config\.json/);
    assert.match(configOff.detail, /enableTogetherListen/);
    assert.match(configOff.detail, /user_netease_id/);

    // Desktop: not logged in vs cookie expired
    const notLoggedIn = diagnoseTogetherAccess({
        device: 'desktop',
        togetherEnabled: true,
        loggedIn: false,
        accountLabel: '角色小号',
        diagnostics: { hasCookie: false, userNeteaseIdConfigured: true, userNeteaseIdValid: true },
    });
    assert.equal(notLoggedIn.code, 'not_logged_in');
    assert.equal(notLoggedIn.action?.id, 'goto-account');
    assert.match(notLoggedIn.detail, /角色小号/);

    const cookieExpired = diagnoseTogetherAccess({
        device: 'desktop',
        togetherEnabled: true,
        loggedIn: false,
        accountLabel: '角色小号',
        diagnostics: { hasCookie: true, userNeteaseIdConfigured: true, userNeteaseIdValid: true },
    });
    assert.equal(cookieExpired.code, 'cookie_expired');
    assert.match(cookieExpired.title, /过期/);

    // Desktop: invalid user_netease_id & same UID as character account
    const badUid = diagnoseTogetherAccess({
        device: 'desktop',
        togetherEnabled: true,
        loggedIn: true,
        diagnostics: { userNeteaseIdConfigured: true, userNeteaseIdValid: false },
    });
    assert.equal(badUid.code, 'invalid_user_id');
    assert.match(badUid.detail, /纯数字/);

    const sameUid = diagnoseTogetherAccess({
        device: 'desktop',
        togetherEnabled: true,
        loggedIn: true,
        diagnostics: {
            userNeteaseIdConfigured: true,
            userNeteaseIdValid: true,
            userNeteaseIdSameAsAccount: true,
        },
    });
    assert.equal(sameUid.code, 'same_user_id_as_account');
    assert.match(sameUid.detail, /不能自己邀请自己/);

    // Desktop: native mode client missing & account mismatch
    const missingClient = diagnoseTogetherAccess({
        device: 'desktop',
        togetherEnabled: true,
        loggedIn: true,
        mode: 'native',
        diagnostics: {
            userNeteaseIdConfigured: true,
            userNeteaseIdValid: true,
            native: {
                remoteConfigured: false,
                serviceScriptFound: true,
                desktopPlatformSupported: true,
                desktopClientFound: false,
            },
        },
    });
    assert.equal(missingClient.code, 'native_client_not_found');
    assert.equal(missingClient.action?.id, 'switch-local');
    assert.match(missingClient.detail, /cloudmusic\.exe/);

    const mismatch = diagnoseTogetherAccess({
        device: 'desktop',
        togetherEnabled: true,
        loggedIn: true,
        mode: 'native',
        diagnostics: {
            userNeteaseIdConfigured: true,
            userNeteaseIdValid: true,
            native: {
                remoteConfigured: false,
                serviceScriptFound: true,
                desktopPlatformSupported: true,
                desktopClientFound: true,
            },
        },
        nativeStatus: { accountMatchesClient: false },
    });
    assert.equal(mismatch.code, 'native_account_mismatch');

    // Desktop: ready!
    const ready = diagnoseTogetherAccess({
        device: 'desktop',
        togetherEnabled: true,
        loggedIn: true,
        mode: 'local',
        neteaseApi: { ready: true },
        diagnostics: {
            userNeteaseIdConfigured: true,
            userNeteaseIdValid: true,
            userNeteaseIdSameAsAccount: false,
        },
    });
    assert.equal(ready, null);
});

test('backend suppresses Together log entries from mobile clients while returning sanitized togetherDiagnostics', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmcnative-device-'));
    const tempConfig = path.join(tempDir, 'config.json');

    const neteaseMock = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname === '/inner/version') {
            res.end(JSON.stringify({ code: 200, data: { version: '4.32.0' } }));
            return;
        }
        if (pathname === '/user/account') {
            res.end(JSON.stringify({ code: 200, profile: { userId: '1001', nickname: '角色号' } }));
            return;
        }
        res.writeHead(502);
        res.end(JSON.stringify({ code: 502, msg: 'upstream together failure' }));
    });
    await new Promise(resolve => neteaseMock.listen(0, '127.0.0.1', resolve));
    const apiPort = neteaseMock.address().port;

    fs.writeFileSync(tempConfig, JSON.stringify({
        api_base: `http://127.0.0.1:${apiPort}`,
        neteaseApi: { autoStart: false },
        enableTogetherListen: true,
        user_netease_id: 'SECRET_BAD_UID',
        activeAccountId: 'A',
        accounts: {
            A: {
                music_u: 'secret_music_u_value',
                csrf: 'secret_csrf_value',
                label: '角色号',
                nickname: '角色号',
                userId: '1001',
                currentPlaylist: { id: '', name: '' },
            },
        },
    }, null, 2));

    const prevConfig = process.env.NETEASE_NATIVE_CONFIG_FILE;
    const prevApi = process.env.NETEASE_NATIVE_API_BASE;
    process.env.NETEASE_NATIVE_CONFIG_FILE = tempConfig;
    process.env.NETEASE_NATIVE_API_BASE = `http://127.0.0.1:${apiPort}`;

    const router = createMiniRouter();
    try {
        await initPlugin(router);
        await router.invoke('POST', '/logs/clear');

        const statusRes = await router.invoke('GET', '/status', {
            headers: { 'x-nmcnative-client-device': 'desktop' },
        });
        assert.equal(statusRes.status, 200);
        assert.equal(statusRes.body.togetherDiagnostics.userNeteaseIdConfigured, true);
        assert.equal(statusRes.body.togetherDiagnostics.userNeteaseIdValid, false);
        assert.equal(JSON.stringify(statusRes.body).includes('SECRET_BAD_UID'), false);
        assert.equal(JSON.stringify(statusRes.body).includes('secret_music_u_value'), false);

        // Mobile requests to /together/* return device unsupported and write ZERO backend logs
        const mobileTogether = await router.invoke('GET', '/together/status', {
            headers: { 'x-nmcnative-client-device': 'mobile' },
        });
        assert.equal(mobileTogether.status, 403);
        assert.match(mobileTogether.body.error, /手机端.*不支持/);

        const mobileCreate = await router.invoke('POST', '/together/native/create', {
            headers: { 'x-nmcnative-client-device': 'mobile' },
        });
        assert.equal(mobileCreate.status, 403);
        assert.match(mobileCreate.body.error, /手机端.*不支持/);

        const logsAfterMobile = await router.invoke('GET', '/logs?since=0');
        assert.equal(logsAfterMobile.body.logs.length, 0, 'mobile together errors must not be written to backend logs');

        // Desktop requests still log concrete together errors normally
        const desktopCreate = await router.invoke('POST', '/together/native/create', {
            headers: { 'x-nmcnative-client-device': 'desktop' },
        });
        assert.equal(desktopCreate.status, 400);
        assert.match(desktopCreate.body.error, /user_netease_id.*纯数字/);

        const logsAfterDesktop = await router.invoke('GET', '/logs?since=0');
        assert.equal(logsAfterDesktop.body.logs.length, 1);
        assert.match(logsAfterDesktop.body.logs[0].message, /POST \/together\/native\/create/);
    } finally {
        await exitPlugin();
        if (prevConfig === undefined) {
            delete process.env.NETEASE_NATIVE_CONFIG_FILE;
        } else {
            process.env.NETEASE_NATIVE_CONFIG_FILE = prevConfig;
        }
        if (prevApi === undefined) {
            delete process.env.NETEASE_NATIVE_API_BASE;
        } else {
            process.env.NETEASE_NATIVE_API_BASE = prevApi;
        }
        await new Promise(resolve => neteaseMock.close(resolve));
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

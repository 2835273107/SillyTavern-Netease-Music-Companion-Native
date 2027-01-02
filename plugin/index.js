import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable, pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { TogetherBridge, isPrivateHost } from './together-bridge.js';

export const info = {
    id: 'netease-music-native',
    name: 'Netease Music Companion Native',
    description: 'Independent native with secure multi-account controls and native Listen Together integration.',
};

const PLUGIN_DIR = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(PLUGIN_DIR, 'config.json');
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
const DEFAULT_API_BASE = 'http://localhost:3000';
const MAX_TRACKS_PER_REQUEST = 20;
const REQUEST_TIMEOUT_MS = 20_000;
const SECONDARY_AI_TIMEOUT_MS = 120_000;
const SECONDARY_AI_TASKS = new Set(['playlist', 'autoNext', 'comment', 'private']);

let settings = null;

const RESERVED_ACCOUNT_IDS = new Set(['__proto__', 'constructor', 'prototype']);

// Own-property lookup so ids like "__proto__" or "constructor" can never
// resolve to Object.prototype members (prototype pollution).
function hasAccount(accountId) {
    return typeof accountId === 'string'
        && ACCOUNT_ID_PATTERN.test(accountId)
        && !RESERVED_ACCOUNT_IDS.has(accountId)
        && Object.hasOwn(settings?.accounts || {}, accountId);
}
let uidCache = new Map();
let roomCache = new Map();
let playbackUrlCache = new Map();
const PLAYBACK_URL_CACHE_TTL_MS = 120_000;
const PLAYBACK_URL_CACHE_LIMIT = 80;
const nativeBridge = new TogetherBridge();
let shutdownHookBound = false;
let apiProcess = null;
let apiStartPromise = null;
let apiStartedByPlugin = false;
let apiLastError = '';
let apiStderrTail = '';

// In-memory ring buffer shown in the plugin's "运行日志" window. Messages are
// the same sanitized texts already printed to the console (never cookies,
// request bodies or upstream payloads).
const BACKEND_LOG_LIMIT = 200;
const backendLogs = [];
let backendLogSeq = 0;

export function pluginLog(level, message) {
    const text = String(message ?? '').slice(0, 1000);
    backendLogSeq += 1;
    backendLogs.push({ id: backendLogSeq, time: Date.now(), level, message: text });
    if (backendLogs.length > BACKEND_LOG_LIMIT) {
        backendLogs.splice(0, backendLogs.length - BACKEND_LOG_LIMIT);
    }
    const line = `[netease-music-native] ${text}`;
    if (level === 'error' || level === 'warning') {
        console.warn(line);
    } else {
        console.log(line);
    }
}

class PublicError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.name = 'PublicError';
        this.status = status;
    }
}

function cleanText(value, maxLength = 200) {
    return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
}

function cleanMessageText(value, maxLength = 500) {
    return String(value ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, maxLength);
}

function emptyAccount(label = '默认账号') {
    return {
        music_u: '',
        csrf: '',
        label,
        nickname: '',
        userId: '',
        currentPlaylist: { id: '', name: '' },
    };
}

function normalizePlaylist(value) {
    return {
        id: cleanText(value?.id, 80),
        name: cleanText(value?.name, 200),
    };
}

function normalizeAccount(value, fallbackLabel = '默认账号') {
    const account = value && typeof value === 'object' ? value : {};
    return {
        music_u: cleanText(account.music_u, 4096),
        csrf: cleanText(account.csrf, 512),
        label: cleanText(account.label, 80) || fallbackLabel,
        nickname: cleanText(account.nickname, 80),
        userId: cleanText(account.userId, 80),
        currentPlaylist: normalizePlaylist(account.currentPlaylist),
    };
}

export function normalizeApiBase(value) {
    const text = cleanText(value, 500) || DEFAULT_API_BASE;
    let parsed;
    try {
        parsed = new URL(text);
    } catch {
        throw new PublicError('api_base 不是有效 URL');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new PublicError('api_base 仅支持 http 或 https');
    }
    if (parsed.protocol === 'http:' && !isPrivateHost(parsed.hostname)) {
        throw new PublicError('公网 api_base 必须使用 HTTPS；HTTP 仅允许本机或私有网段');
    }
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
}

function normalizeSecondaryAiUrl(value) {
    const text = cleanText(value, 1000);
    if (!text) {
        return '';
    }
    let parsed;
    try {
        parsed = new URL(text);
    } catch {
        throw new PublicError('副 API URL 不是有效地址');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new PublicError('副 API 仅支持 HTTP 或 HTTPS');
    }
    if (parsed.protocol === 'http:' && !isPrivateHost(parsed.hostname)) {
        throw new PublicError('公网副 API 必须使用 HTTPS；HTTP 仅允许本机或私有网段');
    }
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
}

function normalizeSecondaryAi(value) {
    const raw = value && typeof value === 'object' ? value : {};
    const modules = raw.modules && typeof raw.modules === 'object' ? raw.modules : {};
    return {
        enabled: raw.enabled === true,
        name: cleanText(raw.name, 80) || '副 API',
        url: normalizeSecondaryAiUrl(raw.url),
        apiKey: cleanText(raw.apiKey, 4096),
        model: cleanText(raw.model, 200),
        maxOutputTokens: Math.max(
            64,
            Math.min(8192, Number(raw.maxOutputTokens) || 512),
        ),
        modules: {
            playlist: modules.playlist !== false,
            autoNext: modules.autoNext === true,
            comment: modules.comment === true,
            private: modules.private === true,
        },
    };
}

function secondaryAiApiKey() {
    return cleanText(
        process.env.NETEASE_NATIVE_SECONDARY_AI_KEY || settings?.secondaryAi?.apiKey,
        4096,
    );
}

function publicSecondaryAiConfig() {
    const config = settings?.secondaryAi || normalizeSecondaryAi({});
    return {
        enabled: config.enabled,
        name: config.name,
        url: config.url,
        model: config.model,
        maxOutputTokens: config.maxOutputTokens,
        modules: { ...config.modules },
        hasApiKey: Boolean(secondaryAiApiKey()),
    };
}

function secondaryAiEnabledForTask(task) {
    const config = settings?.secondaryAi;
    return Boolean(
        config?.enabled
        && config.url
        && config.model
        && SECONDARY_AI_TASKS.has(task)
        && config.modules?.[task],
    );
}

function secondaryAiChatUrl() {
    const base = normalizeSecondaryAiUrl(settings?.secondaryAi?.url);
    if (!base) {
        throw new PublicError('请先填写副 API URL');
    }
    if (/\/chat\/completions$/i.test(base)) {
        return base;
    }
    return `${base}${/\/v1$/i.test(base) ? '' : '/v1'}/chat/completions`;
}

function secondaryAiModelsUrl() {
    const chatUrl = secondaryAiChatUrl();
    return chatUrl.replace(/\/chat\/completions$/i, '/models');
}

function secondaryAiHeaders() {
    const key = secondaryAiApiKey();
    return {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
    };
}

async function fetchSecondaryAiModels() {
    let response;
    try {
        response = await fetch(secondaryAiModelsUrl(), {
            method: 'GET',
            headers: secondaryAiHeaders(),
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (error) {
        throw new PublicError(
            ['AbortError', 'TimeoutError'].includes(error?.name)
                ? '副 API 模型列表请求超时'
                : '无法连接副 API 模型列表',
            502,
        );
    }
    const text = await response.text();
    let body = {};
    try {
        body = text ? JSON.parse(text) : {};
    } catch {
        throw new PublicError('副 API 模型列表返回了无法解析的响应', 502);
    }
    if (!response.ok) {
        throw new PublicError(
            cleanText(body?.error?.message || body?.message, 240)
                || `副 API 模型列表请求失败 (${response.status})`,
            502,
        );
    }
    const models = (Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [])
        .map(item => cleanText(typeof item === 'string' ? item : item?.id || item?.name, 200))
        .filter(Boolean)
        .slice(0, 500);
    return models;
}

async function generateWithSecondaryAi({ task, prompt, maxOutputTokens }) {
    if (!secondaryAiEnabledForTask(task)) {
        throw new PublicError('副 API 未启用该模块', 409);
    }
    const content = String(prompt || '').trim().slice(0, 200_000);
    if (!content) {
        throw new PublicError('prompt 不能为空');
    }
    let response;
    try {
        response = await fetch(secondaryAiChatUrl(), {
            method: 'POST',
            headers: secondaryAiHeaders(),
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.timeout(SECONDARY_AI_TIMEOUT_MS),
            body: JSON.stringify({
                model: settings.secondaryAi.model,
                messages: [
                    {
                        role: 'system',
                        content: '严格完成用户消息中的生成任务，并遵守其中要求的输出格式。',
                    },
                    { role: 'user', content },
                ],
                max_tokens: Math.max(
                    64,
                    Math.min(
                        8192,
                        Number(maxOutputTokens) || settings.secondaryAi.maxOutputTokens,
                    ),
                ),
                temperature: 0.75,
            }),
        });
    } catch (error) {
        throw new PublicError(
            ['AbortError', 'TimeoutError'].includes(error?.name)
                ? '副 API 请求超时'
                : '无法连接副 API',
            502,
        );
    }
    const text = await response.text();
    let body = {};
    try {
        body = text ? JSON.parse(text) : {};
    } catch {
        throw new PublicError('副 API 返回了无法解析的响应', 502);
    }
    if (!response.ok) {
        throw new PublicError(
            cleanText(body?.error?.message || body?.message, 240)
                || `副 API 请求失败 (${response.status})`,
            502,
        );
    }
    const rawContent = body?.choices?.[0]?.message?.content
        ?? body?.choices?.[0]?.text
        ?? body?.output_text
        ?? '';
    const output = Array.isArray(rawContent)
        ? rawContent.map(part => cleanText(part?.text || part?.content || part, 20_000)).join('\n')
        : String(rawContent || '').trim();
    if (!output) {
        throw new PublicError('副 API 没有返回文本内容', 502);
    }
    return output;
}

function isLocalApiBase(apiBase = getApiBase()) {
    try {
        const hostname = new URL(apiBase).hostname.toLowerCase().replace(/^\[|\]$/g, '');
        return ['localhost', '127.0.0.1', '::1'].includes(hostname);
    } catch {
        return false;
    }
}

export async function apiHealthCheck(apiBase = getApiBase(), timeoutMs = 1200) {
    try {
        const versionResponse = await fetch(`${apiBase}/inner/version`, {
            cache: 'no-store',
            headers: {
                Accept: 'application/json',
                'x-apicache-bypass': 'true',
            },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (versionResponse.ok) {
            const payload = await versionResponse.json().catch(() => null);
            const code = Number(payload?.code);
            const version = payload?.data?.version ?? payload?.version;
            if (code === 200 && typeof version === 'string' && version.trim().length > 0) {
                return true;
            }
        }
    } catch {
        // Fall through to legacy NeteaseCloudMusicApi homepage check.
    }
    try {
        const rootResponse = await fetch(`${apiBase}/`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (rootResponse.ok) {
            const html = await rootResponse.text();
            if (/网易云音乐\s*API|NeteaseCloudMusicApi/i.test(html)) {
                return true;
            }
        }
    } catch {
        // Service is unreachable.
    }
    return false;
}

async function isHttpPortOccupiedByOtherService(apiBase = getApiBase(), timeoutMs = 900) {
    try {
        const response = await fetch(`${apiBase}/inner/version`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(timeoutMs),
        });
        void response.body?.cancel?.();
        return !(await apiHealthCheck(apiBase, timeoutMs));
    } catch {
        return false;
    }
}

function resolveNeteaseApiEntry() {
    const apiSettings = settings?.neteaseApi || {};
    const configured = cleanText(
        process.env.NETEASE_NATIVE_API_DIR || apiSettings.projectPath,
        2000,
    );
    const managedEntry = path.join(
        PLUGIN_DIR,
        'netease-api-runtime',
        'node_modules',
        'NeteaseCloudMusicApi',
        'app.js',
    );
    const commonDirectories = [
        managedEntry,
        path.join(PLUGIN_DIR, '..', '..', 'NeteaseCloudMusicApi'),
        path.join(PLUGIN_DIR, '..', '..', 'netease-cloud-music-api'),
        'D:\\NeteaseCloudMusicApi',
        'D:\\netease-cloud-music-api',
        'C:\\NeteaseCloudMusicApi',
    ];
    const candidates = [];
    if (configured) {
        const resolved = path.resolve(configured);
        const configuredEntry = cleanText(apiSettings.entry, 500);
        if (configuredEntry) {
            candidates.push(path.resolve(resolved, configuredEntry));
        }
        if (resolved.toLowerCase().endsWith('.js')) {
            candidates.push(resolved);
        } else {
            candidates.push(path.join(resolved, 'app.js'), path.join(resolved, 'server.js'));
        }
    }
    candidates.push(...commonDirectories);
    for (const candidate of candidates) {
        try {
            if (fs.statSync(candidate).isFile()) {
                return {
                    entry: candidate,
                    cwd: path.dirname(candidate),
                };
            }
        } catch {
            // Keep looking.
        }
    }
    return null;
}

function describeNeteaseApiService() {
    return {
        autoStart: settings?.neteaseApi?.autoStart === true,
        managed: apiStartedByPlugin,
        running: Boolean(apiProcess && !apiProcess.killed),
        pid: apiProcess?.pid || null,
        error: apiLastError,
    };
}

async function ensureNeteaseApiService() {
    const apiBase = getApiBase();
    const apiSettings = settings?.neteaseApi || {};
    if (!isLocalApiBase(apiBase) || apiSettings.autoStart !== true) {
        return {
            ...describeNeteaseApiService(),
            ready: await apiHealthCheck(apiBase),
        };
    }
    if (await apiHealthCheck(apiBase)) {
        apiLastError = '';
        return { ...describeNeteaseApiService(), ready: true, external: !apiStartedByPlugin };
    }
    if (await isHttpPortOccupiedByOtherService(apiBase)) {
        apiLastError = `API 端口 (${apiBase}) 已被其他非 NeteaseCloudMusicApi 程序占用，请释放该端口或修改 config.json 中的 api_base`;
        throw new PublicError(apiLastError, 503);
    }
    if (apiStartPromise) {
        return apiStartPromise;
    }
    apiStartPromise = (async () => {
        const resolved = resolveNeteaseApiEntry();
        if (!resolved) {
            apiLastError = '未找到 NeteaseCloudMusicApi。请安装受管运行时，或在 config.json 的 neteaseApi.projectPath 中填写项目路径';
            throw new PublicError(apiLastError, 503);
        }
        const url = new URL(apiBase);
        const port = Number(url.port) || 3000;
        const nodePath = cleanText(
            process.env.NETEASE_NATIVE_NODE_PATH || apiSettings.nodePath,
            2000,
        ) || process.execPath;
        apiLastError = '';
        const child = spawn(nodePath, [resolved.entry], {
            cwd: resolved.cwd,
            env: {
                ...process.env,
                HOST: '127.0.0.1',
                PORT: String(port),
            },
            // Keep stderr so a crashing/blocked NeteaseCloudMusicApi explains itself
            // instead of silently never coming up.
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
        });
        apiStderrTail = '';
        child.stderr?.setEncoding?.('utf8');
        child.stderr?.on('data', chunk => {
            apiStderrTail = `${apiStderrTail}${chunk}`.slice(-2000);
        });
        apiProcess = child;
        apiStartedByPlugin = true;
        child.once('error', error => {
            apiLastError = cleanText(error?.message, 500) || 'NeteaseCloudMusicApi 启动失败';
            apiProcess = null;
            apiStartedByPlugin = false;
        });
        child.once('exit', code => {
            if (apiProcess === child) {
                apiProcess = null;
                apiStartedByPlugin = false;
            }
            if (code !== 0 && code !== null) {
                const reason = cleanText(apiStderrTail.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | '), 400);
                apiLastError = `NeteaseCloudMusicApi 已退出（代码 ${code}）${reason ? `：${reason}` : ''}`;
                pluginLog('error', apiLastError);
            }
        });
        const timeoutMs = Math.max(3000, Math.min(60000, Number(apiSettings.startupTimeoutMs) || 30000));
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (await apiHealthCheck(apiBase, 700)) {
                return { ...describeNeteaseApiService(), ready: true, external: false };
            }
            if (!apiProcess) {
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 300));
        }
        try {
            child.kill();
        } catch {
            // Ignore process cleanup errors.
        }
        apiProcess = null;
        apiStartedByPlugin = false;
        apiLastError ||= `NeteaseCloudMusicApi 在 ${timeoutMs}ms 内未就绪`;
        throw new PublicError(apiLastError, 503);
    })().finally(() => {
        apiStartPromise = null;
    });
    return apiStartPromise;
}

async function stopNeteaseApiService() {
    apiStartPromise = null;
    if (!apiProcess || !apiStartedByPlugin) {
        return;
    }
    const child = apiProcess;
    apiProcess = null;
    apiStartedByPlugin = false;
    try {
        child.kill();
    } catch {
        // Ignore process cleanup errors.
    }
}

function getConfigFile() {
    const override = cleanText(process.env.NETEASE_NATIVE_CONFIG_FILE, 2000);
    return override ? path.resolve(override) : CONFIG_FILE;
}

function writeConfig() {
    const configFile = getConfigFile();
    const configDir = path.dirname(configFile);
    const serialized = `${JSON.stringify(settings, null, 2)}\n`;
    const temporaryFile = `${configFile}.tmp`;
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporaryFile, serialized, { mode: 0o600 });
    try {
        fs.chmodSync(temporaryFile, 0o600);
    } catch {
        // Some Windows and shared filesystems do not implement POSIX modes.
    }
    try {
        fs.renameSync(temporaryFile, configFile);
    } catch {
        fs.rmSync(configFile, { force: true });
        fs.renameSync(temporaryFile, configFile);
    }
}

function loadAndNormalizeConfig() {
    const configFile = getConfigFile();
    fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });

    let raw = {};
    let shouldWrite = false;
    if (fs.existsSync(configFile)) {
        try {
            raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        } catch {
            throw new Error('config.json 无法解析，请先修复或移走该文件');
        }
    } else {
        shouldWrite = true;
    }

    let accounts;
    if (!raw.accounts || typeof raw.accounts !== 'object' || Array.isArray(raw.accounts)) {
        const legacyMusicU = cleanText(raw.music_u, 4096);
        const legacyCsrf = cleanText(raw.csrf, 512);
        const envMusicU = cleanText(process.env.NETEASE_NATIVE_MUSIC_U, 4096);
        const envCsrf = cleanText(process.env.NETEASE_NATIVE_CSRF, 512);

        if (legacyMusicU) {
            accounts = {
                default: {
                    ...emptyAccount(cleanText(raw.charName, 80) || '默认账号'),
                    music_u: legacyMusicU,
                    csrf: legacyCsrf,
                    currentPlaylist: normalizePlaylist(raw.currentPlaylist),
                },
            };
        } else if (envMusicU || envCsrf) {
            accounts = {
                default: {
                    ...emptyAccount('环境变量账号'),
                    music_u: envMusicU,
                    csrf: envCsrf,
                },
            };
        } else {
            accounts = { default: emptyAccount() };
        }
        shouldWrite = true;
    } else {
        accounts = {};
        for (const [accountId, account] of Object.entries(raw.accounts)) {
            if (!ACCOUNT_ID_PATTERN.test(accountId)) {
                shouldWrite = true;
                continue;
            }
            accounts[accountId] = normalizeAccount(account, accountId);
        }
        if (Object.keys(accounts).length === 0) {
            accounts.default = emptyAccount();
            shouldWrite = true;
        }
    }

    let activeAccountId = cleanText(raw.activeAccountId, 32);
    if (!ACCOUNT_ID_PATTERN.test(activeAccountId) || !accounts[activeAccountId]) {
        activeAccountId = Object.keys(accounts)[0];
        shouldWrite = true;
    }

    const rawNative = raw.togetherNative && typeof raw.togetherNative === 'object'
        ? raw.togetherNative
        : raw.togetherPoc && typeof raw.togetherPoc === 'object'
            ? raw.togetherPoc
        : {};
    if (raw.togetherPoc && !raw.togetherNative) {
        shouldWrite = true;
    }
    const rawNeteaseApi = raw.neteaseApi && typeof raw.neteaseApi === 'object'
        ? raw.neteaseApi
        : {};
    if (!raw.neteaseApi || typeof raw.neteaseApi !== 'object') {
        shouldWrite = true;
    }
    if (!raw.secondaryAi || typeof raw.secondaryAi !== 'object') {
        shouldWrite = true;
    }
    const normalized = {
        api_base: normalizeApiBase(raw.api_base),
        neteaseApi: {
            autoStart: rawNeteaseApi.autoStart !== false,
            projectPath: cleanText(
                process.env.NETEASE_NATIVE_API_DIR || rawNeteaseApi.projectPath,
                2000,
            ),
            entry: cleanText(rawNeteaseApi.entry, 500),
            nodePath: cleanText(
                process.env.NETEASE_NATIVE_NODE_PATH || rawNeteaseApi.nodePath,
                2000,
            ),
            startupTimeoutMs: Math.max(
                3000,
                Math.min(60000, Number(rawNeteaseApi.startupTimeoutMs) || 30000),
            ),
        },
        accounts,
        activeAccountId,
        user_netease_id: cleanText(raw.user_netease_id, 80),
        enableTogetherListen: raw.enableTogetherListen === true,
        secondaryAi: normalizeSecondaryAi(raw.secondaryAi),
        togetherNative: {
            autoStart: rawNative.autoStart === true,
            pythonPath: cleanText(rawNative.pythonPath, 1000),
            appPath: cleanText(rawNative.appPath, 1000),
            debugPort: Number.isInteger(Number(rawNative.debugPort)) ? Number(rawNative.debugPort) : 9222,
            port: Number.isInteger(Number(rawNative.port)) ? Number(rawNative.port) : 3472,
            remoteUrl: cleanText(process.env.NETEASE_NATIVE_NATIVE_URL || rawNative.remoteUrl, 1000),
            remoteToken: cleanText(process.env.NETEASE_NATIVE_NATIVE_TOKEN || rawNative.remoteToken, 1000),
        },
    };

    settings = normalized;
    if (shouldWrite) {
        writeConfig();
    }
}

function getActiveAccount() {
    const accountId = settings?.activeAccountId;
    if (!accountId || !hasAccount(accountId)) {
        throw new PublicError('没有可用的活动账号', 409);
    }
    return { accountId, account: settings.accounts[accountId] };
}

function extractRequestedAccountId(request) {
    if (!request) {
        return '';
    }
    const headerValue = request.headers?.['x-nmcnative-account']
        || request.headers?.['x-netease-account-id']
        || '';
    const raw = request.body?.accountId ?? request.query?.accountId ?? headerValue;
    return cleanText(Array.isArray(raw) ? raw[0] : raw, 32);
}

function getRequestAccount(request) {
    const requestedId = extractRequestedAccountId(request);
    if (requestedId) {
        if (!hasAccount(requestedId)) {
            throw new PublicError('当前页面选择的账号不存在或已被删除，请刷新账号状态', 409);
        }
        return {
            accountId: requestedId,
            account: settings.accounts[requestedId],
            explicit: true,
        };
    }
    return {
        ...getActiveAccount(),
        explicit: false,
    };
}

function assertExpectedAccountUid(request, account) {
    if (!request) {
        return;
    }
    const headerUid = request.headers?.['x-nmcnative-account-uid'] || '';
    const expectedUid = cleanText(
        request.body?.expectedAccountUid ?? headerUid,
        80,
    );
    const actualUid = cleanText(account?.userId, 80);
    if (expectedUid && actualUid && expectedUid !== actualUid) {
        throw new PublicError('当前账号槽位登录的网易云身份已变更，已拦截本次操作以防串号', 409);
    }
}

function accountCookie(account) {
    let musicU = cleanText(account?.music_u, 4096);
    let csrf = cleanText(account?.csrf, 512);

    if (!musicU) {
        musicU = cleanText(process.env.NETEASE_NATIVE_MUSIC_U, 4096);
        csrf = csrf || cleanText(process.env.NETEASE_NATIVE_CSRF, 512);
    }
    if (!musicU) {
        return '';
    }

    const parts = [`MUSIC_U=${musicU.replace(/[;\r\n]/g, '')}`];
    if (csrf) {
        parts.push(`__csrf=${csrf.replace(/[;\r\n]/g, '')}`);
    }
    return parts.join('; ');
}

function activeCookieOrThrow() {
    const { account } = getActiveAccount();
    const cookie = accountCookie(account);
    if (!cookie) {
        throw new PublicError('未登录或 Cookie 失效', 401);
    }
    return cookie;
}

function requestCookieOrThrow(request, { verifyAccountUid = false } = {}) {
    const resolved = getRequestAccount(request);
    if (verifyAccountUid) {
        assertExpectedAccountUid(request, resolved.account);
    }
    const cookie = accountCookie(resolved.account);
    if (!cookie) {
        throw new PublicError('未登录或 Cookie 失效', 401);
    }
    return { ...resolved, cookie };
}

function publicAccounts(activeAccountId = settings.activeAccountId) {
    return Object.entries(settings.accounts).map(([id, account]) => ({
        id,
        label: account.label,
        nickname: account.nickname,
        userId: account.userId || '',
        active: id === activeAccountId,
    }));
}

function getApiBase() {
    return normalizeApiBase(process.env.NETEASE_NATIVE_API_BASE || settings?.api_base);
}

function buildFixedUrl(endpoint, params = {}) {
    if (typeof endpoint !== 'string' || !endpoint.startsWith('/') || endpoint.startsWith('//')) {
        throw new PublicError('内部接口路径无效', 500);
    }
    const url = new URL(endpoint, `${getApiBase()}/`);
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null || value === '') {
            continue;
        }
        url.searchParams.set(key, String(value));
    }
    return url;
}

export async function requestNetease(endpoint, { method = 'GET', params = {}, cookie = '' } = {}) {
    try {
        const payload = { ...params };
        const paramCookie = payload.cookie;
        delete payload.cookie;
        const effectiveCookie = cleanText(cookie || paramCookie, 8192);
        const originalMethod = String(method).toUpperCase();
        // Keep non-secret read query params in the URL for originally-GET endpoints so
        // upstream caches/proxies that ignore POST bodies never collide different songIds
        // or playlistIds, while login cookies stay strictly in headers/body (never in URLs).
        const urlParams = {};
        if (originalMethod === 'GET') {
            for (const [key, value] of Object.entries(payload)) {
                if (!/cookie|music_u|csrf|token/i.test(key)) {
                    urlParams[key] = value;
                }
            }
        }
        const upperMethod = effectiveCookie ? 'POST' : originalMethod;
        if (effectiveCookie) {
            payload.cookie = effectiveCookie;
        }

        const url = buildFixedUrl(endpoint, urlParams);
        const headers = {
            Accept: 'application/json',
            // NeteaseCloudMusicApi mounts apicache globally across all HTTP methods
            // using req.originalUrl + req.cookies (ignoring req.body), which otherwise
            // serves the first song's URL/lyrics for 2 minutes on subsequent POST calls.
            'x-apicache-bypass': 'true',
            'x-apicache-force-fetch': 'true',
        };
        if (upperMethod !== 'GET') {
            headers['Content-Type'] = 'application/json';
        }
        if (effectiveCookie) {
            headers.Cookie = effectiveCookie;
        }
        const requestOptions = {
            method: upperMethod,
            headers,
            body: upperMethod === 'GET' ? undefined : JSON.stringify(payload),
            cache: 'no-store',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        };
        if (apiStartPromise) {
            await apiStartPromise.catch(() => {});
        }
        let response;
        try {
            response = await fetch(url, requestOptions);
        } catch (firstError) {
            if (
                apiStartPromise
                || ['TimeoutError', 'AbortError'].includes(firstError?.name)
                || settings?.neteaseApi?.autoStart !== true
                || !isLocalApiBase()
            ) {
                throw firstError;
            }
            await ensureNeteaseApiService();
            response = await fetch(url, {
                ...requestOptions,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        }

        // Self-heal: if the local API answers with a gateway-style error or garbage
        // and is not actually a healthy NeteaseCloudMusicApi (crashed, hung, or a
        // stale process), (re)start the managed runtime once and retry.
        let text = await response.text();
        const looksBroken = [502, 503, 504].includes(response.status) || !isJsonText(text);
        if (
            looksBroken
            && !apiStartPromise
            && settings?.neteaseApi?.autoStart === true
            && isLocalApiBase()
            && !(await apiHealthCheck())
        ) {
            await ensureNeteaseApiService();
            response = await fetch(url, {
                ...requestOptions,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            text = await response.text();
        }
        let body;
        try {
            body = text ? JSON.parse(text) : {};
        } catch {
            throw new PublicError(
                `NeteaseCloudMusicApi 返回了无法解析的响应 (${response.status})，请确认 ${getApiBase()} 上运行的是网易云 API`,
                502,
            );
        }
        if (!response.ok) {
            // NeteaseCloudMusicApi reports its own upstream network failures as
            // HTTP 502 with the real reason in `msg`, so surface that too.
            const upstreamMessage = cleanText(
                body?.message
                || body?.error
                || (typeof body?.msg === 'string' ? body.msg : ''),
                240,
            );
            const error = new PublicError(
                upstreamMessage
                    ? `NeteaseCloudMusicApi 请求失败 (${response.status}): ${upstreamMessage}`
                    : `NeteaseCloudMusicApi 请求失败 (${response.status})`,
                502,
            );
            error.upstreamStatus = response.status;
            throw error;
        }
        const setCookies = typeof response.headers.getSetCookie === 'function'
            ? response.headers.getSetCookie()
            : [];
        return { body, setCookies };
    } catch (error) {
        if (['AbortError', 'TimeoutError'].includes(error?.name)) {
            throw new PublicError('NeteaseCloudMusicApi 请求超时', 504);
        }
        if (error instanceof PublicError) {
            throw error;
        }
        throw new PublicError('无法连接 NeteaseCloudMusicApi，插件自动启动也未成功', 502);
    }
}

function isJsonText(text) {
    if (!text) {
        return true;
    }
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}

function upstreamData(body) {
    return body && typeof body === 'object' && body.data !== undefined ? body.data : body;
}

function extractProfile(body) {
    const data = upstreamData(body) || {};
    const profile = data.profile || body?.profile || {};
    const account = data.account || body?.account || {};
    return {
        nickname: cleanText(profile.nickname || account.nickname, 80),
        userId: cleanText(profile.userId || account.userId || account.id, 80),
    };
}

function privateMessageText(value, depth = 0) {
    if (depth > 4 || value === undefined || value === null) {
        return '';
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
            return '';
        }
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                return privateMessageText(JSON.parse(trimmed), depth + 1);
            } catch {
                return cleanText(trimmed, 1000);
            }
        }
        return cleanText(trimmed, 1000);
    }
    if (typeof value !== 'object') {
        return cleanText(value, 1000);
    }
    for (const key of ['msg', 'pushMsg', 'content', 'title']) {
        const nested = privateMessageText(value[key], depth + 1);
        if (nested) {
            return nested;
        }
    }
    return '';
}

function privateProfile(user) {
    return {
        userId: cleanText(user?.userId || user?.id, 80),
        name: cleanText(user?.remarkName || user?.nickname || user?.name, 100) || '网易云用户',
    };
}

function normalizePrivateContact(item, selfId) {
    const wrapper = item?.user || {};
    const from = privateProfile(item?.fromUser);
    const to = privateProfile(item?.toUser);
    const contact = from.userId && from.userId !== selfId ? from : to;
    const lastMessage = privateMessageText(item?.lastMsg || wrapper.lastMsg);
    return {
        id: contact.userId,
        name: contact.name,
        lastMessage,
        lastMessageAt: Number(item?.lastMsgTime || wrapper.lastMsgTime) || 0,
        unread: Number(wrapper.newMsgCount || item?.newMsgCount) || 0,
        lastFromSelf: cleanText(wrapper.fromUserId, 80) === selfId,
    };
}

function normalizePrivateHistory(body, selfId, fallbackContact = null) {
    const data = upstreamData(body) || {};
    const rawMessages = Array.isArray(data.msgs) ? data.msgs : [];
    const messages = rawMessages.map(item => {
        const from = privateProfile(item?.fromUser);
        const to = privateProfile(item?.toUser);
        const fromSelf = from.userId === selfId;
        const senderName = fromSelf
            ? '你'
            : from.name || fallbackContact?.name || '网易云用户';
        return {
            id: cleanText(item?.id, 80),
            sender: fromSelf ? 'user' : 'contact',
            senderName,
            text: privateMessageText(item?.msg) || '暂不支持预览这条消息，请在网易云客户端查看。',
            time: Number(item?.time) || 0,
            recipientId: to.userId,
        };
    }).filter(message => message.id || message.text);
    messages.sort((left, right) => left.time - right.time);
    return {
        messages,
        hasMore: data.more === true,
    };
}

function findCookieValue(cookieText, name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = String(cookieText || '').match(new RegExp(`(?:^|[;,\\s])${escaped}=([^;,\\s]+)`, 'i'));
    return match?.[1] || '';
}

function extractLoginCookies(body, setCookies) {
    const flatten = (value) => {
        if (Array.isArray(value)) {
            return value.map(flatten).join(';');
        }
        return typeof value === 'string' ? value : '';
    };
    const cookieText = [
        ...(Array.isArray(setCookies) ? setCookies : []),
        flatten(body?.cookie),
        flatten(body?.data?.cookie),
    ].join(';');
    return {
        musicU: findCookieValue(cookieText, 'MUSIC_U'),
        csrf: findCookieValue(cookieText, '__csrf'),
    };
}

function parseLyricSnippet(lyric = '', maxChars = 0) {
    const snippet = String(lyric)
        .split(/\r?\n/)
        .map(line => line.replace(/^\[[^\]]+\]\s*/, '').trim())
        .filter(line => line && !/^\[[^\]]+\]$/.test(line) && !/^(作词|作曲|编曲|制作人|混音|母带|出品)\s*[:：]/.test(line))
        .slice(0, 14)
        .join('\n');
    return Number(maxChars) > 0 ? snippet.slice(0, maxChars) : snippet;
}

function normalizeTrackIds(input) {
    if (!Array.isArray(input)) {
        throw new PublicError('track_ids 必须是数组');
    }
    const normalized = [];
    const seen = new Set();
    for (const value of input) {
        const id = cleanText(value, 80);
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        normalized.push(id);
    }
    const truncated = normalized.length > MAX_TRACKS_PER_REQUEST;
    return {
        ids: normalized.slice(0, MAX_TRACKS_PER_REQUEST),
        truncated,
        originalUniqueCount: normalized.length,
    };
}

function normalizePlaylistPrivacy(value) {
    if (typeof value === 'boolean') {
        // NeteaseCloudMusicApi 4.x uses 0 for public and 10 for private.
        return value ? '10' : '0';
    }
    if ([0, 10, '0', '10'].includes(value)) {
        return String(value);
    }
    return '0';
}

function levelToBitrate(level) {
    if (level === 'lossless') {
        return 999000;
    }
    if (level === 'exhigh') {
        return 320000;
    }
    if (level === 'higher') {
        return 192000;
    }
    return 128000;
}

export function parseResolvedPlaybackEntry(body, fallbackLevel = 'standard', expectedSongId = '') {
    const data = Array.isArray(body?.data)
        ? body.data
        : Array.isArray(upstreamData(body)?.data)
            ? upstreamData(body).data
            : [];
    const targetId = cleanText(expectedSongId, 80);
    const hasExactId = item => Boolean(
        item
        && item.id !== undefined
        && item.id !== null
        && String(item.id) === targetId,
    );
    const entry = targetId
        ? (data.find(item => hasExactId(item) && cleanText(item.url, 2000))
            || data.find(hasExactId))
        : data[0];
    const url = cleanText(entry?.url, 2000);
    if (!url) {
        return null;
    }
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        return null;
    }
    return {
        url: parsed.toString(),
        type: cleanText(entry?.type, 40),
        level: cleanText(entry?.level, 40) || fallbackLevel,
        size: Number(entry?.size) || 0,
        freeTrial: Boolean(entry?.freeTrialInfo),
    };
}

function rememberPlaybackUrl(cacheKey, value) {
    if (!cacheKey || !value?.url) {
        return;
    }
    playbackUrlCache.delete(cacheKey);
    playbackUrlCache.set(cacheKey, {
        value,
        expiresAt: Date.now() + PLAYBACK_URL_CACHE_TTL_MS,
    });
    while (playbackUrlCache.size > PLAYBACK_URL_CACHE_LIMIT) {
        playbackUrlCache.delete(playbackUrlCache.keys().next().value);
    }
}

export async function resolveSongPlaybackUrl(
    songId,
    cookie,
    level = 'standard',
    { cacheKey = '', bypassCache = false } = {},
) {
    const safeLevel = ['standard', 'higher', 'exhigh', 'lossless'].includes(level)
        ? level
        : 'standard';
    if (cacheKey && !bypassCache) {
        const cached = playbackUrlCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            return { ...cached.value, fromCache: true };
        }
        playbackUrlCache.delete(cacheKey);
    }

    // NetEase's mobile eapi /song/url/v1 frequently returns -460 ("检测到您的网络环境存在风险")
    // when called without mobile anti-cheat signing. Prefer Web API (weapi) and PC API (api)
    // first, then fall back to checkToken, legacy /song/url, and anonymous weapi for public tracks.
    const attempts = [
        {
            endpoint: '/song/url/v1',
            params: { id: songId, level: safeLevel, crypto: 'weapi' },
            cookie,
        },
        {
            endpoint: '/song/url/v1',
            params: { id: songId, level: safeLevel, crypto: 'api' },
            cookie,
        },
        {
            endpoint: '/song/url/v1',
            params: { id: songId, level: safeLevel, checkToken: true },
            cookie,
        },
        {
            endpoint: '/song/url',
            params: { id: songId, br: levelToBitrate(safeLevel), crypto: 'weapi' },
            cookie,
        },
    ];
    if (cookie) {
        attempts.push({
            endpoint: '/song/url/v1',
            params: { id: songId, level: safeLevel, crypto: 'weapi' },
            cookie: '',
        });
    }

    let trialFallback = null;
    let sawEmptySuccess = false;
    let lastError = null;
    for (const attempt of attempts) {
        try {
            const { body } = await requestNetease(attempt.endpoint, {
                params: attempt.params,
                cookie: attempt.cookie,
            });
            const resolved = parseResolvedPlaybackEntry(body, safeLevel, songId);
            if (!resolved) {
                const rawList = Array.isArray(body?.data)
                    ? body.data
                    : Array.isArray(upstreamData(body)?.data)
                        ? upstreamData(body).data
                        : [];
                if (rawList.some(item => item && String(item.id) === String(songId) && !item.url)) {
                    sawEmptySuccess = true;
                }
                continue;
            }
            if (!resolved.freeTrial) {
                rememberPlaybackUrl(cacheKey, resolved);
                return resolved;
            }
            trialFallback ||= resolved;
        } catch (error) {
            lastError = error;
        }
    }
    if (trialFallback) {
        rememberPlaybackUrl(cacheKey, trialFallback);
        return trialFallback;
    }
    if (!sawEmptySuccess && lastError instanceof PublicError && lastError.status === 504) {
        throw lastError;
    }
    throw new PublicError(
        (!sawEmptySuccess && cleanText(lastError?.message, 240))
            || '网易云未返回可播放地址，歌曲可能需要会员、已下架或当前账号无权播放',
        502,
    );
}

function normalIdList(value) {
    const source = value?.result ?? value?.list ?? value;
    if (!Array.isArray(source)) {
        return [];
    }
    return [...new Set(source
        .map(item => cleanText(item?.songId ?? item?.id ?? item, 80))
        .filter(id => /^\d{1,20}$/.test(id)))];
}

function syncRoomCacheFromStatus(accountId, current) {
    const liveRoomId = cleanText(current?.roomId, 240);
    const cached = roomCache.get(accountId);
    if (liveRoomId) {
        if (!cached || cached.roomId !== liveRoomId) {
            roomCache.set(accountId, {
                roomId: liveRoomId,
                inviteUrl: legacyRoomInviteUrl(liveRoomId),
            });
        }
        return liveRoomId;
    }
    return cleanText(cached?.roomId, 240);
}

async function getTogetherSnapshot(accountId, cookie) {
    const { body: statusBody } = await requestNetease('/listentogether/status', { cookie });
    const current = parseCurrentSong(statusBody);
    const roomId = syncRoomCacheFromStatus(accountId, current);
    if (!roomId) {
        throw new PublicError('当前不在一起听房间中', 409);
    }
    const { body: syncBody } = await requestNetease('/listentogether/sync/playlist/get', {
        method: 'POST',
        params: { roomId },
        cookie,
    });
    const data = upstreamData(syncBody) || {};
    const playlist = data.playlist || {};
    const displayList = normalIdList(playlist.displayList);
    const randomList = normalIdList(playlist.randomList);
    return {
        roomId,
        current,
        playlist,
        displayList,
        randomList: randomList.length ? randomList : displayList,
        playCommand: data.playCommand || data.playInfo || {},
        versions: Array.isArray(playlist.version)
            ? playlist.version.map(item => ({
                userId: cleanText(item?.userId, 80),
                version: Number(item?.version) || 0,
            }))
            : [],
    };
}

function normalizeCoverUrl(value) {
    const raw = cleanText(value, 1000);
    if (!raw) {
        return '';
    }
    try {
        const parsed = new URL(raw.replace(/^http:\/\//i, 'https://'));
        if (parsed.protocol !== 'https:') {
            return '';
        }
        const host = parsed.hostname.toLowerCase();
        if (host !== 'music.126.net' && !host.endsWith('.music.126.net') && !host.endsWith('.126.net')) {
            return '';
        }
        return parsed.toString();
    } catch {
        return '';
    }
}

async function roomPlaylistResponse(accountId, cookie) {
    const snapshot = await getTogetherSnapshot(accountId, cookie);
    const ids = snapshot.displayList.slice(0, 100);
    let songs = [];
    if (ids.length) {
        const detail = await requestNetease('/song/detail', {
            params: { ids: ids.join(',') },
            cookie,
        });
        const rawSongs = upstreamData(detail.body)?.songs || detail.body?.songs || [];
        const byId = new Map(rawSongs.map(song => [String(song.id), song]));
        songs = ids.map(id => {
            const song = byId.get(id) || {};
            const artists = song.ar || song.artists || [];
            return {
                id,
                name: cleanText(song.name, 200) || `歌曲 ${id}`,
                artist: artists.map(item => item.name).filter(Boolean).join(', '),
                album: cleanText(song.al?.name || song.album?.name, 200),
                duration: Number(song.dt || song.duration) || 0,
                coverUrl: normalizeCoverUrl(song.al?.picUrl || song.album?.picUrl),
            };
        });
    }
    return {
        roomId: snapshot.roomId,
        songs,
        currentSongId: cleanText(
            snapshot.playCommand.targetSongId || snapshot.current.songId,
            80,
        ),
        playStatus: cleanText(snapshot.playCommand.playStatus, 40),
        progress: Number(snapshot.playCommand.progress) || 0,
        clientSeq: Number(snapshot.playCommand.clientSeq) || 0,
    };
}

function normalizeRoomPlayStatus(value) {
    const text = String(value ?? '').toUpperCase();
    if (text === '2' || text === 'PLAY') {
        return 'PLAY';
    }
    if (text === '1' || text === 'PAUSE') {
        return 'PAUSE';
    }
    return text;
}

async function nativeRoomPlaylistResponse(cookie) {
    const state = await nativeBridge.getRoomPlaylist();
    const ids = Array.isArray(state.trackIds)
        ? state.trackIds.map(id => cleanText(id, 80)).filter(Boolean)
        : [];
    let songs = [];
    if (ids.length) {
        const detail = await requestNetease('/song/detail', {
            params: { ids: ids.join(',') },
            cookie,
        });
        const rawSongs = upstreamData(detail.body)?.songs || detail.body?.songs || [];
        const byId = new Map(rawSongs.map(song => [String(song.id), song]));
        songs = ids.map(id => {
            const song = byId.get(id) || {};
            return {
                id,
                name: cleanText(song.name, 200) || `歌曲 ${id}`,
                artist: (song.ar || song.artists || [])
                    .map(item => item.name)
                    .filter(Boolean)
                    .join(', '),
                album: cleanText(song.al?.name || song.album?.name, 200),
                duration: Number(song.dt || song.duration) || 0,
                coverUrl: normalizeCoverUrl(song.al?.picUrl || song.album?.picUrl),
            };
        });
    }
    return {
        roomId: '',
        songs,
        currentSongId: cleanText(state.currentSongId, 80),
        playStatus: normalizeRoomPlayStatus(state.playStatus),
        progress: Number(state.progress) || 0,
        clientSeq: Number(state.clientSeq) || 0,
    };
}

async function replaceTogetherRoomPlaylist(accountId, cookie, nextIds) {
    const snapshot = await getTogetherSnapshot(accountId, cookie);
    const account = hasAccount(accountId) ? settings.accounts[accountId] : getActiveAccount().account;
    let userId = cleanText(account.userId || uidCache.get(accountId), 80);
    if (!userId) {
        const accountResponse = await requestNetease('/user/account', { cookie });
        const profile = extractProfile(accountResponse.body);
        userId = cleanText(profile.userId, 80);
        if (userId) {
            account.userId = userId;
            account.nickname = profile.nickname || account.nickname;
            uidCache.set(accountId, userId);
        }
    }
    if (!userId) {
        throw new PublicError('当前账号缺少网易云数字用户 ID，请重新检查登录状态');
    }
    const versions = snapshot.versions.map(item => ({ ...item }));
    const mine = versions.find(item => item.userId === userId);
    if (mine) {
        mine.version += 1;
    } else {
        versions.push({ userId, version: 1 });
    }
    const displayList = [...new Set(nextIds)];
    await requestNetease('/api', {
        method: 'POST',
        params: {
            uri: '/api/listen/together/sync/list/command/report',
            crypto: 'eapi',
            data: JSON.stringify({
                roomId: snapshot.roomId,
                playlistParam: JSON.stringify({
                    commandType: 'REPLACE',
                    version: versions,
                    anchorSongId: '',
                    anchorPosition: -1,
                    playMode: 'ORDER_LOOP',
                    randomList: displayList,
                    displayList,
                }),
            }),
        },
        cookie,
    });
    return { ...snapshot, displayList, versions };
}

async function playTogetherRoomSong(accountId, cookie, targetSongId) {
    const snapshot = await getTogetherSnapshot(accountId, cookie);
    const target = cleanText(targetSongId, 80);
    if (!/^\d{1,20}$/.test(target)) {
        throw new PublicError('targetSongId 无效');
    }
    if (!snapshot.displayList.includes(target)) {
        throw new PublicError('目标歌曲不在当前一起听房间歌单中');
    }
    const formerSongId = cleanText(
        snapshot.playCommand.targetSongId || snapshot.current.songId,
        80,
    ) || '-1';
    const nextSeq = (Number(snapshot.playCommand.clientSeq) || 0) + 1;
    await requestNetease('/listentogether/play/command', {
        method: 'POST',
        params: {
            roomId: snapshot.roomId,
            commandType: 'GOTO',
            progress: 0,
            playStatus: 'PLAY',
            formerSongId,
            targetSongId: target,
            clientSeq: nextSeq,
        },
        cookie,
    });
    return { roomId: snapshot.roomId, targetSongId: target, clientSeq: nextSeq };
}

async function controlTogetherRoom(accountId, cookie, command) {
    const normalized = cleanText(command, 20).toLowerCase();
    if (!['play', 'pause', 'next', 'previous'].includes(normalized)) {
        throw new PublicError('command 仅支持 play、pause、next、previous');
    }
    const snapshot = await getTogetherSnapshot(accountId, cookie);
    const list = snapshot.displayList;
    if (!list.length) {
        throw new PublicError('当前一起听房间歌单为空');
    }
    const currentSongId = cleanText(
        snapshot.playCommand.targetSongId || snapshot.current.songId,
        80,
    ) || list[0];
    const currentIndex = Math.max(0, list.indexOf(currentSongId));
    let targetSongId = currentSongId;
    let commandType;
    if (normalized === 'next') {
        targetSongId = list[(currentIndex + 1) % list.length];
        commandType = 'GOTO';
    } else if (normalized === 'previous') {
        targetSongId = list[(currentIndex - 1 + list.length) % list.length];
        commandType = 'GOTO';
    } else {
        commandType = normalized === 'play' ? 'PLAY' : 'PAUSE';
    }
    const nextSeq = (Number(snapshot.playCommand.clientSeq) || 0) + 1;
    await requestNetease('/listentogether/play/command', {
        method: 'POST',
        params: {
            roomId: snapshot.roomId,
            commandType,
            progress: commandType === 'GOTO'
                ? 0
                : Number(snapshot.playCommand.progress) || 0,
            playStatus: normalized === 'pause' ? 'PAUSE' : 'PLAY',
            formerSongId: currentSongId || '-1',
            targetSongId,
            clientSeq: nextSeq,
        },
        cookie,
    });
    return {
        roomId: snapshot.roomId,
        command: normalized,
        targetSongId,
        clientSeq: nextSeq,
    };
}

async function fetchPlaylistTrackIds(playlistId, cookie) {
    const { body } = await requestNetease('/playlist/detail', {
        params: { id: playlistId },
        cookie,
    });
    const playlist = body?.playlist || upstreamData(body)?.playlist || {};
    if (Array.isArray(playlist.trackIds)) {
        return playlist.trackIds.map(item => cleanText(item?.id ?? item, 80)).filter(Boolean);
    }
    if (Array.isArray(playlist.tracks)) {
        return playlist.tracks.map(item => cleanText(item?.id, 80)).filter(Boolean);
    }
    return [];
}

async function addTracksToPlaylist(
    playlistId,
    requestedIds,
    cookie,
    { skipExistingCheck = false } = {},
) {
    const existingIds = skipExistingCheck
        ? new Set()
        : new Set(await fetchPlaylistTrackIds(playlistId, cookie));
    const toAdd = requestedIds.filter(id => !existingIds.has(id));
    const skipped = requestedIds.length - toAdd.length;
    if (toAdd.length === 0) {
        return { added: 0, skipped };
    }

    const { body } = await requestNetease('/playlist/tracks', {
        method: 'POST',
        params: {
            op: 'add',
            pid: playlistId,
            tracks: toAdd.join(','),
        },
        cookie,
    });
    const code = Number(body?.code ?? upstreamData(body)?.code);
    if (Number.isFinite(code) && code !== 200) {
        throw new PublicError(cleanText(body?.message || body?.error, 240) || '添加歌曲失败', 502);
    }
    return { added: toAdd.length, skipped };
}

async function createPlaylist(name, privacy, cookie) {
    const { body } = await requestNetease('/playlist/create', {
        method: 'POST',
        params: { name, privacy },
        cookie,
    });
    const data = upstreamData(body) || {};
    const playlistId = cleanText(data.id || data.playlist?.id || data.playlistId, 80);
    if (!playlistId) {
        throw new PublicError(cleanText(body?.message, 240) || '创建歌单失败', 502);
    }
    return { playlist_id: playlistId, name };
}

// Song search must not hard-fail on one flaky upstream call: NeteaseCloudMusicApi
// returns 502 whenever its eapi request to interface.music.163.com fails or is
// rejected. Fall back across endpoints (search / cloudsearch), crypto modes
// (eapi -> weapi on music.163.com) and finally anonymous search, which does not
// need a login at all. Only song-search endpoints are ever used here.
const SONG_SEARCH_ATTEMPTS = [
    { endpoint: '/search', params: {}, withCookie: true },
    { endpoint: '/cloudsearch', params: {}, withCookie: true },
    { endpoint: '/search', params: { crypto: 'weapi' }, withCookie: true },
    { endpoint: '/cloudsearch', params: {}, withCookie: false },
    { endpoint: '/search', params: { crypto: 'weapi' }, withCookie: false },
];

export async function searchSongsResilient(keyword, limit, cookie) {
    let lastError = null;
    let emptyResult = null;
    for (const attempt of SONG_SEARCH_ATTEMPTS) {
        try {
            const searchResponse = await requestNetease(attempt.endpoint, {
                params: { keywords: keyword, limit, type: 1, ...attempt.params },
                cookie: attempt.withCookie ? cookie : '',
            });
            const songs = normalizeSearchSongs(searchResponse.body);
            if (songs.length) {
                return songs;
            }
            if (!lastError) {
                // A clean, successful empty answer on the first try is a real "no results".
                return songs;
            }
            emptyResult ||= songs;
        } catch (error) {
            lastError = error;
            pluginLog(
                'warning',
                `搜索 ${attempt.endpoint}${attempt.params.crypto ? ` (${attempt.params.crypto})` : ''}${attempt.withCookie ? '' : ' (匿名)'} 失败，尝试下一种方式: ${error?.message || error}`,
            );
        }
    }
    if (emptyResult) {
        return emptyResult;
    }
    throw lastError || new PublicError('网易云搜索失败', 502);
}

function normalizeSearchSongs(body) {
    const data = upstreamData(body) || {};
    const songs = Array.isArray(data.songs) ? data.songs
        : Array.isArray(data.result?.songs) ? data.result.songs
            : Array.isArray(body?.result?.songs) ? body.result.songs : [];
    return songs.map(song => ({
        id: cleanText(song.id, 80),
        name: cleanText(song.name, 200),
        artist: (song.artists || song.ar || []).map(item => cleanText(item.name, 80)).filter(Boolean).join(', '),
        album: cleanText(song.album?.name || song.al?.name, 200),
        duration: Number(song.duration || song.dt) || 0,
        coverUrl: normalizeCoverUrl(song.album?.picUrl || song.al?.picUrl),
    })).filter(song => song.id && song.name);
}

function togetherDisabled() {
    return settings.enableTogetherListen !== true;
}

function isMobileServerEnvironment() {
    return process.platform === 'android' || Boolean(process.env.TERMUX_VERSION);
}

function isMobileClientRequest(request) {
    const header = cleanText(request?.headers?.['x-nmcnative-client-device'], 20).toLowerCase();
    if (header === 'mobile') {
        return true;
    }
    if (header === 'desktop') {
        return false;
    }
    const ua = String(request?.headers?.['user-agent'] || '');
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|HarmonyOS|Mobile/i.test(ua);
}

function detectDesktopNeteaseClientPath() {
    const nativeService = settings?.togetherNative || {};
    const configured = cleanText(
        nativeService.appPath || process.env.NETEASE_NATIVE_NATIVE_CLIENT_PATH,
        1000,
    );
    if (configured) {
        try {
            const stat = fs.statSync(configured);
            return {
                configured: true,
                found: process.platform === 'darwin'
                    ? stat.isDirectory() || stat.isFile()
                    : stat.isFile(),
            };
        } catch {
            return { configured: true, found: false };
        }
    }
    if (process.platform === 'darwin') {
        try {
            return {
                configured: false,
                found: fs.statSync('/Applications/NeteaseMusic.app').isDirectory(),
            };
        } catch {
            return { configured: false, found: false };
        }
    }
    if (process.platform === 'win32') {
        const candidates = [
            'D:\\CloudMusic\\cloudmusic.exe',
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Netease', 'CloudMusic', 'cloudmusic.exe'),
            path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Netease', 'CloudMusic', 'cloudmusic.exe'),
            path.join(process.env.LOCALAPPDATA || '', 'Netease', 'CloudMusic', 'cloudmusic.exe'),
        ];
        return {
            configured: false,
            found: candidates.some(candidate => {
                try {
                    return Boolean(candidate) && fs.statSync(candidate).isFile();
                } catch {
                    return false;
                }
            }),
        };
    }
    return { configured: false, found: false };
}

function describeTogetherEnvironment(account) {
    const rawReceiverId = cleanText(settings?.user_netease_id, 80);
    const accountUid = cleanText(account?.userId, 80);
    const nativeConfig = settings?.togetherNative || {};
    const remoteConfigured = Boolean(cleanText(nativeConfig.remoteUrl, 1000));
    const remoteTokenConfigured = Boolean(cleanText(nativeConfig.remoteToken, 1000));
    const serviceScriptPath = path.join(PLUGIN_DIR, 'together-native', 'service.py');
    let serviceScriptFound = false;
    try {
        serviceScriptFound = fs.statSync(serviceScriptPath).isFile();
    } catch {
        serviceScriptFound = false;
    }
    const desktopClient = detectDesktopNeteaseClientPath();
    const bridgeState = nativeBridge.describe();
    return {
        enabled: settings?.enableTogetherListen === true,
        hasCookie: Boolean(accountCookie(account)),
        userNeteaseIdConfigured: Boolean(rawReceiverId),
        userNeteaseIdValid: /^\d{1,20}$/.test(rawReceiverId),
        userNeteaseIdSameAsAccount: Boolean(accountUid && rawReceiverId && accountUid === rawReceiverId),
        serverIsMobile: isMobileServerEnvironment(),
        native: {
            running: bridgeState.running === true,
            lastError: cleanText(bridgeState.lastError, 300),
            serviceScriptFound,
            remoteConfigured,
            remoteTokenConfigured,
            desktopPlatformSupported: ['win32', 'darwin'].includes(process.platform),
            appPathConfigured: desktopClient.configured,
            desktopClientFound: desktopClient.found,
        },
    };
}

function togetherDisabledErrorMessage(request = null) {
    if (isMobileClientRequest(request)) {
        return '当前为手机端，设备不支持「一起听」功能，请在电脑端使用';
    }
    const missingId = !/^\d{1,20}$/.test(cleanText(settings?.user_netease_id, 80));
    return missingId
        ? '一起听模块未启用：请打开酒馆目录下的 plugins/netease-music-companion-native/config.json，将 "enableTogetherListen" 设为 true 并填写纯数字 "user_netease_id"，保存后重启酒馆'
        : '一起听模块未启用：请打开酒馆目录下的 plugins/netease-music-companion-native/config.json，将 "enableTogetherListen" 设为 true，保存后重启酒馆';
}

function rejectTogetherDisabled(response, request = null) {
    if (isMobileClientRequest(request)) {
        response.status(403).json({ error: '当前为手机端，设备不支持「一起听」功能，请在电脑端使用' });
        return true;
    }
    if (!togetherDisabled()) {
        return false;
    }
    response.status(403).json({ error: togetherDisabledErrorMessage(request) });
    return true;
}

function extractRoomId(body) {
    const data = upstreamData(body) || {};
    return cleanText(
        data.roomInfo?.roomId || data.roomId || data.room?.roomId || body?.roomInfo?.roomId || body?.roomId,
        200,
    );
}

function extractInviteCode(body) {
    const data = upstreamData(body) || {};
    return cleanText(
        data.roomInfo?.inviteCode || data.inviteCode || data.room?.inviteCode || body?.inviteCode,
        200,
    );
}

function roomInviteUrl(roomId, inviterId, songId = '') {
    if (!roomId || !inviterId) {
        return '';
    }
    const url = new URL('https://st.music.163.com/listen-together/share/index.html');
    url.searchParams.set('roomId', roomId);
    url.searchParams.set('inviterId', inviterId);
    if (songId) {
        url.searchParams.set('songId', songId);
    }
    return url.toString();
}

function legacyRoomInviteUrl(roomId) {
    return roomId
        ? `https://y.music.163.com/m/together/room?id=${encodeURIComponent(roomId)}`
        : '';
}

function extractTogetherInviteUrl(body) {
    const data = upstreamData(body) || {};
    const candidate = cleanText(
        data.inviteUrl
        || data.shareUrl
        || data.roomInfo?.inviteUrl
        || data.roomInfo?.shareUrl
        || data.room?.inviteUrl
        || body?.inviteUrl,
        1000,
    );
    if (!candidate) {
        return '';
    }
    try {
        const parsed = new URL(candidate);
        return ['http:', 'https:'].includes(parsed.protocol) ? parsed.toString() : '';
    } catch {
        return '';
    }
}

function parseTogetherShareLink(value) {
    const text = cleanText(value, 2000);
    if (!text) {
        throw new PublicError('请粘贴一起听分享链接');
    }
    let url;
    try {
        url = new URL(text);
    } catch {
        throw new PublicError('一起听分享链接格式无效');
    }
    const allowedHosts = new Set([
        'st.music.163.com',
        'y.music.163.com',
        'music.163.com',
    ]);
    if (!['http:', 'https:'].includes(url.protocol) || !allowedHosts.has(url.hostname)) {
        throw new PublicError('仅支持网易云音乐的一起听分享链接');
    }
    const roomId = cleanText(url.searchParams.get('roomId') || url.searchParams.get('id'), 240);
    const inviterId = cleanText(url.searchParams.get('inviterId'), 80);
    const songId = cleanText(url.searchParams.get('songId'), 80);
    if (!roomId) {
        throw new PublicError('分享链接缺少 roomId');
    }
    return {
        roomId,
        inviterId,
        songId,
        inviteUrl: roomInviteUrl(roomId, inviterId, songId) || url.toString(),
    };
}

async function createTogetherRoom(accountId, cookie) {
    const { body } = await requestNetease('/listentogether/room/create', { cookie });
    const data = upstreamData(body) || {};
    const roomId = extractRoomId(body);
    if (!roomId) {
        throw new PublicError('一起听房间创建成功，但本地 API 未返回 roomId', 502);
    }
    const inviteCode = extractInviteCode(body);
    const creatorId = cleanText(
        data.roomInfo?.creatorId || data.creatorId || body?.creatorId,
        80,
    );
    const inviteUrl = extractTogetherInviteUrl(body) || legacyRoomInviteUrl(roomId);
    roomCache.set(accountId, { roomId, inviteUrl });
    return { roomId, inviteUrl, inviteCode: inviteCode || undefined };
}

function parseCurrentSong(body) {
    const data = upstreamData(body) || {};
    const roomInfo = data.roomInfo || data.room || {};
    const playing = data.playingInfo || data.playInfo || data.currentSong || data.song || {};
    const song = playing.song || playing;
    const artists = song.artists || song.ar || playing.artists || [];
    const album = song.album || song.al || playing.album || {};
    return {
        inRoom: data.inRoom === true || data.isInRoom === true || Boolean(data.roomInfo),
        roomId: cleanText(data.roomInfo?.roomId || roomInfo.roomId || data.roomId, 200),
        songId: cleanText(
            playing.songId || roomInfo.songId || data.songId || data.currentSongId || song.id,
            80,
        ),
        songName: cleanText(song.name || playing.songName || roomInfo.songName || data.songName, 200),
        artist: cleanText(
            (Array.isArray(artists) ? artists.map(item => item.name).filter(Boolean).join(', ') : artists)
            || playing.artist
            || roomInfo.artist
            || data.artist,
            200,
        ),
        album: cleanText(album.name || playing.album || roomInfo.album || data.album, 200),
        progress: Number(playing.progress ?? roomInfo.progress ?? data.progress) || 0,
        duration: Number(song.duration || playing.duration || roomInfo.duration || data.duration) || 0,
        coverUrl: cleanText(album.picUrl || playing.coverUrl || roomInfo.coverUrl || data.coverUrl, 1000),
    };
}

function shouldUseNativeRoomMode(request, accountId = '') {
    const rawMode = request?.body?.mode
        ?? request?.query?.mode
        ?? request?.headers?.['x-nmcnative-together-mode']
        ?? '';
    const requestedMode = cleanText(Array.isArray(rawMode) ? rawMode[0] : rawMode, 20).toLowerCase();
    if (requestedMode === 'local') {
        return false;
    }
    const service = nativeBridge.describe();
    if (requestedMode === 'native') {
        if (!service.running) {
            throw new PublicError('独立原生服务尚未启动，请先启动服务并打开网易云桌面客户端', 503);
        }
        if (service.accountId && accountId && service.accountId !== accountId) {
            throw new PublicError('独立原生服务当前绑定在其他账号，请先在当前账号下启动或切换原生服务', 409);
        }
        return true;
    }
    return Boolean(service.running && (!service.accountId || !accountId || service.accountId === accountId));
}

async function ensureNativeService({ forceRestart = false, request = null } = {}) {
    if (request && isMobileClientRequest(request)) {
        throw new PublicError('当前为手机端，设备不支持「一起听」功能，请在电脑端使用', 403);
    }
    if (!settings.enableTogetherListen) {
        throw new PublicError(togetherDisabledErrorMessage(request), 403);
    }
    const { accountId, cookie } = request
        ? requestCookieOrThrow(request)
        : { accountId: getActiveAccount().accountId, cookie: activeCookieOrThrow() };
    const nativeService = settings.togetherNative || {};
    if (!settings.user_netease_id) {
        throw new PublicError('缺少接收邀请的用户 ID：请在 plugins/netease-music-companion-native/config.json 中填写纯数字 "user_netease_id" 并重启酒馆');
    }
    if (!/^\d{1,20}$/.test(cleanText(settings.user_netease_id, 80))) {
        throw new PublicError('config.json 中的 "user_netease_id" 格式无效（必须是纯数字网易云用户 ID），请修改后重启酒馆');
    }
    return nativeBridge.startService({
        accountId,
        cookie,
        targetUserId: settings.user_netease_id,
        apiBase: getApiBase(),
        pythonPath: nativeService.pythonPath || process.env.NETEASE_NATIVE_NATIVE_PYTHON || 'python',
        appPath: nativeService.appPath || process.env.NETEASE_NATIVE_NATIVE_CLIENT_PATH || '',
        debugPort: nativeService.debugPort || 9222,
        preferredPort: nativeService.port || 3472,
        remoteUrl: nativeService.remoteUrl,
        remoteToken: nativeService.remoteToken,
        forceRestart,
    });
}

function wrapRoute(handler) {
    return (request, response, next) => {
        Promise.resolve(handler(request, response, next)).catch(error => {
            if (response.headersSent) {
                return;
            }
            const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 500;
            const message = error instanceof PublicError || error?.name === 'TogetherBridgeError'
                ? error.message
                : '插件处理请求失败';
            // Suppress Listen Together errors originating from mobile clients so
            // mobile users never have their run logs spammed with Together failures.
            const skipMobileTogetherLog = String(request?.path || '').startsWith('/together')
                && isMobileClientRequest(request);
            if (!skipMobileTogetherLog) {
                // Never print cookies, query strings, request bodies, or upstream payloads.
                pluginLog(status >= 500 ? 'error' : 'warning', `${request.method} ${request.path}: ${message}`);
            }
            response.status(status).json({ error: message });
        });
    };
}

export async function init(router) {
    loadAndNormalizeConfig();

    if (!shutdownHookBound) {
        shutdownHookBound = true;
        const stopServices = () => {
            void stopNeteaseApiService();
            void nativeBridge.stopService();
        };
        process.once('SIGINT', stopServices);
        process.once('SIGTERM', stopServices);
    }
    if (settings.neteaseApi?.autoStart) {
        void ensureNeteaseApiService().then(result => {
            if (result?.ready) {
                pluginLog('info', `NeteaseCloudMusicApi 已就绪（${getApiBase()}${result.external ? '，使用已在运行的实例' : '，由插件启动'}）`);
            }
        }).catch(error => {
            pluginLog('error', `NeteaseCloudMusicApi 自动启动失败：${error?.message || 'unknown error'}`);
        });
    }
    if (
        settings.enableTogetherListen
        && settings.togetherNative?.autoStart
        && !isMobileServerEnvironment()
    ) {
        ensureNativeService().catch(error => {
            pluginLog('error', `一起听原生服务自动启动失败：${error?.message || 'unknown error'}`);
        });
    }

    router.get('/logs', (request, response) => {
        const since = Number(request.query?.since) || 0;
        response.json({
            logs: backendLogs.filter(entry => entry.id > since),
            latestId: backendLogSeq,
        });
    });

    router.post('/logs/clear', (request, response) => {
        backendLogs.length = 0;
        response.json({ ok: true, latestId: backendLogSeq });
    });

    router.get('/accounts', wrapRoute(async (request, response) => {
        const requestedId = extractRequestedAccountId(request);
        const activeId = hasAccount(requestedId) ? requestedId : settings.activeAccountId;
        response.json(publicAccounts(activeId));
    }));

    router.post('/switch-account', wrapRoute(async (request, response) => {
        const accountId = cleanText(request.body?.accountId, 32);
        if (!hasAccount(accountId)) {
            throw new PublicError('账号不存在');
        }
        settings.activeAccountId = accountId;
        uidCache.delete(accountId);
        playbackUrlCache.clear();
        writeConfig();
        const runningService = nativeBridge.describe();
        if (runningService.running && (!runningService.accountId || runningService.accountId !== accountId)) {
            await nativeBridge.stopService();
        }
        response.json({
            ok: true,
            activeAccountId: accountId,
            currentPlaylist: settings.accounts[accountId].currentPlaylist,
        });
    }));

    router.post('/add-account', wrapRoute(async (request, response) => {
        const accountId = cleanText(request.body?.accountId, 32);
        const label = cleanText(request.body?.label, 80);
        const activate = request.body?.activate === true;
        if (!ACCOUNT_ID_PATTERN.test(accountId) || RESERVED_ACCOUNT_IDS.has(accountId)) {
            throw new PublicError('accountId 必须为 1-32 位字母、数字或下划线');
        }
        if (!label) {
            throw new PublicError('label 不能为空');
        }
        if (hasAccount(accountId)) {
            throw new PublicError('账号 id 已存在');
        }
        settings.accounts[accountId] = emptyAccount(label);
        if (activate) {
            settings.activeAccountId = accountId;
            await nativeBridge.stopService();
        }
        writeConfig();
        response.json({ ok: true, accountId, activeAccountId: settings.activeAccountId });
    }));

    router.post('/remove-account', wrapRoute(async (request, response) => {
        const accountId = cleanText(request.body?.accountId, 32);
        if (!hasAccount(accountId)) {
            throw new PublicError('账号不存在');
        }
        if (Object.keys(settings.accounts).length <= 1) {
            throw new PublicError('不能删除唯一账号');
        }
        const wasActive = accountId === settings.activeAccountId;
        delete settings.accounts[accountId];
        uidCache.delete(accountId);
        roomCache.delete(accountId);
        playbackUrlCache.clear();
        if (wasActive) {
            settings.activeAccountId = Object.keys(settings.accounts)[0] || '';
        }
        writeConfig();
        const runningService = nativeBridge.describe();
        if (wasActive || runningService.accountId === accountId) {
            await nativeBridge.stopService();
        }
        response.json({ ok: true, activeAccountId: settings.activeAccountId });
    }));

    router.post('/rename-account', wrapRoute(async (request, response) => {
        const accountId = cleanText(request.body?.accountId, 32);
        const label = cleanText(request.body?.label, 80);
        if (!hasAccount(accountId)) {
            throw new PublicError('账号不存在');
        }
        if (!label) {
            throw new PublicError('label 不能为空');
        }
        settings.accounts[accountId].label = label;
        writeConfig();
        response.json({ ok: true });
    }));

    router.get('/login/qr', wrapRoute(async (request, response) => {
        const targetAccountId = cleanText(request.query.targetAccountId, 32)
            || extractRequestedAccountId(request)
            || settings.activeAccountId;
        if (!hasAccount(targetAccountId)) {
            throw new PublicError('目标账号不存在');
        }
        try {
            const keyResponse = await requestNetease('/login/qr/key');
            const keyData = upstreamData(keyResponse.body) || {};
            const key = cleanText(keyData.unikey || keyData.key || keyResponse.body?.unikey, 200);
            if (!key) {
                throw new PublicError('NeteaseCloudMusicApi 未返回二维码 key', 502);
            }
            const createResponse = await requestNetease('/login/qr/create', {
                params: { key, qrimg: 'true' },
            });
            const createData = upstreamData(createResponse.body) || {};
            const qrimg = cleanText(createData.qrimg || createResponse.body?.qrimg, 2_000_000);
            if (!qrimg) {
                throw new PublicError('NeteaseCloudMusicApi 未返回二维码图片', 502);
            }
            response.json({ key, qrimg, targetAccountId });
        } catch (error) {
            if (error instanceof PublicError && error.status !== 502) {
                throw error;
            }
            throw new PublicError('无法生成二维码，请确认 NeteaseCloudMusicApi 服务已启动', 502);
        }
    }));

    router.get('/login/qr/check', wrapRoute(async (request, response) => {
        const key = cleanText(request.query.key, 200);
        const targetAccountId = cleanText(request.query.targetAccountId, 32)
            || extractRequestedAccountId(request)
            || settings.activeAccountId;
        if (!key) {
            throw new PublicError('缺少二维码 key');
        }
        if (!hasAccount(targetAccountId)) {
            throw new PublicError('目标账号不存在');
        }

        const result = await requestNetease('/login/qr/check', { params: { key } });
        const data = upstreamData(result.body) || {};
        const code = Number(data.code ?? result.body?.code);
        if (code !== 803) {
            const messages = {
                800: '二维码已过期',
                801: '等待扫码',
                802: '已扫码，请在手机上确认',
            };
            response.json({ code, message: messages[code] || cleanText(data.message, 200) || '等待登录' });
            return;
        }

        const loginCookies = extractLoginCookies(result.body, result.setCookies);
        if (!loginCookies.musicU) {
            throw new PublicError('扫码成功，但本地 API 未返回登录 Cookie', 502);
        }
        const loginCookie = [
            `MUSIC_U=${loginCookies.musicU}`,
            loginCookies.csrf ? `__csrf=${loginCookies.csrf}` : '',
        ].filter(Boolean).join('; ');
        const accountResponse = await requestNetease('/user/account', { cookie: loginCookie });
        const profile = extractProfile(accountResponse.body);
        const account = settings.accounts[targetAccountId];
        const previousUserId = cleanText(account.userId, 80);
        const previousMusicU = cleanText(account.music_u, 4096);
        const identityChanged = Boolean(
            (previousUserId && profile.userId && previousUserId !== String(profile.userId))
            || (previousMusicU && previousMusicU !== loginCookies.musicU && !previousUserId),
        );
        account.music_u = loginCookies.musicU;
        account.csrf = loginCookies.csrf;
        account.nickname = profile.nickname;
        account.userId = profile.userId;
        if (identityChanged) {
            account.currentPlaylist = { id: '', name: '' };
        }
        uidCache.delete(targetAccountId);
        roomCache.delete(targetAccountId);
        playbackUrlCache.clear();
        if (request.query.activate !== 'false') {
            settings.activeAccountId = targetAccountId;
        }
        const runningService = nativeBridge.describe();
        if (runningService.running && (!runningService.accountId || runningService.accountId === targetAccountId)) {
            await nativeBridge.stopService();
        }
        writeConfig();
        response.json({
            code: 803,
            message: '登录成功',
            accountId: targetAccountId,
            activeAccountId: settings.activeAccountId,
            userId: profile.userId,
            nickname: profile.nickname,
            identityChanged,
        });
    }));

    router.post('/logout', wrapRoute(async (request, response) => {
        const accountId = cleanText(request.body?.accountId, 32)
            || extractRequestedAccountId(request)
            || settings.activeAccountId;
        const account = hasAccount(accountId) ? settings.accounts[accountId] : null;
        if (!account) {
            throw new PublicError('账号不存在');
        }
        account.music_u = '';
        account.csrf = '';
        account.nickname = '';
        account.userId = '';
        uidCache.delete(accountId);
        roomCache.delete(accountId);
        playbackUrlCache.clear();
        const runningService = nativeBridge.describe();
        if (runningService.running && (!runningService.accountId || runningService.accountId === accountId)) {
            await nativeBridge.stopService();
        }
        writeConfig();
        response.json({ ok: true });
    }));

    router.get('/secondary-ai/config', wrapRoute(async (_request, response) => {
        response.json(publicSecondaryAiConfig());
    }));

    router.post('/secondary-ai/config', wrapRoute(async (request, response) => {
        const body = request.body || {};
        const current = settings.secondaryAi;
        const suppliedKey = typeof body.apiKey === 'string' ? cleanText(body.apiKey, 4096) : '';
        const apiKey = body.clearApiKey === true ? '' : suppliedKey || current.apiKey;
        const next = normalizeSecondaryAi({
            enabled: body.enabled === true,
            name: body.name,
            url: body.url,
            apiKey,
            model: body.model,
            maxOutputTokens: body.maxOutputTokens,
            modules: body.modules,
        });
        if (next.enabled && (!next.url || !next.model)) {
            throw new PublicError('启用副 API 前必须填写 API URL 和模型名');
        }
        settings.secondaryAi = next;
        writeConfig();

        let test = null;
        if (body.test === true) {
            try {
                test = { ok: true, models: await fetchSecondaryAiModels() };
            } catch (error) {
                test = {
                    ok: false,
                    error: cleanText(error?.message, 500) || '副 API 连接测试失败',
                };
            }
        }
        response.json({ config: publicSecondaryAiConfig(), test });
    }));

    router.post('/secondary-ai/generate', wrapRoute(async (request, response) => {
        const task = cleanText(request.body?.task, 40);
        if (!SECONDARY_AI_TASKS.has(task)) {
            throw new PublicError('副 API 模块无效');
        }
        const text = await generateWithSecondaryAi({
            task,
            prompt: request.body?.prompt,
            maxOutputTokens: request.body?.maxOutputTokens,
        });
        response.json({ text, model: settings.secondaryAi.model });
    }));

    router.get('/status', wrapRoute(async (request, response) => {
        const { accountId, account } = getRequestAccount(request);
        const cookie = accountCookie(account);
        // Opening the panel is a second chance to bring the API up if the
        // start-up attempt failed (cheap no-op when it is already healthy).
        let apiReady = false;
        try {
            apiReady = (await ensureNeteaseApiService())?.ready === true;
        } catch (error) {
            apiLastError ||= cleanText(error?.message, 400);
        }
        let loggedIn = false;
        let message = '未登录';
        let nickname = account.nickname;
        if (cookie) {
            try {
                const accountResponse = await requestNetease('/user/account', { cookie });
                const profile = extractProfile(accountResponse.body);
                loggedIn = Boolean(profile.userId);
                nickname = profile.nickname || nickname;
                if (loggedIn && profile.userId) {
                    account.userId = profile.userId;
                    account.nickname = profile.nickname;
                    uidCache.set(accountId, profile.userId);
                }
                message = loggedIn ? '登录有效' : 'Cookie 已失效';
            } catch {
                message = 'Cookie 已失效或 API 不可用';
            }
        }
        response.json({
            loggedIn,
            message,
            nickname,
            userId: account.userId || '',
            charName: account.label,
            togetherEnabled: settings.enableTogetherListen === true,
            togetherDiagnostics: describeTogetherEnvironment(account),
            accountMode: 'alt',
            activeAccountId: accountId,
            globalActiveAccountId: settings.activeAccountId,
            accounts: publicAccounts(accountId),
            neteaseApi: { ...describeNeteaseApiService(), ready: apiReady },
            secondaryAi: publicSecondaryAiConfig(),
        });
    }));

    async function resolveRequestUid(accountId, account, cookie) {
        let uid = uidCache.get(accountId);
        if (!uid) {
            const accountResponse = await requestNetease('/user/account', { cookie });
            const profile = extractProfile(accountResponse.body);
            uid = profile.userId;
            if (!uid) {
                throw new PublicError('未登录或 Cookie 失效', 401);
            }
            account.userId = uid;
            account.nickname = profile.nickname || account.nickname;
            uidCache.set(accountId, uid);
        }
        return uid;
    }

    const songSummary = song => ({
        id: cleanText(song?.id, 80),
        name: cleanText(song?.name, 200),
        artist: (song?.ar || song?.artists || [])
            .map(item => item?.name)
            .filter(Boolean)
            .join(', '),
        album: cleanText(song?.al?.name || song?.album?.name, 200),
        duration: Number(song?.dt || song?.duration) || 0,
        coverUrl: normalizeCoverUrl(song?.al?.picUrl || song?.album?.picUrl),
    });

    // Daily recommendation (日推). Needs a logged-in cookie; refreshes every day at 6:00 on NetEase's side.
    router.get('/recommend-songs', wrapRoute(async (request, response) => {
        const { accountId, cookie } = requestCookieOrThrow(request);
        const { body } = await requestNetease('/recommend/songs', { cookie });
        const data = upstreamData(body) || {};
        const rawSongs = Array.isArray(data.dailySongs)
            ? data.dailySongs
            : Array.isArray(body?.recommend) ? body.recommend : [];
        response.json({
            accountId,
            playlistId: 'daily',
            songs: rawSongs.map(songSummary).filter(song => song.id && song.name),
        });
    }));

    // IDs of every song in the account's 「我喜欢的音乐」, so the UI can show a filled heart.
    router.get('/liked-song-ids', wrapRoute(async (request, response) => {
        const { accountId, account, cookie } = requestCookieOrThrow(request);
        const uid = await resolveRequestUid(accountId, account, cookie);
        const { body } = await requestNetease('/likelist', { params: { uid }, cookie });
        const rawIds = Array.isArray(body?.ids)
            ? body.ids
            : Array.isArray(upstreamData(body)?.ids) ? upstreamData(body).ids : [];
        response.json({
            accountId,
            uid: String(uid),
            ids: rawIds.map(String).filter(id => /^\d{1,20}$/.test(id)).slice(0, 50000),
        });
    }));

    // Like / unlike a song = add to / remove from 「我喜欢的音乐」.
    router.post('/like-song', wrapRoute(async (request, response) => {
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const songId = cleanText(request.body?.song_id, 80);
        if (!/^\d{1,20}$/.test(songId)) {
            throw new PublicError('song_id 必须是数字歌曲 ID');
        }
        const like = request.body?.like !== false;
        const { body } = await requestNetease('/like', {
            params: { id: songId, like: like ? 'true' : 'false' },
            cookie,
        });
        const code = Number(body?.code);
        if (code && code !== 200) {
            const reason = cleanText(body?.message || body?.msg, 200);
            throw new PublicError(reason ? `网易云拒绝了操作：${reason}` : `网易云拒绝了操作 (code ${code})`, 502);
        }
        response.json({ ok: true, accountId, song_id: songId, liked: like });
    }));

    // NetEase native Heartbeat / Intelligence Mode (/playmode/intelligence/list).
    router.get('/intelligence-list', wrapRoute(async (request, response) => {
        const { accountId, account, cookie } = requestCookieOrThrow(request);
        let playlistId = cleanText(request.query?.playlist_id, 80);
        let seedSongId = cleanText(request.query?.song_id, 80);
        const startSongId = cleanText(request.query?.start_song_id, 80);

        if (playlistId && !/^\d{1,20}$/.test(playlistId)) {
            throw new PublicError('playlist_id 必须是数字歌单 ID');
        }
        if (seedSongId && !/^\d{1,20}$/.test(seedSongId)) {
            throw new PublicError('song_id 必须是数字歌曲 ID');
        }
        if (startSongId && !/^\d{1,20}$/.test(startSongId)) {
            throw new PublicError('start_song_id 必须是数字歌曲 ID');
        }

        let uid = '';
        if (!playlistId) {
            uid = await resolveRequestUid(accountId, account, cookie);
            const { body: plBody } = await requestNetease('/user/playlist', {
                params: { uid, limit: 200 },
                cookie,
            });
            const plData = upstreamData(plBody) || {};
            const playlists = Array.isArray(plData.playlist) ? plData.playlist : [];
            const likedPlaylist = playlists.find(item => Number(item?.specialType) === 5);
            if (!likedPlaylist?.id) {
                throw new PublicError('未找到账号的「我喜欢的音乐」歌单，无法开启心动模式');
            }
            playlistId = cleanText(likedPlaylist.id, 80);
        }

        let seedSong = null;
        if (!seedSongId) {
            uid = uid || await resolveRequestUid(accountId, account, cookie);
            let likedIds = [];
            try {
                const { body: likeBody } = await requestNetease('/likelist', { params: { uid }, cookie });
                const rawIds = Array.isArray(likeBody?.ids)
                    ? likeBody.ids
                    : Array.isArray(upstreamData(likeBody)?.ids) ? upstreamData(likeBody).ids : [];
                likedIds = rawIds.map(id => cleanText(id, 80)).filter(id => /^\d{1,20}$/.test(id));
            } catch {
                likedIds = [];
            }
            if (!likedIds.length) {
                try {
                    const { body: trackBody } = await requestNetease('/playlist/track/all', {
                        params: { id: playlistId, limit: 200, offset: 0 },
                        cookie,
                    });
                    const rawTracks = Array.isArray(trackBody?.songs)
                        ? trackBody.songs
                        : Array.isArray(upstreamData(trackBody)?.songs) ? upstreamData(trackBody).songs : [];
                    if (rawTracks.length) {
                        const picked = rawTracks[Math.floor(Math.random() * rawTracks.length)];
                        const summary = songSummary(picked);
                        if (summary.id && summary.name) {
                            seedSongId = summary.id;
                            seedSong = summary;
                        }
                    }
                } catch {
                    // Handled by empty check below.
                }
            } else {
                seedSongId = likedIds[Math.floor(Math.random() * likedIds.length)];
            }

            if (!seedSongId) {
                throw new PublicError('「我喜欢的音乐」暂无歌曲，先点亮几颗红心再开启心动模式吧');
            }
            if (!seedSong) {
                try {
                    const { body: detailBody } = await requestNetease('/song/detail', {
                        params: { ids: seedSongId },
                        cookie,
                    });
                    const detailSongs = Array.isArray(detailBody?.songs)
                        ? detailBody.songs
                        : Array.isArray(upstreamData(detailBody)?.songs) ? upstreamData(detailBody).songs : [];
                    const firstDetail = detailSongs[0] ? songSummary(detailSongs[0]) : null;
                    if (firstDetail?.id && firstDetail?.name) {
                        seedSong = firstDetail;
                    }
                } catch {
                    seedSong = null;
                }
            }
        }

        const { body } = await requestNetease('/playmode/intelligence/list', {
            params: {
                id: seedSongId,
                pid: playlistId,
                sid: startSongId || seedSongId,
                count: 1,
            },
            cookie,
        });
        const rawItems = Array.isArray(body?.data)
            ? body.data
            : Array.isArray(upstreamData(body)) ? upstreamData(body) : [];
        const seen = new Set([seedSongId]);
        const songs = [];
        for (const item of rawItems) {
            const summary = songSummary(item?.songInfo || item);
            if (!summary.id || !summary.name || seen.has(summary.id)) {
                continue;
            }
            seen.add(summary.id);
            songs.push({
                ...summary,
                recommended: Boolean(item?.recommended),
            });
        }
        response.json({
            accountId,
            playlistId,
            seedSongId,
            seedSong,
            songs,
        });
    }));

    // ---- Discover (like the NetEase mobile app: recommended playlists, charts, categories, playlist search)
    const playlistCard = playlist => ({
        id: cleanText(playlist?.id, 80),
        name: cleanText(playlist?.name, 200),
        coverUrl: normalizeCoverUrl(playlist?.coverImgUrl || playlist?.picUrl || playlist?.coverUrl),
        trackCount: Number(playlist?.trackCount) || 0,
        playCount: Number(playlist?.playCount ?? playlist?.playcount) || 0,
        creator: cleanText(playlist?.creator?.nickname, 80),
        note: cleanText(playlist?.updateFrequency || playlist?.copywriter, 80),
    });
    const playlistCards = list => (Array.isArray(list) ? list : [])
        .map(playlistCard)
        .filter(item => /^\d{1,20}$/.test(item.id) && item.name);
    const DISCOVER_PAGE_SIZE = 30;
    const FALLBACK_PLAYLIST_CATEGORIES = ['华语', '流行', '摇滚', '民谣', '电子', '轻音乐', 'ACG', '古风', '说唱', '欧美', '日语', '韩语', '影视原声', '治愈', '学习', '夜晚'];

    const optionalCookie = request => accountCookie(getRequestAccount(request).account);

    router.get('/discover/categories', wrapRoute(async (request, response) => {
        let categories = [];
        try {
            const { body } = await requestNetease('/playlist/hot', { cookie: optionalCookie(request) });
            categories = (Array.isArray(body?.tags) ? body.tags : [])
                .map(tag => cleanText(tag?.name, 20))
                .filter(Boolean);
        } catch {
            categories = [];
        }
        const merged = [...new Set([...categories, ...FALLBACK_PLAYLIST_CATEGORIES])].slice(0, 24);
        response.json({ categories: merged });
    }));

    router.get('/discover/playlists', wrapRoute(async (request, response) => {
        const kind = cleanText(request.query.kind, 20) || 'recommend';
        const offset = Math.max(0, Math.min(3000, Math.floor(Number(request.query.offset) || 0)));
        const cookie = optionalCookie(request);

        if (kind === 'recommend') {
            let playlists = [];
            if (cookie) {
                try {
                    const { body } = await requestNetease('/recommend/resource', { cookie });
                    playlists = playlistCards(body?.recommend || upstreamData(body)?.recommend);
                } catch {
                    playlists = [];
                }
            }
            if (playlists.length < 12) {
                const { body } = await requestNetease('/personalized', { params: { limit: DISCOVER_PAGE_SIZE }, cookie });
                const seen = new Set(playlists.map(item => item.id));
                for (const item of playlistCards(body?.result || upstreamData(body)?.result)) {
                    if (!seen.has(item.id)) {
                        seen.add(item.id);
                        playlists.push(item);
                    }
                }
            }
            response.json({ kind, playlists, more: false });
            return;
        }

        if (kind === 'toplist') {
            const { body } = await requestNetease('/toplist', { cookie });
            response.json({ kind, playlists: playlistCards(body?.list || upstreamData(body)?.list), more: false });
            return;
        }

        if (kind === 'category') {
            const cat = cleanText(request.query.cat, 30) || '全部';
            const { body } = await requestNetease('/top/playlist', {
                params: { cat, order: 'hot', limit: DISCOVER_PAGE_SIZE, offset },
                cookie,
            });
            response.json({
                kind,
                cat,
                playlists: playlistCards(body?.playlists || upstreamData(body)?.playlists),
                more: body?.more === true,
                nextOffset: offset + DISCOVER_PAGE_SIZE,
            });
            return;
        }

        if (kind === 'search') {
            const keyword = cleanText(request.query.keyword, 100);
            if (!keyword) {
                throw new PublicError('请输入要搜索的歌单关键词');
            }
            const { body } = await requestNetease('/cloudsearch', {
                params: { keywords: keyword, type: 1000, limit: DISCOVER_PAGE_SIZE, offset },
                cookie,
            });
            const result = body?.result || upstreamData(body)?.result || {};
            const total = Number(result.playlistCount) || 0;
            response.json({
                kind,
                keyword,
                playlists: playlistCards(result.playlists),
                more: offset + DISCOVER_PAGE_SIZE < total,
                nextOffset: offset + DISCOVER_PAGE_SIZE,
            });
            return;
        }

        throw new PublicError('kind 只能是 recommend / toplist / category / search');
    }));

    const searchDiscoverSongs = async (keyword, limit, offset, cookie) => {
        const attempts = cookie ? [cookie, ''] : [''];
        let lastError = null;
        for (const attemptCookie of attempts) {
            try {
                const { body } = await requestNetease('/cloudsearch', {
                    params: { keywords: keyword, type: 1, limit, offset },
                    cookie: attemptCookie,
                });
                const result = body?.result || upstreamData(body)?.result || {};
                const songs = normalizeSearchSongs(body);
                const total = Number(result.songCount) || 0;
                return {
                    songs,
                    more: songs.length > 0 && offset + limit < total,
                    nextOffset: offset + songs.length,
                };
            } catch (error) {
                lastError = error;
            }
        }
        if (offset === 0) {
            const songs = await searchSongsResilient(keyword, limit, cookie);
            return {
                songs,
                more: false,
                nextOffset: songs.length,
            };
        }
        throw lastError || new PublicError('单曲搜索失败', 502);
    };

    const searchDiscoverPlaylists = async (keyword, limit, offset, cookie) => {
        const attempts = cookie ? [cookie, ''] : [''];
        let lastError = null;
        for (const attemptCookie of attempts) {
            try {
                const { body } = await requestNetease('/cloudsearch', {
                    params: { keywords: keyword, type: 1000, limit, offset },
                    cookie: attemptCookie,
                });
                const result = body?.result || upstreamData(body)?.result || {};
                const playlists = playlistCards(result.playlists);
                const total = Number(result.playlistCount) || 0;
                return {
                    playlists,
                    more: playlists.length > 0 && offset + limit < total,
                    nextOffset: offset + limit,
                };
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError || new PublicError('歌单搜索失败', 502);
    };

    router.get('/discover/search', wrapRoute(async (request, response) => {
        const keyword = cleanText(request.query.keyword, 100);
        if (!keyword) {
            throw new PublicError('请输入搜索关键词');
        }
        const type = cleanText(request.query.type, 20) || 'all';
        const offset = Math.max(0, Math.min(3000, Math.floor(Number(request.query.offset) || 0)));
        const cookie = optionalCookie(request);

        if (type === 'songs') {
            const limit = Math.max(1, Math.min(50, Math.floor(Number(request.query.limit) || 24)));
            const data = await searchDiscoverSongs(keyword, limit, offset, cookie);
            response.json({
                keyword,
                type,
                songs: data.songs,
                songMore: data.more,
                nextSongOffset: data.nextOffset,
            });
            return;
        }

        if (type === 'playlists') {
            const limit = Math.max(1, Math.min(50, Math.floor(Number(request.query.limit) || DISCOVER_PAGE_SIZE)));
            const data = await searchDiscoverPlaylists(keyword, limit, offset, cookie);
            response.json({
                keyword,
                type,
                playlists: data.playlists,
                playlistMore: data.more,
                nextPlaylistOffset: data.nextOffset,
            });
            return;
        }

        if (type === 'all') {
            const [songsSettled, playlistsSettled] = await Promise.allSettled([
                searchDiscoverSongs(keyword, 20, 0, cookie),
                searchDiscoverPlaylists(keyword, 24, 0, cookie),
            ]);
            if (songsSettled.status === 'rejected' && playlistsSettled.status === 'rejected') {
                throw songsSettled.reason || playlistsSettled.reason;
            }
            const songsData = songsSettled.status === 'fulfilled'
                ? songsSettled.value
                : { songs: [], more: false, nextOffset: 0 };
            const playlistsData = playlistsSettled.status === 'fulfilled'
                ? playlistsSettled.value
                : { playlists: [], more: false, nextOffset: 0 };
            response.json({
                keyword,
                type: 'all',
                songs: songsData.songs,
                songMore: songsData.more,
                nextSongOffset: songsData.nextOffset,
                playlists: playlistsData.playlists,
                playlistMore: playlistsData.more,
                nextPlaylistOffset: playlistsData.nextOffset,
            });
            return;
        }

        throw new PublicError('type 只能是 all / songs / playlists');
    }));

    router.get('/user-playlists', wrapRoute(async (request, response) => {
        const { accountId, account, cookie } = requestCookieOrThrow(request);
        const uid = await resolveRequestUid(accountId, account, cookie);

        const { body } = await requestNetease('/user/playlist', {
            params: { uid, limit: 1000 },
            cookie,
        });
        const data = upstreamData(body) || {};
        const playlists = Array.isArray(data.playlist) ? data.playlist : [];
        response.json(playlists.map(playlist => ({
            id: cleanText(playlist.id, 80),
            name: cleanText(playlist.name, 200),
            trackCount: Number(playlist.trackCount) || 0,
            creator: cleanText(playlist.creator?.nickname, 80),
            isLiked: Number(playlist.specialType) === 5,
            coverUrl: normalizeCoverUrl(playlist.coverImgUrl),
        })));
    }));

    router.post('/search-with-lyric', wrapRoute(async (request, response) => {
        const keyword = cleanText(request.body?.keyword, 200);
        const requestedLimit = Number(request.body?.limit);
        if (!keyword) {
            throw new PublicError('keyword 不能为空');
        }
        if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 10) {
            throw new PublicError('limit 必须为 1-10 的整数');
        }
        const { cookie } = requestCookieOrThrow(request);

        // This route only uses song-search endpoints (/search, /cloudsearch) as candidates.
        // It must never use playlist/detail, user/playlist, or playlist tracks as song candidates.
        const candidates = await searchSongsResilient(keyword, requestedLimit, cookie);

        const lyrics = await Promise.allSettled(candidates.map(async song => {
            const lyricResponse = await requestNetease('/lyric', {
                params: { id: song.id },
                cookie,
            });
            const lyricBody = lyricResponse.body || {};
            return {
                ...song,
                lyric_snippet: parseLyricSnippet(
                    lyricBody?.lrc?.lyric || upstreamData(lyricBody)?.lrc?.lyric,
                    700,
                ),
            };
        }));
        response.json(candidates.map((song, index) => (
            lyrics[index]?.status === 'fulfilled'
                ? lyrics[index].value
                : { ...song, lyric_snippet: '' }
        )));
    }));

    router.post('/create-playlist', wrapRoute(async (request, response) => {
        const { accountId, account, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const name = cleanText(request.body?.name, 80);
        if (!name) {
            throw new PublicError('name 不能为空');
        }
        const created = await createPlaylist(
            name,
            normalizePlaylistPrivacy(request.body?.privacy),
            cookie,
        );
        account.currentPlaylist = { id: created.playlist_id, name };
        writeConfig();
        response.json({ ...created, accountId });
    }));

    router.post('/create-playlist-with-tracks', wrapRoute(async (request, response) => {
        const { accountId, account, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const name = cleanText(request.body?.name, 80);
        if (!name) {
            throw new PublicError('name 不能为空');
        }
        const trackIds = normalizeTrackIds(request.body?.track_ids);
        if (trackIds.ids.length === 0) {
            throw new PublicError('track_ids 不能为空');
        }

        const created = await createPlaylist(
            name,
            normalizePlaylistPrivacy(request.body?.privacy),
            cookie,
        );
        // A newly created playlist is empty, so the duplicate preflight can be skipped.
        const result = await addTracksToPlaylist(
            created.playlist_id,
            trackIds.ids,
            cookie,
            { skipExistingCheck: true },
        );
        account.currentPlaylist = { id: created.playlist_id, name: created.name };
        writeConfig();
        response.json({
            ...created,
            ...result,
            accountId,
            track_ids: trackIds.ids,
            ...(trackIds.truncated ? { message: 'track_ids 超过 20 个，已截断' } : {}),
        });
    }));

    router.post('/add-tracks', wrapRoute(async (request, response) => {
        const { accountId, account, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const requestedPlaylistId = cleanText(request.body?.playlist_id, 80);
        const expectedPlaylistId = cleanText(request.body?.expected_playlist_id, 80);
        const currentPlaylistId = cleanText(account.currentPlaylist?.id, 80);
        if (expectedPlaylistId && currentPlaylistId && expectedPlaylistId !== currentPlaylistId && !requestedPlaylistId) {
            throw new PublicError('目标歌单已在其他页面切换，已取消添加歌曲以防写错歌单', 409);
        }
        const playlistId = requestedPlaylistId || currentPlaylistId;
        if (!playlistId) {
            throw new PublicError('当前没有歌单');
        }
        if (expectedPlaylistId && playlistId !== expectedPlaylistId) {
            throw new PublicError('目标歌单校验不一致，已取消添加歌曲', 409);
        }
        const trackIds = normalizeTrackIds(request.body?.track_ids);
        if (trackIds.ids.length === 0) {
            throw new PublicError('track_ids 不能为空');
        }
        const result = await addTracksToPlaylist(playlistId, trackIds.ids, cookie);
        if (trackIds.truncated) {
            result.message = 'track_ids 超过 20 个，已截断';
        }
        response.json({ ...result, accountId, playlist_id: playlistId });
    }));

    router.post('/add-tracks-to-playlist', wrapRoute(async (request, response) => {
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const playlistId = cleanText(request.body?.playlist_id, 80);
        if (!playlistId) {
            throw new PublicError('playlist_id 不能为空');
        }
        const trackIds = normalizeTrackIds(request.body?.track_ids);
        if (trackIds.ids.length === 0) {
            throw new PublicError('track_ids 不能为空');
        }
        const result = await addTracksToPlaylist(playlistId, trackIds.ids, cookie);
        if (trackIds.truncated) {
            result.message = 'track_ids 超过 20 个，已截断';
        }
        response.json({ ...result, accountId, playlist_id: playlistId });
    }));

    router.get('/current-playlist', wrapRoute(async (request, response) => {
        const { account } = getRequestAccount(request);
        response.json(account.currentPlaylist);
    }));

    router.get('/player/playlist-tracks/:playlistId', wrapRoute(async (request, response) => {
        const playlistId = cleanText(request.params.playlistId, 80);
        const requestedLimit = Number(request.query.limit) || 300;
        const limit = Math.min(1000, Math.max(1, requestedLimit));
        const offset = Math.max(0, Number(request.query.offset) || 0);
        if (!/^\d{1,20}$/.test(playlistId)) {
            throw new PublicError('playlistId 必须是数字歌单 ID');
        }
        const { cookie } = requestCookieOrThrow(request);
        const { body } = await requestNetease('/playlist/track/all', {
            params: { id: playlistId, limit, offset },
            cookie,
        });
        const songs = Array.isArray(body?.songs)
            ? body.songs
            : Array.isArray(upstreamData(body)?.songs)
                ? upstreamData(body).songs
                : [];
        response.json({
            playlistId,
            songs: songs.map(song => ({
                id: cleanText(song.id, 80),
                name: cleanText(song.name, 200),
                artist: (song.ar || song.artists || [])
                    .map(item => item.name)
                    .filter(Boolean)
                    .join(', '),
                album: cleanText(song.al?.name || song.album?.name, 200),
                duration: Number(song.dt || song.duration) || 0,
                coverUrl: normalizeCoverUrl(song.al?.picUrl || song.album?.picUrl),
            })).filter(song => song.id && song.name),
        });
    }));

    router.post('/set-current-playlist', wrapRoute(async (request, response) => {
        const { accountId, account } = getRequestAccount(request);
        assertExpectedAccountUid(request, account);
        const playlistId = cleanText(request.body?.playlist_id, 80);
        const name = cleanText(request.body?.name, 200);
        if (!playlistId) {
            throw new PublicError('playlist_id 不能为空');
        }
        account.currentPlaylist = { id: playlistId, name };
        writeConfig();
        response.json({ ok: true, accountId, currentPlaylist: account.currentPlaylist });
    }));

    router.get('/lyric', wrapRoute(async (request, response) => {
        const songId = cleanText(request.query.song_id, 80);
        if (!songId) {
            throw new PublicError('song_id 不能为空');
        }
        const { cookie } = requestCookieOrThrow(request);
        const { body } = await requestNetease('/lyric', {
            params: { id: songId },
            cookie,
        });
        response.json({
            lyric: String(body?.lrc?.lyric || upstreamData(body)?.lrc?.lyric || ''),
            translated: String(body?.tlyric?.lyric || upstreamData(body)?.tlyric?.lyric || ''),
        });
    }));

    router.get('/song-audio/:songId', wrapRoute(async (request, response) => {
        const songId = cleanText(request.params.songId, 80);
        if (!/^\d{1,20}$/.test(songId)) {
            throw new PublicError('songId 必须是数字歌曲 ID');
        }
        const { accountId, cookie } = requestCookieOrThrow(request);
        const level = cleanText(request.query.level, 40) || 'standard';
        const cacheKey = `${accountId}:${songId}:${level}`;
        const upstreamHeaders = {
            Accept: '*/*',
            Referer: 'https://music.163.com/',
            'User-Agent': 'Mozilla/5.0',
        };
        if (request.headers.range) {
            upstreamHeaders.Range = request.headers.range;
        }
        const fetchUpstream = async playbackUrl => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 30_000);
            try {
                return await fetch(playbackUrl, {
                    headers: upstreamHeaders,
                    signal: controller.signal,
                });
            } catch {
                throw new PublicError('读取网易云音频失败，请稍后重试', 502);
            } finally {
                clearTimeout(timeout);
            }
        };

        let playback = await resolveSongPlaybackUrl(songId, cookie, level, { cacheKey });
        let upstream = await fetchUpstream(playback.url);
        if (!upstream.ok && playback.fromCache && [401, 403, 410].includes(upstream.status)) {
            playbackUrlCache.delete(cacheKey);
            playback = await resolveSongPlaybackUrl(songId, cookie, level, {
                cacheKey,
                bypassCache: true,
            });
            upstream = await fetchUpstream(playback.url);
        }
        if (!upstream.ok) {
            throw new PublicError(`网易云音频请求失败 (${upstream.status})`, 502);
        }
        response.status(upstream.status);
        for (const name of [
            'content-type',
            'content-length',
            'content-range',
            'accept-ranges',
        ]) {
            const value = upstream.headers.get(name);
            if (value) {
                response.setHeader(name, value);
            }
        }
        response.setHeader('Cache-Control', 'private, no-cache');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        if (!upstream.body) {
            response.end();
            return;
        }
        // pipeline() forwards errors (a mid-song CDN reset would otherwise be an
        // uncaught exception) and destroys the upstream body when the browser
        // aborts the request, e.g. on seek or track change.
        pipeline(Readable.fromWeb(upstream.body), response, () => {});
    }));

    router.get('/song-info/:songId', wrapRoute(async (request, response) => {
        const songId = cleanText(request.params.songId, 80);
        if (!/^\d{1,20}$/.test(songId)) {
            throw new PublicError('songId 必须是数字歌曲 ID');
        }
        const { cookie } = requestCookieOrThrow(request);
        const { body } = await requestNetease('/song/detail', {
            params: { ids: songId },
            cookie,
        });
        const raw = (upstreamData(body)?.songs || body?.songs || [])[0];
        if (!raw) {
            throw new PublicError('未找到歌曲信息', 404);
        }
        response.json({
            id: String(raw.id || songId),
            name: cleanText(raw.name, 200),
            artist: (raw.ar || raw.artists || [])
                .map(item => item.name)
                .filter(Boolean)
                .join(', '),
            album: cleanText(raw.al?.name || raw.album?.name, 200),
            duration: Number(raw.dt || raw.duration) || 0,
            coverUrl: normalizeCoverUrl(raw.al?.picUrl || raw.album?.picUrl),
        });
    }));

    router.get('/song-comments/:songId', wrapRoute(async (request, response) => {
        const songId = cleanText(request.params.songId, 80);
        const offset = Math.max(0, Number(request.query.offset) || 0);
        const limit = Math.min(50, Math.max(1, Number(request.query.limit) || 20));
        if (!/^\d{1,20}$/.test(songId)) {
            throw new PublicError('songId 必须是数字歌曲 ID');
        }
        const { cookie } = requestCookieOrThrow(request);
        const { body } = await requestNetease('/comment/music', {
            params: { id: songId, limit, offset },
            cookie,
        });
        const data = upstreamData(body) || {};
        const hot = Array.isArray(data.hotComments) ? data.hotComments : [];
        const comments = Array.isArray(data.comments) ? data.comments : [];
        const seen = new Set();
        const normalized = [...hot, ...comments]
            .filter(item => {
                const id = cleanText(item?.commentId, 80);
                if (!id || seen.has(id)) {
                    return false;
                }
                seen.add(id);
                return true;
            })
            .map(item => ({
                id: cleanText(item?.commentId, 80),
                content: cleanText(item?.content, 500),
                nickname: cleanText(item?.user?.nickname, 80),
                avatarUrl: cleanText(item?.user?.avatarUrl, 1000),
                likedCount: Number(item?.likedCount) || 0,
                time: Number(item?.time) || 0,
                replyCount: Number(item?.replyCount) || 0,
            }));
        response.json({
            songId,
            total: Number(data.total) || normalized.length,
            more: data.more === true,
            comments: normalized,
        });
    }));

    router.post('/song-comments/:songId', wrapRoute(async (request, response) => {
        const songId = cleanText(request.params.songId, 80);
        const expectedSongId = cleanText(request.body?.expectedSongId, 80);
        const content = cleanText(request.body?.content, 140);
        if (!/^\d{1,20}$/.test(songId)) {
            throw new PublicError('songId 必须是数字歌曲 ID');
        }
        if (expectedSongId && expectedSongId !== songId) {
            throw new PublicError('待评论歌曲与当前提交歌曲 ID 不一致，已拦截发布', 409);
        }
        if (!content) {
            throw new PublicError('评论内容不能为空');
        }
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const { body } = await requestNetease('/comment', {
            method: 'POST',
            params: {
                id: songId,
                type: 0,
                t: 1,
                content,
            },
            cookie,
        });
        const data = upstreamData(body) || {};
        const code = Number(body?.code ?? data.code);
        if (Number.isFinite(code) && code !== 200) {
            throw new PublicError(
                cleanText(body?.message || data.message, 240) || '评论发布失败',
                502,
            );
        }
        response.json({
            ok: true,
            accountId,
            songId,
            content,
            comment: data.comment || null,
        });
    }));

    router.get('/together/status', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, account, cookie } = requestCookieOrThrow(request);
        const { body } = await requestNetease('/listentogether/status', { cookie });
        const current = parseCurrentSong(body);
        if (current.inRoom && current.roomId) {
            syncRoomCacheFromStatus(accountId, current);
        }
        const cached = roomCache.get(accountId);
        const effectiveRoomId = current.inRoom
            ? cleanText(current.roomId || cached?.roomId, 240)
            : '';
        const effectiveInviteUrl = effectiveRoomId && cached?.roomId === effectiveRoomId
            ? cached?.inviteUrl
            : (effectiveRoomId ? legacyRoomInviteUrl(effectiveRoomId) : '');
        response.json({
            inRoom: current.inRoom,
            roomId: effectiveRoomId || undefined,
            inviteUrl: effectiveInviteUrl || undefined,
            songName: current.songName || undefined,
            artist: current.artist || undefined,
            progress: current.progress || undefined,
            nickname: account.nickname || undefined,
        });
    }));

    router.post('/together/native/start', wrapRoute(async (request, response) => {
        const service = await ensureNativeService({ request });
        response.json({ ok: true, ...service });
    }));

    router.post('/together/native/stop', wrapRoute(async (_request, response) => {
        await nativeBridge.stopService();
        response.json({ ok: true, running: false });
    }));

    router.get('/together/native/status', wrapRoute(async (request, response) => {
        if (isMobileClientRequest(request)) {
            response.status(403).json({ error: '当前为手机端，设备不支持「一起听」功能，请在电脑端使用' });
            return;
        }
        const { account } = getRequestAccount(request);
        const service = nativeBridge.describe();
        if (!service.running) {
            response.json({ ...service, message: '独立原生服务尚未启动' });
            return;
        }
        const details = await nativeBridge.getStatus();
        const clientUid = cleanText(details?.client?.hostUid, 80);
        const cookieUid = cleanText(details?.cookieUid, 80);
        const accountUid = String(account.userId || '');
        response.json({
            ...service,
            details,
            accountUid,
            clientUid,
            cookieUid,
            accountMatchesClient: !clientUid || !accountUid || clientUid === accountUid,
            accountMatchesCookie: !cookieUid || !accountUid || cookieUid === accountUid,
        });
    }));

    router.get('/together/native/now-playing', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        if (!nativeBridge.describe().running) {
            throw new PublicError('独立原生服务尚未启动，请先启动服务并打开网易云桌面客户端', 503);
        }
        const { cookie } = requestCookieOrThrow(request);
        const details = await nativeBridge.getStatus();
        const client = details?.client || {};
        const songId = cleanText(client.songId, 80);
        if (!client.available) {
            throw new PublicError(
                cleanText(client.error, 240) || '网易云桌面客户端未连接或 CDP 端口不可用',
                503,
            );
        }
        if (!/^\d{1,20}$/.test(songId)) {
            throw new PublicError('网易云桌面客户端当前没有正在播放的歌曲', 409);
        }
        const { body } = await requestNetease('/song/detail', {
            params: { ids: songId },
            cookie,
        });
        const rawSong = (upstreamData(body)?.songs || body?.songs || [])[0];
        if (!rawSong) {
            throw new PublicError('网易云 API 未返回当前歌曲详情', 502);
        }
        response.json({
            inRoom: Boolean(client.roomId),
            roomId: cleanText(client.roomId, 200),
            songId,
            songName: cleanText(rawSong.name, 200) || `歌曲 ${songId}`,
            artist: (rawSong.ar || rawSong.artists || [])
                .map(item => item.name)
                .filter(Boolean)
                .join(', '),
            album: cleanText(rawSong.al?.name || rawSong.album?.name, 200),
            duration: Number(rawSong.dt || rawSong.duration) || 0,
            coverUrl: cleanText(rawSong.al?.picUrl || rawSong.album?.picUrl, 1000),
            progress: Number(client.playProgress ?? client.progress) || 0,
            playStatus: cleanText(client.playStatus, 40),
            source: 'native-client',
        });
    }));

    router.get('/together/room-playlist', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, cookie } = requestCookieOrThrow(request);
        response.json(shouldUseNativeRoomMode(request, accountId)
            ? await nativeRoomPlaylistResponse(cookie)
            : await roomPlaylistResponse(accountId, cookie));
    }));

    router.post('/together/room-playlist/add', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const songId = cleanText(request.body?.songId, 80);
        if (!/^\d{1,20}$/.test(songId)) {
            throw new PublicError('songId 必须是数字歌曲 ID');
        }
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        if (shouldUseNativeRoomMode(request, accountId)) {
            await nativeBridge.addRoomTrack(songId);
            response.json(await nativeRoomPlaylistResponse(cookie));
            return;
        }
        const snapshot = await getTogetherSnapshot(accountId, cookie);
        if (!snapshot.displayList.includes(songId)) {
            await replaceTogetherRoomPlaylist(
                accountId,
                cookie,
                [...snapshot.displayList, songId],
            );
        }
        await new Promise(resolve => setTimeout(resolve, 500));
        response.json(await roomPlaylistResponse(accountId, cookie));
    }));

    router.post('/together/room-playlist/play', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const songId = cleanText(request.body?.songId, 80);
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        if (shouldUseNativeRoomMode(request, accountId)) {
            await nativeBridge.playRoomTrack(songId);
            response.json(await nativeRoomPlaylistResponse(cookie));
            return;
        }
        response.json(await playTogetherRoomSong(accountId, cookie, songId));
    }));

    router.post('/together/control', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const command = request.body?.command;
        if (shouldUseNativeRoomMode(request, accountId)) {
            await nativeBridge.controlRoom(command);
            response.json(await nativeRoomPlaylistResponse(cookie));
            return;
        }
        response.json(await controlTogetherRoom(accountId, cookie, command));
    }));

    router.post('/together/native/create', wrapRoute(async (request, response) => {
        const { accountId, account } = requestCookieOrThrow(request, { verifyAccountUid: true });
        await ensureNativeService({ request });
        let result;
        try {
            result = await nativeBridge.createRoom();
        } catch (error) {
            if (/does not match|不一致/i.test(error?.message || '')) {
                throw new PublicError(
                    '原生服务使用的网易云桌面客户端与当前活动账号不一致。请先在网易云客户端切换到当前账号后再创建房间',
                    409,
                );
            }
            throw error;
        }
        const creatorId = cleanText(result.creatorId, 80);
        if (creatorId && account.userId && creatorId !== String(account.userId)) {
            await nativeBridge.closeRoom().catch(() => {});
            throw new PublicError(
                `独立原生服务控制的是桌面客户端账号 ${creatorId}，当前插件账号是 ${account.userId}。请让网易云客户端登录与当前账号一致后重试`,
                409,
            );
        }
        const inviteUrl = cleanText(result.inviteUrl, 1000)
            || roomInviteUrl(result.roomId, creatorId, result.currentSongId);
        roomCache.set(accountId, {
            roomId: cleanText(result.roomId, 240),
            inviterId: creatorId,
            songId: cleanText(result.currentSongId, 80),
            inviteUrl,
        });
        response.json({
            ...result,
            success: true,
            source: 'native',
            creatorId,
            inviteUrl,
        });
    }));

    router.post('/together/native/close', wrapRoute(async (request, response) => {
        const { accountId } = getRequestAccount(request);
        const result = await nativeBridge.closeRoom();
        roomCache.delete(accountId);
        response.json({ ...result, ok: true, source: 'native' });
    }));

    router.post('/together/create', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const room = await createTogetherRoom(accountId, cookie);
        // 本接口不发送官方邀请卡片，用户需手动加入。
        response.json(room);
    }));

    router.post('/together/join', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const share = request.body?.inviteUrl
            ? parseTogetherShareLink(request.body.inviteUrl)
            : {
                roomId: cleanText(request.body?.roomId, 240),
                inviterId: cleanText(request.body?.inviterId, 80),
                songId: cleanText(request.body?.songId, 80),
                inviteUrl: '',
            };
        if (!share.roomId) {
            throw new PublicError('roomId 不能为空');
        }
        if (!share.inviterId) {
            const check = await requestNetease('/listentogether/room/check', {
                method: 'POST',
                params: { roomId: share.roomId },
                cookie,
            });
            const checkData = upstreamData(check.body) || {};
            share.inviterId = cleanText(
                checkData.inviterId || checkData.roomInfo?.inviterId || checkData.room?.inviterId,
                80,
            );
        }
        if (!share.inviterId) {
            throw new PublicError('旧版链接缺少 inviterId，无法自动加入；请在网易云 App 中打开该链接手动加入，或重新复制官方分享链接');
        }
        const accepted = await requestNetease('/listentogether/accept', {
            method: 'POST',
            params: {
                roomId: share.roomId,
                ...(share.inviterId ? { inviterId: share.inviterId } : {}),
            },
            cookie,
        });
        const acceptedData = upstreamData(accepted.body) || {};
        const acceptedCode = Number(accepted.body?.code ?? acceptedData.code);
        if (Number.isFinite(acceptedCode) && acceptedCode !== 200) {
            throw new PublicError(cleanText(accepted.body?.message, 240) || '加入一起听房间失败', 502);
        }
        share.inviteUrl = share.inviteUrl || roomInviteUrl(share.roomId, share.inviterId, share.songId);
        roomCache.set(accountId, share);
        response.json({
            ok: true,
            roomId: share.roomId,
            inviterId: share.inviterId,
            songId: share.songId || undefined,
            inviteUrl: share.inviteUrl,
        });
    }));

    router.get('/together/now-playing', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, cookie } = requestCookieOrThrow(request);
        const { body } = await requestNetease('/listentogether/status', { cookie });
        const current = parseCurrentSong(body);
        const roomId = syncRoomCacheFromStatus(accountId, current);
        const cachedRoom = roomCache.get(accountId);
        if (!current.inRoom && !roomId) {
            throw new PublicError('当前不在一起听房间中', 409);
        }

        let syncData = {};
        if (roomId) {
            const sync = await requestNetease('/listentogether/sync/playlist/get', {
                params: { roomId },
                cookie,
            });
            syncData = upstreamData(sync.body) || {};
        }
        const playCommand = syncData.playCommand || syncData.playInfo || {};
        const resolvedSongId = cleanText(
            playCommand.targetSongId
            || playCommand.songId
            || syncData.targetSongId
            || current.songId
            || (cachedRoom?.roomId === roomId ? cachedRoom?.songId : ''),
            80,
        );
        const matchesStatusSong = Boolean(
            !resolvedSongId
            || (current.songId && String(current.songId) === resolvedSongId),
        );
        let song = {
            inRoom: true,
            roomId,
            songId: resolvedSongId,
            songName: matchesStatusSong ? current.songName : '',
            artist: matchesStatusSong ? current.artist : '',
            album: matchesStatusSong ? current.album : '',
            duration: matchesStatusSong ? current.duration : 0,
            coverUrl: matchesStatusSong ? current.coverUrl : '',
            progress: Number(playCommand.progress ?? (matchesStatusSong ? current.progress : 0)) || 0,
        };
        if ((!song.songName || !song.artist) && song.songId) {
            const detail = await requestNetease('/song/detail', {
                params: { ids: song.songId },
                cookie,
            });
            const rawSong = (upstreamData(detail.body)?.songs || detail.body?.songs || [])[0];
            if (rawSong) {
                song = {
                    ...song,
                    songName: cleanText(rawSong.name, 200),
                    artist: (rawSong.ar || rawSong.artists || []).map(item => item.name).filter(Boolean).join(', '),
                    album: cleanText(rawSong.al?.name || rawSong.album?.name, 200),
                    duration: Number(rawSong.dt || rawSong.duration) || song.duration,
                    coverUrl: normalizeCoverUrl(rawSong.al?.picUrl || rawSong.album?.picUrl)
                        || cleanText(rawSong.al?.picUrl || rawSong.album?.picUrl, 1000),
                };
            }
        }
        if (!song.songName) {
            throw new PublicError('本地 API 暂未返回当前歌曲信息', 502);
        }
        response.json({
            roomId: song.roomId || undefined,
            songId: song.songId,
            songName: song.songName,
            artist: song.artist,
            album: song.album,
            progress: song.progress,
            duration: song.duration,
            coverUrl: song.coverUrl,
        });
    }));

    router.post('/together/leave', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const cached = roomCache.get(accountId);
        const suppliedRoomId = cleanText(request.body?.roomId, 240);
        let liveRoomId = '';
        try {
            const { body: statusBody } = await requestNetease('/listentogether/status', { cookie });
            const current = parseCurrentSong(statusBody);
            liveRoomId = cleanText(current.roomId, 240);
        } catch (error) {
            if (!suppliedRoomId && !cached?.roomId) {
                throw error;
            }
        }
        const targetRoomId = liveRoomId || suppliedRoomId || cleanText(cached?.roomId, 240);
        if (targetRoomId) {
            const { body } = await requestNetease('/listentogether/end', {
                method: 'POST',
                params: { roomId: targetRoomId },
                cookie,
            });
            const code = Number(body?.code ?? upstreamData(body)?.code);
            if (Number.isFinite(code) && code !== 200) {
                throw new PublicError(cleanText(body?.message || body?.error, 240) || '退出一起听房间失败', 502);
            }
        }
        roomCache.delete(accountId);
        response.json({
            ok: true,
            left: Boolean(targetRoomId),
            roomId: targetRoomId || undefined,
        });
    }));

    router.post('/together/send-invite-dm', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, account, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        if (!settings.user_netease_id) {
            throw new PublicError('请先在 config.json 配置 user_netease_id');
        }

        const suppliedRoomId = cleanText(request.body?.roomId, 240);
        let suppliedInvite = null;
        if (request.body?.inviteUrl) {
            suppliedInvite = parseTogetherShareLink(request.body.inviteUrl);
        }
        let room = roomCache.get(accountId);
        if (suppliedInvite) {
            room = suppliedInvite;
            roomCache.set(accountId, room);
        } else if (suppliedRoomId) {
            const inviterId = cleanText(request.body?.inviterId || room?.inviterId, 80);
            const songId = cleanText(request.body?.songId || room?.songId, 80);
            const inviteUrl = roomInviteUrl(suppliedRoomId, inviterId, songId);
            if (!inviteUrl) {
                throw new PublicError('请提供完整的一起听分享链接');
            }
            room = { roomId: suppliedRoomId, inviterId, songId, inviteUrl };
            roomCache.set(accountId, room);
        }
        if (!room) {
            room = await createTogetherRoom(accountId, cookie);
        }
        if (!room.inviteUrl) {
            throw new PublicError('当前房间缺少有效分享链接，请先在网易云 App 中创建并复制分享链接');
        }

        const message = `${account.label}邀请你一起听歌：${room.inviteUrl}`;
        const { body } = await requestNetease('/send/text', {
            method: 'POST',
            params: { msg: message, user_ids: settings.user_netease_id },
            cookie,
        });
        const code = Number(body?.code ?? upstreamData(body)?.code);
        if (Number.isFinite(code) && code !== 200) {
            throw new PublicError(cleanText(body?.message || body?.error, 240) || '私信发送失败', 502);
        }
        // 发送的是普通文字私信，不是官方邀请卡片；收件人需手动点击链接加入。
        response.json({
            ok: true,
            accountId,
            sentTo: settings.user_netease_id,
            inviteUrl: room.inviteUrl,
        });
    }));

    router.get('/together/message-contacts', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { account, cookie } = requestCookieOrThrow(request);
        const { body } = await requestNetease('/msg/private', {
            method: 'POST',
            params: { limit: 50, offset: 0 },
            cookie,
        });
        const data = upstreamData(body) || {};
        const selfId = cleanText(account.userId, 80);
        const rawContacts = Array.isArray(data.msgs) ? data.msgs : [];
        const unique = new Map();
        for (const item of rawContacts) {
            const contact = normalizePrivateContact(item, selfId);
            if (!/^\d{1,20}$/.test(contact.id)) {
                continue;
            }
            const previous = unique.get(contact.id);
            if (!previous || contact.lastMessageAt > previous.lastMessageAt) {
                unique.set(contact.id, contact);
            }
        }
        const contacts = [...unique.values()]
            .sort((left, right) => right.lastMessageAt - left.lastMessageAt);
        response.json({
            contacts,
            preferredUserId: /^\d{1,20}$/.test(settings.user_netease_id)
                ? settings.user_netease_id
                : '',
        });
    }));

    router.get('/together/message-history/:userId', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { account, cookie } = requestCookieOrThrow(request);
        const userId = cleanText(request.params.userId, 80);
        if (!/^\d{1,20}$/.test(userId)) {
            throw new PublicError('私信联系人 ID 无效');
        }
        const limit = Math.min(50, Math.max(1, Number(request.query.limit) || 30));
        const { body } = await requestNetease('/msg/private/history', {
            method: 'POST',
            params: { uid: userId, limit },
            cookie,
        });
        const selfId = cleanText(account.userId, 80);
        const data = upstreamData(body) || {};
        const rawMessages = Array.isArray(data.msgs) ? data.msgs : [];
        const contactProfile = rawMessages
            .flatMap(item => [item?.fromUser, item?.toUser])
            .map(privateProfile)
            .find(profile => profile.userId && profile.userId !== selfId);
        response.json({
            userId,
            contact: contactProfile || null,
            ...normalizePrivateHistory(body, selfId, contactProfile),
        });
    }));

    router.post('/together/send-message', wrapRoute(async (request, response) => {
        if (rejectTogetherDisabled(response, request)) {
            return;
        }
        const { accountId, cookie } = requestCookieOrThrow(request, { verifyAccountUid: true });
        const recipientId = cleanText(
            request.body?.userId || settings.user_netease_id,
            80,
        );
        const expectedRecipientId = cleanText(request.body?.expectedRecipientId, 80);
        if (expectedRecipientId && expectedRecipientId !== recipientId) {
            throw new PublicError('私信接收人校验不一致，已拦截发送', 409);
        }
        const message = cleanMessageText(request.body?.message, 500);
        if (!/^\d{1,20}$/.test(recipientId)) {
            throw new PublicError('请先在 config.json 配置有效的 user_netease_id');
        }
        if (!message) {
            throw new PublicError('消息不能为空');
        }
        const { body } = await requestNetease('/send/text', {
            method: 'POST',
            params: {
                msg: message,
                user_ids: recipientId,
            },
            cookie,
        });
        const code = Number(body?.code ?? upstreamData(body)?.code);
        if (Number.isFinite(code) && code !== 200) {
            throw new PublicError(
                cleanText(body?.message || body?.error, 240) || '一起听消息发送失败',
                502,
            );
        }
        response.json({
            ok: true,
            accountId,
            sentTo: recipientId,
            delivery: 'private-message',
        });
    }));
}

export async function exit() {
    await stopNeteaseApiService();
    await nativeBridge.stopService();
    uidCache = new Map();
    roomCache = new Map();
}

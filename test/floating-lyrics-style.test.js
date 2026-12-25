import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');

function loadFloatingLyricsStyleModule() {
    const start = source.indexOf('const DEFAULT_FLOATING_LYRICS_STYLE');
    const end = source.indexOf('function currentFloatingLyricsStyle');
    assert.ok(start > 0 && end > start, 'floating lyrics style markers not found');
    const context = {};
    vm.createContext(context);
    vm.runInContext(`${source.slice(start, end)}
        this.api = {
            DEFAULT_FLOATING_LYRICS_STYLE,
            FLOATING_LYRICS_FONT_PRESETS,
            FLOATING_LYRICS_STYLE_PRESETS,
            normalizeHexColor,
            sanitizeCustomFontFamily,
            resolveFloatingLyricsFontStack,
            normalizeFloatingLyricsStyle,
            effectiveFloatingLyricsColors,
            computeFloatingLyricsCssVars,
            FLOATING_LYRICS_PRESET_FORMAT,
            isUserFloatingLyricsPresetId,
            uniqueFloatingLyricsPresetName,
            floatingLyricsStyleSnapshot,
            floatingLyricsStylesMatch,
            buildFloatingLyricsPresetSwatch,
            normalizeFloatingLyricsUserPresets,
            parseImportedFloatingLyricsPresets,
        };`, context);
    return context.api;
}

test('normalizes floating lyrics colors, presets, and numeric bounds', () => {
    const api = loadFloatingLyricsStyleModule();
    assert.equal(api.normalizeHexColor('#F0A', '#000000'), '#ff00aa');
    assert.equal(api.normalizeHexColor('34c759', '#000000'), '#34c759');
    assert.equal(api.normalizeHexColor('not-a-color', '#123456'), '#123456');

    const normalized = api.normalizeFloatingLyricsStyle({
        preset: 'unknown',
        primaryColor: '#ABC',
        bgOpacity: 999,
        backdropBlur: -5,
        fontSize: 80,
        maxWidth: 100,
        fontWeight: '999',
        textAlign: 'justify',
        textEffect: 'sparkles',
    });
    assert.equal(normalized.preset, 'auto');
    assert.equal(normalized.followThemeColors, true);
    assert.equal(normalized.primaryColor, '#aabbcc');
    assert.equal(normalized.bgOpacity, 100);
    assert.equal(normalized.backdropBlur, 0);
    assert.equal(normalized.fontSize, 32);
    assert.equal(normalized.maxWidth, 280);
    assert.equal(normalized.fontWeight, '700');
    assert.equal(normalized.textAlign, 'center');
    assert.equal(normalized.textEffect, 'none');
});

test('sanitizes custom font names against CSS injection and resolves stacks', () => {
    const api = loadFloatingLyricsStyleModule();
    const cleaned = api.sanitizeCustomFontFamily(' "霞鹜文楷"; color:red; {hack}, LXGW WenKai, <script>, serif ');
    assert.equal(cleaned.includes(';'), false);
    assert.equal(cleaned.includes('{'), false);
    assert.equal(cleaned.includes('<'), false);
    assert.equal(cleaned.includes('"'), false);

    const stack = api.resolveFloatingLyricsFontStack({
        fontPreset: 'custom',
        customFont: '霞鹜文楷, LXGW WenKai, serif',
    });
    assert.match(stack, /^"霞鹜文楷", "LXGW WenKai", serif, -apple-system/);

    const kaiStack = api.resolveFloatingLyricsFontStack({ fontPreset: 'kai', customFont: '' });
    assert.match(kaiStack, /KaiTi/);
});

test('computes CSS variables for theme-following frosted mode and pure transparent mode', () => {
    const api = loadFloatingLyricsStyleModule();

    const lightAuto = api.computeFloatingLyricsCssVars({ preset: 'auto', followThemeColors: true }, 'light');
    const darkAuto = api.computeFloatingLyricsCssVars({ preset: 'auto', followThemeColors: true }, 'dark');
    assert.equal(lightAuto.transparent, false);
    assert.equal(lightAuto.vars['--nmc-fl-color'], '#1d1d1f');
    assert.equal(darkAuto.vars['--nmc-fl-color'], '#f5f5f7');
    assert.notEqual(lightAuto.vars['--nmc-fl-bg'], darkAuto.vars['--nmc-fl-bg']);

    const purePreset = api.FLOATING_LYRICS_STYLE_PRESETS.find(item => item.id === 'pure');
    const pureComputed = api.computeFloatingLyricsCssVars({
        ...api.DEFAULT_FLOATING_LYRICS_STYLE,
        ...purePreset.patch,
        preset: 'pure',
        fontSize: 22,
        textAlign: 'left',
    }, 'dark');
    assert.equal(pureComputed.transparent, true);
    assert.equal(pureComputed.vars['--nmc-fl-bg'], 'transparent');
    assert.equal(pureComputed.vars['--nmc-fl-blur'], 'none');
    assert.equal(pureComputed.vars['--nmc-fl-border'], 'transparent');
    assert.equal(pureComputed.vars['--nmc-fl-size'], '22px');
    assert.equal(pureComputed.vars['--nmc-fl-bar-justify'], 'flex-start');
    assert.match(pureComputed.vars['--nmc-fl-stroke'], /2\.6px/);
});

test('saves, compares, deduplicates, and imports/exports user floating lyrics presets safely', () => {
    const api = loadFloatingLyricsStyleModule();

    const savedStyle = api.normalizeFloatingLyricsStyle({
        preset: 'user-fl-custom01',
        followThemeColors: false,
        primaryColor: '#ffe082',
        subColor: '#cfd8dc',
        bgColor: '#10141c',
        bgOpacity: 0,
        backdropBlur: 0,
        showBorder: false,
        fontPreset: 'custom',
        customFont: '霞鹜文楷; {evil}',
        fontSize: 21,
        fontWeight: '600',
        textAlign: 'center',
        textEffect: 'stroke',
        maxWidth: 520,
    });
    assert.equal(savedStyle.preset, 'user-fl-custom01');
    assert.equal(api.isUserFloatingLyricsPresetId(savedStyle.preset), true);
    assert.equal(savedStyle.customFont, '霞鹜文楷 evil');
    assert.equal(savedStyle.customFont.includes(';'), false);

    const presets = api.normalizeFloatingLyricsUserPresets([
        { id: 'user-fl-custom01', name: '古风字幕', style: savedStyle },
        { id: 'user-fl-custom01', name: '古风字幕', style: { primaryColor: '#ff4d6d', bgColor: '#1a1014', bgOpacity: 85 } },
    ]);
    assert.equal(presets.length, 2);
    assert.notEqual(presets[0].id, presets[1].id);
    assert.equal(presets[0].name, '古风字幕');
    assert.equal(presets[1].name, '古风字幕 (2)');
    assert.equal(api.floatingLyricsStylesMatch(savedStyle, presets[0].style), true);
    assert.equal(api.floatingLyricsStylesMatch({ ...savedStyle, fontSize: 24 }, presets[0].style), false);
    assert.match(api.buildFloatingLyricsPresetSwatch(presets[0].style), /#ffe082/);
    assert.match(api.buildFloatingLyricsPresetSwatch(presets[1].style), /#ff4d6d.*#1a1014/);

    const exportedJson = JSON.stringify({
        format: api.FLOATING_LYRICS_PRESET_FORMAT,
        version: 1,
        presets: presets.map(item => ({ name: item.name, style: item.style })),
    });
    const importedResult = api.parseImportedFloatingLyricsPresets(exportedJson, [presets[0]]);
    assert.equal(importedResult.imported.length, 2);
    assert.equal(importedResult.presets.length, 3);
    assert.equal(importedResult.imported[0].name, '古风字幕 (2)');
    assert.equal(importedResult.imported[1].name, '古风字幕 (2) (2)');
    assert.equal(importedResult.imported[0].style.fontSize, 21);

    assert.throws(
        () => api.parseImportedFloatingLyricsPresets(JSON.stringify({ format: 'wrong-format', presets: [] }), []),
        /不是悬浮歌词美化方案文件/,
    );
});

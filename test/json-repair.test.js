import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
const slice = (from, to) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `missing slice ${from}`);
    return source.slice(start, end);
};

const context = vm.createContext({ activeCharacterName: () => '角色' });
vm.runInContext([
    "const REASONING_TAG_NAMES = 'thinking|think|analysis|reasoning|scratchpad';",
    slice('function stripReasoningArtifacts(', 'function sanitizeGeneratedText('),
    slice('function extractFirstJsonValue(', 'function characterWorldbookNames('),
    'this.parseJsonReply = parseJsonReply;',
].join('\n\n'), context);
const { parseJsonReply } = context;
const plain = value => JSON.parse(JSON.stringify(value));

test('parses JSON that comes after role-play brackets and prose', () => {
    const reply = '*[轻轻哼了一声]* 我挑好了：\n{"keywords":["雨夜","民谣"]}\n就这些。';
    assert.deepEqual(plain(parseJsonReply(reply)), { keywords: ['雨夜', '民谣'] });
});

test('repairs full-width punctuation, curly quotes, comments and trailing commas', () => {
    const reply = '｛“keywords”：［“city pop”，“夜晚”，］，// 两个就够\n｝';
    assert.deepEqual(plain(parseJsonReply(reply)), { keywords: ['city pop', '夜晚'] });
    assert.deepEqual(plain(parseJsonReply("{'songId': '123',}")), { songId: '123' });
});

test('keeps quotes that live inside string values untouched', () => {
    const reply = '{"reason":"他说“晚安”的时候，正好是这句。"}';
    assert.equal(parseJsonReply(reply).reason, '他说“晚安”的时候，正好是这句。');
});

test('picks a fenced json block in the middle of a reply', () => {
    const reply = '好的～\n```json\n{"selected":[{"id":"7","reason":"像海风"}]}\n```\n希望你喜欢';
    assert.equal(parseJsonReply(reply).selected[0].id, '7');
});

test('closes cut-off JSON only when repairTruncated is requested', () => {
    const cut = '{"selected":[{"id":"11","reason":"副歌那句像在等';
    assert.throws(() => parseJsonReply(cut));
    const repaired = parseJsonReply(cut, { repairTruncated: true });
    assert.equal(repaired.selected[0].id, '11');
    const danglingKey = '{"selected":[{"id":"12","reason"';
    assert.equal(parseJsonReply(danglingKey, { repairTruncated: true }).selected[0].id, '12');
});

test('validate skips earlier unrelated objects and finds the real answer', () => {
    const reply = '{"mood":"calm"} 然后正式答案：{"songId":"42"}';
    const parsed = parseJsonReply(reply, { validate: value => value.songId !== undefined });
    assert.equal(parsed.songId, '42');
    assert.throws(() => parseJsonReply('{"mood":"calm"}', { validate: value => value.songId !== undefined }));
});

test('explains in plain words why a reply could not be used', () => {
    const reasonOf = (text, options) => {
        try {
            parseJsonReply(text, options);
        } catch (error) {
            assert.equal(error.rawReply, String(text));
            return error.reason;
        }
        assert.fail('expected a parse failure');
    };
    assert.match(reasonOf(''), /空内容/);
    assert.match(reasonOf('<thinking>想很久很久</thinking>'), /思考过程/);
    assert.match(reasonOf('*轻轻笑了* 就选第一首吧。'), /普通文字/);
    assert.match(reasonOf('{"selected":[{"id":"1","reason":"还没写完'), /没写完|截断/);
    assert.match(reasonOf('{"selected": [1 2]}'), /格式有错/);
    assert.match(
        reasonOf('{"mood":"calm"}', { validate: value => Array.isArray(value.keywords), expect: 'keywords 数组' }),
        /缺少需要的字段（应包含 keywords 数组）/,
    );
});

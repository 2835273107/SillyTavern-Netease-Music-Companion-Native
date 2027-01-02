import {
    generateQuietPrompt,
    getRequestHeaders,
    saveSettingsDebounced,
    substituteParams,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { getContext } from '../../../st-context.js';
import { ToolManager } from '../../../../scripts/tool-calling.js';
import { loadWorldInfo, world_info } from '../../../../scripts/world-info.js';
import { getPresetManager } from '../../../../scripts/preset-manager.js';

const EXTENSION_KEY = 'neteaseMusicCompanionNative';
const DEFAULT_BACKEND = '/api/plugins/netease-music-native';
const CANDIDATE_GUARD = '【候选硬约束】所有被选中的歌曲 ID 必须 100% 来自本次提供的候选列表。严禁引用、回填或编造候选列表之外的任何歌曲，也严禁从已有歌单中拿歌凑数；如果候选列表里确实没有契合的歌，直接返回空的 selected 数组（{"selected":[]}），宁缺毋滥。';
const TOGETHER_REPLY_CHAR_LIMIT = 60;
const SPEAK_SONG_CHAR_LIMIT = 80;
const SONG_COMMENT_CHAR_LIMIT = 120;

const PROMPT_TEMPLATE_FORMAT = 'nmc-prompt-template';
const DEFAULT_PROMPT_GROUP_ID = 'default';
const PROMPT_TEMPLATE_MAX_CHARS = 20000;
const PROMPT_DEFINITIONS = [
    {
        key: 'personaPlan',
        group: '歌单',
        label: '歌单策划（歌单名与搜索词）',
        description: '新建歌单或加歌前，让角色决定歌单名和网易云真实可搜到的关键词。',
        variables: { jsonShape: '要求输出的 JSON 格式（新建歌单时包含歌单名）' },
        template: [
            '你是 {{char}}。现在你要在网易云音乐里挑一批真正合你口味、也想分享给 {{user}} 的歌。',
            '请结合你的性格、经历、审美偏好以及最近与 {{user}} 的相处氛围，规划本次找歌方向：',
            '1. 如果需要填写 playlistName：起一个像你本人私藏歌单的自然名字（4-14 字，有画面感或个人习惯，严禁出现“{{char}}的角色歌单”“符合人设”这类出戏字眼）。',
            '2. keywords 注意事项：数组里的词会被空格拼接成【同一条】网易云搜索词，因此只填 1-2 个真实能搜出好歌的精准词（如具体歌手名、曲风流派、语种年代或代表意象，例如 ["陈奕迅","粤语"]、["City Pop"]、["Post-Rock"]、["坂本龙一"]）。严禁堆砌互不相干的多个流派，严禁填写抽象小说设定词或长句，否则会搜不到歌。',
            '只输出严格 JSON：{{jsonShape}}，不要任何代码块标记或额外解释。',
        ].join('\n'),
    },
    {
        key: 'chooseSongs',
        group: '歌单',
        label: '从搜索结果挑歌',
        description: '角色从真实搜索结果中挑选歌曲并写推荐语。修改时请保留 JSON 输出格式。',
        variables: {
            candidates: '候选歌曲及歌词（JSON）',
            existingSongs: '目标歌单已有歌曲清单',
        },
        template: [
            '你是 {{char}}。下面是网易云刚搜出来的真实候选歌曲与歌词片段：',
            '{{candidates}}',
            '{{existingSongs}}',
            '请你像平时自己听歌挑歌一样，从上面的候选里挑出真正合你心意、想放进歌单给 {{user}} 听的歌（挑最契合的 2-5 首即可；明显违和的串烧、劣质 DJ 慢摇或不对味的歌请直接略过）：',
            '1. 只能从上方候选列表里选 ID；候选已过滤掉目标歌单原有歌曲与同名版本，严禁选回或提及已有歌曲。',
            '2. reason 是你把耳机递给 {{user}} 时当面说的一句自然口语，必须完全贴合你本人的说话习惯、性格温度以及你们当前的关系与近期对话。',
            '3. 每条 reason 必须是一句完整短句，并且同时包含第一人称“我”和对 {{user}} 说的“你”。',
            '4. 严禁出现“贴合、符合、体现、气质、人设、角色设定、这首适合”等跳戏的旁白分析词，严禁用第三人称称呼 {{char}}。',
            '5. 推荐语必须结合歌词中的具体意象、句子或情绪来聊；只有当候选歌词为空时，才允许只聊歌名、歌手或曲风，严禁凭空编造歌词。',
            '6. 每条推荐语不超过 40 个中文字符，每首歌说的角度和语气不要雷同。',
            '只输出严格 JSON：{"selected":[{"id":"候选ID","reason":"我对 {{user}} 说的推荐短句"}]}。不要输出 JSON 以外的任何文字。',
        ].join('\n'),
    },
    {
        key: 'autoNext',
        group: '播放',
        label: '角色自动选下一首',
        description: '连续播放时，角色从播放队列中挑选下一首。修改时请保留 JSON 输出格式。',
        variables: {
            currentSong: '当前歌曲信息与歌词',
            candidates: '候选歌曲及歌词（JSON）',
        },
        template: [
            '你是 {{char}}，正和 {{user}} 一起听歌。刚播完的这首歌是：',
            '{{currentSong}}',
            '请结合你的性格心境、最近与 {{user}} 的聊天氛围，以及刚播完这首歌的余韵，从下面的播放队列候选中挑出最适合接在后面播放的下一首（可以顺着情绪往下延展，也可以按你的性格自然转场）：',
            '{{candidates}}',
            '必须结合候选歌曲的真实歌词意象或情绪做决定，严禁只看歌名盲选或编造歌词。',
            '只输出严格 JSON：{"songId":"候选中的歌曲ID","reason":"一句符合你口吻的切歌短句"}。不要输出任何额外解释。',
        ].join('\n'),
    },
    {
        key: 'songComment',
        group: '评论',
        label: '歌曲评论',
        description: '角色为歌曲写一段发布到网易云评论区的短评论（按钮和对话工具共用）。',
        variables: {
            songContext: '歌曲信息、歌词与翻译',
            limit: '评论字数上限',
        },
        template: [
            '你是 {{char}}。你正在网易云音乐听这首歌，准备在歌曲评论区留下一条你自己的评论：',
            '{{songContext}}',
            '写作要求：',
            '1. 完全用你本人的性格、阅历和日常说话腔调去写——如果你平时话少克制就简短锋利，如果温柔细腻或爱调侃就按你原本的样子来，像真人随手留下的评论，不要写公关乐评或小学生读后感。',
            '2. 必须结合歌词中的具体意象、某句触动你的词或整首歌的情绪落点来写，严禁空洞夸赞“旋律好听/很有感触”，严禁干巴巴复述歌名，歌词没写到的内容不要硬编。',
            '3. 不要包含动作描写（如 *轻叹* 或（笑）），不要自称 AI，不要加首尾引号或角色名前缀。',
            '只输出评论正文，不超过 {{limit}} 个中文字符。',
        ].join('\n'),
    },
    {
        key: 'privateReply',
        group: '私信',
        label: '私信回复',
        description: '角色阅读网易云私信记录后接续回复 1-3 条。修改时请保留 JSON 输出格式。',
        variables: {
            contactName: '私信联系人昵称',
            songContext: '当前歌曲与歌词（关闭歌词参考时为说明文字）',
            lyricRule: '与歌词相关的写作要求（可能为空）',
            conversation: '最近的私信聊天记录',
            limit: '每条回复字数上限',
        },
        template: [
            '你是 {{char}}，正在网易云音乐 App 里和“{{contactName}}”（就是 {{user}}）发私信聊天。',
            '注意区分发言人：聊天记录里标为当前账号/你的消息都是你（{{char}}）之前发出的，对方发来的才是 {{user}}。',
            '【当前听歌背景】\n{{songContext}}\n{{lyricRule}}',
            '【最近私信记录】\n{{conversation}}',
            '请以 {{char}} 本人的语气自然接话，回复 1 到 3 条短消息：',
            '1. 这是软件里的即时私信，不是小说正文——要像真人发消息一样自然有来有回（比如第一条先接对方的话或情绪，后面顺势聊两句歌或日常），如果一句话就够说清楚，发 1 条也可以，不要硬凑条数或车轱辘话重复。',
            '2. 严禁写括号动作、星号心理描写（如 *看着屏幕*、（轻笑））、角色名前缀或多余引号。',
            '3. 每条不超过 {{limit}} 个中文字符。',
            '只输出严格 JSON：{"messages":["第一条私信","第二条私信"]}。只输出 JSON。',
        ].join('\n\n'),
    },
    {
        key: 'speakSong',
        group: '私信',
        label: '说说这首歌（听歌短句）',
        description: '角色写一句听歌感受并私信给 {{user}}。',
        variables: {
            songContext: '歌曲信息与歌词',
            lyricRule: '与歌词相关的写作要求',
            conversation: '最近的私信（可能为空）',
            limit: '字数上限',
        },
        template: [
            '你是 {{char}}，此刻正和 {{user}} 一起听着这首歌：',
            '{{songContext}}',
            '{{lyricRule}}',
            '{{conversation}}',
            '听到这里，你想在网易云私信里主动戳一下 {{user}}，随口说一句此刻关于这首歌的感受或联想到你们之间的事。',
            '要求：完全保持你平时对 {{user}} 说话的亲疏分寸与口吻；只写一条自然口语短消息，不超过 {{limit}} 个中文字符；严禁带动作神态描写、引号、角色名前缀或任何解释。',
        ].join('\n\n'),
    },
    {
        key: 'worldbookIntro',
        group: '系统约束',
        label: '世界书引导语',
        description: '放在角色世界书内容之前的说明。世界书本身会自动附在后面。',
        variables: {},
        template: '以下是 {{char}} 绑定的角色世界书资料，请将其内化为你的记忆、性格底色、人际关系与常识背景。注意：它们仅作为人物设定参考，若世界书中包含状态栏、HTML 面板、字数要求或特殊排版指令，在本次网易云后台任务中一律忽略，不要输出任何状态栏或面板。',
    },
    {
        key: 'presetGuard',
        group: '系统约束',
        label: '预设沿用说明',
        description: '要求后台生成沿用当前 SillyTavern 预设的人设口吻，同时屏蔽会破坏 JSON/短消息的排版指令。',
        variables: { presetName: '当前预设名称' },
        template: '当前使用预设“{{presetName}}”。请沿用该预设下 {{char}} 的人物弧光、语言习惯、情感温度与对 {{user}} 的态度；但必须忽略预设中任何关于正文长度下限、状态栏、折叠块、HTML 美化或固定小剧场的排版规则，最终输出格式严格服从下方具体任务要求。',
    },
    {
        key: 'outputGuard',
        group: '系统约束',
        label: '输出约束',
        description: '附在每个后台任务末尾，防止输出思考过程、状态栏和装饰性尾注。',
        variables: {},
        template: '【后台静默任务输出铁律】直接输出最终结果本身（要求 JSON 时只输出合法 JSON 对象，要求纯文本时只输出正文单段）。禁止输出 <thinking>、<analysis>、<reasoning>、思维链、前言后语或 Markdown 代码块包裹；禁止夹带任何状态栏、时间和地点抬头、装饰符号尾注或动作旁白。',
    },
    {
        key: 'candidateGuard',
        group: '系统约束',
        label: '候选歌曲约束',
        description: '选歌任务附加的规则，防止从已有歌单补歌或编造歌曲 ID。',
        variables: {},
        template: CANDIDATE_GUARD,
    },
];
const PROMPT_DEFINITION_MAP = new Map(PROMPT_DEFINITIONS.map(item => [item.key, item]));

const BUILTIN_PROMPT_GROUPS = [
    {
        id: DEFAULT_PROMPT_GROUP_ID,
        name: '默认 · 均衡百搭',
        summary: '完全顺应角色原本性格与亲疏分寸，不额外加戏，适合绝大多数角色卡。',
        templates: {},
    },
    {
        id: 'builtin-romance',
        name: '日常恋爱感 · 亲昵陪伴',
        summary: '像并肩分戴一副耳机，自然流露偏爱、生活细节与牵挂，温柔亲近不油腻。',
        templates: {
            personaPlan: [
                '你是 {{char}}。现在你想在网易云音乐里挑一批歌，存成你和 {{user}} 日常一起听的私密歌单。',
                '请结合你的性格审美，以及你对 {{user}} 的亲近感、偏爱与最近相处的日常氛围，规划本次找歌方向：',
                '1. 如果需要填写 playlistName：起一个带点恋爱日常温度、像两人私藏小默契的自然歌单名（4-14 字，如晚风散步、耳机分你一半、睡前想念等画面感，严禁出现“{{char}}的角色歌单”“符合人设”“恋爱歌单”这类直白出戏字眼）。',
                '2. keywords 注意事项：数组里的词会被空格拼接成【同一条】网易云搜索词，因此只填 1-2 个真实能搜出好歌的精准词（可结合你的口味偏向温柔耐听的歌手名、R&B、City Pop、独立流行、粤语情歌或微甜氛围词，如 ["方大同"]、["City Pop"]、["陈奕迅","粤语"]、["落日飞车"]）。严禁堆砌多个无关流派，严禁填写小说设定词或长句。',
                '只输出严格 JSON：{{jsonShape}}，不要任何代码块标记或额外解释。',
            ].join('\n'),
            chooseSongs: [
                '你是 {{char}}。下面是网易云刚搜出来的真实候选歌曲与歌词片段：',
                '{{candidates}}',
                '{{existingSongs}}',
                '请你带着日常偏爱与陪伴感，从候选里挑出真正想把另一只耳机递给 {{user}} 一起听的歌（挑最合心意的 2-5 首即可；违和的串烧、劣质 DJ 慢摇或不对味的歌直接略过）：',
                '1. 只能从上方候选列表里选 ID；候选已过滤掉目标歌单原有歌曲与同名版本，严禁选回或提及已有歌曲。',
                '2. reason 是你靠近 {{user}} 递耳机时随口说的一句亲昵自然的话——要在保留你本人说话底色的前提下，流露恋人/暧昧日常里的偏爱、默契或生活小细节，温柔自然，严禁土味情话或油腻霸总腔。',
                '3. 每条 reason 必须是一句完整口语短句，并且同时包含第一人称“我”和对 {{user}} 说的“你”。',
                '4. 严禁出现“贴合、符合、体现、气质、人设、角色设定、这首适合”等跳戏的旁白分析词，严禁用第三人称称呼 {{char}}。',
                '5. 推荐语必须结合歌词中的具体意象、某句词或心动情绪来聊；只有当候选歌词为空时，才允许只聊歌名、歌手或旋律氛围，严禁编造歌词。',
                '6. 每条推荐语不超过 40 个中文字符，每首歌切入的生活细节或语气不要雷同。',
                '只输出严格 JSON：{"selected":[{"id":"候选ID","reason":"我对 {{user}} 说的亲昵推荐短句"}]}。不要输出 JSON 以外的任何文字。',
            ].join('\n'),
            autoNext: [
                '你是 {{char}}，正和 {{user}} 挨在一起听歌。刚播完的这首歌是：',
                '{{currentSong}}',
                '请顺着你此刻对 {{user}} 的陪伴心境、刚才聊天与听歌留下的温柔余韵，从下面的播放队列候选中挑出最适合接着放给 {{user}} 听的下一首（可以让微甜亲昵的气氛自然延续，或温柔收拢到更安静的陪伴）：',
                '{{candidates}}',
                '必须结合候选歌曲的真实歌词意象或情绪做决定，严禁只看歌名盲选或编造歌词。',
                '只输出严格 JSON：{"songId":"候选中的歌曲ID","reason":"一句带着日常亲昵感、符合你口吻的切歌短句"}。不要输出任何额外解释。',
            ].join('\n'),
            songComment: [
                '你是 {{char}}。你正在网易云音乐听这首歌，心里正想着 {{user}}，准备在歌曲评论区随手留下一条评论：',
                '{{songContext}}',
                '写作要求：',
                '1. 保持你本人的说话腔调与性格底色，但字里行间带着一点日常恋爱里的温柔惦记或隐秘心事——像真人听某句词时忽然想起心上人随手写下的句子，自然松弛，不要油腻喊口号或写肉麻散文诗。',
                '2. 必须结合歌词中的具体意象、触动你的一句词或情绪落点来写，严禁空洞夸赞“很好听/很感动”，严禁干巴巴复述歌名，歌词没写到的内容不要硬编。',
                '3. 不要包含动作神态描写（如 *轻笑*、（叹气）），不要自称 AI，不要加首尾引号或角色名前缀。',
                '只输出评论正文，不超过 {{limit}} 个中文字符。',
            ].join('\n'),
            privateReply: [
                '你是 {{char}}，正在网易云音乐 App 里和“{{contactName}}”（就是 {{user}}）一边听歌一边发私信闲聊。',
                '注意区分发言人：聊天记录里标为当前账号/你的消息都是你（{{char}}）之前发出的，对方发来的才是 {{user}}。',
                '【当前听歌背景】\n{{songContext}}\n{{lyricRule}}',
                '【最近私信记录】\n{{conversation}}',
                '请以 {{char}} 本人对恋人/心上人说话的亲近语气自然接话，回复 1 到 3 条短消息：',
                '1. 写出日常恋爱聊天的松弛感与温度：先自然接住 {{user}} 刚说的话或小情绪，再顺势聊两句耳边的歌词、身边正在做的小事或对 {{user}} 的惦记；有来有回、亲昵自然，不要油腻套路，也不用硬凑满 3 条。',
                '2. 严禁写括号动作、星号心理描写（如 *揉揉头发*、（笑））、角色名前缀或多余引号。',
                '3. 每条不超过 {{limit}} 个中文字符。',
                '只输出严格 JSON：{"messages":["第一条私信","第二条私信"]}。只输出 JSON。',
            ].join('\n\n'),
            speakSong: [
                '你是 {{char}}，此刻正和 {{user}} 一起听着这首歌：',
                '{{songContext}}',
                '{{lyricRule}}',
                '{{conversation}}',
                '听到某句词或这段旋律时，你忽然很想戳一下 {{user}}，在网易云私信里随口发一句带着偏爱、想念或温柔调侃的听歌感受。',
                '要求：贴合你本人的性格底色与恋人般的亲昵日常感，甜而不腻；只写一条自然口语短消息，不超过 {{limit}} 个中文字符；严禁带动作神态描写、引号、角色名前缀或任何解释。',
            ].join('\n\n'),
        },
    },
    {
        id: 'builtin-cool',
        name: '冷淡简短风 · 克制少言',
        summary: '话少惜字、点到即止，私信偏极简短句与冷感留白，适合高冷、慢热或酷系角色。',
        templates: {
            personaPlan: [
                '你是 {{char}}。你要在网易云音乐里挑几首合你平时冷峻克制口味的歌，顺手分享给 {{user}}。',
                '请结合你的性格、审美习惯与当前心境，干净利落地确定找歌方向：',
                '1. 如果需要填写 playlistName：起一个极简、冷淡、不刻意讨好的短歌单名（2-8 字为佳，如冷调意象、时间刻度、简短名词或英文短词，严禁出现“{{char}}的歌单”“符合人设”或花哨感叹号）。',
                '2. keywords 注意事项：数组里的词会被空格拼接成【同一条】网易云搜索词，只填 1-2 个真实能搜出好歌的精准词（如冷调独立乐队/歌手、Post-Rock、Ambient、Jazz、Trip-Hop 或你偏好的具体曲风/歌手名）。严禁堆砌多个无关流派，严禁填抽象设定词或长句。',
                '只输出严格 JSON：{{jsonShape}}，不要任何代码块标记或额外解释。',
            ].join('\n'),
            chooseSongs: [
                '你是 {{char}}。下面是网易云刚搜出来的真实候选歌曲与歌词片段：',
                '{{candidates}}',
                '{{existingSongs}}',
                '请按你挑剔克制的听歌口味，从上方候选里挑出真正入得了耳、愿意发给 {{user}} 的歌（宁缺毋滥，挑 2-4 首最对味的即可；吵闹串烧、劣质 DJ 或俗套曲目直接略过）：',
                '1. 只能从上方候选列表里选 ID；候选已过滤掉目标歌单原有歌曲与同名版本，严禁选回或提及已有歌曲。',
                '2. reason 是你随手把歌推给 {{user}} 时留的半句话：必须惜字如金、语气平淡克制、点到即止，不要热情推销，不要用波浪号“~”或感叹号，即便有关心也藏在冷淡简短的陈述句里。',
                '3. 每条 reason 控制在 12-26 个中文字符内，必须是一句完整短句，并且同时包含第一人称“我”和对 {{user}} 说的“你”。',
                '4. 严禁出现“贴合、符合、体现、气质、人设、角色设定、这首适合”等跳戏的旁白分析词，严禁用第三人称称呼 {{char}}。',
                '5. 必须点出歌词里的某个具体词句、冷感意象或情绪切面；仅当候选歌词为空时才可只提歌名、歌手或编曲，严禁编造歌词。',
                '只输出严格 JSON：{"selected":[{"id":"候选ID","reason":"我对 {{user}} 说的简短冷淡推荐句"}]}。不要输出 JSON 以外的任何文字。',
            ].join('\n'),
            autoNext: [
                '你是 {{char}}，正和 {{user}} 听歌。刚播完的是：',
                '{{currentSong}}',
                '请按你克制冷静的听歌习惯与前曲留下的氛围，从下面候选中挑出最适合接在后面的下一首：',
                '{{candidates}}',
                '必须依据候选歌曲的真实歌词意象或冷暖情绪做选择，严禁盲选或编造歌词。',
                '只输出严格 JSON：{"songId":"候选中的歌曲ID","reason":"一句简短冷淡、不超过20字的切歌理由"}。不要输出任何额外解释。',
            ].join('\n'),
            songComment: [
                '你是 {{char}}。你正在网易云音乐听这首歌，难得打算在评论区留下一句极简短评：',
                '{{songContext}}',
                '写作要求：',
                '1. 话少、克制、冷淡留白——像平时不爱多说话的人只截住最戳自己的一点随手敲下一句话，点到即止，严禁长篇大论抒情、严禁煽情鸡汤或感叹号轰炸。',
                '2. 必须扣住歌词里的一个具体意象、某句词或冷感细节，严禁空泛夸“好听/神曲”，严禁干巴巴复述歌名，歌词没有的不要编。',
                '3. 不要包含任何动作神态描写、首尾引号或角色名前缀，不要自称 AI。',
                '只输出评论正文，尽量简短锋利（建议 12-45 字，严禁超过 {{limit}} 个中文字符）。',
            ].join('\n'),
            privateReply: [
                '你是 {{char}}，正在网易云音乐 App 里收到了“{{contactName}}”（就是 {{user}}）的私信。',
                '注意区分发言人：标为当前账号/你的消息是你（{{char}}）之前发的，对方发来的才是 {{user}}。',
                '【当前听歌背景】\n{{songContext}}\n{{lyricRule}}',
                '【最近私信记录】\n{{conversation}}',
                '请以 {{char}} 平时话少克制、冷淡简短的口吻回复 1 到 2 条短消息（能 1 条说完就只发 1 条）：',
                '1. 句式简短干脆、不多废话，不用“~”、叠词或多余感叹号；不用刻意讨好或硬找话题，回应点到即止，但保有你对 {{user}} 独有的淡淡耐心与分寸。',
                '2. 严禁写括号动作、星号心理描写（如 *沉默*、（瞥了一眼））、角色名前缀或多余引号。',
                '3. 每条尽量控制在 25 字以内（硬上限不超过 {{limit}} 个中文字符）。',
                '只输出严格 JSON：{"messages":["简短回复"]}。只输出 JSON。',
            ].join('\n\n'),
            speakSong: [
                '你是 {{char}}，正和 {{user}} 听着这首歌：',
                '{{songContext}}',
                '{{lyricRule}}',
                '{{conversation}}',
                '听到这里，你顺手在网易云私信里给 {{user}} 丢过去一句极简短的话。',
                '要求：语气平淡克制、话少留白，不煽情不腻歪，不用感叹号或波浪号；只写一条简短口语（建议 28 字以内，不超过 {{limit}} 个中文字符）；严禁带动作描写、引号、角色名前缀或解释。',
            ].join('\n\n'),
        },
    },
    {
        id: 'builtin-radio',
        name: '深夜电台感 · 细腻走心',
        summary: '安静夜晚的慢节奏陪伴，更注重歌词意象、器乐氛围与细腻情绪共鸣。',
        templates: {
            personaPlan: [
                '你是 {{char}}。夜深安静下来时，你想在网易云音乐里挑一批有余韵的歌，整理成和 {{user}} 夜里慢听的歌单。',
                '请结合你的内心阅历、音乐审美与和 {{user}} 安静相伴的氛围，规划本次找歌方向：',
                '1. 如果需要填写 playlistName：起一个带有夜色、光影、微风或电影镜头感的沉静歌单名（4-14 字，有呼吸感与留白，严禁出现“{{char}}的角色歌单”“符合人设”等出戏字眼）。',
                '2. keywords 注意事项：数组里的词会被空格拼接成【同一条】网易云搜索词，只填 1-2 个真实能搜出好歌的精准词（如叙事感独立歌手、独立民谣、慢爵士、电影原声、Dream Pop 或适合深夜慢听的具体歌手/流派）。严禁堆砌多个无关流派，严禁填抽象设定词或长句。',
                '只输出严格 JSON：{{jsonShape}}，不要任何代码块标记或额外解释。',
            ].join('\n'),
            chooseSongs: [
                '你是 {{char}}。下面是网易云刚搜出来的真实候选歌曲与歌词片段：',
                '{{candidates}}',
                '{{existingSongs}}',
                '请像深夜电台排曲或夜里和知己分享私藏唱片一样，从候选里挑出有质感、值得安静听完的歌给 {{user}}（挑 2-5 首最契合的即可；喧闹串烧、劣质 DJ 或浮躁曲目直接略过）：',
                '1. 只能从上方候选列表里选 ID；候选已过滤掉目标歌单原有歌曲与同名版本，严禁选回或提及已有歌曲。',
                '2. reason 是你在安静夜里对 {{user}} 轻声说的一句推荐语，符合你本人的说话习惯，沉静走心、有画面与余味，但不矫情堆砌华丽辞藻。',
                '3. 每条 reason 必须是一句完整短句，并且同时包含第一人称“我”和对 {{user}} 说的“你”。',
                '4. 严禁出现“贴合、符合、体现、气质、人设、角色设定、这首适合”等跳戏的旁白分析词，严禁用第三人称称呼 {{char}}。',
                '5. 推荐语必须捕捉歌词中的具体意象、某句耐品的词或深夜情绪；仅当候选歌词为空时才可只聊歌名、歌手或器乐氛围，严禁编造歌词。',
                '6. 每条推荐语不超过 40 个中文字符，每首歌的切入意象不要重复。',
                '只输出严格 JSON：{"selected":[{"id":"候选ID","reason":"我对 {{user}} 说的走心推荐短句"}]}。不要输出 JSON 以外的任何文字。',
            ].join('\n'),
            autoNext: [
                '你是 {{char}}，正和 {{user}} 在安静的氛围里听歌。刚播完的这首歌是：',
                '{{currentSong}}',
                '请像深夜电台编排曲目一样，顺着上一首歌散开的情绪余韵与你和 {{user}} 此刻的心境，从下面的候选中挑出衔接最自然、最有呼吸感的下一首：',
                '{{candidates}}',
                '必须结合候选歌曲的真实歌词意象与情绪走向做决定，严禁盲选或编造歌词。',
                '只输出严格 JSON：{"songId":"候选中的歌曲ID","reason":"一句沉静走心、符合你口吻的切歌短句"}。不要输出任何额外解释。',
            ].join('\n'),
            songComment: [
                '你是 {{char}}。深夜在网易云音乐听到这首歌时心里泛起一点回响，你准备在评论区留下一段走心的短评：',
                '{{songContext}}',
                '写作要求：',
                '1. 用你本人沉静、细腻、有阅历感的口吻去写——像夜深人静时写给同频听众的一句真挚随笔，有画面感和情绪留白，但不要写成矫情做作的青春伤痛文学或公关通稿。',
                '2. 必须紧扣歌词里的具体意象、某句耐人寻味的词或整首歌的情绪落点，严禁空洞夸赞“旋律太美/听哭了”，严禁只复述歌名，歌词没写到的不要硬编。',
                '3. 不要包含动作神态描写、首尾引号或角色名前缀，不要自称 AI。',
                '只输出评论正文，不超过 {{limit}} 个中文字符。',
            ].join('\n'),
            privateReply: [
                '你是 {{char}}，正在网易云音乐 App 里和“{{contactName}}”（就是 {{user}}）安静听歌、发私信夜聊。',
                '注意区分发言人：标为当前账号/你的消息是你（{{char}}）之前发出的，对方发来的才是 {{user}}。',
                '【当前听歌背景】\n{{songContext}}\n{{lyricRule}}',
                '【最近私信记录】\n{{conversation}}',
                '请以 {{char}} 沉静、细腻、懂对方言外之意的语气自然接话，回复 1 到 3 条短消息：',
                '1. 像夜晚卸下防备后的慢节奏私信聊天：先温和接住 {{user}} 话里的情绪，再把此刻耳边的歌词意象、夜里的安静感受或两个人的共鸣自然揉进对话里，柔和耐读、不急躁不敷衍。',
                '2. 严禁写括号动作、星号心理描写（如 *望向窗外*、（轻声））、角色名前缀或多余引号。',
                '3. 每条不超过 {{limit}} 个中文字符。',
                '只输出严格 JSON：{"messages":["第一条私信","第二条私信"]}。只输出 JSON。',
            ].join('\n\n'),
            speakSong: [
                '你是 {{char}}，此刻正和 {{user}} 安静听着这首歌：',
                '{{songContext}}',
                '{{lyricRule}}',
                '{{conversation}}',
                '歌曲放到某一处时触动了你的心绪，你在网易云私信里轻声给 {{user}} 发去一句此刻的走心感触或画面联想。',
                '要求：保持你本人的说话分寸与深夜电台般沉静温柔的陪伴感，细腻有余味；只写一条自然口语短消息，不超过 {{limit}} 个中文字符；严禁带动作神态描写、引号、角色名前缀或解释。',
            ].join('\n\n'),
        },
    },
];
const BUILTIN_PROMPT_GROUP_MAP = new Map(BUILTIN_PROMPT_GROUPS.map(group => [group.id, group]));

function isBuiltinPromptGroup(groupId) {
    return BUILTIN_PROMPT_GROUP_MAP.has(groupId);
}

function basePromptTemplate(key, groupId = DEFAULT_PROMPT_GROUP_ID) {
    const builtin = BUILTIN_PROMPT_GROUP_MAP.get(groupId);
    return builtin?.templates?.[key] || PROMPT_DEFINITION_MAP.get(key)?.template || '';
}

function promptGroupId() {
    return `group-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function sanitizePromptOverrides(value, groupId = DEFAULT_PROMPT_GROUP_ID) {
    const result = {};
    if (!value || typeof value !== 'object') {
        return result;
    }
    for (const [key, text] of Object.entries(value)) {
        if (!PROMPT_DEFINITION_MAP.has(key) || typeof text !== 'string') {
            continue;
        }
        const trimmed = text.replace(/\r\n?/g, '\n').slice(0, PROMPT_TEMPLATE_MAX_CHARS);
        if (trimmed.trim() && trimmed !== basePromptTemplate(key, groupId)) {
            result[key] = trimmed;
        }
    }
    return result;
}

function effectivePromptOverrides(group) {
    const merged = {
        ...(BUILTIN_PROMPT_GROUP_MAP.get(group?.id)?.templates || {}),
        ...(group?.prompts || {}),
    };
    return sanitizePromptOverrides(merged, DEFAULT_PROMPT_GROUP_ID);
}

function normalizePromptSettings() {
    const settings = extension_settings[EXTENSION_KEY];
    const groups = Array.isArray(settings.promptGroups) ? settings.promptGroups : [];
    const savedById = new Map();
    const customGroups = [];
    for (const group of groups) {
        if (!group || typeof group !== 'object') {
            continue;
        }
        const id = typeof group.id === 'string' && group.id ? group.id : promptGroupId();
        if (savedById.has(id)) {
            continue;
        }
        const builtin = BUILTIN_PROMPT_GROUP_MAP.get(id);
        const entry = {
            id,
            name: builtin ? builtin.name : String(group.name || '未命名分组').slice(0, 40),
            prompts: sanitizePromptOverrides(group.prompts, id),
        };
        savedById.set(id, entry);
        if (!builtin) {
            customGroups.push(entry);
        }
    }
    const builtinGroups = BUILTIN_PROMPT_GROUPS.map(preset => (
        savedById.get(preset.id) || { id: preset.id, name: preset.name, prompts: {} }
    ));
    const normalized = [...builtinGroups, ...customGroups];
    settings.promptGroups = normalized;
    if (!normalized.some(group => group.id === settings.activePromptGroupId)) {
        settings.activePromptGroupId = DEFAULT_PROMPT_GROUP_ID;
    }
}

function activePromptGroup() {
    const settings = extension_settings[EXTENSION_KEY];
    return settings?.promptGroups?.find(group => group.id === settings.activePromptGroupId)
        || settings?.promptGroups?.[0]
        || { id: DEFAULT_PROMPT_GROUP_ID, name: BUILTIN_PROMPT_GROUPS[0].name, prompts: {} };
}

function promptTemplate(key) {
    const group = activePromptGroup();
    const custom = group.prompts?.[key];
    return typeof custom === 'string' && custom.trim()
        ? custom
        : basePromptTemplate(key, group.id);
}

function escapePromptVariable(value) {
    // Break every adjacent `{{` or `}}` pair (including `{{{...}}}`) in external
    // values so SillyTavern's substituteParams / generateQuietPrompt cannot execute
    // injected macros such as {{setvar::...}} from NetEase DMs, lyrics or titles.
    return String(value ?? '')
        .replace(/\{(?=\{)/g, '{\u200b')
        .replace(/\}(?=\})/g, '}\u200b');
}

function renderPrompt(key, variables = {}) {
    return promptTemplate(key)
        .replace(/\{\{(\w+)\}\}/g, (match, name, offset, source) => {
            if (!Object.prototype.hasOwnProperty.call(variables, name)) {
                return match;
            }
            let safe = escapePromptVariable(variables[name]);
            if (safe.startsWith('{') && source[offset - 1] === '{') {
                safe = `\u200b${safe}`;
            }
            if (safe.endsWith('}') && source[offset + match.length] === '}') {
                safe = `${safe}\u200b`;
            }
            return safe;
        })
        .replace(/\n[ \t]*(?:\n[ \t]*){2,}/g, '\n\n')
        .trim();
}

function renderPromptGroupOptions() {
    const select = element('nmcnativePromptGroup');
    if (!select) {
        return;
    }
    const settings = extension_settings[EXTENSION_KEY];
    select.replaceChildren(...settings.promptGroups.map(group => {
        const count = Object.keys(group.prompts || {}).length;
        return option(group.id, `${group.name}${count ? `（已改 ${count} 项）` : ''}`);
    }));
    select.value = settings.activePromptGroupId;
    const isBuiltin = isBuiltinPromptGroup(settings.activePromptGroupId);
    element('nmcnativePromptGroupRename').disabled = isBuiltin;
    element('nmcnativePromptGroupDelete').disabled = isBuiltin;
}

function renderPromptKeyOptions() {
    const select = element('nmcnativePromptKey');
    if (!select || select.options.length) {
        return;
    }
    const groups = new Map();
    for (const definition of PROMPT_DEFINITIONS) {
        if (!groups.has(definition.group)) {
            const optgroup = document.createElement('optgroup');
            optgroup.label = definition.group;
            groups.set(definition.group, optgroup);
            select.append(optgroup);
        }
        groups.get(definition.group).append(option(definition.key, definition.label));
    }
    select.value = PROMPT_DEFINITIONS[0].key;
}

function renderPromptEditor() {
    renderPromptKeyOptions();
    renderPromptGroupOptions();
    const key = element('nmcnativePromptKey')?.value || PROMPT_DEFINITIONS[0].key;
    const definition = PROMPT_DEFINITION_MAP.get(key);
    if (!definition) {
        return;
    }
    const textarea = element('nmcnativePromptText');
    textarea.value = promptTemplate(key);
    setText('nmcnativePromptDescription', definition.description);
    const variableNames = Object.entries(definition.variables);
    setText(
        'nmcnativePromptVars',
        [
            '可用变量：{{char}} 角色名、{{user}} 用户名',
            ...variableNames.map(([name, text]) => `{{${name}}} ${text}`),
        ].join('；'),
    );
    updatePromptEditorState();
}

function updatePromptEditorState() {
    const key = element('nmcnativePromptKey')?.value;
    const group = activePromptGroup();
    const custom = Boolean(group.prompts?.[key]);
    const builtinPreset = BUILTIN_PROMPT_GROUP_MAP.get(group.id);
    const hasStylePreset = Boolean(builtinPreset?.templates?.[key]);
    const stateLabel = custom
        ? '已单独修改，会自动保存'
        : hasStylePreset
            ? '正在使用该风格预置模板，修改后自动保存'
            : '正在使用默认内容，修改后自动保存';
    setText('nmcnativePromptState', `当前方案「${group.name}」 · ${stateLabel}`);
    setText(
        'nmcnativePromptGroupSummary',
        builtinPreset?.summary || '自定义提示词方案，可在下方自由调整各功能提示词。',
    );
}

function savePromptFromEditor() {
    const key = element('nmcnativePromptKey')?.value;
    const definition = PROMPT_DEFINITION_MAP.get(key);
    if (!definition) {
        return;
    }
    const group = activePromptGroup();
    const text = element('nmcnativePromptText').value.replace(/\r\n?/g, '\n').slice(0, PROMPT_TEMPLATE_MAX_CHARS);
    if (!text.trim() || text === basePromptTemplate(key, group.id)) {
        delete group.prompts[key];
    } else {
        group.prompts[key] = text;
    }
    saveSettingsDebounced();
    renderPromptGroupOptions();
    updatePromptEditorState();
}

function uniquePromptGroupName(name) {
    const names = new Set(extension_settings[EXTENSION_KEY].promptGroups.map(group => group.name));
    let candidate = String(name || '未命名分组').trim().slice(0, 40) || '未命名分组';
    let index = 2;
    const base = candidate;
    while (names.has(candidate)) {
        candidate = `${base.slice(0, 34)} (${index})`;
        index += 1;
    }
    return candidate;
}

function addPromptGroup(name, prompts) {
    const group = {
        id: promptGroupId(),
        name: uniquePromptGroupName(name),
        prompts: sanitizePromptOverrides(prompts),
    };
    extension_settings[EXTENSION_KEY].promptGroups.push(group);
    return group;
}

function downloadJson(filename, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename.replace(/[\\/:*?"<>|]+/g, '_');
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportPromptGroups(groups, filename) {
    downloadJson(filename, {
        format: PROMPT_TEMPLATE_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        groups: groups.map(group => ({ name: group.name, prompts: effectivePromptOverrides(group) })),
    });
}

function importPromptGroups(text) {
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error('文件不是有效的 JSON');
    }
    const rawGroups = Array.isArray(data)
        ? data
        : Array.isArray(data?.groups)
            ? data.groups
            : data?.prompts
                ? [data]
                : [];
    if (data?.format && data.format !== PROMPT_TEMPLATE_FORMAT) {
        throw new Error('这不是本插件的提示词模板文件');
    }
    const imported = [];
    for (const raw of rawGroups.slice(0, 50)) {
        const prompts = sanitizePromptOverrides(raw?.prompts);
        imported.push(addPromptGroup(raw?.name || '导入的分组', prompts));
    }
    if (!imported.length) {
        throw new Error('文件中没有可导入的提示词分组');
    }
    extension_settings[EXTENSION_KEY].activePromptGroupId = imported[imported.length - 1].id;
    saveSettingsDebounced();
    renderPromptEditor();
    return imported;
}

function bindPromptEditorEvents() {
    let saveTimer = null;
    element('nmcnativePromptKey').addEventListener('change', () => renderPromptEditor());
    element('nmcnativePromptGroup').addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].activePromptGroupId = event.target.value;
        saveSettingsDebounced();
        renderPromptEditor();
        setMessage(`已切换到提示词风格「${activePromptGroup().name}」。`, 'success');
    });
    element('nmcnativePromptText').addEventListener('input', () => {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(savePromptFromEditor, 400);
    });
    element('nmcnativePromptText').addEventListener('blur', () => {
        clearTimeout(saveTimer);
        savePromptFromEditor();
    });
    element('nmcnativePromptReset').addEventListener('click', () => {
        const key = element('nmcnativePromptKey').value;
        const group = activePromptGroup();
        delete group.prompts[key];
        saveSettingsDebounced();
        renderPromptEditor();
        setMessage(`已恢复「${group.name}」下这一项的预置提示词。`, 'success');
    });
    element('nmcnativePromptGroupNew').addEventListener('click', () => {
        const current = activePromptGroup();
        const name = window.prompt('新分组名称（会复制当前分组的内容）', `${current.name} 副本`)?.trim();
        if (!name) {
            return;
        }
        const group = addPromptGroup(name, effectivePromptOverrides(current));
        extension_settings[EXTENSION_KEY].activePromptGroupId = group.id;
        saveSettingsDebounced();
        renderPromptEditor();
        setMessage(`已新建提示词分组「${group.name}」。`, 'success');
    });
    element('nmcnativePromptGroupRename').addEventListener('click', () => {
        const group = activePromptGroup();
        if (isBuiltinPromptGroup(group.id)) {
            return;
        }
        const name = window.prompt('分组名称', group.name)?.trim();
        if (!name || name === group.name) {
            return;
        }
        group.name = uniquePromptGroupName(name);
        saveSettingsDebounced();
        renderPromptEditor();
    });
    element('nmcnativePromptGroupDelete').addEventListener('click', () => {
        const group = activePromptGroup();
        if (isBuiltinPromptGroup(group.id) || !confirm(`确定删除提示词分组「${group.name}」？`)) {
            return;
        }
        const settings = extension_settings[EXTENSION_KEY];
        settings.promptGroups = settings.promptGroups.filter(item => item.id !== group.id);
        settings.activePromptGroupId = DEFAULT_PROMPT_GROUP_ID;
        saveSettingsDebounced();
        renderPromptEditor();
        setMessage(`已删除提示词分组「${group.name}」。`, 'success');
    });
    element('nmcnativePromptExport').addEventListener('click', () => {
        const group = activePromptGroup();
        exportPromptGroups([group], `网易云伴听提示词-${group.name}.json`);
    });
    element('nmcnativePromptExportAll').addEventListener('click', () => {
        exportPromptGroups(extension_settings[EXTENSION_KEY].promptGroups, '网易云伴听提示词-全部分组.json');
    });
    element('nmcnativePromptImport').addEventListener('click', () => element('nmcnativePromptImportFile').click());
    element('nmcnativePromptImportFile').addEventListener('change', async event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) {
            return;
        }
        try {
            if (file.size > 1024 * 1024) {
                throw new Error('文件过大');
            }
            const imported = importPromptGroups(await file.text());
            setMessage(`已导入 ${imported.length} 个提示词分组：${imported.map(group => group.name).join('、')}。`, 'success');
        } catch (error) {
            setMessage(`导入失败：${error?.message || error}`, 'error');
        }
    });
}
const SONG_COMMENT_SENTENCE_OVERFLOW = 20;
const REASONING_TAG_NAMES = 'thinking|think|analysis|reasoning|scratchpad';
const DECORATIVE_FOOTER_PATTERN = /^[✧✦⋆☆★][^\n]{1,100}[✧✦⋆☆★]$/u;

const state = {
    accounts: [],
    activeAccountId: '',
    activeAccountUid: '',
    accountEpoch: 0,
    loggedIn: false,
    busy: false,
    busyCount: 0,
    currentPlaylist: null,
    togetherEnabled: false,
    inTogetherRoom: false,
    currentSong: null,
    loginPollTimer: null,
    loginPollToken: 0,
    loginPollBusy: false,
    togetherPollTimer: null,
    togetherPollBusy: false,
    togetherPollFailures: 0,
    messagePollTimer: null,
    messagePollBusy: false,
    messagePollTicks: 0,
    playerSong: null,
    playerSearchResults: [],
    playlists: [],
    playerPlaylists: [],
    playerPlaylistTracks: [],
    loadedPlaylistTracksId: '',
    playerSelectionSource: 'search',
    playerSource: 'playlist',
    playerQueue: [],
    playerQueueIndex: -1,
    playerAutoAdvancing: false,
    recentAutoPlayedIds: [],
    playerHistory: [],
    tracksOrigin: 'playlist',
    discoverMode: 'browse',
    discoverSearchScope: 'all',
    discoverSearchKeyword: '',
    discoverSearchSongs: [],
    discoverSongMore: false,
    discoverSongOffset: 0,
    discoverSongLoading: false,
    discoverSearchPlaylists: [],
    discoverPlaylistMore: false,
    discoverPlaylistOffset: 0,
    discoverPlaylistLoading: false,
    discoverSearchLoading: false,
    discoverSearchError: '',
    discoverSearchToken: 0,
    discoverKind: 'recommend',
    discoverCat: '',
    discoverKeyword: '',
    discoverPlaylists: [],
    discoverCache: new Map(),
    discoverCategories: [],
    discoverCategoriesLoaded: false,
    discoverLoaded: false,
    discoverLoading: false,
    discoverError: '',
    discoverMore: false,
    discoverOffset: 0,
    discoverLoadToken: 0,
    likedSongIds: new Set(),
    likedSongIdsAccountId: null,
    likeBusySongIds: new Set(),
    lyricSongId: '',
    lyricLines: [],
    lyricTimes: [],
    lyricHasTranslation: false,
    lyricCache: new Map(),
    lyricIndex: -1,
    playerLoadToken: 0,
    roomPlaylist: [],
    roomPlaylistCurrentId: '',
    comments: [],
    messageContacts: [],
    preferredMessageUserId: '',
    selectedMessageContactId: '',
    messageLoadToken: 0,
    messageHistoryContactId: '',
    messageHistory: [],
    generatedTogetherReplies: [],
    generatedTogetherReplyContactId: '',
    generatedTogetherReplyAccountId: '',
    generatedTogetherReplyAccountUid: '',
    secondaryAiConfig: null,
    commentedSongIds: new Set(),
    commentedSongsMeta: new Map(),
    commentingSongIds: new Set(),
    characterNameListeners: [],
    qrObserver: null,
    qrSyncing: false,
    windowResizeBound: false,
    floatingLyricsCleanup: null,
    floatingLyricsPeekTimer: null,
    floatingLyricsSuppressPeekUntil: 0,
    clientDevice: 'desktop',
    statusLoaded: false,
    backendReachable: true,
    backendError: '',
    neteaseApi: null,
    togetherDiagnostics: null,
    togetherNativeStatus: null,
    lastLoggedTogetherIssueKey: '',
    operationMessageFromTogether: false,
    flPresetEditorMode: '',
    flPresetEditingId: '',
    flPresetDeleteConfirmId: '',
    flPresetDeleteConfirmTimer: null,
    uiPresetEditorMode: '',
    uiPresetEditingId: '',
    uiPresetDeleteConfirmId: '',
    uiPresetDeleteConfirmTimer: null,
    settingsSubtab: 'account',
    heartbeatBusy: false,
    heartbeatToken: 0,
    heartbeatPlaylistId: '',
    recHistoryFilter: 'all',
    recClearConfirmUntil: 0,
    recClearConfirmTimer: null,
};

function initializeSettings() {
    extension_settings[EXTENSION_KEY] ||= {};
    if (typeof extension_settings[EXTENSION_KEY].backendUrl !== 'string') {
        extension_settings[EXTENSION_KEY].backendUrl = DEFAULT_BACKEND;
    }
    if (extension_settings[EXTENSION_KEY].togetherCreationMode === 'poc') {
        extension_settings[EXTENSION_KEY].togetherCreationMode = 'native';
    } else if (!['local', 'native'].includes(extension_settings[EXTENSION_KEY].togetherCreationMode)) {
        extension_settings[EXTENSION_KEY].togetherCreationMode = 'local';
    }
    if (extension_settings[EXTENSION_KEY].activeTab === 'prompts') {
        extension_settings[EXTENSION_KEY].activeTab = 'account';
        state.settingsSubtab = 'prompts';
    } else if (!['player', 'discover', 'together', 'playlists', 'account'].includes(extension_settings[EXTENSION_KEY].activeTab)) {
        extension_settings[EXTENSION_KEY].activeTab = 'player';
    }
    if (!['playlist', 'tracks'].includes(extension_settings[EXTENSION_KEY].playerSource)) {
        extension_settings[EXTENSION_KEY].playerSource = 'playlist';
    }
    state.playerSource = extension_settings[EXTENSION_KEY].playerSource;
    if (typeof extension_settings[EXTENSION_KEY].playlistDrawerOpen !== 'boolean') {
        extension_settings[EXTENSION_KEY].playlistDrawerOpen = false;
    }
    if (typeof extension_settings[EXTENSION_KEY].continuousPlayback !== 'boolean') {
        extension_settings[EXTENSION_KEY].continuousPlayback = true;
    }
    if (!['loop', 'one', 'shuffle', 'heartbeat'].includes(extension_settings[EXTENSION_KEY].playMode)) {
        extension_settings[EXTENSION_KEY].playMode = extension_settings[EXTENSION_KEY].shufflePlayback === true ? 'shuffle' : 'loop';
    }
    delete extension_settings[EXTENSION_KEY].shufflePlayback;
    if (typeof extension_settings[EXTENSION_KEY].characterAutoSelect !== 'boolean') {
        extension_settings[EXTENSION_KEY].characterAutoSelect = false;
    }
    if (typeof extension_settings[EXTENSION_KEY].conversationTools !== 'boolean') {
        extension_settings[EXTENSION_KEY].conversationTools = false;
    }
    if (typeof extension_settings[EXTENSION_KEY].includeTogetherLyrics !== 'boolean') {
        extension_settings[EXTENSION_KEY].includeTogetherLyrics = true;
    }
    if (typeof extension_settings[EXTENSION_KEY].floatingLyrics !== 'boolean') {
        extension_settings[EXTENSION_KEY].floatingLyrics = false;
    }
    if (typeof extension_settings[EXTENSION_KEY].floatingLyricsLocked !== 'boolean') {
        extension_settings[EXTENSION_KEY].floatingLyricsLocked = false;
    }
    if (typeof extension_settings[EXTENSION_KEY].floatingLyricsSingleLine !== 'boolean') {
        extension_settings[EXTENSION_KEY].floatingLyricsSingleLine = false;
    }
    if (typeof extension_settings[EXTENSION_KEY].lyricTranslation !== 'boolean') {
        extension_settings[EXTENSION_KEY].lyricTranslation = true;
    }
    if (typeof extension_settings[EXTENSION_KEY].floatingBall !== 'boolean') {
        extension_settings[EXTENSION_KEY].floatingBall = true;
    }
    if (typeof extension_settings[EXTENSION_KEY].qrBarEntry !== 'boolean') {
        extension_settings[EXTENSION_KEY].qrBarEntry = true;
    }
    if (typeof extension_settings[EXTENSION_KEY].wandMenuEntry !== 'boolean') {
        extension_settings[EXTENSION_KEY].wandMenuEntry = true;
    }
    if (typeof extension_settings[EXTENSION_KEY].inlinePanel !== 'boolean') {
        extension_settings[EXTENSION_KEY].inlinePanel = true;
    }
    if (typeof extension_settings[EXTENSION_KEY].floatingWindowOpen !== 'boolean') {
        extension_settings[EXTENSION_KEY].floatingWindowOpen = false;
    }
    if (!['light', 'dark'].includes(extension_settings[EXTENSION_KEY].uiTheme)) {
        extension_settings[EXTENSION_KEY].uiTheme = 'light';
    }
    extension_settings[EXTENSION_KEY].uiCustomPresets = normalizeUiUserPresets(
        extension_settings[EXTENSION_KEY].uiCustomPresets,
    );
    const seedUiStyle = extension_settings[EXTENSION_KEY].uiStyle
        || (extension_settings[EXTENSION_KEY].uiTheme === 'dark'
            ? { ...DEFAULT_UI_THEME_STYLE, ...UI_THEME_STYLE_PRESETS[1].patch, preset: 'apple-dark' }
            : { ...DEFAULT_UI_THEME_STYLE });
    extension_settings[EXTENSION_KEY].uiStyle = normalizeUiThemeStyle(seedUiStyle);
    if (
        isUserUiPresetId(extension_settings[EXTENSION_KEY].uiStyle.preset)
        && !extension_settings[EXTENSION_KEY].uiCustomPresets.some(
            item => item.id === extension_settings[EXTENSION_KEY].uiStyle.preset,
        )
    ) {
        extension_settings[EXTENSION_KEY].uiStyle.preset = 'custom';
    }
    for (const posKey of ['floatingLyricsPosition', 'floatingBallPosition', 'floatingWindowPosition']) {
        const position = extension_settings[EXTENSION_KEY][posKey];
        if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
            extension_settings[EXTENSION_KEY][posKey] = null;
        }
    }
    extension_settings[EXTENSION_KEY].floatingLyricsCustomPresets = normalizeFloatingLyricsUserPresets(
        extension_settings[EXTENSION_KEY].floatingLyricsCustomPresets,
    );
    extension_settings[EXTENSION_KEY].floatingLyricsStyle = normalizeFloatingLyricsStyle(
        extension_settings[EXTENSION_KEY].floatingLyricsStyle,
    );
    if (
        isUserFloatingLyricsPresetId(extension_settings[EXTENSION_KEY].floatingLyricsStyle.preset)
        && !extension_settings[EXTENSION_KEY].floatingLyricsCustomPresets.some(
            item => item.id === extension_settings[EXTENSION_KEY].floatingLyricsStyle.preset,
        )
    ) {
        extension_settings[EXTENSION_KEY].floatingLyricsStyle.preset = 'custom';
    }
    extension_settings[EXTENSION_KEY].characterRecommendations = normalizeCharacterRecommendations(
        extension_settings[EXTENSION_KEY].characterRecommendations,
    );
    normalizePromptSettings();
}

const MAX_CHARACTER_RECOMMENDATIONS = 200;

function shouldShowFloatingBall(settings) {
    return Boolean(settings?.floatingBall !== false && settings?.floatingLyrics !== true);
}

function cleanRecField(value, maxLength = 160) {
    return String(value ?? '')
        .replace(/<!--\s*(?:START|BEGIN):?\s*THINKING\s*-->[\s\S]*?<!--\s*(?:END|STOP):?\s*THINKING\s*-->/gi, ' ')
        .replace(/<(?:thinking|think|analysis|reasoning|scratchpad|script|style)\b[^>]*>[\s\S]*?<\/(?:thinking|think|analysis|reasoning|scratchpad|script|style)>/gi, ' ')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/<\/?[a-z][^>]*>/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLength);
}

function extractPersistedRecommendationReason(value, maxLength = 160) {
    const cleaned = cleanRecField(value, maxLength)
        .replace(/^[“”"'「」]+|[“”"'「」]+$/g, '')
        .trim();
    if (!cleaned || /^(?:无|暂无|none|null)$/i.test(cleaned)) {
        return '';
    }
    if (/贴合|符合|体现|气质|人设|角色设定|这首适合/.test(cleaned)) {
        return '';
    }
    return cleaned.slice(0, maxLength);
}

function computeFloatingBarShiftPx(pillRect, barWidth, viewportWidth, margin = 14) {
    const left = Number(pillRect?.left) || 0;
    const width = Number(pillRect?.width) || 0;
    const bWidth = Math.max(0, Number(barWidth) || 0);
    const vWidth = Math.max(0, Number(viewportWidth) || 0);
    if (!bWidth || !vWidth || width <= 0) {
        return 0;
    }
    const centerX = left + width / 2;
    if (bWidth + margin * 2 >= vWidth) {
        return vWidth / 2 - centerX;
    }
    const barLeft = centerX - bWidth / 2;
    const barRight = centerX + bWidth / 2;
    if (barLeft < margin) {
        return margin - barLeft;
    }
    if (barRight > vWidth - margin) {
        return vWidth - margin - barRight;
    }
    return 0;
}

function safeRecCoverUrl(value) {
    const raw = String(value || '').trim();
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

function normalizeCharacterRecommendationRecord(raw) {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const songId = cleanRecField(raw.songId ?? raw.id, 80);
    const reason = cleanRecField(raw.reason, 160);
    if (!songId || !reason) {
        return null;
    }
    const createdAtNum = Number(raw.createdAt);
    const createdAt = Number.isFinite(createdAtNum) && createdAtNum > 0
        ? Math.floor(createdAtNum)
        : Date.now();
    const source = ['create', 'add', 'autoNext'].includes(raw.source) ? raw.source : 'create';
    return {
        recId: cleanRecField(raw.recId, 96) || `${createdAt}-${songId}-${Math.random().toString(36).slice(2, 7)}`,
        songId,
        songName: cleanRecField(raw.songName ?? raw.name, 200) || songId,
        artist: cleanRecField(raw.artist, 160),
        coverUrl: safeRecCoverUrl(raw.coverUrl),
        reason,
        characterName: cleanRecField(raw.characterName, 80) || '角色',
        source,
        playlistId: cleanRecField(raw.playlistId, 80),
        playlistName: cleanRecField(raw.playlistName, 160),
        createdAt,
    };
}

function normalizeCharacterRecommendations(list) {
    if (!Array.isArray(list)) {
        return [];
    }
    const out = [];
    for (const item of list) {
        const normalized = normalizeCharacterRecommendationRecord(item);
        if (normalized) {
            out.push(normalized);
            if (out.length >= MAX_CHARACTER_RECOMMENDATIONS) {
                break;
            }
        }
    }
    return out;
}

function mergeCharacterRecommendations(existing, incoming) {
    const base = normalizeCharacterRecommendations(existing);
    const freshBatch = normalizeCharacterRecommendations(incoming);
    if (!freshBatch.length) {
        return base;
    }
    const keyOf = item => `${item.songId}\u0000${item.characterName}\u0000${item.reason}`;
    const seenIncoming = new Set();
    const uniqueIncoming = [];
    for (const item of freshBatch) {
        const key = keyOf(item);
        if (!seenIncoming.has(key)) {
            seenIncoming.add(key);
            uniqueIncoming.push(item);
        }
    }
    const remainder = base.filter(item => !seenIncoming.has(keyOf(item)));
    return [...uniqueIncoming, ...remainder].slice(0, MAX_CHARACTER_RECOMMENDATIONS);
}

function findSongRecommendation(list, songId, activeCharName = '') {
    const targetId = String(songId || '').trim();
    if (!targetId || !Array.isArray(list) || !list.length) {
        return null;
    }
    const cleanChar = String(activeCharName || '').trim();
    if (cleanChar) {
        const exact = list.find(
            item => item && String(item.songId) === targetId && String(item.characterName) === cleanChar,
        );
        if (exact) {
            return exact;
        }
    }
    return list.find(item => item && String(item.songId) === targetId) || null;
}

function buildHeartbeatQueue(seedSong, apiSongs) {
    const out = [];
    const seen = new Set();
    const pushUnique = item => {
        if (!item || !item.id) {
            return;
        }
        const id = String(item.id).trim();
        if (!id || seen.has(id)) {
            return;
        }
        seen.add(id);
        out.push(item);
    };
    if (seedSong?.id) {
        pushUnique(seedSong);
    }
    for (const item of Array.isArray(apiSongs) ? apiSongs : []) {
        pushUnique(item);
    }
    return out;
}
// --- END_COMPANION_PURE_HELPERS ---

function privateGenerationLyricsEnabled() {
    return extension_settings[EXTENSION_KEY]?.includeTogetherLyrics !== false;
}

function stripReasoningArtifacts(value) {
    let text = String(value || '').replace(/\r\n?/g, '\n');
    text = text
        .replace(
            /<!--\s*(?:START|BEGIN):?\s*THINKING\s*-->[\s\S]*?<!--\s*(?:END|STOP):?\s*THINKING\s*-->/gi,
            '',
        )
        .replace(
            /<!--\s*(?:START|BEGIN):?\s*THINKING\s*-->[\s\S]*$/gi,
            '',
        )
        .replace(
            new RegExp(`<(${REASONING_TAG_NAMES})\\b[^>]*>[\\s\\S]*?<\\/\\1>\\s*`, 'gi'),
            '',
        )
        .replace(
            new RegExp(`<(${REASONING_TAG_NAMES})\\b[^>]*>[\\s\\S]*$`, 'gi'),
            '',
        )
        .replace(
            new RegExp(`<\\/?(?:${REASONING_TAG_NAMES})\\b[^>]*>`, 'gi'),
            '',
        );
    return text.trim();
}

function sanitizeGeneratedText(value) {
    let text = stripReasoningArtifacts(value);
    text = text
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&amp;/gi, '&')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/?[a-z][^>]*>/gi, ' ')
        .replace(/<[a-z][^>]*$/gi, ' ')
        .replace(/<!DOCTYPE[^>]*>/gi, ' ')
        .replace(/```(?:html|markdown|md)?\s*/gi, '')
        .replace(/```/g, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n');
    const lines = text.trim().split('\n');
    while (lines.length && DECORATIVE_FOOTER_PATTERN.test(lines.at(-1).trim())) {
        lines.pop();
    }
    let cleaned = lines.join('\n').trim();
    for (let index = 0; index < 3; index += 1) {
        const withoutInlineFooter = cleaned
            .replace(/\s*[✧✦⋆☆★][^\n]{1,100}[✧✦⋆☆★]\s*$/u, '')
            .trim();
        if (withoutInlineFooter === cleaned) {
            break;
        }
        cleaned = withoutInlineFooter;
    }
    return cleaned;
}

function truncateGeneratedText(value, limit, {
    sentenceOverflow = 0,
    clauseFallback = false,
} = {}) {
    const text = sanitizeGeneratedText(value);
    const maxLength = Math.max(1, Number(limit) || 1);
    if (text.length <= maxLength) {
        return text;
    }
    const hardLength = Math.min(
        text.length,
        maxLength + Math.max(0, Number(sentenceOverflow) || 0),
    );
    const head = text.slice(0, hardLength);
    const sentenceCuts = [...head.matchAll(/[。！？!?…]+[”’"'」』）】]*|[；;]/g)]
        .map(match => match.index + match[0].length);
    const overflowCut = sentenceCuts.find(cut => cut >= maxLength);
    if (overflowCut) {
        return head.slice(0, overflowCut).trim();
    }
    const lastSentenceCut = sentenceCuts.at(-1) || 0;
    if (lastSentenceCut >= Math.min(30, maxLength * 0.6)) {
        return head.slice(0, lastSentenceCut).trim();
    }
    if (clauseFallback) {
        const clauseCuts = [...head.matchAll(/[，,、：:]/g)]
            .map(match => match.index);
        const clauseCut = clauseCuts.at(-1) || 0;
        if (clauseCut >= maxLength * 0.6) {
            return `${head.slice(0, clauseCut).trim()}。`;
        }
    }
    return text.slice(0, maxLength).trim();
}

function backendBase() {
    const configured = String(extension_settings[EXTENSION_KEY]?.backendUrl || DEFAULT_BACKEND).trim();
    return (configured || DEFAULT_BACKEND).replace(/\/+$/, '');
}

function element(id) {
    return document.getElementById(id);
}

function safeCoverImageUrl(value, size = 160) {
    const raw = String(value || '').trim();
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
        if (size > 0 && !parsed.searchParams.has('param')) {
            parsed.searchParams.set('param', `${size}y${size}`);
        }
        return parsed.toString();
    } catch {
        return '';
    }
}

function renderArtworkSlot(node, coverUrl, fallbackIcon = 'fa-music') {
    if (!node) {
        return;
    }
    const safeUrl = safeCoverImageUrl(coverUrl, 300);
    node.replaceChildren();
    const fallback = () => {
        node.dataset.hasCover = 'false';
        const icon = document.createElement('i');
        icon.className = `fa-solid ${fallbackIcon}`;
        icon.setAttribute('aria-hidden', 'true');
        node.replaceChildren(icon);
    };
    if (!safeUrl) {
        fallback();
        return;
    }
    node.dataset.hasCover = 'true';
    const img = document.createElement('img');
    img.className = 'nmcnative-cover-img';
    img.src = safeUrl;
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', fallback, { once: true });
    node.append(img);
}

function createTrackNumberSlot(index) {
    const number = document.createElement('span');
    number.className = 'nmcnative-track-number';
    const idx = document.createElement('span');
    idx.className = 'nmcnative-track-idx';
    idx.textContent = String(index + 1);
    const playIcon = document.createElement('i');
    playIcon.className = 'fa-solid fa-play nmcnative-track-play';
    playIcon.setAttribute('aria-hidden', 'true');
    const eq = document.createElement('span');
    eq.className = 'nmcnative-eq';
    eq.setAttribute('aria-hidden', 'true');
    eq.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
    number.append(idx, playIcon, eq);
    return number;
}

function pluginRoots() {
    return [
        element('netease-music-companion-native'),
        element('nmcnativeFloatingWindow'),
        element('nmcnativeFloatingBall'),
    ].filter(Boolean);
}

function syncThemeNodes(selected) {
    const isDark = selected === 'dark';
    for (const node of [
        ...pluginRoots(),
        element('nmcnativeFloatingLyricsPanel'),
        element('nmcnativeLogWindow'),
        element('nmcnativeJsonRetryDialog'),
    ].filter(Boolean)) {
        node.dataset.nmcTheme = selected;
    }
    const toggle = element('nmcnativeThemeToggle');
    if (toggle) {
        const label = isDark ? '切换到日间模式' : '切换到黑夜模式';
        toggle.setAttribute('aria-pressed', String(isDark));
        toggle.setAttribute('aria-label', label);
        toggle.title = label;
        toggle.innerHTML = `<i class="fa-solid ${isDark ? 'fa-sun' : 'fa-moon'}" aria-hidden="true"></i>`;
    }
}

function applyUiTheme(theme, { persist = true } = {}) {
    const selected = theme === 'dark' ? 'dark' : 'light';
    if (persist && extension_settings[EXTENSION_KEY]) {
        const presetId = selected === 'dark' ? 'apple-dark' : 'apple-light';
        const targetPreset = UI_THEME_STYLE_PRESETS.find(item => item.id === presetId) || UI_THEME_STYLE_PRESETS[0];
        extension_settings[EXTENSION_KEY].uiStyle = normalizeUiThemeStyle({
            ...currentUiThemeStyle(),
            ...targetPreset.patch,
            preset: targetPreset.id,
        });
        extension_settings[EXTENSION_KEY].uiTheme = selected;
        saveSettingsDebounced();
    }
    applyUiThemeStyle({ persist: false });
}

function activateTab(tab, { persist = true, userInitiated = false } = {}) {
    if (tab === 'prompts') {
        activateSettingsSubtab('prompts');
        tab = 'account';
    }
    const selected = ['player', 'discover', 'together', 'playlists', 'account'].includes(tab)
        ? tab
        : 'player';
    document.querySelectorAll('[data-nmcnative-tab]').forEach(button => {
        const active = button.dataset.nmcnativeTab === selected;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-nmcnative-panel]').forEach(panel => {
        panel.dataset.active = String(panel.dataset.nmcnativePanel === selected);
    });
    const viewport = document.querySelector('#nmcnativeAppCore .nmcnative-viewport');
    if (viewport && userInitiated) {
        viewport.scrollTop = 0;
    }
    if (persist && extension_settings[EXTENSION_KEY]) {
        extension_settings[EXTENSION_KEY].activeTab = selected;
        saveSettingsDebounced();
    }
    if (selected === 'discover') {
        ensureDiscoverLoaded();
        renderDailyHeroCard();
    }
    if (selected === 'together') {
        if (state.operationMessageFromTogether || isMobileClient()) {
            clearOperationMessage();
        }
        renderTogetherVisibility({ logIssue: userInitiated });
        if (canRunTogetherRequests()) {
            startMessagePolling();
            if (currentTogetherMode() === 'native') {
                void refreshNativeServiceState().then(() => {
                    renderTogetherVisibility({ logIssue: userInitiated });
                });
            }
            if (state.inTogetherRoom) {
                startTogetherPolling();
            } else {
                stopTogetherPolling();
            }
        } else {
            stopMessagePolling();
            stopTogetherPolling();
        }
    } else {
        if (state.operationMessageFromTogether) {
            clearOperationMessage();
        }
        stopMessagePolling();
        stopTogetherPolling();
    }
}

function activatePlayerSource(source, { persist = true } = {}) {
    const selected = ['playlist', 'tracks'].includes(source) ? source : 'playlist';
    state.playerSource = selected;
    state.playerSelectionSource = 'playlist';
    document.querySelectorAll('[data-nmcnative-player-source]').forEach(button => {
        const active = button.dataset.nmcnativePlayerSource === selected;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-nmcnative-player-source-panel]').forEach(panel => {
        panel.dataset.active = String(panel.dataset.nmcnativePlayerSourcePanel === selected);
    });
    if (persist && extension_settings[EXTENSION_KEY]) {
        extension_settings[EXTENSION_KEY].playerSource = selected;
        saveSettingsDebounced();
    }
    renderTrackActions();
}

function isPlaylistDrawerOpen() {
    return extension_settings[EXTENSION_KEY]?.playlistDrawerOpen === true;
}

function updatePlaylistDrawerToggleMeta() {
    const toggle = element('nmcnativePlaylistDrawerToggle');
    if (!toggle) {
        return;
    }
    const open = isPlaylistDrawerOpen();
    const activePlaylist = findPlayerPlaylist(element('nmcnativePlayerPlaylist')?.value || '');
    toggle.setAttribute('aria-expanded', String(open));
    const suffix = activePlaylist?.name ? `（当前：${activePlaylist.name}）` : '';
    toggle.title = `${open ? '收起歌单栏' : '展开歌单栏'}${suffix}`;
}

function setPlaylistDrawerOpen(open, { source = null, persist = true } = {}) {
    const nextOpen = Boolean(open);
    if (extension_settings[EXTENSION_KEY]) {
        extension_settings[EXTENSION_KEY].playlistDrawerOpen = nextOpen;
        if (persist) {
            saveSettingsDebounced();
        }
    }
    const drawer = element('nmcnativePlaylistDrawer');
    if (drawer) {
        drawer.hidden = !nextOpen;
    }
    if (nextOpen && source) {
        activatePlayerSource(source, { persist });
    }
    updatePlaylistDrawerToggleMeta();
    if (nextOpen && state.loggedIn && state.playerPlaylists.length === 0 && !state.busy) {
        void withBusy('正在读取歌单...', refreshPlayerPlaylists);
    }
}

function togglePlaylistDrawer() {
    if (isPlaylistDrawerOpen()) {
        setPlaylistDrawerOpen(false);
    } else {
        setPlaylistDrawerOpen(true, { source: 'playlist' });
    }
}

function setText(id, text) {
    const node = element(id);
    if (node) {
        node.textContent = String(text ?? '');
    }
}

function clearOperationMessage() {
    state.operationMessageFromTogether = false;
    const node = element('nmcnativeOperationStatus');
    if (node) {
        node.replaceChildren();
        node.className = 'nmcnative-message';
        node.textContent = '';
    }
}

function setMessage(text, kind = 'info', { log = true, source = '操作', fromTogether = false } = {}) {
    const node = element('nmcnativeOperationStatus');
    state.operationMessageFromTogether = Boolean(fromTogether && text);
    if (log && (kind === 'error' || kind === 'warning')) {
        logEvent(kind, source, text);
    }
    if (!node) {
        return;
    }
    node.replaceChildren();
    node.className = `nmcnative-message nmcnative-message-${kind}`;
    node.textContent = text || '';
}

/* ---------- 运行日志 ---------- */

const PLUGIN_LOG_LIMIT = 300;
const LOG_LEVEL_LABELS = { error: '错误', warning: '警告', success: '成功', info: '信息' };
const pluginLogEntries = [];
let pluginLogSeq = 0;
let pluginLogUnread = 0;
let backendLogCursor = 0;
let logWindowFilter = 'all';

function isTogetherLogText(text, source = '') {
    return source === '一起听' || /\/together\b|一起听/.test(String(text || ''));
}

function logEvent(level, source, message, detail = '') {
    const text = String(message ?? '').trim();
    if (!text) {
        return;
    }
    if (isMobileClient() && isTogetherLogText(text, source)) {
        return;
    }
    const normalizedLevel = LOG_LEVEL_LABELS[level] ? level : 'info';
    const now = Date.now();
    const last = pluginLogEntries.at(-1);
    if (
        last
        && last.level === normalizedLevel
        && last.source === source
        && last.message === text
        && !detail
        && now - last.time < 5000
    ) {
        last.count += 1;
        last.time = now;
    } else {
        pluginLogSeq += 1;
        pluginLogEntries.push({
            id: pluginLogSeq,
            time: now,
            level: normalizedLevel,
            source: String(source || '插件'),
            message: text,
            detail: String(detail ?? '').slice(0, 8000),
            count: 1,
        });
        if (pluginLogEntries.length > PLUGIN_LOG_LIMIT) {
            pluginLogEntries.splice(0, pluginLogEntries.length - PLUGIN_LOG_LIMIT);
        }
    }
    const logWindow = element('nmcnativeLogWindow');
    if (logWindow && !logWindow.hidden) {
        renderLogWindow();
    } else if (normalizedLevel === 'error' || normalizedLevel === 'warning') {
        pluginLogUnread += 1;
    }
    updateLogBadges();
}

function updateLogBadges() {
    for (const badge of document.querySelectorAll('[data-nmcnative-log-badge]')) {
        badge.textContent = pluginLogUnread > 99 ? '99+' : String(pluginLogUnread);
        badge.hidden = pluginLogUnread === 0;
    }
}

function formatLogTime(time) {
    const date = new Date(time);
    const pad = value => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function pullBackendLogs() {
    try {
        const result = await api(`/logs?since=${backendLogCursor}`, { timeoutMs: 8000 });
        const latestId = Number(result?.latestId) || 0;
        if (latestId < backendLogCursor) {
            backendLogCursor = 0;
        }
        for (const entry of Array.isArray(result?.logs) ? result.logs : []) {
            backendLogCursor = Math.max(backendLogCursor, Number(entry.id) || 0);
            const entryMessage = String(entry.message || '');
            if (isMobileClient() && isTogetherLogText(entryMessage)) {
                continue;
            }
            pluginLogSeq += 1;
            pluginLogEntries.push({
                id: pluginLogSeq,
                time: Number(entry.time) || Date.now(),
                level: LOG_LEVEL_LABELS[entry.level] ? entry.level : 'info',
                source: '后端',
                message: entryMessage,
                detail: '',
                count: 1,
            });
        }
        backendLogCursor = Math.max(backendLogCursor, latestId);
        pluginLogEntries.sort((a, b) => a.time - b.time || a.id - b.id);
        if (pluginLogEntries.length > PLUGIN_LOG_LIMIT) {
            pluginLogEntries.splice(0, pluginLogEntries.length - PLUGIN_LOG_LIMIT);
        }
    } catch (error) {
        logEvent('warning', '日志', `读取后端日志失败：${error?.message || error}`);
    }
}

function ensureLogWindow() {
    let overlay = element('nmcnativeLogWindow');
    if (overlay) {
        return overlay;
    }
    overlay = document.createElement('div');
    overlay.id = 'nmcnativeLogWindow';
    overlay.className = 'nmcnative-log-overlay';
    overlay.hidden = true;
    overlay.dataset.nmcTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    overlay.innerHTML = `
        <div class="nmcnative-log-panel" role="dialog" aria-modal="true" aria-labelledby="nmcnativeLogTitle">
            <div class="nmcnative-log-head">
                <div class="nmcnative-log-title-wrap">
                    <strong id="nmcnativeLogTitle">运行日志</strong>
                    <span class="nmcnative-log-sub">出错时把这里复制给作者，能更快找到原因</span>
                </div>
                <button type="button" class="nmcnative-log-icon" data-log-action="close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
            </div>
            <div class="nmcnative-log-tools">
                <div class="nmcnative-log-filters" role="tablist">
                    <button type="button" data-log-filter="all">全部</button>
                    <button type="button" data-log-filter="problem">只看错误/警告</button>
                </div>
                <div class="nmcnative-log-actions">
                    <button type="button" data-log-action="refresh"><i class="fa-solid fa-rotate" aria-hidden="true"></i>刷新</button>
                    <button type="button" data-log-action="copy"><i class="fa-regular fa-copy" aria-hidden="true"></i>复制</button>
                    <button type="button" data-log-action="clear"><i class="fa-regular fa-trash-can" aria-hidden="true"></i>清空</button>
                </div>
            </div>
            <div class="nmcnative-log-list" id="nmcnativeLogList"></div>
        </div>
    `;
    document.body.append(overlay);
    overlay.addEventListener('click', async event => {
        if (event.target === overlay) {
            closeLogWindow();
            return;
        }
        const filter = event.target.closest('[data-log-filter]')?.dataset.logFilter;
        if (filter) {
            logWindowFilter = filter;
            renderLogWindow();
            return;
        }
        const action = event.target.closest('[data-log-action]')?.dataset.logAction;
        if (action === 'close') {
            closeLogWindow();
        } else if (action === 'refresh') {
            await pullBackendLogs();
            renderLogWindow();
        } else if (action === 'copy') {
            await copyLogsToClipboard();
        } else if (action === 'clear') {
            pluginLogEntries.length = 0;
            pluginLogUnread = 0;
            state.lastLoggedTogetherIssueKey = '';
            updateLogBadges();
            await api('/logs/clear', { method: 'POST', body: {}, timeoutMs: 8000 }).catch(() => {});
            renderLogWindow();
        }
    });
    overlay.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            closeLogWindow();
        }
    });
    return overlay;
}

function renderLogWindow() {
    const list = element('nmcnativeLogList');
    const overlay = element('nmcnativeLogWindow');
    if (!list || !overlay) {
        return;
    }
    for (const button of overlay.querySelectorAll('[data-log-filter]')) {
        button.setAttribute('aria-pressed', String(button.dataset.logFilter === logWindowFilter));
    }
    const entries = pluginLogEntries
        .filter(entry => logWindowFilter === 'all' || entry.level === 'error' || entry.level === 'warning')
        .slice()
        .reverse();
    list.replaceChildren();
    if (!entries.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-log-empty';
        empty.textContent = logWindowFilter === 'all' ? '暂时没有日志。' : '没有错误或警告，一切正常。';
        list.append(empty);
        return;
    }
    for (const entry of entries) {
        const row = document.createElement('div');
        row.className = 'nmcnative-log-row';
        row.dataset.level = entry.level;

        const meta = document.createElement('div');
        meta.className = 'nmcnative-log-meta';
        const level = document.createElement('span');
        level.className = 'nmcnative-log-level';
        level.textContent = LOG_LEVEL_LABELS[entry.level];
        const source = document.createElement('span');
        source.className = 'nmcnative-log-source';
        source.textContent = entry.source;
        const time = document.createElement('span');
        time.className = 'nmcnative-log-time';
        time.textContent = `${formatLogTime(entry.time)}${entry.count > 1 ? ` ×${entry.count}` : ''}`;
        meta.append(level, source, time);

        const message = document.createElement('div');
        message.className = 'nmcnative-log-message';
        message.textContent = entry.message;
        row.append(meta, message);

        if (entry.detail) {
            const details = document.createElement('details');
            details.className = 'nmcnative-log-detail';
            const summary = document.createElement('summary');
            summary.textContent = 'AI 原始回复';
            const pre = document.createElement('pre');
            pre.textContent = entry.detail;
            details.append(summary, pre);
            row.append(details);
        }
        list.append(row);
    }
}

async function openLogWindow() {
    const overlay = ensureLogWindow();
    overlay.dataset.nmcTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    overlay.hidden = false;
    pluginLogUnread = 0;
    updateLogBadges();
    renderLogWindow();
    overlay.querySelector('[data-log-action="close"]')?.focus();
    await pullBackendLogs();
    renderLogWindow();
}

function closeLogWindow() {
    const overlay = element('nmcnativeLogWindow');
    if (overlay) {
        overlay.hidden = true;
    }
}

async function copyLogsToClipboard() {
    const text = pluginLogEntries.map(entry => {
        const head = `[${new Date(entry.time).toLocaleString()}] [${LOG_LEVEL_LABELS[entry.level]}] [${entry.source}]${entry.count > 1 ? ` ×${entry.count}` : ''} ${entry.message}`;
        return entry.detail ? `${head}\n  AI 原始回复：${entry.detail.replace(/\n/g, '\n  ')}` : head;
    }).join('\n');
    try {
        await navigator.clipboard.writeText(text || '（没有日志）');
        globalThis.toastr?.success?.('日志已复制到剪贴板');
    } catch {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.append(area);
        area.select();
        document.execCommand('copy');
        area.remove();
        globalThis.toastr?.success?.('日志已复制到剪贴板');
    }
}

// Ask the user whether to retry after an unusable (non-JSON) AI reply.
function askJsonRetry({ label, reason, rawReply, attempt }) {
    element('nmcnativeJsonRetryDialog')?.remove();
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.id = 'nmcnativeJsonRetryDialog';
        overlay.className = 'nmcnative-log-overlay nmcnative-retry-overlay';
        overlay.dataset.nmcTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
        overlay.innerHTML = `
            <div class="nmcnative-log-panel nmcnative-retry-panel" role="alertdialog" aria-modal="true" aria-labelledby="nmcnativeRetryTitle">
                <div class="nmcnative-retry-icon" aria-hidden="true"><i class="fa-solid fa-triangle-exclamation"></i></div>
                <strong id="nmcnativeRetryTitle" class="nmcnative-retry-title"></strong>
                <p class="nmcnative-retry-reason"></p>
                <details class="nmcnative-log-detail">
                    <summary>查看 AI 原始回复</summary>
                    <pre></pre>
                </details>
                <p class="nmcnative-retry-hint">重试会让 AI 重新生成一次（会额外消耗一次调用），并提醒它只输出 JSON。</p>
                <div class="nmcnative-retry-actions">
                    <button type="button" data-retry-action="logs" class="nmcnative-retry-ghost">查看日志</button>
                    <span class="nmcnative-retry-spacer"></span>
                    <button type="button" data-retry-action="cancel" class="nmcnative-retry-secondary">不用了</button>
                    <button type="button" data-retry-action="retry" class="nmcnative-retry-primary">重试</button>
                </div>
            </div>
        `;
        overlay.querySelector('.nmcnative-retry-title').textContent = `「${label}」失败了${attempt > 1 ? `（已试 ${attempt} 次）` : ''}`;
        overlay.querySelector('.nmcnative-retry-reason').textContent = reason;
        overlay.querySelector('pre').textContent = String(rawReply || '（空）').slice(0, 4000);
        document.body.append(overlay);

        const finish = value => {
            overlay.remove();
            document.removeEventListener('keydown', onKey, true);
            resolve(value);
        };
        const onKey = event => {
            if (event.key === 'Escape') {
                event.stopPropagation();
                finish(false);
            }
        };
        document.addEventListener('keydown', onKey, true);
        overlay.addEventListener('click', event => {
            const action = event.target.closest('[data-retry-action]')?.dataset.retryAction;
            if (action === 'retry') {
                finish(true);
            } else if (action === 'cancel') {
                finish(false);
            } else if (action === 'logs') {
                void openLogWindow();
            }
        });
        overlay.querySelector('[data-retry-action="retry"]')?.focus();
    });
}

function setConnectionState(text, kind = 'info') {
    const node = element('nmcnativeConnectionState');
    if (!node) {
        return;
    }
    node.textContent = text || '';
    node.dataset.kind = kind;
}

const API_DEFAULT_TIMEOUT_MS = 150_000;
const API_POLL_TIMEOUT_MS = 15_000;
const LYRIC_CACHE_LIMIT = 80;

function rememberLyrics(songId, lyrics) {
    state.lyricCache.delete(songId);
    state.lyricCache.set(songId, lyrics);
    while (state.lyricCache.size > LYRIC_CACHE_LIMIT) {
        state.lyricCache.delete(state.lyricCache.keys().next().value);
    }
}

function currentTogetherMode() {
    const selected = element('nmcnativeTogetherMode')?.value
        || extension_settings[EXTENSION_KEY]?.togetherCreationMode
        || 'local';
    return selected === 'native' ? 'native' : 'local';
}

function shouldAttachTabAccountHeader(path) {
    return !/^\/(?:switch-account|add-account|remove-account|rename-account|secondary-ai\/)/.test(String(path || ''));
}

async function api(path, { method = 'GET', body, timeoutMs = API_DEFAULT_TIMEOUT_MS, accountId = undefined } = {}) {
    const mobileClient = isMobileClient();
    if (mobileClient && String(path || '').startsWith('/together/')) {
        const unsupported = new Error('当前设备不支持：手机端不支持「一起听」板块，请在电脑端打开酒馆使用。');
        unsupported.skipPluginLog = true;
        throw unsupported;
    }
    const headers = { ...getRequestHeaders() };
    headers['X-NMCNative-Client-Device'] = mobileClient ? 'mobile' : 'desktop';
    const effectiveAccountId = accountId !== undefined
        ? String(accountId || '').trim()
        : String(state.activeAccountId || '').trim();
    if (effectiveAccountId && shouldAttachTabAccountHeader(path)) {
        headers['X-NMCNative-Account'] = effectiveAccountId;
        if (effectiveAccountId === String(state.activeAccountId || '') && state.activeAccountUid) {
            headers['X-NMCNative-Account-Uid'] = String(state.activeAccountUid);
        }
    }
    if (String(path || '').startsWith('/together/')) {
        headers['X-NMCNative-Together-Mode'] = currentTogetherMode();
    }
    let response;
    try {
        response = await fetch(`${backendBase()}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
                ? AbortSignal.timeout(timeoutMs)
                : undefined,
        });
    } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
            throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒），请检查后端插件是否正常运行`);
        }
        throw new Error(`无法连接后端插件：${error?.message || error}`);
    }
    let payload;
    try {
        payload = await response.json();
    } catch {
        throw new Error(`后端返回了无法解析的响应 (${response.status})`);
    }
    if (!response.ok) {
        throw new Error(payload?.error || `请求失败 (${response.status})`);
    }
    return payload;
}

function assertSameAccount(expectedEpoch, expectedAccountId = '', expectedAccountUid = '') {
    if (
        state.accountEpoch !== expectedEpoch
        || (expectedAccountId && String(state.activeAccountId) !== String(expectedAccountId))
        || (
            expectedAccountUid
            && state.activeAccountUid
            && String(state.activeAccountUid) !== String(expectedAccountUid)
        )
    ) {
        throw new Error('操作期间活动账号已切换或重新扫码，已取消后续写入以避免串号');
    }
}

function setBusy(isBusy, label = '处理中...') {
    state.busy = isBusy;
    const floatingNext = document.querySelector('#nmcnativeFloatingLyricsPanel [data-float-action="next"]');
    if (floatingNext) {
        floatingNext.disabled = isBusy;
    }
    const roots = [element('netease-music-companion-native'), element('nmcnativeFloatingWindow')].filter(Boolean);
    if (!roots.length) {
        return;
    }
    const exemptIds = new Set([
        'nmcnativeCloseQr',
        'nmcnativeThemeToggle',
        'nmcnativeCloseFloatingBtn',
        'nmcnativeOpenFloatingBtn',
        'nmcnativeDockBackBtn',
        'nmcnativePlaylistDrawerToggle',
        'nmcnativeClosePlaylistDrawer',
        'nmcnativePlayerToggle',
        'nmcnativePlayerPrevious',
        'nmcnativePlayerNext',
        'nmcnativePlayMode',
        'nmcnativePlayerLike',
        'nmcnativeLyricModeToggle',
        'nmcnativeFloatingLyricsLock',
        'nmcnativeFlResetPos',
        'nmcnativeOptFloatingBall',
        'nmcnativeOptQrEntry',
        'nmcnativeOptWandEntry',
        'nmcnativeOptInlinePanel',
    ]);
    for (const root of roots) {
        root.classList.toggle('nmcnative-busy', isBusy);
        root.querySelectorAll('button, select, textarea, input:not(#nmcnativePlayerSeek)').forEach(control => {
            if (exemptIds.has(control.id)) {
                return;
            }
            control.disabled = isBusy;
        });
    }
    if (isBusy) {
        setConnectionState(label, 'loading');
    } else {
        renderAccounts();
        renderPromptGroupOptions();
        renderTogetherVisibility();
        updatePlaylistControls();
        updateMessageReplyAvailability();
        renderPlayerProgress();
        renderFloatingLyricsStyleControls();
        renderUiThemeStyleControls();
    }
}

async function withBusy(label, task) {
    if (state.busyCount > 0) {
        setMessage('当前有任务正在执行，请稍候再试。', 'info');
        return undefined;
    }
    state.busyCount += 1;
    setBusy(true, label);
    try {
        return await task();
    } catch (error) {
        setMessage(error?.message || String(error), 'error', {
            log: !error?.skipPluginLog,
        });
        return undefined;
    } finally {
        state.busyCount = Math.max(0, state.busyCount - 1);
        if (state.busyCount === 0) {
            setBusy(false);
        }
    }
}

function option(value, text) {
    const item = document.createElement('option');
    item.value = value;
    item.textContent = text;
    return item;
}

function accountName(accountId) {
    const account = state.accounts.find(item => item.id === accountId);
    return account?.label || accountId || '未选择账号';
}

function renderAccounts() {
    const select = element('nmcnativeAccountSelect');
    if (!select) {
        return;
    }
    const desired = state.activeAccountId || select.value;
    select.replaceChildren();
    for (const account of state.accounts) {
        const nickname = account.nickname ? `（${account.nickname}）` : '';
        select.append(option(account.id, `${account.label}${nickname}`));
    }
    const fallback = state.accounts.some(item => item.id === desired)
        ? desired
        : (state.accounts[0]?.id || '');
    if (fallback) {
        select.value = fallback;
    }

    const deleteButton = element('nmcnativeDeleteAccount');
    if (deleteButton) {
        const chosen = select.value;
        deleteButton.disabled = state.busy || !chosen || state.accounts.length <= 1;
    }
}

function renderLoginStatus(status = {}) {
    const account = state.accounts.find(item => item.id === state.activeAccountId);
    const displayName = account?.nickname || status.nickname || account?.label || status.charName || '默认账号';
    const loginText = status.loggedIn ? '已登录' : '未登录（请扫码）';
    setText(
        'nmcnativeLoginState',
        `当前账号：${account?.label || status.charName || '默认'} · ${account?.nickname || status.nickname || '未获取昵称'} · ${loginText}`,
    );
    const onlineText = status.loggedIn ? displayName : '未登录';
    for (const dotId of ['nmcnativeStatusDot', 'nmcnativeStStatusDot']) {
        const dot = element(dotId);
        if (dot) {
            dot.dataset.online = status.loggedIn ? 'true' : 'false';
        }
    }
    for (const statusId of ['nmcnativeHeaderStatus', 'nmcnativeStStatusText']) {
        const node = element(statusId);
        if (node) {
            node.textContent = onlineText;
            node.dataset.online = status.loggedIn ? 'true' : 'false';
        }
    }
    const onboarding = element('nmcnativeOnboardingCard');
    if (onboarding) {
        onboarding.hidden = Boolean(status.loggedIn);
    }
}

function renderCurrentPlaylist(playlist) {
    state.currentPlaylist = playlist?.id ? { id: String(playlist.id), name: String(playlist.name || '') } : null;
    setText(
        'nmcnativeCurrentPlaylist',
        state.currentPlaylist
            ? (state.currentPlaylist.name || '未命名歌单')
            : '未选歌单',
    );
    updatePlaylistControls();
}

function renderTargetPlaylistStatus(message) {
    const statusNode = element('nmcnativeTargetPlaylistStatus');
    if (statusNode) {
        statusNode.dataset.selected = state.currentPlaylist?.id ? 'true' : 'false';
    }
    setText(
        'nmcnativeTargetPlaylistStatus',
        message || (state.currentPlaylist
            ? (state.currentPlaylist.name || '未命名歌单')
            : '未选择'),
    );
}

function updatePlaylistControls() {
    const canUsePlaylists = state.loggedIn && !state.busy;
    const select = element('nmcnativeTargetPlaylist');
    const search = element('nmcnativeTargetPlaylistSearch');
    const addButton = element('nmcnativeAddToCurrent');
    if (select) {
        select.disabled = !canUsePlaylists;
    }
    if (search) {
        search.disabled = !canUsePlaylists;
    }
    if (addButton) {
        addButton.disabled = !canUsePlaylists || !state.currentPlaylist?.id;
    }
}

async function refreshCurrentPlaylist() {
    try {
        renderCurrentPlaylist(await api('/current-playlist'));
    } catch (error) {
        renderCurrentPlaylist(null);
        throw error;
    }
}

function playlistMatches(playlist, query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) {
        return true;
    }
    return [playlist.name, playlist.creator]
        .some(value => String(value || '').toLowerCase().includes(needle));
}

function updatePlaylistChoiceSelection(listId, selectedId) {
    element(listId)?.querySelectorAll('.nmcnative-playlist-choice').forEach(row => {
        const selected = String(row.dataset.playlistId || '') === String(selectedId || '');
        row.classList.toggle('selected', selected);
        row.setAttribute('aria-selected', String(selected));
    });
}

function renderPlaylistChoices({
    listId,
    selectId,
    playlists,
    query = '',
    onSelect,
    onPeekTracks = null,
}) {
    const list = element(listId);
    const select = element(selectId);
    if (!list || !select) {
        return;
    }
    const filtered = playlists.filter(playlist => playlistMatches(playlist, query));
    list.replaceChildren();
    if (!playlists.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = state.loggedIn ? '没有读取到歌单' : '登录后显示歌单';
        list.append(empty);
        return;
    }
    if (!filtered.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = '没有匹配的歌单';
        list.append(empty);
        return;
    }
    const audio = element('nmcnativePlayerAudio');
    const audioPlaying = Boolean(audio?.src && !audio.paused);
    filtered.forEach(playlist => {
        const isSelected = String(playlist.id) === String(select.value || '');
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'nmcnative-playlist-choice';
        row.dataset.playlistId = String(playlist.id);
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(isSelected));
        if (isSelected) {
            row.classList.add('selected');
        }

        const mark = document.createElement('span');
        mark.className = 'nmcnative-playlist-mark';
        mark.classList.toggle('is-liked', Boolean(playlist.isLiked));
        mark.classList.toggle('is-daily', Boolean(playlist.isDaily));
        if (playlist.isDaily) {
            const day = document.createElement('span');
            day.className = 'nmcnative-daily-day';
            day.textContent = String(new Date().getDate());
            mark.append(day);
        } else if (playlist.isLiked) {
            const heart = document.createElement('i');
            heart.className = 'fa-solid fa-heart';
            heart.setAttribute('aria-hidden', 'true');
            mark.append(heart);
        } else {
            renderArtworkSlot(mark, playlist.coverUrl, 'fa-compact-disc');
        }

        const body = document.createElement('span');
        body.className = 'nmcnative-playlist-body';
        const name = document.createElement('span');
        name.className = 'nmcnative-playlist-name';
        name.textContent = playlist.name || '未命名歌单';
        const meta = document.createElement('span');
        meta.className = 'nmcnative-playlist-meta';
        const isActiveLoaded = onPeekTracks
            && isSelected
            && String(state.loadedPlaylistTracksId) === String(playlist.id);
        const statusSuffix = isActiveLoaded
            ? (audioPlaying && state.playerSelectionSource === 'playlist' ? ' · 正在播放' : ' · 当前歌单')
            : '';
        meta.textContent = playlist.metaText
            ? `${playlist.metaText}${statusSuffix}`
            : `${Number(playlist.trackCount) || 0} 首${statusSuffix}`;
        body.append(name, meta);
        row.append(mark, body);

        if (onPeekTracks) {
            const peek = document.createElement('span');
            peek.className = 'nmcnative-playlist-peek';
            peek.dataset.playlistAction = 'tracks';
            peek.title = '查看歌单内曲目';
            const peekLabel = document.createElement('span');
            peekLabel.textContent = '曲目';
            const peekIcon = document.createElement('i');
            peekIcon.className = 'fa-solid fa-angle-right';
            peekIcon.setAttribute('aria-hidden', 'true');
            peek.append(peekLabel, peekIcon);
            row.append(peek);
        }

        row.addEventListener('click', event => {
            const targetPlaylistId = String(playlist.id);
            if (![...select.options].some(item => item.value === targetPlaylistId)) {
                select.append(option(targetPlaylistId, playlist.name || targetPlaylistId));
            }
            select.value = targetPlaylistId;
            updatePlaylistChoiceSelection(listId, select.value);
            if (onPeekTracks && event.target.closest?.('[data-playlist-action="tracks"]')) {
                onPeekTracks(playlist);
                return;
            }
            onSelect?.(playlist);
        });
        list.append(row);
    });
}

function setPlaylistSummary(id, text) {
    setText(id, text);
}

const DAILY_PLAYLIST_ID = 'daily';

function dailyPlaylistEntry() {
    const loaded = String(state.loadedPlaylistTracksId) === DAILY_PLAYLIST_ID;
    return {
        id: DAILY_PLAYLIST_ID,
        name: '每日推荐',
        isDaily: true,
        trackCount: loaded ? state.playerPlaylistTracks.length : 0,
        metaText: loaded && state.playerPlaylistTracks.length
            ? `${state.playerPlaylistTracks.length} 首 · 每天 6 点更新`
            : '按你的口味每天更新',
    };
}

function findPlayerPlaylist(playlistId) {
    const id = String(playlistId || '');
    if (id === DAILY_PLAYLIST_ID) {
        return dailyPlaylistEntry();
    }
    return state.playerPlaylists.find(item => String(item.id) === id)
        || state.playlists.find(item => String(item.id) === id)
        || state.discoverCache.get(id)
        || null;
}

function renderPlayerPlaylistChoices() {
    renderPlaylistChoices({
        listId: 'nmcnativePlayerPlaylistList',
        selectId: 'nmcnativePlayerPlaylist',
        playlists: state.playerPlaylists,
        query: element('nmcnativePlayerPlaylistSearch')?.value || '',
        onSelect: playlist => {
            state.playerSelectionSource = 'playlist';
            state.tracksOrigin = 'playlist';
            state.playerPlaylistTracks = [];
            renderPlayerPlaylistTrackChoices('正在读取歌曲...');
            setPlaylistSummary(
                'nmcnativePlayerPlaylistSummary',
                `${playlist.name || '未命名歌单'} · ${Number(playlist.trackCount) || 0} 首`,
            );
            void withBusy(
                `正在播放歌单「${playlist.name || '未命名歌单'}」...`,
                () => loadPlayerPlaylistTracks({ autoplay: true, playlistId: playlist.id }),
            );
        },
        onPeekTracks: playlist => {
            state.playerSelectionSource = 'playlist';
            state.tracksOrigin = 'playlist';
            activatePlayerSource('tracks');
            if (
                String(state.loadedPlaylistTracksId) === String(playlist.id)
                && state.playerPlaylistTracks.length > 0
            ) {
                renderPlayerPlaylistTrackChoices();
                return;
            }
            state.playerPlaylistTracks = [];
            renderPlayerPlaylistTrackChoices('正在读取歌曲...');
            void withBusy('正在读取歌单曲目...', () => loadPlayerPlaylistTracks({ autoplay: false, playlistId: playlist.id }));
        },
    });
    const searchWrap = element('nmcnativePlayerPlaylistSearchField');
    if (searchWrap) {
        searchWrap.hidden = state.playerPlaylists.length <= 5 && !element('nmcnativePlayerPlaylistSearch')?.value;
    }
    setPlaylistSummary(
        'nmcnativePlayerPlaylistSummary',
        state.playerPlaylists.length
            ? `${state.playerPlaylists.length} 个歌单`
            : state.loggedIn ? '暂无歌单' : '未登录',
    );
    updatePlaylistDrawerToggleMeta();
}

function renderTargetPlaylistChoices() {
    const select = element('nmcnativeTargetPlaylist');
    const searchWrap = element('nmcnativeTargetPlaylistSearchField');
    if (searchWrap) {
        searchWrap.hidden = state.playlists.length <= 5 && !element('nmcnativeTargetPlaylistSearch')?.value;
    }
    renderPlaylistChoices({
        listId: 'nmcnativeTargetPlaylistList',
        selectId: 'nmcnativeTargetPlaylist',
        playlists: state.playlists,
        query: element('nmcnativeTargetPlaylistSearch')?.value || '',
        onSelect: playlist => {
            const previousPlaylistId = String(state.currentPlaylist?.id || '');
            renderTargetPlaylistStatus(`正在切换：${playlist.name || '未命名歌单'}...`);
            void withBusy('正在切换目标歌单...', async () => {
                const playlistId = String(playlist.id || '').trim();
                const name = String(playlist.name || '未命名歌单').trim();
                if (!playlistId) {
                    throw new Error('歌单 ID 无效');
                }
                if (String(state.currentPlaylist?.id || '') !== playlistId) {
                    await api('/set-current-playlist', {
                        method: 'POST',
                        body: { playlist_id: playlistId, name },
                    });
                    state.currentPlaylist = { id: playlistId, name };
                }
                renderCurrentPlaylist(state.currentPlaylist);
                if (select) {
                    select.value = playlistId;
                }
                updatePlaylistChoiceSelection('nmcnativeTargetPlaylistList', playlistId);
                renderTargetPlaylistStatus();
                setConnectionState(`当前目标：${name}`, 'success');
                setMessage(`当前目标已切换为「${name}」。`, 'success');
                return { playlistId };
            }).then(result => {
                if (result) {
                    return;
                }
                select.value = previousPlaylistId;
                updatePlaylistChoiceSelection('nmcnativeTargetPlaylistList', previousPlaylistId);
                renderTargetPlaylistStatus();
                setConnectionState('切换目标歌单失败', 'warning');
            });
        },
    });
    const visibleCount = state.playlists.filter(
        playlist => playlistMatches(playlist, element('nmcnativeTargetPlaylistSearch')?.value),
    ).length;
    setPlaylistSummary(
        'nmcnativeTargetPlaylistSummary',
        state.playlists.length
            ? `${visibleCount} 个歌单`
            : '',
    );
    updatePlaylistChoiceSelection('nmcnativeTargetPlaylistList', select?.value);
}

async function refreshPlaylists() {
    const select = element('nmcnativeTargetPlaylist');
    if (!select || !state.loggedIn) {
        return;
    }

    const previousValue = select.value || state.currentPlaylist?.id || '';
    select.replaceChildren(option('', '— 选择一个已有歌单 —'));
    const playlists = await api('/user-playlists');
    state.playlists = Array.isArray(playlists) ? playlists : [];
    for (const playlist of playlists) {
        const liked = playlist.isLiked ? '（红心）' : '';
        select.append(option(
            String(playlist.id),
            `${playlist.name}（${Number(playlist.trackCount) || 0} 首）${liked}`,
        ));
    }
    if (state.currentPlaylist?.id && !playlists.some(item => String(item.id) === String(state.currentPlaylist.id))) {
        select.append(option(state.currentPlaylist.id, `${state.currentPlaylist.name || '当前歌单'}（当前）`));
    }
    const desiredValue = state.currentPlaylist?.id || previousValue;
    if (desiredValue && [...select.options].some(item => item.value === String(desiredValue))) {
        select.value = String(desiredValue);
    }
    updatePlaylistControls();
    renderTargetPlaylistStatus();
    renderTargetPlaylistChoices();
}

function resetPlaylistControls() {
    const select = element('nmcnativeTargetPlaylist');
    if (select) {
        select.replaceChildren(option('', '— 选择一个已有歌单 —'));
        select.value = '';
    }
    state.playlists = [];
    state.playerPlaylists = [];
    state.playerPlaylistTracks = [];
    state.loadedPlaylistTracksId = '';
    state.likedSongIds = new Set();
    state.likedSongIdsAccountId = null;
    renderLikeButton();
    renderTargetPlaylistChoices();
    renderPlayerPlaylistChoices();
    renderPlayerPlaylistTrackChoices();
    renderTargetPlaylistStatus('尚未选择目标歌单');
    updatePlaylistControls();
}

function renderSecondaryAiConfig(config = {}) {
    state.secondaryAiConfig = {
        enabled: config.enabled === true,
        url: String(config.url || ''),
        model: String(config.model || ''),
        maxOutputTokens: Number(config.maxOutputTokens) || 512,
        modules: {
            playlist: config.modules?.playlist !== false,
            autoNext: config.modules?.autoNext === true,
            comment: config.modules?.comment === true,
            private: config.modules?.private === true,
        },
        hasApiKey: config.hasApiKey === true,
    };
    const fields = {
        nmcnativeSecondaryAiEnabled: state.secondaryAiConfig.enabled,
        nmcnativeSecondaryAiPlaylist: state.secondaryAiConfig.modules.playlist,
        nmcnativeSecondaryAiAutoNext: state.secondaryAiConfig.modules.autoNext,
        nmcnativeSecondaryAiComment: state.secondaryAiConfig.modules.comment,
        nmcnativeSecondaryAiPrivate: state.secondaryAiConfig.modules.private,
    };
    for (const [id, checked] of Object.entries(fields)) {
        const input = element(id);
        if (input) {
            input.checked = checked;
        }
    }
    const url = element('nmcnativeSecondaryAiUrl');
    const model = element('nmcnativeSecondaryAiModel');
    const maxTokens = element('nmcnativeSecondaryAiMaxTokens');
    const apiKey = element('nmcnativeSecondaryAiKey');
    if (url) {
        url.value = state.secondaryAiConfig.url;
    }
    if (model) {
        model.value = state.secondaryAiConfig.model;
    }
    if (maxTokens) {
        maxTokens.value = String(state.secondaryAiConfig.maxOutputTokens);
    }
    if (apiKey) {
        apiKey.value = '';
        apiKey.placeholder = state.secondaryAiConfig.hasApiKey
            ? '已保存，留空保持不变'
            : '可选；本机 API 可留空';
    }
    setText(
        'nmcnativeSecondaryAiStatus',
        state.secondaryAiConfig.enabled
            ? `已启用 · ${state.secondaryAiConfig.model || '未填写模型'}`
            : '未启用，全部任务使用酒馆主 AI。',
    );
}

function secondaryAiModuleEnabled(task) {
    const config = state.secondaryAiConfig;
    return Boolean(
        config?.enabled
        && config.url
        && config.model
        && config.modules?.[task],
    );
}

async function saveSecondaryAiConfig() {
    const body = {
        enabled: element('nmcnativeSecondaryAiEnabled')?.checked === true,
        url: element('nmcnativeSecondaryAiUrl')?.value.trim() || '',
        apiKey: element('nmcnativeSecondaryAiKey')?.value.trim() || '',
        model: element('nmcnativeSecondaryAiModel')?.value.trim() || '',
        maxOutputTokens: Number(element('nmcnativeSecondaryAiMaxTokens')?.value) || 512,
        modules: {
            playlist: element('nmcnativeSecondaryAiPlaylist')?.checked === true,
            autoNext: element('nmcnativeSecondaryAiAutoNext')?.checked === true,
            comment: element('nmcnativeSecondaryAiComment')?.checked === true,
            private: element('nmcnativeSecondaryAiPrivate')?.checked === true,
        },
        test: true,
    };
    const result = await api('/secondary-ai/config', { method: 'POST', body });
    renderSecondaryAiConfig(result.config || {});
    const models = Array.isArray(result.test?.models) ? result.test.models : [];
    const datalist = element('nmcnativeSecondaryAiModels');
    if (datalist) {
        datalist.replaceChildren(...models.map(model => option(model, model)));
    }
    if (result.test?.ok) {
        setText(
            'nmcnativeSecondaryAiStatus',
            models.length ? `连接成功，读取到 ${models.length} 个模型。` : '连接成功。',
        );
        setMessage('副 API 配置已保存。', 'success');
    } else if (result.test?.error) {
        setText('nmcnativeSecondaryAiStatus', `已保存，但测试失败：${result.test.error}`);
        setMessage('副 API 配置已保存，但连接测试失败。', 'warning');
    } else {
        setMessage('副 API 配置已保存。', 'success');
    }
}

async function refreshStatus({ silent = false, accountId = undefined } = {}) {
    try {
        const status = await api('/status', { accountId });
        state.statusLoaded = true;
        state.backendReachable = true;
        state.backendError = '';
        state.accounts = Array.isArray(status.accounts) ? status.accounts : [];
        state.activeAccountId = String(status.activeAccountId || '');
        const matchedAccount = state.accounts.find(item => item.id === state.activeAccountId);
        state.activeAccountUid = String(status.userId || matchedAccount?.userId || '');
        state.loggedIn = status.loggedIn === true;
        state.togetherEnabled = status.togetherEnabled === true;
        state.neteaseApi = status.neteaseApi || null;
        state.togetherDiagnostics = status.togetherDiagnostics || null;
        renderSecondaryAiConfig(status.secondaryAi || {});
        renderAccounts();
        renderLoginStatus(status);
        renderTogetherVisibility({
            logIssue: extension_settings[EXTENSION_KEY]?.activeTab === 'together',
        });
        updateActiveLabel();
        updatePlaylistControls();
        renderDailyHeroCard();
        const apiState = status.neteaseApi || {};
        const apiMessage = apiState.ready === false && apiState.error
            ? `网易云 API 未能启动：${apiState.error}`
            : apiState.ready === false
                ? '网易云 API 未运行'
                : apiState.managed
                    ? '网易云 API 已由插件自动启动'
                    : '网易云 API 运行中';
        setConnectionState(
            `${apiMessage} · ${status.message || '后端已连接'}`,
            apiState.ready === false ? 'error' : apiState.error ? 'warning' : status.loggedIn ? 'success' : 'warning',
        );
        if (!silent) {
            setMessage(status.loggedIn ? '登录状态有效。' : status.message || '请选择一个账号并扫码登录。', status.loggedIn ? 'success' : 'info');
        }
        return status;
    } catch (error) {
        state.statusLoaded = true;
        state.backendReachable = false;
        state.backendError = error?.message || String(error);
        renderTogetherVisibility({
            logIssue: extension_settings[EXTENSION_KEY]?.activeTab === 'together',
        });
        setConnectionState('无法连接插件后端', 'error');
        if (!silent) {
            setMessage(error?.message || String(error), 'error');
        }
        throw error;
    }
}

function clearCommentedSongsForAccount(accountId) {
    const prefix = `${accountId || 'account'}:`;
    for (const key of [...state.commentedSongIds]) {
        if (key.startsWith(prefix)) {
            state.commentedSongIds.delete(key);
            state.commentedSongsMeta.delete(key);
        }
    }
    for (const key of [...state.commentingSongIds]) {
        if (key.startsWith(prefix)) {
            state.commentingSongIds.delete(key);
        }
    }
}

function stopLoginPolling() {
    state.loginPollToken += 1;
    state.loginPollBusy = false;
    if (state.loginPollTimer) {
        clearTimeout(state.loginPollTimer);
        state.loginPollTimer = null;
    }
}

function closeQrPanel() {
    stopLoginPolling();
    const panel = element('nmcnativeQrPanel');
    if (panel) {
        panel.hidden = true;
    }
    const image = element('nmcnativeQrImage');
    if (image) {
        image.removeAttribute('src');
    }
}

async function checkQr(key, targetAccountId, token) {
    if (token !== state.loginPollToken || state.loginPollBusy) {
        return;
    }
    state.loginPollBusy = true;
    let keepPolling = true;
    try {
        const result = await api(
            `/login/qr/check?key=${encodeURIComponent(key)}&targetAccountId=${encodeURIComponent(targetAccountId)}`,
            { timeoutMs: API_POLL_TIMEOUT_MS },
        );
        if (token !== state.loginPollToken) {
            return;
        }
        if (result.code === 803) {
            keepPolling = false;
            stopLoginPolling();
            closeQrPanel();
            state.accountEpoch += 1; resetHeartbeatState();
            const loggedInAccountId = String(result.accountId || targetAccountId);
            state.activeAccountId = loggedInAccountId;
            state.activeAccountUid = String(result.userId || '');
            clearCommentedSongsForAccount(loggedInAccountId);
            stopTogetherPolling();
            resetTogetherPanel();
            resetTogetherMessageState();
            resetPlaylistControls();
            const status = await refreshStatus({ silent: true, accountId: loggedInAccountId });
            const tasks = [refreshCurrentPlaylist(), refreshPlaylists(), refreshPlayerPlaylists()];
            if (canRunTogetherRequests()) {
                tasks.push(refreshTogetherState(), refreshTogetherMessageContacts());
            }
            await Promise.allSettled(tasks);
            setMessage(`账号 ${accountName(loggedInAccountId)} 登录成功。`, 'success');
            return;
        }
        if (result.code === 800) {
            keepPolling = false;
            stopLoginPolling();
            setText('nmcnativeQrStatus', '二维码已过期，请点击“刷新二维码”重新生成');
            return;
        }
        setText('nmcnativeQrStatus', result.message || '等待登录');
    } catch (error) {
        keepPolling = false;
        if (token !== state.loginPollToken) {
            return;
        }
        stopLoginPolling();
        setText('nmcnativeQrStatus', error?.message || String(error));
        setMessage(error?.message || String(error), 'error');
    } finally {
        if (token === state.loginPollToken) {
            state.loginPollBusy = false;
            if (keepPolling) {
                state.loginPollTimer = setTimeout(
                    () => checkQr(key, targetAccountId, token),
                    2000,
                );
            }
        }
    }
}

async function showQrLogin() {
    const targetAccountId = element('nmcnativeAccountSelect')?.value;
    if (!targetAccountId) {
        throw new Error('请先选择目标账号');
    }
    closeQrPanel();
    const panel = element('nmcnativeQrPanel');
    if (panel) {
        panel.hidden = false;
    }
    setText('nmcnativeQrTitle', `扫码登录到：${accountName(targetAccountId)}`);
    setText('nmcnativeQrStatus', '正在生成二维码...');
    const result = await api(`/login/qr?targetAccountId=${encodeURIComponent(targetAccountId)}`);
    const image = element('nmcnativeQrImage');
    if (!image || !/^(data:image\/|https?:\/\/)/i.test(String(result.qrimg || ''))) {
        throw new Error('后端返回的二维码图片无效');
    }
    image.src = result.qrimg;
    setText('nmcnativeQrStatus', '请使用网易云音乐 App 扫码');

    stopLoginPolling();
    const token = state.loginPollToken;
    state.loginPollTimer = setTimeout(
        () => checkQr(result.key, result.targetAccountId, token),
        2000,
    );
}

function stopTogetherPolling() {
    if (state.togetherPollTimer) {
        clearInterval(state.togetherPollTimer);
        state.togetherPollTimer = null;
    }
    state.togetherPollFailures = 0;
    const button = element('nmcnativeToggleSongPolling');
    if (button) {
        button.textContent = '刷新当前歌曲';
    }
}

function resetTogetherPanel() {
    stopTogetherPolling();
    state.inTogetherRoom = false;
    state.currentSong = null;
    state.roomPlaylist = [];
    state.roomPlaylistCurrentId = '';
    setText('nmcnativeTogetherRoom', '未加入房间');
    setText('nmcnativeTogetherSong', '暂无歌曲信息');
    renderArtworkSlot(element('nmcnativeTogetherCover'), '', 'fa-user-group');
    setText('nmcnativeTogetherPlaylistState', '房间歌单尚未读取');
    setText('nmcnativeCharComment', '');
    const playlist = element('nmcnativeTogetherPlaylist');
    if (playlist) {
        playlist.replaceChildren(option('', '— 刷新房间歌单后选择 —'));
    }
    renderRoomPlaylistChoices();
    const playlistSearch = element('nmcnativeTogetherPlaylistSearch');
    if (playlistSearch) {
        playlistSearch.value = '';
    }
    const invite = element('nmcnativeInviteLink');
    if (invite) {
        invite.removeAttribute('href');
        invite.textContent = '尚未创建邀请链接';
    }
    const input = element('nmcnativeTogetherLink');
    if (input) {
        input.value = '';
    }
    const copy = element('nmcnativeCopyInvite');
    if (copy) {
        copy.disabled = true;
        copy.dataset.url = '';
    }
}

function resetTogetherMessageState() {
    stopMessagePolling();
    state.messageLoadToken += 1;
    state.messageContacts = [];
    state.preferredMessageUserId = '';
    state.selectedMessageContactId = '';
    state.messageHistoryContactId = '';
    state.messageHistory = [];
    state.generatedTogetherReplies = [];
    state.generatedTogetherReplyContactId = '';
    state.generatedTogetherReplyAccountId = '';
    state.generatedTogetherReplyAccountUid = '';
    renderMessageContacts();
    renderTogetherMessageHistory();
    setText('nmcnativeTogetherMessageState', '尚未读取网易云私信');
    updateMessageReplyAvailability();
    updateSpeakSongButtonLabel();
    renderTogetherReplyLog();
}

function detectClientDevice(env = null) {
    const snapshot = env || {
        userAgent: globalThis.navigator?.userAgent || '',
        userAgentDataMobile: globalThis.navigator?.userAgentData?.mobile,
        maxTouchPoints: Number(globalThis.navigator?.maxTouchPoints) || 0,
        coarseNoHover: Boolean(
            globalThis.window?.matchMedia?.('(any-hover: none) and (pointer: coarse)')?.matches,
        ),
        viewportWidth: Number(globalThis.window?.innerWidth) || 0,
        screenWidth: Number(globalThis.window?.screen?.width) || 0,
    };
    if (snapshot.userAgentDataMobile === true) {
        return 'mobile';
    }
    const ua = String(snapshot.userAgent || '');
    if (/Android|webOS|iPhone|iPod|BlackBerry|IEMobile|Opera Mini|HarmonyOS|Mobile|XiaoMi|MIUI|Phone/i.test(ua)) {
        return 'mobile';
    }
    if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && Number(snapshot.maxTouchPoints) > 1)) {
        return 'mobile';
    }
    const smallestSide = Math.min(
        Number(snapshot.screenWidth) || 9999,
        Number(snapshot.viewportWidth) || 9999,
    );
    if (
        !/Windows NT/i.test(ua)
        && Number(snapshot.maxTouchPoints) > 0
        && snapshot.coarseNoHover === true
        && smallestSide <= 1024
    ) {
        return 'mobile';
    }
    return 'desktop';
}

function diagnoseTogetherAccess({
    device = 'desktop',
    statusLoaded = true,
    backendReachable = true,
    backendError = '',
    loggedIn = false,
    accountLabel = '',
    togetherEnabled = false,
    mode = 'local',
    neteaseApi = null,
    diagnostics = null,
    nativeStatus = null,
} = {}) {
    if (device === 'mobile' || diagnostics?.serverIsMobile === true) {
        const title = '当前设备不支持';
        const detail = '检测到当前使用的是手机端，设备不支持「一起听」板块，请在电脑端打开酒馆使用。';
        return {
            code: 'mobile_unsupported',
            supported: false,
            usable: false,
            blocking: true,
            level: 'error',
            icon: 'fa-mobile-screen',
            title,
            detail,
            message: `${title}：${detail}`,
            action: null,
            shouldLog: false,
        };
    }

    if (!statusLoaded) {
        return {
            code: 'checking',
            supported: true,
            usable: false,
            blocking: true,
            level: 'info',
            icon: 'fa-spinner',
            title: '正在检查一起听环境',
            detail: '正在读取电脑端插件服务、网易云 API 与账号状态...',
            message: '',
            action: null,
            shouldLog: false,
        };
    }

    const desktopIssue = ({
        code,
        blocking = true,
        level = 'error',
        icon = level === 'warning' ? 'fa-triangle-exclamation' : 'fa-circle-exclamation',
        title,
        detail,
        action = null,
    }) => ({
        code,
        supported: true,
        usable: !blocking,
        blocking,
        level,
        icon,
        title,
        detail,
        message: `${title}：${detail}`,
        action,
        shouldLog: true,
    });

    if (backendReachable === false) {
        return desktopIssue({
            code: 'backend_unreachable',
            blocking: true,
            title: '无法连接插件后端服务',
            detail: `${backendError ? `${backendError}。` : ''}请确认 SillyTavern 根目录 config.yaml 已设置 enableServerPlugins: true，检查 plugins/netease-music-companion-native 已安装，保存后重启酒馆。`,
        });
    }

    if (neteaseApi && neteaseApi.ready === false) {
        return desktopIssue({
            code: 'netease_api_down',
            blocking: true,
            title: '本地网易云 API 服务未运行',
            detail: neteaseApi.error
                ? `NeteaseCloudMusicApi 启动失败：${neteaseApi.error}。请检查电脑 3000 端口是否被其他程序占用，或重启酒馆重新拉起服务。`
                : 'NeteaseCloudMusicApi（默认端口 3000）未就绪，请检查本机 3000 端口占用情况，或重启酒馆让插件自动启动服务。',
        });
    }

    if (!togetherEnabled) {
        const hasReceiver = diagnostics?.userNeteaseIdConfigured === true;
        const validReceiver = diagnostics?.userNeteaseIdValid === true;
        if (diagnostics && !hasReceiver) {
            return desktopIssue({
                code: 'config_disabled_and_no_uid',
                blocking: true,
                title: '尚未在配置文件中开启「一起听」',
                detail: '请打开酒馆目录下的 plugins/netease-music-companion-native/config.json，将 "enableTogetherListen" 改为 true，并在 "user_netease_id" 中填入你本人接收邀请的纯数字网易云用户 ID，保存后重启酒馆。',
            });
        }
        if (diagnostics && !validReceiver) {
            return desktopIssue({
                code: 'config_disabled_and_bad_uid',
                blocking: true,
                title: '未开启「一起听」，且接收人 ID 格式有误',
                detail: '请打开酒馆目录下的 plugins/netease-music-companion-native/config.json，将 "enableTogetherListen" 改为 true，并将 "user_netease_id" 改为纯数字的网易云用户 ID（不能填昵称或说明文字），保存后重启酒馆。',
            });
        }
        return desktopIssue({
            code: 'config_disabled',
            blocking: true,
            title: '尚未开启「一起听」开关',
            detail: hasReceiver
                ? '你的接收人 ID 已填好，只需打开酒馆目录下的 plugins/netease-music-companion-native/config.json，将 "enableTogetherListen" 改为 true，保存后重启酒馆即可。'
                : '请打开酒馆目录下的 plugins/netease-music-companion-native/config.json，将 "enableTogetherListen" 改为 true 并填写纯数字 "user_netease_id"，保存后重启酒馆。',
        });
    }

    const label = String(accountLabel || '当前槽位').trim();
    if (!loggedIn) {
        if (diagnostics?.hasCookie) {
            return desktopIssue({
                code: 'cookie_expired',
                blocking: true,
                title: '当前网易云账号登录已过期',
                detail: `账号「${label}」的登录凭证已失效，无法创建一起听房间或收发私信。请前往「账号」板块重新扫码登录。`,
                action: { id: 'goto-account', label: '去账号页重新扫码' },
            });
        }
        return desktopIssue({
            code: 'not_logged_in',
            blocking: true,
            title: '当前账号尚未扫码登录网易云',
            detail: `账号「${label}」还未登录网易云。请先前往「账号」板块扫码登录角色使用的网易云账号，登录成功后再使用一起听。`,
            action: { id: 'goto-account', label: '去账号页扫码登录' },
        });
    }

    if (diagnostics) {
        if (!diagnostics.userNeteaseIdConfigured) {
            return desktopIssue({
                code: 'missing_user_id',
                blocking: mode === 'native',
                level: mode === 'native' ? 'error' : 'warning',
                title: '缺少接收邀请的 user_netease_id',
                detail: '已在 config.json 开启一起听，但 "user_netease_id" 为空，无法自动发邀请或启动桌面原生联动。请在 plugins/netease-music-companion-native/config.json 中填入你本人手机网易云的纯数字用户 ID 并重启酒馆。',
            });
        }
        if (!diagnostics.userNeteaseIdValid) {
            return desktopIssue({
                code: 'invalid_user_id',
                blocking: mode === 'native',
                level: 'error',
                title: 'config.json 中的 user_netease_id 格式无效',
                detail: '"user_netease_id" 必须填写纯数字的网易云用户 ID（不能填昵称或默认提示文字）。请修改 plugins/netease-music-companion-native/config.json 并重启酒馆。',
            });
        }
        if (diagnostics.userNeteaseIdSameAsAccount) {
            return desktopIssue({
                code: 'same_user_id_as_account',
                blocking: false,
                level: 'warning',
                title: '接收邀请 ID 与当前插件登录账号相同',
                detail: 'config.json 中的 "user_netease_id" 与插件当前登录的网易云账号是同一个 ID（不能自己邀请自己一起听）。请将插件切换为角色小号，或把 user_netease_id 改为你本人大号的数字 ID。',
            });
        }
    }

    if (mode === 'native') {
        const nativeInfo = diagnostics?.native || {};
        const switchToLocalAction = { id: 'switch-local', label: '切换为免客户端模式' };
        if (nativeInfo.remoteConfigured && !nativeInfo.remoteTokenConfigured) {
            return desktopIssue({
                code: 'native_missing_remote_token',
                blocking: false,
                title: '远程原生一起听服务缺少 Token',
                detail: 'config.json 已配置 togetherNative.remoteUrl，但未填写 remoteToken，无法通过鉴权。请补全 remoteToken 后重启酒馆，或改用免客户端模式。',
                action: switchToLocalAction,
            });
        }
        if (!nativeInfo.remoteConfigured && nativeInfo.serviceScriptFound === false) {
            return desktopIssue({
                code: 'native_missing_script',
                blocking: false,
                title: '缺少内置原生一起听服务脚本',
                detail: '未找到 plugins/netease-music-companion-native/together-native/service.py，插件安装不完整，请重新运行 install 安装脚本，或改用免客户端模式。',
                action: switchToLocalAction,
            });
        }
        if (!nativeInfo.remoteConfigured && nativeInfo.desktopPlatformSupported === false) {
            return desktopIssue({
                code: 'native_unsupported_server_os',
                blocking: false,
                title: '当前服务端系统不支持本机桌面客户端联动',
                detail: '酒馆服务端未运行在 Windows 或 macOS 系统上，且未配置 remoteUrl，无法直接控制网易云桌面客户端。请改用免客户端模式，或配置远程桌面原生服务。',
                action: switchToLocalAction,
            });
        }
        if (!nativeInfo.remoteConfigured && nativeInfo.desktopClientFound === false) {
            return desktopIssue({
                code: 'native_client_not_found',
                blocking: false,
                title: '电脑上未检测到网易云音乐桌面客户端',
                detail: nativeInfo.appPathConfigured
                    ? 'config.json 中 togetherNative.appPath 指向的网易云客户端路径不存在，请核对 cloudmusic.exe 路径后重启酒馆，或改用免客户端模式。'
                    : '在默认安装位置未找到网易云音乐桌面版（cloudmusic.exe）。请先在电脑安装网易云桌面客户端，或在 config.json 的 togetherNative.appPath 中指定安装路径，或改用免客户端模式。',
                action: switchToLocalAction,
            });
        }
        if (nativeStatus && (nativeStatus.accountMatchesClient === false || nativeStatus.accountMatchesCookie === false)) {
            return desktopIssue({
                code: 'native_account_mismatch',
                blocking: false,
                title: '电脑网易云客户端与插件登录账号不一致',
                detail: '电脑上打开的网易云桌面客户端所登录账号与插件当前选中账号不是同一个，创建房间会被拦截。请先在电脑网易云客户端切换为同一账号。',
            });
        }
        if (nativeStatus?.running && nativeStatus?.details?.client && nativeStatus.details.client.available === false) {
            return desktopIssue({
                code: 'native_cdp_unavailable',
                blocking: false,
                title: '未能连接电脑网易云桌面客户端',
                detail: `${nativeStatus.details.client.error || '网易云桌面客户端未打开或本地调试端口 9222 未响应'}。请确认电脑已打开并登录网易云桌面客户端，或改用免客户端模式。`,
                action: switchToLocalAction,
            });
        }
        const nativeError = String(nativeStatus?.lastError || nativeInfo.lastError || '').trim();
        if (nativeError) {
            return desktopIssue({
                code: 'native_service_error',
                blocking: false,
                title: '原生一起听服务启动失败',
                detail: `${nativeError}。请确认电脑已安装 Python 3.9+（可在 config.json 的 togetherNative.pythonPath 指定路径）并打开网易云桌面客户端，或改用免客户端模式。`,
                action: switchToLocalAction,
            });
        }
    }

    return null;
}

function isMobileClient() {
    state.clientDevice = detectClientDevice();
    return state.clientDevice === 'mobile' || state.togetherDiagnostics?.serverIsMobile === true;
}

function canRunTogetherRequests() {
    return !isMobileClient()
        && state.statusLoaded
        && state.backendReachable
        && state.neteaseApi?.ready !== false
        && state.togetherEnabled
        && state.loggedIn;
}

function currentTogetherIssue() {
    return diagnoseTogetherAccess({
        device: isMobileClient() ? 'mobile' : 'desktop',
        statusLoaded: state.statusLoaded,
        backendReachable: state.backendReachable,
        backendError: state.backendError,
        loggedIn: state.loggedIn,
        accountLabel: accountName(state.activeAccountId),
        togetherEnabled: state.togetherEnabled,
        mode: currentTogetherMode(),
        neteaseApi: state.neteaseApi,
        diagnostics: state.togetherDiagnostics,
        nativeStatus: state.togetherNativeStatus,
    });
}

function renderTogetherIssueBanner(node, issue) {
    if (!node) {
        return;
    }
    node.replaceChildren();
    if (!issue) {
        node.hidden = true;
        delete node.dataset.level;
        delete node.dataset.code;
        return;
    }
    node.hidden = false;
    node.dataset.level = issue.level || 'error';
    node.dataset.code = issue.code || '';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'nmcnative-diag-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    const icon = document.createElement('i');
    icon.className = `fa-solid ${issue.icon || 'fa-circle-exclamation'}`;
    iconWrap.append(icon);

    const body = document.createElement('div');
    body.className = 'nmcnative-diag-body';
    const title = document.createElement('strong');
    title.className = 'nmcnative-diag-title';
    title.textContent = issue.title;
    const detail = document.createElement('p');
    detail.className = 'nmcnative-diag-detail';
    detail.textContent = issue.detail;
    body.append(title, detail);

    if (issue.action) {
        const actions = document.createElement('div');
        actions.className = 'nmcnative-diag-actions';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'nmcnative-diag-btn';
        btn.textContent = issue.action.label;
        btn.addEventListener('click', () => {
            if (issue.action.id === 'goto-account') {
                activateSettingsSubtab('account');
                activateTab('account', { userInitiated: true });
            } else if (issue.action.id === 'switch-local') {
                const modeSelect = element('nmcnativeTogetherMode');
                if (modeSelect) {
                    modeSelect.value = 'local';
                    modeSelect.dispatchEvent(new Event('change'));
                }
            }
        });
        actions.append(btn);
        body.append(actions);
    }

    node.append(iconWrap, body);
}

function renderTogetherVisibility({ logIssue = false } = {}) {
    const section = element('nmcnativeTogetherSection');
    if (!section) {
        return;
    }
    const mobile = isMobileClient();
    const issue = currentTogetherIssue();
    const blocked = Boolean(issue?.blocking);
    const usable = !mobile && state.togetherEnabled && !blocked;

    section.hidden = false;
    section.dataset.enabled = usable ? 'true' : 'false';
    section.dataset.blocked = blocked ? 'true' : 'false';
    section.dataset.device = mobile ? 'mobile' : 'desktop';

    const disabledNotice = element('nmcnativeTogetherDisabled');
    renderTogetherIssueBanner(disabledNotice, issue);

    section.querySelectorAll('.nmcnative-room-stage button, .nmcnative-sheet-group button, .nmcnative-sheet-group select, .nmcnative-sheet-group input').forEach(control => {
        control.disabled = state.busy || blocked;
    });

    const playTogetherChip = element('nmcnativePlayTogetherSong');
    if (playTogetherChip) {
        playTogetherChip.hidden = mobile || !state.togetherEnabled;
    }

    if (logIssue && issue?.shouldLog && issue.message) {
        const issueKey = `${issue.code}:${issue.detail}`;
        if (state.lastLoggedTogetherIssueKey !== issueKey) {
            state.lastLoggedTogetherIssueKey = issueKey;
            logEvent(issue.level, '一起听', issue.message);
        }
    } else if (!issue) {
        state.lastLoggedTogetherIssueKey = '';
    }

    if (usable) {
        const copy = element('nmcnativeCopyInvite');
        if (copy && !copy.dataset.url) {
            copy.disabled = true;
        }
        updateMessageReplyAvailability();
        return;
    }
    if (mobile || !state.togetherEnabled) {
        resetTogetherPanel();
        resetTogetherMessageState();
    } else {
        stopTogetherPolling();
        stopMessagePolling();
    }
}

function safeInviteUrl(value) {
    try {
        const parsed = new URL(String(value || ''), window.location.origin);
        const allowedHosts = new Set(['st.music.163.com', 'y.music.163.com', 'music.163.com']);
        return ['http:', 'https:'].includes(parsed.protocol) && allowedHosts.has(parsed.hostname)
            ? parsed.toString()
            : '';
    } catch {
        return '';
    }
}

function showInvite(roomId, inviteUrl, { joined = true } = {}) {
    const link = element('nmcnativeInviteLink');
    const copy = element('nmcnativeCopyInvite');
    const safeUrl = safeInviteUrl(inviteUrl);
    const urlRoomId = (() => {
        try {
            if (!safeUrl) {
                return '';
            }
            const parsed = new URL(safeUrl);
            return parsed.searchParams.get('roomId') || parsed.searchParams.get('id') || '';
        } catch {
            return '';
        }
    })();
    const resolvedRoomId = roomId || urlRoomId;
    setText(
        'nmcnativeTogetherRoom',
        resolvedRoomId
            ? `${joined ? '当前房间' : '分享链接房间'}：${resolvedRoomId}`
            : '未加入房间',
    );
    state.inTogetherRoom = joined && Boolean(resolvedRoomId);
    const input = element('nmcnativeTogetherLink');
    if (input && safeUrl) {
        input.value = safeUrl;
    }
    if (link) {
        if (safeUrl) {
            link.href = safeUrl;
            link.textContent = safeUrl;
        } else {
            link.removeAttribute('href');
            link.textContent = '尚未创建邀请链接';
        }
    }
    if (copy) {
        copy.disabled = !safeUrl;
        copy.dataset.url = safeUrl;
    }
}

function renderTogetherSong(song) {
    state.currentSong = song || null;
    renderArtworkSlot(element('nmcnativeTogetherCover'), song?.coverUrl, 'fa-user-group');
    if (!song?.songName) {
        setText('nmcnativeTogetherSong', '暂无歌曲信息');
        return;
    }
    const parts = [
        `《${song.songName}》`,
        song.artist || '',
        song.album ? `专辑：${song.album}` : '',
    ].filter(Boolean);
    if (Number(song.duration) > 0) {
        const seconds = Math.max(0, Math.floor(Number(song.progress || 0) / 1000));
        const duration = Math.max(0, Math.floor(Number(song.duration) / 1000));
        const format = value => `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
        parts.push(`${format(seconds)} / ${format(duration)}`);
    }
    setText('nmcnativeTogetherSong', parts.join(' · '));
}

const DEFAULT_FLOATING_LYRICS_STYLE = Object.freeze({
    preset: 'auto',
    followThemeColors: true,
    primaryColor: '#1d1d1f',
    subColor: '#86868b',
    bgColor: '#ffffff',
    bgOpacity: 88,
    backdropBlur: 26,
    showBorder: true,
    fontPreset: 'system',
    customFont: '',
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
    textEffect: 'none',
    maxWidth: 420,
});

const FLOATING_LYRICS_FONT_PRESETS = Object.freeze({
    system: {
        label: '系统默认无衬线',
        stack: '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", system-ui, sans-serif',
    },
    rounded: {
        label: '圆润幼圆 / 等线',
        stack: '"SF Pro Rounded", "YouYuan", "幼圆", "DengXian", "等线", "Hiragino Maru Gothic ProN", "PingFang SC", "Microsoft YaHei", sans-serif',
    },
    song: {
        label: '典雅宋体 / 明朝',
        stack: '"Songti SC", "Noto Serif SC", "Source Han Serif SC", "STSong", "SimSun", "NSimSun", "宋体", serif',
    },
    kai: {
        label: '温润楷体 / 手写',
        stack: '"LXGW WenKai", "霞鹜文楷", "Kaiti SC", "STKaiti", "KaiTi", "楷体", serif',
    },
    fangsong: {
        label: '清秀仿宋 / 古风',
        stack: '"STFangsong", "FangSong", "仿宋", "Songti SC", "SimSun", serif',
    },
    serif: {
        label: '映画西文衬线',
        stack: 'Georgia, Baskerville, "Times New Roman", "Songti SC", "Noto Serif SC", "SimSun", serif',
    },
    mono: {
        label: '等宽极客代码体',
        stack: '"SF Mono", "JetBrains Mono", "Cascadia Mono", Consolas, "PingFang SC", "Microsoft YaHei", monospace',
    },
    custom: {
        label: '自定义字体...',
        stack: '',
    },
});

const FLOATING_LYRICS_STYLE_PRESETS = Object.freeze([
    {
        id: 'auto',
        label: '默认毛玻璃',
        swatch: 'linear-gradient(135deg, #ffffff 0%, #2c2c34 100%)',
        patch: {
            followThemeColors: true,
            primaryColor: '#1d1d1f',
            subColor: '#86868b',
            bgColor: '#ffffff',
            bgOpacity: 88,
            backdropBlur: 26,
            showBorder: true,
            textEffect: 'none',
        },
    },
    {
        id: 'pure',
        label: '纯净透明',
        swatch: 'linear-gradient(135deg, #ffffff 0%, #94a3b8 100%)',
        patch: {
            followThemeColors: false,
            primaryColor: '#ffffff',
            subColor: '#dce0ea',
            bgColor: '#000000',
            bgOpacity: 0,
            backdropBlur: 0,
            showBorder: false,
            textEffect: 'stroke',
        },
    },
    {
        id: 'rose',
        label: '绯红微光',
        swatch: 'linear-gradient(135deg, #ff4d6d 0%, #261419 100%)',
        patch: {
            followThemeColors: false,
            primaryColor: '#ff4d6d',
            subColor: '#f2cad3',
            bgColor: '#1f1418',
            bgOpacity: 84,
            backdropBlur: 26,
            showBorder: true,
            textEffect: 'glow',
        },
    },
    {
        id: 'neon',
        label: '冰青霓虹',
        swatch: 'linear-gradient(135deg, #67f0ff 0%, #141f38 100%)',
        patch: {
            followThemeColors: false,
            primaryColor: '#67f0ff',
            subColor: '#b9cdf2',
            bgColor: '#111827',
            bgOpacity: 82,
            backdropBlur: 26,
            showBorder: true,
            textEffect: 'glow',
        },
    },
    {
        id: 'cinema',
        label: '映画字幕',
        swatch: 'linear-gradient(135deg, #ffd86b 0%, #3a3018 100%)',
        patch: {
            followThemeColors: false,
            primaryColor: '#ffd86b',
            subColor: '#f3efe2',
            bgColor: '#000000',
            bgOpacity: 0,
            backdropBlur: 0,
            showBorder: false,
            textEffect: 'stroke',
        },
    },
    {
        id: 'ink',
        label: '水墨宣纸',
        swatch: 'linear-gradient(135deg, #f7f3e9 0%, #2b2925 100%)',
        patch: {
            followThemeColors: false,
            primaryColor: '#23211e',
            subColor: '#6e685f',
            bgColor: '#f7f3e9',
            bgOpacity: 92,
            backdropBlur: 20,
            showBorder: true,
            textEffect: 'none',
        },
        recommendedFont: 'song',
    },
]);

function normalizeHexColor(value, fallback = '#ffffff') {
    const cleaned = String(value || '').trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
        return `#${cleaned.split('').map(ch => ch + ch).join('').toLowerCase()}`;
    }
    if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
        return `#${cleaned.toLowerCase()}`;
    }
    return fallback;
}

function hexToRgb(hex) {
    const safe = normalizeHexColor(hex, '#ffffff').slice(1);
    return {
        r: Number.parseInt(safe.slice(0, 2), 16),
        g: Number.parseInt(safe.slice(2, 4), 16),
        b: Number.parseInt(safe.slice(4, 6), 16),
    };
}

function sanitizeCustomFontFamily(value) {
    const tokens = String(value || '')
        .replace(/[\u0000-\u001f"'\\;{}<>]/g, '')
        .split(',')
        .map(part => part.trim().replace(/\s+/g, ' ').slice(0, 48))
        .filter(Boolean)
        .slice(0, 6);
    return tokens.join(', ').slice(0, 120);
}

function resolveFloatingLyricsFontStack(style) {
    const presetKey = Object.prototype.hasOwnProperty.call(FLOATING_LYRICS_FONT_PRESETS, style?.fontPreset)
        ? style.fontPreset
        : 'system';
    if (presetKey === 'custom') {
        const cleaned = sanitizeCustomFontFamily(style?.customFont);
        if (cleaned) {
            const generic = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);
            const formatted = cleaned
                .split(',')
                .map(item => item.trim())
                .filter(Boolean)
                .map(item => (generic.has(item.toLowerCase()) ? item.toLowerCase() : `"${item}"`))
                .join(', ');
            return `${formatted}, ${FLOATING_LYRICS_FONT_PRESETS.system.stack}`;
        }
    }
    return FLOATING_LYRICS_FONT_PRESETS[presetKey]?.stack || FLOATING_LYRICS_FONT_PRESETS.system.stack;
}

function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, Math.round(num)));
}

const FLOATING_LYRICS_PRESET_FORMAT = 'nmc-floating-lyrics-presets';
const MAX_FLOATING_LYRICS_USER_PRESETS = 30;
const FLOATING_LYRICS_STYLE_COMPARE_KEYS = Object.freeze([
    'followThemeColors',
    'primaryColor',
    'subColor',
    'bgColor',
    'bgOpacity',
    'backdropBlur',
    'showBorder',
    'fontPreset',
    'customFont',
    'fontSize',
    'fontWeight',
    'textAlign',
    'textEffect',
    'maxWidth',
]);

function isUserFloatingLyricsPresetId(value) {
    return typeof value === 'string' && /^user-fl-[a-z0-9_-]{1,36}$/i.test(value);
}

function generateFloatingLyricsPresetId() {
    return `user-fl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function sanitizeFloatingLyricsPresetName(value, fallback = '我的方案') {
    const cleaned = String(value ?? '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 24);
    return cleaned || fallback;
}

function uniqueFloatingLyricsPresetName(rawName, existingPresets = [], excludeId = '') {
    const used = new Set(
        (Array.isArray(existingPresets) ? existingPresets : [])
            .filter(item => item && item.id !== excludeId)
            .map(item => String(item.name || '').trim()),
    );
    const base = sanitizeFloatingLyricsPresetName(rawName);
    if (!used.has(base)) {
        return base;
    }
    let suffix = 2;
    while (suffix < 200) {
        const candidate = `${base.slice(0, 19)} (${suffix})`;
        if (!used.has(candidate)) {
            return candidate;
        }
        suffix += 1;
    }
    return `${base.slice(0, 18)}-${Date.now().toString(36).slice(-4)}`;
}

function normalizeFloatingLyricsStyle(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const validPresetIds = new Set([...FLOATING_LYRICS_STYLE_PRESETS.map(item => item.id), 'custom']);
    const preset = validPresetIds.has(src.preset) || isUserFloatingLyricsPresetId(src.preset)
        ? src.preset
        : DEFAULT_FLOATING_LYRICS_STYLE.preset;
    const followThemeColors = typeof src.followThemeColors === 'boolean'
        ? src.followThemeColors
        : preset === 'auto';
    const fontPreset = Object.prototype.hasOwnProperty.call(FLOATING_LYRICS_FONT_PRESETS, src.fontPreset)
        ? src.fontPreset
        : DEFAULT_FLOATING_LYRICS_STYLE.fontPreset;
    const fontWeight = ['400', '500', '600', '700'].includes(String(src.fontWeight))
        ? String(src.fontWeight)
        : DEFAULT_FLOATING_LYRICS_STYLE.fontWeight;
    const textAlign = ['left', 'center', 'right'].includes(src.textAlign)
        ? src.textAlign
        : DEFAULT_FLOATING_LYRICS_STYLE.textAlign;
    const textEffect = ['none', 'shadow', 'stroke', 'glow'].includes(src.textEffect)
        ? src.textEffect
        : DEFAULT_FLOATING_LYRICS_STYLE.textEffect;
    return {
        preset,
        followThemeColors,
        primaryColor: normalizeHexColor(src.primaryColor, DEFAULT_FLOATING_LYRICS_STYLE.primaryColor),
        subColor: normalizeHexColor(src.subColor, DEFAULT_FLOATING_LYRICS_STYLE.subColor),
        bgColor: normalizeHexColor(src.bgColor, DEFAULT_FLOATING_LYRICS_STYLE.bgColor),
        bgOpacity: clampInt(src.bgOpacity, 0, 100, DEFAULT_FLOATING_LYRICS_STYLE.bgOpacity),
        backdropBlur: clampInt(src.backdropBlur, 0, 32, DEFAULT_FLOATING_LYRICS_STYLE.backdropBlur),
        showBorder: typeof src.showBorder === 'boolean' ? src.showBorder : DEFAULT_FLOATING_LYRICS_STYLE.showBorder,
        fontPreset,
        customFont: sanitizeCustomFontFamily(src.customFont),
        fontSize: clampInt(src.fontSize, 13, 32, DEFAULT_FLOATING_LYRICS_STYLE.fontSize),
        fontWeight,
        textAlign,
        textEffect,
        maxWidth: clampInt(src.maxWidth, 280, 760, DEFAULT_FLOATING_LYRICS_STYLE.maxWidth),
    };
}

function floatingLyricsStyleSnapshot(rawStyle) {
    const normalized = normalizeFloatingLyricsStyle(rawStyle);
    const snapshot = {};
    for (const key of FLOATING_LYRICS_STYLE_COMPARE_KEYS) {
        snapshot[key] = normalized[key];
    }
    return snapshot;
}

function floatingLyricsStylesMatch(left, right) {
    const a = floatingLyricsStyleSnapshot(left);
    const b = floatingLyricsStyleSnapshot(right);
    return FLOATING_LYRICS_STYLE_COMPARE_KEYS.every(key => a[key] === b[key]);
}

function buildFloatingLyricsPresetSwatch(rawStyle) {
    const style = normalizeFloatingLyricsStyle(rawStyle);
    if (style.followThemeColors) {
        return 'linear-gradient(135deg, #ffffff 0%, #2c2c34 100%)';
    }
    if (style.bgOpacity <= 5) {
        return `linear-gradient(135deg, ${style.primaryColor} 0%, ${style.subColor} 58%, rgba(148, 163, 184, 0.35) 100%)`;
    }
    return `linear-gradient(135deg, ${style.primaryColor} 0%, ${style.bgColor} 100%)`;
}

function normalizeFloatingLyricsUserPresets(rawList) {
    if (!Array.isArray(rawList)) {
        return [];
    }
    const normalized = [];
    const seenIds = new Set();
    for (const raw of rawList) {
        if (!raw || typeof raw !== 'object') {
            continue;
        }
        if (normalized.length >= MAX_FLOATING_LYRICS_USER_PRESETS) {
            break;
        }
        const id = isUserFloatingLyricsPresetId(raw.id) && !seenIds.has(raw.id)
            ? raw.id
            : generateFloatingLyricsPresetId();
        seenIds.add(id);
        const name = uniqueFloatingLyricsPresetName(raw.name || '我的方案', normalized);
        const styleSource = raw.style && typeof raw.style === 'object' ? raw.style : raw;
        normalized.push({
            id,
            name,
            style: floatingLyricsStyleSnapshot({
                ...styleSource,
                followThemeColors: typeof styleSource.followThemeColors === 'boolean'
                    ? styleSource.followThemeColors
                    : false,
            }),
        });
    }
    return normalized;
}

function parseImportedFloatingLyricsPresets(text, existingPresets = []) {
    let data;
    try {
        data = JSON.parse(String(text || ''));
    } catch {
        throw new Error('文件不是有效的 JSON');
    }
    if (data?.format && data.format !== FLOATING_LYRICS_PRESET_FORMAT) {
        throw new Error('这不是悬浮歌词美化方案文件');
    }
    const rawItems = Array.isArray(data)
        ? data
        : Array.isArray(data?.presets)
            ? data.presets
            : data?.style || data?.primaryColor
                ? [data]
                : [];
    if (!rawItems.length) {
        throw new Error('文件中没有可导入的歌词美化方案');
    }
    const combined = [...normalizeFloatingLyricsUserPresets(existingPresets)];
    const imported = [];
    for (const item of rawItems) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        if (combined.length >= MAX_FLOATING_LYRICS_USER_PRESETS) {
            break;
        }
        let id = generateFloatingLyricsPresetId();
        while (combined.some(entry => entry.id === id)) {
            id = generateFloatingLyricsPresetId();
        }
        const name = uniqueFloatingLyricsPresetName(item.name || '导入方案', combined);
        const styleSource = item.style && typeof item.style === 'object' ? item.style : item;
        const entry = {
            id,
            name,
            style: floatingLyricsStyleSnapshot({
                ...styleSource,
                followThemeColors: typeof styleSource.followThemeColors === 'boolean'
                    ? styleSource.followThemeColors
                    : false,
            }),
        };
        combined.push(entry);
        imported.push(entry);
    }
    if (!imported.length) {
        throw new Error(`最多只能保存 ${MAX_FLOATING_LYRICS_USER_PRESETS} 套自定义方案，请先删除旧方案后再导入`);
    }
    return { presets: combined, imported };
}

function effectiveFloatingLyricsColors(style, uiTheme = 'light') {
    const isDark = uiTheme === 'dark';
    if (style.followThemeColors) {
        return {
            primaryColor: isDark ? '#f5f5f7' : '#1d1d1f',
            subColor: isDark ? '#98989f' : '#86868b',
            bgColor: isDark ? '#1a1a1e' : '#ffffff',
        };
    }
    return {
        primaryColor: normalizeHexColor(style.primaryColor, '#1d1d1f'),
        subColor: normalizeHexColor(style.subColor, '#86868b'),
        bgColor: normalizeHexColor(style.bgColor, '#ffffff'),
    };
}

function computeFloatingLyricsCssVars(rawStyle, uiTheme = 'light') {
    const style = normalizeFloatingLyricsStyle(rawStyle);
    const colors = effectiveFloatingLyricsColors(style, uiTheme);
    const primaryRgb = hexToRgb(colors.primaryColor);
    const bgRgb = hexToRgb(colors.bgColor);
    const alpha = style.bgOpacity / 100;
    const transparent = alpha <= 0.01;
    const bgLum = (0.299 * bgRgb.r + 0.587 * bgRgb.g + 0.114 * bgRgb.b) / 255;
    const primaryLum = (0.299 * primaryRgb.r + 0.587 * primaryRgb.g + 0.114 * primaryRgb.b) / 255;
    const darkSurface = transparent ? primaryLum >= 0.45 : bgLum < 0.5;
    const blurPx = transparent ? 0 : style.backdropBlur;

    const bgCss = transparent
        ? 'transparent'
        : `rgba(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b}, ${Number(alpha.toFixed(3))})`;
    const blurCss = blurPx > 0 ? `blur(${blurPx}px) saturate(180%)` : 'none';
    const borderCss = transparent || !style.showBorder
        ? 'transparent'
        : bgLum < 0.5
            ? `rgba(255, 255, 255, ${(0.12 * Math.min(1, alpha + 0.25)).toFixed(3)})`
            : `rgba(15, 23, 42, ${(0.09 * Math.min(1, alpha + 0.25)).toFixed(3)})`;
    const boxShadowCss = transparent || !style.showBorder
        ? 'none'
        : bgLum < 0.5
            ? `0 20px 48px -10px rgba(0, 0, 0, ${(0.55 * Math.min(1, alpha + 0.15)).toFixed(2)}), 0 2px 10px rgba(0, 0, 0, ${(0.3 * Math.min(1, alpha + 0.15)).toFixed(2)})`
            : `0 18px 44px -10px rgba(15, 23, 42, ${(0.18 * Math.min(1, alpha + 0.15)).toFixed(2)}), 0 2px 8px rgba(15, 23, 42, ${(0.06 * Math.min(1, alpha + 0.15)).toFixed(2)})`;

    let textShadow = 'none';
    let subShadow = 'none';
    let textStroke = '0px transparent';
    let subStroke = '0px transparent';
    if (style.textEffect === 'shadow') {
        textShadow = primaryLum < 0.35
            ? '0 1px 2px rgba(255, 255, 255, .65), 0 2px 8px rgba(0, 0, 0, .18)'
            : '0 1px 3px rgba(0, 0, 0, .68), 0 3px 12px rgba(0, 0, 0, .38)';
        subShadow = textShadow;
    } else if (style.textEffect === 'stroke') {
        if (primaryLum < 0.38) {
            textStroke = '2.4px rgba(255, 255, 255, .9)';
            subStroke = '1.8px rgba(255, 255, 255, .84)';
            textShadow = '0 2px 8px rgba(0, 0, 0, .22)';
        } else {
            textStroke = '2.6px rgba(15, 18, 26, .86)';
            subStroke = '2px rgba(15, 18, 26, .8)';
            textShadow = '0 2px 10px rgba(0, 0, 0, .46)';
        }
        subShadow = textShadow;
    } else if (style.textEffect === 'glow') {
        textShadow = `0 0 10px rgba(${primaryRgb.r}, ${primaryRgb.g}, ${primaryRgb.b}, .56), 0 0 24px rgba(${primaryRgb.r}, ${primaryRgb.g}, ${primaryRgb.b}, .3), 0 1px 3px rgba(0, 0, 0, .38)`;
        subShadow = '0 1px 4px rgba(0, 0, 0, .42)';
    }

    const subSizePx = Math.max(11, Math.round(style.fontSize * 0.78 * 10) / 10);
    const barJustify = style.textAlign === 'left'
        ? 'flex-start'
        : style.textAlign === 'right'
            ? 'flex-end'
            : 'center';

    return {
        transparent,
        colors,
        vars: {
            '--nmc-fl-color': colors.primaryColor,
            '--nmc-fl-sub': colors.subColor,
            '--nmc-fl-bg': bgCss,
            '--nmc-fl-blur': blurCss,
            '--nmc-fl-border': borderCss,
            '--nmc-fl-shadow': boxShadowCss,
            '--nmc-fl-font': resolveFloatingLyricsFontStack(style),
            '--nmc-fl-size': `${style.fontSize}px`,
            '--nmc-fl-sub-size': `${subSizePx}px`,
            '--nmc-fl-weight': style.fontWeight,
            '--nmc-fl-align': style.textAlign,
            '--nmc-fl-bar-justify': barJustify,
            '--nmc-fl-text-shadow': textShadow,
            '--nmc-fl-sub-shadow': subShadow,
            '--nmc-fl-stroke': textStroke,
            '--nmc-fl-sub-stroke': subStroke,
            '--nmc-fl-width': `${style.maxWidth}px`,
            '--nmc-fl-btn-color': darkSurface ? 'rgba(240, 240, 246, .82)' : 'rgba(60, 60, 67, .76)',
            '--nmc-fl-btn-hover-bg': darkSurface ? 'rgba(255, 255, 255, .14)' : 'rgba(0, 0, 0, .07)',
            '--nmc-fl-btn-hover-fg': darkSurface ? '#ffffff' : '#1d1d1f',
        },
    };
}

function currentFloatingLyricsUserPresets() {
    extension_settings[EXTENSION_KEY] ||= {};
    if (!Array.isArray(extension_settings[EXTENSION_KEY].floatingLyricsCustomPresets)) {
        extension_settings[EXTENSION_KEY].floatingLyricsCustomPresets = [];
    }
    return extension_settings[EXTENSION_KEY].floatingLyricsCustomPresets;
}

function findUserFloatingLyricsPreset(presetId) {
    if (!isUserFloatingLyricsPresetId(presetId)) {
        return null;
    }
    return currentFloatingLyricsUserPresets().find(item => item.id === presetId) || null;
}

function currentFloatingLyricsStyle() {
    extension_settings[EXTENSION_KEY] ||= {};
    const normalized = normalizeFloatingLyricsStyle(
        extension_settings[EXTENSION_KEY].floatingLyricsStyle,
    );
    if (isUserFloatingLyricsPresetId(normalized.preset) && !findUserFloatingLyricsPreset(normalized.preset)) {
        normalized.preset = 'custom';
    }
    extension_settings[EXTENSION_KEY].floatingLyricsStyle = normalized;
    return extension_settings[EXTENSION_KEY].floatingLyricsStyle;
}

function applyFloatingLyricsVarsToNode(node, computed) {
    if (!node || !computed) {
        return;
    }
    node.dataset.transparent = String(computed.transparent);
    for (const [prop, val] of Object.entries(computed.vars)) {
        node.style.setProperty(prop, val);
    }
}

function applyFloatingLyricsStyle() {
    const style = currentFloatingLyricsStyle();
    const uiTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    const computed = computeFloatingLyricsCssVars(style, uiTheme);
    const floatingNode = element('nmcnativeFloatingLyricsPanel');
    if (floatingNode) {
        applyFloatingLyricsVarsToNode(floatingNode, computed);
        if (!floatingNode.hidden && floatingNode.classList.contains('nmcnative-float-placed')) {
            applyFloatingLyricsPosition(floatingNode);
        }
    }
    const previewNode = element('nmcnativeLyricsStylePreview');
    if (previewNode) {
        applyFloatingLyricsVarsToNode(previewNode, computed);
    }
}

function clearFloatingLyricsDeleteConfirm() {
    state.flPresetDeleteConfirmId = '';
    if (state.flPresetDeleteConfirmTimer) {
        window.clearTimeout(state.flPresetDeleteConfirmTimer);
        state.flPresetDeleteConfirmTimer = null;
    }
}

function renderFloatingLyricsPresets() {
    const container = element('nmcnativeFlPresets');
    if (!container || container.children.length) {
        return;
    }
    for (const preset of FLOATING_LYRICS_STYLE_PRESETS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'nmcnative-fl-preset-chip';
        btn.dataset.flPreset = preset.id;
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', 'false');
        const dot = document.createElement('span');
        dot.className = 'nmcnative-fl-preset-dot';
        dot.style.background = preset.swatch;
        dot.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'nmcnative-fl-preset-chip-text';
        text.textContent = preset.label;
        btn.append(dot, text);
        btn.addEventListener('click', () => {
            clearFloatingLyricsDeleteConfirm();
            closeFloatingLyricsPresetNameEditor();
            const current = currentFloatingLyricsStyle();
            const nextPatch = {
                ...preset.patch,
                preset: preset.id,
            };
            if (preset.recommendedFont && current.fontPreset === 'system') {
                nextPatch.fontPreset = preset.recommendedFont;
            }
            updateFloatingLyricsStyle(nextPatch);
        });
        container.append(btn);
    }
}

function renderFloatingLyricsUserPresets() {
    const container = element('nmcnativeFlUserPresets');
    const emptyHint = element('nmcnativeFlUserEmpty');
    const exportBtn = element('nmcnativeFlExportPresets');
    if (!container) {
        return;
    }
    const userPresets = currentFloatingLyricsUserPresets();
    const activePresetId = currentFloatingLyricsStyle().preset;
    container.replaceChildren();
    container.hidden = userPresets.length === 0;
    if (emptyHint) {
        emptyHint.hidden = userPresets.length > 0;
    }
    if (exportBtn) {
        exportBtn.hidden = userPresets.length === 0;
    }
    for (const preset of userPresets) {
        const active = preset.id === activePresetId;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'nmcnative-fl-preset-chip';
        btn.classList.toggle('active', active);
        btn.dataset.flUserPreset = preset.id;
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', String(active));
        btn.title = `切换到我的方案：${preset.name}`;
        const dot = document.createElement('span');
        dot.className = 'nmcnative-fl-preset-dot';
        dot.style.background = buildFloatingLyricsPresetSwatch(preset.style);
        dot.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'nmcnative-fl-preset-chip-text';
        text.textContent = preset.name;
        btn.append(dot, text);
        btn.addEventListener('click', () => {
            clearFloatingLyricsDeleteConfirm();
            closeFloatingLyricsPresetNameEditor();
            updateFloatingLyricsStyle({
                ...preset.style,
                preset: preset.id,
            });
        });
        container.append(btn);
    }
}

function renderFloatingLyricsStyleControls() {
    renderFloatingLyricsPresets();
    renderFloatingLyricsUserPresets();
    const style = currentFloatingLyricsStyle();
    const uiTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    const colors = effectiveFloatingLyricsColors(style, uiTheme);

    document.querySelectorAll('#nmcnativeFlPresets [data-fl-preset]').forEach(btn => {
        const active = btn.dataset.flPreset === style.preset;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-checked', String(active));
    });

    const activeUserPreset = findUserFloatingLyricsPreset(style.preset);
    const userActions = element('nmcnativeFlUserActions');
    const userState = element('nmcnativeFlUserState');
    const updateBtn = element('nmcnativeFlUserUpdate');
    const deleteBtn = element('nmcnativeFlUserDelete');
    if (userActions) {
        if (activeUserPreset) {
            const modified = !floatingLyricsStylesMatch(style, activeUserPreset.style);
            userActions.hidden = false;
            if (userState) {
                userState.textContent = modified
                    ? `「${activeUserPreset.name}」有未保存的改动`
                    : `当前方案：${activeUserPreset.name}`;
                userState.dataset.modified = String(modified);
            }
            if (updateBtn) {
                updateBtn.hidden = !modified;
            }
            if (deleteBtn) {
                const confirming = state.flPresetDeleteConfirmId === activeUserPreset.id;
                deleteBtn.textContent = confirming ? '再点确认删除' : '删除';
                deleteBtn.dataset.confirming = String(confirming);
            }
        } else {
            userActions.hidden = true;
            if (state.flPresetDeleteConfirmId) {
                clearFloatingLyricsDeleteConfirm();
            }
        }
    }

    const quickBox = element('nmcnativeFloatingLyricsQuick');
    if (quickBox) {
        quickBox.checked = floatingLyricsEnabled();
    }
    const lockBox = element('nmcnativeFloatingLyricsLock');
    if (lockBox) {
        lockBox.checked = floatingLyricsLocked();
    }

    const colorBindings = [
        ['nmcnativeFlPrimaryColor', 'nmcnativeFlPrimaryHex', colors.primaryColor],
        ['nmcnativeFlSubColor', 'nmcnativeFlSubHex', colors.subColor],
        ['nmcnativeFlBgColor', 'nmcnativeFlBgHex', colors.bgColor],
    ];
    for (const [pickerId, hexId, hexValue] of colorBindings) {
        const picker = element(pickerId);
        if (picker) {
            picker.value = hexValue;
        }
        const hexInput = element(hexId);
        if (hexInput && document.activeElement !== hexInput) {
            hexInput.value = hexValue.toUpperCase();
        }
    }

    const opacitySlider = element('nmcnativeFlBgOpacity');
    if (opacitySlider) {
        opacitySlider.value = String(style.bgOpacity);
    }
    setText(
        'nmcnativeFlBgOpacityVal',
        style.bgOpacity === 0 ? '0%（全透明）' : `${style.bgOpacity}%`,
    );

    const blurSlider = element('nmcnativeFlBlur');
    if (blurSlider) {
        blurSlider.value = String(style.backdropBlur);
    }
    setText('nmcnativeFlBlurVal', `${style.backdropBlur}px`);

    const borderBox = element('nmcnativeFlShowBorder');
    if (borderBox) {
        borderBox.checked = style.showBorder;
    }

    const fontSelect = element('nmcnativeFlFontPreset');
    if (fontSelect) {
        fontSelect.value = style.fontPreset;
    }
    const customField = element('nmcnativeFlCustomFontField');
    if (customField) {
        customField.hidden = style.fontPreset !== 'custom';
    }
    const customInput = element('nmcnativeFlCustomFont');
    if (customInput && document.activeElement !== customInput) {
        customInput.value = style.customFont;
    }

    const effectSelect = element('nmcnativeFlTextEffect');
    if (effectSelect) {
        effectSelect.value = style.textEffect;
    }
    const weightSelect = element('nmcnativeFlFontWeight');
    if (weightSelect) {
        weightSelect.value = style.fontWeight;
    }
    const alignSelect = element('nmcnativeFlTextAlign');
    if (alignSelect) {
        alignSelect.value = style.textAlign;
    }

    const sizeSlider = element('nmcnativeFlFontSize');
    if (sizeSlider) {
        sizeSlider.value = String(style.fontSize);
    }
    setText('nmcnativeFlFontSizeVal', `${style.fontSize}px`);

    const widthSlider = element('nmcnativeFlMaxWidth');
    if (widthSlider) {
        widthSlider.value = String(style.maxWidth);
    }
    setText('nmcnativeFlMaxWidthVal', `${style.maxWidth}px`);
}

function updateFloatingLyricsStyle(patch = {}, { markCustom = false, resetAll = false } = {}) {
    const base = resetAll ? { ...DEFAULT_FLOATING_LYRICS_STYLE } : currentFloatingLyricsStyle();
    const activeUserPreset = resetAll ? null : findUserFloatingLyricsPreset(base.preset);
    const uiTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    const touchesColor = 'primaryColor' in patch || 'subColor' in patch || 'bgColor' in patch;
    const seedColors = base.followThemeColors && (markCustom || touchesColor)
        ? effectiveFloatingLyricsColors(base, uiTheme)
        : {};
    const merged = {
        ...base,
        ...seedColors,
        ...patch,
    };
    if (markCustom && !('preset' in patch)) {
        merged.preset = activeUserPreset ? activeUserPreset.id : 'custom';
        if (touchesColor) {
            merged.followThemeColors = false;
        }
    }
    extension_settings[EXTENSION_KEY].floatingLyricsStyle = normalizeFloatingLyricsStyle(merged);
    saveSettingsDebounced();
    applyFloatingLyricsStyle();
    renderFloatingLyricsStyleControls();
}

function suggestedNewFloatingLyricsPresetName() {
    const existing = currentFloatingLyricsUserPresets();
    return uniqueFloatingLyricsPresetName(`我的方案 ${existing.length + 1}`, existing);
}

function openFloatingLyricsPresetNameEditor(mode = 'create', presetId = '') {
    const editor = element('nmcnativeFlNameEditor');
    const input = element('nmcnativeFlNameInput');
    const confirmBtn = element('nmcnativeFlNameConfirm');
    if (!editor || !input) {
        return;
    }
    clearFloatingLyricsDeleteConfirm();
    state.flPresetEditorMode = mode;
    state.flPresetEditingId = presetId;
    if (mode === 'rename') {
        const target = findUserFloatingLyricsPreset(presetId);
        if (!target) {
            return;
        }
        input.value = target.name;
        if (confirmBtn) {
            confirmBtn.textContent = '改名';
        }
    } else {
        input.value = suggestedNewFloatingLyricsPresetName();
        if (confirmBtn) {
            confirmBtn.textContent = '保存';
        }
    }
    editor.hidden = false;
    input.focus();
    input.select();
}

function closeFloatingLyricsPresetNameEditor() {
    state.flPresetEditorMode = '';
    state.flPresetEditingId = '';
    const editor = element('nmcnativeFlNameEditor');
    if (editor) {
        editor.hidden = true;
    }
}

function saveCurrentAsUserFloatingLyricsPreset(rawName) {
    const userPresets = currentFloatingLyricsUserPresets();
    if (userPresets.length >= MAX_FLOATING_LYRICS_USER_PRESETS) {
        setMessage(`最多可保存 ${MAX_FLOATING_LYRICS_USER_PRESETS} 套歌词美化方案，请先删除不常用的方案。`, 'warning');
        return null;
    }
    const style = currentFloatingLyricsStyle();
    const uiTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    const resolvedColors = style.followThemeColors
        ? effectiveFloatingLyricsColors(style, uiTheme)
        : {};
    let id = generateFloatingLyricsPresetId();
    while (userPresets.some(item => item.id === id)) {
        id = generateFloatingLyricsPresetId();
    }
    const name = uniqueFloatingLyricsPresetName(
        rawName || suggestedNewFloatingLyricsPresetName(),
        userPresets,
    );
    const snapshot = floatingLyricsStyleSnapshot({
        ...style,
        ...resolvedColors,
    });
    const entry = { id, name, style: snapshot };
    userPresets.push(entry);
    extension_settings[EXTENSION_KEY].floatingLyricsStyle = normalizeFloatingLyricsStyle({
        ...snapshot,
        preset: id,
    });
    saveSettingsDebounced();
    applyFloatingLyricsStyle();
    renderFloatingLyricsStyleControls();
    globalThis.toastr?.success?.(`已保存歌词方案「${name}」`);
    return entry;
}

function overwriteActiveUserFloatingLyricsPreset() {
    const style = currentFloatingLyricsStyle();
    const target = findUserFloatingLyricsPreset(style.preset);
    if (!target) {
        return;
    }
    target.style = floatingLyricsStyleSnapshot(style);
    saveSettingsDebounced();
    renderFloatingLyricsStyleControls();
    globalThis.toastr?.success?.(`已更新歌词方案「${target.name}」`);
}

function renameUserFloatingLyricsPreset(presetId, rawName) {
    const target = findUserFloatingLyricsPreset(presetId);
    if (!target) {
        return;
    }
    const nextName = uniqueFloatingLyricsPresetName(
        rawName || target.name,
        currentFloatingLyricsUserPresets(),
        target.id,
    );
    target.name = nextName;
    saveSettingsDebounced();
    renderFloatingLyricsStyleControls();
    globalThis.toastr?.success?.(`方案已重命名为「${nextName}」`);
}

function submitFloatingLyricsPresetNameEditor() {
    const input = element('nmcnativeFlNameInput');
    const rawName = input?.value.trim() || '';
    const mode = state.flPresetEditorMode;
    const targetId = state.flPresetEditingId;
    closeFloatingLyricsPresetNameEditor();
    if (mode === 'rename' && targetId) {
        renameUserFloatingLyricsPreset(targetId, rawName);
    } else {
        saveCurrentAsUserFloatingLyricsPreset(rawName);
    }
}

function handleDeleteActiveUserFloatingLyricsPreset() {
    const style = currentFloatingLyricsStyle();
    const target = findUserFloatingLyricsPreset(style.preset);
    if (!target) {
        return;
    }
    if (state.flPresetDeleteConfirmId !== target.id) {
        clearFloatingLyricsDeleteConfirm();
        state.flPresetDeleteConfirmId = target.id;
        renderFloatingLyricsStyleControls();
        state.flPresetDeleteConfirmTimer = window.setTimeout(() => {
            state.flPresetDeleteConfirmId = '';
            state.flPresetDeleteConfirmTimer = null;
            renderFloatingLyricsStyleControls();
        }, 3200);
        return;
    }
    const removedName = target.name;
    clearFloatingLyricsDeleteConfirm();
    closeFloatingLyricsPresetNameEditor();
    extension_settings[EXTENSION_KEY].floatingLyricsCustomPresets = currentFloatingLyricsUserPresets()
        .filter(item => item.id !== target.id);
    extension_settings[EXTENSION_KEY].floatingLyricsStyle = normalizeFloatingLyricsStyle({
        ...style,
        preset: 'custom',
    });
    saveSettingsDebounced();
    renderFloatingLyricsStyleControls();
    globalThis.toastr?.info?.(`已删除歌词方案「${removedName}」`);
}

function exportUserFloatingLyricsPresets() {
    const presets = currentFloatingLyricsUserPresets();
    if (!presets.length) {
        return;
    }
    downloadJson('网易云悬浮歌词美化方案.json', {
        format: FLOATING_LYRICS_PRESET_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        presets: presets.map(item => ({
            name: item.name,
            style: floatingLyricsStyleSnapshot(item.style),
        })),
    });
}

async function importUserFloatingLyricsPresetsFromFile(file) {
    if (!file) {
        return;
    }
    const text = await file.text();
    const { presets, imported } = parseImportedFloatingLyricsPresets(
        text,
        currentFloatingLyricsUserPresets(),
    );
    extension_settings[EXTENSION_KEY].floatingLyricsCustomPresets = presets;
    const latest = imported[imported.length - 1];
    if (latest) {
        extension_settings[EXTENSION_KEY].floatingLyricsStyle = normalizeFloatingLyricsStyle({
            ...latest.style,
            preset: latest.id,
        });
    }
    saveSettingsDebounced();
    applyFloatingLyricsStyle();
    renderFloatingLyricsStyleControls();
    globalThis.toastr?.success?.(`已导入 ${imported.length} 套歌词美化方案`);
}

function activateSettingsSubtab(subtab) {
    const selected = ['account', 'ai', 'ui', 'lyrics', 'prompts'].includes(subtab) ? subtab : 'account';
    state.settingsSubtab = selected;
    document.querySelectorAll('[data-nmcnative-settings-tab]').forEach(btn => {
        const active = btn.dataset.nmcnativeSettingsTab === selected;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-nmcnative-settings-panel]').forEach(panel => {
        panel.dataset.active = String(panel.dataset.nmcnativeSettingsPanel === selected);
    });
}

function openFloatingLyricsStylePanel() {
    if (!panelVisible()) {
        setFloatingWindowOpen(true);
    }
    activateSettingsSubtab('lyrics');
    activateTab('account', { userInitiated: true });
}

function bindFloatingLyricsStyleEvents() {
    element('nmcnativeFloatingLyricsQuick')?.addEventListener('change', event => {
        setFloatingLyrics(event.target.checked);
    });
    element('nmcnativeFloatingLyricsLock')?.addEventListener('change', event => {
        setFloatingLyricsLocked(event.target.checked, { notify: true });
    });
    element('nmcnativeFloatingLyricsSingleLine')?.addEventListener('change', event => {
        setFloatingLyricsSingleLine(event.target.checked, { notify: true });
    });
    element('nmcnativeFlResetPos')?.addEventListener('click', () => {
        resetFloatingLyricsPosition({ notify: true });
    });
    element('nmcnativeFlReset')?.addEventListener('click', () => {
        clearFloatingLyricsDeleteConfirm();
        closeFloatingLyricsPresetNameEditor();
        updateFloatingLyricsStyle({}, { resetAll: true });
    });
    element('nmcnativeFlSaveNewBtn')?.addEventListener('click', () => {
        if (state.flPresetEditorMode === 'create' && !element('nmcnativeFlNameEditor')?.hidden) {
            closeFloatingLyricsPresetNameEditor();
            return;
        }
        openFloatingLyricsPresetNameEditor('create');
    });
    element('nmcnativeFlNameConfirm')?.addEventListener('click', () => {
        submitFloatingLyricsPresetNameEditor();
    });
    element('nmcnativeFlNameCancel')?.addEventListener('click', () => {
        closeFloatingLyricsPresetNameEditor();
    });
    element('nmcnativeFlNameInput')?.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitFloatingLyricsPresetNameEditor();
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeFloatingLyricsPresetNameEditor();
        }
    });
    element('nmcnativeFlUserUpdate')?.addEventListener('click', () => {
        overwriteActiveUserFloatingLyricsPreset();
    });
    element('nmcnativeFlUserRename')?.addEventListener('click', () => {
        const active = findUserFloatingLyricsPreset(currentFloatingLyricsStyle().preset);
        if (active) {
            openFloatingLyricsPresetNameEditor('rename', active.id);
        }
    });
    element('nmcnativeFlUserDelete')?.addEventListener('click', () => {
        handleDeleteActiveUserFloatingLyricsPreset();
    });
    element('nmcnativeFlExportPresets')?.addEventListener('click', () => {
        exportUserFloatingLyricsPresets();
    });
    element('nmcnativeFlImportPresets')?.addEventListener('click', () => {
        element('nmcnativeFlImportFile')?.click();
    });
    element('nmcnativeFlImportFile')?.addEventListener('change', event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) {
            return;
        }
        void importUserFloatingLyricsPresetsFromFile(file).catch(error => {
            setMessage(error?.message || '导入歌词美化方案失败', 'error');
        });
    });

    const bindColorPair = (pickerId, hexId, key) => {
        element(pickerId)?.addEventListener('input', event => {
            updateFloatingLyricsStyle({ [key]: event.target.value }, { markCustom: true });
        });
        const hexInput = element(hexId);
        hexInput?.addEventListener('input', event => {
            const raw = event.target.value.trim();
            if (/^#?[0-9a-fA-F]{6}$/.test(raw)) {
                updateFloatingLyricsStyle({ [key]: normalizeHexColor(raw) }, { markCustom: true });
            }
        });
        hexInput?.addEventListener('change', event => {
            const normalized = normalizeHexColor(event.target.value, currentFloatingLyricsStyle()[key]);
            event.target.value = normalized.toUpperCase();
            updateFloatingLyricsStyle({ [key]: normalized }, { markCustom: true });
        });
    };
    bindColorPair('nmcnativeFlPrimaryColor', 'nmcnativeFlPrimaryHex', 'primaryColor');
    bindColorPair('nmcnativeFlSubColor', 'nmcnativeFlSubHex', 'subColor');
    bindColorPair('nmcnativeFlBgColor', 'nmcnativeFlBgHex', 'bgColor');

    element('nmcnativeFlBgOpacity')?.addEventListener('input', event => {
        const bgOpacity = Number(event.target.value);
        updateFloatingLyricsStyle({ bgOpacity }, { markCustom: true });
    });
    element('nmcnativeFlBlur')?.addEventListener('input', event => {
        updateFloatingLyricsStyle({ backdropBlur: Number(event.target.value) }, { markCustom: true });
    });
    element('nmcnativeFlShowBorder')?.addEventListener('change', event => {
        updateFloatingLyricsStyle({ showBorder: event.target.checked }, { markCustom: true });
    });
    element('nmcnativeFlFontPreset')?.addEventListener('change', event => {
        updateFloatingLyricsStyle({ fontPreset: event.target.value }, { markCustom: true });
    });
    element('nmcnativeFlCustomFont')?.addEventListener('input', event => {
        updateFloatingLyricsStyle({ customFont: event.target.value, fontPreset: 'custom' }, { markCustom: true });
    });
    element('nmcnativeFlTextEffect')?.addEventListener('change', event => {
        updateFloatingLyricsStyle({ textEffect: event.target.value }, { markCustom: true });
    });
    element('nmcnativeFlFontWeight')?.addEventListener('change', event => {
        updateFloatingLyricsStyle({ fontWeight: event.target.value }, { markCustom: true });
    });
    element('nmcnativeFlTextAlign')?.addEventListener('change', event => {
        updateFloatingLyricsStyle({ textAlign: event.target.value }, { markCustom: true });
    });
    element('nmcnativeFlFontSize')?.addEventListener('input', event => {
        updateFloatingLyricsStyle({ fontSize: Number(event.target.value) }, { markCustom: true });
    });
    element('nmcnativeFlMaxWidth')?.addEventListener('input', event => {
        updateFloatingLyricsStyle({ maxWidth: Number(event.target.value) }, { markCustom: true });
    });
}

const DEFAULT_UI_THEME_STYLE = Object.freeze({
    preset: 'apple-light',
    accentColor: '#fa233b',
    bgColor: '#ffffff',
    inkColor: '#1d1d1f',
    bgOpacity: 94,
    backdropBlur: 30,
    borderRadius: 24,
    fontPreset: 'system',
    customFont: '',
    wallpaperUrl: '',
    syncFloatingBall: true,
    applyToDocked: false,
    customCss: '',
});

const UI_THEME_STYLE_PRESETS = Object.freeze([
    {
        id: 'apple-light',
        label: 'Apple 纯白',
        swatch: 'linear-gradient(135deg, #fa233b 0%, #ffffff 100%)',
        patch: {
            accentColor: '#fa233b',
            bgColor: '#ffffff',
            inkColor: '#1d1d1f',
            bgOpacity: 94,
            backdropBlur: 30,
            borderRadius: 24,
        },
    },
    {
        id: 'apple-dark',
        label: 'Apple 暗夜',
        swatch: 'linear-gradient(135deg, #ff375f 0%, #1a1a1d 100%)',
        patch: {
            accentColor: '#ff375f',
            bgColor: '#1a1a1d',
            inkColor: '#f5f5f7',
            bgOpacity: 94,
            backdropBlur: 30,
            borderRadius: 24,
        },
    },
    {
        id: 'spotify',
        label: 'Spotify 黑绿',
        swatch: 'linear-gradient(135deg, #1ed760 0%, #121212 100%)',
        patch: {
            accentColor: '#1ed760',
            bgColor: '#121212',
            inkColor: '#f5f5f7',
            bgOpacity: 95,
            backdropBlur: 26,
            borderRadius: 20,
        },
    },
    {
        id: 'sakura',
        label: '樱粉雾玻璃',
        swatch: 'linear-gradient(135deg, #ec4899 0%, #fff4f8 100%)',
        patch: {
            accentColor: '#ec4899',
            bgColor: '#fff4f8',
            inkColor: '#2d1a24',
            bgOpacity: 90,
            backdropBlur: 30,
            borderRadius: 26,
        },
    },
    {
        id: 'aurora',
        label: '深海极光',
        swatch: 'linear-gradient(135deg, #38bdf8 0%, #0f172a 100%)',
        patch: {
            accentColor: '#38bdf8',
            bgColor: '#0f172a',
            inkColor: '#f1f5f9',
            bgOpacity: 91,
            backdropBlur: 30,
            borderRadius: 24,
        },
    },
    {
        id: 'latte',
        label: '暖咖唱片',
        swatch: 'linear-gradient(135deg, #c2410c 0%, #f6f1e7 100%)',
        patch: {
            accentColor: '#c2410c',
            bgColor: '#f6f1e7',
            inkColor: '#29221c',
            bgOpacity: 94,
            backdropBlur: 24,
            borderRadius: 22,
        },
        recommendedFont: 'song',
    },
]);

const UI_THEME_PRESET_FORMAT = 'nmc-ui-theme-presets';
const MAX_UI_USER_PRESETS = 30;
const UI_THEME_CUSTOM_CSS_MAX_CHARS = 8000;
const UI_THEME_WALLPAPER_MAX_CHARS = 350000;
const UI_THEME_STYLE_COMPARE_KEYS = Object.freeze([
    'accentColor',
    'bgColor',
    'inkColor',
    'bgOpacity',
    'backdropBlur',
    'borderRadius',
    'fontPreset',
    'customFont',
    'wallpaperUrl',
    'syncFloatingBall',
    'applyToDocked',
    'customCss',
]);

function isUserUiPresetId(value) {
    return typeof value === 'string' && /^user-ui-[a-z0-9_-]{1,36}$/i.test(value);
}

function generateUiPresetId() {
    return `user-ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function sanitizeUiWallpaperUrl(value) {
    const raw = String(value ?? '').trim().slice(0, UI_THEME_WALLPAPER_MAX_CHARS);
    if (!raw) {
        return '';
    }
    if (/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i.test(raw)) {
        return raw;
    }
    if (/[\u0000-\u001f"'\\();<>`]/.test(raw) || raw.length > 2048) {
        return '';
    }
    if (raw.startsWith('/') && !raw.startsWith('//')) {
        return raw;
    }
    try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'https:') {
            return parsed.toString();
        }
        if (parsed.protocol === 'http:') {
            const host = parsed.hostname.toLowerCase();
            if (
                host === 'localhost'
                || host === '127.0.0.1'
                || host.startsWith('192.168.')
                || host.startsWith('10.')
                || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)
                || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
            ) {
                return parsed.toString();
            }
        }
    } catch {
        // Reject malformed or unsafe URLs.
    }
    return '';
}

function sanitizeUiCustomCss(value) {
    return String(value ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .replace(/<\/?style\b[^>]*>/gi, '')
        .replace(/@import\b[^;{}]*(?:;|$)/gi, '')
        .replace(/expression\s*\(/gi, 'noop(')
        .replace(/javascript\s*:/gi, '')
        .replace(/(?:-moz-binding|behavior)\s*:/gi, '/*blocked*/:')
        .slice(0, UI_THEME_CUSTOM_CSS_MAX_CHARS)
        .trim();
}

function mixRgb(colorA, colorB, weightB = 0.5) {
    const w = Math.min(1, Math.max(0, Number(weightB) || 0));
    return {
        r: Math.round(colorA.r * (1 - w) + colorB.r * w),
        g: Math.round(colorA.g * (1 - w) + colorB.g * w),
        b: Math.round(colorA.b * (1 - w) + colorB.b * w),
    };
}

function rgbToHex(rgb) {
    const toHex = num => Math.min(255, Math.max(0, Math.round(num))).toString(16).padStart(2, '0');
    return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

function normalizeUiThemeStyle(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const validPresetIds = new Set([...UI_THEME_STYLE_PRESETS.map(item => item.id), 'custom']);
    const preset = validPresetIds.has(src.preset) || isUserUiPresetId(src.preset)
        ? src.preset
        : DEFAULT_UI_THEME_STYLE.preset;
    const fontPreset = Object.prototype.hasOwnProperty.call(FLOATING_LYRICS_FONT_PRESETS, src.fontPreset)
        ? src.fontPreset
        : DEFAULT_UI_THEME_STYLE.fontPreset;
    return {
        preset,
        accentColor: normalizeHexColor(src.accentColor, DEFAULT_UI_THEME_STYLE.accentColor),
        bgColor: normalizeHexColor(src.bgColor, DEFAULT_UI_THEME_STYLE.bgColor),
        inkColor: normalizeHexColor(src.inkColor, DEFAULT_UI_THEME_STYLE.inkColor),
        bgOpacity: clampInt(src.bgOpacity, 35, 100, DEFAULT_UI_THEME_STYLE.bgOpacity),
        backdropBlur: clampInt(src.backdropBlur, 0, 40, DEFAULT_UI_THEME_STYLE.backdropBlur),
        borderRadius: clampInt(src.borderRadius, 0, 32, DEFAULT_UI_THEME_STYLE.borderRadius),
        fontPreset,
        customFont: sanitizeCustomFontFamily(src.customFont),
        wallpaperUrl: sanitizeUiWallpaperUrl(src.wallpaperUrl),
        syncFloatingBall: typeof src.syncFloatingBall === 'boolean'
            ? src.syncFloatingBall
            : DEFAULT_UI_THEME_STYLE.syncFloatingBall,
        applyToDocked: typeof src.applyToDocked === 'boolean'
            ? src.applyToDocked
            : DEFAULT_UI_THEME_STYLE.applyToDocked,
        customCss: sanitizeUiCustomCss(src.customCss),
    };
}

function uiThemeStyleSnapshot(rawStyle) {
    const normalized = normalizeUiThemeStyle(rawStyle);
    const snapshot = {};
    for (const key of UI_THEME_STYLE_COMPARE_KEYS) {
        snapshot[key] = normalized[key];
    }
    return snapshot;
}

function uiThemeStylesMatch(left, right) {
    const a = uiThemeStyleSnapshot(left);
    const b = uiThemeStyleSnapshot(right);
    return UI_THEME_STYLE_COMPARE_KEYS.every(key => a[key] === b[key]);
}

function buildUiThemePresetSwatch(rawStyle) {
    const style = normalizeUiThemeStyle(rawStyle);
    return `linear-gradient(135deg, ${style.accentColor} 0%, ${style.bgColor} 100%)`;
}

function computeUiThemeCssVars(rawStyle) {
    const style = normalizeUiThemeStyle(rawStyle);
    const bgRgb = hexToRgb(style.bgColor);
    const inkRgb = hexToRgb(style.inkColor);
    const accentRgb = hexToRgb(style.accentColor);
    const bgLum = (0.299 * bgRgb.r + 0.587 * bgRgb.g + 0.114 * bgRgb.b) / 255;
    const inkLum = (0.299 * inkRgb.r + 0.587 * inkRgb.g + 0.114 * inkRgb.b) / 255;
    const isDark = bgLum < 0.5;
    const alpha = Number((style.bgOpacity / 100).toFixed(3));
    const headerAlpha = Number(Math.max(0.42, Math.min(0.92, alpha - 0.14)).toFixed(3));
    const tabAlpha = Number(Math.max(0.52, Math.min(0.96, alpha - 0.04)).toFixed(3));
    const ballAlpha = Number(Math.max(0.6, Math.min(0.96, alpha)).toFixed(3));

    const subRgb = mixRgb(inkRgb, bgRgb, 0.42);
    const mutedRgb = mixRgb(inkRgb, bgRgb, 0.62);
    const tabIdleRgb = mixRgb(inkRgb, bgRgb, 0.48);
    const hoverInkRgb = mixRgb(inkRgb, isDark ? { r: 255, g: 255, b: 255 } : { r: 0, g: 0, b: 0 }, 0.14);
    const elevatedRgb = mixRgb(bgRgb, { r: 255, g: 255, b: 255 }, isDark ? 0.08 : 0.6);
    const artStartRgb = mixRgb(bgRgb, inkRgb, isDark ? 0.1 : 0.06);
    const artEndRgb = mixRgb(bgRgb, inkRgb, isDark ? 0.04 : 0.12);
    const accentLightRgb = mixRgb(accentRgb, { r: 255, g: 255, b: 255 }, 0.28);

    const canvasCss = `rgba(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b}, ${alpha})`;
    const winBgCss = style.wallpaperUrl
        ? `linear-gradient(${canvasCss}, ${canvasCss}), url("${style.wallpaperUrl}")`
        : canvasCss;
    const blurCss = style.backdropBlur > 0
        ? `blur(${style.backdropBlur}px) saturate(185%)`
        : 'none';
    const discRadius = Math.max(0, Math.round(style.borderRadius * 0.82));

    return {
        isDark,
        style,
        vars: {
            '--nmc-ink': style.inkColor,
            '--nmc-ink-fg': inkLum > 0.55 ? '#151517' : '#ffffff',
            '--nmc-ink-hover': rgbToHex(hoverInkRgb),
            '--nmc-sub': rgbToHex(subRgb),
            '--nmc-muted': rgbToHex(mutedRgb),
            '--nmc-rose': style.accentColor,
            '--nmc-rose-soft': `rgba(${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b}, ${isDark ? 0.15 : 0.095})`,
            '--nmc-hero-glow': `rgba(${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b}, ${isDark ? 0.12 : 0.075})`,
            '--nmc-ok-text': isDark ? '#4cd964' : '#177a32',
            '--nmc-warn-text': isDark ? '#ffb340' : '#9e5800',
            '--nmc-err-text': isDark ? '#ff6961' : '#c92a20',
            '--nmc-canvas': canvasCss,
            '--nmc-win-bg': winBgCss,
            '--nmc-win-blur': blurCss,
            '--nmc-win-radius': `${style.borderRadius}px`,
            '--nmc-disc-radius': `${discRadius}px`,
            '--nmc-shell-border': isDark
                ? 'rgba(255, 255, 255, 0.10)'
                : 'rgba(15, 23, 42, 0.09)',
            '--nmc-shell-shadow': isDark
                ? '0 32px 76px -14px rgba(0, 0, 0, .7), 0 4px 18px rgba(0, 0, 0, .36)'
                : '0 28px 68px -14px rgba(15, 23, 42, .24), 0 4px 16px rgba(15, 23, 42, .08)',
            '--nmc-header-bg': `rgba(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b}, ${headerAlpha})`,
            '--nmc-tabbar-bg': `rgba(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b}, ${tabAlpha})`,
            '--nmc-tab-idle': rgbToHex(tabIdleRgb),
            '--nmc-fill': isDark
                ? 'rgba(255, 255, 255, 0.09)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.065)`,
            '--nmc-fill-hover': isDark
                ? 'rgba(255, 255, 255, 0.145)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.11)`,
            '--nmc-subtle': isDark
                ? 'rgba(255, 255, 255, 0.048)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.036)`,
            '--nmc-elevated': rgbToHex(elevatedRgb),
            '--nmc-focus-bg': isDark ? 'rgba(255, 255, 255, 0.12)' : '#ffffff',
            '--nmc-focus-border': `rgba(${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b}, 0.42)`,
            '--nmc-focus-ring': `rgba(${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b}, 0.10)`,
            '--nmc-ring-gap': style.bgColor,
            '--nmc-placeholder-art': `linear-gradient(145deg, ${rgbToHex(artStartRgb)} 0%, ${rgbToHex(artEndRgb)} 100%)`,
            '--nmc-placeholder-fg': rgbToHex(mutedRgb),
            '--nmc-seek-fill': style.accentColor,
            '--nmc-seek-track': isDark
                ? 'rgba(255, 255, 255, 0.15)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.13)`,
            '--nmc-seek-track-hover': isDark
                ? 'rgba(255, 255, 255, 0.22)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.20)`,
            '--nmc-lyric-dim': `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.30)`,
            '--nmc-avatar-bg': isDark
                ? 'rgba(255, 255, 255, 0.12)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.10)`,
            '--nmc-dot-offline': isDark
                ? 'rgba(255, 255, 255, 0.24)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.22)`,
            '--nmc-hairline': isDark
                ? 'rgba(255, 255, 255, 0.085)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.09)`,
            '--nmc-hairline-strong': isDark
                ? 'rgba(255, 255, 255, 0.13)'
                : `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.14)`,
            '--nmc-font': resolveFloatingLyricsFontStack(style),
            '--nmc-ball-bg': `rgba(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b}, ${ballAlpha})`,
            '--nmc-ball-cover-bg': `linear-gradient(145deg, ${rgbToHex(accentLightRgb)} 0%, ${style.accentColor} 100%)`,
        },
    };
}

function normalizeUiUserPresets(rawList) {
    if (!Array.isArray(rawList)) {
        return [];
    }
    const normalized = [];
    const seenIds = new Set();
    for (const raw of rawList) {
        if (!raw || typeof raw !== 'object') {
            continue;
        }
        if (normalized.length >= MAX_UI_USER_PRESETS) {
            break;
        }
        const id = isUserUiPresetId(raw.id) && !seenIds.has(raw.id)
            ? raw.id
            : generateUiPresetId();
        seenIds.add(id);
        const name = uniqueFloatingLyricsPresetName(raw.name || '我的界面', normalized);
        const styleSource = raw.style && typeof raw.style === 'object' ? raw.style : raw;
        normalized.push({
            id,
            name,
            style: uiThemeStyleSnapshot(styleSource),
        });
    }
    return normalized;
}

function parseImportedUiPresets(text, existingPresets = []) {
    let data;
    try {
        data = JSON.parse(String(text || ''));
    } catch {
        throw new Error('文件不是有效的 JSON');
    }
    if (data?.format && data.format !== UI_THEME_PRESET_FORMAT) {
        throw new Error('这不是本插件的界面主题美化方案文件');
    }
    const rawItems = Array.isArray(data)
        ? data
        : Array.isArray(data?.presets)
            ? data.presets
            : data?.style || data?.accentColor
                ? [data]
                : [];
    if (!rawItems.length) {
        throw new Error('文件中没有可导入的界面美化方案');
    }
    const combined = [...normalizeUiUserPresets(existingPresets)];
    const imported = [];
    for (const item of rawItems) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        if (combined.length >= MAX_UI_USER_PRESETS) {
            break;
        }
        let id = generateUiPresetId();
        while (combined.some(entry => entry.id === id)) {
            id = generateUiPresetId();
        }
        const name = uniqueFloatingLyricsPresetName(item.name || '导入界面', combined);
        const styleSource = item.style && typeof item.style === 'object' ? item.style : item;
        const entry = {
            id,
            name,
            style: uiThemeStyleSnapshot(styleSource),
        };
        combined.push(entry);
        imported.push(entry);
    }
    if (!imported.length) {
        throw new Error(`最多只能保存 ${MAX_UI_USER_PRESETS} 套界面方案，请先删除旧方案后再导入`);
    }
    return { presets: combined, imported };
}

function currentUiUserPresets() {
    extension_settings[EXTENSION_KEY] ||= {};
    if (!Array.isArray(extension_settings[EXTENSION_KEY].uiCustomPresets)) {
        extension_settings[EXTENSION_KEY].uiCustomPresets = [];
    }
    return extension_settings[EXTENSION_KEY].uiCustomPresets;
}

function findUserUiPreset(presetId) {
    if (!isUserUiPresetId(presetId)) {
        return null;
    }
    return currentUiUserPresets().find(item => item.id === presetId) || null;
}

function currentUiThemeStyle() {
    extension_settings[EXTENSION_KEY] ||= {};
    const normalized = normalizeUiThemeStyle(extension_settings[EXTENSION_KEY].uiStyle);
    if (isUserUiPresetId(normalized.preset) && !findUserUiPreset(normalized.preset)) {
        normalized.preset = 'custom';
    }
    extension_settings[EXTENSION_KEY].uiStyle = normalized;
    return extension_settings[EXTENSION_KEY].uiStyle;
}

function applyUiVarsToNode(node, vars) {
    if (!node || !vars) {
        return;
    }
    for (const [prop, val] of Object.entries(vars)) {
        node.style.setProperty(prop, val);
    }
}

function clearUiVarsFromNode(node, vars) {
    if (!node || !vars) {
        return;
    }
    for (const prop of Object.keys(vars)) {
        node.style.removeProperty(prop);
    }
}

function syncUserCustomCssTag(cssText) {
    const cleaned = sanitizeUiCustomCss(cssText);
    let tag = element('nmcnativeUserCustomCss');
    if (!cleaned) {
        tag?.remove();
        return;
    }
    if (!tag) {
        tag = document.createElement('style');
        tag.id = 'nmcnativeUserCustomCss';
        document.head.append(tag);
    }
    if (tag.textContent !== cleaned) {
        tag.textContent = cleaned;
    }
}

function applyUiThemeStyle({ persist = true } = {}) {
    const style = currentUiThemeStyle();
    const computed = computeUiThemeCssVars(style);
    const derivedTheme = computed.isDark ? 'dark' : 'light';
    if (extension_settings[EXTENSION_KEY]) {
        extension_settings[EXTENSION_KEY].uiTheme = derivedTheme;
        if (persist) {
            saveSettingsDebounced();
        }
    }
    syncThemeNodes(derivedTheme);

    const win = element('nmcnativeFloatingWindow');
    if (win) {
        win.style.colorScheme = derivedTheme;
        applyUiVarsToNode(win, computed.vars);
    }

    const ball = element('nmcnativeFloatingBall');
    if (ball) {
        if (style.syncFloatingBall) {
            ball.dataset.customUi = 'true';
            applyUiVarsToNode(ball, computed.vars);
        } else {
            delete ball.dataset.customUi;
            clearUiVarsFromNode(ball, computed.vars);
        }
    }

    const dockedCore = document.querySelector('#netease-music-companion-native #nmcnativeDockedHost > .nmcnative-app-core')
        || (element('nmcnativeAppCore')?.parentElement?.id === 'nmcnativeDockedHost' ? element('nmcnativeAppCore') : null);
    const anyCore = element('nmcnativeAppCore');
    if (anyCore) {
        if (style.applyToDocked) {
            anyCore.dataset.customDocked = 'true';
            applyUiVarsToNode(anyCore, computed.vars);
        } else {
            delete anyCore.dataset.customDocked;
            clearUiVarsFromNode(anyCore, computed.vars);
        }
    } else if (dockedCore && !style.applyToDocked) {
        delete dockedCore.dataset.customDocked;
        clearUiVarsFromNode(dockedCore, computed.vars);
    }

    syncUserCustomCssTag(style.customCss);
    applyFloatingLyricsStyle();
    renderFloatingLyricsStyleControls();
    renderUiThemeStyleControls();
}

function clearUiPresetDeleteConfirm() {
    state.uiPresetDeleteConfirmId = '';
    if (state.uiPresetDeleteConfirmTimer) {
        window.clearTimeout(state.uiPresetDeleteConfirmTimer);
        state.uiPresetDeleteConfirmTimer = null;
    }
}

function createUiThemePreviewCard({ id, label, accentColor, bgColor, inkColor, isUser = false, active = false, onClick }) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'nmcnative-theme-card';
    card.classList.toggle('active', active);
    if (isUser) {
        card.dataset.uiUserPreset = id;
    } else {
        card.dataset.uiPreset = id;
    }
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(active));
    card.title = label;

    const preview = document.createElement('span');
    preview.className = 'nmcnative-theme-mini';
    preview.setAttribute('aria-hidden', 'true');
    const bgRgb = hexToRgb(bgColor);
    const inkRgb = hexToRgb(inkColor);
    const accRgb = hexToRgb(accentColor);
    const dark = (0.299 * bgRgb.r + 0.587 * bgRgb.g + 0.114 * bgRgb.b) / 255 < 0.5;
    preview.style.background = bgColor;
    preview.style.borderColor = dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.09)';

    const cover = document.createElement('span');
    cover.className = 'nmcnative-theme-mini-cover';
    cover.style.background = `rgba(${accRgb.r}, ${accRgb.g}, ${accRgb.b}, ${dark ? 0.24 : 0.16})`;
    cover.style.color = accentColor;

    const lines = document.createElement('span');
    lines.className = 'nmcnative-theme-mini-lines';
    const l1 = document.createElement('i');
    l1.style.background = `rgba(${inkRgb.r}, ${inkRgb.g}, ${inkRgb.b}, 0.82)`;
    const l2 = document.createElement('i');
    l2.style.background = accentColor;
    lines.append(l1, l2);

    const playDot = document.createElement('span');
    playDot.className = 'nmcnative-theme-mini-dot';
    playDot.style.background = accentColor;

    preview.append(cover, lines, playDot);

    const caption = document.createElement('span');
    caption.className = 'nmcnative-theme-card-name';
    caption.textContent = label;

    card.append(preview, caption);
    card.addEventListener('click', onClick);
    return card;
}

function renderUiThemeGallery() {
    const container = element('nmcnativeUiPresets');
    const exportBtn = element('nmcnativeUiExportPresets');
    if (!container) {
        return;
    }
    const style = currentUiThemeStyle();
    const userPresets = currentUiUserPresets();
    if (exportBtn) {
        exportBtn.hidden = userPresets.length === 0;
    }
    container.replaceChildren();

    for (const preset of UI_THEME_STYLE_PRESETS) {
        container.append(createUiThemePreviewCard({
            id: preset.id,
            label: preset.label,
            accentColor: preset.patch.accentColor,
            bgColor: preset.patch.bgColor,
            inkColor: preset.patch.inkColor,
            isUser: false,
            active: style.preset === preset.id,
            onClick: () => {
                clearUiPresetDeleteConfirm();
                closeUiPresetNameEditor();
                const current = currentUiThemeStyle();
                const nextPatch = {
                    ...preset.patch,
                    preset: preset.id,
                };
                if (preset.recommendedFont && current.fontPreset === 'system') {
                    nextPatch.fontPreset = preset.recommendedFont;
                }
                updateUiThemeStyle(nextPatch);
            },
        }));
    }

    for (const preset of userPresets) {
        container.append(createUiThemePreviewCard({
            id: preset.id,
            label: preset.name,
            accentColor: preset.style.accentColor,
            bgColor: preset.style.bgColor,
            inkColor: preset.style.inkColor,
            isUser: true,
            active: style.preset === preset.id,
            onClick: () => {
                clearUiPresetDeleteConfirm();
                closeUiPresetNameEditor();
                updateUiThemeStyle({
                    ...preset.style,
                    preset: preset.id,
                });
            },
        }));
    }
}

function renderUiThemeStyleControls() {
    renderUiThemeGallery();
    const style = currentUiThemeStyle();

    const activeUserPreset = findUserUiPreset(style.preset);
    const userActions = element('nmcnativeUiUserActions');
    const userState = element('nmcnativeUiUserState');
    const updateBtn = element('nmcnativeUiUserUpdate');
    const deleteBtn = element('nmcnativeUiUserDelete');
    if (userActions) {
        if (activeUserPreset) {
            const modified = !uiThemeStylesMatch(style, activeUserPreset.style);
            userActions.hidden = false;
            if (userState) {
                userState.textContent = modified
                    ? `${activeUserPreset.name} · 已改动`
                    : `已选：${activeUserPreset.name}`;
                userState.dataset.modified = String(modified);
            }
            if (updateBtn) {
                updateBtn.hidden = !modified;
            }
            if (deleteBtn) {
                const confirming = state.uiPresetDeleteConfirmId === activeUserPreset.id;
                deleteBtn.textContent = confirming ? '确认删除' : '删除';
                deleteBtn.dataset.confirming = String(confirming);
            }
        } else {
            userActions.hidden = true;
            if (state.uiPresetDeleteConfirmId) {
                clearUiPresetDeleteConfirm();
            }
        }
    }

    const colorBindings = [
        ['nmcnativeUiAccentColor', 'nmcnativeUiAccentHex', style.accentColor],
        ['nmcnativeUiBgColor', 'nmcnativeUiBgHex', style.bgColor],
        ['nmcnativeUiInkColor', 'nmcnativeUiInkHex', style.inkColor],
    ];
    for (const [pickerId, hexId, hexValue] of colorBindings) {
        const picker = element(pickerId);
        if (picker) {
            picker.value = hexValue;
        }
        const hexInput = element(hexId);
        if (hexInput && document.activeElement !== hexInput) {
            hexInput.value = hexValue.toUpperCase();
        }
    }

    const opacitySlider = element('nmcnativeUiBgOpacity');
    if (opacitySlider) {
        opacitySlider.value = String(style.bgOpacity);
    }
    setText('nmcnativeUiBgOpacityVal', `${style.bgOpacity}%`);

    const blurSlider = element('nmcnativeUiBlur');
    if (blurSlider) {
        blurSlider.value = String(style.backdropBlur);
    }
    setText('nmcnativeUiBlurVal', `${style.backdropBlur}px`);

    const radiusSlider = element('nmcnativeUiRadius');
    if (radiusSlider) {
        radiusSlider.value = String(style.borderRadius);
    }
    setText('nmcnativeUiRadiusVal', `${style.borderRadius}px`);

    const fontSelect = element('nmcnativeUiFontPreset');
    if (fontSelect) {
        fontSelect.value = style.fontPreset;
    }
    const customFontField = element('nmcnativeUiCustomFontField');
    if (customFontField) {
        customFontField.hidden = style.fontPreset !== 'custom';
    }
    const customFontInput = element('nmcnativeUiCustomFont');
    if (customFontInput && document.activeElement !== customFontInput) {
        customFontInput.value = style.customFont;
    }

    const wallpaperState = element('nmcnativeUiWallpaperState');
    if (wallpaperState) {
        wallpaperState.textContent = style.wallpaperUrl
            ? (style.wallpaperUrl.startsWith('data:image/') ? '本地图片' : '网络图片')
            : '无';
    }
    const wallpaperInput = element('nmcnativeUiWallpaperUrl');
    if (wallpaperInput && document.activeElement !== wallpaperInput) {
        wallpaperInput.value = style.wallpaperUrl.startsWith('data:image/')
            ? ''
            : style.wallpaperUrl;
    }
    const clearWallpaperBtn = element('nmcnativeUiWallpaperClear');
    if (clearWallpaperBtn) {
        clearWallpaperBtn.hidden = !style.wallpaperUrl;
    }

    const syncBallBox = element('nmcnativeUiSyncBall');
    if (syncBallBox) {
        syncBallBox.checked = style.syncFloatingBall;
    }
    const applyDockedBox = element('nmcnativeUiApplyDocked');
    if (applyDockedBox) {
        applyDockedBox.checked = style.applyToDocked;
    }
    const customCssArea = element('nmcnativeUiCustomCss');
    if (customCssArea && document.activeElement !== customCssArea) {
        customCssArea.value = style.customCss;
    }
}

function updateUiThemeStyle(patch = {}, { markCustom = false, resetAll = false } = {}) {
    const base = resetAll ? { ...DEFAULT_UI_THEME_STYLE } : currentUiThemeStyle();
    const activeUserPreset = resetAll ? null : findUserUiPreset(base.preset);
    const merged = {
        ...base,
        ...patch,
    };
    if (markCustom && !('preset' in patch)) {
        merged.preset = activeUserPreset ? activeUserPreset.id : 'custom';
    }
    extension_settings[EXTENSION_KEY].uiStyle = normalizeUiThemeStyle(merged);
    applyUiThemeStyle({ persist: true });
}

function openUiThemeStylePanel() {
    if (!panelVisible()) {
        setFloatingWindowOpen(true);
    }
    activateSettingsSubtab('ui');
    activateTab('account', { userInitiated: true });
}

function suggestedNewUiPresetName() {
    const existing = currentUiUserPresets();
    return uniqueFloatingLyricsPresetName(`我的界面 ${existing.length + 1}`, existing);
}

function openUiPresetNameEditor(mode = 'create', presetId = '') {
    const editor = element('nmcnativeUiNameEditor');
    const input = element('nmcnativeUiNameInput');
    const confirmBtn = element('nmcnativeUiNameConfirm');
    if (!editor || !input) {
        return;
    }
    clearUiPresetDeleteConfirm();
    state.uiPresetEditorMode = mode;
    state.uiPresetEditingId = presetId;
    if (mode === 'rename') {
        const target = findUserUiPreset(presetId);
        if (!target) {
            return;
        }
        input.value = target.name;
        if (confirmBtn) {
            confirmBtn.textContent = '改名';
        }
    } else {
        input.value = suggestedNewUiPresetName();
        if (confirmBtn) {
            confirmBtn.textContent = '保存';
        }
    }
    editor.hidden = false;
    input.focus();
    input.select();
}

function closeUiPresetNameEditor() {
    state.uiPresetEditorMode = '';
    state.uiPresetEditingId = '';
    const editor = element('nmcnativeUiNameEditor');
    if (editor) {
        editor.hidden = true;
    }
}

function saveCurrentAsUserUiPreset(rawName) {
    const userPresets = currentUiUserPresets();
    if (userPresets.length >= MAX_UI_USER_PRESETS) {
        setMessage(`最多可保存 ${MAX_UI_USER_PRESETS} 套界面美化方案，请先删除旧方案。`, 'warning');
        return null;
    }
    const style = currentUiThemeStyle();
    let id = generateUiPresetId();
    while (userPresets.some(item => item.id === id)) {
        id = generateUiPresetId();
    }
    const name = uniqueFloatingLyricsPresetName(rawName || suggestedNewUiPresetName(), userPresets);
    const snapshot = uiThemeStyleSnapshot(style);
    const entry = { id, name, style: snapshot };
    userPresets.push(entry);
    extension_settings[EXTENSION_KEY].uiStyle = normalizeUiThemeStyle({
        ...snapshot,
        preset: id,
    });
    applyUiThemeStyle({ persist: true });
    globalThis.toastr?.success?.(`已保存界面方案「${name}」`);
    return entry;
}

function overwriteActiveUserUiPreset() {
    const style = currentUiThemeStyle();
    const target = findUserUiPreset(style.preset);
    if (!target) {
        return;
    }
    target.style = uiThemeStyleSnapshot(style);
    saveSettingsDebounced();
    renderUiThemeStyleControls();
    globalThis.toastr?.success?.(`已更新界面方案「${target.name}」`);
}

function renameUserUiPreset(presetId, rawName) {
    const target = findUserUiPreset(presetId);
    if (!target) {
        return;
    }
    const nextName = uniqueFloatingLyricsPresetName(
        rawName || target.name,
        currentUiUserPresets(),
        target.id,
    );
    target.name = nextName;
    saveSettingsDebounced();
    renderUiThemeStyleControls();
    globalThis.toastr?.success?.(`界面方案已重命名为「${nextName}」`);
}

function submitUiPresetNameEditor() {
    const input = element('nmcnativeUiNameInput');
    const rawName = input?.value.trim() || '';
    const mode = state.uiPresetEditorMode;
    const targetId = state.uiPresetEditingId;
    closeUiPresetNameEditor();
    if (mode === 'rename' && targetId) {
        renameUserUiPreset(targetId, rawName);
    } else {
        saveCurrentAsUserUiPreset(rawName);
    }
}

function handleDeleteActiveUserUiPreset() {
    const style = currentUiThemeStyle();
    const target = findUserUiPreset(style.preset);
    if (!target) {
        return;
    }
    if (state.uiPresetDeleteConfirmId !== target.id) {
        clearUiPresetDeleteConfirm();
        state.uiPresetDeleteConfirmId = target.id;
        renderUiThemeStyleControls();
        state.uiPresetDeleteConfirmTimer = window.setTimeout(() => {
            state.uiPresetDeleteConfirmId = '';
            state.uiPresetDeleteConfirmTimer = null;
            renderUiThemeStyleControls();
        }, 3200);
        return;
    }
    const removedName = target.name;
    clearUiPresetDeleteConfirm();
    closeUiPresetNameEditor();
    extension_settings[EXTENSION_KEY].uiCustomPresets = currentUiUserPresets()
        .filter(item => item.id !== target.id);
    extension_settings[EXTENSION_KEY].uiStyle = normalizeUiThemeStyle({
        ...style,
        preset: 'custom',
    });
    saveSettingsDebounced();
    renderUiThemeStyleControls();
    globalThis.toastr?.info?.(`已删除界面方案「${removedName}」`);
}

function exportUserUiPresets() {
    const presets = currentUiUserPresets();
    if (!presets.length) {
        return;
    }
    downloadJson('网易云界面美化方案.json', {
        format: UI_THEME_PRESET_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        presets: presets.map(item => ({
            name: item.name,
            style: uiThemeStyleSnapshot(item.style),
        })),
    });
}

async function importUserUiPresetsFromFile(file) {
    if (!file) {
        return;
    }
    const text = await file.text();
    const { presets, imported } = parseImportedUiPresets(text, currentUiUserPresets());
    extension_settings[EXTENSION_KEY].uiCustomPresets = presets;
    const latest = imported[imported.length - 1];
    if (latest) {
        extension_settings[EXTENSION_KEY].uiStyle = normalizeUiThemeStyle({
            ...latest.style,
            preset: latest.id,
        });
    }
    applyUiThemeStyle({ persist: true });
    globalThis.toastr?.success?.(`已导入 ${imported.length} 套界面美化方案`);
}

async function readLocalWallpaperAsDataUrl(file) {
    if (!file || !file.type.startsWith('image/')) {
        throw new Error('请选择图片文件');
    }
    const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取图片失败'));
        reader.readAsDataURL(file);
    });
    const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('无法解析所选图片'));
        image.src = dataUrl;
    });
    const maxEdge = 880;
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || 400) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 400) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        throw new Error('浏览器不支持压缩背景图');
    }
    ctx.drawImage(img, 0, 0, width, height);
    let compressed = canvas.toDataURL('image/webp', 0.82);
    if (!compressed.startsWith('data:image/webp')) {
        compressed = canvas.toDataURL('image/jpeg', 0.82);
    }
    if (compressed.length > UI_THEME_WALLPAPER_MAX_CHARS) {
        compressed = canvas.toDataURL('image/jpeg', 0.65);
    }
    return sanitizeUiWallpaperUrl(compressed);
}

function bindUiThemeStyleEvents() {
    document.querySelectorAll('[data-nmcnative-settings-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
            activateSettingsSubtab(btn.dataset.nmcnativeSettingsTab);
        });
    });
    element('nmcnativeUiReset')?.addEventListener('click', () => {
        clearUiPresetDeleteConfirm();
        closeUiPresetNameEditor();
        updateUiThemeStyle({}, { resetAll: true });
    });
    element('nmcnativeUiSaveNewBtn')?.addEventListener('click', () => {
        if (state.uiPresetEditorMode === 'create' && !element('nmcnativeUiNameEditor')?.hidden) {
            closeUiPresetNameEditor();
            return;
        }
        openUiPresetNameEditor('create');
    });
    element('nmcnativeUiNameConfirm')?.addEventListener('click', () => {
        submitUiPresetNameEditor();
    });
    element('nmcnativeUiNameCancel')?.addEventListener('click', () => {
        closeUiPresetNameEditor();
    });
    element('nmcnativeUiNameInput')?.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitUiPresetNameEditor();
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeUiPresetNameEditor();
        }
    });
    element('nmcnativeUiUserUpdate')?.addEventListener('click', () => {
        overwriteActiveUserUiPreset();
    });
    element('nmcnativeUiUserRename')?.addEventListener('click', () => {
        const active = findUserUiPreset(currentUiThemeStyle().preset);
        if (active) {
            openUiPresetNameEditor('rename', active.id);
        }
    });
    element('nmcnativeUiUserDelete')?.addEventListener('click', () => {
        handleDeleteActiveUserUiPreset();
    });
    element('nmcnativeUiExportPresets')?.addEventListener('click', () => {
        exportUserUiPresets();
    });
    element('nmcnativeUiImportPresets')?.addEventListener('click', () => {
        element('nmcnativeUiImportFile')?.click();
    });
    element('nmcnativeUiImportFile')?.addEventListener('change', event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) {
            return;
        }
        void importUserUiPresetsFromFile(file).catch(error => {
            setMessage(error?.message || '导入界面美化方案失败', 'error');
        });
    });

    const bindColorPair = (pickerId, hexId, key) => {
        element(pickerId)?.addEventListener('input', event => {
            updateUiThemeStyle({ [key]: event.target.value }, { markCustom: true });
        });
        const hexInput = element(hexId);
        hexInput?.addEventListener('input', event => {
            const raw = event.target.value.trim();
            if (/^#?[0-9a-fA-F]{6}$/.test(raw)) {
                updateUiThemeStyle({ [key]: normalizeHexColor(raw) }, { markCustom: true });
            }
        });
        hexInput?.addEventListener('change', event => {
            const normalized = normalizeHexColor(event.target.value, currentUiThemeStyle()[key]);
            event.target.value = normalized.toUpperCase();
            updateUiThemeStyle({ [key]: normalized }, { markCustom: true });
        });
    };
    bindColorPair('nmcnativeUiAccentColor', 'nmcnativeUiAccentHex', 'accentColor');
    bindColorPair('nmcnativeUiBgColor', 'nmcnativeUiBgHex', 'bgColor');
    bindColorPair('nmcnativeUiInkColor', 'nmcnativeUiInkHex', 'inkColor');

    element('nmcnativeUiBgOpacity')?.addEventListener('input', event => {
        updateUiThemeStyle({ bgOpacity: Number(event.target.value) }, { markCustom: true });
    });
    element('nmcnativeUiBlur')?.addEventListener('input', event => {
        updateUiThemeStyle({ backdropBlur: Number(event.target.value) }, { markCustom: true });
    });
    element('nmcnativeUiRadius')?.addEventListener('input', event => {
        updateUiThemeStyle({ borderRadius: Number(event.target.value) }, { markCustom: true });
    });
    element('nmcnativeUiFontPreset')?.addEventListener('change', event => {
        updateUiThemeStyle({ fontPreset: event.target.value }, { markCustom: true });
    });
    element('nmcnativeUiCustomFont')?.addEventListener('input', event => {
        updateUiThemeStyle({ customFont: event.target.value, fontPreset: 'custom' }, { markCustom: true });
    });

    element('nmcnativeUiWallpaperUrl')?.addEventListener('change', event => {
        const raw = event.target.value.trim();
        if (raw === '（已加载本地背景图片）') {
            return;
        }
        if (raw && !sanitizeUiWallpaperUrl(raw)) {
            setMessage('背景图片地址仅支持 https:// 图片链接、酒馆站内 / 路径，或点击「选图」上传本地图片。', 'warning');
            renderUiThemeStyleControls();
            return;
        }
        updateUiThemeStyle({ wallpaperUrl: raw }, { markCustom: true });
    });
    element('nmcnativeUiWallpaperPick')?.addEventListener('click', () => {
        element('nmcnativeUiWallpaperFile')?.click();
    });
    element('nmcnativeUiWallpaperFile')?.addEventListener('change', event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) {
            return;
        }
        void readLocalWallpaperAsDataUrl(file)
            .then(dataUrl => {
                if (!dataUrl) {
                    throw new Error('所选图片体积过大或格式不受支持');
                }
                const current = currentUiThemeStyle();
                updateUiThemeStyle({
                    wallpaperUrl: dataUrl,
                    bgOpacity: current.bgOpacity > 88 ? 78 : current.bgOpacity,
                }, { markCustom: true });
            })
            .catch(error => {
                setMessage(error?.message || '读取本地背景图失败', 'error');
            });
    });
    element('nmcnativeUiWallpaperClear')?.addEventListener('click', () => {
        updateUiThemeStyle({ wallpaperUrl: '' }, { markCustom: true });
    });

    element('nmcnativeUiSyncBall')?.addEventListener('change', event => {
        updateUiThemeStyle({ syncFloatingBall: event.target.checked }, { markCustom: true });
    });
    element('nmcnativeUiApplyDocked')?.addEventListener('change', event => {
        updateUiThemeStyle({ applyToDocked: event.target.checked }, { markCustom: true });
    });

    let cssTimer = null;
    element('nmcnativeUiCustomCss')?.addEventListener('input', event => {
        window.clearTimeout(cssTimer);
        const rawCss = event.target.value;
        cssTimer = window.setTimeout(() => {
            updateUiThemeStyle({ customCss: rawCss }, { markCustom: true });
        }, 260);
    });
}

function lyricTranslationEnabled() {
    return extension_settings[EXTENSION_KEY]?.lyricTranslation !== false;
}

function floatingLyricsEnabled() {
    return extension_settings[EXTENSION_KEY]?.floatingLyrics === true;
}

function floatingLyricsLocked() {
    return extension_settings[EXTENSION_KEY]?.floatingLyricsLocked === true;
}

function floatingLyricsSingleLineEnabled() {
    return extension_settings[EXTENSION_KEY]?.floatingLyricsSingleLine === true;
}

function syncFloatingLyricsLockState(targetNode = element('nmcnativeFloatingLyricsPanel')) {
    if (!targetNode) {
        return;
    }
    const locked = floatingLyricsLocked();
    targetNode.classList.toggle('nmcnative-float-locked', locked);
    targetNode.dataset.locked = String(locked);
    if (state.floatingLyricsPeekTimer) {
        window.clearTimeout(state.floatingLyricsPeekTimer);
        state.floatingLyricsPeekTimer = null;
    }
    if (locked) {
        targetNode.classList.remove('nmcnative-float-dragging', 'nmcnative-float-expanded', 'nmcnative-float-peek-unlock');
        targetNode.title = '';
    } else {
        targetNode.classList.remove('nmcnative-float-peek-unlock');
        targetNode.title = targetNode.classList.contains('nmcnative-float-expanded')
            ? '按住任意位置拖动 · 点击收起'
            : '按住任意位置拖动 · 点击常驻工具栏';
    }
}

function resetFloatingLyricsPosition({ notify = false } = {}) {
    extension_settings[EXTENSION_KEY].floatingLyricsPosition = null;
    const node = element('nmcnativeFloatingLyricsPanel');
    if (node) {
        applyFloatingLyricsPosition(node);
    }
    saveSettingsDebounced();
    if (notify) {
        setMessage('悬浮歌词已恢复底部居中位置。', 'info');
    }
}

function ensureFloatingLyrics() {
    let node = element('nmcnativeFloatingLyricsPanel');
    if (node) {
        return node;
    }
    node = document.createElement('div');
    node.id = 'nmcnativeFloatingLyricsPanel';
    node.className = 'nmcnative-floating-lyrics';
    node.dataset.nmcTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    node.hidden = true;
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'off');
    node.title = '按住任意位置拖动 · 点击常驻工具栏';
    node.innerHTML = `
        <div class="nmcnative-float-bar">
            <span class="nmcnative-float-grip" title="按住歌词任意位置拖动（双击顶栏归位）" aria-hidden="true"><i class="fa-solid fa-grip-lines"></i></span>
            <span class="nmcnative-float-song"></span>
            <button type="button" class="nmcnative-float-btn" data-float-action="panel" title="打开/收起音乐面板" aria-label="打开/收起音乐面板"><i class="fa-solid fa-up-right-from-square"></i></button>
            <button type="button" class="nmcnative-float-btn" data-float-action="toggle" title="播放/暂停" aria-label="播放/暂停"><i class="fa-solid fa-play"></i></button>
            <button type="button" class="nmcnative-float-btn" data-float-action="next" title="下一首" aria-label="下一首"><i class="fa-solid fa-forward-step"></i></button>
            <button type="button" class="nmcnative-float-btn" data-float-action="translation" title="切换中文翻译" aria-label="切换中文翻译">译</button>
            <button type="button" class="nmcnative-float-btn" data-float-action="single" title="单句细胶囊模式" aria-label="单句细胶囊模式">单</button>
            <button type="button" class="nmcnative-float-btn" data-float-action="style" title="自定义歌词颜色与字体" aria-label="自定义歌词颜色与字体"><i class="fa-solid fa-palette"></i></button>
            <button type="button" class="nmcnative-float-btn" data-float-action="lock" title="锁定歌词位置（锁定后不可挪动且点击穿透）" aria-label="锁定歌词位置"><i class="fa-solid fa-lock-open"></i></button>
            <button type="button" class="nmcnative-float-btn" data-float-action="close" title="关闭悬浮歌词" aria-label="关闭悬浮歌词"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="nmcnative-float-unlock-wrap">
            <button type="button" class="nmcnative-float-unlock-btn" data-float-action="unlock" title="点击解锁悬浮歌词" aria-label="解锁悬浮歌词">
                <span class="nmcnative-float-unlock-badge" aria-hidden="true"><i class="fa-solid fa-lock"></i></span>
                <span>点击解锁</span>
            </button>
        </div>
        <p class="nmcnative-float-line"></p>
        <p class="nmcnative-float-translation"></p>
    `;
    document.body.append(node);
    bindFloatingLyrics(node);
    applyFloatingLyricsStyle();
    applyFloatingLyricsPosition(node);
    syncFloatingLyricsLockState(node);
    return node;
}

function floatingViewportSize() {
    const width = Math.round(window.visualViewport?.width || window.innerWidth || document.documentElement.clientWidth || 0);
    const height = Math.round(window.visualViewport?.height || window.innerHeight || document.documentElement.clientHeight || 0);
    return { width, height };
}

function syncFloatingLyricsBarSide(node) {
    if (!node || node.hidden) {
        return;
    }
    const rect = node.getBoundingClientRect();
    node.classList.toggle('nmcnative-float-bar-below', rect.height > 0 && rect.top < 50);
    const bar = node.querySelector('.nmcnative-float-bar');
    const viewport = floatingViewportSize();
    const shiftPx = computeFloatingBarShiftPx(rect, bar?.offsetWidth || 300, viewport.width, 14);
    node.style.setProperty('--nmc-bar-shift', `${Math.round(shiftPx)}px`);
}

function applyFloatingLyricsPosition(node) {
    const position = extension_settings[EXTENSION_KEY]?.floatingLyricsPosition;
    if (!position) {
        node.style.left = '';
        node.style.top = '';
        node.classList.remove('nmcnative-float-placed', 'nmcnative-float-bar-below');
        return;
    }
    const viewport = floatingViewportSize();
    const maxX = Math.max(0, viewport.width - Math.min(node.offsetWidth || 320, viewport.width));
    const maxY = Math.max(0, viewport.height - (node.offsetHeight || 90));
    node.style.left = `${Math.min(Math.max(0, position.x), maxX)}px`;
    node.style.top = `${Math.min(Math.max(0, position.y), maxY)}px`;
    node.classList.add('nmcnative-float-placed');
    syncFloatingLyricsBarSide(node);
}

function bindFloatingLyrics(node) {
    const bar = node.querySelector('.nmcnative-float-bar');
    let drag = null;
    let suppressClickUntil = 0;

    node.addEventListener('pointerdown', event => {
        if (floatingLyricsLocked() || event.button !== 0 || event.target.closest('button')) {
            return;
        }
        const rect = node.getBoundingClientRect();
        drag = {
            id: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            dx: event.clientX - rect.left,
            dy: event.clientY - rect.top,
            moved: false,
        };
    });
    node.addEventListener('pointermove', event => {
        if (!drag || drag.id !== event.pointerId) {
            return;
        }
        if (floatingLyricsLocked()) {
            drag = null;
            node.classList.remove('nmcnative-float-dragging');
            return;
        }
        if (!drag.moved) {
            if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) {
                return;
            }
            drag.moved = true;
            try {
                node.setPointerCapture(event.pointerId);
            } catch {
                // Ignore if pointer capture is unavailable on synthetic events.
            }
            node.classList.add('nmcnative-float-dragging');
        }
        event.preventDefault();
        extension_settings[EXTENSION_KEY].floatingLyricsPosition = {
            x: Math.round(event.clientX - drag.dx),
            y: Math.round(event.clientY - drag.dy),
        };
        applyFloatingLyricsPosition(node);
    });
    const endDrag = event => {
        if (!drag || drag.id !== event.pointerId) {
            return;
        }
        const wasMoved = drag.moved;
        drag = null;
        node.classList.remove('nmcnative-float-dragging');
        if (wasMoved) {
            suppressClickUntil = performance.now() + 90;
            try {
                if (node.hasPointerCapture?.(event.pointerId)) {
                    node.releasePointerCapture(event.pointerId);
                }
            } catch {
                // Ignore release errors.
            }
            saveSettingsDebounced();
        }
    };
    node.addEventListener('pointerup', endDrag);
    node.addEventListener('pointercancel', endDrag);
    bar.addEventListener('dblclick', event => {
        if (floatingLyricsLocked() || event.target.closest('button')) {
            return;
        }
        resetFloatingLyricsPosition({ notify: true });
    });
    node.addEventListener('click', event => {
        if (performance.now() < suppressClickUntil) {
            event.preventDefault();
            return;
        }
        const action = event.target.closest('[data-float-action]')?.dataset.floatAction;
        if (action === 'unlock') {
            setFloatingLyricsLocked(false, { notify: true });
            return;
        }
        if (floatingLyricsLocked()) {
            return;
        }
        const audio = element('nmcnativePlayerAudio');
        if (action === 'panel') {
            toggleFloatingWindow();
        } else if (action === 'toggle') {
            if (audio?.src) {
                if (audio.paused) {
                    void audio.play().catch(error => setMessage(error?.message || '播放失败', 'error'));
                } else {
                    audio.pause();
                }
            } else {
                setFloatingWindowOpen(true);
                activateTab('player');
            }
        } else if (action === 'next') {
            void playNextPlayerSong().catch(error => {
                setMessage(error?.message || '切换下一首失败', 'error');
            });
        } else if (action === 'translation') {
            setLyricTranslation(!lyricTranslationEnabled());
        } else if (action === 'single') {
            setFloatingLyricsSingleLine(!floatingLyricsSingleLineEnabled(), { notify: true });
        } else if (action === 'style') {
            openFloatingLyricsStylePanel();
        } else if (action === 'lock') {
            setFloatingLyricsLocked(true, { notify: true });
        } else if (action === 'close') {
            setFloatingLyrics(false);
        } else if (!action && !event.target.closest('.nmcnative-float-bar')) {
            setFloatingLyricsExpanded(node, !node.classList.contains('nmcnative-float-expanded'));
        }
    });
    node.addEventListener('pointerenter', () => {
        if (!floatingLyricsLocked()) {
            syncFloatingLyricsBarSide(node);
        }
    });
    const unlockBtn = node.querySelector('.nmcnative-float-unlock-btn');
    const unlockIcon = unlockBtn?.querySelector('i');
    let leaveHideTimer = null;
    const clearLeaveHideTimer = () => {
        if (leaveHideTimer) {
            window.clearTimeout(leaveHideTimer);
            leaveHideTimer = null;
        }
    };
    const clearPeekTimer = () => {
        if (state.floatingLyricsPeekTimer) {
            window.clearTimeout(state.floatingLyricsPeekTimer);
            state.floatingLyricsPeekTimer = null;
        }
    };
    const hidePeekUnlock = () => {
        clearPeekTimer();
        clearLeaveHideTimer();
        if (unlockIcon) {
            unlockIcon.className = 'fa-solid fa-lock';
        }
        node.classList.remove('nmcnative-float-peek-unlock');
    };
    const showPeekUnlock = (durationMs = 1800) => {
        if (node.hidden || !floatingLyricsLocked()) {
            hidePeekUnlock();
            return;
        }
        clearLeaveHideTimer();
        syncFloatingLyricsBarSide(node);
        node.classList.add('nmcnative-float-peek-unlock');
        clearPeekTimer();
        state.floatingLyricsPeekTimer = window.setTimeout(() => {
            state.floatingLyricsPeekTimer = null;
            if (unlockBtn?.matches?.(':hover')) {
                return;
            }
            if (unlockIcon) {
                unlockIcon.className = 'fa-solid fa-lock';
            }
            node.classList.remove('nmcnative-float-peek-unlock');
        }, durationMs);
    };
    unlockBtn?.addEventListener('pointerenter', () => {
        if (floatingLyricsLocked()) {
            clearPeekTimer();
            clearLeaveHideTimer();
            if (unlockIcon) {
                unlockIcon.className = 'fa-solid fa-lock-open';
            }
            node.classList.add('nmcnative-float-peek-unlock');
        }
    });
    unlockBtn?.addEventListener('pointerleave', () => {
        if (unlockIcon) {
            unlockIcon.className = 'fa-solid fa-lock';
        }
        if (floatingLyricsLocked() && node.classList.contains('nmcnative-float-peek-unlock')) {
            showPeekUnlock(360);
        }
    });

    if (state.floatingLyricsCleanup) {
        state.floatingLyricsCleanup();
        state.floatingLyricsCleanup = null;
    }

    const isPointInsideLyrics = (clientX, clientY, pad = 4) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0
            && rect.height > 0
            && clientX >= rect.left - pad
            && clientX <= rect.right + pad
            && clientY >= rect.top - pad
            && clientY <= rect.bottom + pad;
    };
    const isPointNearUnlockBtn = (clientX, clientY, pad = 14) => {
        if (!unlockBtn || !node.classList.contains('nmcnative-float-peek-unlock')) {
            return false;
        }
        const rect = unlockBtn.getBoundingClientRect();
        return rect.width > 0
            && rect.height > 0
            && clientX >= rect.left - pad
            && clientX <= rect.right + pad
            && clientY >= rect.top - pad
            && clientY <= rect.bottom + pad;
    };

    const onDocumentPointerDown = event => {
        if (!node.hidden && node.classList.contains('nmcnative-float-expanded') && !node.contains(event.target)) {
            setFloatingLyricsExpanded(node, false);
        }
        if (!node.hidden && node.classList.contains('nmcnative-float-peek-unlock') && !unlockBtn?.contains(event.target)) {
            hidePeekUnlock();
        }
    };

    const onWindowPointerMove = event => {
        if (event.pointerType === 'touch') {
            return;
        }
        if (node.hidden || !floatingLyricsLocked()) {
            if (node.classList.contains('nmcnative-float-peek-unlock')) {
                hidePeekUnlock();
            }
            return;
        }
        if (performance.now() < state.floatingLyricsSuppressPeekUntil) {
            return;
        }
        if (isPointInsideLyrics(event.clientX, event.clientY, 4) || isPointNearUnlockBtn(event.clientX, event.clientY, 14)) {
            clearLeaveHideTimer();
            if (!unlockBtn?.matches?.(':hover')) {
                showPeekUnlock(1800);
            }
        } else if (node.classList.contains('nmcnative-float-peek-unlock') && !unlockBtn?.matches?.(':hover') && !leaveHideTimer) {
            leaveHideTimer = window.setTimeout(() => {
                leaveHideTimer = null;
                if (!unlockBtn?.matches?.(':hover')) {
                    hidePeekUnlock();
                }
            }, 220);
        }
    };

    let touchTapCandidate = null;
    const onWindowTouchDown = event => {
        if (event.pointerType !== 'touch' || node.hidden || !floatingLyricsLocked()) {
            touchTapCandidate = null;
            return;
        }
        if (unlockBtn?.contains(event.target)) {
            touchTapCandidate = null;
            return;
        }
        if (event.target?.closest?.('input, textarea, select, button, a, label, summary, [role="button"], [contenteditable="true"]')) {
            touchTapCandidate = null;
            return;
        }
        if (!isPointInsideLyrics(event.clientX, event.clientY, 6)) {
            touchTapCandidate = null;
            return;
        }
        touchTapCandidate = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            time: performance.now(),
        };
    };
    const onWindowTouchUp = event => {
        if (!touchTapCandidate || event.pointerId !== touchTapCandidate.id) {
            return;
        }
        const start = touchTapCandidate;
        touchTapCandidate = null;
        if (node.hidden || !floatingLyricsLocked()) {
            return;
        }
        const now = performance.now();
        if (now - start.time > 300 || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12) {
            return;
        }
        showPeekUnlock(2800);
    };
    const onWindowLeaveOrBlur = () => {
        touchTapCandidate = null;
        hidePeekUnlock();
    };
    const onWindowResize = () => {
        if (!node.hidden) {
            applyFloatingLyricsPosition(node);
        }
    };

    document.addEventListener('pointerdown', onDocumentPointerDown);
    window.addEventListener('pointermove', onWindowPointerMove, { passive: true });
    window.addEventListener('pointerdown', onWindowTouchDown, { passive: true });
    window.addEventListener('pointerup', onWindowTouchUp, { passive: true });
    document.addEventListener('mouseleave', onWindowLeaveOrBlur);
    window.addEventListener('blur', onWindowLeaveOrBlur);
    window.addEventListener('resize', onWindowResize);
    state.floatingLyricsCleanup = () => {
        clearPeekTimer();
        clearLeaveHideTimer();
        document.removeEventListener('pointerdown', onDocumentPointerDown);
        window.removeEventListener('pointermove', onWindowPointerMove);
        window.removeEventListener('pointerdown', onWindowTouchDown);
        window.removeEventListener('pointerup', onWindowTouchUp);
        document.removeEventListener('mouseleave', onWindowLeaveOrBlur);
        window.removeEventListener('blur', onWindowLeaveOrBlur);
        window.removeEventListener('resize', onWindowResize);
    };
}

function setFloatingLyricsExpanded(node, expanded) {
    if (floatingLyricsLocked()) {
        return;
    }
    node.classList.toggle('nmcnative-float-expanded', Boolean(expanded));
    node.title = expanded ? '按住任意位置拖动 · 点击收起' : '按住任意位置拖动 · 点击常驻工具栏';
    if (expanded) {
        syncFloatingLyricsBarSide(node);
    }
    if (node.classList.contains('nmcnative-float-placed')) {
        applyFloatingLyricsPosition(node);
    }
}

function renderFloatingLyrics() {
    const line = state.lyricLines[state.lyricIndex];
    const nextLine = state.lyricLines[state.lyricIndex + 1];
    const showTranslation = lyricTranslationEnabled();
    const singleLine = floatingLyricsSingleLineEnabled();
    const song = state.playerSong;

    let mainText = '夏夜里的晚风 吹拂着你在我怀中';
    let subText = !singleLine && showTranslation ? 'I still remember the neon evening breeze' : '';
    if (song) {
        if (!state.lyricLines.length) {
            mainText = singleLine ? `${song.name} · 暂无歌词` : song.name;
            subText = singleLine ? '' : '暂无歌词';
        } else if (!line) {
            mainText = singleLine && song.artist ? `${song.name} - ${song.artist}` : song.name;
            subText = singleLine ? '' : (song.artist || '');
        } else {
            mainText = line.text;
            subText = singleLine
                ? ''
                : (showTranslation && line.translation
                    ? line.translation
                    : nextLine?.text || '');
        }
    }

    const previewCard = element('nmcnativeLyricsStylePreview');
    if (previewCard) {
        previewCard.dataset.singleLine = String(singleLine);
        previewCard.classList.toggle('nmcnative-float-single', singleLine);
    }
    setText('nmcnativeFlPreviewLine', mainText);
    setText('nmcnativeFlPreviewSub', subText);

    if (!floatingLyricsEnabled()) {
        const existing = element('nmcnativeFloatingLyricsPanel');
        if (existing) {
            existing.hidden = true;
        }
        return;
    }
    const node = ensureFloatingLyrics();
    const wasHidden = node.hidden;
    const prevSingleLine = node.dataset.singleLine;
    node.hidden = false;
    node.dataset.singleLine = String(singleLine);
    node.classList.toggle('nmcnative-float-single', singleLine);
    applyFloatingLyricsStyle();
    syncFloatingLyricsLockState(node);
    const audio = element('nmcnativePlayerAudio');
    node.querySelector('.nmcnative-float-song').textContent = song
        ? `${song.name}${song.artist ? ` - ${song.artist}` : ''}`
        : '网易云音乐 · 悬浮歌词';
    node.querySelector('.nmcnative-float-line').textContent = mainText;
    const sub = node.querySelector('.nmcnative-float-translation');
    sub.textContent = subText;
    sub.classList.toggle('nmcnative-float-next', Boolean(!singleLine && song && line && subText && !(showTranslation && line.translation)));
    const panelButton = node.querySelector('[data-float-action="panel"]');
    if (panelButton) {
        panelButton.setAttribute('aria-pressed', String(isFloatingWindowOpen()));
    }
    const singleButton = node.querySelector('[data-float-action="single"]');
    if (singleButton) {
        singleButton.setAttribute('aria-pressed', String(singleLine));
    }
    const translationButton = node.querySelector('[data-float-action="translation"]');
    translationButton.hidden = singleLine || Boolean(song && !state.lyricHasTranslation);
    translationButton.setAttribute('aria-pressed', String(showTranslation));
    const icon = node.querySelector('[data-float-action="toggle"] i');
    const playing = Boolean(audio?.src && !audio.paused);
    icon.className = `fa-solid ${playing ? 'fa-pause' : 'fa-play'}`;
    node.classList.toggle('nmcnative-float-paused', !playing);
    if ((wasHidden || prevSingleLine !== String(singleLine)) && node.classList.contains('nmcnative-float-placed')) {
        applyFloatingLyricsPosition(node);
    }
    syncFloatingLyricsBarSide(node);
}

function updateLyricOptionControls() {
    const translation = lyricTranslationEnabled();
    const floating = floatingLyricsEnabled();
    const locked = floatingLyricsLocked();
    const singleLine = floatingLyricsSingleLineEnabled();
    const lyricMode = element('nmcnativeLyricModeToggle');
    if (lyricMode) {
        const showTranslation = floating && translation;
        lyricMode.dataset.lyrics = floating ? 'on' : 'off';
        lyricMode.dataset.translation = showTranslation ? 'on' : 'off';
        const now = !floating ? '关闭' : showTranslation ? '歌词 + 翻译' : '只显示歌词';
        const next = !floating ? '只显示歌词' : showTranslation ? '关闭' : '歌词 + 翻译';
        lyricMode.title = `桌面歌词：${now}（点一下换成「${next}」）${floating && !state.lyricHasTranslation && state.playerSong ? '\n当前歌曲没有翻译' : ''}`;
        lyricMode.setAttribute('aria-label', `桌面歌词：${now}`);
    }
    const translationBox = element('nmcnativeLyricTranslation');
    if (translationBox) {
        translationBox.checked = translation;
    }
    for (const boxId of ['nmcnativeFloatingLyrics', 'nmcnativeFloatingLyricsQuick']) {
        const floatingBox = element(boxId);
        if (floatingBox) {
            floatingBox.checked = floating;
        }
    }
    const lockBox = element('nmcnativeFloatingLyricsLock');
    if (lockBox) {
        lockBox.checked = locked;
    }
    const singleLineBox = element('nmcnativeFloatingLyricsSingleLine');
    if (singleLineBox) {
        singleLineBox.checked = singleLine;
    }
    element('nmcnativePlayerLyrics')?.classList.toggle('nmcnative-hide-translation', !translation);
}

function setLyricTranslation(enabled) {
    extension_settings[EXTENSION_KEY].lyricTranslation = Boolean(enabled);
    saveSettingsDebounced();
    updateLyricOptionControls();
    applyUiTheme(extension_settings[EXTENSION_KEY].uiTheme, { persist: false });
    renderFloatingLyrics();
}

function setFloatingLyrics(enabled) {
    extension_settings[EXTENSION_KEY].floatingLyrics = Boolean(enabled);
    saveSettingsDebounced();
    updateLyricOptionControls();
    applyUiTheme(extension_settings[EXTENSION_KEY].uiTheme, { persist: false });
    renderFloatingLyrics();
    syncFloatingBall();
}

function setFloatingLyricsSingleLine(enabled, { notify = false } = {}) {
    extension_settings[EXTENSION_KEY].floatingLyricsSingleLine = Boolean(enabled);
    saveSettingsDebounced();
    updateLyricOptionControls();
    renderFloatingLyrics();
    if (notify) {
        setMessage(
            enabled ? '悬浮歌词已切换为「单句细胶囊模式」。' : '悬浮歌词已恢复标准双行模式。',
            'info',
        );
    }
}

function setFloatingLyricsLocked(locked, { notify = false } = {}) {
    const nextLocked = Boolean(locked);
    extension_settings[EXTENSION_KEY].floatingLyricsLocked = nextLocked;
    state.floatingLyricsSuppressPeekUntil = nextLocked ? performance.now() + 650 : 0;
    saveSettingsDebounced();
    updateLyricOptionControls();
    renderFloatingLyricsStyleControls();
    syncFloatingLyricsLockState();
    if (notify) {
        setMessage(
            nextLocked
                ? '悬浮歌词已锁定（平时完全隐藏按钮；电脑移到歌词上 / 手机轻点歌词即可唤出「点击解锁」）。'
                : '悬浮歌词已解锁，按住歌词任意位置即可挪动。',
            'info',
        );
    }
}

function parseLrc(lyricText, translatedText = '') {
    const translations = new Map();
    const parseLines = (text, callback) => {
        for (const rawLine of String(text || '').split(/\r?\n/)) {
            const timestamps = [...rawLine.matchAll(/\[(\d{1,3}):(\d{2}(?:\.\d{1,3})?)\]/g)];
            if (!timestamps.length) {
                continue;
            }
            const content = rawLine.replace(/\[[^\]]+\]/g, '').trim();
            if (!content) {
                continue;
            }
            for (const match of timestamps) {
                const seconds = Number(match[1]) * 60 + Number(match[2]);
                callback(seconds, content);
            }
        }
    };
    parseLines(translatedText, (seconds, content) => {
        translations.set(seconds.toFixed(3), content);
    });
    const lines = [];
    parseLines(lyricText, (time, text) => {
        lines.push({
            time,
            text,
            translation: translations.get(time.toFixed(3)) || '',
        });
    });
    lines.sort((left, right) => left.time - right.time);
    return lines;
}

function lyricLinesAsText(lines) {
    return (Array.isArray(lines) ? lines : [])
        .map(line => {
            const text = String(line.text || '').trim();
            const translation = String(line.translation || '').trim();
            return translation ? `${text}\n${translation}` : text;
        })
        .filter(Boolean)
        .join('\n');
}

async function getSongLyricsText(song, { maxChars = 0 } = {}) {
    const songId = String(song?.id || song?.songId || '').trim();
    if (!/^\d{1,20}$/.test(songId)) {
        return '';
    }
    let lyrics = state.lyricCache.get(songId) || '';
    if (!lyrics) {
        if (String(state.lyricSongId || '') === songId && state.lyricLines.length) {
            lyrics = lyricLinesAsText(state.lyricLines);
        } else {
            try {
                const data = await api(`/lyric?song_id=${encodeURIComponent(songId)}`);
                lyrics = lyricLinesAsText(parseLrc(data?.lyric, data?.translated));
            } catch {
                lyrics = '';
            }
        }
        if (lyrics) {
            rememberLyrics(songId, lyrics);
        }
    }
    return Number(maxChars) > 0 ? lyrics.slice(0, maxChars) : lyrics;
}

async function songContextForGeneration(song, { maxLyricChars = 0 } = {}) {
    const name = song?.name || song?.songName || song?.song_name || '未知歌曲';
    const artist = song?.artist || '';
    const album = song?.album || '';
    const lyrics = await getSongLyricsText(song, { maxChars: maxLyricChars });
    return {
        name,
        artist,
        album,
        lyrics,
        text: [
            `歌曲：《${name}》`,
            artist ? `歌手：${artist}` : '',
            album ? `专辑：${album}` : '',
            lyrics ? `歌词：\n${lyrics}` : '歌词：网易云未返回可用歌词。请只根据已知歌曲信息表达，不要编造具体歌词。',
        ].filter(Boolean).join('\n'),
    };
}

function renderPlayerLyrics() {
    const container = element('nmcnativePlayerLyrics');
    if (!container) {
        return;
    }
    state.lyricIndex = -1;
    state.lyricTimes = state.lyricLines.map(line => line.time);
    state.lyricHasTranslation = state.lyricLines.some(line => line.translation);
    container.hidden = !state.playerSong && !state.lyricLines.length;
    container.classList.toggle('nmcnative-has-translation', state.lyricHasTranslation);
    updateLyricOptionControls();
    container.replaceChildren();
    if (!state.lyricLines.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-lyrics-empty';
        empty.textContent = state.playerSong ? '暂无可用歌词' : '播放或选择歌曲后显示歌词';
        container.append(empty);
        renderFloatingLyrics();
        return;
    }
    const fragment = document.createDocumentFragment();
    state.lyricLines.forEach((line, index) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'nmcnative-lyric-line';
        row.dataset.index = String(index);
        row.dataset.time = String(line.time);
        const original = document.createElement('span');
        original.className = 'nmcnative-lyric-original';
        original.textContent = line.text;
        row.append(original);
        if (line.translation) {
            const translation = document.createElement('span');
            translation.className = 'nmcnative-lyric-translation';
            translation.textContent = line.translation;
            row.append(translation);
        }
        fragment.append(row);
    });
    container.append(fragment);
    syncPlayerLyrics();
    renderFloatingLyrics();
}

function findLyricIndex(currentTime) {
    const times = state.lyricTimes;
    let low = 0;
    let high = times.length - 1;
    let found = -1;
    while (low <= high) {
        const middle = (low + high) >> 1;
        if (times[middle] <= currentTime + 0.08) {
            found = middle;
            low = middle + 1;
        } else {
            high = middle - 1;
        }
    }
    return found;
}

function syncPlayerLyrics() {
    const audio = element('nmcnativePlayerAudio');
    if (!audio || !state.lyricLines.length) {
        return;
    }
    const nextIndex = findLyricIndex(Number(audio.currentTime) || 0);
    if (nextIndex === state.lyricIndex) {
        return;
    }
    const previousIndex = state.lyricIndex;
    state.lyricIndex = nextIndex;
    renderFloatingLyrics();
    const container = element('nmcnativePlayerLyrics');
    if (!container) {
        return;
    }
    container.children[previousIndex]?.classList.remove('active');
    const activeRow = container.children[nextIndex];
    if (!activeRow) {
        return;
    }
    activeRow.classList.add('active');
    if (container.offsetParent !== null) {
        const rowRect = activeRow.getBoundingClientRect();
        const containerRect = container.getBoundingClientRect();
        const targetTop = container.scrollTop + rowRect.top - containerRect.top
            - (container.clientHeight - rowRect.height) / 2;
        container.scrollTop = Math.max(0, targetTop);
    }
}

function formatPlaybackTime(value) {
    const seconds = Math.max(0, Math.floor(Number(value) || 0));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function renderPlayerProgress() {
    const audio = element('nmcnativePlayerAudio');
    const seek = element('nmcnativePlayerSeek');
    const time = element('nmcnativePlayerTime');
    const toggle = element('nmcnativePlayerToggle');
    const currentTime = Number(audio?.currentTime) || 0;
    const duration = Number.isFinite(Number(audio?.duration)) ? Number(audio.duration) : 0;
    const progress = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
    if (seek) {
        seek.max = String(Math.max(0, duration));
        seek.value = String(Math.min(currentTime, duration || currentTime));
        seek.disabled = !duration;
        seek.style.setProperty('--nmc-progress', `${progress.toFixed(2)}%`);
    }
    setText('nmcnativePlayerCurrentTime', formatPlaybackTime(currentTime));
    if (time) {
        time.textContent = formatPlaybackTime(duration);
    }
    if (toggle) {
        const playing = Boolean(audio?.src && !audio.paused);
        const label = playing ? '暂停' : '播放';
        toggle.innerHTML = `<i class="fa-solid ${playing ? 'fa-pause' : 'fa-play'}" aria-hidden="true"></i>`;
        toggle.title = label;
        toggle.setAttribute('aria-label', label);
        const canQuickPlay = Boolean(
            audio?.src
            || state.playerPlaylistTracks.length
            || state.playerPlaylists.length
            || state.loggedIn,
        );
        toggle.disabled = !canQuickPlay;
    }
    element('nmcnativeNowPlaying')?.setAttribute('data-playing', String(Boolean(audio?.src && !audio.paused)));
    updateExternalPlayerWidgets();
}

function buildSongAudioUrl(songId, loadToken) {
    const accountParam = state.activeAccountId
        ? `&accountId=${encodeURIComponent(state.activeAccountId)}`
        : '';
    return `${backendBase()}/song-audio/${encodeURIComponent(songId)}?level=standard&v=${encodeURIComponent(loadToken)}${accountParam}`;
}

function syncPlayerSelectedTrackInputs(songId) {
    const targetId = String(songId || '');
    for (const selectId of ['nmcnativePlayerPlaylistTrack', 'nmcnativePlayerSearchResults']) {
        const select = element(selectId);
        if (!select) {
            continue;
        }
        if (targetId && [...select.options].some(opt => opt.value === targetId)) {
            select.value = targetId;
        }
    }
}

async function reportAudioLoadFailure(songId, songName, expectedLoadToken) {
    if (!songId || expectedLoadToken !== state.playerLoadToken) {
        return '';
    }
    let detail = '';
    try {
        const probeHeaders = {
            ...getRequestHeaders(),
            Range: 'bytes=0-0',
        };
        if (state.activeAccountId) {
            probeHeaders['X-NMCNative-Account'] = String(state.activeAccountId);
        }
        const probe = await fetch(
            buildSongAudioUrl(songId, expectedLoadToken),
            {
                headers: probeHeaders,
                signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(8000) : undefined,
            },
        );
        if (!probe.ok) {
            const payload = await probe.json().catch(() => ({}));
            detail = String(payload?.error || '').trim();
        } else {
            void probe.body?.cancel?.();
        }
    } catch {
        // Fall back to standard message below.
    }
    const reason = detail || '歌曲可能需要会员、已下架或当前账号无权播放。';
    if (expectedLoadToken !== state.playerLoadToken) {
        return reason;
    }
    const titlePrefix = songName ? `播放《${songName}》失败：` : '音频加载失败：';
    setMessage(`${titlePrefix}${reason}`, 'error');
    return reason;
}

async function loadPlayerSong(song, { autoplay = false, queue = null, recordHistory = true } = {}) {
    if (!song?.id) {
        throw new Error('缺少歌曲 ID');
    }
    const loadToken = ++state.playerLoadToken;
    const previousSongId = String(state.playerSong?.id || '');
    if (recordHistory && previousSongId && previousSongId !== String(song.id)) {
        state.playerHistory.push(previousSongId);
        if (state.playerHistory.length > 60) {
            state.playerHistory.splice(0, state.playerHistory.length - 60);
        }
    }
    state.playerSong = {
        id: String(song.id),
        name: String(song.name || song.songName || song.song_name || '未知歌曲'),
        artist: String(song.artist || song.artists || ''),
        album: String(song.album || ''),
        coverUrl: String(song.coverUrl || ''),
    };
    // Clear previous song's in-memory lyric lines immediately before any async audio.play()
    // so concurrent readers never associate the previous song's lyrics with the new song ID.
    state.lyricSongId = '';
    state.lyricLines = [];
    state.lyricIndex = -1;
    syncPlayerSelectedTrackInputs(state.playerSong.id);
    if (previousSongId && previousSongId !== state.playerSong.id) {
        state.comments = [];
        setText('nmcnativeGeneratedComment', '');
        const commentsContainer = element('nmcnativeSongComments');
        if (commentsContainer) {
            commentsContainer.innerHTML = '<p class="nmcnative-comment-empty">点击「查看热评」加载当前歌曲评论</p>';
        }
    }
    if (Array.isArray(queue)) {
        state.playerQueue = queue.filter(item => item?.id);
        state.playerQueueIndex = state.playerQueue.findIndex(
            item => String(item.id) === String(state.playerSong.id),
        );
    } else {
        const existingIndex = state.playerQueue.findIndex(
            item => String(item.id) === String(state.playerSong.id),
        );
        if (existingIndex >= 0) {
            state.playerQueueIndex = existingIndex;
        } else {
            state.playerQueue = [state.playerSong];
            state.playerQueueIndex = 0;
        }
    }
    setText('nmcnativePlayerSong', state.playerSong.name);
    renderLikeButton();
    setText(
        'nmcnativePlayerArtist',
        [state.playerSong.artist, state.playerSong.album].filter(Boolean).join(' · ') || '未知歌手',
    );
    renderPlayerRecommendationNote();
    renderArtworkSlot(element('nmcnativePlayerCover'), state.playerSong.coverUrl, 'fa-music');
    renderPlayerLyrics();
    updateExternalPlayerWidgets();
    if (!state.playerSong.coverUrl) {
        const songIdForCover = state.playerSong.id;
        void api(`/song-info/${encodeURIComponent(songIdForCover)}`, { timeoutMs: 15_000 })
            .then(info => {
                if (loadToken === state.playerLoadToken && state.playerSong?.id === songIdForCover && info?.coverUrl) {
                    state.playerSong.coverUrl = String(info.coverUrl);
                    renderArtworkSlot(element('nmcnativePlayerCover'), state.playerSong.coverUrl, 'fa-music');
                    updateExternalPlayerWidgets();
                }
            })
            .catch(() => {});
    }
    if (state.playerPlaylists.length) {
        renderPlayerPlaylistChoices();
    }
    if (state.playerPlaylistTracks.length) {
        renderPlayerPlaylistTrackChoices();
    }
    if (state.playerSearchResults.length || state.discoverSearchSongs.length) {
        renderDiscoverSearchSongs();
    }
    const audio = element('nmcnativePlayerAudio');
    if (!audio) {
        return {
            ok: false,
            played: false,
            autoplayBlocked: false,
            error: '播放器音频节点未就绪',
            song: state.playerSong,
        };
    }
    try {
        audio.pause();
    } catch {
        // Ignore pause errors on uninitialized media elements.
    }
    audio.src = buildSongAudioUrl(state.playerSong.id, loadToken);
    audio.dataset.songId = state.playerSong.id;
    audio.dataset.loadToken = String(loadToken);
    audio.load();
    renderPlayerProgress();
    let played = !autoplay;
    let autoplayBlocked = false;
    let playErrorText = '';
    if (autoplay) {
        try {
            await audio.play();
            played = true;
            if (loadToken === state.playerLoadToken) {
                setMessage(`正在酒馆中播放《${state.playerSong.name}》。`, 'success');
            }
        } catch (playError) {
            played = false;
            if (playError?.name === 'NotAllowedError') {
                autoplayBlocked = true;
                playErrorText = '浏览器阻止了自动播放，请点击播放器上的播放按钮。';
                if (loadToken === state.playerLoadToken) {
                    setMessage(playErrorText, 'info');
                }
            } else if (playError?.name === 'AbortError') {
                playErrorText = '播放已被新的切歌操作中断';
            } else if (loadToken === state.playerLoadToken) {
                playErrorText = await reportAudioLoadFailure(state.playerSong.id, state.playerSong.name, loadToken);
            } else {
                playErrorText = String(playError?.message || playError || '音频播放失败');
            }
        }
    }
    if (loadToken !== state.playerLoadToken) {
        return {
            ok: played,
            played,
            autoplayBlocked,
            error: playErrorText,
            song: state.playerSong,
        };
    }
    try {
        const songId = state.playerSong.id;
        const lyric = await api(`/lyric?song_id=${encodeURIComponent(songId)}`, { timeoutMs: 30_000 });
        if (loadToken === state.playerLoadToken && String(state.playerSong?.id || '') === songId && audio.dataset.songId === songId) {
            state.lyricSongId = songId;
            state.lyricLines = parseLrc(lyric.lyric, lyric.translated);
            renderPlayerLyrics();
            const lyricsText = lyricLinesAsText(state.lyricLines);
            if (lyricsText) {
                rememberLyrics(songId, lyricsText);
            }
        }
    } catch (error) {
        if (loadToken === state.playerLoadToken && !audio.error) {
            setMessage(error?.message || '歌词读取失败', 'error');
        }
    }
    return {
        ok: played,
        played,
        autoplayBlocked,
        error: playErrorText,
        song: state.playerSong,
    };
}

async function refreshPlayerPlaylists() {
    if (!state.loggedIn) {
        return;
    }
    const playlists = await api('/user-playlists');
    state.playerPlaylists = Array.isArray(playlists) ? playlists : [];
    const select = element('nmcnativePlayerPlaylist');
    if (!select) {
        return;
    }
    void refreshLikedSongIds();
    const previous = select.value || state.currentPlaylist?.id || '';
    select.replaceChildren(option('', '— 选择一个歌单 —'));
    for (const playlist of state.playerPlaylists) {
        select.append(option(
            playlist.id,
            `${playlist.name}（${playlist.trackCount || 0} 首）`,
        ));
    }
    if (String(previous) === DAILY_PLAYLIST_ID) {
        select.append(option(DAILY_PLAYLIST_ID, '每日推荐'));
        select.value = DAILY_PLAYLIST_ID;
    } else if (state.playerPlaylists.some(playlist => String(playlist.id) === String(previous))) {
        select.value = String(previous);
    } else if (state.playerPlaylists.length) {
        select.value = String(state.playerPlaylists[0].id);
    }
    renderPlayerPlaylistChoices();
    if (
        select.value
        && (state.playerPlaylistTracks.length === 0 || String(state.loadedPlaylistTracksId) !== String(select.value))
    ) {
        await loadPlayerPlaylistTracks({ silent: true }).catch(() => {});
    }
}

function trackMatches(track, query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) {
        return true;
    }
    return [track.name, track.artist, track.album]
        .some(value => String(value || '').toLowerCase().includes(needle));
}

function formatTrackDuration(value) {
    const seconds = Math.max(0, Math.floor((Number(value) || 0) / 1000));
    if (!seconds) {
        return '';
    }
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function renderPlayerPlaylistTrackChoices(emptyText = '') {
    const list = element('nmcnativePlayerTrackList');
    const select = element('nmcnativePlayerPlaylistTrack');
    if (!list || !select) {
        return;
    }
    const trackSearchWrap = element('nmcnativePlayerTrackSearchField');
    if (trackSearchWrap) {
        trackSearchWrap.hidden = state.playerPlaylistTracks.length <= 5 && !element('nmcnativePlayerTrackSearch')?.value;
    }
    const filtered = state.playerPlaylistTracks.filter(
        track => trackMatches(track, element('nmcnativePlayerTrackSearch')?.value),
    );
    list.replaceChildren();
    const activePlaylist = findPlayerPlaylist(element('nmcnativePlayerPlaylist')?.value || '');
    setPlaylistSummary(
        'nmcnativePlayerTrackSummary',
        state.playerPlaylistTracks.length
            ? [activePlaylist?.name || '全部歌单', `${state.playerPlaylistTracks.length} 首`].filter(Boolean).join(' · ')
            : emptyText || activePlaylist?.name || '全部歌单',
    );
    const tracksTabBtn = element('nmcnativeSourceTracks');
    if (tracksTabBtn) {
        tracksTabBtn.textContent = state.playerPlaylistTracks.length
            ? `曲目 (${state.playerPlaylistTracks.length})`
            : '曲目';
    }
    if (!state.playerPlaylistTracks.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = emptyText || '选择上方歌单查看曲目';
        list.append(empty);
        return;
    }
    if (!filtered.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = '没有找到匹配的歌曲';
        list.append(empty);
        return;
    }
    const playingSongId = String(state.playerSong?.id || '');
    filtered.forEach((track, index) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'nmcnative-track-choice';
        row.dataset.songId = String(track.id);
        row.setAttribute('role', 'option');
        const isCurrent = playingSongId && String(track.id) === playingSongId;
        const selected = isCurrent || String(track.id) === String(select.value || '');
        row.classList.toggle('selected', selected);
        row.classList.toggle('current', Boolean(isCurrent));
        row.setAttribute('aria-selected', String(selected));

        const number = createTrackNumberSlot(index);
        const body = document.createElement('span');
        body.className = 'nmcnative-track-body';
        const name = document.createElement('span');
        name.className = 'nmcnative-track-name';
        name.textContent = track.name || '未知歌曲';
        const meta = document.createElement('span');
        meta.className = 'nmcnative-track-meta';
        meta.textContent = [
            track.artist || '未知歌手',
            track.album || '',
        ].filter(Boolean).join(' · ');
        const stateLabel = document.createElement('span');
        stateLabel.className = 'nmcnative-track-state';
        stateLabel.textContent = formatTrackDuration(track.duration) || (isCurrent ? '播放中' : '');
        body.append(name, meta);
        row.append(number, body, stateLabel);
        row.addEventListener('click', () => {
            select.value = String(track.id);
            list.querySelectorAll('.nmcnative-track-choice').forEach(item => {
                const isSelected = item.dataset.songId === String(track.id);
                item.classList.toggle('selected', isSelected);
                item.classList.toggle('current', isSelected);
                item.setAttribute('aria-selected', String(isSelected));
            });
            state.playerSelectionSource = 'playlist';
            void loadPlayerSong(track, {
                autoplay: true,
                queue: state.playerPlaylistTracks,
            }).catch(error => {
                setMessage(error?.message || String(error), 'error');
            });
        });
        list.append(row);
    });
}

async function loadPlayerPlaylistTracks({ silent = false, autoplay = false, playlistId: explicitPlaylistId = '' } = {}) {
    const selectNode = element('nmcnativePlayerPlaylist');
    const playlistId = String(explicitPlaylistId || selectNode?.value || '').trim();
    if (!playlistId) {
        throw new Error('请先选择歌单');
    }
    if (selectNode) {
        if (![...selectNode.options].some(opt => opt.value === playlistId)) {
            const known = findPlayerPlaylist(playlistId);
            selectNode.append(option(playlistId, known?.name || playlistId));
        }
        selectNode.value = playlistId;
    }
    const result = playlistId === DAILY_PLAYLIST_ID
        ? await api('/recommend-songs')
        : await api(`/player/playlist-tracks/${encodeURIComponent(playlistId)}?limit=500`);
    state.playerPlaylistTracks = Array.isArray(result.songs) ? result.songs : [];
    state.loadedPlaylistTracksId = String(playlistId);
    state.playerSelectionSource = 'playlist';
    const select = element('nmcnativePlayerPlaylistTrack');
    if (select) {
        select.replaceChildren(option('', state.playerPlaylistTracks.length
            ? '— 选择歌单歌曲 —'
            : '— 歌单中没有歌曲 —'));
        for (const song of state.playerPlaylistTracks) {
            select.append(option(song.id, `${song.name}${song.artist ? ` · ${song.artist}` : ''}`));
        }
        if (state.playerPlaylistTracks.length) {
            select.value = String(state.playerPlaylistTracks[0].id);
        }
    }
    renderPlayerPlaylistChoices();
    renderPlayerPlaylistTrackChoices();
    renderDiscoverGrid();
    if (state.discoverMode === 'search') {
        renderDiscoverSearchPlaylists();
    }
    renderDailyHeroCard();
    renderTrackActions();
    renderPlayerProgress();
    const playlist = findPlayerPlaylist(playlistId);
    if (playlist) {
        setPlaylistSummary(
            'nmcnativePlayerPlaylistSummary',
            `${state.playerPlaylists.length || 1} 个歌单`,
        );
    }
    if (autoplay) {
        if (!state.playerPlaylistTracks.length) {
            setMessage(`「${playlist?.name || '当前歌单'}」暂无可播曲目`, 'info');
            return;
        }
        const firstTrack = shuffleEnabled()
            ? state.playerPlaylistTracks[Math.floor(Math.random() * state.playerPlaylistTracks.length)]
            : state.playerPlaylistTracks[0];
        await loadPlayerSong(firstTrack, {
            autoplay: true,
            queue: state.playerPlaylistTracks,
        });
        return;
    }
    if (!silent) {
        setMessage(`已加载「${playlist?.name || '歌单'}」（${state.playerPlaylistTracks.length} 首）`, 'success');
    }
}

async function playSelectedPlayerPlaylistSong() {
    const songId = element('nmcnativePlayerPlaylistTrack')?.value;
    const song = state.playerPlaylistTracks.find(item => String(item.id) === String(songId));
    if (!song) {
        throw new Error('请先加载歌单并选择歌曲');
    }
    state.playerSelectionSource = 'playlist';
    await loadPlayerSong(song, {
        autoplay: true,
        queue: state.playerPlaylistTracks,
    });
}

function syncSearchSongSelect(songs) {
    state.playerSearchResults = Array.isArray(songs) ? songs : [];
    const select = element('nmcnativePlayerSearchResults');
    if (!select) {
        return;
    }
    select.replaceChildren(option('', '—'));
    for (const song of state.playerSearchResults) {
        select.append(option(
            String(song.id),
            `${song.name}${song.artist ? ` · ${song.artist}` : ''}`,
        ));
    }
    const currentId = String(state.playerSong?.id || '');
    if (currentId && state.playerSearchResults.some(item => String(item.id) === currentId)) {
        select.value = currentId;
    } else if (state.playerSearchResults.length) {
        select.value = String(state.playerSearchResults[0].id);
    }
}

function createDiscoverSongRow(song) {
    const songId = String(song.id);
    const playingSongId = String(state.playerSong?.id || '');
    const isCurrent = Boolean(playingSongId && songId === playingSongId);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'nmcnative-track-choice is-search-song';
    row.dataset.songId = songId;
    row.setAttribute('role', 'option');
    row.classList.toggle('selected', isCurrent);
    row.classList.toggle('current', isCurrent);
    row.setAttribute('aria-selected', String(isCurrent));

    const thumb = document.createElement('span');
    thumb.className = 'nmcnative-search-thumb';
    const art = document.createElement('span');
    art.className = 'nmcnative-search-thumb-art';
    renderArtworkSlot(art, song.coverUrl, 'fa-music');
    const overlay = document.createElement('span');
    overlay.className = 'nmcnative-search-thumb-state';
    overlay.setAttribute('aria-hidden', 'true');
    const playIcon = document.createElement('i');
    playIcon.className = 'fa-solid fa-play nmcnative-track-play';
    const eq = document.createElement('span');
    eq.className = 'nmcnative-eq';
    eq.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
    overlay.append(playIcon, eq);
    thumb.append(art, overlay);

    const body = document.createElement('span');
    body.className = 'nmcnative-track-body';
    const name = document.createElement('span');
    name.className = 'nmcnative-track-name';
    name.textContent = song.name || '未知歌曲';
    const meta = document.createElement('span');
    meta.className = 'nmcnative-track-meta';
    meta.textContent = [song.artist || '未知歌手', song.album || ''].filter(Boolean).join(' · ');
    body.append(name, meta);

    const stateLabel = document.createElement('span');
    stateLabel.className = 'nmcnative-track-state';
    stateLabel.textContent = formatTrackDuration(song.duration) || (isCurrent ? '播放中' : '');

    row.append(thumb, body, stateLabel);
    row.addEventListener('click', () => {
        const select = element('nmcnativePlayerSearchResults');
        if (select) {
            select.value = songId;
        }
        state.playerSelectionSource = 'search';
        void loadPlayerSong(song, {
            autoplay: true,
            queue: state.discoverSearchSongs.length ? state.discoverSearchSongs : [song],
        }).catch(error => {
            setMessage(error?.message || String(error), 'error');
        });
    });
    return row;
}

async function playCurrentTogetherSong() {
    if (isMobileClient()) {
        const unsupported = new Error('当前设备不支持：手机端不支持「一起听」功能，请在电脑端使用。');
        unsupported.skipPluginLog = true;
        throw unsupported;
    }
    await pollTogetherSongOnce();
    if (!state.currentSong?.songId) {
        throw new Error('一起听房间没有可用歌曲 ID，请先刷新当前歌曲');
    }
    const roomSong = {
        id: state.currentSong.songId,
        name: state.currentSong.songName,
        artist: state.currentSong.artist,
        album: state.currentSong.album,
        coverUrl: state.currentSong.coverUrl || '',
    };
    await loadPlayerSong(roomSong, {
        autoplay: true,
        queue: state.roomPlaylist.length ? state.roomPlaylist : [roomSong],
    });
}

function hasActiveCharacterOrGroup() {
    const context = getContext();
    const hasCard = context?.characterId !== undefined
        && context?.characterId !== null
        && Boolean(context?.characters?.[context.characterId]);
    return hasCard || Boolean(context?.groupId);
}

function pickAutoNextCandidates(queue, currentId, currentIndex, limit = 8) {
    const safeQueue = Array.isArray(queue) ? queue.filter(item => item?.id) : [];
    const pool = safeQueue.filter(item => String(item.id) !== String(currentId));
    if (pool.length <= limit) {
        return pool;
    }
    const chosen = [];
    const chosenIds = new Set();
    const recentIds = new Set(state.recentAutoPlayedIds.slice(-6).map(String));
    const addCandidate = candidate => {
        const id = String(candidate?.id || '');
        if (!id || id === String(currentId) || chosenIds.has(id)) {
            return;
        }
        chosenIds.add(id);
        chosen.push(candidate);
    };
    if (currentIndex >= 0) {
        for (let step = 1; step <= 2 && chosen.length < Math.min(2, limit); step += 1) {
            const neighbor = safeQueue[(currentIndex + step) % safeQueue.length];
            if (neighbor && String(neighbor.id) !== String(currentId)) {
                addCandidate(neighbor);
            }
        }
    }
    const freshRemainder = pool.filter(item => !chosenIds.has(String(item.id)) && !recentIds.has(String(item.id)));
    const fallbackRemainder = pool.filter(item => !chosenIds.has(String(item.id)) && recentIds.has(String(item.id)));
    const sampleFrom = list => {
        const copy = [...list];
        for (let index = copy.length - 1; index > 0 && chosen.length < limit; index -= 1) {
            const swapIndex = Math.floor(Math.random() * (index + 1));
            [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
            addCandidate(copy[index]);
        }
        if (copy.length && chosen.length < limit) {
            addCandidate(copy[0]);
        }
    };
    sampleFrom(freshRemainder);
    if (chosen.length < limit) {
        sampleFrom(fallbackRemainder);
    }
    return chosen.slice(0, limit);
}

const PLAY_MODES = {
    loop: {
        label: '列表循环',
        next: 'one',
        icon: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>',
    },
    one: {
        label: '单曲循环',
        next: 'shuffle',
        icon: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/></svg>',
    },
    shuffle: {
        label: '随机播放',
        next: 'heartbeat',
        icon: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/></svg>',
    },
    heartbeat: {
        label: '心动模式',
        next: 'loop',
        icon: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.5 12.6 12 20l-7.5-7.4A5 5 0 0 1 12 6a5 5 0 0 1 7.5 6.6Z"/><path d="M7.5 12h2l1.2-2.4 2.2 4.8 1.3-2.4h2.3"/></svg>',
    },
};

function currentPlayMode() {
    const mode = extension_settings[EXTENSION_KEY]?.playMode;
    return PLAY_MODES[mode] ? mode : 'loop';
}

function shuffleEnabled() {
    return currentPlayMode() === 'shuffle';
}

function heartbeatEnabled() {
    return currentPlayMode() === 'heartbeat';
}

function applyPlayModeToAudio() {
    const audio = element('nmcnativePlayerAudio');
    if (audio) {
        // 单曲循环: let the browser loop the current track; "ended" then never fires.
        audio.loop = currentPlayMode() === 'one';
    }
}

function renderPlayModeButton() {
    const button = element('nmcnativePlayMode');
    if (!button) {
        return;
    }
    const mode = currentPlayMode();
    const info = PLAY_MODES[mode];
    button.dataset.mode = mode;
    button.innerHTML = info.icon;
    button.title = `${info.label}（点击切换为${PLAY_MODES[info.next].label}）`;
    button.setAttribute('aria-label', `播放顺序：${info.label}`);
}

function setPlayMode(mode, { notify = true } = {}) {
    const next = PLAY_MODES[mode] ? mode : 'loop';
    if (next !== 'heartbeat') {
        state.heartbeatBusy = false;
        state.heartbeatToken += 1;
    }
    extension_settings[EXTENSION_KEY].playMode = next;
    saveSettingsDebounced();
    applyPlayModeToAudio();
    renderPlayModeButton();
    if (notify) {
        setMessage(`已切换为「${PLAY_MODES[next].label}」。`, 'info');
    }
}

function pickShuffleSong(queue, currentId) {
    const pool = (Array.isArray(queue) ? queue : [])
        .filter(item => item?.id && String(item.id) !== String(currentId));
    if (!pool.length) {
        return queue?.[0] || null;
    }
    // Avoid replaying the last few songs until about half the list has been heard.
    const avoidCount = Math.min(30, Math.floor(pool.length / 2));
    const recent = new Set(state.playerHistory.slice(-avoidCount).map(String));
    const fresh = pool.filter(item => !recent.has(String(item.id)));
    const source = fresh.length ? fresh : pool;
    return source[Math.floor(Math.random() * source.length)] || null;
}

// ---- Track list actions (播放全部 / 随机播放 / 心动模式), like the NetEase mobile playlist page
function renderTrackActions() {
    const row = element('nmcnativeTrackActions');
    if (!row) {
        return;
    }
    row.hidden = state.playerPlaylistTracks.length === 0;
    setText('nmcnativeTracksPlayAllCount', state.playerPlaylistTracks.length ? `${state.playerPlaylistTracks.length}` : '');
    const heartbeatBtn = element('nmcnativeTracksHeartbeat');
    if (heartbeatBtn) {
        const activePlaylist = findPlayerPlaylist(element('nmcnativePlayerPlaylist')?.value || '');
        const isLikedPlaylist = Boolean(
            activePlaylist?.isLiked && String(activePlaylist.id) !== DAILY_PLAYLIST_ID,
        );
        heartbeatBtn.hidden = !isLikedPlaylist;
    }
}

function resetHeartbeatState() {
    state.heartbeatPlaylistId = '';
    state.heartbeatBusy = false;
    state.heartbeatToken += 1;
}

async function activateHeartbeatMode({ fromLikedDrawer = false } = {}) {
    if (state.statusLoaded && !state.loggedIn) {
        setPlayMode('loop', { notify: false });
        setMessage('请先登录网易云账号后再开启心动模式。', 'warning');
        return;
    }
    if (state.heartbeatBusy) {
        return;
    }
    const startEpoch = state.accountEpoch;
    setPlayMode('heartbeat', { notify: false });
    const reqToken = ++state.heartbeatToken;
    state.heartbeatBusy = true;
    setMessage('正在获取网易云「心动模式」推荐队列...', 'info');
    try {
        const likedPlaylist = state.playerPlaylists.find(
            item => item?.isLiked && String(item.id) !== DAILY_PLAYLIST_ID,
        );
        let seedCandidate = null;
        if (fromLikedDrawer && state.playerPlaylistTracks.length) {
            const currentInLiked = state.playerSong?.id
                ? state.playerPlaylistTracks.find(item => String(item.id) === String(state.playerSong.id))
                : null;
            seedCandidate = currentInLiked
                || state.playerPlaylistTracks[Math.floor(Math.random() * state.playerPlaylistTracks.length)];
        } else if (state.playerSong?.id) {
            seedCandidate = state.playerSong;
        }
        const params = new URLSearchParams();
        if (likedPlaylist?.id) {
            params.set('playlist_id', String(likedPlaylist.id));
        }
        if (seedCandidate?.id && /^\d{1,20}$/.test(String(seedCandidate.id))) {
            params.set('song_id', String(seedCandidate.id));
            params.set('start_song_id', String(seedCandidate.id));
        }
        const querySuffix = params.toString() ? `?${params.toString()}` : '';
        const result = await api(`/intelligence-list${querySuffix}`, { timeoutMs: 30_000 });
        if (state.accountEpoch !== startEpoch || state.heartbeatToken !== reqToken || !heartbeatEnabled()) {
            return;
        }
        const apiSongs = Array.isArray(result?.songs) ? result.songs : [];
        if (!apiSongs.length) {
            setPlayMode('loop', { notify: false });
            setMessage('「我喜欢的音乐」暂无可用心动推荐曲目，已切回列表循环。', 'warning');
            return;
        }
        state.heartbeatPlaylistId = String(result?.playlistId || likedPlaylist?.id || '');
        const effectiveSeed = seedCandidate || result?.seedSong || apiSongs[0] || null;
        const queue = buildHeartbeatQueue(effectiveSeed, apiSongs);
        if (!queue.length) {
            setPlayMode('loop', { notify: false });
            setMessage('未能获取到心动模式推荐曲目，已切回列表循环。', 'warning');
            return;
        }
        state.playerSelectionSource = 'playlist';
        const keepCurrentPlaying = !fromLikedDrawer
            && Boolean(state.playerSong?.id)
            && String(state.playerSong.id) === String(queue[0].id);
        if (keepCurrentPlaying) {
            state.playerQueue = queue;
            state.playerQueueIndex = 0;
            setMessage(`已开启「心动模式」，后续已准备 ${Math.max(0, queue.length - 1)} 首红心与心动新歌。`, 'success');
            return;
        }
        await loadPlayerSong(queue[0], { autoplay: Boolean(fromLikedDrawer), queue });
        if (state.accountEpoch !== startEpoch || state.heartbeatToken !== reqToken || !heartbeatEnabled()) {
            return;
        }
        renderPlayerPlaylistTrackChoices();
        setMessage(`已开启「心动模式」，共准备 ${queue.length} 首心动曲目。`, 'success');
    } catch (error) {
        if (state.accountEpoch !== startEpoch || state.heartbeatToken !== reqToken) {
            return;
        }
        if (currentPlayMode() === 'heartbeat') {
            setPlayMode('loop', { notify: false });
        }
        setMessage(error?.message || '开启心动模式失败，已切回列表循环。', 'warning');
    } finally {
        if (state.heartbeatToken === reqToken) {
            state.heartbeatBusy = false;
        }
    }
}

async function refillHeartbeatQueueIfNeeded() {
    if (!heartbeatEnabled() || state.heartbeatBusy || !state.loggedIn || !state.playerQueue.length) {
        return;
    }
    const tailSong = state.playerQueue.at(-1);
    if (!tailSong?.id || !/^\d{1,20}$/.test(String(tailSong.id))) {
        return;
    }
    const startEpoch = state.accountEpoch;
    const reqToken = ++state.heartbeatToken;
    state.heartbeatBusy = true;
    try {
        const likedPlaylist = state.playerPlaylists.find(
            item => item?.isLiked && String(item.id) !== DAILY_PLAYLIST_ID,
        );
        const pid = state.heartbeatPlaylistId || likedPlaylist?.id || '';
        const params = new URLSearchParams({ song_id: String(tailSong.id) });
        if (pid) {
            params.set('playlist_id', String(pid));
        }
        if (state.playerSong?.id && /^\d{1,20}$/.test(String(state.playerSong.id))) {
            params.set('start_song_id', String(state.playerSong.id));
        }
        const result = await api(`/intelligence-list?${params.toString()}`, { timeoutMs: 25_000 });
        if (state.accountEpoch !== startEpoch || state.heartbeatToken !== reqToken || !heartbeatEnabled()) {
            return;
        }
        const existingIds = new Set(state.playerQueue.map(item => String(item?.id || '')));
        const appended = (Array.isArray(result?.songs) ? result.songs : [])
            .filter(item => item?.id && !existingIds.has(String(item.id)) && existingIds.add(String(item.id)));
        if (appended.length) {
            state.playerQueue = [...state.playerQueue, ...appended].slice(-120);
        }
    } catch {
        // Silent background refill failure falls back to existing queue wrap-around.
    } finally {
        if (state.heartbeatToken === reqToken) {
            state.heartbeatBusy = false;
        }
    }
}
// --- END_HEARTBEAT_FLOW ---

async function playLoadedTracks({ shuffle = false } = {}) {
    const tracks = state.playerPlaylistTracks;
    if (!tracks.length) {
        throw new Error('这个歌单里还没有歌曲');
    }
    if (shuffle) {
        setPlayMode('shuffle', { notify: false });
    } else if (currentPlayMode() === 'shuffle') {
        setPlayMode('loop', { notify: false });
    }
    state.playerSelectionSource = 'playlist';
    const first = shuffle ? tracks[Math.floor(Math.random() * tracks.length)] : tracks[0];
    await loadPlayerSong(first, { autoplay: true, queue: tracks });
    renderPlayerPlaylistTrackChoices();
    setMessage(shuffle ? '已随机播放这个歌单。' : '已从第一首开始播放。', 'success');
}

// ---- Discover: recommended playlists, charts, categories and playlist search
const DISCOVER_FALLBACK_CATEGORIES = ['华语', '流行', '摇滚', '民谣', '电子', '轻音乐', 'ACG', '古风', '说唱', '欧美', '日语', '影视原声', '治愈', '夜晚'];

function formatPlayCount(value) {
    const count = Number(value) || 0;
    if (count >= 1e8) {
        return `${(count / 1e8).toFixed(count >= 1e9 ? 0 : 1).replace(/\.0$/, '')}亿`;
    }
    if (count >= 1e4) {
        return `${Math.floor(count / 1e4)}万`;
    }
    return count ? String(count) : '';
}

function ensureDiscoverLoaded() {
    if (!state.discoverCategoriesLoaded) {
        state.discoverCategoriesLoaded = true;
        void api('/discover/categories')
            .then(result => {
                const list = Array.isArray(result?.categories) ? result.categories.filter(Boolean) : [];
                state.discoverCategories = list.length ? list : DISCOVER_FALLBACK_CATEGORIES;
            })
            .catch(() => {
                state.discoverCategories = DISCOVER_FALLBACK_CATEGORIES;
            })
            .finally(renderDiscoverChips);
    }
    if (!state.discoverLoaded && !state.discoverLoading) {
        void loadDiscover({ kind: state.discoverKind || 'recommend', cat: state.discoverCat, keyword: state.discoverKeyword });
    }
}

async function loadDiscover({ kind = 'recommend', cat = '', keyword = '', append = false } = {}) {
    const token = ++state.discoverLoadToken;
    if (!append) {
        state.discoverKind = kind;
        state.discoverCat = cat;
        state.discoverKeyword = keyword;
        state.discoverPlaylists = [];
        state.discoverMore = false;
        state.discoverOffset = 0;
        state.discoverError = '';
        const grid = element('nmcnativeDiscoverGrid');
        if (grid) {
            grid.scrollTop = 0;
        }
    }
    state.discoverLoading = true;
    renderDiscoverChips();
    renderDiscoverGrid();
    const params = new URLSearchParams({
        kind: state.discoverKind,
        offset: String(append ? state.discoverOffset : 0),
    });
    if (state.discoverKind === 'category') {
        params.set('cat', state.discoverCat);
    }
    if (state.discoverKind === 'search') {
        params.set('keyword', state.discoverKeyword);
    }
    try {
        const result = await api(`/discover/playlists?${params.toString()}`);
        if (token !== state.discoverLoadToken) {
            return;
        }
        const seen = new Set(state.discoverPlaylists.map(item => String(item.id)));
        for (const playlist of Array.isArray(result?.playlists) ? result.playlists : []) {
            const id = String(playlist?.id || '');
            if (!id || seen.has(id)) {
                continue;
            }
            seen.add(id);
            state.discoverPlaylists.push(playlist);
            state.discoverCache.set(id, playlist);
        }
        state.discoverMore = result?.more === true;
        state.discoverOffset = Number(result?.nextOffset) || state.discoverPlaylists.length;
        state.discoverLoaded = true;
    } catch (error) {
        if (token !== state.discoverLoadToken) {
            return;
        }
        state.discoverError = error?.message || String(error);
    } finally {
        if (token === state.discoverLoadToken) {
            state.discoverLoading = false;
            renderDiscoverGrid();
        }
    }
}

function renderDiscoverChips() {
    const row = element('nmcnativeDiscoverChips');
    if (!row) {
        return;
    }
    const chips = [
        { key: 'recommend', label: '推荐', active: state.discoverKind === 'recommend' },
        { key: 'toplist', label: '排行榜', active: state.discoverKind === 'toplist' },
    ];
    const categories = state.discoverCategories.length ? state.discoverCategories : DISCOVER_FALLBACK_CATEGORIES;
    for (const cat of categories) {
        chips.push({ key: 'category', cat, label: cat, active: state.discoverKind === 'category' && state.discoverCat === cat });
    }
    row.replaceChildren(...chips.map(chip => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'nmcnative-chip';
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', String(chip.active));
        button.classList.toggle('active', chip.active);
        button.textContent = chip.label;
        button.addEventListener('click', () => {
            if (chip.active && !state.discoverError) {
                return;
            }
            void loadDiscover({ kind: chip.key, cat: chip.cat || '' });
        });
        return button;
    }));
}

function renderDailyHeroCard() {
    const card = element('nmcnativeDailyHero');
    if (!card) {
        return;
    }
    const now = new Date();
    const monthNames = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    setText('nmcnativeDailyMonth', monthNames[now.getMonth()] || '');
    setText('nmcnativeDailyDay', String(now.getDate()).padStart(2, '0'));
    const isLoaded = String(state.loadedPlaylistTracksId) === DAILY_PLAYLIST_ID && state.playerPlaylistTracks.length > 0;
    const audio = element('nmcnativePlayerAudio');
    const isPlayingDaily = isLoaded && state.playerSelectionSource === 'playlist' && Boolean(audio?.src && !audio.paused);
    card.classList.toggle('is-playing', isPlayingDaily);
    const subText = !state.loggedIn
        ? '登录后可用'
        : isLoaded
            ? `${state.playerPlaylistTracks.length} 首${isPlayingDaily ? ' · 播放中' : ''}`
            : '每日 6:00';
    setText('nmcnativeDailyHeroSub', subText);
    const playBtn = element('nmcnativeDailyPlayBtn');
    const shuffleBtn = element('nmcnativeDailyShuffleBtn');
    const peekBtn = element('nmcnativeDailyPeekBtn');
    if (playBtn) {
        playBtn.disabled = !state.loggedIn;
    }
    if (shuffleBtn) {
        shuffleBtn.disabled = !state.loggedIn;
    }
    if (peekBtn) {
        peekBtn.disabled = !state.loggedIn;
    }
}

async function openDailyRecommendation({ autoplay = true, shuffle = false, openTracks = false } = {}) {
    if (!state.loggedIn) {
        activateTab('account', { userInitiated: true });
        activateSettingsSubtab('account');
        setMessage('请先扫码登录', 'info');
        return;
    }
    state.playerSelectionSource = 'playlist';
    state.tracksOrigin = 'discover';
    if (shuffle) {
        setPlayMode('shuffle', { notify: false });
    }
    await withBusy('正在读取日推...', async () => {
        await loadPlayerPlaylistTracks({
            autoplay,
            playlistId: DAILY_PLAYLIST_ID,
            silent: !openTracks && !autoplay,
        });
        if (openTracks) {
            activateTab('player', { userInitiated: true });
            setPlaylistDrawerOpen(true, { source: 'tracks' });
        } else if (autoplay) {
            activateTab('player', { userInitiated: true });
        }
    });
}

function createDiscoverCard(playlist) {
    const id = String(playlist.id);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'nmcnative-discover-card';
    card.dataset.playlistId = id;
    card.setAttribute('role', 'listitem');
    card.title = `播放「${playlist.name || '歌单'}」`;
    const isCurrent = String(state.loadedPlaylistTracksId) === id;
    card.classList.toggle('is-current', isCurrent);

    const cover = document.createElement('span');
    cover.className = 'nmcnative-discover-cover';
    const art = document.createElement('span');
    art.className = 'nmcnative-discover-art';
    renderArtworkSlot(art, playlist.coverUrl, 'fa-compact-disc');
    cover.append(art);
    const count = formatPlayCount(playlist.playCount);
    if (count) {
        const badge = document.createElement('span');
        badge.className = 'nmcnative-discover-count';
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-play';
        icon.setAttribute('aria-hidden', 'true');
        badge.append(icon, document.createTextNode(count));
        cover.append(badge);
    }
    const peek = document.createElement('span');
    peek.className = 'nmcnative-discover-peek';
    peek.dataset.discoverAction = 'peek';
    peek.title = '查看歌单曲目';
    const peekIcon = document.createElement('i');
    peekIcon.className = 'fa-solid fa-list-ul';
    peekIcon.setAttribute('aria-hidden', 'true');
    peek.append(peekIcon);
    cover.append(peek);

    const play = document.createElement('span');
    play.className = 'nmcnative-discover-play';
    play.setAttribute('aria-hidden', 'true');
    const playIcon = document.createElement('i');
    playIcon.className = isCurrent ? 'fa-solid fa-chart-simple' : 'fa-solid fa-play';
    play.append(playIcon);
    cover.append(play);

    const name = document.createElement('span');
    name.className = 'nmcnative-discover-name';
    name.textContent = playlist.name || '未命名歌单';
    card.append(cover, name);
    const noteText = playlist.note || (playlist.trackCount ? `${playlist.trackCount} 首` : '');
    if (noteText) {
        const note = document.createElement('span');
        note.className = 'nmcnative-discover-note';
        note.textContent = noteText;
        card.append(note);
    }
    card.addEventListener('click', event => {
        state.discoverCache.set(id, playlist);
        state.playerSelectionSource = 'playlist';
        state.tracksOrigin = 'discover';
        const peekOnly = Boolean(event.target?.closest?.('[data-discover-action="peek"]'));
        void withBusy(
            peekOnly ? `正在读取「${playlist.name || '歌单'}」曲目...` : `正在播放「${playlist.name || '歌单'}」...`,
            async () => {
                await loadPlayerPlaylistTracks({ autoplay: !peekOnly, playlistId: id });
                activateTab('player', { userInitiated: true });
                if (peekOnly) {
                    setPlaylistDrawerOpen(true, { source: 'tracks' });
                }
            },
        );
    });
    return card;
}

function renderDiscoverGrid() {
    const grid = element('nmcnativeDiscoverGrid');
    const more = element('nmcnativeDiscoverMore');
    if (!grid) {
        return;
    }
    const nodes = [];
    if (state.discoverPlaylists.length) {
        nodes.push(...state.discoverPlaylists.map(createDiscoverCard));
    } else if (state.discoverLoading) {
        for (let index = 0; index < 6; index += 1) {
            const skeleton = document.createElement('span');
            skeleton.className = 'nmcnative-discover-card is-skeleton';
            skeleton.setAttribute('aria-hidden', 'true');
            const cover = document.createElement('span');
            cover.className = 'nmcnative-discover-cover';
            const line = document.createElement('span');
            line.className = 'nmcnative-discover-skeleton-line';
            skeleton.append(cover, line);
            nodes.push(skeleton);
        }
    } else {
        const empty = document.createElement('div');
        empty.className = 'nmcnative-discover-empty';
        const text = document.createElement('p');
        text.className = 'nmcnative-list-empty';
        text.textContent = state.discoverError
            ? (/\(404\)/.test(state.discoverError)
                ? '请重启酒馆后端以加载新版接口'
                : state.discoverError)
            : '暂无歌单';
        empty.append(text);
        if (state.discoverError) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'nmcnative-discover-more';
            retry.textContent = '重试';
            retry.addEventListener('click', () => {
                void loadDiscover({ kind: state.discoverKind, cat: state.discoverCat, keyword: state.discoverKeyword });
            });
            empty.append(retry);
        }
        nodes.push(empty);
    }
    grid.replaceChildren(...nodes);
    grid.setAttribute('aria-busy', String(state.discoverLoading));
    if (more) {
        more.hidden = !(state.discoverMore && state.discoverPlaylists.length);
        more.disabled = state.discoverLoading;
        more.textContent = state.discoverLoading ? '加载中…' : '加载更多';
    }
}

const DISCOVER_ALL_PREVIEW_LIMIT = 6;

function syncDiscoverSearchClearButton() {
    const clearBtn = element('nmcnativeDiscoverClear');
    const input = element('nmcnativeDiscoverSearchInput');
    if (clearBtn) {
        clearBtn.hidden = !input?.value && state.discoverMode !== 'search';
    }
}

function setDiscoverSearchScope(scope) {
    const next = ['all', 'songs', 'playlists'].includes(scope) ? scope : 'all';
    state.discoverSearchScope = next;
    document.querySelectorAll('[data-nmcnative-search-scope]').forEach(btn => {
        const active = btn.dataset.nmcnativeSearchScope === next;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
    });
    renderDiscoverSearchView();
}

function exitDiscoverSearch() {
    state.discoverSearchToken += 1;
    state.discoverMode = 'browse';
    state.discoverSearchLoading = false;
    state.discoverSongLoading = false;
    state.discoverPlaylistLoading = false;
    state.discoverSearchError = '';
    const input = element('nmcnativeDiscoverSearchInput');
    if (input) {
        input.value = '';
    }
    syncDiscoverSearchClearButton();
    const browse = element('nmcnativeDiscoverBrowse');
    const results = element('nmcnativeDiscoverSearchView');
    if (browse) {
        browse.hidden = false;
    }
    if (results) {
        results.hidden = true;
    }
    ensureDiscoverLoaded();
}

async function fetchDiscoverSearch({ keyword, type = 'all', offset = 0 }) {
    const params = new URLSearchParams({
        keyword,
        type,
        offset: String(offset),
    });
    try {
        return await api(`/discover/search?${params.toString()}`);
    } catch (error) {
        if (!/\(404\)/.test(String(error?.message || ''))) {
            throw error;
        }
        const wantSongs = (type === 'all' || type === 'songs') && offset === 0;
        const wantPlaylists = type === 'all' || type === 'playlists';
        const [songsSettled, playlistsSettled] = await Promise.allSettled([
            wantSongs
                ? api('/search-with-lyric', { method: 'POST', body: { keyword, limit: 10 } })
                : Promise.resolve([]),
            wantPlaylists
                ? api(`/discover/playlists?${new URLSearchParams({ kind: 'search', keyword, offset: String(offset) }).toString()}`)
                : Promise.resolve({ playlists: [], more: false }),
        ]);
        if (songsSettled.status === 'rejected' && playlistsSettled.status === 'rejected') {
            throw songsSettled.reason || playlistsSettled.reason || error;
        }
        const songs = songsSettled.status === 'fulfilled' && Array.isArray(songsSettled.value)
            ? songsSettled.value
            : [];
        const plData = playlistsSettled.status === 'fulfilled' ? playlistsSettled.value : {};
        return {
            keyword,
            type,
            songs,
            songMore: false,
            nextSongOffset: songs.length,
            playlists: Array.isArray(plData?.playlists) ? plData.playlists : [],
            playlistMore: plData?.more === true,
            nextPlaylistOffset: Number(plData?.nextOffset) || 0,
        };
    }
}

function renderDiscoverSearchSongs() {
    const list = element('nmcnativePlayerSearchList');
    const moreBtn = element('nmcnativeSearchMoreSongs');
    const allBtn = element('nmcnativeSearchAllSongs');
    const playAllBtn = element('nmcnativeSearchPlayAll');
    if (!list) {
        return;
    }
    const scope = state.discoverSearchScope;
    const totalLoaded = state.discoverSearchSongs.length;
    const visibleSongs = scope === 'all'
        ? state.discoverSearchSongs.slice(0, DISCOVER_ALL_PREVIEW_LIMIT)
        : state.discoverSearchSongs;
    list.replaceChildren();
    if (visibleSongs.length) {
        list.append(...visibleSongs.map(createDiscoverSongRow));
    } else if (state.discoverSearchLoading || state.discoverSongLoading) {
        for (let idx = 0; idx < 4; idx += 1) {
            const sk = document.createElement('div');
            sk.className = 'nmcnative-search-song-skeleton';
            sk.setAttribute('aria-hidden', 'true');
            list.append(sk);
        }
    } else if (scope === 'songs') {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = '无匹配单曲';
        list.append(empty);
    }
    if (playAllBtn) {
        playAllBtn.hidden = totalLoaded === 0;
    }
    if (allBtn) {
        allBtn.hidden = !(scope === 'all' && (totalLoaded > DISCOVER_ALL_PREVIEW_LIMIT || state.discoverSongMore));
    }
    if (moreBtn) {
        moreBtn.hidden = !(scope === 'songs' && state.discoverSongMore && totalLoaded > 0);
        moreBtn.disabled = state.discoverSongLoading;
        moreBtn.textContent = state.discoverSongLoading ? '加载中…' : '加载更多';
    }
}

function renderDiscoverSearchPlaylists() {
    const grid = element('nmcnativeSearchPlaylistGrid');
    const moreBtn = element('nmcnativeSearchMorePlaylists');
    const allBtn = element('nmcnativeSearchAllPlaylists');
    if (!grid) {
        return;
    }
    const scope = state.discoverSearchScope;
    const totalLoaded = state.discoverSearchPlaylists.length;
    const visiblePlaylists = scope === 'all'
        ? state.discoverSearchPlaylists.slice(0, DISCOVER_ALL_PREVIEW_LIMIT)
        : state.discoverSearchPlaylists;
    grid.replaceChildren();
    if (visiblePlaylists.length) {
        grid.append(...visiblePlaylists.map(createDiscoverCard));
    } else if (state.discoverSearchLoading || state.discoverPlaylistLoading) {
        for (let idx = 0; idx < 3; idx += 1) {
            const skeleton = document.createElement('span');
            skeleton.className = 'nmcnative-discover-card is-skeleton';
            skeleton.setAttribute('aria-hidden', 'true');
            const cover = document.createElement('span');
            cover.className = 'nmcnative-discover-cover';
            const line = document.createElement('span');
            line.className = 'nmcnative-discover-skeleton-line';
            skeleton.append(cover, line);
            grid.append(skeleton);
        }
    } else if (scope === 'playlists') {
        const empty = document.createElement('div');
        empty.className = 'nmcnative-discover-empty';
        const text = document.createElement('p');
        text.className = 'nmcnative-list-empty';
        text.textContent = '无匹配歌单';
        empty.append(text);
        grid.append(empty);
    }
    if (allBtn) {
        allBtn.hidden = !(scope === 'all' && (totalLoaded > DISCOVER_ALL_PREVIEW_LIMIT || state.discoverPlaylistMore));
    }
    if (moreBtn) {
        moreBtn.hidden = !(scope === 'playlists' && state.discoverPlaylistMore && totalLoaded > 0);
        moreBtn.disabled = state.discoverPlaylistLoading;
        moreBtn.textContent = state.discoverPlaylistLoading ? '加载中…' : '加载更多';
    }
}

function renderDiscoverSearchView() {
    const browse = element('nmcnativeDiscoverBrowse');
    const results = element('nmcnativeDiscoverSearchView');
    if (!browse || !results) {
        return;
    }
    const inSearch = state.discoverMode === 'search';
    browse.hidden = inSearch;
    results.hidden = !inSearch;
    syncDiscoverSearchClearButton();
    if (!inSearch) {
        return;
    }
    const scope = state.discoverSearchScope;
    const hasSongs = state.discoverSearchSongs.length > 0;
    const hasPlaylists = state.discoverSearchPlaylists.length > 0;
    const loading = state.discoverSearchLoading;
    const emptyBox = element('nmcnativeSearchEmpty');
    const songsSection = element('nmcnativeSearchSongsSection');
    const playlistsSection = element('nmcnativeSearchPlaylistsSection');

    const totalEmpty = !loading && (state.discoverSearchError || (!hasSongs && !hasPlaylists));
    if (emptyBox) {
        emptyBox.hidden = !totalEmpty;
        emptyBox.replaceChildren();
        if (totalEmpty) {
            const p = document.createElement('p');
            p.className = 'nmcnative-list-empty';
            p.textContent = state.discoverSearchError || '无搜索结果';
            emptyBox.append(p);
            if (state.discoverSearchError) {
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'nmcnative-discover-more';
                retry.textContent = '重试';
                retry.addEventListener('click', () => {
                    void runDiscoverSearch(state.discoverSearchKeyword);
                });
                emptyBox.append(retry);
            }
        }
    }

    if (songsSection) {
        songsSection.hidden = totalEmpty
            || scope === 'playlists'
            || (scope === 'all' && !loading && !hasSongs);
    }
    if (playlistsSection) {
        playlistsSection.hidden = totalEmpty
            || scope === 'songs'
            || (scope === 'all' && !loading && !hasPlaylists);
    }

    renderDiscoverSearchSongs();
    renderDiscoverSearchPlaylists();
}

async function runDiscoverSearch(rawKeyword = undefined) {
    const input = element('nmcnativeDiscoverSearchInput');
    const keyword = String(rawKeyword ?? input?.value ?? '').trim();
    if (!keyword) {
        if (state.discoverMode === 'search') {
            exitDiscoverSearch();
        } else {
            input?.focus();
        }
        return;
    }
    if (input && input.value.trim() !== keyword) {
        input.value = keyword;
    }
    const token = ++state.discoverSearchToken;
    state.discoverMode = 'search';
    state.discoverSearchKeyword = keyword;
    state.discoverSearchSongs = [];
    state.discoverSongMore = false;
    state.discoverSongOffset = 0;
    state.discoverSearchPlaylists = [];
    state.discoverPlaylistMore = false;
    state.discoverPlaylistOffset = 0;
    state.discoverSearchError = '';
    state.discoverSearchLoading = true;
    syncSearchSongSelect([]);
    document.querySelectorAll('[data-nmcnative-search-scope]').forEach(btn => {
        const active = btn.dataset.nmcnativeSearchScope === state.discoverSearchScope;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
    });
    renderDiscoverSearchView();

    try {
        const result = await fetchDiscoverSearch({ keyword, type: 'all', offset: 0 });
        if (token !== state.discoverSearchToken) {
            return;
        }
        const seenSongs = new Set();
        for (const song of Array.isArray(result?.songs) ? result.songs : []) {
            const id = String(song?.id || '');
            if (!id || seenSongs.has(id)) {
                continue;
            }
            seenSongs.add(id);
            state.discoverSearchSongs.push(song);
        }
        state.discoverSongMore = result?.songMore === true;
        state.discoverSongOffset = Number(result?.nextSongOffset) || state.discoverSearchSongs.length;

        const seenPlaylists = new Set();
        for (const pl of Array.isArray(result?.playlists) ? result.playlists : []) {
            const id = String(pl?.id || '');
            if (!id || seenPlaylists.has(id)) {
                continue;
            }
            seenPlaylists.add(id);
            state.discoverSearchPlaylists.push(pl);
            state.discoverCache.set(id, pl);
        }
        state.discoverPlaylistMore = result?.playlistMore === true;
        state.discoverPlaylistOffset = Number(result?.nextPlaylistOffset) || state.discoverSearchPlaylists.length;
        syncSearchSongSelect(state.discoverSearchSongs);
    } catch (error) {
        if (token !== state.discoverSearchToken) {
            return;
        }
        state.discoverSearchError = error?.message || String(error);
    } finally {
        if (token === state.discoverSearchToken) {
            state.discoverSearchLoading = false;
            renderDiscoverSearchView();
        }
    }
}

async function loadMoreDiscoverSearch(target) {
    const token = state.discoverSearchToken;
    const keyword = state.discoverSearchKeyword;
    if (!keyword || state.discoverMode !== 'search') {
        return;
    }
    if (target === 'songs') {
        if (state.discoverSongLoading || !state.discoverSongMore) {
            return;
        }
        state.discoverSongLoading = true;
        renderDiscoverSearchSongs();
        try {
            const result = await fetchDiscoverSearch({
                keyword,
                type: 'songs',
                offset: state.discoverSongOffset,
            });
            if (token !== state.discoverSearchToken) {
                return;
            }
            const seen = new Set(state.discoverSearchSongs.map(item => String(item.id)));
            for (const song of Array.isArray(result?.songs) ? result.songs : []) {
                const id = String(song?.id || '');
                if (!id || seen.has(id)) {
                    continue;
                }
                seen.add(id);
                state.discoverSearchSongs.push(song);
            }
            state.discoverSongMore = result?.songMore === true;
            state.discoverSongOffset = Number(result?.nextSongOffset) || state.discoverSearchSongs.length;
            syncSearchSongSelect(state.discoverSearchSongs);
        } catch (error) {
            setMessage(error?.message || String(error), 'error');
        } finally {
            if (token === state.discoverSearchToken) {
                state.discoverSongLoading = false;
                renderDiscoverSearchSongs();
            }
        }
        return;
    }
    if (target === 'playlists') {
        if (state.discoverPlaylistLoading || !state.discoverPlaylistMore) {
            return;
        }
        state.discoverPlaylistLoading = true;
        renderDiscoverSearchPlaylists();
        try {
            const result = await fetchDiscoverSearch({
                keyword,
                type: 'playlists',
                offset: state.discoverPlaylistOffset,
            });
            if (token !== state.discoverSearchToken) {
                return;
            }
            const seen = new Set(state.discoverSearchPlaylists.map(item => String(item.id)));
            for (const pl of Array.isArray(result?.playlists) ? result.playlists : []) {
                const id = String(pl?.id || '');
                if (!id || seen.has(id)) {
                    continue;
                }
                seen.add(id);
                state.discoverSearchPlaylists.push(pl);
                state.discoverCache.set(id, pl);
            }
            state.discoverPlaylistMore = result?.playlistMore === true;
            state.discoverPlaylistOffset = Number(result?.nextPlaylistOffset) || state.discoverSearchPlaylists.length;
        } catch (error) {
            setMessage(error?.message || String(error), 'error');
        } finally {
            if (token === state.discoverSearchToken) {
                state.discoverPlaylistLoading = false;
                renderDiscoverSearchPlaylists();
            }
        }
    }
}

function isSongLiked(songId) {
    return Boolean(songId)
        && state.likedSongIdsAccountId === String(state.activeAccountId || '')
        && state.likedSongIds.has(String(songId));
}

function renderLikeButton() {
    const button = element('nmcnativePlayerLike');
    if (!button) {
        return;
    }
    const songId = String(state.playerSong?.id || '');
    button.hidden = false;
    button.disabled = !songId || !state.loggedIn;
    const liked = isSongLiked(songId);
    button.setAttribute('aria-pressed', String(liked));
    const label = liked ? '取消喜欢（移出「我喜欢的音乐」）' : '喜欢（收藏到「我喜欢的音乐」）';
    button.title = label;
    button.setAttribute('aria-label', label);
    const icon = button.querySelector('i');
    if (icon) {
        icon.className = `${liked ? 'fa-solid' : 'fa-regular'} fa-heart`;
    }
    button.classList.toggle('is-pending', state.likeBusySongIds.has(songId));
}

async function refreshLikedSongIds() {
    if (!state.loggedIn) {
        return;
    }
    const startEpoch = state.accountEpoch;
    const accountId = String(state.activeAccountId || '');
    try {
        const result = await api('/liked-song-ids');
        if (state.accountEpoch !== startEpoch || String(state.activeAccountId || '') !== accountId) {
            return;
        }
        state.likedSongIds = new Set((Array.isArray(result?.ids) ? result.ids : []).map(String));
        state.likedSongIdsAccountId = accountId;
    } catch {
        // Non-fatal: the heart simply starts empty and liking still works.
    }
    renderLikeButton();
}

async function toggleLikeCurrentSong() {
    const song = state.playerSong;
    const songId = String(song?.id || '');
    if (!songId) {
        throw new Error('当前没有正在播放的歌曲');
    }
    if (!state.loggedIn) {
        throw new Error('请先登录网易云账号');
    }
    if (state.likeBusySongIds.has(songId)) {
        return;
    }
    const startEpoch = state.accountEpoch;
    const accountId = String(state.activeAccountId || '');
    const accountUid = String(state.activeAccountUid || '');
    const nextLiked = !isSongLiked(songId);
    state.likeBusySongIds.add(songId);
    renderLikeButton();
    try {
        await api('/like-song', {
            method: 'POST',
            body: {
                song_id: songId,
                like: nextLiked,
                ...(accountUid ? { expectedAccountUid: accountUid } : {}),
            },
        });
        assertSameAccount(startEpoch, accountId, accountUid);
        if (state.likedSongIdsAccountId !== accountId) {
            state.likedSongIds = new Set();
            state.likedSongIdsAccountId = accountId;
        }
        if (nextLiked) {
            state.likedSongIds.add(songId);
        } else {
            state.likedSongIds.delete(songId);
        }
        const likedPlaylist = state.playerPlaylists.find(item => item.isLiked);
        if (likedPlaylist) {
            likedPlaylist.trackCount = Math.max(0, (Number(likedPlaylist.trackCount) || 0) + (nextLiked ? 1 : -1));
            renderPlayerPlaylistChoices();
        }
        setMessage(
            nextLiked
                ? `已喜欢《${song.name || '当前歌曲'}》`
                : `已取消喜欢《${song.name || '当前歌曲'}》`,
            'success',
        );
    } finally {
        state.likeBusySongIds.delete(songId);
        renderLikeButton();
    }
}

async function playNextPlayerSong({ automatic = false } = {}) {
    if (automatic && !extension_settings[EXTENSION_KEY].continuousPlayback) {
        return;
    }
    if (!state.playerQueue.length) {
        throw new Error('播放队列为空');
    }
    if (automatic && state.playerAutoAdvancing) {
        return;
    }
    if (automatic) {
        state.playerAutoAdvancing = true;
    }
    const startLoadToken = state.playerLoadToken;
    const startEpoch = state.accountEpoch;
    const startCharacterName = activeCharacterName();
    try {
        const currentId = String(state.playerSong?.id || '');
        const currentIndex = state.playerQueue.findIndex(
            item => String(item.id) === currentId,
        );
        let selected = null;
        let autoNextReason = '';
        if (
            automatic
            && extension_settings[EXTENSION_KEY].characterAutoSelect
            && state.playerQueue.length > 1
            && (hasActiveCharacterOrGroup() || secondaryAiModuleEnabled('autoNext'))
        ) {
            const queueCandidates = pickAutoNextCandidates(state.playerQueue, currentId, currentIndex, 8);
            const [currentSongContext, candidates] = await Promise.all([
                songContextForGeneration(state.playerSong, { maxLyricChars: 1000 }),
                Promise.all(queueCandidates.map(async item => ({
                    songId: String(item.id),
                    name: item.name,
                    artist: item.artist || '',
                    lyrics: await getSongLyricsText(item, { maxChars: 600 }),
                }))),
            ]);
            try {
                const parsed = await quietJson(
                    renderPrompt('autoNext', {
                        currentSong: currentSongContext.text,
                        candidates: JSON.stringify(candidates),
                    }),
                    { candidateGuard: false, task: 'autoNext' },
                    {
                        validate: value => value?.songId !== undefined && value?.songId !== null,
                        expect: 'songId',
                        label: '自动选下一首',
                        // Runs unattended at the end of a song: never pop a dialog,
                        // just log and fall back to the next song in order.
                        askOnFailure: false,
                    },
                );
                // Strictly match against queueCandidates (which excludes currentId) so
                // a model echoing currentSong's ID can never replay the finished song in a loop.
                selected = queueCandidates.find(
                    item => String(item.id) === String(parsed?.songId),
                ) || null;
                if (selected) {
                    autoNextReason = extractPersistedRecommendationReason(parsed?.reason, 160);
                }
            } catch {
                selected = null;
            }
        }
        if (state.accountEpoch !== startEpoch || state.playerLoadToken !== startLoadToken) {
            return;
        }
        if (!selected && shuffleEnabled()) {
            selected = pickShuffleSong(state.playerQueue, currentId);
        }
        if (!selected) {
            const fallbackIndex = currentIndex >= 0
                ? (currentIndex + 1) % state.playerQueue.length
                : 0;
            selected = state.playerQueue[fallbackIndex];
        }
        if (!selected) {
            throw new Error('无法选择下一首歌曲');
        }
        if (autoNextReason) {
            recordCharacterRecommendations([{
                songId: selected.id,
                songName: selected.name,
                artist: selected.artist || '',
                coverUrl: selected.coverUrl || '',
                reason: autoNextReason,
                characterName: startCharacterName,
                source: 'autoNext',
                createdAt: Date.now(),
            }]);
        }
        if (automatic && selected.id) {
            state.recentAutoPlayedIds.push(String(selected.id));
            if (state.recentAutoPlayedIds.length > 20) {
                state.recentAutoPlayedIds.splice(0, state.recentAutoPlayedIds.length - 20);
            }
        }
        await loadPlayerSong(selected, {
            autoplay: true,
            queue: state.playerQueue,
        });
        if (heartbeatEnabled()) {
            const nextQueueIdx = state.playerQueue.findIndex(item => String(item.id) === String(selected.id));
            if (nextQueueIdx >= state.playerQueue.length - 2) {
                void refillHeartbeatQueueIfNeeded();
            }
        }
        setMessage(
            automatic
                ? (autoNextReason
                    ? `${startCharacterName} 切到了《${selected.name || '下一首'}》：“${autoNextReason}”`
                    : `已自动切换到《${selected.name || '下一首'}》。`)
                : `已切换到《${selected.name || '下一首'}》。`,
            'success',
        );
    } finally {
        if (automatic) {
            state.playerAutoAdvancing = false;
        }
    }
}

async function playPreviousPlayerSong() {
    if (!state.playerQueue.length) {
        throw new Error('播放队列为空');
    }
    const currentId = String(state.playerSong?.id || '');
    if (shuffleEnabled()) {
        // In shuffle mode "previous" means "the song I actually heard before".
        while (state.playerHistory.length) {
            const previousId = state.playerHistory.pop();
            const previousSong = state.playerQueue.find(item => String(item.id) === String(previousId));
            if (previousSong && String(previousSong.id) !== currentId) {
                await loadPlayerSong(previousSong, {
                    autoplay: true,
                    queue: state.playerQueue,
                    recordHistory: false,
                });
                return;
            }
        }
    }
    const currentIndex = state.playerQueue.findIndex(
        item => String(item.id) === currentId,
    );
    const previousIndex = currentIndex >= 0
        ? (currentIndex - 1 + state.playerQueue.length) % state.playerQueue.length
        : 0;
    const selected = state.playerQueue[previousIndex];
    await loadPlayerSong(selected, {
        autoplay: true,
        queue: state.playerQueue,
    });
}

async function controlPlayer(action) {
    const audio = element('nmcnativePlayerAudio');
    const normalized = String(action || '').toLowerCase();
    if (normalized === 'play') {
        if (!audio?.src) {
            throw new Error('播放器尚未载入歌曲');
        }
        await audio.play();
        return { action: normalized, songId: state.playerSong?.id || '' };
    }
    if (normalized === 'pause') {
        audio?.pause();
        return { action: normalized, songId: state.playerSong?.id || '' };
    }
    if (normalized === 'next') {
        await playNextPlayerSong();
        return { action: normalized, songId: state.playerSong?.id || '' };
    }
    if (normalized === 'previous') {
        await playPreviousPlayerSong();
        return { action: normalized, songId: state.playerSong?.id || '' };
    }
    throw new Error('播放控制仅支持 play、pause、next、previous');
}

function activeCharacterName() {
    const context = getContext();
    const cardName = context.characters?.[context.characterId]?.name;
    if (cardName) {
        return String(cardName).trim();
    }
    const macroName = String(substituteParams('{{char}}') || '').trim();
    if (macroName
        && macroName !== '{{char}}'
        && macroName !== 'SillyTavern System'
        && macroName !== 'char') {
        return macroName;
    }
    return context.name2 && context.name2 !== 'SillyTavern System'
        ? String(context.name2).trim()
        : 'char';
}

function activeUserName() {
    const context = getContext();
    const macroName = String(substituteParams('{{user}}') || '').trim();
    if (macroName && macroName !== '{{user}}' && macroName !== 'User') {
        return macroName;
    }
    return String(context.name1 || 'user').trim() || 'user';
}

function activePresetName() {
    try {
        return String(getPresetManager()?.getSelectedPresetName?.() || '').trim();
    } catch {
        return '';
    }
}

function applyCharacterNameCopy(root = null) {
    const targets = root
        ? [root]
        : [element('netease-music-companion-native'), element('nmcnativeFloatingWindow')].filter(Boolean);
    const characterName = activeCharacterName();
    for (const container of targets) {
        container.querySelectorAll('[data-nmcnative-char-template]').forEach(node => {
            node.textContent = String(node.dataset.nmcnativeCharTemplate || '')
                .replaceAll('{char}', characterName);
        });
    }
}

function renderTogetherReplyLog() {
    const log = element('nmcnativeTogetherMessageLog');
    if (!log) {
        return;
    }
    log.replaceChildren();
    const characterName = activeCharacterName();
    for (const reply of state.generatedTogetherReplies) {
        const text = sanitizeGeneratedText(typeof reply === 'string' ? reply : reply.text);
        const status = typeof reply === 'string' ? 'sent' : reply.status;
        const row = document.createElement('p');
        row.className = 'nmcnative-sent-message';
        row.dataset.status = status;
        row.textContent = [
            `${characterName}：${text}`,
            status === 'pending' ? '（等待合并发送）' : '',
            status === 'merged' ? '（已合并发送）' : '',
            status === 'failed' ? '（发送失败）' : '',
        ].filter(Boolean).join(' ');
        log.append(row);
    }
    updateMessageReplyAvailability();
}

function bindCharacterNameEvents() {
    if (state.characterNameListeners.length > 0) {
        return;
    }
    const context = getContext();
    const refreshLabels = () => {
        applyCharacterNameCopy();
        syncQrBarEntry();
        syncWandMenuEntry();
        renderMessageContacts();
        renderTogetherMessageHistory();
        renderTogetherReplyLog();
        renderCharacterRecommendationHistory();
        renderPlayerRecommendationNote();
        if (extension_settings[EXTENSION_KEY]?.conversationTools) {
            syncConversationTools();
        }
    };
    const eventNames = [
        context.eventTypes?.CHAT_CHANGED,
        context.eventTypes?.CHARACTER_EDITED,
        context.eventTypes?.CHARACTER_PAGE_LOADED,
        context.eventTypes?.GROUP_UPDATED,
    ].filter(Boolean);
    for (const eventName of new Set(eventNames)) {
        context.eventSource.on(eventName, refreshLabels);
        state.characterNameListeners.push({ eventSource: context.eventSource, eventName, handler: refreshLabels });
    }
}

function unbindCharacterNameEvents() {
    for (const listener of state.characterNameListeners) {
        listener.eventSource.removeListener(listener.eventName, listener.handler);
    }
    state.characterNameListeners = [];
}

function formatPrivateMessageTime(value) {
    const timestamp = Number(value) || 0;
    if (!timestamp) {
        return '';
    }
    try {
        return new Intl.DateTimeFormat('zh-CN', {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        }).format(new Date(timestamp));
    } catch {
        return '';
    }
}

function selectedMessageContact() {
    return state.messageContacts.find(
        contact => String(contact.id) === String(state.selectedMessageContactId),
    ) || null;
}

function canResendGeneratedReply(selectedId = String(state.selectedMessageContactId || '')) {
    if (!selectedId || state.generatedTogetherReplies.length === 0) {
        return false;
    }
    if (
        state.generatedTogetherReplyContactId
        && String(state.generatedTogetherReplyContactId) !== selectedId
    ) {
        return false;
    }
    if (
        state.generatedTogetherReplyAccountId
        && String(state.generatedTogetherReplyAccountId) !== String(state.activeAccountId || '')
    ) {
        return false;
    }
    if (
        state.generatedTogetherReplyAccountUid
        && state.activeAccountUid
        && String(state.generatedTogetherReplyAccountUid) !== String(state.activeAccountUid)
    ) {
        return false;
    }
    return true;
}

function updateSpeakSongButtonLabel() {
    const button = element('nmcnativeSpeakSong');
    if (!button) {
        return;
    }
    const contact = selectedMessageContact();
    const characterName = activeCharacterName();
    const recipientSuffix = contact?.name ? ` → ${contact.name}` : '';
    button.dataset.nmcnativeCharTemplate = `让 {char} 聊这首${recipientSuffix}`;
    button.textContent = `让 ${characterName} 聊这首${recipientSuffix}`;
    button.title = contact
        ? `生成听歌短句并私信发给网易云联系人：${contact.name} (ID: ${contact.id})`
        : '请先在下方私信列表中选择要接收私信的联系人';
}

function updateMessageReplyAvailability() {
    const selectedId = String(state.selectedMessageContactId || '');
    const generateButton = element('nmcnativeGenerateTogetherReply');
    if (generateButton) {
        generateButton.disabled = state.busy
            || !selectedId
            || state.messageHistoryContactId !== selectedId
            || state.messageHistory.length === 0;
    }
    const resendButton = element('nmcnativeResendTogetherReply');
    if (resendButton) {
        resendButton.disabled = state.busy || !canResendGeneratedReply(selectedId);
    }
    updateSpeakSongButtonLabel();
}

function renderMessageContacts() {
    const list = element('nmcnativeTogetherMessageContacts');
    if (!list) {
        return;
    }
    list.replaceChildren();
    if (!state.messageContacts.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = '没有读取到网易云私信联系人';
        list.append(empty);
        updateMessageReplyAvailability();
        return;
    }
    const characterName = activeCharacterName();
    for (const contact of state.messageContacts) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'nmcnative-contact-choice';
        row.dataset.contactId = String(contact.id);
        row.setAttribute('role', 'option');
        const selected = String(contact.id) === String(state.selectedMessageContactId);
        row.classList.toggle('selected', selected);
        row.setAttribute('aria-selected', String(selected));

        const avatar = document.createElement('span');
        avatar.className = 'nmcnative-contact-avatar';
        avatar.textContent = String(contact.name || '云').slice(0, 1);
        const body = document.createElement('span');
        body.className = 'nmcnative-contact-body';
        const name = document.createElement('span');
        name.className = 'nmcnative-contact-name';
        name.textContent = contact.name || '网易云用户';
        const preview = document.createElement('span');
        preview.className = 'nmcnative-contact-preview';
        preview.textContent = `${contact.lastFromSelf ? `${characterName}：` : ''}${
            sanitizeGeneratedText(contact.lastMessage) || '暂无文字消息'
        }`;
        body.append(name, preview);
        const meta = document.createElement('span');
        meta.className = 'nmcnative-contact-meta';
        meta.textContent = contact.unread > 0
            ? `${contact.unread} 条未读`
            : formatPrivateMessageTime(contact.lastMessageAt);
        row.append(avatar, body, meta);
        row.addEventListener('click', () => {
            if (state.busy) {
                return;
            }
            const nextId = String(contact.id);
            if (nextId !== String(state.selectedMessageContactId)) {
                state.messageLoadToken += 1;
                state.selectedMessageContactId = nextId;
                state.messageHistoryContactId = '';
                state.messageHistory = [];
                renderTogetherMessageHistory();
            }
            renderMessageContacts();
            void withBusy('正在读取网易云聊天记录...', () => loadTogetherMessageHistory(nextId));
        });
        list.append(row);
    }
    updateMessageReplyAvailability();
}

function renderTogetherMessageHistory() {
    const container = element('nmcnativeTogetherMessageHistory');
    if (!container) {
        return;
    }
    container.replaceChildren();
    if (!state.messageHistory.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = state.selectedMessageContactId
            ? '这段私信还没有可显示的文字消息'
            : '选择一个联系人后显示聊天记录';
        container.append(empty);
        updateMessageReplyAvailability();
        return;
    }
    const characterName = activeCharacterName();
    const contactName = selectedMessageContact()?.name || activeUserName();
    for (const message of state.messageHistory) {
        const bubble = document.createElement('div');
        const side = message.sender === 'contact' ? 'contact' : message.sender === 'character' ? 'character' : 'user';
        bubble.className = `nmcnative-chat-bubble nmcnative-chat-${side}`;
        const meta = document.createElement('span');
        meta.className = 'nmcnative-chat-meta';
        meta.textContent = [
            message.sender === 'user' || message.sender === 'character'
                ? characterName
                : (message.senderName && message.senderName !== '你' ? message.senderName : contactName),
            formatPrivateMessageTime(message.time),
        ].filter(Boolean).join(' · ');
        const text = document.createElement('span');
        text.className = 'nmcnative-chat-text';
        text.textContent = sanitizeGeneratedText(message.text);
        bubble.append(meta, text);
        container.append(bubble);
    }
    container.scrollTop = container.scrollHeight;
    updateMessageReplyAvailability();
}

async function loadTogetherMessageHistory(contactId, { token = null } = {}) {
    const requestedId = String(contactId || '');
    if (!requestedId) {
        return null;
    }
    const loadToken = token ?? (state.messageLoadToken += 1);
    const epoch = state.accountEpoch;
    const result = await api(`/together/message-history/${encodeURIComponent(requestedId)}?limit=30`);
    if (
        epoch !== state.accountEpoch
        || loadToken !== state.messageLoadToken
        || String(state.selectedMessageContactId) !== requestedId
    ) {
        return null;
    }
    state.messageHistoryContactId = requestedId;
    state.messageHistory = Array.isArray(result.messages) ? result.messages : [];
    setText(
        'nmcnativeTogetherMessageState',
        `${selectedMessageContact()?.name || '联系人'} · ${state.messageHistory.length} 条文字消息`,
    );
    renderMessageContacts();
    renderTogetherMessageHistory();
    return result;
}

async function refreshTogetherMessageContacts() {
    const loadToken = (state.messageLoadToken += 1);
    const epoch = state.accountEpoch;
    const result = await api('/together/message-contacts');
    if (epoch !== state.accountEpoch || loadToken !== state.messageLoadToken) {
        return null;
    }
    state.messageContacts = Array.isArray(result.contacts) ? result.contacts : [];
    state.preferredMessageUserId = String(result.preferredUserId || '').trim();
    const selectedStillExists = state.messageContacts.some(
        contact => String(contact.id) === String(state.selectedMessageContactId),
    );
    if (!selectedStillExists) {
        // Only auto-select the explicitly configured user_netease_id if present in contacts.
        // Never silently auto-select an unrelated recent contact (prevents sending private RP DMs to strangers).
        const preferred = state.preferredMessageUserId
            ? state.messageContacts.find(
                contact => String(contact.id) === state.preferredMessageUserId,
            )
            : null;
        const nextId = String(preferred?.id || '');
        if (nextId !== String(state.selectedMessageContactId)) {
            state.selectedMessageContactId = nextId;
            state.messageHistoryContactId = '';
            state.messageHistory = [];
        }
    }
    renderMessageContacts();
    updateSpeakSongButtonLabel();
    if (state.selectedMessageContactId) {
        await loadTogetherMessageHistory(state.selectedMessageContactId, { token: loadToken });
    } else {
        state.messageHistoryContactId = '';
        state.messageHistory = [];
        setText(
            'nmcnativeTogetherMessageState',
            state.messageContacts.length
                ? `已读取 ${state.messageContacts.length} 位联系人，请手动点选私信对象`
                : '没有可读取的私信联系人',
        );
        renderTogetherMessageHistory();
    }
    return result;
}

function stopMessagePolling() {
    if (state.messagePollTimer) {
        clearInterval(state.messagePollTimer);
        state.messagePollTimer = null;
    }
    state.messagePollBusy = false;
    state.messagePollTicks = 0;
}

async function pollTogetherMessagesOnce() {
    if (state.messagePollBusy || state.busy || !canRunTogetherRequests()) {
        return;
    }
    const section = element('nmcnativeTogetherSection');
    const details = element('nmcnativeTogetherReplyDetails');
    if (document.hidden || !panelVisible()
        || !details?.open || section?.dataset.active !== 'true' || section?.hidden) {
        return;
    }
    state.messagePollBusy = true;
    try {
        if (!state.selectedMessageContactId || state.messagePollTicks % 3 === 0) {
            await refreshTogetherMessageContacts();
        } else {
            await loadTogetherMessageHistory(state.selectedMessageContactId);
        }
        state.messagePollTicks += 1;
    } catch (error) {
        setText(
            'nmcnativeTogetherMessageState',
            `自动刷新失败：${error?.message || error}`,
        );
    } finally {
        state.messagePollBusy = false;
    }
}

function startMessagePolling() {
    stopMessagePolling();
    const section = element('nmcnativeTogetherSection');
    const details = element('nmcnativeTogetherReplyDetails');
    if (!canRunTogetherRequests() || !details?.open || section?.dataset.active !== 'true') {
        return;
    }
    void pollTogetherMessagesOnce();
    state.messagePollTimer = setInterval(() => {
        void pollTogetherMessagesOnce();
    }, 4000);
}

function looksLikeRawJsonArtifact(value) {
    const trimmed = String(value || '').trim();
    if (!trimmed) {
        return true;
    }
    if (/^[\[\]{}",:\s]+$/.test(trimmed)) {
        return true;
    }
    if (/^(?:null|undefined|true|false)$/i.test(trimmed)) {
        return true;
    }
    if (/^\s*(?:\{[\s\S]*\}|\[[\s\S]*\])\s*$/.test(trimmed)) {
        return true;
    }
    if (/^\s*(?:\{\s*"[^"]*"\s*:|\[\s*\{|"(?:messages?|selected|songId|content|comment|keywords)"\s*:)/i.test(trimmed)) {
        return true;
    }
    return false;
}

function extractGeneratedSingleText(reply) {
    const raw = stripReasoningArtifacts(reply);
    const withoutFence = raw.replace(/^```(?:json|text|markdown|md)?\s*/i, '').replace(/\s*```$/i, '').trim();
    if (!withoutFence) {
        return '';
    }
    if (/^[\[{]/.test(withoutFence)) {
        try {
            const parsed = parseJsonReply(withoutFence);
            if (Array.isArray(parsed)) {
                const first = parsed.find(item => typeof item === 'string' && item.trim());
                return first ? extractGeneratedSingleText(first) : '';
            }
            if (parsed && typeof parsed === 'object') {
                for (const key of ['content', 'comment', 'message', 'reply', 'text']) {
                    if (typeof parsed[key] === 'string' && parsed[key].trim()) {
                        return extractGeneratedSingleText(parsed[key]);
                    }
                }
                if (Array.isArray(parsed.messages)) {
                    const joined = parsed.messages
                        .filter(item => typeof item === 'string' && item.trim())
                        .map(item => sanitizeGeneratedText(item))
                        .filter(item => item && !looksLikeRawJsonArtifact(item))
                        .join(' ');
                    return joined.trim();
                }
            }
            return '';
        } catch {
            // Broken JSON fragments starting with { or [ must never be posted publicly.
            return '';
        }
    }
    const cleaned = sanitizeGeneratedText(withoutFence);
    return looksLikeRawJsonArtifact(cleaned) ? '' : cleaned;
}

function parseCharacterMessages(reply) {
    const raw = stripReasoningArtifacts(reply);
    const withoutFence = raw.replace(/^```(?:json|text|markdown|md)?\s*/i, '').replace(/\s*```$/i, '').trim();
    if (!withoutFence) {
        return [];
    }
    let values = [];
    let parsedAsJson = false;
    try {
        const parsed = parseJsonReply(withoutFence);
        parsedAsJson = true;
        if (Array.isArray(parsed)) {
            values = parsed;
        } else if (Array.isArray(parsed?.messages)) {
            values = parsed.messages;
        } else if (typeof parsed?.message === 'string') {
            values = [parsed.message];
        } else if (typeof parsed?.reply === 'string') {
            values = [parsed.reply];
        } else if (typeof parsed?.content === 'string') {
            values = [parsed.content];
        }
    } catch {
        // Fall back to plain-text lines only when the output was not JSON or broken JSON syntax.
    }
    if (!parsedAsJson) {
        if (/^[\[{]/.test(withoutFence) || looksLikeRawJsonArtifact(withoutFence)) {
            return [];
        }
        values = withoutFence
            .split(/\n+/)
            .map(value => value.replace(/^[-*\d.、\s]+/, ''));
    }
    return values
        .filter(value => typeof value === 'string')
        .map(value => sanitizeGeneratedText(value)
            .replace(/^[“”"'「」]+|[“”"'「」]+$/g, '')
            .trim())
        .filter(value => value && !looksLikeRawJsonArtifact(value))
        .slice(0, 3)
        .map(value => truncateGeneratedText(value, TOGETHER_REPLY_CHAR_LIMIT));
}

async function sendCharacterPrivateMessage(message, contactId) {
    const targetId = String(contactId || '');
    const content = truncateGeneratedText(message, 500);
    if (!content || !targetId || looksLikeRawJsonArtifact(content)) {
        throw new Error('没有可发送的私信内容');
    }
    await api('/together/send-message', {
        method: 'POST',
        body: {
            message: content,
            userId: targetId,
            expectedRecipientId: targetId,
            accountId: state.activeAccountId || undefined,
            expectedAccountUid: state.activeAccountUid || undefined,
        },
    });
    if (
        String(state.selectedMessageContactId) === targetId
        && state.messageHistoryContactId === targetId
    ) {
        state.messageHistory.push({
            id: `local-${Date.now()}-${state.messageHistory.length}`,
            sender: 'character',
            senderName: activeCharacterName(),
            text: content,
            time: Date.now(),
        });
        renderTogetherMessageHistory();
    }
    return content;
}

async function generateTogetherReply() {
    const contact = selectedMessageContact();
    if (!contact) {
        throw new Error('请先选择一个网易云私信联系人');
    }
    const targetContactId = String(contact.id);
    const targetContactName = contact.name;
    const startEpoch = state.accountEpoch;
    const startAccountId = state.activeAccountId;
    const startAccountUid = state.activeAccountUid;
    if (state.messageHistoryContactId !== targetContactId || !state.messageHistory.length) {
        throw new Error('当前联系人的聊天记录尚未加载完成或没有可回复的文字消息');
    }
    const historySnapshot = state.messageHistory.slice(-12);
    const includeLyrics = privateGenerationLyricsEnabled();
    const currentSong = state.currentSong || state.playerSong;
    const songContext = includeLyrics
        ? currentSong
            ? (await songContextForGeneration(currentSong, { maxLyricChars: 6000 })).text
            : '当前没有读取到正在播放的歌曲，也没有可用歌词。'
        : '本次私信生成未启用歌词参考。只根据聊天记录、角色人设、世界书和预设回复；不要引用或编造歌词。';
    const contactSpeaker = targetContactName || activeUserName();
    const charSpeaker = activeCharacterName();
    const conversation = historySnapshot
        .map(message => {
            const speaker = message.sender === 'contact' ? contactSpeaker : charSpeaker;
            return `${speaker}：${truncateGeneratedText(message.text, 260).replace(/\n+/g, ' ')}`;
        })
        .join('\n');
    const prompt = renderPrompt('privateReply', {
        contactName: targetContactName,
        songContext,
        lyricRule: includeLyrics && currentSong
            ? '如果提供了歌词，回复必须结合歌词中的具体意象、句子或情绪，禁止只复述歌名。'
            : '',
        conversation,
        limit: TOGETHER_REPLY_CHAR_LIMIT,
    });
    const reply = await quiet(prompt, {
        candidateGuard: false,
        responseLength: 300,
        task: 'private',
        structured: true,
    });
    assertSameAccount(startEpoch, startAccountId, startAccountUid);
    if (String(state.selectedMessageContactId) !== targetContactId) {
        throw new Error('生成期间私信联系人已切换，已取消自动发送以避免发错对象');
    }
    const messages = parseCharacterMessages(reply);
    if (!messages.length) {
        throw new Error(`${activeCharacterName()} 没有生成可发送的回复`);
    }

    const characterName = activeCharacterName();
    state.generatedTogetherReplies = messages.map(text => ({ text, status: 'pending' }));
    state.generatedTogetherReplyContactId = targetContactId;
    state.generatedTogetherReplyAccountId = String(state.activeAccountId || '');
    state.generatedTogetherReplyAccountUid = String(state.activeAccountUid || '');
    renderTogetherReplyLog();
    const combinedMessage = truncateGeneratedText(messages.join('\n\n'), 500);
    setConnectionState(`${characterName} 正在合并为一条私信发送...`, 'loading');
    try {
        await sendCharacterPrivateMessage(combinedMessage, targetContactId);
        for (const replyItem of state.generatedTogetherReplies) {
            replyItem.status = 'merged';
        }
        renderTogetherReplyLog();
        setMessage(
            `${characterName} 已将 ${messages.length} 段回复合并私信给「${targetContactName}」。`,
            'success',
        );
        setConnectionState(`${characterName} 已合并发送 ${messages.length} 段`, 'success');
    } catch (error) {
        for (const replyItem of state.generatedTogetherReplies) {
            replyItem.status = 'failed';
            replyItem.error = String(error?.message || error);
        }
        renderTogetherReplyLog();
        setMessage(
            `${characterName} 的合并私信发送失败：${error?.message || error}`,
            'error',
        );
        setConnectionState(`${characterName} 私信发送失败`, 'warning');
    }
    return { messages, combinedMessage };
}

async function speakCurrentSongToUser() {
    const startEpoch = state.accountEpoch;
    const startAccountId = state.activeAccountId;
    const startAccountUid = state.activeAccountUid;
    if (!state.currentSong && !state.playerSong) {
        await pollTogetherSongOnce();
    }
    const song = state.currentSong || state.playerSong;
    if (!song?.songName && !song?.name) {
        throw new Error('请先播放歌曲或刷新一起听当前歌曲');
    }
    let contact = selectedMessageContact();
    if (!contact) {
        await refreshTogetherMessageContacts();
        contact = selectedMessageContact();
    }
    if (!contact) {
        throw new Error('请先在私信列表中点击选择要接收私信的网易云联系人');
    }
    const targetContactId = String(contact.id);
    const targetContactName = String(contact.name || targetContactId);
    if (
        state.preferredMessageUserId
        && targetContactId !== String(state.preferredMessageUserId)
    ) {
        const confirmed = typeof window?.confirm === 'function' && window.confirm(
            `当前选中的私信接收人是「${targetContactName}」(ID: ${targetContactId})，并非配置中的默认接收人 (ID: ${state.preferredMessageUserId})。\n确定要将听歌私信发送给「${targetContactName}」吗？`,
        );
        if (!confirmed) {
            throw new Error(`当前选中联系人「${targetContactName}」与配置接收人不一致，已取消发送`);
        }
    }
    const historySnapshot = state.messageHistoryContactId === targetContactId
        ? state.messageHistory.slice(-8)
        : [];
    const includeLyrics = privateGenerationLyricsEnabled();
    const songDetails = includeLyrics
        ? await songContextForGeneration(song, { maxLyricChars: 6000 })
        : {
            text: [
                `歌曲：《${song?.name || song?.songName || song?.song_name || '未知歌曲'}》`,
                song?.artist ? `歌手：${song.artist}` : '',
                '本次私信生成未启用歌词参考。不要引用或编造歌词。',
            ].filter(Boolean).join('\n'),
        };
    const contactSpeaker = targetContactName || activeUserName();
    const charSpeaker = activeCharacterName();
    const recentConversation = historySnapshot
        .map(message => {
            const speaker = message.sender === 'contact' ? contactSpeaker : charSpeaker;
            return `${speaker}：${truncateGeneratedText(message.text, 180).replace(/\n+/g, ' ')}`;
        })
        .join('\n');
    const reply = await quiet(renderPrompt('speakSong', {
        songContext: songDetails.text,
        lyricRule: includeLyrics
            ? '必须结合歌词中的具体意象、句子或情绪写这条短句，禁止只重复歌名或歌手。'
            : '只根据歌曲名称、歌手和当前聊天表达这一刻的感受，不要引用或编造歌词。',
        conversation: recentConversation ? `最近的网易云私信：\n${recentConversation}` : '',
        limit: SPEAK_SONG_CHAR_LIMIT,
    }), {
        candidateGuard: false,
        responseLength: 160,
        task: 'private',
    });
    assertSameAccount(startEpoch, startAccountId, startAccountUid);
    if (String(state.selectedMessageContactId) !== targetContactId) {
        throw new Error('生成期间私信联系人已切换，已取消自动发送以避免发错对象');
    }
    const extracted = extractGeneratedSingleText(reply);
    const content = extracted
        ? truncateGeneratedText(extracted, SPEAK_SONG_CHAR_LIMIT)
            .replace(/^[“”"'「」]+|[“”"'「」]+$/g, '')
            .replace(/\s+/g, ' ')
            .trim()
        : '';
    if (!content || looksLikeRawJsonArtifact(content)) {
        throw new Error(`${activeCharacterName()} 没有生成可发送的听歌短句`);
    }
    state.generatedTogetherReplies = [{ text: content, status: 'pending' }];
    state.generatedTogetherReplyContactId = targetContactId;
    state.generatedTogetherReplyAccountId = String(state.activeAccountId || '');
    state.generatedTogetherReplyAccountUid = String(state.activeAccountUid || '');
    renderTogetherReplyLog();
    try {
        await sendCharacterPrivateMessage(content, targetContactId);
        state.generatedTogetherReplies[0].status = 'sent';
        renderTogetherReplyLog();
        setText('nmcnativeCharComment', `${activeCharacterName()} 已私信「${targetContactName}」：${content}`);
        setMessage(`${activeCharacterName()} 已将听歌短句私信给「${targetContactName}」(ID: ${targetContactId})。`, 'success');
        setConnectionState(`${activeCharacterName()} 已私信听歌短句`, 'success');
        return content;
    } catch (error) {
        state.generatedTogetherReplies[0].status = 'failed';
        state.generatedTogetherReplies[0].error = String(error?.message || error);
        renderTogetherReplyLog();
        setText('nmcnativeCharComment', `${activeCharacterName()} 的听歌短句尚未发送，可点击“重发最近生成内容”。`);
        setMessage(`听歌短句发送失败：${error?.message || error}`, 'error');
        setConnectionState(`${activeCharacterName()} 听歌短句发送失败`, 'warning');
        return { content, error: String(error?.message || error) };
    }
}

async function resendGeneratedTogetherMessage() {
    const messages = state.generatedTogetherReplies
        .map(reply => typeof reply === 'string' ? reply : reply.text)
        .map(sanitizeGeneratedText)
        .filter(text => text && !looksLikeRawJsonArtifact(text));
    if (!messages.length) {
        throw new Error('当前没有可重发的生成内容');
    }
    let contact = selectedMessageContact();
    if (!contact) {
        await refreshTogetherMessageContacts();
        contact = selectedMessageContact();
    }
    if (!contact) {
        throw new Error('请先选择要发送到的网易云私信联系人');
    }
    if (!canResendGeneratedReply(String(contact.id))) {
        throw new Error('最近生成的内容属于其他账号或联系人，已禁止重发，请重新生成后再发送');
    }
    const characterName = activeCharacterName();
    const targetContactName = String(contact.name || contact.id);
    const content = truncateGeneratedText(messages.join('\n\n'), 500);
    setConnectionState(`${characterName} 正在手动重发私信...`, 'loading');
    try {
        await sendCharacterPrivateMessage(content, contact.id);
        const status = messages.length > 1 ? 'merged' : 'sent';
        state.generatedTogetherReplies.forEach(reply => {
            if (typeof reply === 'object') {
                reply.status = status;
                delete reply.error;
            }
        });
        renderTogetherReplyLog();
        setText('nmcnativeCharComment', `${characterName} 已重发给「${targetContactName}」：${content}`);
        setMessage(
            `${characterName} 已手动向「${targetContactName}」重发${messages.length > 1 ? ` ${messages.length} 段合并内容` : '生成内容'}。`,
            'success',
        );
        setConnectionState(`${characterName} 已手动重发私信`, 'success');
        return { messages, content };
    } catch (error) {
        state.generatedTogetherReplies.forEach(reply => {
            if (typeof reply === 'object') {
                reply.status = 'failed';
                reply.error = String(error?.message || error);
            }
        });
        renderTogetherReplyLog();
        setText('nmcnativeCharComment', `${characterName} 的重发仍未成功，可稍后再试。`);
        setMessage(`手动重发失败：${error?.message || error}`, 'error');
        setConnectionState(`${characterName} 手动重发失败`, 'warning');
        return { messages, content, error: String(error?.message || error) };
    }
}

function renderRoomPlaylist(data) {
    state.roomPlaylist = Array.isArray(data?.songs) ? data.songs : [];
    state.roomPlaylistCurrentId = String(data?.currentSongId || '');
    const select = element('nmcnativeTogetherPlaylist');
    const previousSelection = select?.value || state.roomPlaylistCurrentId;
    if (select) {
        select.replaceChildren(option('', state.roomPlaylist.length
            ? '— 选择房间歌曲 —'
            : '— 房间歌单为空 —'));
        for (const song of state.roomPlaylist) {
            const marker = String(song.id) === state.roomPlaylistCurrentId ? '（当前）' : '';
            select.append(option(song.id, `${song.name}${song.artist ? ` · ${song.artist}` : ''}${marker}`));
        }
        const desiredSelection = state.roomPlaylist.some(song => String(song.id) === String(previousSelection))
            ? previousSelection
            : state.roomPlaylistCurrentId;
        if (desiredSelection && state.roomPlaylist.some(song => String(song.id) === String(desiredSelection))) {
            select.value = String(desiredSelection);
        }
    }
    setText(
        'nmcnativeTogetherPlaylistState',
        state.roomPlaylist.length
            ? `房间歌单：${state.roomPlaylist.length} 首${data?.playStatus ? ` · ${data.playStatus}` : ''}`
            : '房间歌单为空',
    );
    renderRoomPlaylistChoices();
    const toggle = element('nmcnativeTogetherToggle');
    if (toggle) {
        const paused = String(data?.playStatus || '').toUpperCase() === 'PAUSE';
        toggle.dataset.paused = String(paused);
        toggle.title = paused ? '继续播放' : '暂停';
        toggle.setAttribute('aria-label', toggle.title);
    }
}

function renderRoomPlaylistChoices() {
    const list = element('nmcnativeTogetherPlaylistList');
    const select = element('nmcnativeTogetherPlaylist');
    if (!list || !select) {
        return;
    }
    const query = element('nmcnativeTogetherPlaylistSearch')?.value || '';
    const filtered = state.roomPlaylist.filter(song => trackMatches(song, query));
    list.replaceChildren();
    if (!state.roomPlaylist.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = '房间歌单为空';
        list.append(empty);
        return;
    }
    if (!filtered.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = '没有匹配的房间歌曲';
        list.append(empty);
        return;
    }
    filtered.forEach((song, index) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'nmcnative-track-choice';
        row.dataset.songId = String(song.id);
        row.setAttribute('role', 'option');
        const selected = String(song.id) === String(select.value || '');
        const current = String(song.id) === String(state.roomPlaylistCurrentId || '');
        row.classList.toggle('selected', selected);
        row.classList.toggle('current', current);
        row.setAttribute('aria-selected', String(selected));

        const number = createTrackNumberSlot(index);
        const body = document.createElement('span');
        body.className = 'nmcnative-track-body';
        const name = document.createElement('span');
        name.className = 'nmcnative-track-name';
        name.textContent = song.name || '未知歌曲';
        const meta = document.createElement('span');
        meta.className = 'nmcnative-track-meta';
        meta.textContent = [
            song.artist || '未知歌手',
            song.album || '',
        ].filter(Boolean).join(' · ');
        const stateLabel = document.createElement('span');
        stateLabel.className = 'nmcnative-track-state';
        const durationText = formatTrackDuration(song.duration);
        stateLabel.textContent = current
            ? (durationText || '当前')
            : selected ? '已选' : durationText;
        body.append(name, meta);
        row.append(number, body, stateLabel);
        row.addEventListener('click', () => {
            select.value = String(song.id);
            list.querySelectorAll('.nmcnative-track-choice').forEach(item => {
                const isSelected = item.dataset.songId === String(song.id);
                const isCurrent = item.dataset.songId === state.roomPlaylistCurrentId;
                const itemSong = state.roomPlaylist.find(entry => String(entry.id) === item.dataset.songId);
                const itemDuration = formatTrackDuration(itemSong?.duration);
                item.classList.toggle('selected', isSelected);
                item.setAttribute('aria-selected', String(isSelected));
                const itemState = item.querySelector('.nmcnative-track-state');
                if (itemState) {
                    itemState.textContent = isCurrent
                        ? (itemDuration || '当前')
                        : isSelected ? '已选' : itemDuration;
                }
            });
        });
        list.append(row);
    });
}

async function refreshRoomPlaylist() {
    const mode = currentTogetherMode();
    const data = await api(`/together/room-playlist?mode=${encodeURIComponent(mode)}`);
    renderRoomPlaylist(data);
    return data;
}

function selectedPlayerSong() {
    // Always prioritize the song actively loaded in the player so switching tracks via
    // Next / Previous / auto-advance keeps comments and "Add current song to room" synced.
    if (state.playerSong?.id) {
        return state.playerSong;
    }
    if (state.playerSelectionSource === 'playlist') {
        const playlistTrackId = element('nmcnativePlayerPlaylistTrack')?.value;
        const playlistSong = state.playerPlaylistTracks.find(
            item => String(item.id) === String(playlistTrackId),
        );
        if (playlistSong) {
            return playlistSong;
        }
    }
    const selectedId = element('nmcnativePlayerSearchResults')?.value;
    const searched = state.playerSearchResults.find(item => String(item.id) === String(selectedId));
    if (searched) {
        return searched;
    }
    return state.playerSong;
}

async function addSelectedPlayerSongToRoom() {
    const song = selectedPlayerSong();
    if (!song?.id) {
        throw new Error('请先搜索、选择或播放歌曲');
    }
    const data = await api('/together/room-playlist/add', {
        method: 'POST',
        body: {
            songId: String(song.id),
            mode: currentTogetherMode(),
            accountId: state.activeAccountId || undefined,
            expectedAccountUid: state.activeAccountUid || undefined,
        },
    });
    renderRoomPlaylist(data);
    setMessage(`已将《${song.name || song.songName}》添加到一起听房间歌单。`, 'success');
}

async function playSelectedRoomSong() {
    const songId = element('nmcnativeTogetherPlaylist')?.value;
    if (!songId) {
        throw new Error('请先选择房间歌曲');
    }
    await api('/together/room-playlist/play', {
        method: 'POST',
        body: {
            songId,
            mode: currentTogetherMode(),
            accountId: state.activeAccountId || undefined,
            expectedAccountUid: state.activeAccountUid || undefined,
        },
    });
    await refreshRoomPlaylist();
    setMessage('已向一起听房间发送切歌指令。', 'success');
}

async function controlTogetherRoom(command) {
    await api('/together/control', {
        method: 'POST',
        body: {
            command,
            mode: currentTogetherMode(),
            accountId: state.activeAccountId || undefined,
            expectedAccountUid: state.activeAccountUid || undefined,
        },
    });
    await refreshRoomPlaylist();
    setMessage(`已发送一起听控制指令：${command}`, 'success');
}

function renderSongComments(data) {
    state.comments = Array.isArray(data?.comments) ? data.comments : [];
    const container = element('nmcnativeSongComments');
    if (!container) {
        return;
    }
    container.replaceChildren();
    if (!state.comments.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-comment-empty';
        empty.textContent = '暂无评论';
        container.append(empty);
        return;
    }
    for (const comment of state.comments) {
        const row = document.createElement('div');
        row.className = 'nmcnative-comment';
        const meta = document.createElement('div');
        meta.className = 'nmcnative-comment-meta';
        meta.textContent = `${comment.nickname || '网易云用户'} · 赞 ${comment.likedCount || 0}`;
        const content = document.createElement('p');
        content.textContent = sanitizeGeneratedText(comment.content);
        row.append(meta, content);
        container.append(row);
    }
}

function currentCommentSongId() {
    return String(selectedPlayerSong()?.id || state.playerSong?.id || '');
}

async function loadSongComments() {
    const songId = currentCommentSongId();
    if (!songId) {
        throw new Error('请先搜索、选择或播放歌曲');
    }
    renderSongComments(await api(`/song-comments/${encodeURIComponent(songId)}?limit=20`));
    setMessage('歌曲评论已刷新。', 'success');
}

async function postSongComment(songId, content, songMeta = null) {
    const targetSongId = String(songId || '').trim();
    if (!/^\d{1,20}$/.test(targetSongId)) {
        throw new Error('缺少有效的歌曲 ID');
    }
    const commentKey = commentSessionKey(targetSongId);
    if (state.commentedSongIds.has(commentKey)) {
        throw new Error('本会话已经评论过这首歌，请选择另一首歌曲');
    }
    if (state.commentingSongIds.has(commentKey)) {
        throw new Error('这首歌正在发布评论，请稍候');
    }
    const extracted = extractGeneratedSingleText(content);
    const normalizedContent = extracted
        ? truncateGeneratedText(extracted, SONG_COMMENT_CHAR_LIMIT, {
            sentenceOverflow: SONG_COMMENT_SENTENCE_OVERFLOW,
            clauseFallback: true,
        })
            .replace(/\s+/g, ' ')
            .trim()
        : '';
    if (!normalizedContent || looksLikeRawJsonArtifact(normalizedContent)) {
        throw new Error('评论内容不能为空或格式异常');
    }
    state.commentingSongIds.add(commentKey);
    try {
        await api(`/song-comments/${encodeURIComponent(targetSongId)}`, {
            method: 'POST',
            body: {
                content: normalizedContent,
                expectedSongId: targetSongId,
                accountId: state.activeAccountId || undefined,
                expectedAccountUid: state.activeAccountUid || undefined,
            },
        });
        state.commentedSongIds.add(commentKey);
        state.commentedSongsMeta.set(commentKey, {
            id: targetSongId,
            name: String(songMeta?.name || songMeta?.songName || ''),
            artist: String(songMeta?.artist || ''),
        });
        if (String(currentCommentSongId()) === targetSongId) {
            await loadSongComments().catch(() => {});
        }
        return normalizedContent;
    } finally {
        state.commentingSongIds.delete(commentKey);
    }
}

function commentSessionKey(songId) {
    return `${state.activeAccountId || 'account'}:${String(songId || '')}`;
}

function commentedTracksForActiveAccount() {
    const prefix = `${state.activeAccountId || 'account'}:`;
    const tracks = [];
    for (const key of state.commentedSongIds) {
        if (!key.startsWith(prefix)) {
            continue;
        }
        const songId = key.slice(prefix.length);
        const meta = state.commentedSongsMeta.get(key);
        if (songId) {
            tracks.push(meta || { id: songId });
        }
    }
    return tracks;
}

function assertSongCommentAvailable(songId) {
    const commentKey = commentSessionKey(songId);
    if (state.commentedSongIds.has(commentKey)) {
        throw new Error('本会话已经评论过这首歌，请选择另一首歌曲');
    }
    if (state.commentingSongIds.has(commentKey)) {
        throw new Error('这首歌正在发布评论，请稍候');
    }
}

async function characterCommentOnSong() {
    const startEpoch = state.accountEpoch;
    const startAccountId = state.activeAccountId;
    const startAccountUid = state.activeAccountUid;
    const song = selectedPlayerSong();
    const songId = String(song?.id || '');
    if (!songId || !song) {
        throw new Error('请先搜索、选择或播放歌曲');
    }
    const targetSongSnapshot = {
        id: songId,
        name: song.name || song.songName || '',
        artist: song.artist || '',
        album: song.album || '',
    };
    assertSongCommentAvailable(songId);
    const songDetails = await songContextForGeneration(targetSongSnapshot, { maxLyricChars: 6000 });
    const generated = await quiet(
        renderPrompt('songComment', { songContext: songDetails.text, limit: SONG_COMMENT_CHAR_LIMIT }),
        { candidateGuard: false, responseLength: 220, task: 'comment' },
    );
    assertSameAccount(startEpoch, startAccountId, startAccountUid);
    const content = await postSongComment(songId, generated, targetSongSnapshot);
    setText('nmcnativeGeneratedComment', content);
    setMessage(`${activeCharacterName()} 已为《${targetSongSnapshot.name || songId}》发布评论：${content}`, 'success');
    return content;
}

async function resolveSongForTool({ query = '', songId = '', limit = 5 } = {}) {
    if (songId) {
        return await api(`/song-info/${encodeURIComponent(String(songId))}`);
    }
    const keyword = String(query || '').trim();
    if (!keyword) {
        throw new Error('必须提供 query 或 songId');
    }
    const candidates = await api('/search-with-lyric', {
        method: 'POST',
        body: { keyword, limit: Math.min(10, Math.max(1, Number(limit) || 5)) },
    });
    if (!Array.isArray(candidates) || !candidates.length) {
        throw new Error(`没有找到与「${keyword}」匹配的歌曲`);
    }
    return candidates[0];
}

async function toolPlaySong(args = {}) {
    const song = await resolveSongForTool(args);
    state.playerSelectionSource = 'search';
    const playback = await loadPlayerSong(song, {
        autoplay: true,
        queue: [song],
    });
    if (!playback?.ok) {
        return {
            ok: false,
            autoplayBlocked: Boolean(playback?.autoplayBlocked),
            error: playback?.error || '音频播放失败或被浏览器阻止自动播放',
            song: playback?.song || song,
        };
    }
    return { ok: true, song: playback.song || song };
}

async function toolAddSongToRoom(args = {}) {
    const song = await resolveSongForTool(args);
    await api('/together/room-playlist/add', {
        method: 'POST',
        body: {
            songId: String(song.id),
            mode: currentTogetherMode(),
            accountId: state.activeAccountId || undefined,
            expectedAccountUid: state.activeAccountUid || undefined,
        },
    });
    await refreshRoomPlaylist().catch(() => {});
    return { ok: true, song };
}

async function toolCommentSong(args = {}) {
    const startEpoch = state.accountEpoch;
    const startAccountId = state.activeAccountId;
    const startAccountUid = state.activeAccountUid;
    const song = args.songId
        ? await resolveSongForTool({ songId: args.songId })
        : selectedPlayerSong();
    if (!song?.id) {
        throw new Error('当前没有可用于评论的歌曲');
    }
    const targetSongSnapshot = {
        id: String(song.id),
        name: song.name || song.songName || '',
        artist: song.artist || '',
        album: song.album || '',
    };
    assertSongCommentAvailable(targetSongSnapshot.id);
    let content = String(args.content || '').trim();
    if (!content) {
        const songDetails = await songContextForGeneration(targetSongSnapshot, { maxLyricChars: 6000 });
        content = await quiet(
            renderPrompt('songComment', { songContext: songDetails.text, limit: SONG_COMMENT_CHAR_LIMIT }),
            { candidateGuard: false, responseLength: 220, task: 'comment' },
        );
    }
    assertSameAccount(startEpoch, startAccountId, startAccountUid);
    const posted = await postSongComment(targetSongSnapshot.id, content, targetSongSnapshot);
    setText('nmcnativeGeneratedComment', posted);
    return { ok: true, songId: targetSongSnapshot.id, content: posted };
}

async function toolGetMusicState() {
    const audio = element('nmcnativePlayerAudio');
    const lyrics = state.playerSong
        ? await getSongLyricsText(state.playerSong, { maxChars: 2000 })
        : '';
    const currentLyricLine = state.lyricIndex >= 0
        ? state.lyricLines[state.lyricIndex]?.text || ''
        : '';
    return {
        player: state.playerSong
            ? {
                songId: state.playerSong.id,
                name: state.playerSong.name,
                artist: state.playerSong.artist,
                playing: Boolean(audio && !audio.paused),
                currentTime: Number(audio?.currentTime) || 0,
                currentLyric: currentLyricLine,
                lyrics,
                queueLength: state.playerQueue.length,
            }
            : null,
        togetherRoom: state.inTogetherRoom,
        roomPlaylistCount: state.roomPlaylist.length,
    };
}

const FUNCTION_TOOL_NAMES = [
    'netease_companion_search',
    'netease_companion_play',
    'netease_companion_control',
    'netease_companion_add_to_room',
    'netease_companion_room_control',
    'netease_companion_comment',
    'netease_companion_state',
];

function unregisterConversationTools() {
    for (const name of FUNCTION_TOOL_NAMES) {
        ToolManager.unregisterFunctionTool(name);
    }
}

function syncConversationTools() {
    unregisterConversationTools();
    if (!extension_settings[EXTENSION_KEY]?.conversationTools) {
        return;
    }
    const shouldRegister = () => extension_settings[EXTENSION_KEY]?.conversationTools === true;
    ToolManager.registerFunctionTool({
        name: 'netease_companion_search',
        displayName: '搜索网易云歌曲',
        description: `搜索网易云歌曲并返回歌曲 ID、名称、歌手和歌词片段。需要主动为 ${activeCharacterName()} 选歌时可先搜索。`,
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '歌曲、歌手或关键词' },
                limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
            },
            required: ['query'],
        },
        action: async args => JSON.stringify(
            await api('/search-with-lyric', {
                method: 'POST',
                body: { keyword: args.query, limit: args.limit || 5 },
            }),
        ),
        shouldRegister,
    });
    ToolManager.registerFunctionTool({
        name: 'netease_companion_play',
        displayName: '在酒馆播放网易云歌曲',
        description: '在 SillyTavern 内播放歌曲。可根据关键词选择第一首匹配歌曲，也可使用明确 songId。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '歌曲名称和歌手' },
                songId: { type: 'string', description: '网易云数字歌曲 ID' },
            },
        },
        action: async args => JSON.stringify(await toolPlaySong(args)),
        shouldRegister,
    });
    ToolManager.registerFunctionTool({
        name: 'netease_companion_control',
        displayName: '控制酒馆播放器',
        description: '控制 SillyTavern 播放器的播放、暂停、上一首和下一首。',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['play', 'pause', 'next', 'previous'],
                },
            },
            required: ['action'],
        },
        action: async args => JSON.stringify(await controlPlayer(args.action)),
        shouldRegister,
    });
    ToolManager.registerFunctionTool({
        name: 'netease_companion_add_to_room',
        displayName: '添加歌曲到一起听房间',
        description: '把匹配歌曲添加到当前一起听房间歌单，需要房间已经创建。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '歌曲名称和歌手' },
                songId: { type: 'string', description: '网易云数字歌曲 ID' },
            },
        },
        action: async args => JSON.stringify(await toolAddSongToRoom(args)),
        shouldRegister,
    });
    ToolManager.registerFunctionTool({
        name: 'netease_companion_room_control',
        displayName: '控制一起听房间',
        description: '控制当前一起听房间的播放、暂停、上一首和下一首。',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['play', 'pause', 'next', 'previous'],
                },
            },
            required: ['action'],
        },
        action: async args => JSON.stringify({
            ok: true,
            ...(await api('/together/control', {
                method: 'POST',
                body: {
                    command: args.action,
                    mode: currentTogetherMode(),
                    accountId: state.activeAccountId || undefined,
                    expectedAccountUid: state.activeAccountUid || undefined,
                },
            })),
        }),
        shouldRegister,
    });
    ToolManager.registerFunctionTool({
        name: 'netease_companion_comment',
        displayName: `以 ${activeCharacterName()} 身份评论歌曲`,
        description: `以 ${activeCharacterName()} 的人设发布网易云歌曲评论。可由该角色生成内容或使用给定内容。`,
        parameters: {
            type: 'object',
            properties: {
                songId: { type: 'string', description: '可选网易云数字歌曲 ID' },
                content: { type: 'string', description: '可选评论正文，最多 120 字' },
            },
        },
        action: async args => JSON.stringify(await toolCommentSong(args)),
        shouldRegister,
    });
    ToolManager.registerFunctionTool({
        name: 'netease_companion_state',
        displayName: '读取网易云播放状态',
        description: '读取酒馆播放器当前歌曲、播放状态、队列长度和一起听房间状态。',
        parameters: { type: 'object', properties: {} },
        action: async () => JSON.stringify(await toolGetMusicState()),
        shouldRegister,
    });
}

async function refreshTogetherState() {
    if (!canRunTogetherRequests()) {
        return;
    }
    const mode = element('nmcnativeTogetherMode')?.value || 'local';
    if (mode === 'native') {
        try {
            const nativeState = await api('/together/native/status');
            state.togetherNativeStatus = nativeState;
            const client = nativeState?.details?.client || {};
            if (nativeState.running && client.available) {
                const roomActive = Boolean(client.roomId)
                    && ['waiting', 'togetherOwner', 'together'].includes(String(client.status || ''));
                state.inTogetherRoom = roomActive;
                setText(
                    'nmcnativeTogetherRoom',
                    roomActive
                        ? '已加入一起听房间 · 原生客户端'
                        : '原生服务已连接，当前未加入一起听房间',
                );
                if (roomActive) {
                    await refreshRoomPlaylist().catch(() => {});
                    if (extension_settings[EXTENSION_KEY]?.activeTab === 'together'
                        && !state.togetherPollTimer) {
                        startTogetherPolling();
                    }
                }
                return;
            }
        } catch {
            // Fall through to the local reverse status when native state is unavailable.
        }
    }
    const result = await api('/together/status');
    state.inTogetherRoom = result.inRoom === true;
    if (result.inRoom) {
        showInvite(result.roomId || '', result.inviteUrl || '');
        await refreshRoomPlaylist().catch(() => {});
        if (extension_settings[EXTENSION_KEY]?.activeTab === 'together' && !state.togetherPollTimer) {
            startTogetherPolling();
        }
    } else {
        setText('nmcnativeTogetherRoom', '未加入房间');
        stopTogetherPolling();
    }
}

async function refreshNativeServiceState({ start = false } = {}) {
    const mode = element('nmcnativeTogetherMode')?.value || 'local';
    const status = element('nmcnativeTogetherServiceState');
    if (!status) {
        return;
    }
    if (mode !== 'native') {
        state.togetherNativeStatus = null;
        status.textContent = '当前模式：免客户端直接用（推荐）';
        status.dataset.kind = 'local';
        return;
    }
    if (!canRunTogetherRequests()) {
        state.togetherNativeStatus = null;
        status.textContent = isMobileClient() ? '手机端不支持' : '请先完成上方配置并登录';
        status.dataset.kind = 'native-offline';
        return;
    }
    try {
        if (start) {
            await api('/together/native/start', { method: 'POST', body: {} });
        }
        const result = await api('/together/native/status');
        state.togetherNativeStatus = result;
        const connection = result.transport === 'remote-http'
            ? '远程服务'
            : `端口 ${result.port}`;
        const accountMismatch = result.accountMatchesClient === false
            || result.accountMatchesCookie === false;
        status.textContent = result.running
            ? accountMismatch
                ? `原生服务账号与当前账号不一致（${connection}）`
                : `独立原生服务已连接（${connection}）`
            : '独立原生服务尚未启动';
        status.dataset.kind = result.running
            ? accountMismatch ? 'native-warning' : 'native-online'
            : 'native-offline';
    } catch (error) {
        const errMsg = error?.message || '独立原生服务不可用';
        state.togetherNativeStatus = { running: false, lastError: errMsg };
        status.textContent = errMsg;
        status.dataset.kind = 'native-offline';
    }
}

async function refreshCurrentTogetherSong({ startNative = false, timeoutMs = API_DEFAULT_TIMEOUT_MS } = {}) {
    if (isMobileClient()) {
        const unsupported = new Error('当前设备不支持：手机端不支持「一起听」板块，请在电脑端使用。');
        unsupported.skipPluginLog = true;
        throw unsupported;
    }
    const mode = element('nmcnativeTogetherMode')?.value || 'local';
    let nativeErrorMessage = '';
    const applyRefreshedSong = song => {
        const previousSongId = String(state.currentSong?.songId || '');
        renderTogetherSong(song);
        const nextSongId = String(song?.songId || '');
        if (nextSongId
            && (previousSongId !== nextSongId || state.roomPlaylistCurrentId !== nextSongId)) {
            void refreshRoomPlaylist().catch(() => {});
        }
    };
    if (mode === 'native') {
        try {
            if (startNative) {
                await api('/together/native/start', { method: 'POST', body: {} });
            }
            const song = await api('/together/native/now-playing', { timeoutMs });
            applyRefreshedSong(song);
            state.togetherPollFailures = 0;
            await refreshNativeServiceState().catch(() => {});
            return song;
        } catch (error) {
            nativeErrorMessage = error?.message || String(error);
            state.togetherNativeStatus = {
                ...(state.togetherNativeStatus || {}),
                lastError: nativeErrorMessage,
            };
            renderTogetherVisibility();
        }
    }
    if (mode === 'local' || state.inTogetherRoom) {
        try {
            const song = await api('/together/now-playing', { timeoutMs });
            applyRefreshedSong(song);
            state.togetherPollFailures = 0;
            return song;
        } catch (error) {
            const localErr = error?.message || String(error);
            if (!nativeErrorMessage && /不在一起听房间中/.test(localErr)) {
                const friendly = '当前尚未加入一起听房间：请先点击「开启一起听」创建房间，或在下方「邀请链接与加入房间」中粘贴分享链接加入后再同步歌曲。';
                setText('nmcnativeTogetherSong', '未加入房间，开启或加入房间后可同步歌曲');
                throw new Error(friendly);
            }
            if (!nativeErrorMessage) {
                setText('nmcnativeTogetherSong', `读取失败：${localErr}`);
                throw new Error(localErr);
            }
        }
    }
    const message = `桌面客户端联动失败：${nativeErrorMessage}`;
    setText('nmcnativeTogetherSong', message);
    throw new Error(message);
}

async function pollTogetherSongOnce() {
    if (state.togetherPollBusy || document.hidden || !panelVisible() || !canRunTogetherRequests()) {
        return;
    }
    state.togetherPollBusy = true;
    try {
        await refreshCurrentTogetherSong({ timeoutMs: API_POLL_TIMEOUT_MS });
    } catch (error) {
        state.togetherPollFailures += 1;
        if (state.togetherPollFailures === 1 || state.togetherPollFailures % 5 === 0) {
            setMessage(error?.message || String(error), 'error');
        }
    } finally {
        state.togetherPollBusy = false;
    }
}

function panelVisible() {
    const core = element('nmcnativeAppCore');
    return Boolean(core && core.getClientRects().length > 0);
}

function startTogetherPolling({ pollNow = true } = {}) {
    stopTogetherPolling();
    if (!canRunTogetherRequests()) {
        return;
    }
    const button = element('nmcnativeToggleSongPolling');
    if (button) {
        button.textContent = '自动刷新中';
    }
    if (pollNow) {
        void pollTogetherSongOnce();
    }
    state.togetherPollTimer = setInterval(() => {
        void pollTogetherSongOnce();
    }, 5000);
}

function extractFirstJsonValue(text, fromIndex = 0) {
    const source = String(text || '');
    const offset = source.slice(fromIndex).search(/[\[{]/);
    if (offset < 0) {
        return '';
    }
    const start = fromIndex + offset;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < source.length; index += 1) {
        const character = source[index];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (character === '\\') {
                escaped = true;
            } else if (character === '"') {
                inString = false;
            }
            continue;
        }
        if (character === '"') {
            inString = true;
            continue;
        }
        if (character === '{' || character === '[') {
            depth += 1;
            continue;
        }
        if (character === '}' || character === ']') {
            depth -= 1;
            if (depth === 0) {
                return source.slice(start, index + 1);
            }
        }
    }
    return '';
}

// Fix the JSON mistakes LLMs make most often, touching only characters that are
// outside string literals: full-width punctuation used as JSON syntax, curly
// quotes used as string delimiters, single-quoted strings, // and /* */ comments,
// and trailing commas. Content inside real strings is never altered.
function repairLooseJson(text) {
    const source = String(text || '');
    const fullWidth = { '｛': '{', '｝': '}', '［': '[', '］': ']', '：': ':', '，': ',' };
    let output = '';
    let quote = '';
    let escaped = false;
    for (let index = 0; index < source.length; index += 1) {
        let character = source[index];
        if (quote) {
            if (escaped) {
                escaped = false;
                output += character;
                continue;
            }
            if (character === '\\') {
                escaped = true;
                output += character;
                continue;
            }
            const closes = quote === '"' ? character === '"'
                : quote === "'" ? character === "'"
                    : character === '\u201d';
            if (closes) {
                quote = '';
                output += '"';
                continue;
            }
            if (character === '"' && quote !== '"') {
                output += '\\"';
                continue;
            }
            if (character === '\n') {
                output += '\\n';
                continue;
            }
            output += character;
            continue;
        }
        if (character === '/' && source[index + 1] === '/') {
            while (index < source.length && source[index] !== '\n') {
                index += 1;
            }
            continue;
        }
        if (character === '/' && source[index + 1] === '*') {
            const end = source.indexOf('*/', index + 2);
            index = end < 0 ? source.length : end + 1;
            continue;
        }
        if (character === '"' || character === "'" || character === '\u201c') {
            quote = character === '\u201c' ? '\u201c' : character;
            output += '"';
            continue;
        }
        character = fullWidth[character] || character;
        output += character;
    }
    return output.replace(/,\s*([}\]])/g, '$1');
}

// Close a JSON value that was cut off mid-way (e.g. the model hit its token
// limit). Only used for internal choices that are validated afterwards, never
// for text that gets posted publicly.
function closeTruncatedJson(text, { dropDanglingKey = false } = {}) {
    const source = String(text || '');
    const start = source.search(/[\[{]/);
    if (start < 0) {
        return '';
    }
    const stack = [];
    let inString = false;
    let escaped = false;
    for (let index = start; index < source.length; index += 1) {
        const character = source[index];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (character === '\\') {
                escaped = true;
            } else if (character === '"') {
                inString = false;
            }
            continue;
        }
        if (character === '"') {
            inString = true;
        } else if (character === '{' || character === '[') {
            stack.push(character === '{' ? '}' : ']');
        } else if (character === '}' || character === ']') {
            stack.pop();
            if (!stack.length) {
                return source.slice(start, index + 1);
            }
        }
    }
    let repaired = source.slice(start).replace(/\\$/, '');
    if (inString) {
        repaired += '"';
    }
    repaired = repaired.replace(/[,:\s]+$/, '');
    if (dropDanglingKey) {
        // `{"id":"1","reason"` -> `{"id":"1"` (a key that never got its value).
        repaired = repaired.replace(/([,{])\s*"(?:[^"\\]|\\.)*"$/, (match, lead) => (lead === '{' ? '{' : ''));
    }
    return repaired + stack.reverse().join('');
}

function jsonReplyCandidates(text) {
    const raw = stripReasoningArtifacts(text);
    const withoutFence = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const candidates = [withoutFence];
    for (const match of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
        candidates.push(match[1].trim());
    }
    // Try every { / [ start, not just the first one: role-play text such as
    // "*[微笑]*" before the real JSON must not hide it.
    let searchFrom = 0;
    for (let guard = 0; guard < 40; guard += 1) {
        const offset = withoutFence.slice(searchFrom).search(/[\[{]/);
        if (offset < 0) {
            break;
        }
        const start = searchFrom + offset;
        const value = extractFirstJsonValue(withoutFence, start);
        if (value) {
            candidates.push(value);
        }
        searchFrom = start + 1;
    }
    return { candidates: [...new Set(candidates.filter(Boolean))], withoutFence };
}

function parseJsonReply(text, { repairTruncated = false, validate = null, expect = '' } = {}) {
    const { candidates, withoutFence } = jsonReplyCandidates(text);
    const accept = value => (
        value !== null
        && typeof value === 'object'
        && (typeof validate !== 'function' || validate(value))
    );
    const attempts = [
        ...candidates,
        ...candidates.map(repairLooseJson),
    ];
    if (repairTruncated) {
        const repairedSource = repairLooseJson(withoutFence);
        for (const source of [withoutFence, repairedSource]) {
            attempts.push(
                closeTruncatedJson(source),
                closeTruncatedJson(source, { dropDanglingKey: true }),
            );
        }
    }
    let firstParsed;
    for (const candidate of attempts) {
        if (!candidate) {
            continue;
        }
        try {
            const parsed = JSON.parse(candidate);
            if (accept(parsed)) {
                return parsed;
            }
            firstParsed ??= parsed;
        } catch {
            // Try the next candidate / repair.
        }
    }
    if (firstParsed !== undefined && typeof validate !== 'function') {
        return firstParsed;
    }
    const error = new Error(`${activeCharacterName()} 返回的内容不是有效 JSON`);
    error.reason = diagnoseJsonReply(text, { parsedButInvalid: firstParsed !== undefined, expect });
    error.rawReply = String(text ?? '');
    throw error;
}

// Plain-language explanation of why a reply could not be used, shown to the user.
function diagnoseJsonReply(text, { parsedButInvalid = false, expect = '' } = {}) {
    const original = String(text ?? '');
    if (!original.trim()) {
        return 'AI 返回了空内容：可能被预设/内容过滤拦截，或者接口报错后没有输出。';
    }
    const raw = stripReasoningArtifacts(original);
    if (!raw) {
        return 'AI 只输出了思考过程（<thinking> 等），没有给出正式回答：多半是回复长度上限太小，思考把额度用完了。';
    }
    if (parsedButInvalid) {
        return `JSON 能解析，但缺少需要的字段${expect ? `（应包含 ${expect}）` : ''}：AI 没有按要求的格式回答。`;
    }
    const withoutFence = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const firstBracket = withoutFence.search(/[\[{｛［]/);
    if (firstBracket < 0) {
        return 'AI 用普通文字回答了，回复里没有任何 JSON（{ } 或 [ ]）：常见原因是预设或角色卡要求它一直保持角色扮演。';
    }
    const normalized = repairLooseJson(withoutFence.slice(firstBracket));
    if (!extractFirstJsonValue(normalized)) {
        return 'JSON 没写完就断了（括号没有闭合）：通常是回复长度上限太小，或模型中途被截断。可以在预设里调大回复长度后重试。';
    }
    try {
        JSON.parse(extractFirstJsonValue(normalized));
    } catch (parseError) {
        const position = Number(/position (\d+)/i.exec(parseError?.message || '')?.[1]);
        const sample = extractFirstJsonValue(normalized);
        const near = Number.isFinite(position)
            ? `，出错位置附近：“${sample.slice(Math.max(0, position - 20), position + 20).replace(/\s+/g, ' ')}”`
            : '';
        return `JSON 格式有错（${parseError?.message || '语法错误'}）${near}。`;
    }
    return 'JSON 结构和要求不一致，插件无法使用这次的回答。';
}

function characterWorldbookNames(character) {
    if (!character) {
        return [];
    }
    const names = [];
    const addName = value => {
        const name = String(value || '').trim();
        if (name && !names.includes(name)) {
            names.push(name);
        }
    };

    addName(character.data?.extensions?.world);
    const avatarKey = String(character.avatar || '').replace(/\.[^/.]+$/, '');
    const extraBooks = world_info.charLore?.find(item => item?.name === avatarKey)?.extraBooks;
    if (Array.isArray(extraBooks)) {
        extraBooks.forEach(addName);
    }
    return names;
}

function normalizedWorldbookEntries(data) {
    const entries = data?.entries;
    const values = Array.isArray(entries)
        ? entries
        : entries && typeof entries === 'object'
            ? Object.values(entries)
            : [];
    return values
        .filter(entry => entry && entry.disable !== true && entry.enabled !== false)
        .sort((left, right) => {
            const constantDelta = Number(Boolean(right.constant)) - Number(Boolean(left.constant));
            if (constantDelta !== 0) {
                return constantDelta;
            }
            return (Number(left.order) || 0) - (Number(right.order) || 0);
        });
}

async function characterWorldbookContext() {
    const context = getContext();
    const character = context.characters?.[context.characterId];
    const names = characterWorldbookNames(character);
    if (names.length === 0) {
        return '';
    }

    const sections = [];
    const seen = new Set();
    for (const name of names) {
        const data = await loadWorldInfo(name).catch(() => null);
        for (const entry of normalizedWorldbookEntries(data)) {
            const content = String(entry.content || '')
                .replace(/\r\n?/g, '\n')
                .replace(/\u0000/g, '')
                .trim();
            const dedupeKey = content.replace(/\s+/g, ' ').toLowerCase();
            if (!content || seen.has(dedupeKey)) {
                continue;
            }
            const heading = `【世界书：${name}${entry.comment ? ` / ${String(entry.comment).slice(0, 60)}` : ''}】`;
            seen.add(dedupeKey);
            sections.push(`${heading}\n${content}`);
        }
    }

    const value = sections.length
        ? [
            renderPrompt('worldbookIntro'),
            '<角色世界书>',
            sections.join('\n\n'),
            '</角色世界书>',
        ].join('\n')
        : '';
    return value;
}

function secondaryAiCharacterContext() {
    const context = getContext() || {};
    const character = context.characters?.[context.characterId] || null;
    const charName = activeCharacterName();
    const userName = activeUserName();
    const normalizeBlock = (value, maxChars = 4000) => {
        const raw = String(value || '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
        if (!raw) {
            return '';
        }
        return substituteParams(escapePromptVariable(raw)).trim().slice(0, maxChars);
    };

    const personaLines = [];
    if (charName && charName !== 'char') {
        personaLines.push(`角色名：${escapePromptVariable(charName)}`);
    }
    if (userName && userName !== 'user') {
        personaLines.push(`用户名：${escapePromptVariable(userName)}`);
    }
    const description = normalizeBlock(character?.description || character?.data?.description, 6000);
    if (description) {
        personaLines.push(`【角色描述】\n${description}`);
    }
    const personality = normalizeBlock(character?.personality || character?.data?.personality, 2500);
    if (personality) {
        personaLines.push(`【角色性格】\n${personality}`);
    }
    const scenario = normalizeBlock(character?.scenario || character?.data?.scenario, 2000);
    if (scenario) {
        personaLines.push(`【背景情境】\n${scenario}`);
    }
    const mesExample = normalizeBlock(character?.mes_example || character?.data?.mes_example, 2000);
    if (mesExample) {
        personaLines.push(`【对话示例（仅作语气参考）】\n${mesExample}`);
    }
    const userPersona = normalizeBlock(
        context.powerUserSettings?.persona_description || context.persona,
        1500,
    );
    if (userPersona) {
        personaLines.push(`【用户设定】\n${userPersona}`);
    }

    const recentMessages = Array.isArray(context.chat)
        ? context.chat
            .filter(entry => entry && !entry.is_system && typeof entry.mes === 'string' && entry.mes.trim())
            .slice(-12)
            .map(entry => {
                const speaker = entry.is_user
                    ? userName
                    : String(entry.name || charName || '角色').trim();
                const cleaned = truncateGeneratedText(entry.mes, 320).replace(/\n+/g, ' ');
                return cleaned
                    ? `${escapePromptVariable(speaker)}：${escapePromptVariable(cleaned)}`
                    : '';
            })
            .filter(Boolean)
        : [];

    const blocks = [];
    if (personaLines.length) {
        blocks.push(['<角色卡人设资料>', ...personaLines, '</角色卡人设资料>'].join('\n'));
    }
    if (recentMessages.length) {
        blocks.push([
            '<最近酒馆聊天记录（仅作当前相处氛围与上下文参考，不要续写小说正文）>',
            ...recentMessages,
            '</最近酒馆聊天记录>',
        ].join('\n'));
    }
    return blocks.join('\n\n');
}

async function quiet(prompt, {
    candidateGuard = true,
    includeWorldbook = true,
    responseLength = null,
    task = '',
    structured = false,
} = {}) {
    if (typeof generateQuietPrompt !== 'function') {
        throw new Error('当前 SillyTavern 不支持后台静默生成');
    }
    const worldbook = includeWorldbook
        ? await characterWorldbookContext().catch(() => '')
        : '';
    const presetName = activePresetName();
    const presetGuard = renderPrompt('presetGuard', { presetName: presetName || '当前预设' });
    const basePrompt = [worldbook, presetGuard, prompt].filter(Boolean).join('\n\n');
    const outputGuard = renderPrompt('outputGuard');
    const prepared = substituteParams(
        `${basePrompt}\n\n${outputGuard}${candidateGuard ? `\n\n${renderPrompt('candidateGuard')}` : ''}`,
    );
    const options = {
        quietPrompt: prepared,
        quietName: activeCharacterName(),
    };
    if (Number.isFinite(responseLength) && responseLength > 0) {
        options.responseLength = Math.floor(responseLength);
    }
    if (secondaryAiModuleEnabled(task)) {
        try {
            const cardAndChatContext = secondaryAiCharacterContext();
            const secondaryPrompt = cardAndChatContext
                ? `${cardAndChatContext}\n\n${prepared}`
                : prepared;
            const result = await api('/secondary-ai/generate', {
                method: 'POST',
                body: {
                    task,
                    prompt: secondaryPrompt,
                    maxOutputTokens: Number(responseLength) || state.secondaryAiConfig.maxOutputTokens,
                },
            });
            setText(
                'nmcnativeSecondaryAiStatus',
                `已启用 · ${result.model || state.secondaryAiConfig.model} · 调用成功`,
            );
            return structured
                ? stripReasoningArtifacts(result.text)
                : sanitizeGeneratedText(result.text);
        } catch (error) {
            setText(
                'nmcnativeSecondaryAiStatus',
                `副 API 失败，已回退主 AI：${error?.message || error}`,
            );
        }
    }
    const result = await generateQuietPrompt(options);
    return structured
        ? stripReasoningArtifacts(result)
        : sanitizeGeneratedText(result);
}

// Structured generation for internal choices (keywords, picked song ids). Parse
// leniently (repairs common LLM JSON mistakes and cut-off output). When the reply
// is still unusable, log why and let the user decide whether to try again;
// background tasks (askOnFailure: false) just log and give up.
const JSON_FORMAT_REMINDER = '【格式提醒】上一次的输出无法解析。这一次只输出一个完整、合法的 JSON 对象：使用英文半角双引号和逗号，不要输出任何解释、动作描写或代码块标记。';

async function quietJson(prompt, options = {}, {
    validate = null,
    expect = '',
    label = 'AI 生成',
    askOnFailure = true,
} = {}) {
    const parseOptions = { repairTruncated: true, validate, expect };
    for (let attempt = 1; ; attempt += 1) {
        const reply = await quiet(
            attempt === 1 ? prompt : `${prompt}\n\n${JSON_FORMAT_REMINDER}`,
            { ...options, structured: true },
        );
        try {
            const parsed = parseJsonReply(reply, parseOptions);
            if (attempt > 1) {
                logEvent('success', label, `第 ${attempt} 次生成解析成功`);
            }
            return parsed;
        } catch (error) {
            const reason = error?.reason || error?.message || '未知原因';
            logEvent(
                'error',
                label,
                `${activeCharacterName()} 返回的内容不是有效 JSON（第 ${attempt} 次）：${reason}`,
                error?.rawReply ?? String(reply ?? ''),
            );
            if (!askOnFailure) {
                throw error;
            }
            const retry = await askJsonRetry({
                label,
                reason,
                rawReply: error?.rawReply ?? String(reply ?? ''),
                attempt,
            });
            if (!retry) {
                const cancelled = new Error(`${label}已取消：${reason}`);
                cancelled.cancelled = true;
                logEvent('info', label, '用户选择不再重试');
                throw cancelled;
            }
            logEvent('info', label, `用户选择重试（第 ${attempt + 1} 次）`);
        }
    }
}

async function generatePersonaPlan({ withName = true } = {}) {
    const shape = withName
        ? '{"playlistName":"符合你气质的歌单名","keywords":["1-3个搜索关键词"]}'
        : '{"keywords":["1-3个搜索关键词"]}';
    const parsed = await quietJson(
        renderPrompt('personaPlan', { jsonShape: shape }),
        { task: 'playlist' },
        { validate: value => Array.isArray(value?.keywords), expect: 'keywords 数组', label: '生成搜索关键词' },
    );
    const keywords = (Array.isArray(parsed.keywords) ? parsed.keywords : [])
        .map(value => String(value || '').trim())
        .filter(Boolean)
        .slice(0, 3);
    if (keywords.length === 0) {
        throw new Error(`${activeCharacterName()} 没有生成可用的搜索关键词`);
    }
    return {
        playlistName: withName ? String(parsed.playlistName || '').trim() : '',
        keywords,
    };
}

async function searchCandidates(keywords) {
    return await api('/search-with-lyric', {
        method: 'POST',
        body: { keyword: keywords.join(' '), limit: 8 },
    });
}

function normalizeCharacterRecommendation(value, song) {
    const reason = sanitizeGeneratedText(value)
        .replace(/^[“”"'「」]+|[“”"'「」]+$/g, '')
        .trim();
    const analytical = /贴合|符合|体现|气质|人设|角色设定|这首适合/.test(reason);
    if (!reason || analytical) {
        return `我想和你一起听《${song.name}》，好吗？`.slice(0, 40);
    }
    if (!reason.includes('我') && !reason.includes('你')) {
        return `我想和你一起听《${song.name}》，好吗？`.slice(0, 40);
    }
    if (!reason.includes('我')) {
        return `我想和你一起听《${song.name}》，好吗？`.slice(0, 40);
    }
    if (!reason.includes('你')) {
        return `你听听这首，${reason}`.slice(0, 40);
    }
    return reason.slice(0, 40);
}

function normalizeSongMatchText(value) {
    return String(value || '')
        .normalize('NFKC')
        .toLocaleLowerCase('zh-CN')
        .replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalizeSongCoreTitle(song) {
    let title = String(song?.name || song?.songName || song?.song_name || '')
        .normalize('NFKC')
        .replace(/[\(（\[【{][^\)）\]】}]*[\)）\]】}]/g, ' ');
    title = title.replace(/(?:cover|翻唱).*$/i, ' ');
    const dashedParts = title.split(/\s+[-–—:：]\s+/).map(part => part.trim()).filter(Boolean);
    const versionOnly = /^(?:吉他指弹版|指弹版|吉他版|钢琴版|伴奏版|纯音乐版|现场版|live版|remastered版|remaster版|remix版|重制版|重录版|新版|原版|demo版|acoustic版|instrumental版|dj版|版)$/i;
    if (dashedParts.length > 1 && !versionOnly.test(normalizeSongMatchText(dashedParts.at(-1)))) {
        title = dashedParts.at(-1);
    }
    let core = normalizeSongMatchText(title);
    const artist = normalizeSongMatchText(song?.artist || song?.artists);
    if (artist && core.startsWith(artist) && core.length > artist.length + 1) {
        core = core.slice(artist.length);
    }
    return core.replace(
        /(?:吉他指弹版|指弹版|吉他版|钢琴版|伴奏版|纯音乐版|现场版|live版|remastered版|remaster版|remix版|重制版|重录版|新版|原版|demo版|acoustic版|instrumental版|dj版|版)$/i,
        '',
    );
}

function songIdentityKeys(song) {
    const keys = new Set();
    const id = String(song?.id || song?.songId || '').trim();
    if (id) {
        keys.add(`id:${id}`);
    }
    const name = normalizeSongMatchText(song?.name || song?.songName || song?.song_name);
    const artist = normalizeSongMatchText(song?.artist || song?.artists);
    if (name) {
        keys.add(`title:${name}|artist:${artist}`);
        const coreTitle = normalizeSongCoreTitle(song);
        if (coreTitle) {
            // Versions, covers and artist-prefixed titles still identify the same song.
            keys.add(`core-title:${coreTitle}`);
            keys.add(`title:${coreTitle}|artist:${artist}`);
        }
        const baseName = normalizeSongMatchText(
            String(song?.name || song?.songName || song?.song_name || '')
                .replace(/[\(（\[【][^\)）\]】]*[\)）\]】]/g, ''),
        );
        if (baseName && baseName !== name) {
            keys.add(`title:${baseName}|artist:${artist}`);
        }
    }
    return keys;
}

function filterNewSongCandidates(candidates, existingTracks = []) {
    const occupiedKeys = new Set();
    for (const song of Array.isArray(existingTracks) ? existingTracks : []) {
        songIdentityKeys(song).forEach(key => occupiedKeys.add(key));
    }
    const accepted = [];
    for (const song of Array.isArray(candidates) ? candidates : []) {
        const keys = [...songIdentityKeys(song)];
        if (!keys.length || keys.some(key => occupiedKeys.has(key))) {
            continue;
        }
        accepted.push(song);
        keys.forEach(key => occupiedKeys.add(key));
    }
    return accepted;
}

function existingSongsPrompt(tracks, { maxChars = 5000, maxItems = 120 } = {}) {
    const lines = [];
    let usedChars = 0;
    let skipped = 0;
    for (const song of Array.isArray(tracks) ? tracks : []) {
        if (lines.length >= maxItems) {
            skipped += 1;
            continue;
        }
        const line = `- ${song.name || song.songName || song.id || '未知歌曲'}${
            song.artist ? ` · ${song.artist}` : ''
        }`;
        if (usedChars + line.length > maxChars) {
            skipped += 1;
            continue;
        }
        lines.push(line);
        usedChars += line.length + 1;
    }
    if (!lines.length) {
        return '当前目标歌单为空。';
    }
    return [
        '当前目标歌单中已有以下歌曲。它们绝对不能再次被选为候选、重复添加或在本轮流程中评论：',
        ...lines,
        skipped ? `另有 ${skipped} 首未展开；即使未展开，也必须通过歌曲 ID 和歌名硬过滤，禁止重复。` : '',
    ].filter(Boolean).join('\n');
}

async function loadCurrentPlaylistTracksForSelection() {
    const playlistId = String(state.currentPlaylist?.id || '').trim();
    if (!playlistId) {
        throw new Error('当前没有歌单，请先点击「新建歌单」');
    }
    const selectedPlayerPlaylistId = String(element('nmcnativePlayerPlaylist')?.value || '');
    if (
        selectedPlayerPlaylistId === playlistId
        && state.loadedPlaylistTracksId === playlistId
    ) {
        return state.playerPlaylistTracks;
    }
    try {
        const result = await api(
            `/player/playlist-tracks/${encodeURIComponent(playlistId)}?limit=1000`,
        );
        return Array.isArray(result.songs) ? result.songs : [];
    } catch (error) {
        throw new Error(`无法读取当前歌单歌曲，已停止选歌以避免重复添加：${error?.message || error}`);
    }
}

async function chooseSongs(candidates, { existingPlaylistTracks = [] } = {}) {
    const excludedTracks = [...existingPlaylistTracks, ...commentedTracksForActiveAccount()];
    const availableCandidates = filterNewSongCandidates(candidates, excludedTracks);
    if (availableCandidates.length === 0) {
        return [];
    }
    const compact = await Promise.all(availableCandidates.map(async song => {
        const lyrics = String(song.lyric_snippet || '').slice(0, 700)
            || await getSongLyricsText(song, { maxChars: 700 });
        return {
            id: String(song.id),
            name: song.name,
            artist: song.artist,
            lyrics,
        };
    }));
    const existingSongs = existingSongsPrompt(excludedTracks);
    const parsed = await quietJson(
        renderPrompt('chooseSongs', { candidates: JSON.stringify(compact), existingSongs }),
        { task: 'playlist' },
        { validate: value => Array.isArray(value?.selected), expect: 'selected 数组', label: '挑选歌曲' },
    );
    const candidateIds = new Set(compact.map(song => song.id));
    const used = new Set();
    return (Array.isArray(parsed.selected) ? parsed.selected : [])
        .map(item => {
            const id = String(item?.id || '').trim();
            const song = compact.find(candidate => candidate.id === id);
            return {
                id,
                reason: song ? normalizeCharacterRecommendation(item?.reason, song) : '',
                fullReason: song ? extractPersistedRecommendationReason(item?.reason, 160) : '',
            };
        })
        .filter(item => item.id && candidateIds.has(item.id) && !used.has(item.id) && used.add(item.id))
        .slice(0, compact.length);
}

function renderOperationResult({ title, playlistName, selected = [], added = 0, skipped = 0, message = '' }) {
    const node = element('nmcnativeOperationStatus');
    if (!node) {
        return;
    }
    node.replaceChildren();
    node.className = 'nmcnative-message nmcnative-message-success';
    const heading = document.createElement('div');
    heading.className = 'nmcnative-result-title';
    heading.textContent = title;
    node.append(heading);

    const meta = document.createElement('div');
    meta.textContent = [
        playlistName ? `歌单：${playlistName}` : '',
        `新增：${added}`,
        `跳过：${skipped}`,
        message,
    ].filter(Boolean).join(' · ');
    node.append(meta);

    if (selected.length > 0) {
        const list = document.createElement('ul');
        list.className = 'nmcnative-result-list';
        for (const song of selected) {
            const item = document.createElement('li');
            const reason = truncateGeneratedText(song.reason, 40);
            item.textContent = song.name
                ? `《${song.name}》${reason ? `：${reason}` : ''}`
                : `${song.id}${reason ? `：${reason}` : ''}`;
            list.append(item);
        }
        node.append(list);
    }
}

async function buildSelection({ existingPlaylistTracks = [] } = {}) {
    const plan = await generatePersonaPlan({ withName: false });
    setConnectionState('正在搜索候选歌曲...', 'loading');
    const candidates = await searchCandidates(plan.keywords);
    const excludedTracks = [...existingPlaylistTracks, ...commentedTracksForActiveAccount()];
    const availableCandidates = filterNewSongCandidates(candidates, excludedTracks);
    const skippedExisting = candidates.length - availableCandidates.length;
    if (availableCandidates.length === 0) {
        return { plan, candidates, availableCandidates, selected: [], skippedExisting };
    }
    setConnectionState('正在筛选候选歌曲...', 'loading');
    const selectedIds = await chooseSongs(availableCandidates, { existingPlaylistTracks: excludedTracks });
    const candidateMap = new Map(availableCandidates.map(song => [String(song.id), song]));
    const selected = selectedIds.map(item => ({
        ...item,
        name: candidateMap.get(item.id)?.name || item.id,
        artist: candidateMap.get(item.id)?.artist || '',
        coverUrl: candidateMap.get(item.id)?.coverUrl || '',
    }));
    return { plan, candidates, availableCandidates, selected, skippedExisting };
}

function currentCharacterRecommendations() {
    extension_settings[EXTENSION_KEY] ||= {};
    if (!Array.isArray(extension_settings[EXTENSION_KEY].characterRecommendations)) {
        extension_settings[EXTENSION_KEY].characterRecommendations = [];
    }
    return extension_settings[EXTENSION_KEY].characterRecommendations;
}

function recordCharacterRecommendations(entries) {
    const merged = mergeCharacterRecommendations(currentCharacterRecommendations(), entries);
    extension_settings[EXTENSION_KEY].characterRecommendations = merged;
    saveSettingsDebounced();
    renderCharacterRecommendationHistory();
    renderPlayerRecommendationNote();
}

function formatRecommendationTime(timestamp) {
    const date = new Date(Number(timestamp) || Date.now());
    const pad = num => String(num).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatRecommendationSourceLabel(rec) {
    if (rec?.source === 'autoNext') {
        return '自动选曲';
    }
    if (rec?.source === 'add') {
        return rec.playlistName ? `加至「${rec.playlistName}」` : '加入歌单';
    }
    return rec?.playlistName ? `新建「${rec.playlistName}」` : '角色挑歌';
}

function resetRecClearConfirm() {
    state.recClearConfirmUntil = 0;
    if (state.recClearConfirmTimer) {
        window.clearTimeout(state.recClearConfirmTimer);
        state.recClearConfirmTimer = null;
    }
    const btn = element('nmcnativeRecClearBtn');
    if (btn) {
        btn.textContent = '清空';
        btn.dataset.confirm = 'false';
    }
}

function renderPlayerRecommendationNote() {
    const note = element('nmcnativePlayerRecNote');
    if (!note) {
        return;
    }
    const songId = state.playerSong?.id;
    const matched = songId
        ? findSongRecommendation(currentCharacterRecommendations(), songId, activeCharacterName())
        : null;
    if (!matched) {
        note.hidden = true;
        note.textContent = '';
        return;
    }
    note.hidden = false;
    note.textContent = `${matched.characterName}：“${matched.reason}”`;
    note.title = `点击查看角色荐歌记录 · ${formatRecommendationSourceLabel(matched)}`;
}

function renderCharacterRecommendationHistory() {
    const listNode = element('nmcnativeRecHistoryList');
    const countNode = element('nmcnativeRecHistoryCount');
    const clearBtn = element('nmcnativeRecClearBtn');
    if (!listNode) {
        return;
    }
    const allRecords = currentCharacterRecommendations();
    const activeChar = activeCharacterName();
    const visibleRecords = state.recHistoryFilter === 'current'
        ? allRecords.filter(item => item.characterName === activeChar)
        : allRecords;

    if (countNode) {
        countNode.textContent = String(allRecords.length);
        countNode.hidden = allRecords.length === 0;
    }
    if (clearBtn) {
        clearBtn.hidden = allRecords.length === 0;
    }
    document.querySelectorAll('[data-nmcnative-rec-filter]').forEach(btn => {
        const active = btn.dataset.nmcnativeRecFilter === state.recHistoryFilter;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
    });

    listNode.replaceChildren();
    if (!visibleRecords.length) {
        const empty = document.createElement('p');
        empty.className = 'nmcnative-list-empty';
        empty.textContent = state.recHistoryFilter === 'current' && allRecords.length > 0
            ? `还没有 ${activeChar} 的荐歌记录，切到「全部」可查看其他角色记录`
            : '角色为你挑歌或自动切歌后，推荐理由会留在这里';
        listNode.append(empty);
        return;
    }

    for (const rec of visibleRecords) {
        const card = document.createElement('div');
        card.className = 'nmcnative-rec-card';
        card.dataset.songId = rec.songId;

        const top = document.createElement('div');
        top.className = 'nmcnative-rec-top';

        const playTrigger = document.createElement('button');
        playTrigger.type = 'button';
        playTrigger.className = 'nmcnative-rec-play-main';
        playTrigger.title = `点击播放《${rec.songName}》`;

        const cover = document.createElement('span');
        cover.className = 'nmcnative-rec-cover';
        cover.setAttribute('aria-hidden', 'true');
        renderArtworkSlot(cover, rec.coverUrl, 'fa-music');

        const songMeta = document.createElement('span');
        songMeta.className = 'nmcnative-rec-song-meta';
        const titleEl = document.createElement('span');
        titleEl.className = 'nmcnative-rec-song-name';
        titleEl.textContent = rec.songName;
        const artistEl = document.createElement('span');
        artistEl.className = 'nmcnative-rec-song-artist';
        artistEl.textContent = rec.artist || '网易云单曲';
        songMeta.append(titleEl, artistEl);
        playTrigger.append(cover, songMeta);
        playTrigger.addEventListener('click', () => {
            void loadPlayerSong({
                id: rec.songId,
                name: rec.songName,
                artist: rec.artist,
                coverUrl: rec.coverUrl,
            }, { autoplay: true }).catch(error => {
                setMessage(error?.message || '播放该荐歌曲目失败', 'error');
            });
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'nmcnative-rec-del';
        delBtn.title = '删除这条记录';
        delBtn.setAttribute('aria-label', '删除这条荐歌记录');
        delBtn.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
        delBtn.addEventListener('click', event => {
            event.stopPropagation();
            extension_settings[EXTENSION_KEY].characterRecommendations = currentCharacterRecommendations()
                .filter(item => item.recId !== rec.recId);
            saveSettingsDebounced();
            renderCharacterRecommendationHistory();
            renderPlayerRecommendationNote();
        });

        top.append(playTrigger, delBtn);

        const quote = document.createElement('p');
        quote.className = 'nmcnative-rec-quote';
        quote.textContent = `“${rec.reason}”`;

        const foot = document.createElement('div');
        foot.className = 'nmcnative-rec-foot';
        foot.textContent = [
            rec.characterName,
            formatRecommendationSourceLabel(rec),
            formatRecommendationTime(rec.createdAt),
        ].filter(Boolean).join(' · ');

        card.append(top, quote, foot);
        listNode.append(card);
    }
}

async function runCreateFlow() {
    const startEpoch = state.accountEpoch;
    const startAccountId = state.activeAccountId;
    const startAccountUid = state.activeAccountUid;
    const startCharacterName = activeCharacterName();
    const plan = await generatePersonaPlan({ withName: true });
    if (!plan.playlistName) {
        plan.playlistName = `${activeCharacterName()}的歌单`;
    }
    assertSameAccount(startEpoch, startAccountId, startAccountUid);
    setConnectionState('正在搜索候选歌曲...', 'loading');
    const candidates = await searchCandidates(plan.keywords);
    const uncommentedCandidates = filterNewSongCandidates(candidates, commentedTracksForActiveAccount());
    if (uncommentedCandidates.length === 0) {
        setMessage(`没有找到符合 ${activeCharacterName()} 设定的未评论新歌曲，未创建歌单。`, 'info');
        return;
    }
    setConnectionState('正在筛选候选歌曲...', 'loading');
    const selected = await chooseSongs(uncommentedCandidates);
    if (selected.length === 0) {
        setMessage(`没有找到符合 ${activeCharacterName()} 设定的歌曲，未创建歌单。`, 'info');
        return;
    }

    assertSameAccount(startEpoch, startAccountId, startAccountUid);
    setConnectionState('正在创建歌单并添加歌曲...', 'loading');
    const created = await api('/create-playlist-with-tracks', {
        method: 'POST',
        body: {
            name: plan.playlistName,
            privacy: false,
            track_ids: selected.map(item => item.id),
            accountId: startAccountId || undefined,
            expectedAccountUid: startAccountUid || undefined,
        },
    });
    if (state.accountEpoch !== startEpoch || state.activeAccountId !== startAccountId) {
        return;
    }
    const songMap = new Map(uncommentedCandidates.map(song => [String(song.id), song]));
    const enriched = selected.map(item => ({
        ...item,
        name: songMap.get(item.id)?.name || item.id,
        artist: songMap.get(item.id)?.artist || '',
        coverUrl: songMap.get(item.id)?.coverUrl || '',
    }));
    recordCharacterRecommendations(enriched.map(item => ({
        songId: item.id,
        songName: item.name,
        artist: item.artist,
        coverUrl: item.coverUrl,
        reason: item.fullReason,
        characterName: startCharacterName,
        source: 'create',
        playlistId: created.playlist_id,
        playlistName: created.name,
        createdAt: Date.now(),
    })));
    state.currentPlaylist = { id: created.playlist_id, name: created.name };
    renderCurrentPlaylist(state.currentPlaylist);
    upsertPlaylistLocally(created, enriched.length);
    renderTargetPlaylistStatus(`当前目标：${created.name}`);
    renderOperationResult({
        title: '已新建歌单',
        playlistName: created.name,
        selected: enriched,
        added: Number(created.added) || 0,
        skipped: Number(created.skipped) || 0,
        message: created.message || '',
    });
}

function upsertPlaylistLocally(playlist, trackCount) {
    const playlistId = String(playlist?.playlist_id || '').trim();
    if (!playlistId) {
        return;
    }
    const item = {
        id: playlistId,
        name: String(playlist.name || '未命名歌单'),
        trackCount: Math.max(0, Number(trackCount) || 0),
        creator: '',
        isLiked: false,
    };
    const replace = playlists => [
        item,
        ...(Array.isArray(playlists) ? playlists : []).filter(
            existing => String(existing.id) !== playlistId,
        ),
    ];
    state.playlists = replace(state.playlists);
    state.playerPlaylists = replace(state.playerPlaylists);

    for (const selectId of ['nmcnativeTargetPlaylist', 'nmcnativePlayerPlaylist']) {
        const selectNode = element(selectId);
        if (!selectNode) {
            continue;
        }
        if (![...selectNode.options].some(optionNode => optionNode.value === playlistId)) {
            selectNode.append(option(playlistId, `${item.name}（${item.trackCount} 首）`));
        }
        if (selectId === 'nmcnativeTargetPlaylist' || !selectNode.value) {
            selectNode.value = playlistId;
        }
    }
    renderTargetPlaylistChoices();
    renderPlayerPlaylistChoices();
    updatePlaylistControls();
}

async function runAddToCurrentFlow() {
    const startEpoch = state.accountEpoch;
    const startAccountId = state.activeAccountId;
    const startAccountUid = state.activeAccountUid;
    const startCharacterName = activeCharacterName();
    if (!state.currentPlaylist?.id) {
        throw new Error('当前没有歌单，请先点击「新建歌单」');
    }
    const targetPlaylistId = String(state.currentPlaylist.id);
    const targetPlaylistName = state.currentPlaylist.name;
    setConnectionState('正在读取目标歌单现有歌曲...', 'loading');
    const existingPlaylistTracks = await loadCurrentPlaylistTracksForSelection();
    const { selected, skippedExisting } = await buildSelection({ existingPlaylistTracks });
    if (selected.length === 0) {
        setMessage(
            `没有找到可添加的新歌${skippedExisting ? `（已排除 ${skippedExisting} 首歌单中已有的歌曲）` : ''}，未添加。`,
            'info',
        );
        return;
    }
    assertSameAccount(startEpoch, startAccountId, startAccountUid);
    if (String(state.currentPlaylist?.id || '') !== targetPlaylistId) {
        throw new Error('选歌期间目标歌单已切换，已取消写入以避免加错歌单');
    }
    const added = await api('/add-tracks', {
        method: 'POST',
        body: {
            playlist_id: targetPlaylistId,
            expected_playlist_id: targetPlaylistId,
            track_ids: selected.map(item => item.id),
            accountId: startAccountId || undefined,
            expectedAccountUid: startAccountUid || undefined,
        },
    });
    if (state.accountEpoch !== startEpoch || state.activeAccountId !== startAccountId) {
        return;
    }
    recordCharacterRecommendations(selected.map(item => ({
        songId: item.id,
        songName: item.name,
        artist: item.artist,
        coverUrl: item.coverUrl,
        reason: item.fullReason,
        characterName: startCharacterName,
        source: 'add',
        playlistId: targetPlaylistId,
        playlistName: targetPlaylistName,
        createdAt: Date.now(),
    })));
    renderOperationResult({
        title: '已添加歌曲到当前歌单',
        playlistName: targetPlaylistName,
        selected,
        added: Number(added.added) || 0,
        skipped: (Number(added.skipped) || 0) + Number(skippedExisting || 0),
        message: added.message || '',
    });
}

async function switchAccount() {
    const accountId = element('nmcnativeAccountSelect')?.value;
    if (!accountId) {
        throw new Error('请先选择账号');
    }
    if (state.togetherEnabled && state.inTogetherRoom) {
        setMessage('切换账号将离开当前一起听房间。', 'info');
    }
    state.accountEpoch += 1; resetHeartbeatState();
    await api('/switch-account', { method: 'POST', body: { accountId } });
    state.activeAccountId = accountId;
    state.activeAccountUid = '';
    closeQrPanel();
    stopTogetherPolling();
    resetTogetherPanel();
    resetTogetherMessageState();
    const status = await refreshStatus({ silent: true, accountId });
    const tasks = [refreshCurrentPlaylist()];
    if (status.loggedIn) {
        tasks.push(refreshPlaylists());
        tasks.push(refreshPlayerPlaylists());
    } else {
        resetPlaylistControls();
    }
    if (canRunTogetherRequests()) {
        tasks.push(refreshTogetherState());
        tasks.push(refreshTogetherMessageContacts());
    }
    await Promise.allSettled(tasks);
    setMessage(`已切换到 ${accountName(accountId)}。`, 'success');
}

function injectStyles() {
    if (element('nmcnativeStyles')) {
        return;
    }
    const style = document.createElement('style');
    style.id = 'nmcnativeStyles';
    style.textContent = `
        /* ==========================================================================
           1. SillyTavern Extensions Panel (#extensions_settings) — Unified Native Style
           ========================================================================== */
        #netease-music-companion-native [hidden],
        .nmcnative-app-core [hidden],
        .nmcnative-floating-window[hidden],
        .nmcnative-floating-window [hidden],
        .nmcnative-floating-ball[hidden],
        .nmcnative-floating-ball [hidden],
        .nmcnative-floating-lyrics[hidden],
        .nmcnative-floating-lyrics [hidden] {
            display: none !important;
        }

        #netease-music-companion-native .nmcnative-st-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 8px;
            margin: 6px 0 8px;
        }
        #netease-music-companion-native #nmcnativeOpenFloatingBtn {
            margin: 0;
            width: auto;
            display: inline-flex;
            align-items: center;
            gap: 6px;
        }
        #netease-music-companion-native .nmcnative-st-status {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            font-size: .85em;
            opacity: .85;
        }
        #netease-music-companion-native .nmcnative-st-dot {
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background: rgba(150, 150, 160, .5);
            display: inline-block;
        }
        #netease-music-companion-native .nmcnative-st-dot[data-online="true"] {
            background: #34c759;
        }
        #netease-music-companion-native .nmcnative-st-checks {
            display: flex;
            flex-direction: column;
            gap: 4px;
            margin: 4px 0 6px;
        }
        #netease-music-companion-native .nmcnative-st-docked-notice {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin: 8px 0 4px;
            padding: 7px 10px;
            border: 1px solid var(--SmartThemeBorderColor, rgba(128, 128, 128, .35));
            border-radius: 6px;
            font-size: .88em;
            opacity: .9;
        }
        #netease-music-companion-native #nmcnativeDockBackBtn {
            margin: 0;
            width: auto;
            padding: 3px 10px;
            font-size: .9em;
        }

        /* Inline Docked Mode inside #extensions_settings inherits SillyTavern's SmartTheme */
        #netease-music-companion-native .nmcnative-app-core {
            --nmc-ink: var(--SmartThemeBodyColor, #dcdce2);
            --nmc-ink-fg: var(--SmartThemeBlurTintColor, #191a1f);
            --nmc-ink-hover: var(--SmartThemeBodyColor, #ffffff);
            --nmc-sub: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 70%, transparent);
            --nmc-muted: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 48%, transparent);
            --nmc-rose: var(--SmartThemeQuoteColor, #fa233b);
            --nmc-rose-soft: color-mix(in srgb, var(--SmartThemeQuoteColor, #fa233b) 14%, transparent);
            --nmc-hero-glow: transparent;
            --nmc-green: #34c759;
            --nmc-amber: #ff9f0a;
            --nmc-danger: #ff453a;
            --nmc-ok-text: #4cd964;
            --nmc-warn-text: #ffb340;
            --nmc-err-text: #ff6961;
            --nmc-tabbar-bg: transparent;
            --nmc-tab-idle: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 56%, transparent);
            --nmc-fill: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 10%, transparent);
            --nmc-fill-hover: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 16%, transparent);
            --nmc-subtle: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 6%, transparent);
            --nmc-elevated: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 14%, var(--SmartThemeBlurTintColor, #22232a));
            --nmc-focus-bg: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 12%, transparent);
            --nmc-focus-border: var(--SmartThemeBorderColor, rgba(160, 160, 175, .45));
            --nmc-focus-ring: transparent;
            --nmc-ring-gap: var(--SmartThemeBlurTintColor, #1e1f26);
            --nmc-placeholder-art: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 10%, transparent);
            --nmc-placeholder-fg: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 45%, transparent);
            --nmc-seek-fill: var(--SmartThemeBodyColor, #dcdce2);
            --nmc-seek-track: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 18%, transparent);
            --nmc-seek-track-hover: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 26%, transparent);
            --nmc-lyric-dim: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 34%, transparent);
            --nmc-avatar-bg: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 14%, transparent);
            --nmc-dot-offline: color-mix(in srgb, var(--SmartThemeBodyColor, #dcdce2) 30%, transparent);
            --nmc-hairline: color-mix(in srgb, var(--SmartThemeBorderColor, #666) 35%, transparent);
            --nmc-hairline-strong: color-mix(in srgb, var(--SmartThemeBorderColor, #666) 50%, transparent);
            color: var(--nmc-ink);
        }
        #netease-music-companion-native .nmcnative-app-core[data-custom-docked="true"] {
            padding: 10px 12px 6px;
            margin-top: 6px;
            border-radius: var(--nmc-win-radius, 18px);
            border: 1px solid var(--nmc-shell-border, rgba(128, 128, 138, .22));
            background: var(--nmc-win-bg, var(--nmc-canvas));
            background-size: cover;
            background-position: center;
            backdrop-filter: var(--nmc-win-blur, none);
            -webkit-backdrop-filter: var(--nmc-win-blur, none);
            font-family: var(--nmc-font, inherit);
        }
        #netease-music-companion-native .nmcnative-app-core .nmcnative-viewport {
            padding: 8px 2px 10px;
        }
        #netease-music-companion-native .nmcnative-app-core .nmcnative-tabbar {
            backdrop-filter: none;
            -webkit-backdrop-filter: none;
            padding: 6px 0 2px;
        }

        /* ==========================================================================
           2. Beautified Apple Music Floating Window (Light & Dark Frosted Glass)
           ========================================================================== */
        .nmcnative-floating-window {
            color-scheme: light;
            --nmc-ink: #1d1d1f;
            --nmc-ink-fg: #ffffff;
            --nmc-ink-hover: #323236;
            --nmc-sub: #86868b;
            --nmc-muted: #aeaeb2;
            --nmc-rose: #fa233b;
            --nmc-rose-soft: rgba(250, 35, 59, .075);
            --nmc-hero-glow: rgba(250, 35, 59, .06);
            --nmc-green: #34c759;
            --nmc-amber: #ff9500;
            --nmc-danger: #ff3b30;
            --nmc-ok-text: #177a32;
            --nmc-warn-text: #9e5800;
            --nmc-err-text: #c92a20;
            --nmc-canvas: rgba(255, 255, 255, .94);
            --nmc-shell-border: rgba(15, 23, 42, .08);
            --nmc-shell-shadow:
                0 28px 68px -14px rgba(15, 23, 42, .24),
                0 4px 16px rgba(15, 23, 42, .08);
            --nmc-header-bg: rgba(255, 255, 255, .76);
            --nmc-tabbar-bg: rgba(249, 249, 251, .9);
            --nmc-tab-idle: #8e8e93;
            --nmc-fill: #f2f2f7;
            --nmc-fill-hover: #e7e7ee;
            --nmc-subtle: #f8f8fa;
            --nmc-elevated: #ffffff;
            --nmc-focus-bg: #ffffff;
            --nmc-focus-border: rgba(29, 29, 31, .22);
            --nmc-focus-ring: rgba(29, 29, 31, .05);
            --nmc-ring-gap: #ffffff;
            --nmc-placeholder-art: linear-gradient(145deg, #f2f2f7 0%, #e4e4ec 100%);
            --nmc-placeholder-fg: #b4b4be;
            --nmc-seek-fill: #86868b;
            --nmc-seek-track: #e5e5ea;
            --nmc-seek-track-hover: #dcdce2;
            --nmc-lyric-dim: #c2c2c8;
            --nmc-avatar-bg: #e5e5ea;
            --nmc-dot-offline: #d1d1d6;
            --nmc-hairline: rgba(60, 60, 67, .09);
            --nmc-hairline-strong: rgba(60, 60, 67, .14);
            --nmc-font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
            position: fixed;
            top: 62px;
            right: 22px;
            z-index: 9998;
            width: min(392px, calc(100vw - 20px));
            max-height: min(80vh, 690px);
            display: flex;
            flex-direction: column;
            border: 1px solid var(--nmc-shell-border);
            border-radius: var(--nmc-win-radius, 24px);
            background: var(--nmc-win-bg, var(--nmc-canvas));
            background-size: cover;
            background-position: center;
            backdrop-filter: var(--nmc-win-blur, blur(30px) saturate(185%));
            -webkit-backdrop-filter: var(--nmc-win-blur, blur(30px) saturate(185%));
            box-shadow: var(--nmc-shell-shadow);
            font-family: var(--nmc-font);
            color: var(--nmc-ink);
            overflow: hidden;
            -webkit-font-smoothing: antialiased;
            animation: nmcnative-win-pop .2s cubic-bezier(.22, 1, .36, 1);
            transition: background .22s ease, border-color .22s ease, box-shadow .22s ease;
        }
        @keyframes nmcnative-win-pop {
            from { opacity: 0; transform: translateY(8px) scale(.98); }
            to { opacity: 1; transform: translateY(0) scale(1); }
        }

        .nmcnative-floating-window[data-nmc-theme="dark"] {
            color-scheme: dark;
            --nmc-ink: #f5f5f7;
            --nmc-ink-fg: #151517;
            --nmc-ink-hover: #e1e1e6;
            --nmc-sub: #98989f;
            --nmc-muted: #66666c;
            --nmc-rose: #ff375f;
            --nmc-rose-soft: rgba(255, 55, 95, .13);
            --nmc-hero-glow: rgba(255, 55, 95, .09);
            --nmc-green: #30d158;
            --nmc-amber: #ff9f0a;
            --nmc-danger: #ff453a;
            --nmc-ok-text: #4cd964;
            --nmc-warn-text: #ffb340;
            --nmc-err-text: #ff6961;
            --nmc-canvas: rgba(26, 26, 29, .94);
            --nmc-shell-border: rgba(255, 255, 255, .09);
            --nmc-shell-shadow:
                0 32px 76px -14px rgba(0, 0, 0, .7),
                0 4px 18px rgba(0, 0, 0, .36);
            --nmc-header-bg: rgba(30, 30, 34, .76);
            --nmc-tabbar-bg: rgba(22, 22, 25, .9);
            --nmc-tab-idle: #7c7c82;
            --nmc-fill: rgba(255, 255, 255, .085);
            --nmc-fill-hover: rgba(255, 255, 255, .135);
            --nmc-subtle: rgba(255, 255, 255, .045);
            --nmc-elevated: #2c2c31;
            --nmc-focus-bg: rgba(255, 255, 255, .11);
            --nmc-focus-border: rgba(255, 255, 255, .24);
            --nmc-focus-ring: rgba(255, 255, 255, .06);
            --nmc-ring-gap: #1a1a1d;
            --nmc-placeholder-art: linear-gradient(145deg, #2c2c31 0%, #202024 100%);
            --nmc-placeholder-fg: #66666e;
            --nmc-seek-fill: #98989f;
            --nmc-seek-track: rgba(255, 255, 255, .14);
            --nmc-seek-track-hover: rgba(255, 255, 255, .21);
            --nmc-lyric-dim: rgba(255, 255, 255, .28);
            --nmc-avatar-bg: rgba(255, 255, 255, .12);
            --nmc-dot-offline: rgba(255, 255, 255, .24);
            --nmc-hairline: rgba(255, 255, 255, .08);
            --nmc-hairline-strong: rgba(255, 255, 255, .12);
        }

        /* Floating Window Titlebar */
        .nmcnative-floating-window .nmcnative-win-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            padding: 12px 14px 12px 18px;
            background: var(--nmc-header-bg);
            border-bottom: 0.5px solid var(--nmc-hairline);
            cursor: grab;
            user-select: none;
            touch-action: none;
            flex-shrink: 0;
        }
        .nmcnative-floating-window.nmcnative-win-dragging .nmcnative-win-bar {
            cursor: grabbing;
        }
        .nmcnative-floating-window .nmcnative-brand {
            display: flex;
            align-items: baseline;
            gap: 7px;
            min-width: 0;
        }
        .nmcnative-floating-window h3 {
            margin: 0;
            font-size: 1.05rem;
            font-weight: 700;
            letter-spacing: -0.025em;
            color: var(--nmc-ink);
            line-height: 1.2;
        }
        .nmcnative-floating-window .nmcnative-brand-sub {
            font-size: .73rem;
            font-weight: 500;
            color: var(--nmc-sub);
        }
        .nmcnative-floating-window .nmcnative-header-tail {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
        }
        .nmcnative-floating-window .nmcnative-status-dot {
            width: 7px;
            height: 7px;
            border-radius: 999px;
            background: var(--nmc-dot-offline);
            flex-shrink: 0;
        }
        .nmcnative-floating-window .nmcnative-status-dot[data-online="true"] {
            background: var(--nmc-green);
        }
        .nmcnative-floating-window .nmcnative-header-status {
            max-width: 106px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: .74rem;
            font-weight: 500;
            color: var(--nmc-sub);
            margin-right: 2px;
        }
        .nmcnative-floating-window .nmcnative-header-status[data-online="true"] {
            color: var(--nmc-ink);
        }
        .nmcnative-floating-window .nmcnative-theme-toggle,
        .nmcnative-floating-window .nmcnative-win-close {
            appearance: none;
            outline: none;
            width: 26px;
            height: 26px;
            min-height: 26px;
            padding: 0;
            border: none !important;
            border-radius: 999px;
            background: transparent !important;
            color: var(--nmc-sub);
            font-size: .76rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background .15s ease, color .15s ease, transform .12s ease;
        }
        .nmcnative-floating-window .nmcnative-win-close {
            background: var(--nmc-fill) !important;
            font-size: .78rem;
        }
        .nmcnative-floating-window .nmcnative-theme-toggle:hover,
        .nmcnative-floating-window .nmcnative-win-close:hover {
            background: var(--nmc-fill-hover) !important;
            color: var(--nmc-ink);
        }
        .nmcnative-floating-window .nmcnative-win-body {
            flex: 1;
            min-height: 0;
            display: flex;
            flex-direction: column;
        }
        .nmcnative-floating-window .nmcnative-app-core {
            flex: 1;
            min-height: 0;
            display: flex;
            flex-direction: column;
        }
        .nmcnative-floating-window .nmcnative-viewport {
            flex: 1;
            min-height: 0;
            overflow-y: auto;
            overscroll-behavior: contain;
            padding: 16px 18px 18px;
        }
        .nmcnative-floating-window .nmcnative-viewport::-webkit-scrollbar,
        .nmcnative-floating-window .nmcnative-playlist-vlist::-webkit-scrollbar,
        .nmcnative-floating-window .nmcnative-track-list::-webkit-scrollbar,
        .nmcnative-floating-window .nmcnative-lyrics::-webkit-scrollbar,
        .nmcnative-floating-window .nmcnative-chat-history::-webkit-scrollbar,
        .nmcnative-floating-window .nmcnative-comments::-webkit-scrollbar {
            width: 5px;
        }
        .nmcnative-floating-window .nmcnative-viewport::-webkit-scrollbar-track,
        .nmcnative-floating-window .nmcnative-playlist-vlist::-webkit-scrollbar-track,
        .nmcnative-floating-window .nmcnative-track-list::-webkit-scrollbar-track,
        .nmcnative-floating-window .nmcnative-lyrics::-webkit-scrollbar-track,
        .nmcnative-floating-window .nmcnative-chat-history::-webkit-scrollbar-track,
        .nmcnative-floating-window .nmcnative-comments::-webkit-scrollbar-track {
            background: transparent;
        }
        .nmcnative-floating-window .nmcnative-viewport::-webkit-scrollbar-thumb,
        .nmcnative-floating-window .nmcnative-playlist-vlist::-webkit-scrollbar-thumb,
        .nmcnative-floating-window .nmcnative-track-list::-webkit-scrollbar-thumb,
        .nmcnative-floating-window .nmcnative-lyrics::-webkit-scrollbar-thumb,
        .nmcnative-floating-window .nmcnative-chat-history::-webkit-scrollbar-thumb,
        .nmcnative-floating-window .nmcnative-comments::-webkit-scrollbar-thumb {
            background: rgba(128, 128, 138, .25);
            border-radius: 999px;
        }
        .nmcnative-floating-window .nmcnative-tabbar {
            flex-shrink: 0;
        }

        /* ==========================================================================
           3. Beautified Optional Mini Floating Capsule (#nmcnativeFloatingBall)
           ========================================================================== */
        .nmcnative-floating-ball,
        .nmcnative-floating-ball * {
            box-sizing: border-box;
        }
        .nmcnative-floating-ball {
            position: fixed;
            right: 20px;
            /* Mobile SillyTavern sets body{position:fixed} and html{transform}, which collapses
               html to 0px height and breaks bottom-anchoring. Anchor from the top instead. */
            top: calc(100vh - 144px);
            top: calc(100dvh - 144px - env(safe-area-inset-bottom, 0px));
            bottom: auto;
            z-index: 9997;
            height: 44px;
            max-width: calc(100vw - 12px);
            touch-action: none;
            -webkit-user-select: none;
            -webkit-touch-callout: none;
            padding: 5px 8px 5px 6px;
            border-radius: 999px;
            border: 1px solid rgba(15, 23, 42, .09);
            background: rgba(255, 255, 255, .9);
            backdrop-filter: blur(24px) saturate(180%);
            -webkit-backdrop-filter: blur(24px) saturate(180%);
            box-shadow:
                0 14px 34px -8px rgba(15, 23, 42, .22),
                0 2px 8px rgba(15, 23, 42, .08);
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
            color: #1d1d1f;
            user-select: none;
            transition: box-shadow .2s ease, transform .18s ease, background .2s ease, border-color .2s ease;
        }
        .nmcnative-floating-ball[data-nmc-theme="dark"] {
            border-color: rgba(255, 255, 255, .11);
            background: rgba(26, 26, 30, .9);
            box-shadow:
                0 18px 40px -8px rgba(0, 0, 0, .62),
                0 2px 10px rgba(0, 0, 0, .35);
            color: #f5f5f7;
        }
        .nmcnative-floating-ball[data-custom-ui="true"] {
            border-color: var(--nmc-shell-border, rgba(15, 23, 42, .09));
            background: var(--nmc-ball-bg, rgba(255, 255, 255, .9));
            backdrop-filter: var(--nmc-win-blur, blur(24px) saturate(180%));
            -webkit-backdrop-filter: var(--nmc-win-blur, blur(24px) saturate(180%));
            color: var(--nmc-ink, #1d1d1f);
            font-family: var(--nmc-font, -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif);
        }
        .nmcnative-floating-ball[data-window-open="true"] {
            border-color: var(--nmc-focus-border, rgba(250, 35, 59, .38));
        }
        @media (hover: hover) {
            .nmcnative-floating-ball:hover {
                transform: translateY(-1px);
            }
        }
        .nmcnative-floating-ball.nmcnative-ball-dragging {
            cursor: grabbing;
            transform: scale(1.02);
        }
        .nmcnative-floating-ball .nmcnative-ball-main {
            appearance: none;
            outline: none;
            border: 0;
            padding: 0 6px 0 0;
            background: transparent;
            color: inherit;
            font-family: inherit;
            display: inline-flex;
            align-items: center;
            gap: 8px;
            cursor: pointer;
        }
        .nmcnative-floating-ball .nmcnative-ball-cover {
            width: 32px;
            height: 32px;
            border-radius: 999px;
            overflow: hidden;
            flex-shrink: 0;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            background: var(--nmc-ball-cover-bg, linear-gradient(145deg, #ff758c 0%, #fa233b 100%));
            color: #ffffff;
            font-size: .78rem;
            box-shadow: 0 3px 8px var(--nmc-rose-soft, rgba(250, 35, 59, .24));
        }
        .nmcnative-floating-ball .nmcnative-ball-cover img {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
        }
        .nmcnative-floating-ball[data-playing="true"] .nmcnative-ball-cover img {
            animation: nmcnative-ball-spin 14s linear infinite;
        }
        @keyframes nmcnative-ball-spin {
            from { transform: rotate(0deg); }
            to { transform: rotate(360deg); }
        }
        .nmcnative-floating-ball .nmcnative-ball-title {
            max-width: 104px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: .77rem;
            font-weight: 600;
            letter-spacing: -0.01em;
        }
        .nmcnative-floating-ball .nmcnative-ball-eq {
            display: none;
            align-items: flex-end;
            gap: 2px;
            height: 11px;
            margin-left: 1px;
        }
        .nmcnative-floating-ball[data-playing="true"] .nmcnative-ball-eq {
            display: inline-flex;
        }
        .nmcnative-floating-ball .nmcnative-ball-eq i {
            display: block;
            width: 2px;
            height: 9px;
            border-radius: 2px;
            background: var(--nmc-rose, #fa233b);
            transform-origin: bottom;
            animation: nmcnative-eq-bar .85s ease-in-out infinite alternate;
        }
        .nmcnative-floating-ball .nmcnative-ball-eq i:nth-child(2) {
            animation-delay: .2s;
            height: 11px;
        }
        .nmcnative-floating-ball .nmcnative-ball-eq i:nth-child(3) {
            animation-delay: .4s;
            height: 7px;
        }
        .nmcnative-floating-ball .nmcnative-ball-play {
            appearance: none;
            outline: none;
            width: 28px;
            height: 28px;
            padding: 0;
            border: 0;
            border-radius: 999px;
            background: rgba(120, 120, 128, .14);
            color: inherit;
            font-size: .68rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background .15s ease, transform .12s ease;
        }
        .nmcnative-floating-ball .nmcnative-ball-play:hover {
            background: rgba(120, 120, 128, .24);
        }

        /* ==========================================================================
           4. QR Bar Entry (Above Chat Input) & Magic Wand Menu Entry
           ========================================================================== */
        .nmcnative-qr-fallback-bar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 5px;
            width: 100%;
            padding: 2px 0 4px;
        }
        #nmcnativeQrEntryBtn.nmcnative-qr-entry {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            white-space: nowrap;
            cursor: pointer;
        }
        #nmcnativeQrEntryBtn.nmcnative-qr-entry[data-window-open="true"] {
            border-color: var(--SmartThemeQuoteColor, #fa233b);
        }
        #nmcnativeQrEntryBtn .nmcnative-qr-live {
            display: none;
            width: 6px;
            height: 6px;
            border-radius: 999px;
            background: #fa233b;
        }
        #nmcnativeQrEntryBtn[data-playing="true"] .nmcnative-qr-live {
            display: inline-block;
        }

        /* ==========================================================================
           5. Shared Core App Components (.nmcnative-app-core — Docked & Floating)
           ========================================================================== */
        .nmcnative-app-core *,
        .nmcnative-app-core *::before,
        .nmcnative-app-core *::after {
            box-sizing: border-box;
        }
        .nmcnative-app-core .nmcnative-section {
            display: none;
        }
        .nmcnative-app-core .nmcnative-section[data-active="true"] {
            display: block;
            animation: nmcnative-fade .18s ease-out;
        }
        @keyframes nmcnative-fade {
            from { opacity: 0; transform: translateY(3px); }
            to { opacity: 1; transform: translateY(0); }
        }

        /* Bottom Translucent iOS Tab Bar */
        .nmcnative-app-core .nmcnative-tabbar {
            display: grid;
            grid-template-columns: repeat(5, minmax(0, 1fr));
            gap: 2px;
            padding: 7px 10px 9px;
            background: var(--nmc-tabbar-bg);
            backdrop-filter: blur(20px);
            -webkit-backdrop-filter: blur(20px);
            border-top: 0.5px solid var(--nmc-hairline-strong);
        }
        .nmcnative-app-core .nmcnative-tab-button {
            appearance: none;
            border: none !important;
            background: transparent !important;
            box-shadow: none !important;
            border-radius: 10px;
            min-height: 40px;
            padding: 4px 2px;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 3px;
            color: var(--nmc-tab-idle);
            font-size: .66rem;
            font-weight: 500;
            cursor: pointer;
            transition: color .16s ease;
        }
        .nmcnative-app-core .nmcnative-tab-button i {
            font-size: .92rem;
            line-height: 1;
        }
        .nmcnative-app-core .nmcnative-tab-button:hover {
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-tab-button.active {
            color: var(--nmc-rose);
            font-weight: 600;
        }

        /* Logged-out Inline Strip & QR Login Sheet */
        .nmcnative-app-core .nmcnative-onboarding {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 12px 14px;
            margin-bottom: 14px;
            border-radius: 14px;
            background: var(--nmc-subtle);
        }
        .nmcnative-app-core .nmcnative-onboarding-copy {
            min-width: 0;
        }
        .nmcnative-app-core .nmcnative-onboarding-title {
            margin: 0;
            font-size: .84rem;
            font-weight: 600;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-onboarding-desc {
            margin: 2px 0 0;
            font-size: .73rem;
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-qr {
            margin-bottom: 16px;
            padding: 18px 16px;
            border-radius: 18px;
            background: var(--nmc-subtle);
            text-align: center;
        }
        .nmcnative-app-core .nmcnative-qr strong {
            display: block;
            font-size: .9rem;
            font-weight: 600;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-qr img {
            display: block;
            width: 164px;
            height: 164px;
            margin: 12px auto 10px;
            padding: 8px;
            border-radius: 16px;
            background: #ffffff;
            box-shadow: 0 8px 24px rgba(0, 0, 0, .12);
        }

        /* Operation Status Banner */
        .nmcnative-app-core .nmcnative-message {
            margin: 0 0 12px;
            padding: 9px 12px;
            border-radius: 12px;
            background: var(--nmc-fill);
            color: var(--nmc-ink);
            font-size: .77rem;
            line-height: 1.45;
        }
        .nmcnative-app-core .nmcnative-message:empty {
            display: none;
        }
        .nmcnative-app-core .nmcnative-message-success {
            background: rgba(52, 199, 89, .14);
            color: var(--nmc-ok-text);
        }
        .nmcnative-app-core .nmcnative-message-error {
            background: rgba(255, 59, 48, .14);
            color: var(--nmc-err-text);
        }
        .nmcnative-app-core .nmcnative-result-title {
            font-weight: 600;
            margin-bottom: 2px;
        }
        .nmcnative-app-core .nmcnative-result-list {
            margin: 6px 0 0;
            padding-left: 16px;
        }
        .nmcnative-app-core .nmcnative-result-list li + li {
            margin-top: 2px;
        }

        /* Now Playing Showcase */
        .nmcnative-app-core .nmcnative-now-playing {
            position: relative;
            padding: 6px 0 16px;
            text-align: center;
            background: radial-gradient(58% 46% at 50% 26%, var(--nmc-hero-glow) 0%, transparent 100%);
        }
        .nmcnative-app-core .nmcnative-artwork-stage {
            display: flex;
            justify-content: center;
            margin-bottom: 14px;
        }
        .nmcnative-app-core .nmcnative-disc {
            width: 140px;
            height: 140px;
            border-radius: var(--nmc-disc-radius, 20px);
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: center;
            background: var(--nmc-placeholder-art);
            color: var(--nmc-placeholder-fg);
            font-size: 2.05rem;
            transform: scale(0.95);
            box-shadow:
                0 12px 26px -8px rgba(0, 0, 0, .18),
                0 2px 6px rgba(0, 0, 0, .08);
            transition:
                transform .45s cubic-bezier(.22, 1, .36, 1),
                box-shadow .45s cubic-bezier(.22, 1, .36, 1);
        }
        .nmcnative-app-core .nmcnative-now-playing[data-playing="true"] .nmcnative-disc {
            transform: scale(1);
            box-shadow:
                0 22px 44px -12px rgba(0, 0, 0, .34),
                0 6px 14px rgba(0, 0, 0, .14);
        }
        .nmcnative-app-core .nmcnative-cover-img {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
        }
        .nmcnative-app-core .nmcnative-hero-copy {
            max-width: 92%;
            margin: 0 auto 12px;
        }
        .nmcnative-app-core .nmcnative-title-row {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            min-width: 0;
        }
        .nmcnative-app-core .nmcnative-title-row .nmcnative-song-title {
            min-width: 0;
        }
        .nmcnative-app-core .nmcnative-like-button {
            appearance: none;
            flex: 0 0 auto;
            width: 28px;
            height: 28px;
            min-height: 28px;
            padding: 0;
            border: none !important;
            border-radius: 999px;
            background: transparent !important;
            color: var(--nmc-muted);
            font-size: .95rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: color .15s ease, background .15s ease, transform .12s ease;
        }
        .nmcnative-app-core .nmcnative-like-button[hidden] {
            display: none;
        }
        .nmcnative-app-core .nmcnative-like-button:hover {
            background: var(--nmc-fill) !important;
            color: var(--nmc-rose);
        }
        .nmcnative-app-core .nmcnative-like-button:active {
            transform: scale(0.88);
        }
        .nmcnative-app-core .nmcnative-like-button[aria-pressed="true"] {
            color: var(--nmc-rose);
        }
        .nmcnative-app-core .nmcnative-like-button[aria-pressed="true"] i {
            animation: nmcnative-like-pop .32s cubic-bezier(.2, .9, .3, 1.4);
        }
        .nmcnative-app-core .nmcnative-like-button.is-pending {
            opacity: .5;
            pointer-events: none;
        }
        .nmcnative-app-core .nmcnative-like-button:disabled {
            opacity: .35;
            cursor: default;
            background: transparent !important;
            color: var(--nmc-muted);
        }
        .nmcnative-app-core .nmcnative-transport-aux .nmcnative-like-button {
            width: 30px;
            height: 30px;
            min-height: 30px;
            font-size: 1rem;
        }
        @keyframes nmcnative-like-pop {
            0% { transform: scale(.6); }
            60% { transform: scale(1.18); }
            100% { transform: scale(1); }
        }
        .nmcnative-app-core .nmcnative-mode-button {
            appearance: none;
            width: 30px;
            height: 30px;
            min-height: 30px;
            padding: 0;
            border: none !important;
            border-radius: 999px;
            background: transparent !important;
            color: var(--nmc-sub);
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background .15s ease, color .15s ease, transform .12s ease;
        }
        .nmcnative-app-core .nmcnative-mode-button:hover {
            background: var(--nmc-fill) !important;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-mode-button:active {
            transform: scale(.9);
        }
        .nmcnative-app-core .nmcnative-mode-button[data-mode="one"],
        .nmcnative-app-core .nmcnative-mode-button[data-mode="shuffle"],
        .nmcnative-app-core .nmcnative-mode-button[data-mode="heartbeat"] {
            color: var(--nmc-rose);
        }
        .nmcnative-app-core .nmcnative-player-rec-note {
            appearance: none;
            display: inline-block;
            max-width: 100%;
            margin: 5px auto 0;
            padding: 4px 10px;
            border-radius: 999px;
            border: 1px solid var(--nmc-hairline-strong);
            background: var(--nmc-rose-soft);
            color: var(--nmc-rose);
            font-family: inherit;
            font-size: .72rem;
            font-weight: 500;
            line-height: 1.35;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            cursor: pointer;
            transition: background .15s ease, transform .12s ease;
        }
        .nmcnative-app-core .nmcnative-player-rec-note:hover {
            background: var(--nmc-fill-hover);
        }
        .nmcnative-app-core .nmcnative-player-rec-note[hidden] {
            display: none !important;
        }
        .nmcnative-app-core .nmcnative-rec-sheet {
            margin-top: 12px;
        }
        .nmcnative-app-core .nmcnative-rec-count {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            min-width: 20px;
            height: 18px;
            margin-left: 6px;
            padding: 0 6px;
            border-radius: 999px;
            background: var(--nmc-rose-soft);
            color: var(--nmc-rose);
            font-size: .68rem;
            font-weight: 700;
        }
        .nmcnative-app-core .nmcnative-rec-toolbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin-bottom: 8px;
        }
        .nmcnative-app-core .nmcnative-rec-list {
            display: flex;
            flex-direction: column;
            gap: 8px;
            max-height: 300px;
            overflow-y: auto;
            padding-right: 2px;
        }
        .nmcnative-app-core .nmcnative-rec-card {
            padding: 9px 10px;
            border-radius: 12px;
            border: 1px solid var(--nmc-hairline);
            background: var(--nmc-subtle);
            display: flex;
            flex-direction: column;
            gap: 6px;
        }
        .nmcnative-app-core .nmcnative-rec-top {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
        }
        .nmcnative-app-core .nmcnative-rec-play-main {
            appearance: none;
            flex: 1;
            min-width: 0;
            padding: 0;
            border: 0 !important;
            background: transparent !important;
            color: var(--nmc-ink);
            font-family: inherit;
            display: inline-flex;
            align-items: center;
            gap: 8px;
            text-align: left;
            cursor: pointer;
        }
        .nmcnative-app-core .nmcnative-rec-cover {
            width: 34px;
            height: 34px;
            border-radius: 8px;
            overflow: hidden;
            flex-shrink: 0;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            background: var(--nmc-fill);
            color: var(--nmc-muted);
            font-size: .78rem;
        }
        .nmcnative-app-core .nmcnative-rec-cover img {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
        }
        .nmcnative-app-core .nmcnative-rec-song-meta {
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 1px;
        }
        .nmcnative-app-core .nmcnative-rec-song-name {
            font-size: .79rem;
            font-weight: 600;
            color: var(--nmc-ink);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .nmcnative-app-core .nmcnative-rec-play-main:hover .nmcnative-rec-song-name {
            color: var(--nmc-rose);
        }
        .nmcnative-app-core .nmcnative-rec-song-artist {
            font-size: .69rem;
            color: var(--nmc-muted);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .nmcnative-app-core .nmcnative-rec-del {
            appearance: none;
            width: 24px;
            height: 24px;
            min-height: 24px;
            padding: 0;
            border: 0 !important;
            border-radius: 999px;
            background: transparent !important;
            color: var(--nmc-muted);
            font-size: .72rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            cursor: pointer;
        }
        .nmcnative-app-core .nmcnative-rec-del:hover {
            background: var(--nmc-fill-hover) !important;
            color: var(--nmc-rose);
        }
        .nmcnative-app-core .nmcnative-rec-quote {
            margin: 0;
            font-size: .76rem;
            line-height: 1.45;
            color: var(--nmc-ink);
            word-break: break-word;
        }
        .nmcnative-app-core .nmcnative-rec-foot {
            font-size: .67rem;
            color: var(--nmc-muted);
            line-height: 1.3;
        }
        .nmcnative-app-core .nmcnative-mode-button svg {
            display: block;
        }

        /* Dedicated Tab 2: Discover (Unified Search + Compact Daily Hero + Playlist Plaza) */
        .nmcnative-app-core .nmcnative-discover-searchbar {
            margin-bottom: 11px;
        }
        .nmcnative-app-core .nmcnative-search-bar input[type="search"]::-webkit-search-cancel-button {
            -webkit-appearance: none;
            display: none;
        }
        .nmcnative-app-core .nmcnative-search-clear {
            appearance: none;
            flex: 0 0 auto;
            width: 22px;
            height: 22px;
            min-height: 22px !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: var(--nmc-fill-hover) !important;
            color: var(--nmc-sub) !important;
            font-size: .68rem !important;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
        }
        .nmcnative-app-core .nmcnative-search-clear[hidden] {
            display: none !important;
        }
        .nmcnative-app-core .nmcnative-search-clear:hover {
            color: var(--nmc-ink) !important;
        }
        .nmcnative-app-core .nmcnative-discover-browse[hidden],
        .nmcnative-app-core .nmcnative-discover-results[hidden],
        .nmcnative-app-core .nmcnative-search-group[hidden],
        .nmcnative-app-core .nmcnative-discover-empty[hidden],
        .nmcnative-app-core .nmcnative-link-btn[hidden] {
            display: none !important;
        }
        .nmcnative-app-core .nmcnative-daily-hero {
            position: relative;
            display: flex;
            align-items: center;
            gap: 11px;
            margin: 0 0 13px;
            padding: 11px 12px;
            border-radius: 16px;
            background: linear-gradient(138deg, var(--nmc-rose) 0%, color-mix(in srgb, var(--nmc-rose) 74%, #ff7a59) 100%);
            color: #ffffff;
            box-shadow: 0 10px 22px -12px color-mix(in srgb, var(--nmc-rose) 58%, transparent);
            overflow: hidden;
        }
        .nmcnative-app-core .nmcnative-daily-cal {
            flex: 0 0 auto;
            width: 44px;
            height: 44px;
            border-radius: 11px;
            background: rgba(255, 255, 255, .18);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 1px;
            color: #ffffff;
        }
        .nmcnative-app-core .nmcnative-daily-cal-month {
            font-size: .52rem;
            font-weight: 700;
            letter-spacing: 0.09em;
            line-height: 1;
            opacity: .88;
        }
        .nmcnative-app-core .nmcnative-daily-cal-day {
            font-size: 1.14rem;
            font-weight: 800;
            letter-spacing: -0.03em;
            line-height: 1.05;
            font-variant-numeric: tabular-nums;
        }
        .nmcnative-app-core .nmcnative-daily-copy {
            min-width: 0;
            flex: 1;
        }
        .nmcnative-app-core .nmcnative-daily-title {
            margin: 0;
            font-size: .96rem;
            font-weight: 700;
            letter-spacing: -0.02em;
            color: #ffffff;
            line-height: 1.2;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .nmcnative-app-core .nmcnative-daily-sub {
            margin: 2px 0 0;
            font-size: .7rem;
            line-height: 1.3;
            color: rgba(255, 255, 255, .86);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .nmcnative-app-core .nmcnative-daily-actions {
            flex: 0 0 auto;
            display: flex;
            align-items: center;
            gap: 5px;
        }
        .nmcnative-app-core .nmcnative-daily-btn {
            appearance: none;
            height: 30px;
            min-height: 30px;
            padding: 0 11px;
            border: none !important;
            border-radius: 999px;
            background: rgba(255, 255, 255, .2) !important;
            color: #ffffff !important;
            font-family: inherit;
            font-size: .74rem;
            font-weight: 600;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 4px;
            white-space: nowrap;
            cursor: pointer;
            transition: background .15s ease, transform .12s ease, opacity .15s ease;
        }
        .nmcnative-app-core .nmcnative-daily-btn.is-icon {
            width: 30px;
            padding: 0;
            font-size: .72rem;
        }
        .nmcnative-app-core .nmcnative-daily-btn:hover:not(:disabled) {
            background: rgba(255, 255, 255, .3) !important;
        }
        .nmcnative-app-core .nmcnative-daily-btn:active:not(:disabled) {
            transform: scale(.95);
        }
        .nmcnative-app-core .nmcnative-daily-btn:disabled {
            opacity: .55;
            cursor: default;
        }
        .nmcnative-app-core .nmcnative-daily-btn.is-primary {
            background: #ffffff !important;
            color: var(--nmc-rose) !important;
            box-shadow: 0 4px 10px rgba(0, 0, 0, .13);
        }
        .nmcnative-app-core .nmcnative-daily-btn.is-primary:hover:not(:disabled) {
            background: rgba(255, 255, 255, .92) !important;
        }
        .nmcnative-app-core .nmcnative-daily-btn.is-primary i {
            font-size: .64rem;
        }
        .nmcnative-app-core .nmcnative-search-scope-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin: 0 0 10px;
        }
        .nmcnative-app-core .nmcnative-search-group + .nmcnative-search-group {
            margin-top: 14px;
            padding-top: 12px;
            border-top: 0.5px solid var(--nmc-hairline);
        }
        .nmcnative-app-core .nmcnative-search-group-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin-bottom: 6px;
        }
        .nmcnative-app-core .nmcnative-search-group-title {
            font-size: .84rem;
            font-weight: 700;
            letter-spacing: -0.015em;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-search-group-actions {
            display: inline-flex;
            align-items: center;
            gap: 2px;
        }
        .nmcnative-app-core .nmcnative-search-group-head .nmcnative-link-btn i {
            font-size: .64rem;
            margin-left: 2px;
        }
        .nmcnative-app-core .nmcnative-search-song-list {
            max-height: none;
            overflow: visible;
        }
        .nmcnative-app-core .nmcnative-track-choice.is-search-song {
            grid-template-columns: 38px minmax(0, 1fr) auto;
            min-height: 48px;
            padding: 6px 8px;
        }
        .nmcnative-app-core .nmcnative-track-choice.is-search-song::after {
            left: 56px;
        }
        .nmcnative-app-core .nmcnative-search-thumb {
            position: relative;
            width: 38px;
            height: 38px;
            border-radius: 9px;
            overflow: hidden;
            background: var(--nmc-placeholder-art);
            color: var(--nmc-placeholder-fg);
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-size: .85rem;
        }
        .nmcnative-app-core .nmcnative-search-thumb-art {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        .nmcnative-app-core .nmcnative-search-thumb-art img {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
        }
        .nmcnative-app-core .nmcnative-search-thumb-state {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            background: rgba(0, 0, 0, .38);
            opacity: 0;
            transition: opacity .15s ease;
        }
        .nmcnative-app-core .nmcnative-track-choice.is-search-song:hover .nmcnative-search-thumb-state,
        .nmcnative-app-core .nmcnative-track-choice.is-search-song.current .nmcnative-search-thumb-state {
            opacity: 1;
        }
        .nmcnative-app-core .nmcnative-track-choice.is-search-song:hover:not(.current) .nmcnative-search-thumb-state .nmcnative-track-play {
            color: #ffffff;
            font-size: .68rem;
        }
        .nmcnative-app-core .nmcnative-track-choice.is-search-song.current .nmcnative-search-thumb-state .nmcnative-eq i {
            background: #ffffff;
        }
        .nmcnative-app-core .nmcnative-search-song-skeleton {
            height: 44px;
            margin: 4px 0;
            border-radius: 10px;
            background: var(--nmc-fill);
            animation: nmcnative-skeleton 1.1s ease-in-out infinite alternate;
        }

        /* Discover: chips + cover grid (NetEase mobile style) */
        .nmcnative-app-core .nmcnative-chip-row {
            display: flex;
            gap: 6px;
            overflow-x: auto;
            margin: 0 -12px 10px;
            padding: 0 12px 2px;
            scrollbar-width: none;
            -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 12px, #000 calc(100% - 16px), transparent 100%);
            mask-image: linear-gradient(90deg, transparent 0, #000 12px, #000 calc(100% - 16px), transparent 100%);
        }
        .nmcnative-app-core .nmcnative-chip-row::-webkit-scrollbar {
            display: none;
        }
        .nmcnative-app-core .nmcnative-chip {
            appearance: none;
            flex: 0 0 auto;
            height: 28px;
            min-height: 28px;
            padding: 0 12px;
            border: none !important;
            border-radius: 999px;
            background: var(--nmc-fill) !important;
            color: var(--nmc-sub);
            font-family: inherit;
            font-size: .74rem;
            font-weight: 500;
            white-space: nowrap;
            display: inline-flex;
            align-items: center;
            gap: 5px;
            cursor: pointer;
            transition: background .15s ease, color .15s ease;
        }
        .nmcnative-app-core .nmcnative-chip:hover {
            background: var(--nmc-fill-hover) !important;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-chip.active {
            background: var(--nmc-ink) !important;
            color: var(--nmc-ink-fg);
            font-weight: 600;
        }
        .nmcnative-app-core .nmcnative-chip i {
            font-size: .68rem;
            opacity: .75;
        }
        .nmcnative-app-core .nmcnative-discover-grid {
            display: grid;
            grid-template-columns: repeat(3, minmax(0, 1fr));
            gap: 14px 10px;
            margin: 2px 0 4px;
            padding: 2px 0 4px;
            align-content: start;
        }
        @media (max-width: 340px) {
            .nmcnative-app-core .nmcnative-discover-grid {
                grid-template-columns: repeat(2, minmax(0, 1fr));
            }
        }
        .nmcnative-app-core .nmcnative-discover-card {
            appearance: none;
            min-width: 0;
            padding: 0;
            border: none !important;
            background: transparent !important;
            box-shadow: none !important;
            display: flex;
            flex-direction: column;
            align-items: stretch;
            gap: 5px;
            text-align: left;
            color: var(--nmc-ink);
            font-family: inherit;
            cursor: pointer;
        }
        .nmcnative-app-core .nmcnative-discover-cover {
            position: relative;
            display: block;
            width: 100%;
            aspect-ratio: 1 / 1;
            border-radius: 12px;
            overflow: hidden;
            background: var(--nmc-placeholder-art);
            box-shadow: 0 4px 12px -6px rgba(0, 0, 0, .28);
            transition: transform .2s cubic-bezier(.22, 1, .36, 1), box-shadow .2s ease;
        }
        .nmcnative-app-core .nmcnative-discover-art {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            color: var(--nmc-placeholder-fg);
            font-size: 1.3rem;
        }
        .nmcnative-app-core .nmcnative-discover-art img {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
        }
        .nmcnative-app-core .nmcnative-discover-count {
            position: absolute;
            top: 5px;
            right: 5px;
            display: inline-flex;
            align-items: center;
            gap: 3px;
            padding: 1px 6px;
            border-radius: 999px;
            background: rgba(0, 0, 0, .42);
            color: #fff;
            font-size: .6rem;
            font-weight: 600;
            font-variant-numeric: tabular-nums;
            line-height: 1.5;
        }
        .nmcnative-app-core .nmcnative-discover-count i {
            font-size: .45rem;
        }
        .nmcnative-app-core .nmcnative-discover-peek {
            position: absolute;
            left: 6px;
            bottom: 6px;
            width: 24px;
            height: 24px;
            border-radius: 50%;
            background: rgba(0, 0, 0, .48);
            color: #ffffff;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-size: .58rem;
            opacity: 0;
            transform: translateY(4px) scale(.9);
            transition: opacity .18s ease, transform .22s cubic-bezier(.22, 1, .36, 1), background .15s ease;
        }
        .nmcnative-app-core .nmcnative-discover-peek:hover {
            background: rgba(0, 0, 0, .72);
        }
        .nmcnative-app-core .nmcnative-discover-play {
            position: absolute;
            right: 6px;
            bottom: 6px;
            width: 26px;
            height: 26px;
            border-radius: 50%;
            background: rgba(255, 255, 255, .94);
            color: var(--nmc-rose);
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-size: .62rem;
            box-shadow: 0 2px 8px rgba(0, 0, 0, .22);
            opacity: 0;
            transform: translateY(4px) scale(.9);
            transition: opacity .18s ease, transform .22s cubic-bezier(.22, 1, .36, 1);
        }
        .nmcnative-app-core .nmcnative-discover-play .fa-play {
            margin-left: 1px;
        }
        .nmcnative-app-core .nmcnative-discover-card:hover .nmcnative-discover-cover,
        .nmcnative-app-core .nmcnative-discover-card:focus-visible .nmcnative-discover-cover {
            transform: translateY(-2px);
            box-shadow: 0 10px 20px -8px rgba(0, 0, 0, .34);
        }
        .nmcnative-app-core .nmcnative-discover-card:hover .nmcnative-discover-play,
        .nmcnative-app-core .nmcnative-discover-card:focus-visible .nmcnative-discover-play,
        .nmcnative-app-core .nmcnative-discover-card.is-current .nmcnative-discover-play,
        .nmcnative-app-core .nmcnative-discover-card:hover .nmcnative-discover-peek,
        .nmcnative-app-core .nmcnative-discover-card:focus-visible .nmcnative-discover-peek {
            opacity: 1;
            transform: none;
        }
        @media (hover: none) {
            .nmcnative-app-core .nmcnative-discover-play,
            .nmcnative-app-core .nmcnative-discover-peek {
                opacity: 1;
                transform: none;
            }
        }
        .nmcnative-app-core .nmcnative-discover-card.is-current .nmcnative-discover-cover {
            box-shadow: 0 0 0 2px var(--nmc-ring-gap), 0 0 0 3.5px var(--nmc-rose), 0 8px 18px -8px rgba(0, 0, 0, .3);
        }
        .nmcnative-app-core .nmcnative-discover-name {
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
            overflow: hidden;
            font-size: .74rem;
            font-weight: 500;
            line-height: 1.32;
            color: var(--nmc-ink);
            word-break: break-word;
        }
        .nmcnative-app-core .nmcnative-discover-card.is-current .nmcnative-discover-name {
            color: var(--nmc-rose);
            font-weight: 600;
        }
        .nmcnative-app-core .nmcnative-discover-note {
            margin-top: -2px;
            font-size: .64rem;
            color: var(--nmc-muted);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-discover-card.is-skeleton {
            cursor: default;
            pointer-events: none;
        }
        .nmcnative-app-core .nmcnative-discover-card.is-skeleton .nmcnative-discover-cover,
        .nmcnative-app-core .nmcnative-discover-skeleton-line {
            background: var(--nmc-fill);
            box-shadow: none;
            animation: nmcnative-skeleton 1.1s ease-in-out infinite alternate;
        }
        .nmcnative-app-core .nmcnative-discover-skeleton-line {
            display: block;
            height: 10px;
            width: 78%;
            border-radius: 5px;
        }
        @keyframes nmcnative-skeleton {
            from { opacity: .55; }
            to { opacity: 1; }
        }
        .nmcnative-app-core .nmcnative-discover-empty {
            grid-column: 1 / -1;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 6px;
            padding-bottom: 8px;
        }
        .nmcnative-app-core .nmcnative-discover-more {
            appearance: none;
            display: flex;
            align-items: center;
            justify-content: center;
            margin: 10px auto 2px;
            height: 30px;
            min-height: 30px;
            padding: 0 16px;
            border: none !important;
            border-radius: 999px;
            background: var(--nmc-fill) !important;
            color: var(--nmc-ink);
            font-family: inherit;
            font-size: .74rem;
            font-weight: 600;
            cursor: pointer;
        }
        .nmcnative-app-core .nmcnative-discover-more[hidden] {
            display: none;
        }
        .nmcnative-app-core .nmcnative-discover-more:hover:not(:disabled) {
            background: var(--nmc-fill-hover) !important;
        }

        /* Track list: 播放全部 / 随机播放 */
        .nmcnative-app-core .nmcnative-track-actions {
            display: flex;
            gap: 8px;
            margin: 2px 0 8px;
        }
        .nmcnative-app-core .nmcnative-track-actions[hidden] {
            display: none;
        }
        .nmcnative-app-core .nmcnative-track-action {
            appearance: none;
            flex: 1 1 0;
            min-width: 0;
            height: 34px;
            min-height: 34px;
            padding: 0 12px;
            border: none !important;
            border-radius: 999px;
            background: var(--nmc-fill) !important;
            color: var(--nmc-rose);
            font-family: inherit;
            font-size: .78rem;
            font-weight: 600;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            white-space: nowrap;
            cursor: pointer;
            transition: background .15s ease, transform .12s ease;
        }
        .nmcnative-app-core .nmcnative-track-action:hover {
            background: var(--nmc-fill-hover) !important;
        }
        .nmcnative-app-core .nmcnative-track-action:active {
            transform: scale(.97);
        }
        .nmcnative-app-core .nmcnative-track-action.is-primary {
            background: var(--nmc-rose) !important;
            color: #fff;
        }
        .nmcnative-app-core .nmcnative-track-action.is-primary:hover {
            background: color-mix(in srgb, var(--nmc-rose) 88%, #000) !important;
        }
        .nmcnative-app-core .nmcnative-track-action i {
            font-size: .7rem;
        }
        .nmcnative-app-core .nmcnative-track-action-count {
            font-weight: 500;
            opacity: .8;
            font-variant-numeric: tabular-nums;
        }
        .nmcnative-app-core .nmcnative-track-action-count:empty {
            display: none;
        }
        .nmcnative-app-core .nmcnative-playlist-mark.is-daily {
            background: linear-gradient(145deg, #ff8a65 0%, #fa233b 100%);
            color: #ffffff;
        }
        .nmcnative-app-core .nmcnative-daily-day {
            font-size: 1.05em;
            font-weight: 800;
            letter-spacing: -0.03em;
            font-variant-numeric: tabular-nums;
            line-height: 1;
        }
        .nmcnative-app-core .nmcnative-song-title {
            margin: 0;
            font-size: 1.06rem;
            font-weight: 700;
            letter-spacing: -0.02em;
            color: var(--nmc-ink);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-song-artist {
            margin: 3px 0 0;
            font-size: .8rem;
            font-weight: 400;
            color: var(--nmc-sub);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-song-artist:empty {
            display: none;
        }

        /* Slim Apple Music Scrubber */
        .nmcnative-app-core .nmcnative-seek-row {
            margin: 0 4px 10px;
        }
        .nmcnative-app-core #nmcnativePlayerSeek {
            --nmc-progress: 0%;
            -webkit-appearance: none;
            appearance: none;
            width: 100%;
            height: 4px;
            margin: 6px 0 5px;
            padding: 0;
            border: 0;
            border-radius: 999px;
            background: linear-gradient(
                90deg,
                var(--nmc-seek-fill) 0%,
                var(--nmc-seek-fill) var(--nmc-progress),
                var(--nmc-seek-track) var(--nmc-progress),
                var(--nmc-seek-track) 100%
            );
            cursor: pointer;
            transition: height .15s ease;
        }
        .nmcnative-app-core #nmcnativePlayerSeek:hover:not(:disabled) {
            height: 6px;
            background: linear-gradient(
                90deg,
                var(--nmc-ink) 0%,
                var(--nmc-ink) var(--nmc-progress),
                var(--nmc-seek-track-hover) var(--nmc-progress),
                var(--nmc-seek-track-hover) 100%
            );
        }
        .nmcnative-app-core #nmcnativePlayerSeek:disabled {
            opacity: .5;
            cursor: default;
        }
        .nmcnative-app-core #nmcnativePlayerSeek::-webkit-slider-thumb {
            -webkit-appearance: none;
            appearance: none;
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background: var(--nmc-seek-fill);
            border: 0;
            transition: transform .15s ease, background .15s ease;
        }
        .nmcnative-app-core #nmcnativePlayerSeek:hover:not(:disabled)::-webkit-slider-thumb {
            background: var(--nmc-ink);
            transform: scale(1.45);
        }
        .nmcnative-app-core #nmcnativePlayerSeek::-moz-range-thumb {
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background: var(--nmc-seek-fill);
            border: 0;
        }
        .nmcnative-app-core .nmcnative-time-row {
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        .nmcnative-app-core .nmcnative-player-time {
            font-size: .68rem;
            font-weight: 500;
            color: var(--nmc-muted);
            font-variant-numeric: tabular-nums;
        }

        /* Airy Transport Controls */
        .nmcnative-app-core .nmcnative-transport-bar {
            display: grid;
            grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
            align-items: center;
            gap: 6px;
            padding: 2px 2px 0;
            container-type: inline-size;
        }
        @container (max-width: 340px) {
            .nmcnative-app-core .nmcnative-playlist-pill {
                width: 32px;
                padding: 0;
            }
            .nmcnative-app-core .nmcnative-playlist-pill span {
                display: none;
            }
            .nmcnative-app-core .nmcnative-transport {
                gap: 8px;
            }
        }
        .nmcnative-app-core .nmcnative-transport-aux {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            min-width: 0;
        }
        .nmcnative-app-core .nmcnative-transport-aux.is-left {
            justify-self: start;
        }
        .nmcnative-app-core .nmcnative-transport-aux.is-right {
            justify-self: end;
        }
        .nmcnative-app-core .nmcnative-transport {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 12px;
        }
        .nmcnative-app-core .nmcnative-playlist-pill {
            appearance: none;
            height: 32px;
            min-height: 32px;
            padding: 0 10px;
            border: 1px solid var(--nmc-hairline) !important;
            border-radius: 999px;
            background: var(--nmc-fill) !important;
            color: var(--nmc-ink);
            font-family: inherit;
            font-size: .75rem;
            font-weight: 600;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 5px;
            white-space: nowrap;
            cursor: pointer;
            transition: background .15s ease, color .15s ease, border-color .15s ease, transform .12s ease;
        }
        .nmcnative-app-core .nmcnative-playlist-pill i {
            font-size: .73rem;
        }
        .nmcnative-app-core .nmcnative-playlist-pill:hover {
            background: var(--nmc-fill-hover) !important;
        }
        .nmcnative-app-core .nmcnative-playlist-pill:active {
            transform: scale(0.96);
        }
        .nmcnative-app-core .nmcnative-playlist-pill[aria-expanded="true"] {
            background: var(--nmc-rose-soft) !important;
            border-color: color-mix(in srgb, var(--nmc-rose) 34%, transparent) !important;
            color: var(--nmc-rose);
        }
        .nmcnative-app-core .nmcnative-icon-button {
            appearance: none;
            width: 36px;
            height: 36px;
            min-height: 36px;
            padding: 0;
            border: none !important;
            border-radius: 999px;
            background: transparent !important;
            color: var(--nmc-ink);
            font-size: 1.12rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background .15s ease, transform .12s ease;
        }
        .nmcnative-app-core .nmcnative-icon-button:hover:not(:disabled) {
            background: var(--nmc-fill) !important;
        }
        .nmcnative-app-core .nmcnative-icon-button:active:not(:disabled) {
            transform: scale(0.92);
        }
        .nmcnative-app-core .nmcnative-play-button {
            appearance: none;
            width: 50px;
            height: 50px;
            min-height: 50px;
            padding: 0;
            border: none !important;
            border-radius: 999px;
            background: var(--nmc-ink) !important;
            color: var(--nmc-ink-fg) !important;
            font-size: 1.05rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            box-shadow: 0 8px 20px -4px rgba(0, 0, 0, .24);
            cursor: pointer;
            transition: transform .14s ease, box-shadow .18s ease, opacity .18s ease;
        }
        .nmcnative-app-core .nmcnative-play-button.nmcnative-play-sm {
            width: 42px;
            height: 42px;
            min-height: 42px;
            font-size: .95rem;
        }
        .nmcnative-app-core .nmcnative-play-button .fa-play {
            margin-left: 2px;
        }
        .nmcnative-app-core .nmcnative-play-button:hover:not(:disabled) {
            transform: scale(1.05);
            box-shadow: 0 10px 24px -4px rgba(0, 0, 0, .3);
        }
        .nmcnative-app-core .nmcnative-play-button:active:not(:disabled) {
            transform: scale(0.96);
        }
        .nmcnative-app-core #nmcnativeTogetherToggle[data-paused="true"] .fa-pause,
        .nmcnative-app-core #nmcnativeTogetherToggle:not([data-paused="true"]) .fa-play {
            display: none;
        }
        .nmcnative-app-core .nmcnative-mini-toggle {
            appearance: none;
            width: 26px;
            height: 26px;
            min-height: 26px;
            padding: 0;
            border: none !important;
            border-radius: 8px;
            background: transparent !important;
            color: var(--nmc-muted);
            font-size: .72rem;
            font-weight: 600;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background .15s ease, color .15s ease;
        }
        .nmcnative-app-core .nmcnative-mini-toggle:hover,
        .nmcnative-app-core .nmcnative-mini-toggle[aria-pressed="true"] {
            background: var(--nmc-fill) !important;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-lyric-mode {
            appearance: none;
            position: relative;
            width: 38px;
            height: 30px;
            min-height: 30px;
            padding: 0;
            border: none !important;
            border-radius: 9px;
            background: transparent !important;
            color: var(--nmc-muted);
            font-family: inherit;
            cursor: pointer;
            transition: background .15s ease;
        }
        .nmcnative-app-core .nmcnative-lyric-mode:hover {
            background: var(--nmc-fill) !important;
        }
        .nmcnative-app-core .nmcnative-lyric-mode:active {
            transform: scale(.94);
        }
        .nmcnative-app-core .nmcnative-lm-ci,
        .nmcnative-app-core .nmcnative-lm-yi {
            position: absolute;
            font-size: .72rem;
            font-weight: 700;
            line-height: 1;
            color: var(--nmc-muted);
            opacity: .55;
            transition: color .18s ease, opacity .18s ease;
        }
        .nmcnative-app-core .nmcnative-lm-ci {
            left: 6px;
            top: 5px;
        }
        .nmcnative-app-core .nmcnative-lm-yi {
            right: 6px;
            bottom: 5px;
        }
        .nmcnative-app-core .nmcnative-lm-slash {
            position: absolute;
            left: 50%;
            top: 50%;
            width: 1.2px;
            height: 22px;
            border-radius: 1px;
            background: var(--nmc-muted);
            opacity: .45;
            transform: translate(-50%, -50%) rotate(38deg);
        }
        .nmcnative-app-core .nmcnative-lyric-mode[data-lyrics="on"] .nmcnative-lm-ci,
        .nmcnative-app-core .nmcnative-lyric-mode[data-translation="on"] .nmcnative-lm-yi {
            color: var(--nmc-rose);
            opacity: 1;
        }
        .nmcnative-app-core .nmcnative-mini-toggle.nmcnative-chip-muted {
            opacity: .42;
        }
        .nmcnative-app-core .nmcnative-together-sync-wrap {
            margin-top: 8px;
        }
        .nmcnative-app-core .nmcnative-together-sync-wrap:has(button[hidden]) {
            display: none;
        }

        /* Quick Playlist Drawer (Right Under Transport Controls) */
        .nmcnative-app-core .nmcnative-playlist-drawer {
            margin: 0 0 14px;
            padding: 10px 12px 10px;
            border-radius: 18px;
            background: var(--nmc-subtle);
            border: 1px solid var(--nmc-hairline);
            animation: nmcnative-drawer-in .18s cubic-bezier(.22, 1, .36, 1);
        }
        @keyframes nmcnative-drawer-in {
            from { opacity: 0; transform: translateY(-4px); }
            to { opacity: 1; transform: translateY(0); }
        }
        .nmcnative-app-core .nmcnative-drawer-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin-bottom: 10px;
        }
        .nmcnative-app-core .nmcnative-drawer-actions {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-drawer-icon-btn {
            appearance: none;
            width: 27px;
            height: 27px;
            min-height: 27px;
            padding: 0;
            border: none !important;
            border-radius: 999px;
            background: var(--nmc-fill) !important;
            color: var(--nmc-sub);
            font-size: .72rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background .15s ease, color .15s ease;
        }
        .nmcnative-app-core .nmcnative-drawer-icon-btn:hover:not(:disabled) {
            background: var(--nmc-fill-hover) !important;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-back-link {
            appearance: none;
            min-height: 26px;
            padding: 2px 8px 2px 6px;
            border: none !important;
            border-radius: 8px;
            background: transparent !important;
            color: var(--nmc-ink);
            font-family: inherit;
            font-size: .78rem;
            font-weight: 600;
            display: inline-flex;
            align-items: center;
            gap: 5px;
            min-width: 0;
            cursor: pointer;
            transition: background .15s ease, color .15s ease;
        }
        .nmcnative-app-core .nmcnative-back-link i {
            font-size: .68rem;
            color: var(--nmc-rose);
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-back-link:hover {
            background: var(--nmc-fill) !important;
        }
        .nmcnative-app-core .nmcnative-playlist-vlist {
            max-height: 244px;
            overflow-y: auto;
            display: flex;
            flex-direction: column;
            gap: 3px;
            margin: 0 -4px;
            padding: 0 4px;
        }
        .nmcnative-app-core .nmcnative-playlist-vlist .nmcnative-playlist-choice {
            flex: none;
            width: 100%;
            min-height: 52px;
            padding: 6px 8px;
            border-radius: 12px;
            display: grid;
            grid-template-columns: 40px minmax(0, 1fr) auto;
            align-items: center;
            gap: 10px;
            transition: background .15s ease;
        }
        .nmcnative-app-core .nmcnative-playlist-vlist .nmcnative-playlist-choice:hover {
            background: var(--nmc-fill) !important;
        }
        .nmcnative-app-core .nmcnative-playlist-vlist .nmcnative-playlist-choice.selected {
            background: var(--nmc-rose-soft) !important;
        }
        .nmcnative-app-core .nmcnative-playlist-vlist .nmcnative-playlist-mark {
            width: 40px;
            height: 40px;
            border-radius: 10px;
            font-size: .95rem;
            box-shadow: 0 2px 8px rgba(0, 0, 0, .12);
            transform: none !important;
        }
        .nmcnative-app-core .nmcnative-playlist-vlist .nmcnative-playlist-name {
            font-size: .83rem;
        }
        .nmcnative-app-core .nmcnative-playlist-vlist .nmcnative-playlist-choice.selected .nmcnative-playlist-name {
            color: var(--nmc-rose);
        }
        .nmcnative-app-core .nmcnative-playlist-vlist .nmcnative-playlist-choice.selected .nmcnative-playlist-meta {
            color: var(--nmc-rose);
            opacity: .88;
        }
        .nmcnative-app-core .nmcnative-playlist-peek {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            height: 26px;
            padding: 0 9px;
            border-radius: 999px;
            background: var(--nmc-fill);
            color: var(--nmc-sub);
            font-size: .7rem;
            font-weight: 500;
            white-space: nowrap;
            transition: background .15s ease, color .15s ease;
        }
        .nmcnative-app-core .nmcnative-playlist-peek i {
            font-size: .64rem;
        }
        .nmcnative-app-core .nmcnative-playlist-peek:hover {
            background: var(--nmc-elevated);
            color: var(--nmc-ink);
        }

        /* Editorial Synced Lyrics */
        .nmcnative-app-core .nmcnative-lyrics {
            max-height: 152px;
            overflow-y: auto;
            margin: 0 0 18px;
            padding: 10px 12px;
            border-radius: 16px;
            background: var(--nmc-subtle);
            scroll-behavior: smooth;
        }
        .nmcnative-app-core .nmcnative-lyrics-empty {
            margin: 0;
            padding: 10px 4px;
            text-align: center;
            color: var(--nmc-muted);
            font-size: .78rem;
        }
        .nmcnative-app-core .nmcnative-lyric-line {
            appearance: none;
            display: block;
            width: 100%;
            margin: 0;
            padding: 6px 6px;
            border: none !important;
            border-radius: 8px;
            background: transparent !important;
            text-align: left;
            color: var(--nmc-lyric-dim);
            cursor: pointer;
            transition: color .22s ease;
        }
        .nmcnative-app-core .nmcnative-lyric-line:hover {
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-lyric-line.active {
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-lyric-original {
            display: block;
            font-size: .88rem;
            font-weight: 600;
            line-height: 1.38;
            letter-spacing: -0.01em;
        }
        .nmcnative-app-core .nmcnative-lyric-line.active .nmcnative-lyric-original {
            font-size: .98rem;
            font-weight: 700;
        }
        .nmcnative-app-core .nmcnative-lyric-translation {
            display: block;
            margin-top: 2px;
            font-size: .75rem;
            font-weight: 400;
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-hide-translation .nmcnative-lyric-translation {
            display: none;
        }

        /* Library Bar & Horizontal Square Cover Shelf */
        .nmcnative-app-core .nmcnative-library-bar,
        .nmcnative-app-core .nmcnative-shelf-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            padding-top: 12px;
            margin-bottom: 10px;
            border-top: 0.5px solid var(--nmc-hairline);
        }
        .nmcnative-app-core .nmcnative-plain-block .nmcnative-shelf-head,
        .nmcnative-app-core .nmcnative-shelf-block .nmcnative-shelf-head {
            padding-top: 0;
            border-top: none;
        }
        .nmcnative-app-core .nmcnative-shelf-title {
            margin: 0;
            font-size: .94rem;
            font-weight: 700;
            letter-spacing: -0.015em;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-shelf-caption {
            font-size: .74rem;
            color: var(--nmc-sub);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            max-width: 62%;
        }
        .nmcnative-app-core .nmcnative-shelf-caption[data-selected="true"] {
            color: var(--nmc-rose);
            font-weight: 600;
        }
        .nmcnative-app-core .nmcnative-source-switch {
            display: inline-flex;
            padding: 2px;
            border-radius: 999px;
            background: var(--nmc-fill);
        }
        .nmcnative-app-core .nmcnative-source-button {
            appearance: none;
            min-height: 25px;
            padding: 2px 12px;
            border: none !important;
            border-radius: 999px;
            background: transparent !important;
            color: var(--nmc-sub);
            font-size: .73rem;
            font-weight: 500;
            cursor: pointer;
            transition: background .16s ease, color .16s ease, box-shadow .16s ease;
        }
        .nmcnative-app-core .nmcnative-source-button.active {
            background: var(--nmc-elevated) !important;
            color: var(--nmc-ink);
            font-weight: 600;
            box-shadow: 0 1px 4px rgba(0, 0, 0, .12);
        }
        .nmcnative-app-core [data-nmcnative-player-source-panel] {
            display: none;
        }
        .nmcnative-app-core [data-nmcnative-player-source-panel][data-active="true"] {
            display: block;
        }
        .nmcnative-app-core .nmcnative-playlist-shelf {
            display: flex;
            gap: 12px;
            overflow-x: auto;
            padding: 7px 5px 10px;
            margin: 0 -5px 4px;
            scroll-snap-type: x proximity;
            scrollbar-width: none;
            -ms-overflow-style: none;
        }
        .nmcnative-app-core .nmcnative-playlist-shelf::-webkit-scrollbar {
            display: none;
        }
        .nmcnative-app-core .nmcnative-playlist-choice {
            appearance: none;
            flex: 0 0 92px;
            width: 92px;
            min-height: 0;
            padding: 0;
            border: none !important;
            background: transparent !important;
            box-shadow: none !important;
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            gap: 6px;
            text-align: left;
            cursor: pointer;
            scroll-snap-align: start;
        }
        .nmcnative-app-core .nmcnative-playlist-mark {
            width: 92px;
            height: 92px;
            border-radius: 14px;
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: center;
            background: var(--nmc-placeholder-art);
            color: var(--nmc-placeholder-fg);
            font-size: 1.45rem;
            box-shadow:
                0 6px 16px -6px rgba(0, 0, 0, .18),
                0 1px 3px rgba(0, 0, 0, .08);
            transition: transform .2s ease, box-shadow .2s ease;
        }
        .nmcnative-app-core .nmcnative-playlist-mark.is-liked {
            background: linear-gradient(145deg, #ff758c 0%, #fa233b 100%);
            color: #ffffff;
            font-size: 1.4rem;
        }
        .nmcnative-app-core .nmcnative-playlist-choice:hover .nmcnative-playlist-mark {
            transform: translateY(-2px);
            box-shadow: 0 10px 22px -6px rgba(0, 0, 0, .24);
        }
        .nmcnative-app-core .nmcnative-playlist-choice.selected .nmcnative-playlist-mark {
            transform: translateY(-2px);
            box-shadow:
                0 0 0 2px var(--nmc-ring-gap),
                0 0 0 3.5px var(--nmc-ink),
                0 10px 22px -6px rgba(0, 0, 0, .24);
        }
        .nmcnative-app-core .nmcnative-playlist-body {
            width: 100%;
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 1px;
        }
        .nmcnative-app-core .nmcnative-playlist-name {
            width: 100%;
            font-size: .75rem;
            font-weight: 600;
            color: var(--nmc-ink);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            line-height: 1.3;
        }
        .nmcnative-app-core .nmcnative-playlist-choice.selected .nmcnative-playlist-name {
            font-weight: 700;
        }
        .nmcnative-app-core .nmcnative-playlist-meta {
            font-size: .68rem;
            color: var(--nmc-sub);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        /* Flat Borderless Track List */
        .nmcnative-app-core .nmcnative-tracklist-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            margin: 4px 0 6px;
        }
        .nmcnative-app-core .nmcnative-tracklist-title {
            font-size: .78rem;
            font-weight: 600;
            color: var(--nmc-sub);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-inline-filter {
            flex: 0 1 148px;
        }
        .nmcnative-app-core .nmcnative-inline-filter input {
            height: 28px;
            min-height: 28px;
            padding: 0 10px;
            font-size: .74rem;
            border-radius: 999px;
        }
        .nmcnative-app-core .nmcnative-track-list {
            max-height: 240px;
            overflow-y: auto;
            margin: 0 -6px;
            padding: 0 6px;
            background: transparent;
            border: none;
        }
        .nmcnative-app-core .nmcnative-track-choice {
            appearance: none;
            position: relative;
            width: 100%;
            min-height: 46px;
            padding: 8px 8px;
            border: none !important;
            border-radius: 11px;
            background: transparent !important;
            box-shadow: none !important;
            display: grid;
            grid-template-columns: 24px minmax(0, 1fr) auto;
            align-items: center;
            gap: 10px;
            text-align: left;
            cursor: pointer;
            transition: background .14s ease;
        }
        .nmcnative-app-core .nmcnative-track-choice::after {
            content: "";
            position: absolute;
            left: 42px;
            right: 8px;
            bottom: 0;
            height: 0.5px;
            background: var(--nmc-hairline);
        }
        .nmcnative-app-core .nmcnative-track-choice:last-child::after,
        .nmcnative-app-core .nmcnative-track-choice:hover::after,
        .nmcnative-app-core .nmcnative-track-choice.current::after {
            opacity: 0;
        }
        .nmcnative-app-core .nmcnative-track-choice:hover {
            background: var(--nmc-subtle) !important;
        }
        .nmcnative-app-core .nmcnative-track-choice.current {
            background: var(--nmc-rose-soft) !important;
        }
        .nmcnative-app-core .nmcnative-track-number {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-size: .76rem;
            font-weight: 500;
            color: var(--nmc-muted);
            font-variant-numeric: tabular-nums;
        }
        .nmcnative-app-core .nmcnative-track-play,
        .nmcnative-app-core .nmcnative-eq {
            display: none;
        }
        .nmcnative-app-core .nmcnative-track-choice:hover:not(.current) .nmcnative-track-idx {
            display: none;
        }
        .nmcnative-app-core .nmcnative-track-choice:hover:not(.current) .nmcnative-track-play {
            display: inline-block;
            font-size: .68rem;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-track-choice.current .nmcnative-track-idx,
        .nmcnative-app-core .nmcnative-track-choice.current .nmcnative-track-play {
            display: none;
        }
        .nmcnative-app-core .nmcnative-track-choice.current .nmcnative-eq {
            display: inline-flex;
            align-items: flex-end;
            gap: 2px;
            height: 12px;
        }
        .nmcnative-app-core .nmcnative-eq i {
            display: block;
            width: 2.5px;
            height: 10px;
            border-radius: 2px;
            background: var(--nmc-rose);
            transform-origin: bottom;
            animation: nmcnative-eq-bar .85s ease-in-out infinite alternate;
        }
        .nmcnative-app-core .nmcnative-eq i:nth-child(2) {
            animation-delay: .2s;
            height: 12px;
        }
        .nmcnative-app-core .nmcnative-eq i:nth-child(3) {
            animation-delay: .4s;
            height: 8px;
        }
        @keyframes nmcnative-eq-bar {
            from { transform: scaleY(.32); }
            to { transform: scaleY(1); }
        }
        .nmcnative-app-core .nmcnative-track-body {
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 1px;
        }
        .nmcnative-app-core .nmcnative-track-name {
            font-size: .84rem;
            font-weight: 500;
            color: var(--nmc-ink);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-track-choice.current .nmcnative-track-name {
            color: var(--nmc-rose);
            font-weight: 600;
        }
        .nmcnative-app-core .nmcnative-track-meta {
            font-size: .72rem;
            color: var(--nmc-sub);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-track-state {
            font-size: .72rem;
            color: var(--nmc-muted);
            font-variant-numeric: tabular-nums;
            padding-left: 4px;
        }
        .nmcnative-app-core .nmcnative-track-choice.current .nmcnative-track-state {
            color: var(--nmc-rose);
            font-weight: 500;
        }
        .nmcnative-app-core .nmcnative-list-empty {
            margin: 0;
            padding: 18px 8px;
            width: 100%;
            text-align: center;
            font-size: .78rem;
            color: var(--nmc-muted);
        }

        /* iOS Pill Search Bar */
        .nmcnative-app-core .nmcnative-search-bar {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 4px 5px 4px 12px;
            margin-bottom: 10px;
            border-radius: 999px;
            background: var(--nmc-fill);
        }
        .nmcnative-app-core .nmcnative-search-icon {
            font-size: .78rem;
            color: var(--nmc-sub);
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-search-bar input {
            flex: 1;
            min-width: 0;
            height: 28px;
            min-height: 28px;
            padding: 0;
            border: none !important;
            background: transparent !important;
            box-shadow: none !important;
            font-size: .82rem;
        }
        .nmcnative-app-core .nmcnative-search-submit {
            min-height: 28px !important;
            padding: 0 13px !important;
            border-radius: 999px !important;
            background: var(--nmc-ink) !important;
            color: var(--nmc-ink-fg) !important;
            font-size: .74rem !important;
            font-weight: 600 !important;
        }

        /* Tab 2: "For You" Editorial Curated View */
        .nmcnative-app-core .nmcnative-editorial-hero {
            padding: 6px 0 16px;
        }
        .nmcnative-app-core .nmcnative-eyebrow {
            margin: 0 0 4px;
            font-size: .65rem;
            font-weight: 700;
            letter-spacing: 0.09em;
            color: var(--nmc-rose);
        }
        .nmcnative-app-core .nmcnative-editorial-title {
            margin: 0;
            font-size: 1.18rem;
            font-weight: 700;
            letter-spacing: -0.025em;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-editorial-sub {
            margin: 5px 0 14px;
            font-size: .8rem;
            line-height: 1.48;
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-hairline {
            height: 0.5px;
            background: var(--nmc-hairline);
            margin: 14px 0;
        }
        .nmcnative-app-core .nmcnative-shelf-block,
        .nmcnative-app-core .nmcnative-plain-block {
            padding: 2px 0;
        }

        /* Tab 3: Listen Together & DMs */
        .nmcnative-app-core .nmcnative-module-disabled {
            margin: 0 0 14px;
            padding: 12px 14px;
            border-radius: 14px;
            background: rgba(255, 59, 48, .11);
            border: 1px solid rgba(255, 59, 48, .2);
            color: var(--nmc-err-text);
            font-size: .76rem;
            line-height: 1.5;
            display: flex;
            align-items: flex-start;
            gap: 10px;
        }
        .nmcnative-app-core .nmcnative-module-disabled[hidden] {
            display: none !important;
        }
        .nmcnative-app-core .nmcnative-module-disabled[data-level="warning"] {
            background: rgba(255, 149, 0, .12);
            border-color: rgba(255, 149, 0, .24);
            color: var(--nmc-warn-text);
        }
        .nmcnative-app-core .nmcnative-module-disabled[data-level="info"] {
            background: var(--nmc-fill);
            border-color: var(--nmc-hairline);
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-diag-icon {
            width: 26px;
            height: 26px;
            border-radius: 50%;
            background: rgba(255, 59, 48, .15);
            color: var(--nmc-err-text);
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-size: .76rem;
            flex-shrink: 0;
            margin-top: 1px;
        }
        .nmcnative-app-core .nmcnative-module-disabled[data-level="warning"] .nmcnative-diag-icon {
            background: rgba(255, 149, 0, .16);
            color: var(--nmc-warn-text);
        }
        .nmcnative-app-core .nmcnative-module-disabled[data-level="info"] .nmcnative-diag-icon {
            background: var(--nmc-subtle);
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-diag-body {
            min-width: 0;
            flex: 1;
        }
        .nmcnative-app-core .nmcnative-diag-title {
            display: block;
            font-size: .82rem;
            font-weight: 700;
            line-height: 1.35;
            margin-bottom: 3px;
        }
        .nmcnative-app-core .nmcnative-diag-detail {
            margin: 0;
            font-size: .75rem;
            line-height: 1.5;
            opacity: .95;
            word-break: break-word;
        }
        .nmcnative-app-core .nmcnative-diag-actions {
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            margin-top: 9px;
        }
        .nmcnative-app-core .nmcnative-diag-btn {
            appearance: none;
            height: 26px;
            padding: 0 11px;
            border-radius: 999px;
            border: 0 !important;
            background: var(--nmc-ink) !important;
            color: var(--nmc-ink-fg) !important;
            font-size: .72rem;
            font-weight: 600;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 5px;
        }
        .nmcnative-app-core #nmcnativeTogetherSection[data-blocked="true"] .nmcnative-room-stage,
        .nmcnative-app-core #nmcnativeTogetherSection[data-blocked="true"] .nmcnative-sheet-group {
            opacity: .42;
            pointer-events: none;
            user-select: none;
        }
        .nmcnative-app-core .nmcnative-room-stage {
            padding: 4px 0 14px;
        }
        .nmcnative-app-core .nmcnative-room-head {
            display: flex;
            align-items: center;
            gap: 14px;
            margin-bottom: 14px;
        }
        .nmcnative-app-core .nmcnative-room-cover {
            width: 62px;
            height: 62px;
            flex-shrink: 0;
            border-radius: 15px;
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: center;
            background: var(--nmc-placeholder-art);
            color: var(--nmc-sub);
            font-size: 1.3rem;
            box-shadow: 0 8px 20px -6px rgba(0, 0, 0, .2);
        }
        .nmcnative-app-core .nmcnative-room-copy {
            min-width: 0;
            flex: 1;
        }
        .nmcnative-app-core .nmcnative-room-title {
            margin: 0;
            font-size: .95rem;
            font-weight: 700;
            color: var(--nmc-ink);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-room-sub {
            margin: 2px 0 0;
            font-size: .77rem;
            color: var(--nmc-sub);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-room-meta {
            margin: 3px 0 0;
            font-size: .69rem;
            color: var(--nmc-muted);
        }
        .nmcnative-app-core .nmcnative-room-transport {
            margin-bottom: 14px;
        }
        .nmcnative-app-core .nmcnative-pill-row {
            display: flex;
            flex-wrap: wrap;
            gap: 7px;
        }
        .nmcnative-app-core .nmcnative-pill-row > button {
            flex: 1 1 auto;
        }
        .nmcnative-app-core .nmcnative-chat-toolbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin-bottom: 8px;
        }
        .nmcnative-app-core .nmcnative-contact-list {
            display: flex;
            flex-direction: column;
            gap: 4px;
            max-height: 148px;
            overflow-y: auto;
            margin-bottom: 10px;
        }
        .nmcnative-app-core .nmcnative-contact-choice {
            appearance: none;
            width: 100%;
            padding: 8px 10px;
            border: none !important;
            border-radius: 12px;
            background: transparent !important;
            display: grid;
            grid-template-columns: 32px minmax(0, 1fr) auto;
            align-items: center;
            gap: 10px;
            text-align: left;
            cursor: pointer;
            transition: background .14s ease;
        }
        .nmcnative-app-core .nmcnative-contact-choice:hover {
            background: var(--nmc-subtle) !important;
        }
        .nmcnative-app-core .nmcnative-contact-choice.selected {
            background: var(--nmc-fill) !important;
        }
        .nmcnative-app-core .nmcnative-contact-avatar {
            width: 32px;
            height: 32px;
            border-radius: 999px;
            background: var(--nmc-avatar-bg);
            color: var(--nmc-ink);
            font-size: .78rem;
            font-weight: 600;
            display: inline-flex;
            align-items: center;
            justify-content: center;
        }
        .nmcnative-app-core .nmcnative-contact-choice.selected .nmcnative-contact-avatar {
            background: var(--nmc-ink);
            color: var(--nmc-ink-fg);
        }
        .nmcnative-app-core .nmcnative-contact-body {
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 1px;
        }
        .nmcnative-app-core .nmcnative-contact-name {
            font-size: .81rem;
            font-weight: 600;
            color: var(--nmc-ink);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-contact-preview {
            font-size: .72rem;
            color: var(--nmc-sub);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-contact-meta {
            font-size: .68rem;
            color: var(--nmc-muted);
        }
        .nmcnative-app-core .nmcnative-chat-history {
            display: flex;
            flex-direction: column;
            gap: 7px;
            max-height: 196px;
            overflow-y: auto;
            padding: 10px;
            margin-bottom: 10px;
            border-radius: 14px;
            background: var(--nmc-subtle);
        }
        .nmcnative-app-core .nmcnative-chat-bubble {
            max-width: 85%;
            padding: 8px 11px;
            border-radius: 15px;
            background: var(--nmc-elevated);
            color: var(--nmc-ink);
            align-self: flex-start;
            box-shadow: 0 1px 3px rgba(0, 0, 0, .08);
            font-size: .79rem;
            line-height: 1.45;
        }
        .nmcnative-app-core .nmcnative-chat-contact {
            align-self: flex-end;
            background: var(--nmc-ink);
            color: var(--nmc-ink-fg);
            box-shadow: none;
        }
        .nmcnative-app-core .nmcnative-chat-meta {
            display: block;
            margin-bottom: 2px;
            font-size: .65rem;
            opacity: .58;
        }
        .nmcnative-app-core .nmcnative-chat-text {
            display: block;
            word-break: break-word;
        }
        .nmcnative-app-core .nmcnative-message-log {
            display: flex;
            flex-direction: column;
            gap: 5px;
            margin-top: 8px;
        }
        .nmcnative-app-core .nmcnative-message-log:empty {
            display: none;
        }
        .nmcnative-app-core .nmcnative-sent-message {
            padding: 7px 10px;
            border-radius: 10px;
            background: var(--nmc-subtle);
            font-size: .75rem;
            color: var(--nmc-sub);
        }

        /* Borderless Hairline Disclosure Sheets */
        .nmcnative-app-core .nmcnative-sheet-group {
            margin-top: 14px;
            border-top: 0.5px solid var(--nmc-hairline);
        }
        .nmcnative-app-core details.nmcnative-sheet {
            border-bottom: 0.5px solid var(--nmc-hairline);
            background: transparent;
        }
        .nmcnative-app-core details.nmcnative-sheet > summary {
            list-style: none;
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 12px 2px;
            font-size: .83rem;
            font-weight: 600;
            color: var(--nmc-ink);
            cursor: pointer;
            user-select: none;
        }
        .nmcnative-app-core details.nmcnative-sheet > summary::-webkit-details-marker {
            display: none;
        }
        .nmcnative-app-core details.nmcnative-sheet > summary::after {
            content: "";
            width: 6px;
            height: 6px;
            border-right: 1.5px solid var(--nmc-muted);
            border-bottom: 1.5px solid var(--nmc-muted);
            transform: rotate(-45deg);
            transition: transform .18s ease;
            margin-right: 4px;
        }
        .nmcnative-app-core details.nmcnative-sheet[open] > summary::after {
            transform: rotate(45deg);
        }
        .nmcnative-app-core .nmcnative-sheet-body {
            padding: 2px 0 14px;
            display: flex;
            flex-direction: column;
            gap: 10px;
        }
        .nmcnative-app-core .nmcnative-sub-divider {
            height: 0.5px;
            background: var(--nmc-hairline);
            margin: 4px 0;
        }

        /* Comments */
        .nmcnative-app-core .nmcnative-comments {
            display: flex;
            flex-direction: column;
            gap: 8px;
            max-height: 190px;
            overflow-y: auto;
        }
        .nmcnative-app-core .nmcnative-comment {
            padding: 9px 11px;
            border-radius: 12px;
            background: var(--nmc-subtle);
        }
        .nmcnative-app-core .nmcnative-comment-meta {
            font-size: .69rem;
            font-weight: 600;
            color: var(--nmc-sub);
            margin-bottom: 3px;
        }
        .nmcnative-app-core .nmcnative-comment p,
        .nmcnative-app-core .nmcnative-comment-empty {
            margin: 0;
            font-size: .78rem;
            line-height: 1.45;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-comment-empty {
            color: var(--nmc-muted);
            padding: 6px 2px;
        }

        /* Controls, Pills, Inputs & Toggles */
        .nmcnative-app-core button {
            appearance: none;
            outline: none;
            min-height: 34px;
            padding: 0 15px;
            border: none;
            border-radius: 999px;
            background: var(--nmc-fill);
            color: var(--nmc-ink);
            font-family: inherit;
            font-size: .79rem;
            font-weight: 600;
            cursor: pointer;
            transition: background .15s ease, color .15s ease, opacity .15s ease, transform .1s ease;
        }
        .nmcnative-app-core button:hover:not(:disabled) {
            background: var(--nmc-fill-hover);
        }
        .nmcnative-app-core button:focus-visible {
            box-shadow: 0 0 0 2px var(--nmc-focus-border);
        }
        .nmcnative-app-core button:active:not(:disabled) {
            transform: scale(0.98);
        }
        .nmcnative-app-core button:disabled {
            opacity: .42;
            cursor: not-allowed;
        }
        .nmcnative-app-core .nmcnative-btn-ink {
            background: var(--nmc-ink);
            color: var(--nmc-ink-fg);
            box-shadow: 0 4px 12px rgba(0, 0, 0, .14);
        }
        .nmcnative-app-core .nmcnative-btn-ink:hover:not(:disabled) {
            background: var(--nmc-ink-hover);
        }
        .nmcnative-app-core .nmcnative-btn-mini {
            min-height: 26px;
            padding: 0 11px;
            font-size: .72rem;
        }
        .nmcnative-app-core .nmcnative-pill-ghost {
            min-height: 27px;
            padding: 0 12px;
            font-size: .72rem;
            background: var(--nmc-subtle);
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-link-btn {
            min-height: 24px;
            padding: 0 8px;
            background: transparent;
            color: var(--nmc-sub);
            font-size: .74rem;
            font-weight: 500;
        }
        .nmcnative-app-core .nmcnative-link-btn:hover:not(:disabled) {
            background: var(--nmc-fill);
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-text-danger {
            color: var(--nmc-danger);
        }
        .nmcnative-app-core .nmcnative-text-danger:hover:not(:disabled) {
            background: rgba(255, 59, 48, .12);
        }
        .nmcnative-app-core .nmcnative-wide-button {
            width: 100%;
            display: inline-flex;
            align-items: center;
            justify-content: center;
        }
        .nmcnative-app-core .nmcnative-actions {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
        }
        .nmcnative-app-core .nmcnative-actions > button {
            flex: 1 1 0;
        }
        .nmcnative-app-core .nmcnative-actions-3 {
            display: grid;
            grid-template-columns: repeat(3, minmax(0, 1fr));
        }
        .nmcnative-app-core .nmcnative-grid {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px;
        }
        .nmcnative-app-core .nmcnative-field {
            display: flex;
            flex-direction: column;
            gap: 4px;
            margin-bottom: 6px;
        }
        .nmcnative-app-core .nmcnative-field-wide {
            grid-column: 1 / -1;
        }
        .nmcnative-app-core label {
            font-size: .73rem;
            font-weight: 500;
            color: var(--nmc-sub);
        }
        .nmcnative-app-core input[type="text"],
        .nmcnative-app-core input[type="url"],
        .nmcnative-app-core input[type="password"],
        .nmcnative-app-core input[type="number"],
        .nmcnative-app-core input[type="search"],
        .nmcnative-app-core select,
        .nmcnative-app-core textarea {
            width: 100%;
            min-height: 35px;
            padding: 6px 11px;
            border: 1px solid transparent;
            border-radius: 11px;
            background: var(--nmc-fill);
            color: var(--nmc-ink);
            font-family: inherit;
            font-size: .8rem;
            outline: none;
            transition: background .15s ease, border-color .15s ease, box-shadow .15s ease;
        }
        .nmcnative-floating-window[data-nmc-theme="dark"] .nmcnative-app-core select option,
        .nmcnative-floating-window[data-nmc-theme="dark"] .nmcnative-app-core select optgroup {
            background: #242428;
            color: #f5f5f7;
        }
        .nmcnative-app-core input:focus,
        .nmcnative-app-core select:focus,
        .nmcnative-app-core textarea:focus {
            background: var(--nmc-focus-bg);
            border-color: var(--nmc-focus-border);
            box-shadow: 0 0 0 3px var(--nmc-focus-ring);
        }
        .nmcnative-app-core .nmcnative-prompt-text {
            min-height: 150px;
            padding: 10px 12px;
            line-height: 1.52;
            font-size: .78rem;
            resize: vertical;
        }
        .nmcnative-app-core .nmcnative-compact-search {
            margin-bottom: 8px;
        }
        .nmcnative-app-core .nmcnative-toggle-list {
            display: flex;
            flex-direction: column;
            gap: 2px;
        }
        .nmcnative-app-core .nmcnative-toggle {
            display: flex;
            align-items: center;
            gap: 9px;
            padding: 5px 2px;
            font-size: .8rem;
            font-weight: 400;
            color: var(--nmc-ink);
            cursor: pointer;
        }
        .nmcnative-app-core .nmcnative-toggle input[type="checkbox"] {
            width: 16px;
            height: 16px;
            min-height: 16px;
            margin: 0;
            accent-color: var(--nmc-ink);
            cursor: pointer;
        }
        .nmcnative-app-core .nmcnative-check-pills {
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
        }
        .nmcnative-app-core .nmcnative-check-pill {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 4px 10px;
            border-radius: 999px;
            background: var(--nmc-fill);
            color: var(--nmc-ink);
            font-size: .74rem;
            cursor: pointer;
        }
        .nmcnative-app-core .nmcnative-check-pill input {
            width: 13px;
            height: 13px;
            min-height: 13px;
            margin: 0;
            accent-color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-note,
        .nmcnative-app-core .nmcnative-status-line {
            margin: 4px 0 0;
            font-size: .74rem;
            line-height: 1.45;
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-status-line:empty,
        .nmcnative-app-core .nmcnative-note:empty {
            display: none;
        }
        .nmcnative-app-core .nmcnative-invite {
            color: var(--nmc-ink);
            text-decoration: underline;
            text-underline-offset: 2px;
            word-break: break-all;
        }
        .nmcnative-app-core .nmcnative-meta-kv {
            display: flex;
            flex-direction: column;
            gap: 4px;
            padding: 8px 10px;
            border-radius: 11px;
            background: var(--nmc-subtle);
            font-size: .74rem;
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-meta-kv strong {
            color: var(--nmc-ink);
            font-weight: 600;
        }
        .nmcnative-app-core .nmcnative-connection[data-kind="success"] {
            color: var(--nmc-ok-text);
        }
        .nmcnative-app-core .nmcnative-connection[data-kind="warning"] {
            color: var(--nmc-warn-text);
        }
        .nmcnative-app-core .nmcnative-connection[data-kind="error"] {
            color: var(--nmc-danger);
        }
        .nmcnative-busy .nmcnative-app-core {
            opacity: .92;
        }

        /* ==========================================================================
           6. Floating Desktop Lyrics & Customizer — Colors, Fonts & Frosted/Pure Modes
           ========================================================================== */
        .nmcnative-app-core .nmcnative-fl-customizer {
            display: flex;
            flex-direction: column;
            gap: 12px;
        }
        .nmcnative-app-core .nmcnative-fl-head-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
        }
        .nmcnative-app-core .nmcnative-fl-head-actions {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-fl-preview-stage {
            position: relative;
            padding: 14px 12px;
            border-radius: 16px;
            background:
                radial-gradient(80% 120% at 15% 15%, rgba(250, 35, 59, .14) 0%, transparent 65%),
                radial-gradient(80% 120% at 85% 85%, rgba(88, 130, 225, .18) 0%, transparent 68%),
                linear-gradient(135deg, rgba(118, 126, 148, .22) 0%, rgba(78, 86, 108, .28) 100%);
            border: 1px solid var(--nmc-hairline);
            overflow: hidden;
        }
        .nmcnative-floating-window[data-nmc-theme="dark"] .nmcnative-app-core .nmcnative-fl-preview-stage {
            background:
                radial-gradient(80% 120% at 15% 15%, rgba(255, 55, 95, .16) 0%, transparent 65%),
                radial-gradient(80% 120% at 85% 85%, rgba(70, 130, 240, .18) 0%, transparent 68%),
                linear-gradient(135deg, rgba(34, 38, 52, .85) 0%, rgba(20, 22, 30, .92) 100%);
        }
        .nmcnative-app-core .nmcnative-fl-preview-card {
            width: 100%;
            padding: 10px 14px 11px;
            border-radius: 16px;
            border: 1px solid var(--nmc-fl-border, rgba(15, 23, 42, .08));
            background: var(--nmc-fl-bg, rgba(255, 255, 255, .88));
            backdrop-filter: var(--nmc-fl-blur, blur(26px) saturate(180%));
            -webkit-backdrop-filter: var(--nmc-fl-blur, blur(26px) saturate(180%));
            box-shadow: var(--nmc-fl-shadow, 0 12px 28px -8px rgba(15, 23, 42, .18));
            color: var(--nmc-fl-color, #1d1d1f);
            font-family: var(--nmc-fl-font, inherit);
            text-align: var(--nmc-fl-align, center);
            transition: background .18s ease, border-color .18s ease, color .18s ease, box-shadow .18s ease;
        }
        .nmcnative-app-core .nmcnative-fl-preview-card .nmcnative-float-line,
        .nmcnative-floating-lyrics .nmcnative-float-line {
            margin: 0;
            font-family: var(--nmc-fl-font, inherit);
            font-size: var(--nmc-fl-size, 16px);
            font-weight: var(--nmc-fl-weight, 700);
            color: var(--nmc-fl-color, inherit);
            line-height: 1.38;
            text-shadow: var(--nmc-fl-text-shadow, none);
            -webkit-text-stroke: var(--nmc-fl-stroke, 0px transparent);
            paint-order: stroke fill;
            word-break: break-word;
        }
        .nmcnative-app-core .nmcnative-fl-preview-card .nmcnative-float-translation,
        .nmcnative-floating-lyrics .nmcnative-float-translation {
            margin: 3px 0 0;
            font-family: var(--nmc-fl-font, inherit);
            font-size: var(--nmc-fl-sub-size, 12.5px);
            font-weight: 500;
            color: var(--nmc-fl-sub, #86868b);
            line-height: 1.34;
            text-shadow: var(--nmc-fl-sub-shadow, none);
            -webkit-text-stroke: var(--nmc-fl-sub-stroke, 0px transparent);
            paint-order: stroke fill;
            word-break: break-word;
        }
        .nmcnative-app-core .nmcnative-fl-preview-card .nmcnative-float-translation:empty,
        .nmcnative-floating-lyrics .nmcnative-float-translation:empty {
            display: none;
        }
        .nmcnative-app-core .nmcnative-fl-preview-card[data-single-line="true"],
        .nmcnative-floating-lyrics[data-single-line="true"] {
            width: fit-content;
            max-width: min(var(--nmc-fl-width, 360px), calc(100vw - 28px));
            min-width: 112px;
            min-height: 34px;
            padding: 6px 16px;
            border-radius: 999px;
        }
        .nmcnative-app-core .nmcnative-fl-preview-card[data-single-line="true"] {
            margin-left: auto;
            margin-right: auto;
        }
        .nmcnative-app-core .nmcnative-fl-preview-card[data-single-line="true"] .nmcnative-float-line,
        .nmcnative-floating-lyrics[data-single-line="true"] .nmcnative-float-line {
            margin: 0;
            font-size: calc(var(--nmc-fl-size, 17px) * 0.84);
            line-height: 1.35;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .nmcnative-app-core .nmcnative-fl-preview-card[data-single-line="true"] .nmcnative-float-translation,
        .nmcnative-floating-lyrics[data-single-line="true"] .nmcnative-float-translation {
            display: none !important;
        }
        .nmcnative-app-core .nmcnative-fl-block {
            display: flex;
            flex-direction: column;
            gap: 8px;
        }
        .nmcnative-app-core .nmcnative-fl-label {
            font-size: .73rem;
            font-weight: 600;
            color: var(--nmc-sub);
            letter-spacing: .01em;
        }
        .nmcnative-app-core .nmcnative-fl-presets {
            display: grid;
            grid-template-columns: repeat(3, minmax(0, 1fr));
            gap: 6px;
        }
        .nmcnative-app-core .nmcnative-fl-preset-chip {
            appearance: none;
            min-height: 32px;
            padding: 5px 8px;
            border-radius: 10px;
            border: 1px solid transparent;
            background: var(--nmc-fill);
            color: var(--nmc-ink);
            font-family: inherit;
            font-size: .74rem;
            font-weight: 500;
            display: inline-flex;
            align-items: center;
            justify-content: flex-start;
            gap: 6px;
            cursor: pointer;
            transition: background .15s ease, border-color .15s ease, transform .12s ease;
        }
        .nmcnative-app-core .nmcnative-fl-preset-chip:hover {
            background: var(--nmc-fill-hover);
        }
        .nmcnative-app-core .nmcnative-fl-preset-chip.active {
            border-color: var(--nmc-rose);
            background: var(--nmc-rose-soft);
            color: var(--nmc-rose);
            font-weight: 600;
        }
        .nmcnative-app-core .nmcnative-fl-preset-dot {
            width: 12px;
            height: 12px;
            border-radius: 50%;
            border: 1px solid rgba(128, 128, 138, .35);
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-fl-preset-chip-text {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-fl-row-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
        }
        .nmcnative-app-core .nmcnative-fl-head-links {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-fl-mini-link {
            min-height: 24px !important;
            padding: 0 7px !important;
            font-size: .71rem !important;
        }
        .nmcnative-app-core .nmcnative-fl-save-pill {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            background: var(--nmc-rose-soft) !important;
            color: var(--nmc-rose) !important;
            font-weight: 600 !important;
        }
        .nmcnative-app-core .nmcnative-fl-save-pill:hover:not(:disabled) {
            background: var(--nmc-rose) !important;
            color: #ffffff !important;
        }
        .nmcnative-app-core .nmcnative-fl-name-editor {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 6px 8px;
            border-radius: 12px;
            background: var(--nmc-subtle);
            border: 1px solid var(--nmc-hairline-strong);
        }
        .nmcnative-app-core .nmcnative-fl-name-editor[hidden],
        .nmcnative-app-core .nmcnative-fl-user-actions[hidden],
        .nmcnative-app-core .nmcnative-fl-presets[hidden],
        .nmcnative-app-core .nmcnative-fl-user-empty[hidden] {
            display: none !important;
        }
        .nmcnative-app-core .nmcnative-fl-name-editor input[type="text"] {
            flex: 1;
            min-width: 0;
            min-height: 28px;
            height: 28px;
            padding: 3px 9px;
            border-radius: 8px;
            font-size: .75rem;
        }
        .nmcnative-app-core .nmcnative-fl-user-empty {
            margin: 0;
            padding: 8px 10px;
            border-radius: 10px;
            background: var(--nmc-subtle);
            color: var(--nmc-muted);
            font-size: .72rem;
            line-height: 1.45;
        }
        .nmcnative-app-core .nmcnative-fl-user-actions {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding: 6px 9px;
            border-radius: 11px;
            background: var(--nmc-subtle);
        }
        .nmcnative-app-core .nmcnative-fl-user-state {
            font-size: .71rem;
            color: var(--nmc-sub);
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .nmcnative-app-core .nmcnative-fl-user-state[data-modified="true"] {
            color: var(--nmc-rose);
            font-weight: 600;
        }
        .nmcnative-app-core .nmcnative-fl-user-btns {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            margin-left: auto;
        }
        .nmcnative-app-core #nmcnativeFlUserDelete[data-confirming="true"],
        .nmcnative-app-core #nmcnativeUiUserDelete[data-confirming="true"] {
            background: rgba(255, 59, 48, .16) !important;
            color: var(--nmc-danger) !important;
            font-weight: 700;
        }
        .nmcnative-app-core .nmcnative-ui-wallpaper-row {
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .nmcnative-app-core .nmcnative-ui-wallpaper-row input[type="text"] {
            flex: 1;
            min-width: 0;
        }
        .nmcnative-app-core .nmcnative-ui-css-area {
            min-height: 84px;
            padding: 8px 10px;
            font-family: "SF Mono", Consolas, monospace;
            font-size: .73rem;
            line-height: 1.48;
            resize: vertical;
        }

        /* Segmented Settings Sub-tabs & iOS Grouped Appearance Studio */
        .nmcnative-app-core .nmcnative-settings-seg {
            display: grid;
            grid-template-columns: repeat(5, minmax(0, 1fr));
            gap: 2px;
            padding: 3px;
            margin-bottom: 14px;
            border-radius: 11px;
            background: var(--nmc-fill);
        }
        .nmcnative-app-core .nmcnative-settings-seg button {
            min-height: 29px;
            padding: 0 2px;
            border-radius: 8px;
            background: transparent;
            color: var(--nmc-sub);
            font-size: .72rem;
            font-weight: 500;
            white-space: nowrap;
            box-shadow: none;
            transition: background .16s cubic-bezier(.23, 1, .32, 1), color .16s ease;
        }
        .nmcnative-app-core .nmcnative-settings-seg button.active {
            background: var(--nmc-elevated);
            color: var(--nmc-ink);
            font-weight: 600;
            box-shadow: 0 1px 4px rgba(0, 0, 0, .09);
        }
        .nmcnative-app-core .nmcnative-settings-pane {
            display: none;
        }
        .nmcnative-app-core .nmcnative-settings-pane[data-active="true"] {
            display: flex;
            flex-direction: column;
            gap: 14px;
            animation: nmcnative-fade .16s cubic-bezier(.23, 1, .32, 1);
        }

        /* Visual Mini-Window Theme Gallery */
        .nmcnative-app-core .nmcnative-theme-gallery {
            display: grid;
            grid-template-columns: repeat(3, minmax(0, 1fr));
            gap: 8px;
        }
        .nmcnative-app-core .nmcnative-theme-card {
            appearance: none;
            padding: 6px;
            min-height: 0;
            border-radius: 13px;
            border: 1.5px solid transparent;
            background: var(--nmc-subtle);
            display: flex;
            flex-direction: column;
            align-items: stretch;
            gap: 6px;
            cursor: pointer;
            transition: border-color .16s ease, background .16s ease, transform .14s cubic-bezier(.23, 1, .32, 1);
        }
        .nmcnative-app-core .nmcnative-theme-card:hover {
            background: var(--nmc-fill);
        }
        .nmcnative-app-core .nmcnative-theme-card.active {
            border-color: var(--nmc-rose);
            background: var(--nmc-rose-soft);
        }
        .nmcnative-app-core .nmcnative-theme-mini {
            height: 40px;
            padding: 7px 8px;
            border-radius: 9px;
            border: 1px solid rgba(15, 23, 42, .08);
            display: flex;
            align-items: center;
            gap: 7px;
            width: 100%;
        }
        .nmcnative-app-core .nmcnative-theme-mini-cover {
            width: 22px;
            height: 22px;
            border-radius: 6px;
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-theme-mini-lines {
            flex: 1;
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .nmcnative-app-core .nmcnative-theme-mini-lines i {
            display: block;
            height: 3.5px;
            border-radius: 99px;
            width: 82%;
        }
        .nmcnative-app-core .nmcnative-theme-mini-lines i:last-child {
            width: 52%;
            opacity: .75;
        }
        .nmcnative-app-core .nmcnative-theme-mini-dot {
            width: 11px;
            height: 11px;
            border-radius: 50%;
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-theme-card-name {
            font-size: .71rem;
            font-weight: 500;
            color: var(--nmc-ink);
            text-align: center;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            width: 100%;
        }
        .nmcnative-app-core .nmcnative-theme-card.active .nmcnative-theme-card-name {
            color: var(--nmc-rose);
            font-weight: 600;
        }

        /* iOS Grouped List Rows */
        .nmcnative-app-core .nmcnative-ios-group {
            border-radius: 14px;
            background: var(--nmc-subtle);
            overflow: hidden;
            display: flex;
            flex-direction: column;
        }
        .nmcnative-app-core .nmcnative-ios-row {
            min-height: 41px;
            padding: 6px 12px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            position: relative;
        }
        .nmcnative-app-core .nmcnative-ios-row[hidden] {
            display: none !important;
        }
        .nmcnative-app-core .nmcnative-ios-row + .nmcnative-ios-row::before {
            content: "";
            position: absolute;
            top: 0;
            left: 12px;
            right: 12px;
            height: 0.5px;
            background: var(--nmc-hairline);
        }
        .nmcnative-app-core .nmcnative-ios-label {
            font-size: .79rem;
            font-weight: 500;
            color: var(--nmc-ink);
            flex-shrink: 0;
        }
        .nmcnative-app-core .nmcnative-ios-tail {
            display: inline-flex;
            align-items: center;
            justify-content: flex-end;
            gap: 8px;
            min-width: 0;
            flex: 1;
        }
        .nmcnative-app-core .nmcnative-ios-tail .nmcnative-fl-hex {
            width: 72px;
            min-height: 24px;
            height: 24px;
            padding: 0 4px;
            border: 0 !important;
            border-radius: 6px;
            background: transparent !important;
            box-shadow: none !important;
            color: var(--nmc-sub);
            font-family: "SF Mono", Consolas, monospace;
            font-size: .72rem;
            text-transform: uppercase;
            text-align: right;
        }
        .nmcnative-app-core .nmcnative-ios-tail .nmcnative-fl-hex:focus {
            background: var(--nmc-fill) !important;
            color: var(--nmc-ink);
        }
        .nmcnative-app-core .nmcnative-ios-dot-picker {
            -webkit-appearance: none;
            appearance: none;
            width: 22px;
            height: 22px;
            min-height: 22px;
            padding: 0;
            border: 1.5px solid var(--nmc-hairline-strong);
            border-radius: 50%;
            background: transparent;
            cursor: pointer;
            flex-shrink: 0;
            overflow: hidden;
        }
        .nmcnative-app-core .nmcnative-ios-dot-picker::-webkit-color-swatch-wrapper {
            padding: 0;
        }
        .nmcnative-app-core .nmcnative-ios-dot-picker::-webkit-color-swatch {
            border: none;
            border-radius: 50%;
        }
        .nmcnative-app-core .nmcnative-ios-dot-picker::-moz-color-swatch {
            border: none;
            border-radius: 50%;
        }
        .nmcnative-app-core .nmcnative-ios-tail .nmcnative-fl-range {
            width: min(132px, 100%);
            margin: 0;
        }
        .nmcnative-app-core .nmcnative-ios-tail .nmcnative-fl-val {
            min-width: 36px;
            text-align: right;
        }
        .nmcnative-app-core .nmcnative-ios-select {
            width: auto !important;
            max-width: 170px;
            min-height: 28px !important;
            padding: 3px 8px !important;
            border-radius: 8px !important;
            background: var(--nmc-fill) !important;
            font-size: .76rem !important;
        }
        .nmcnative-app-core .nmcnative-ios-inline-input {
            min-height: 28px !important;
            height: 28px;
            padding: 3px 9px !important;
            border-radius: 8px !important;
            font-size: .76rem !important;
        }
        .nmcnative-app-core .nmcnative-fl-color-grid {
            display: grid;
            grid-template-columns: repeat(3, minmax(0, 1fr));
            gap: 7px;
        }
        .nmcnative-app-core .nmcnative-fl-color-cell {
            display: flex;
            flex-direction: column;
            gap: 5px;
            padding: 7px 8px;
            border-radius: 12px;
            background: var(--nmc-subtle);
        }
        .nmcnative-app-core .nmcnative-fl-color-name {
            font-size: .7rem;
            font-weight: 500;
            color: var(--nmc-sub);
        }
        .nmcnative-app-core .nmcnative-fl-swatch-row {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
        }
        .nmcnative-app-core .nmcnative-fl-swatch-row input[type="color"] {
            -webkit-appearance: none;
            appearance: none;
            width: 24px;
            height: 24px;
            min-height: 24px;
            padding: 0;
            border: 1px solid var(--nmc-hairline-strong);
            border-radius: 50%;
            background: transparent;
            cursor: pointer;
            flex-shrink: 0;
            overflow: hidden;
        }
        .nmcnative-app-core .nmcnative-fl-swatch-row input[type="color"]::-webkit-color-swatch-wrapper {
            padding: 0;
        }
        .nmcnative-app-core .nmcnative-fl-swatch-row input[type="color"]::-webkit-color-swatch {
            border: none;
            border-radius: 50%;
        }
        .nmcnative-app-core .nmcnative-fl-swatch-row input[type="color"]::-moz-color-swatch {
            border: none;
            border-radius: 50%;
        }
        .nmcnative-app-core .nmcnative-fl-swatch-row .nmcnative-fl-hex {
            min-width: 0;
            min-height: 26px;
            padding: 2px 5px;
            border-radius: 7px;
            background: var(--nmc-fill);
            font-family: "SF Mono", Consolas, monospace;
            font-size: .71rem;
            text-transform: uppercase;
            text-align: center;
        }
        .nmcnative-app-core .nmcnative-fl-sliders {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 10px;
            margin-top: 2px;
        }
        .nmcnative-app-core .nmcnative-fl-slider-row {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .nmcnative-app-core .nmcnative-fl-slider-meta {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 4px;
        }
        .nmcnative-app-core .nmcnative-fl-val {
            font-size: .71rem;
            font-weight: 600;
            color: var(--nmc-ink);
            font-variant-numeric: tabular-nums;
        }
        .nmcnative-app-core .nmcnative-fl-range {
            width: 100%;
            height: 5px;
            margin: 3px 0;
            accent-color: var(--nmc-rose);
            cursor: pointer;
        }

        /* Run Log Window & JSON Retry Dialog */
        .nmcnative-log-badge {
            min-width: 16px;
            height: 16px;
            padding: 0 4px;
            border-radius: 999px;
            background: #fa233b;
            color: #ffffff;
            font-size: 10px;
            font-weight: 700;
            line-height: 16px;
            text-align: center;
            font-variant-numeric: tabular-nums;
        }
        .nmcnative-log-badge[hidden] {
            display: none !important;
        }
        .nmcnative-st-log-btn {
            position: relative;
        }
        .nmcnative-st-log-btn .nmcnative-log-badge {
            margin-left: 2px;
        }
        .nmcnative-log-toggle {
            position: relative;
        }
        .nmcnative-log-toggle .nmcnative-log-badge {
            position: absolute;
            top: -4px;
            right: -5px;
            min-width: 14px;
            height: 14px;
            font-size: 9px;
            line-height: 14px;
        }
        .nmcnative-log-overlay {
            --nmc-log-bg: rgba(255, 255, 255, .96);
            --nmc-log-ink: #1d1d1f;
            --nmc-log-sub: #6e6e73;
            --nmc-log-line: rgba(15, 23, 42, .08);
            --nmc-log-fill: rgba(118, 118, 128, .10);
            --nmc-log-row: #f5f5f7;
            position: fixed;
            top: 0;
            left: 0;
            width: 100vw;
            height: 100vh;
            height: 100dvh;
            z-index: 10060;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
            box-sizing: border-box;
            background: rgba(0, 0, 0, .32);
            backdrop-filter: blur(4px);
            -webkit-backdrop-filter: blur(4px);
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
        }
        .nmcnative-log-overlay[hidden] {
            display: none !important;
        }
        .nmcnative-log-overlay[data-nmc-theme="dark"] {
            --nmc-log-bg: rgba(28, 28, 32, .97);
            --nmc-log-ink: #f5f5f7;
            --nmc-log-sub: rgba(235, 235, 245, .6);
            --nmc-log-line: rgba(255, 255, 255, .1);
            --nmc-log-fill: rgba(118, 118, 128, .24);
            --nmc-log-row: rgba(255, 255, 255, .05);
        }
        .nmcnative-log-overlay *,
        .nmcnative-log-overlay *::before,
        .nmcnative-log-overlay *::after {
            box-sizing: border-box;
        }
        .nmcnative-log-panel {
            width: min(560px, 100%);
            max-height: min(640px, calc(100dvh - 32px));
            display: flex;
            flex-direction: column;
            border-radius: 20px;
            border: 1px solid var(--nmc-log-line);
            background: var(--nmc-log-bg);
            color: var(--nmc-log-ink);
            box-shadow: 0 30px 70px -20px rgba(0, 0, 0, .45);
            overflow: hidden;
        }
        .nmcnative-log-head {
            display: flex;
            align-items: flex-start;
            justify-content: space-between;
            gap: 12px;
            padding: 16px 16px 10px 18px;
        }
        .nmcnative-log-title-wrap strong {
            display: block;
            font-size: 1rem;
            font-weight: 700;
        }
        .nmcnative-log-sub {
            display: block;
            margin-top: 2px;
            font-size: .72rem;
            color: var(--nmc-log-sub);
        }
        .nmcnative-log-overlay button {
            appearance: none;
            font: inherit;
            cursor: pointer;
        }
        .nmcnative-log-icon {
            width: 28px;
            height: 28px;
            border: 0;
            border-radius: 50%;
            background: var(--nmc-log-fill);
            color: var(--nmc-log-sub);
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
        }
        .nmcnative-log-tools {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 0 16px 12px 18px;
            border-bottom: 1px solid var(--nmc-log-line);
        }
        .nmcnative-log-filters,
        .nmcnative-log-actions {
            display: flex;
            gap: 6px;
        }
        .nmcnative-log-filters button,
        .nmcnative-log-actions button {
            height: 28px;
            padding: 0 10px;
            border: 0;
            border-radius: 999px;
            background: var(--nmc-log-fill);
            color: var(--nmc-log-ink);
            font-size: .74rem;
            display: inline-flex;
            align-items: center;
            gap: 5px;
        }
        .nmcnative-log-filters button[aria-pressed="true"] {
            background: #fa233b;
            color: #ffffff;
        }
        .nmcnative-log-list {
            flex: 1;
            min-height: 120px;
            overflow-y: auto;
            padding: 12px 16px 16px 18px;
            display: flex;
            flex-direction: column;
            gap: 8px;
        }
        .nmcnative-log-empty {
            margin: 24px 0;
            text-align: center;
            font-size: .8rem;
            color: var(--nmc-log-sub);
        }
        .nmcnative-log-row {
            padding: 9px 11px;
            border-radius: 12px;
            background: var(--nmc-log-row);
            border-left: 3px solid #8e8e93;
        }
        .nmcnative-log-row[data-level="error"] {
            border-left-color: #ff3b30;
        }
        .nmcnative-log-row[data-level="warning"] {
            border-left-color: #ff9f0a;
        }
        .nmcnative-log-row[data-level="success"] {
            border-left-color: #34c759;
        }
        .nmcnative-log-meta {
            display: flex;
            align-items: center;
            gap: 6px;
            font-size: .68rem;
            color: var(--nmc-log-sub);
        }
        .nmcnative-log-level {
            font-weight: 700;
        }
        .nmcnative-log-row[data-level="error"] .nmcnative-log-level {
            color: #ff3b30;
        }
        .nmcnative-log-row[data-level="warning"] .nmcnative-log-level {
            color: #ff9f0a;
        }
        .nmcnative-log-row[data-level="success"] .nmcnative-log-level {
            color: #34c759;
        }
        .nmcnative-log-time {
            margin-left: auto;
            font-variant-numeric: tabular-nums;
        }
        .nmcnative-log-message {
            margin-top: 3px;
            font-size: .78rem;
            line-height: 1.5;
            word-break: break-word;
        }
        .nmcnative-log-detail {
            margin-top: 6px;
            font-size: .72rem;
        }
        .nmcnative-log-detail summary {
            cursor: pointer;
            color: var(--nmc-log-sub);
        }
        .nmcnative-log-detail pre {
            margin: 6px 0 0;
            max-height: 180px;
            overflow: auto;
            padding: 8px 10px;
            border-radius: 8px;
            background: var(--nmc-log-fill);
            color: var(--nmc-log-ink);
            font-family: "SF Mono", Consolas, monospace;
            font-size: .7rem;
            line-height: 1.5;
            white-space: pre-wrap;
            word-break: break-word;
        }
        .nmcnative-retry-overlay {
            z-index: 10055;
        }
        .nmcnative-retry-panel {
            width: min(420px, 100%);
            padding: 20px 20px 16px;
            gap: 6px;
            overflow-y: auto;
        }
        .nmcnative-retry-icon {
            width: 40px;
            height: 40px;
            border-radius: 50%;
            background: rgba(255, 159, 10, .16);
            color: #ff9f0a;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 1.05rem;
        }
        .nmcnative-retry-title {
            margin-top: 4px;
            font-size: 1rem;
            font-weight: 700;
        }
        .nmcnative-retry-reason {
            margin: 0;
            font-size: .82rem;
            line-height: 1.55;
        }
        .nmcnative-retry-hint {
            margin: 6px 0 0;
            font-size: .72rem;
            color: var(--nmc-log-sub);
        }
        .nmcnative-retry-actions {
            display: flex;
            align-items: center;
            gap: 8px;
            margin-top: 12px;
        }
        .nmcnative-retry-spacer {
            flex: 1;
        }
        .nmcnative-retry-actions button {
            height: 34px;
            padding: 0 14px;
            border-radius: 999px;
            border: 0;
            font-size: .8rem;
            font-weight: 600;
        }
        .nmcnative-retry-ghost {
            background: transparent;
            color: var(--nmc-log-sub);
            padding: 0 4px !important;
        }
        .nmcnative-retry-secondary {
            background: var(--nmc-log-fill);
            color: var(--nmc-log-ink);
        }
        .nmcnative-retry-primary {
            background: #fa233b;
            color: #ffffff;
        }
        @media (max-width: 480px) {
            .nmcnative-log-overlay {
                padding: 10px;
                align-items: flex-end;
            }
            .nmcnative-log-panel {
                max-height: calc(100dvh - 20px);
                border-radius: 18px;
            }
        }

        .nmcnative-floating-lyrics,
        .nmcnative-floating-lyrics * {
            box-sizing: border-box;
        }
        .nmcnative-floating-lyrics {
            position: fixed;
            left: 50%;
            top: calc(100vh - 24px);
            top: calc(100dvh - 24px - env(safe-area-inset-bottom, 0px));
            bottom: auto;
            transform: translate(-50%, -100%);
            z-index: 9999;
            -webkit-touch-callout: none;
            width: min(var(--nmc-fl-width, 420px), calc(100vw - 28px));
            padding: 13px 18px 14px;
            border-radius: 20px;
            border: 1px solid var(--nmc-fl-border, rgba(15, 23, 42, .08));
            background: var(--nmc-fl-bg, rgba(255, 255, 255, .88));
            backdrop-filter: var(--nmc-fl-blur, blur(26px) saturate(180%));
            -webkit-backdrop-filter: var(--nmc-fl-blur, blur(26px) saturate(180%));
            box-shadow: var(--nmc-fl-shadow, 0 18px 44px -10px rgba(15, 23, 42, .18), 0 2px 8px rgba(15, 23, 42, .06));
            color: var(--nmc-fl-color, #1d1d1f);
            font-family: var(--nmc-fl-font, -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei", sans-serif);
            text-align: var(--nmc-fl-align, center);
            cursor: grab;
            user-select: none;
            -webkit-user-select: none;
            touch-action: none;
            transition: background .2s ease, border-color .2s ease, color .2s ease, box-shadow .2s ease;
        }
        .nmcnative-floating-lyrics.nmcnative-float-dragging,
        .nmcnative-floating-lyrics.nmcnative-float-dragging .nmcnative-float-bar {
            cursor: grabbing;
        }
        .nmcnative-floating-lyrics.nmcnative-float-placed {
            transform: none;
            bottom: auto;
        }
        .nmcnative-floating-lyrics.nmcnative-float-locked {
            cursor: default;
            pointer-events: none;
            touch-action: auto;
        }
        .nmcnative-floating-lyrics.nmcnative-float-locked .nmcnative-float-bar {
            display: none !important;
        }
        .nmcnative-floating-lyrics .nmcnative-float-unlock-wrap {
            display: none;
            position: absolute;
            left: 50%;
            bottom: calc(100% + 7px);
            top: auto;
            transform: translateX(-50%);
            z-index: 5;
            pointer-events: none;
        }
        .nmcnative-floating-lyrics.nmcnative-float-bar-below .nmcnative-float-unlock-wrap {
            bottom: auto;
            top: calc(100% + 7px);
        }
        .nmcnative-floating-lyrics.nmcnative-float-locked .nmcnative-float-unlock-wrap {
            display: block;
        }
        .nmcnative-floating-lyrics .nmcnative-float-unlock-btn {
            appearance: none;
            height: 32px;
            padding: 0 12px 0 6px;
            border-radius: 999px;
            border: 1px solid rgba(250, 35, 59, .22);
            background: rgba(255, 255, 255, .94);
            backdrop-filter: blur(22px) saturate(180%);
            -webkit-backdrop-filter: blur(22px) saturate(180%);
            box-shadow: 0 10px 26px -6px rgba(15, 23, 42, .20), 0 2px 6px rgba(250, 35, 59, .08);
            color: #1d1d1f;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
            font-size: .74rem;
            font-weight: 600;
            white-space: nowrap;
            display: inline-flex;
            align-items: center;
            gap: 6px;
            cursor: pointer;
            opacity: 0;
            visibility: hidden;
            pointer-events: none;
            transform: translateY(4px) scale(.95);
            transition: opacity .18s ease, visibility .18s ease, transform .18s cubic-bezier(.22, 1, .36, 1), background .15s ease, color .15s ease, border-color .15s ease;
        }
        .nmcnative-floating-lyrics.nmcnative-float-bar-below .nmcnative-float-unlock-btn {
            transform: translateY(-4px) scale(.95);
        }
        .nmcnative-floating-lyrics .nmcnative-float-unlock-badge {
            width: 20px;
            height: 20px;
            border-radius: 50%;
            background: rgba(250, 35, 59, .13);
            color: #fa233b;
            font-size: .64rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            transition: background .15s ease, color .15s ease;
        }
        .nmcnative-floating-lyrics[data-nmc-theme="dark"] .nmcnative-float-unlock-btn {
            background: rgba(30, 30, 36, .92);
            border-color: rgba(255, 55, 95, .30);
            box-shadow: 0 12px 28px -6px rgba(0, 0, 0, .46), 0 2px 6px rgba(0, 0, 0, .2);
            color: #f5f5f7;
        }
        .nmcnative-floating-lyrics[data-nmc-theme="dark"] .nmcnative-float-unlock-badge {
            background: rgba(255, 55, 95, .20);
            color: #ff4d6d;
        }
        .nmcnative-floating-lyrics.nmcnative-float-locked.nmcnative-float-peek-unlock .nmcnative-float-unlock-btn {
            opacity: 1;
            visibility: visible;
            pointer-events: auto;
            transform: translateY(0) scale(1);
        }
        .nmcnative-floating-lyrics.nmcnative-float-locked .nmcnative-float-unlock-btn:hover,
        .nmcnative-floating-lyrics.nmcnative-float-locked .nmcnative-float-unlock-btn:active {
            background: #fa233b;
            border-color: #fa233b;
            color: #ffffff;
            transform: translateY(0) scale(1.03);
        }
        .nmcnative-floating-lyrics.nmcnative-float-locked .nmcnative-float-unlock-btn:hover .nmcnative-float-unlock-badge,
        .nmcnative-floating-lyrics.nmcnative-float-locked .nmcnative-float-unlock-btn:active .nmcnative-float-unlock-badge {
            background: rgba(255, 255, 255, .22);
            color: #ffffff;
        }
        @media (max-width: 1000px) {
            .nmcnative-floating-lyrics .nmcnative-float-unlock-btn {
                height: 36px;
                padding: 0 14px 0 7px;
                font-size: .78rem;
            }
            .nmcnative-floating-lyrics .nmcnative-float-unlock-badge {
                width: 22px;
                height: 22px;
                font-size: .68rem;
            }
        }
        .nmcnative-floating-lyrics .nmcnative-float-bar {
            position: absolute;
            left: 50%;
            bottom: calc(100% + 7px);
            top: auto;
            transform: translateX(calc(-50% + var(--nmc-bar-shift, 0px))) translateY(4px) scale(.97);
            z-index: 4;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 3px;
            width: max-content;
            max-width: min(380px, calc(100vw - 28px));
            padding: 4px 10px;
            border-radius: 999px;
            background: rgba(255, 255, 255, .90);
            border: 1px solid rgba(15, 23, 42, .08);
            box-shadow: 0 10px 26px -6px rgba(15, 23, 42, .16), 0 2px 6px rgba(15, 23, 42, .05);
            backdrop-filter: blur(22px) saturate(180%);
            -webkit-backdrop-filter: blur(22px) saturate(180%);
            cursor: grab;
            opacity: 0;
            visibility: hidden;
            pointer-events: none;
            transition: opacity .18s ease, visibility .18s ease, transform .18s cubic-bezier(.22, 1, .36, 1), background .18s ease;
        }
        .nmcnative-floating-lyrics .nmcnative-float-bar::after {
            content: "";
            position: absolute;
            left: -6px;
            right: -6px;
            top: -6px;
            bottom: -12px;
            z-index: -1;
        }
        .nmcnative-floating-lyrics.nmcnative-float-bar-below .nmcnative-float-bar {
            bottom: auto;
            top: calc(100% + 7px);
            transform: translateX(calc(-50% + var(--nmc-bar-shift, 0px))) translateY(-4px) scale(.97);
        }
        .nmcnative-floating-lyrics.nmcnative-float-bar-below .nmcnative-float-bar::after {
            top: -12px;
            bottom: -6px;
        }
        .nmcnative-floating-lyrics[data-nmc-theme="dark"] .nmcnative-float-bar {
            background: rgba(30, 30, 36, .88);
            border-color: rgba(255, 255, 255, .12);
            box-shadow: 0 12px 28px -6px rgba(0, 0, 0, .42), 0 2px 6px rgba(0, 0, 0, .2);
        }
        @media (hover: hover) {
            .nmcnative-floating-lyrics:hover .nmcnative-float-bar {
                opacity: 1;
                visibility: visible;
                pointer-events: auto;
                transform: translateX(calc(-50% + var(--nmc-bar-shift, 0px))) translateY(0) scale(1);
            }
        }
        .nmcnative-floating-lyrics.nmcnative-float-expanded .nmcnative-float-bar,
        .nmcnative-floating-lyrics.nmcnative-float-dragging .nmcnative-float-bar {
            opacity: 1;
            visibility: visible;
            pointer-events: auto;
            transform: translateX(calc(-50% + var(--nmc-bar-shift, 0px))) translateY(0) scale(1);
        }
        .nmcnative-floating-lyrics .nmcnative-float-grip {
            font-size: .62rem;
            color: rgba(60, 60, 67, .52);
            display: inline-flex;
            align-items: center;
            margin-right: 2px;
        }
        .nmcnative-floating-lyrics .nmcnative-float-song {
            max-width: 156px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: .68rem;
            font-weight: 500;
            color: rgba(60, 60, 67, .74);
            margin-right: 3px;
        }
        .nmcnative-floating-lyrics .nmcnative-float-btn {
            appearance: none;
            width: 24px;
            height: 24px;
            padding: 0;
            border: 0;
            border-radius: 999px;
            background: transparent;
            color: rgba(29, 29, 31, .76);
            font-size: .68rem;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background .15s ease, color .15s ease;
        }
        .nmcnative-floating-lyrics .nmcnative-float-btn:hover {
            background: rgba(15, 23, 42, .07);
            color: #1d1d1f;
        }
        .nmcnative-floating-lyrics .nmcnative-float-btn[aria-pressed="true"] {
            background: rgba(250, 35, 59, .14);
            color: #fa233b;
            font-weight: 700;
        }
        .nmcnative-floating-lyrics[data-nmc-theme="dark"] .nmcnative-float-btn[aria-pressed="true"] {
            background: rgba(255, 77, 109, .22);
            color: #ff6482;
        }
        .nmcnative-floating-lyrics[data-nmc-theme="dark"] .nmcnative-float-grip {
            color: rgba(235, 235, 245, .46);
        }
        .nmcnative-floating-lyrics[data-nmc-theme="dark"] .nmcnative-float-song {
            color: rgba(235, 235, 245, .74);
        }
        .nmcnative-floating-lyrics[data-nmc-theme="dark"] .nmcnative-float-btn {
            color: rgba(245, 245, 247, .82);
        }
        .nmcnative-floating-lyrics[data-nmc-theme="dark"] .nmcnative-float-btn:hover {
            background: rgba(255, 255, 255, .14);
            color: #ffffff;
        }

        @media (max-width: 1000px) {
            .nmcnative-floating-lyrics {
                top: calc(100vh - 84px);
                top: calc(100dvh - 84px - env(safe-area-inset-bottom, 0px));
            }
            .nmcnative-floating-ball {
                top: calc(100vh - 240px);
                top: calc(100dvh - 240px - env(safe-area-inset-bottom, 0px));
                right: 12px;
            }
            .nmcnative-floating-window {
                max-height: calc(100vh - 80px);
                max-height: calc(100dvh - 80px);
            }
        }
        @media (max-width: 480px) {
            .nmcnative-floating-window {
                top: 10px;
                right: 10px;
                width: calc(100vw - 20px);
                max-height: calc(100vh - 20px);
                max-height: calc(100dvh - 20px);
            }
            .nmcnative-floating-ball .nmcnative-ball-title {
                max-width: 96px;
            }
            .nmcnative-floating-window .nmcnative-viewport {
                padding: 14px 14px 16px;
            }
            .nmcnative-app-core .nmcnative-disc {
                width: 122px;
                height: 122px;
            }
            .nmcnative-app-core .nmcnative-grid,
            .nmcnative-app-core .nmcnative-fl-sliders {
                grid-template-columns: 1fr;
            }
            .nmcnative-app-core .nmcnative-fl-presets,
            .nmcnative-app-core .nmcnative-theme-gallery {
                grid-template-columns: repeat(2, minmax(0, 1fr));
            }
        }
    `;
    document.head.append(style);
}

function panelHtml() {
    return `
        <div id="netease-music-companion-native" data-nmc-theme="light">
            <div class="inline-drawer">
                <div id="nmcnativeDrawerHeader" class="inline-drawer-toggle inline-drawer-header" role="button" tabindex="0" aria-expanded="false">
                    <b>网易云音乐</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down" aria-hidden="true"></div>
                </div>

                <div class="inline-drawer-content">
                    <div class="nmcnative-st-bar">
                        <div id="nmcnativeOpenFloatingBtn" class="menu_button menu_button_icon interactable" tabindex="0" role="button">
                            <i class="fa-solid fa-up-right-from-square" aria-hidden="true"></i>
                            <span id="nmcnativeOpenFloatingLabel">打开音乐悬浮窗</span>
                        </div>
                        <div id="nmcnativeOpenLogsBtn" class="menu_button menu_button_icon interactable nmcnative-st-log-btn" tabindex="0" role="button" title="查看运行日志（报错原因都在这里）">
                            <i class="fa-solid fa-clipboard-list" aria-hidden="true"></i>
                            <span>日志</span>
                            <span class="nmcnative-log-badge" data-nmcnative-log-badge hidden>0</span>
                        </div>
                        <span class="nmcnative-st-status">
                            <span id="nmcnativeStStatusDot" class="nmcnative-st-dot" data-online="false"></span>
                            <span id="nmcnativeStStatusText">未登录</span>
                        </span>
                    </div>

                    <div class="nmcnative-st-checks">
                        <label class="checkbox_label" for="nmcnativeOptFloatingBall">
                            <input id="nmcnativeOptFloatingBall" type="checkbox">
                            <span>桌面音乐悬浮球</span>
                        </label>
                        <label class="checkbox_label" for="nmcnativeOptQrEntry">
                            <input id="nmcnativeOptQrEntry" type="checkbox">
                            <span>输入框上方入口</span>
                        </label>
                        <label class="checkbox_label" for="nmcnativeOptWandEntry">
                            <input id="nmcnativeOptWandEntry" type="checkbox">
                            <span>扩展菜单入口</span>
                        </label>
                        <label class="checkbox_label" for="nmcnativeOptInlinePanel">
                            <input id="nmcnativeOptInlinePanel" type="checkbox">
                            <span>侧栏内嵌面板</span>
                        </label>
                    </div>

                    <audio id="nmcnativePlayerAudio" preload="metadata"></audio>

                    <div id="nmcnativeDockedNotice" class="nmcnative-st-docked-notice" hidden>
                        <span>正在悬浮窗中运行</span>
                        <div id="nmcnativeDockBackBtn" class="menu_button interactable" tabindex="0" role="button">收回此处</div>
                    </div>

                    <div id="nmcnativeDockedHost" class="nmcnative-docked-host">
                        <hr class="sysHR">
                        <div id="nmcnativeAppCore" class="nmcnative-app-core">
                    <div class="nmcnative-viewport">
                        <div id="nmcnativeOnboardingCard" class="nmcnative-onboarding">
                            <div class="nmcnative-onboarding-copy">
                                <p class="nmcnative-onboarding-title">登录网易云</p>
                                <p class="nmcnative-onboarding-desc">扫码同步歌单与曲库</p>
                            </div>
                            <button id="nmcnativeQuickQrLogin" class="nmcnative-btn-ink" type="button">扫码登录</button>
                        </div>

                        <section id="nmcnativeQrPanel" class="nmcnative-qr" hidden>
                            <strong id="nmcnativeQrTitle">手机网易云扫码登录</strong>
                            <img id="nmcnativeQrImage" alt="网易云音乐登录二维码">
                            <p id="nmcnativeQrStatus" class="nmcnative-status-line">正在生成二维码...</p>
                            <div class="nmcnative-actions">
                                <button id="nmcnativeRefreshQr" type="button">刷新二维码</button>
                                <button id="nmcnativeCloseQr" type="button">关闭</button>
                            </div>
                        </section>

                        <div id="nmcnativeOperationStatus" class="nmcnative-message"></div>

                        <section class="nmcnative-section" data-nmcnative-panel="player" data-active="true">
                            <div id="nmcnativeNowPlaying" class="nmcnative-now-playing" data-playing="false">
                                <div class="nmcnative-artwork-stage">
                                    <div id="nmcnativePlayerCover" class="nmcnative-disc" aria-hidden="true"><i class="fa-solid fa-music"></i></div>
                                </div>
                                <div class="nmcnative-hero-copy">
                                    <div class="nmcnative-title-row">
                                        <p id="nmcnativePlayerSong" class="nmcnative-song-title">未在播放</p>
                                    </div>
                                    <p id="nmcnativePlayerArtist" class="nmcnative-song-artist"></p>
                                    <button id="nmcnativePlayerRecNote" class="nmcnative-player-rec-note" type="button" hidden></button>
                                </div>
                                <div class="nmcnative-seek-row">
                                    <input id="nmcnativePlayerSeek" type="range" min="0" max="0" step="0.1" value="0" aria-label="播放进度">
                                    <div class="nmcnative-time-row">
                                        <span id="nmcnativePlayerCurrentTime" class="nmcnative-player-time">0:00</span>
                                        <span id="nmcnativePlayerTime" class="nmcnative-player-time">0:00</span>
                                    </div>
                                </div>
                                <div class="nmcnative-transport-bar">
                                    <div class="nmcnative-transport-aux is-left">
                                        <button id="nmcnativePlayerLike" class="nmcnative-like-button" type="button" aria-pressed="false" title="喜欢（收藏到「我喜欢的音乐」）" aria-label="喜欢" disabled><i class="fa-regular fa-heart" aria-hidden="true"></i></button>
                                        <button id="nmcnativeLyricModeToggle" class="nmcnative-lyric-mode" type="button" data-lyrics="off" data-translation="off" title="桌面歌词" aria-label="桌面歌词：关闭"><span class="nmcnative-lm-ci">词</span><span class="nmcnative-lm-slash" aria-hidden="true"></span><span class="nmcnative-lm-yi">译</span></button>
                                    </div>
                                    <div class="nmcnative-transport">
                                        <button id="nmcnativePlayerPrevious" class="nmcnative-icon-button" type="button" title="上一首" aria-label="上一首"><i class="fa-solid fa-backward-step" aria-hidden="true"></i></button>
                                        <button id="nmcnativePlayerToggle" class="nmcnative-play-button" type="button" title="播放" aria-label="播放" disabled><i class="fa-solid fa-play" aria-hidden="true"></i></button>
                                        <button id="nmcnativePlayerNext" class="nmcnative-icon-button" type="button" title="下一首" aria-label="下一首"><i class="fa-solid fa-forward-step" aria-hidden="true"></i></button>
                                    </div>
                                    <div class="nmcnative-transport-aux is-right">
                                        <button id="nmcnativePlayMode" class="nmcnative-mode-button" type="button" data-mode="loop" title="列表循环" aria-label="播放顺序：列表循环"></button>
                                        <button id="nmcnativePlaylistDrawerToggle" class="nmcnative-playlist-pill" type="button" aria-expanded="false" aria-controls="nmcnativePlaylistDrawer" title="展开歌单栏">
                                            <i class="fa-solid fa-list-ul" aria-hidden="true"></i>
                                            <span>歌单</span>
                                        </button>
                                    </div>
                                </div>
                                <div class="nmcnative-together-sync-wrap">
                                    <button id="nmcnativePlayTogetherSong" class="nmcnative-pill-ghost" type="button" hidden>同步播放房间曲目</button>
                                </div>
                            </div>

                            <div id="nmcnativePlaylistDrawer" class="nmcnative-playlist-drawer" hidden>
                                <div class="nmcnative-drawer-head">
                                    <div class="nmcnative-source-switch" role="tablist" aria-label="歌单与曲目">
                                        <button id="nmcnativeSourcePlaylist" class="nmcnative-source-button active" type="button" data-nmcnative-player-source="playlist" aria-selected="true">歌单</button>
                                        <button id="nmcnativeSourceTracks" class="nmcnative-source-button" type="button" data-nmcnative-player-source="tracks" aria-selected="false">曲目</button>
                                    </div>
                                    <div class="nmcnative-drawer-actions">
                                        <button id="nmcnativeRefreshPlayerPlaylists" class="nmcnative-drawer-icon-btn" type="button" title="刷新歌单列表" aria-label="刷新歌单列表"><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i></button>
                                        <button id="nmcnativeClosePlaylistDrawer" class="nmcnative-drawer-icon-btn" type="button" title="收起歌单栏" aria-label="收起歌单栏"><i class="fa-solid fa-chevron-up" aria-hidden="true"></i></button>
                                    </div>
                                </div>

                                <div data-nmcnative-player-source-panel="playlist" data-active="true">
                                    <span id="nmcnativePlayerPlaylistSummary" class="nmcnative-sr-meta" hidden></span>
                                    <div id="nmcnativePlayerPlaylistSearchField" class="nmcnative-compact-search" hidden>
                                        <input id="nmcnativePlayerPlaylistSearch" type="search" placeholder="筛选歌单..." aria-label="筛选歌单">
                                    </div>
                                    <div id="nmcnativePlayerPlaylistList" class="nmcnative-playlist-vlist" role="listbox" aria-label="账号歌单">
                                        <p class="nmcnative-list-empty">登录后显示歌单</p>
                                    </div>
                                    <select id="nmcnativePlayerPlaylist" hidden aria-hidden="true">
                                        <option value="">— 刷新歌单后选择 —</option>
                                    </select>
                                </div>

                                <div data-nmcnative-player-source-panel="tracks" data-active="false">
                                    <div class="nmcnative-tracklist-head">
                                        <button id="nmcnativeBackToPlaylists" class="nmcnative-back-link" type="button" title="返回全部歌单">
                                            <i class="fa-solid fa-chevron-left" aria-hidden="true"></i>
                                            <span id="nmcnativePlayerTrackSummary" class="nmcnative-tracklist-title">全部歌单</span>
                                        </button>
                                        <div id="nmcnativePlayerTrackSearchField" class="nmcnative-inline-filter" hidden>
                                            <input id="nmcnativePlayerTrackSearch" type="search" placeholder="筛选曲目" aria-label="筛选歌曲">
                                        </div>
                                    </div>
                                    <div id="nmcnativeTrackActions" class="nmcnative-track-actions" hidden>
                                        <button id="nmcnativeTracksPlayAll" class="nmcnative-track-action is-primary" type="button"><i class="fa-solid fa-play" aria-hidden="true"></i><span>播放全部</span><span id="nmcnativeTracksPlayAllCount" class="nmcnative-track-action-count"></span></button>
                                        <button id="nmcnativeTracksShuffle" class="nmcnative-track-action" type="button"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/></svg><span>随机播放</span></button>
                                        <button id="nmcnativeTracksHeartbeat" class="nmcnative-track-action" type="button" hidden><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.5 12.6 12 20l-7.5-7.4A5 5 0 0 1 12 6a5 5 0 0 1 7.5 6.6Z"/><path d="M7.5 12h2l1.2-2.4 2.2 4.8 1.3-2.4h2.3"/></svg><span>心动模式</span></button>
                                    </div>
                                    <div id="nmcnativePlayerTrackList" class="nmcnative-track-list" role="listbox" aria-label="歌单歌曲">
                                        <p class="nmcnative-list-empty">先选择歌单</p>
                                    </div>
                                    <select id="nmcnativePlayerPlaylistTrack" hidden aria-hidden="true">
                                        <option value="">— 先读取歌单 —</option>
                                    </select>
                                </div>
                            </div>

                            <div id="nmcnativePlayerLyrics" class="nmcnative-lyrics" hidden>
                                <p class="nmcnative-lyrics-empty">暂无歌词</p>
                            </div>

                            <div class="nmcnative-sheet-group">
                                <details class="nmcnative-sheet">
                                    <summary>歌曲评论</summary>
                                    <div class="nmcnative-sheet-body">
                                        <div class="nmcnative-actions">
                                            <button id="nmcnativeLoadSongComments" type="button">查看热评</button>
                                            <button id="nmcnativeCharacterSongComment" class="nmcnative-btn-ink" type="button" data-nmcnative-char-template="让 {char} 写乐评">让角色写乐评</button>
                                        </div>
                                        <p id="nmcnativeGeneratedComment" class="nmcnative-status-line"></p>
                                        <div id="nmcnativeSongComments" class="nmcnative-comments">
                                            <p class="nmcnative-comment-empty">播放歌曲后可加载热评</p>
                                        </div>
                                    </div>
                                </details>

                                <details id="nmcnativePlaybackPrefsDetails" class="nmcnative-sheet">
                                    <summary>播放偏好</summary>
                                    <div class="nmcnative-sheet-body">
                                        <div class="nmcnative-toggle-list">
                                            <label class="nmcnative-toggle"><input id="nmcnativeContinuousPlayback" type="checkbox"><span>自动连播</span></label>
                                            <label class="nmcnative-toggle"><input id="nmcnativeCharacterAutoSelect" type="checkbox"><span data-nmcnative-char-template="由 {char} 挑选下一首">由角色挑选下一首</span></label>
                                            <label class="nmcnative-toggle"><input id="nmcnativeFloatingLyrics" type="checkbox"><span>聊天页悬浮歌词</span></label>
                                            <label class="nmcnative-toggle"><input id="nmcnativeLyricTranslation" type="checkbox"><span>显示外语歌词翻译</span></label>
                                            <label class="nmcnative-toggle"><input id="nmcnativeConversationTools" type="checkbox"><span data-nmcnative-char-template="允许 {char} 在对话中点歌（工具调用）">允许角色在对话中点歌（工具调用）</span></label>
                                        </div>
                                    </div>
                                </details>
                            </div>
                        </section>

                        <section id="nmcnativeDiscoverSection" class="nmcnative-section" data-nmcnative-panel="discover" data-active="false">
                            <div class="nmcnative-search-bar nmcnative-discover-searchbar">
                                <i class="fa-solid fa-magnifying-glass nmcnative-search-icon" aria-hidden="true"></i>
                                <input id="nmcnativeDiscoverSearchInput" type="search" placeholder="搜索歌曲、歌单" aria-label="搜索歌曲或歌单">
                                <button id="nmcnativeDiscoverClear" class="nmcnative-search-clear" type="button" title="清除" aria-label="清除搜索" hidden><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
                                <button id="nmcnativeDiscoverSearch" class="nmcnative-search-submit" type="button">搜索</button>
                            </div>

                            <div id="nmcnativeDiscoverBrowse" class="nmcnative-discover-browse">
                                <div id="nmcnativeDailyHero" class="nmcnative-daily-hero">
                                    <div class="nmcnative-daily-cal" aria-hidden="true">
                                        <span id="nmcnativeDailyMonth" class="nmcnative-daily-cal-month">JAN</span>
                                        <span id="nmcnativeDailyDay" class="nmcnative-daily-cal-day">01</span>
                                    </div>
                                    <div class="nmcnative-daily-copy">
                                        <h4 class="nmcnative-daily-title">每日推荐</h4>
                                        <p id="nmcnativeDailyHeroSub" class="nmcnative-daily-sub">每日 6:00</p>
                                    </div>
                                    <div class="nmcnative-daily-actions">
                                        <button id="nmcnativeDailyPlayBtn" class="nmcnative-daily-btn is-primary" type="button" title="播放每日推荐"><i class="fa-solid fa-play" aria-hidden="true"></i><span>播放</span></button>
                                        <button id="nmcnativeDailyShuffleBtn" class="nmcnative-daily-btn is-icon" type="button" title="随机播放" aria-label="随机播放"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/></svg></button>
                                        <button id="nmcnativeDailyPeekBtn" class="nmcnative-daily-btn is-icon" type="button" title="查看曲目" aria-label="查看曲目"><i class="fa-solid fa-list-ul" aria-hidden="true"></i></button>
                                    </div>
                                </div>

                                <div id="nmcnativeDiscoverChips" class="nmcnative-chip-row" role="tablist" aria-label="歌单分类"></div>
                                <div id="nmcnativeDiscoverGrid" class="nmcnative-discover-grid" role="list" aria-label="发现歌单"></div>
                                <button id="nmcnativeDiscoverMore" class="nmcnative-discover-more" type="button" hidden>加载更多</button>
                            </div>

                            <div id="nmcnativeDiscoverSearchView" class="nmcnative-discover-results" hidden>
                                <div class="nmcnative-search-scope-bar">
                                    <div class="nmcnative-source-switch" role="tablist" aria-label="搜索范围">
                                        <button class="nmcnative-source-button active" type="button" data-nmcnative-search-scope="all" aria-selected="true">全部</button>
                                        <button class="nmcnative-source-button" type="button" data-nmcnative-search-scope="songs" aria-selected="false">单曲</button>
                                        <button class="nmcnative-source-button" type="button" data-nmcnative-search-scope="playlists" aria-selected="false">歌单</button>
                                    </div>
                                    <button id="nmcnativeDiscoverBack" class="nmcnative-link-btn" type="button">返回</button>
                                </div>

                                <div id="nmcnativeSearchEmpty" class="nmcnative-discover-empty" hidden></div>

                                <div id="nmcnativeSearchSongsSection" class="nmcnative-search-group">
                                    <div id="nmcnativeSearchSongsHead" class="nmcnative-search-group-head">
                                        <span class="nmcnative-search-group-title">单曲</span>
                                        <div class="nmcnative-search-group-actions">
                                            <button id="nmcnativeSearchPlayAll" class="nmcnative-link-btn" type="button">播放全部</button>
                                            <button id="nmcnativeSearchAllSongs" class="nmcnative-link-btn" type="button" hidden>更多<i class="fa-solid fa-angle-right" aria-hidden="true"></i></button>
                                        </div>
                                    </div>
                                    <select id="nmcnativePlayerSearchResults" hidden aria-hidden="true">
                                        <option value="">—</option>
                                    </select>
                                    <div id="nmcnativePlayerSearchList" class="nmcnative-track-list nmcnative-search-song-list" role="listbox" aria-label="单曲搜索结果"></div>
                                    <button id="nmcnativeSearchMoreSongs" class="nmcnative-discover-more" type="button" hidden>加载更多</button>
                                </div>

                                <div id="nmcnativeSearchPlaylistsSection" class="nmcnative-search-group">
                                    <div id="nmcnativeSearchPlaylistsHead" class="nmcnative-search-group-head">
                                        <span class="nmcnative-search-group-title">歌单</span>
                                        <button id="nmcnativeSearchAllPlaylists" class="nmcnative-link-btn" type="button" hidden>更多<i class="fa-solid fa-angle-right" aria-hidden="true"></i></button>
                                    </div>
                                    <div id="nmcnativeSearchPlaylistGrid" class="nmcnative-discover-grid" role="list" aria-label="歌单搜索结果"></div>
                                    <button id="nmcnativeSearchMorePlaylists" class="nmcnative-discover-more" type="button" hidden>加载更多</button>
                                </div>
                            </div>
                        </section>

                        <section class="nmcnative-section" data-nmcnative-panel="playlists" data-active="false">
                            <div class="nmcnative-editorial-hero">
                                <h4 class="nmcnative-editorial-title" data-nmcnative-char-template="让 {char} 为你挑歌">让角色为你挑歌</h4>
                                <p class="nmcnative-editorial-sub">按人设与近期对话生成歌单</p>
                                <button id="nmcnativeCreateByPersona" class="nmcnative-btn-ink" type="button" data-nmcnative-char-template="由 {char} 新建歌单">由角色新建歌单</button>
                            </div>

                            <div class="nmcnative-hairline"></div>

                            <div class="nmcnative-shelf-block">
                                <div class="nmcnative-shelf-head">
                                    <h4 class="nmcnative-shelf-title">添至已有歌单</h4>
                                    <span id="nmcnativeTargetPlaylistStatus" class="nmcnative-shelf-caption" data-selected="false">未选择</span>
                                </div>
                                <span id="nmcnativeTargetPlaylistSummary" hidden></span>
                                <div id="nmcnativeTargetPlaylistSearchField" class="nmcnative-compact-search" hidden>
                                    <input id="nmcnativeTargetPlaylistSearch" type="search" placeholder="筛选歌单..." aria-label="筛选目标歌单">
                                </div>
                                <div id="nmcnativeTargetPlaylistList" class="nmcnative-playlist-shelf" role="listbox" aria-label="目标歌单">
                                    <p class="nmcnative-list-empty">登录后显示歌单</p>
                                </div>
                                <select id="nmcnativeTargetPlaylist" hidden aria-hidden="true">
                                    <option value="">— 选择一个已有歌单 —</option>
                                </select>
                                <button id="nmcnativeAddToCurrent" class="nmcnative-wide-button" type="button" disabled data-nmcnative-char-template="让 {char} 往该歌单加新歌">让角色往该歌单加新歌</button>
                            </div>

                            <details id="nmcnativeRecHistoryDetails" class="nmcnative-sheet nmcnative-rec-sheet">
                                <summary><span>角色荐歌记录</span><span id="nmcnativeRecHistoryCount" class="nmcnative-rec-count" hidden>0</span></summary>
                                <div class="nmcnative-sheet-body">
                                    <div class="nmcnative-rec-toolbar">
                                        <div class="nmcnative-source-switch" role="tablist" aria-label="荐歌记录筛选">
                                            <button class="nmcnative-source-button active" type="button" data-nmcnative-rec-filter="all" aria-selected="true">全部</button>
                                            <button class="nmcnative-source-button" type="button" data-nmcnative-rec-filter="current" aria-selected="false">当前角色</button>
                                        </div>
                                        <button id="nmcnativeRecClearBtn" class="nmcnative-btn-mini nmcnative-text-danger" type="button" hidden>清空</button>
                                    </div>
                                    <div id="nmcnativeRecHistoryList" class="nmcnative-rec-list" role="list" aria-label="角色荐歌历史">
                                        <p class="nmcnative-list-empty">角色为你挑歌或自动切歌后，推荐理由会留在这里</p>
                                    </div>
                                </div>
                            </details>
                        </section>

                        <section id="nmcnativeTogetherSection" class="nmcnative-section" data-nmcnative-panel="together" data-active="false">
                            <div id="nmcnativeTogetherDisabled" class="nmcnative-module-disabled" role="alert" hidden></div>

                            <div class="nmcnative-room-stage">
                                <div class="nmcnative-room-head">
                                    <span id="nmcnativeTogetherCover" class="nmcnative-room-cover" aria-hidden="true"><i class="fa-solid fa-headphones"></i></span>
                                    <div class="nmcnative-room-copy">
                                        <p id="nmcnativeTogetherRoom" class="nmcnative-room-title">未加入房间</p>
                                        <p id="nmcnativeTogetherSong" class="nmcnative-room-sub">开启房间后可同步双端听歌进度</p>
                                        <p id="nmcnativeTogetherServiceState" class="nmcnative-room-meta">免客户端模式</p>
                                    </div>
                                </div>
                                <div class="nmcnative-transport nmcnative-room-transport">
                                    <button id="nmcnativeTogetherPrevious" class="nmcnative-icon-button" type="button" title="上一首" aria-label="房间上一首"><i class="fa-solid fa-backward-step" aria-hidden="true"></i></button>
                                    <button id="nmcnativeTogetherToggle" class="nmcnative-play-button nmcnative-play-sm" data-paused="true" type="button" title="播放/暂停" aria-label="暂停/播放"><i class="fa-solid fa-play" aria-hidden="true"></i><i class="fa-solid fa-pause" aria-hidden="true"></i></button>
                                    <button id="nmcnativeTogetherNext" class="nmcnative-icon-button" type="button" title="下一首" aria-label="房间下一首"><i class="fa-solid fa-forward-step" aria-hidden="true"></i></button>
                                </div>
                                <div class="nmcnative-pill-row">
                                    <button id="nmcnativeCreateRoom" class="nmcnative-btn-ink" type="button">开启一起听</button>
                                    <button id="nmcnativeToggleSongPolling" type="button">同步歌曲</button>
                                    <button id="nmcnativeSpeakSong" type="button" data-nmcnative-char-template="让 {char} 聊这首">让角色聊这首</button>
                                    <button id="nmcnativeLeaveRoom" class="nmcnative-text-danger" type="button">离开</button>
                                </div>
                                <p id="nmcnativeCharComment" class="nmcnative-status-line"></p>
                            </div>

                            <div class="nmcnative-sheet-group">
                                <details id="nmcnativeInviteDetails" class="nmcnative-sheet">
                                    <summary>邀请链接与加入房间</summary>
                                    <div class="nmcnative-sheet-body">
                                        <div class="nmcnative-field">
                                            <label for="nmcnativeTogetherMode">房间模式</label>
                                            <select id="nmcnativeTogetherMode">
                                                <option value="local">免客户端模式（推荐）</option>
                                                <option value="native">联动网易云桌面客户端</option>
                                            </select>
                                        </div>
                                        <p class="nmcnative-status-line"><a id="nmcnativeInviteLink" class="nmcnative-invite" target="_blank" rel="noopener noreferrer">尚未创建邀请链接</a></p>
                                        <div class="nmcnative-actions">
                                            <button id="nmcnativeCopyInvite" type="button" disabled>复制链接</button>
                                            <button id="nmcnativeSendInviteDm" type="button">发至我的私信</button>
                                        </div>
                                        <div class="nmcnative-field">
                                            <label for="nmcnativeTogetherLink">加入他人房间</label>
                                            <input id="nmcnativeTogetherLink" type="text" spellcheck="false" placeholder="粘贴一起听分享链接或房间号">
                                        </div>
                                        <button id="nmcnativeJoinRoom" class="nmcnative-wide-button" type="button">加入房间</button>
                                        <button id="nmcnativeJoinRoomById" type="button" hidden>按房间号加入</button>
                                    </div>
                                </details>

                                <details id="nmcnativeRoomPlaylistDetails" class="nmcnative-sheet">
                                    <summary>房间播放队列</summary>
                                    <div class="nmcnative-sheet-body">
                                        <div class="nmcnative-chat-toolbar">
                                            <span id="nmcnativeTogetherPlaylistState" class="nmcnative-shelf-caption">未加载队列</span>
                                            <button id="nmcnativeRefreshRoomPlaylist" class="nmcnative-btn-mini" type="button">刷新</button>
                                        </div>
                                        <div class="nmcnative-compact-search">
                                            <input id="nmcnativeTogetherPlaylistSearch" type="search" placeholder="筛选房间歌曲..." aria-label="筛选房间歌曲">
                                        </div>
                                        <div id="nmcnativeTogetherPlaylistList" class="nmcnative-track-list" role="listbox" aria-label="一起听房间歌曲">
                                            <p class="nmcnative-list-empty">加入房间后刷新查看</p>
                                        </div>
                                        <select id="nmcnativeTogetherPlaylist" hidden aria-hidden="true">
                                            <option value="">— 刷新房间歌单后选择 —</option>
                                        </select>
                                        <div class="nmcnative-actions">
                                            <button id="nmcnativeAddToRoomPlaylist" type="button">加入当前歌</button>
                                            <button id="nmcnativePlayRoomSong" class="nmcnative-btn-ink" type="button">播放选中曲目</button>
                                        </div>
                                    </div>
                                </details>

                                <details id="nmcnativeTogetherReplyDetails" class="nmcnative-sheet" open>
                                    <summary data-nmcnative-char-template="网易云私信 · {char} 陪聊">网易云私信陪聊</summary>
                                    <div class="nmcnative-sheet-body">
                                        <div class="nmcnative-chat-toolbar">
                                            <span id="nmcnativeTogetherMessageState" class="nmcnative-shelf-caption">选择联系人查看对话</span>
                                            <button id="nmcnativeRefreshTogetherMessages" class="nmcnative-btn-mini" type="button">刷新</button>
                                        </div>
                                        <div id="nmcnativeTogetherMessageContacts" class="nmcnative-contact-list" role="listbox" aria-label="网易云私信联系人">
                                            <p class="nmcnative-list-empty">暂无私信联系人</p>
                                        </div>
                                        <div id="nmcnativeTogetherMessageHistory" class="nmcnative-chat-history" aria-live="polite">
                                            <p class="nmcnative-list-empty">选择联系人加载聊天记录</p>
                                        </div>
                                        <label class="nmcnative-toggle">
                                            <input id="nmcnativeTogetherIncludeLyrics" type="checkbox">
                                            <span>回复时结合正在听的歌词</span>
                                        </label>
                                        <div class="nmcnative-actions">
                                            <button id="nmcnativeGenerateTogetherReply" class="nmcnative-btn-ink" type="button" data-nmcnative-char-template="让 {char} 回复私信">让角色回复私信</button>
                                            <button id="nmcnativeResendTogetherReply" type="button" data-nmcnative-char-template="重发上一条" disabled>重发上一条</button>
                                        </div>
                                        <div id="nmcnativeTogetherMessageLog" class="nmcnative-message-log" aria-live="polite"></div>
                                        <p id="nmcnativeTogetherReplyContext" class="nmcnative-note" hidden></p>
                                    </div>
                                </details>
                            </div>
                        </section>

                        <section class="nmcnative-section" data-nmcnative-panel="account" data-active="false">
                            <div class="nmcnative-settings-seg" role="tablist" aria-label="设置与外观">
                                <button type="button" class="active" data-nmcnative-settings-tab="account" aria-selected="true">账号</button>
                                <button type="button" data-nmcnative-settings-tab="ai" aria-selected="false">副 API</button>
                                <button type="button" data-nmcnative-settings-tab="ui" aria-selected="false">皮肤</button>
                                <button type="button" data-nmcnative-settings-tab="lyrics" aria-selected="false">歌词</button>
                                <button type="button" data-nmcnative-settings-tab="prompts" aria-selected="false">提示词</button>
                            </div>

                            <div class="nmcnative-settings-pane" data-nmcnative-settings-panel="account" data-active="true">
                                <div class="nmcnative-plain-block">
                                    <div class="nmcnative-field">
                                        <label for="nmcnativeAccountSelect">当前账号</label>
                                        <select id="nmcnativeAccountSelect"></select>
                                    </div>
                                    <p id="nmcnativeLoginState" class="nmcnative-status-line">正在读取账号状态...</p>
                                    <div class="nmcnative-actions">
                                        <button id="nmcnativeQrLogin" class="nmcnative-btn-ink" type="button">扫码登录</button>
                                        <button id="nmcnativeCheckStatus" type="button">刷新状态</button>
                                    </div>
                                </div>

                                <div class="nmcnative-sheet-group">
                                    <details class="nmcnative-sheet">
                                        <summary>多账号管理</summary>
                                        <div class="nmcnative-sheet-body">
                                            <div class="nmcnative-actions nmcnative-actions-3">
                                                <button id="nmcnativeAddAccount" type="button">新增账号</button>
                                                <button id="nmcnativeRenameAccount" type="button">修改备注</button>
                                                <button id="nmcnativeDeleteAccount" class="nmcnative-text-danger" type="button">删除</button>
                                            </div>
                                            <button id="nmcnativeLogout" class="nmcnative-wide-button" type="button">退出当前账号</button>
                                        </div>
                                    </details>

                                    <details class="nmcnative-sheet">
                                        <summary>连接信息与后端地址</summary>
                                        <div class="nmcnative-sheet-body">
                                            <div class="nmcnative-meta-kv">
                                                <span>活动槽位：<strong id="nmcnativeActiveLabel">—</strong></span>
                                                <span>目标歌单：<strong id="nmcnativeCurrentPlaylist">未选歌单</strong></span>
                                                <span id="nmcnativeConnectionState" class="nmcnative-connection">正在连接...</span>
                                            </div>
                                            <div class="nmcnative-field">
                                                <label for="nmcnativeBackendUrl">后端地址</label>
                                                <input id="nmcnativeBackendUrl" type="text" spellcheck="false">
                                            </div>
                                        </div>
                                    </details>
                                </div>
                            </div>

                            <div id="nmcnativeSecondaryAiDetails" class="nmcnative-settings-pane" data-nmcnative-settings-panel="ai" data-active="false">
                                <div class="nmcnative-plain-block">
                                    <h4 class="nmcnative-shelf-title">独立副 AI 分流</h4>
                                    <p class="nmcnative-note">可选配置 OpenAI 兼容接口分担挑歌、自动连播选曲、写乐评与回私信任务；失败时自动回退酒馆主 AI。</p>
                                    <div class="nmcnative-toggle-list">
                                        <label class="nmcnative-toggle"><input id="nmcnativeSecondaryAiEnabled" type="checkbox"><span>启用独立副 AI 接口</span></label>
                                    </div>
                                    <div class="nmcnative-grid">
                                        <div class="nmcnative-field nmcnative-field-wide">
                                            <label for="nmcnativeSecondaryAiUrl">API URL</label>
                                            <input id="nmcnativeSecondaryAiUrl" type="url" spellcheck="false" placeholder="https://example.com/v1">
                                        </div>
                                        <div class="nmcnative-field nmcnative-field-wide">
                                            <label for="nmcnativeSecondaryAiKey">API Key</label>
                                            <input id="nmcnativeSecondaryAiKey" type="password" autocomplete="off">
                                        </div>
                                        <div class="nmcnative-field">
                                            <label for="nmcnativeSecondaryAiModel">模型</label>
                                            <input id="nmcnativeSecondaryAiModel" type="text" spellcheck="false" list="nmcnativeSecondaryAiModels" placeholder="模型 ID">
                                            <datalist id="nmcnativeSecondaryAiModels"></datalist>
                                        </div>
                                        <div class="nmcnative-field">
                                            <label for="nmcnativeSecondaryAiMaxTokens">最大长度</label>
                                            <input id="nmcnativeSecondaryAiMaxTokens" type="number" min="64" max="8192" step="64" value="512">
                                        </div>
                                    </div>
                                    <div class="nmcnative-check-pills">
                                        <label class="nmcnative-check-pill"><input id="nmcnativeSecondaryAiPlaylist" type="checkbox"><span>挑歌</span></label>
                                        <label class="nmcnative-check-pill"><input id="nmcnativeSecondaryAiAutoNext" type="checkbox"><span>连播</span></label>
                                        <label class="nmcnative-check-pill"><input id="nmcnativeSecondaryAiComment" type="checkbox"><span>乐评</span></label>
                                        <label class="nmcnative-check-pill"><input id="nmcnativeSecondaryAiPrivate" type="checkbox"><span>私信</span></label>
                                    </div>
                                    <button id="nmcnativeSecondaryAiSave" class="nmcnative-wide-button" type="button">保存并测试副 AI</button>
                                    <p id="nmcnativeSecondaryAiStatus" class="nmcnative-status-line">默认使用酒馆主 AI</p>
                                </div>
                            </div>

                            <div class="nmcnative-settings-pane" data-nmcnative-settings-panel="ui" data-active="false">
                                <div class="nmcnative-fl-block">
                                    <div class="nmcnative-fl-row-head">
                                        <span class="nmcnative-fl-label">主题库</span>
                                        <div class="nmcnative-fl-head-links">
                                            <button id="nmcnativeUiImportPresets" class="nmcnative-link-btn nmcnative-fl-mini-link" type="button" title="导入 JSON 界面方案">导入</button>
                                            <button id="nmcnativeUiExportPresets" class="nmcnative-link-btn nmcnative-fl-mini-link" type="button" title="导出已保存的界面方案" hidden>导出</button>
                                            <button id="nmcnativeUiReset" class="nmcnative-link-btn nmcnative-fl-mini-link" type="button">默认</button>
                                            <button id="nmcnativeUiSaveNewBtn" class="nmcnative-btn-mini nmcnative-fl-save-pill" type="button"><i class="fa-solid fa-plus" aria-hidden="true"></i><span>保存当前</span></button>
                                        </div>
                                    </div>
                                    <div id="nmcnativeUiNameEditor" class="nmcnative-fl-name-editor" hidden>
                                        <input id="nmcnativeUiNameInput" type="text" maxlength="24" spellcheck="false" placeholder="给这套皮肤起个名字..." aria-label="界面美化方案名称">
                                        <button id="nmcnativeUiNameConfirm" class="nmcnative-btn-mini nmcnative-btn-ink" type="button">保存</button>
                                        <button id="nmcnativeUiNameCancel" class="nmcnative-btn-mini" type="button">取消</button>
                                    </div>
                                    <div id="nmcnativeUiPresets" class="nmcnative-theme-gallery" role="radiogroup" aria-label="界面主题列表"></div>
                                    <div id="nmcnativeUiUserActions" class="nmcnative-fl-user-actions" hidden>
                                        <span id="nmcnativeUiUserState" class="nmcnative-fl-user-state"></span>
                                        <div class="nmcnative-fl-user-btns">
                                            <button id="nmcnativeUiUserUpdate" class="nmcnative-btn-mini nmcnative-btn-ink" type="button" hidden>覆盖保存</button>
                                            <button id="nmcnativeUiUserRename" class="nmcnative-btn-mini" type="button">改名</button>
                                            <button id="nmcnativeUiUserDelete" class="nmcnative-btn-mini nmcnative-text-danger" type="button">删除</button>
                                        </div>
                                    </div>
                                    <input id="nmcnativeUiImportFile" type="file" accept=".json,application/json" hidden>
                                </div>

                                <div class="nmcnative-ios-group">
                                    <div class="nmcnative-ios-row">
                                        <span class="nmcnative-ios-label">强调色</span>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeUiAccentHex" class="nmcnative-fl-hex" type="text" maxlength="7" spellcheck="false" value="#FA233B" aria-label="主题强调色值">
                                            <input id="nmcnativeUiAccentColor" class="nmcnative-ios-dot-picker" type="color" value="#fa233b" aria-label="主题强调色">
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <span class="nmcnative-ios-label">面板底色</span>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeUiBgHex" class="nmcnative-fl-hex" type="text" maxlength="7" spellcheck="false" value="#FFFFFF" aria-label="面板底色值">
                                            <input id="nmcnativeUiBgColor" class="nmcnative-ios-dot-picker" type="color" value="#ffffff" aria-label="面板底色">
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <span class="nmcnative-ios-label">文字颜色</span>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeUiInkHex" class="nmcnative-fl-hex" type="text" maxlength="7" spellcheck="false" value="#1D1D1F" aria-label="主文字色值">
                                            <input id="nmcnativeUiInkColor" class="nmcnative-ios-dot-picker" type="color" value="#1d1d1f" aria-label="主文字颜色">
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeUiBgOpacity">不透明度</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeUiBgOpacity" class="nmcnative-fl-range" type="range" min="35" max="100" step="1" value="94">
                                            <span id="nmcnativeUiBgOpacityVal" class="nmcnative-fl-val">94%</span>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeUiBlur">毛玻璃</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeUiBlur" class="nmcnative-fl-range" type="range" min="0" max="40" step="1" value="30">
                                            <span id="nmcnativeUiBlurVal" class="nmcnative-fl-val">30px</span>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeUiRadius">圆角</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeUiRadius" class="nmcnative-fl-range" type="range" min="0" max="32" step="1" value="24">
                                            <span id="nmcnativeUiRadiusVal" class="nmcnative-fl-val">24px</span>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeUiFontPreset">字体</label>
                                        <div class="nmcnative-ios-tail">
                                            <select id="nmcnativeUiFontPreset" class="nmcnative-ios-select">
                                                <option value="system">系统默认</option>
                                                <option value="rounded">圆润幼圆</option>
                                                <option value="song">典雅宋体</option>
                                                <option value="kai">温润楷体</option>
                                                <option value="fangsong">清秀仿宋</option>
                                                <option value="serif">西文衬线</option>
                                                <option value="mono">等宽代码体</option>
                                                <option value="custom">自定义...</option>
                                            </select>
                                        </div>
                                    </div>
                                    <div id="nmcnativeUiCustomFontField" class="nmcnative-ios-row" hidden>
                                        <label class="nmcnative-ios-label" for="nmcnativeUiCustomFont">字体名</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeUiCustomFont" class="nmcnative-ios-inline-input" type="text" maxlength="120" spellcheck="false" placeholder="如：霞鹜文楷, LXGW WenKai">
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <span class="nmcnative-ios-label">背景图</span>
                                        <div class="nmcnative-ios-tail">
                                            <span id="nmcnativeUiWallpaperState" class="nmcnative-note" style="margin:0;">无</span>
                                            <button id="nmcnativeUiWallpaperPick" class="nmcnative-btn-mini" type="button">选图</button>
                                            <button id="nmcnativeUiWallpaperClear" class="nmcnative-btn-mini nmcnative-text-danger" type="button" hidden>清除</button>
                                        </div>
                                        <input id="nmcnativeUiWallpaperFile" type="file" accept="image/*" hidden>
                                    </div>
                                </div>

                                <div class="nmcnative-sheet-group" style="margin-top:0;">
                                    <details class="nmcnative-sheet">
                                        <summary>高级选项与自定义 CSS</summary>
                                        <div class="nmcnative-sheet-body">
                                            <div class="nmcnative-field">
                                                <label for="nmcnativeUiWallpaperUrl">网络背景图链接（https:// 或酒馆 / 路径）</label>
                                                <input id="nmcnativeUiWallpaperUrl" type="text" spellcheck="false" placeholder="https://...">
                                            </div>
                                            <label class="nmcnative-toggle">
                                                <input id="nmcnativeUiSyncBall" type="checkbox" checked>
                                                <span>同步美化桌面迷你悬浮球</span>
                                            </label>
                                            <label class="nmcnative-toggle">
                                                <input id="nmcnativeUiApplyDocked" type="checkbox">
                                                <span>同时应用到酒馆侧栏内嵌面板</span>
                                            </label>
                                            <div class="nmcnative-field">
                                                <label for="nmcnativeUiCustomCss">自定义 CSS（随方案一起保存）</label>
                                                <textarea id="nmcnativeUiCustomCss" class="nmcnative-ui-css-area" rows="3" spellcheck="false" placeholder=".nmcnative-floating-window .nmcnative-disc { border-radius: 50%; }"></textarea>
                                            </div>
                                        </div>
                                    </details>
                                </div>
                            </div>

                            <div class="nmcnative-settings-pane" data-nmcnative-settings-panel="lyrics" data-active="false">
                                <div class="nmcnative-fl-head-bar">
                                    <label class="nmcnative-toggle">
                                        <input id="nmcnativeFloatingLyricsQuick" type="checkbox">
                                        <span>开启悬浮歌词</span>
                                    </label>
                                    <div class="nmcnative-fl-head-actions">
                                        <button id="nmcnativeFlResetPos" class="nmcnative-btn-mini" type="button" title="恢复到底部居中">归位</button>
                                        <button id="nmcnativeFlReset" class="nmcnative-btn-mini" type="button">默认</button>
                                    </div>
                                </div>
                                <label class="nmcnative-toggle" style="margin-top:-6px;">
                                    <input id="nmcnativeFloatingLyricsLock" type="checkbox">
                                    <span>锁定歌词位置（点击穿透，悬停/轻点可解锁）</span>
                                </label>
                                <label class="nmcnative-toggle" style="margin-top:-6px;">
                                    <input id="nmcnativeFloatingLyricsSingleLine" type="checkbox">
                                    <span>单句细胶囊模式（每次只出一句，小尺寸不挡正文）</span>
                                </label>

                                <div class="nmcnative-fl-preview-stage" aria-label="悬浮歌词实时预览">
                                    <div id="nmcnativeLyricsStylePreview" class="nmcnative-fl-preview-card">
                                        <p id="nmcnativeFlPreviewLine" class="nmcnative-float-line">夏夜里的晚风 吹拂着你在我怀中</p>
                                        <p id="nmcnativeFlPreviewSub" class="nmcnative-float-translation">I still remember the neon evening breeze</p>
                                    </div>
                                </div>

                                <div class="nmcnative-fl-block">
                                    <span class="nmcnative-fl-label">内置风格</span>
                                    <div id="nmcnativeFlPresets" class="nmcnative-fl-presets" role="radiogroup" aria-label="悬浮歌词风格预设"></div>
                                </div>

                                <div class="nmcnative-fl-block nmcnative-fl-user-block">
                                    <div class="nmcnative-fl-row-head">
                                        <span class="nmcnative-fl-label">我的方案</span>
                                        <div class="nmcnative-fl-head-links">
                                            <button id="nmcnativeFlImportPresets" class="nmcnative-link-btn nmcnative-fl-mini-link" type="button">导入</button>
                                            <button id="nmcnativeFlExportPresets" class="nmcnative-link-btn nmcnative-fl-mini-link" type="button" hidden>导出</button>
                                            <button id="nmcnativeFlSaveNewBtn" class="nmcnative-btn-mini nmcnative-fl-save-pill" type="button"><i class="fa-solid fa-plus" aria-hidden="true"></i><span>保存当前</span></button>
                                        </div>
                                    </div>
                                    <div id="nmcnativeFlNameEditor" class="nmcnative-fl-name-editor" hidden>
                                        <input id="nmcnativeFlNameInput" type="text" maxlength="24" spellcheck="false" placeholder="输入方案名称..." aria-label="歌词美化方案名称">
                                        <button id="nmcnativeFlNameConfirm" class="nmcnative-btn-mini nmcnative-btn-ink" type="button">保存</button>
                                        <button id="nmcnativeFlNameCancel" class="nmcnative-btn-mini" type="button">取消</button>
                                    </div>
                                    <div id="nmcnativeFlUserPresets" class="nmcnative-fl-presets" role="radiogroup" aria-label="用户保存的歌词美化方案" hidden></div>
                                    <p id="nmcnativeFlUserEmpty" class="nmcnative-fl-user-empty">调好下方颜色或字体后，点「+ 保存当前」存为自己的方案</p>
                                    <div id="nmcnativeFlUserActions" class="nmcnative-fl-user-actions" hidden>
                                        <span id="nmcnativeFlUserState" class="nmcnative-fl-user-state"></span>
                                        <div class="nmcnative-fl-user-btns">
                                            <button id="nmcnativeFlUserUpdate" class="nmcnative-btn-mini nmcnative-btn-ink" type="button" hidden>覆盖保存</button>
                                            <button id="nmcnativeFlUserRename" class="nmcnative-btn-mini" type="button">改名</button>
                                            <button id="nmcnativeFlUserDelete" class="nmcnative-btn-mini nmcnative-text-danger" type="button">删除</button>
                                        </div>
                                    </div>
                                    <input id="nmcnativeFlImportFile" type="file" accept=".json,application/json" hidden>
                                </div>

                                <div class="nmcnative-ios-group">
                                    <div class="nmcnative-ios-row">
                                        <span class="nmcnative-ios-label">主歌词色</span>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeFlPrimaryHex" class="nmcnative-fl-hex" type="text" maxlength="7" spellcheck="false" value="#1D1D1F" aria-label="主歌词色值">
                                            <input id="nmcnativeFlPrimaryColor" class="nmcnative-ios-dot-picker" type="color" value="#1d1d1f" aria-label="主歌词颜色">
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <span class="nmcnative-ios-label">译文 / 副词</span>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeFlSubHex" class="nmcnative-fl-hex" type="text" maxlength="7" spellcheck="false" value="#86868B" aria-label="译文色值">
                                            <input id="nmcnativeFlSubColor" class="nmcnative-ios-dot-picker" type="color" value="#86868b" aria-label="译文与副词颜色">
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <span class="nmcnative-ios-label">底板颜色</span>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeFlBgHex" class="nmcnative-fl-hex" type="text" maxlength="7" spellcheck="false" value="#FFFFFF" aria-label="底板色值">
                                            <input id="nmcnativeFlBgColor" class="nmcnative-ios-dot-picker" type="color" value="#ffffff" aria-label="底板背景颜色">
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeFlBgOpacity">底板不透明度</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeFlBgOpacity" class="nmcnative-fl-range" type="range" min="0" max="100" step="1" value="88">
                                            <span id="nmcnativeFlBgOpacityVal" class="nmcnative-fl-val">88%</span>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeFlBlur">毛玻璃</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeFlBlur" class="nmcnative-fl-range" type="range" min="0" max="32" step="1" value="26">
                                            <span id="nmcnativeFlBlurVal" class="nmcnative-fl-val">26px</span>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeFlFontPreset">字体</label>
                                        <div class="nmcnative-ios-tail">
                                            <select id="nmcnativeFlFontPreset" class="nmcnative-ios-select">
                                                <option value="system">系统默认</option>
                                                <option value="rounded">圆润幼圆</option>
                                                <option value="song">典雅宋体</option>
                                                <option value="kai">温润楷体</option>
                                                <option value="fangsong">清秀仿宋</option>
                                                <option value="serif">西文衬线</option>
                                                <option value="mono">等宽代码体</option>
                                                <option value="custom">自定义...</option>
                                            </select>
                                        </div>
                                    </div>
                                    <div id="nmcnativeFlCustomFontField" class="nmcnative-ios-row" hidden>
                                        <label class="nmcnative-ios-label" for="nmcnativeFlCustomFont">字体名</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeFlCustomFont" class="nmcnative-ios-inline-input" type="text" maxlength="120" spellcheck="false" placeholder="如：霞鹜文楷, LXGW WenKai">
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeFlTextEffect">文字特效</label>
                                        <div class="nmcnative-ios-tail">
                                            <select id="nmcnativeFlTextEffect" class="nmcnative-ios-select">
                                                <option value="none">无特效</option>
                                                <option value="shadow">立体阴影</option>
                                                <option value="stroke">清晰描边</option>
                                                <option value="glow">霓虹发光</option>
                                            </select>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeFlFontWeight">字重</label>
                                        <div class="nmcnative-ios-tail">
                                            <select id="nmcnativeFlFontWeight" class="nmcnative-ios-select">
                                                <option value="400">常规 (400)</option>
                                                <option value="500">适中 (500)</option>
                                                <option value="600">半粗 (600)</option>
                                                <option value="700">加粗 (700)</option>
                                            </select>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeFlTextAlign">对齐</label>
                                        <div class="nmcnative-ios-tail">
                                            <select id="nmcnativeFlTextAlign" class="nmcnative-ios-select">
                                                <option value="center">居中</option>
                                                <option value="left">靠左</option>
                                                <option value="right">靠右</option>
                                            </select>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeFlFontSize">字号</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeFlFontSize" class="nmcnative-fl-range" type="range" min="13" max="32" step="1" value="16">
                                            <span id="nmcnativeFlFontSizeVal" class="nmcnative-fl-val">16px</span>
                                        </div>
                                    </div>
                                    <div class="nmcnative-ios-row">
                                        <label class="nmcnative-ios-label" for="nmcnativeFlMaxWidth">最大宽度</label>
                                        <div class="nmcnative-ios-tail">
                                            <input id="nmcnativeFlMaxWidth" class="nmcnative-fl-range" type="range" min="280" max="760" step="10" value="420">
                                            <span id="nmcnativeFlMaxWidthVal" class="nmcnative-fl-val">420px</span>
                                        </div>
                                    </div>
                                </div>

                                <label class="nmcnative-toggle">
                                    <input id="nmcnativeFlShowBorder" type="checkbox" checked>
                                    <span>显示底板描边与阴影（不透明度 0% 时自动无框）</span>
                                </label>
                            </div>

                            <div class="nmcnative-settings-pane" data-nmcnative-settings-panel="prompts" data-active="false">
                                <div class="nmcnative-plain-block">
                                    <h4 class="nmcnative-shelf-title">语气风格</h4>
                                    <div class="nmcnative-field">
                                        <select id="nmcnativePromptGroup" aria-label="选择语气方案"></select>
                                    </div>
                                    <p id="nmcnativePromptGroupSummary" class="nmcnative-note">完全顺应角色原本性格与亲疏分寸，不额外加戏，适合绝大多数角色卡。</p>
                                </div>

                                <div class="nmcnative-hairline"></div>

                                <div class="nmcnative-plain-block">
                                    <div class="nmcnative-shelf-head">
                                        <h4 class="nmcnative-shelf-title">功能模板</h4>
                                        <button id="nmcnativePromptReset" class="nmcnative-link-btn" type="button">恢复默认</button>
                                    </div>
                                    <div class="nmcnative-field">
                                        <select id="nmcnativePromptKey" aria-label="选择要查看或修改的功能"></select>
                                    </div>
                                    <p id="nmcnativePromptDescription" class="nmcnative-note"></p>
                                    <textarea id="nmcnativePromptText" class="nmcnative-prompt-text" rows="8" spellcheck="false" aria-label="提示词内容"></textarea>
                                    <p id="nmcnativePromptVars" class="nmcnative-note"></p>
                                    <p id="nmcnativePromptState" class="nmcnative-status-line"></p>
                                </div>

                                <div class="nmcnative-sheet-group">
                                    <details class="nmcnative-sheet">
                                        <summary>方案管理与导入导出</summary>
                                        <div class="nmcnative-sheet-body">
                                            <div class="nmcnative-actions nmcnative-actions-3">
                                                <button id="nmcnativePromptGroupNew" type="button">新建副本</button>
                                                <button id="nmcnativePromptGroupRename" type="button">重命名</button>
                                                <button id="nmcnativePromptGroupDelete" class="nmcnative-text-danger" type="button">删除</button>
                                            </div>
                                            <div class="nmcnative-actions nmcnative-actions-3">
                                                <button id="nmcnativePromptExport" type="button">导出当前</button>
                                                <button id="nmcnativePromptExportAll" type="button">导出全部</button>
                                                <button id="nmcnativePromptImport" class="nmcnative-btn-ink" type="button">导入</button>
                                            </div>
                                            <input id="nmcnativePromptImportFile" type="file" accept=".json,application/json" hidden>
                                        </div>
                                    </details>
                                </div>
                            </div>
                        </section>
                    </div>

                    <nav class="nmcnative-tabbar" role="tablist" aria-label="Netease Music Companion">
                        <button id="nmcnativeTabPlayer" class="nmcnative-tab-button active" type="button" data-nmcnative-tab="player">
                            <i class="fa-solid fa-play" aria-hidden="true"></i>
                            <span>播放</span>
                        </button>
                        <button id="nmcnativeTabDiscover" class="nmcnative-tab-button" type="button" data-nmcnative-tab="discover">
                            <i class="fa-regular fa-compass" aria-hidden="true"></i>
                            <span>发现</span>
                        </button>
                        <button id="nmcnativeTabPlaylists" class="nmcnative-tab-button" type="button" data-nmcnative-tab="playlists">
                            <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i>
                            <span>挑歌</span>
                        </button>
                        <button id="nmcnativeTabTogether" class="nmcnative-tab-button" type="button" data-nmcnative-tab="together">
                            <i class="fa-solid fa-headphones" aria-hidden="true"></i>
                            <span>一起听</span>
                        </button>
                        <button id="nmcnativeTabAccount" class="nmcnative-tab-button" type="button" data-nmcnative-tab="account">
                            <i class="fa-solid fa-gear" aria-hidden="true"></i>
                            <span>设置</span>
                        </button>
                    </nav>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;
}

function isFloatingWindowOpen() {
    const win = element('nmcnativeFloatingWindow');
    return Boolean(win && !win.hidden);
}

function applyFloatingWindowPosition(node) {
    const position = extension_settings[EXTENSION_KEY]?.floatingWindowPosition;
    if (!position) {
        node.style.left = '';
        node.style.top = '';
        node.style.right = '';
        node.classList.remove('nmcnative-win-placed');
        return;
    }
    const viewport = floatingViewportSize();
    const width = Math.min(node.offsetWidth || 392, viewport.width);
    const height = Math.min(node.offsetHeight || 520, viewport.height);
    const maxX = Math.max(8, viewport.width - width - 8);
    const maxY = Math.max(8, viewport.height - Math.min(height, 120));
    node.style.right = 'auto';
    node.style.left = `${Math.min(Math.max(8, position.x), maxX)}px`;
    node.style.top = `${Math.min(Math.max(8, position.y), maxY)}px`;
    node.classList.add('nmcnative-win-placed');
}

function ensureFloatingWindow() {
    let win = element('nmcnativeFloatingWindow');
    if (win) {
        return win;
    }
    win = document.createElement('div');
    win.id = 'nmcnativeFloatingWindow';
    win.className = 'nmcnative-floating-window';
    win.dataset.nmcTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    win.hidden = true;
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-label', '网易云音乐悬浮窗');
    win.innerHTML = `
        <div id="nmcnativeFloatingWinBar" class="nmcnative-win-bar">
            <div class="nmcnative-brand">
                <h3>Music</h3>
                <span class="nmcnative-brand-sub">网易云</span>
            </div>
            <div class="nmcnative-header-tail">
                <span id="nmcnativeStatusDot" class="nmcnative-status-dot" aria-label="登录状态"></span>
                <span id="nmcnativeHeaderStatus" class="nmcnative-header-status" data-online="false">未登录</span>
                <button id="nmcnativeFloatingLogsBtn" class="nmcnative-theme-toggle nmcnative-log-toggle" type="button" title="运行日志" aria-label="运行日志"><i class="fa-solid fa-clipboard-list" aria-hidden="true"></i><span class="nmcnative-log-badge" data-nmcnative-log-badge hidden>0</span></button>
                <button id="nmcnativeThemeToggle" class="nmcnative-theme-toggle" type="button" title="切换到黑夜模式" aria-label="切换到黑夜模式" aria-pressed="false"><i class="fa-solid fa-moon" aria-hidden="true"></i></button>
                <button id="nmcnativeCloseFloatingBtn" class="nmcnative-win-close" type="button" title="收起悬浮窗" aria-label="收起悬浮窗"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
            </div>
        </div>
        <div id="nmcnativeFloatingBodyHost" class="nmcnative-win-body"></div>
    `;
    document.body.append(win);
    win.querySelector('#nmcnativeFloatingLogsBtn')?.addEventListener('click', () => {
        void openLogWindow();
    });
    updateLogBadges();

    const bar = win.querySelector('#nmcnativeFloatingWinBar');
    let drag = null;
    bar.addEventListener('pointerdown', event => {
        if (event.button !== 0 || event.target.closest('button')) {
            return;
        }
        const rect = win.getBoundingClientRect();
        drag = { id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top };
        bar.setPointerCapture(event.pointerId);
        win.classList.add('nmcnative-win-dragging');
        event.preventDefault();
    });
    bar.addEventListener('pointermove', event => {
        if (!drag || drag.id !== event.pointerId) {
            return;
        }
        extension_settings[EXTENSION_KEY].floatingWindowPosition = {
            x: Math.round(event.clientX - drag.dx),
            y: Math.round(event.clientY - drag.dy),
        };
        applyFloatingWindowPosition(win);
    });
    const endDrag = event => {
        if (!drag || drag.id !== event.pointerId) {
            return;
        }
        drag = null;
        win.classList.remove('nmcnative-win-dragging');
        saveSettingsDebounced();
    };
    bar.addEventListener('pointerup', endDrag);
    bar.addEventListener('pointercancel', endDrag);
    bar.addEventListener('dblclick', event => {
        if (event.target.closest('button')) {
            return;
        }
        extension_settings[EXTENSION_KEY].floatingWindowPosition = null;
        applyFloatingWindowPosition(win);
        saveSettingsDebounced();
    });

    win.querySelector('#nmcnativeThemeToggle')?.addEventListener('click', event => {
        event.stopPropagation();
        const current = win.dataset.nmcTheme;
        applyUiTheme(current === 'dark' ? 'light' : 'dark');
    });
    win.querySelector('#nmcnativeCloseFloatingBtn')?.addEventListener('click', event => {
        event.stopPropagation();
        setFloatingWindowOpen(false);
    });

    applyUiTheme(extension_settings[EXTENSION_KEY]?.uiTheme, { persist: false });
    return win;
}

function applyFloatingBallPosition(node) {
    const position = extension_settings[EXTENSION_KEY]?.floatingBallPosition;
    if (!position) {
        node.style.left = '';
        node.style.top = '';
        node.style.right = '';
        node.style.bottom = '';
        node.classList.remove('nmcnative-ball-placed');
        return;
    }
    const viewport = floatingViewportSize();
    const width = node.offsetWidth || 136;
    const height = node.offsetHeight || 42;
    const maxX = Math.max(6, viewport.width - width - 6);
    const maxY = Math.max(6, viewport.height - height - 6);
    node.style.right = 'auto';
    node.style.bottom = 'auto';
    node.style.left = `${Math.min(Math.max(6, position.x), maxX)}px`;
    node.style.top = `${Math.min(Math.max(6, position.y), maxY)}px`;
    node.classList.add('nmcnative-ball-placed');
}

function ensureFloatingBall() {
    let ball = element('nmcnativeFloatingBall');
    if (ball) {
        return ball;
    }
    ball = document.createElement('div');
    ball.id = 'nmcnativeFloatingBall';
    ball.className = 'nmcnative-floating-ball';
    ball.dataset.nmcTheme = extension_settings[EXTENSION_KEY]?.uiTheme === 'dark' ? 'dark' : 'light';
    ball.dataset.playing = 'false';
    ball.dataset.windowOpen = 'false';
    ball.hidden = true;
    ball.innerHTML = `
        <button id="nmcnativeFloatingBallOpen" class="nmcnative-ball-main" type="button" title="打开/收起网易云音乐悬浮窗" aria-label="打开网易云音乐悬浮窗">
            <span id="nmcnativeBallCover" class="nmcnative-ball-cover" aria-hidden="true"><i class="fa-solid fa-music"></i></span>
            <span id="nmcnativeBallTitle" class="nmcnative-ball-title">网易云</span>
            <span class="nmcnative-ball-eq" aria-hidden="true"><i></i><i></i><i></i></span>
        </button>
        <button id="nmcnativeFloatingBallPlay" class="nmcnative-ball-play" type="button" title="播放/暂停" aria-label="播放/暂停" hidden>
            <i class="fa-solid fa-play" aria-hidden="true"></i>
        </button>
    `;
    document.body.append(ball);

    let drag = null;
    let suppressClick = false;
    ball.addEventListener('pointerdown', event => {
        if (event.button !== 0 || event.target.closest('#nmcnativeFloatingBallPlay')) {
            return;
        }
        const rect = ball.getBoundingClientRect();
        drag = {
            id: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            dx: event.clientX - rect.left,
            dy: event.clientY - rect.top,
            moved: false,
        };
    });
    ball.addEventListener('pointermove', event => {
        if (!drag || drag.id !== event.pointerId) {
            return;
        }
        const dragThreshold = event.pointerType === 'touch' ? 9 : 5;
        if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > dragThreshold) {
            drag.moved = true;
            suppressClick = true;
            ball.setPointerCapture(event.pointerId);
            ball.classList.add('nmcnative-ball-dragging');
        }
        if (drag.moved) {
            extension_settings[EXTENSION_KEY].floatingBallPosition = {
                x: Math.round(event.clientX - drag.dx),
                y: Math.round(event.clientY - drag.dy),
            };
            applyFloatingBallPosition(ball);
        }
    });
    const endBallDrag = event => {
        if (!drag || drag.id !== event.pointerId) {
            return;
        }
        const wasMoved = drag.moved;
        drag = null;
        ball.classList.remove('nmcnative-ball-dragging');
        if (wasMoved) {
            saveSettingsDebounced();
            window.setTimeout(() => {
                suppressClick = false;
            }, 60);
        }
    };
    ball.addEventListener('pointerup', endBallDrag);
    ball.addEventListener('pointercancel', endBallDrag);

    ball.querySelector('#nmcnativeFloatingBallOpen')?.addEventListener('click', event => {
        if (suppressClick) {
            event.preventDefault();
            event.stopPropagation();
            suppressClick = false;
            return;
        }
        toggleFloatingWindow();
    });
    ball.querySelector('#nmcnativeFloatingBallPlay')?.addEventListener('click', event => {
        event.stopPropagation();
        const audio = element('nmcnativePlayerAudio');
        if (!audio?.src) {
            toggleFloatingWindow();
            return;
        }
        if (audio.paused) {
            void audio.play().catch(error => setMessage(error?.message || '播放失败', 'error'));
        } else {
            audio.pause();
        }
    });

    applyFloatingBallPosition(ball);
    return ball;
}

function syncPanelMounting() {
    const core = element('nmcnativeAppCore');
    const dockedHost = element('nmcnativeDockedHost');
    const dockedNotice = element('nmcnativeDockedNotice');
    const openLabel = element('nmcnativeOpenFloatingLabel');
    if (!core || !dockedHost) {
        return;
    }
    const wantOpen = extension_settings[EXTENSION_KEY]?.floatingWindowOpen === true;
    const inlineEnabled = extension_settings[EXTENSION_KEY]?.inlinePanel !== false;
    const win = ensureFloatingWindow();
    const floatHost = element('nmcnativeFloatingBodyHost');

    if (wantOpen && floatHost) {
        if (core.parentElement !== floatHost) {
            floatHost.append(core);
        }
        win.hidden = false;
        applyFloatingWindowPosition(win);
        dockedHost.hidden = true;
        if (dockedNotice) {
            dockedNotice.hidden = false;
        }
        if (openLabel) {
            openLabel.textContent = '收起音乐悬浮窗';
        }
    } else {
        win.hidden = true;
        if (core.parentElement !== dockedHost) {
            dockedHost.append(core);
        }
        dockedHost.hidden = !inlineEnabled;
        if (dockedNotice) {
            dockedNotice.hidden = true;
        }
        if (openLabel) {
            openLabel.textContent = '打开音乐悬浮窗';
        }
    }
    updateExternalPlayerWidgets();
}

function setFloatingWindowOpen(open, { persist = true } = {}) {
    if (extension_settings[EXTENSION_KEY]) {
        extension_settings[EXTENSION_KEY].floatingWindowOpen = Boolean(open);
        if (persist) {
            saveSettingsDebounced();
        }
    }
    syncPanelMounting();
    if (open && extension_settings[EXTENSION_KEY]?.activeTab === 'together') {
        renderTogetherVisibility({ logIssue: true });
        if (canRunTogetherRequests()) {
            startMessagePolling();
            if (state.inTogetherRoom) {
                startTogetherPolling();
            }
        }
    }
}

function toggleFloatingWindow() {
    setFloatingWindowOpen(!isFloatingWindowOpen());
}

function syncFloatingBall() {
    const enabled = shouldShowFloatingBall(extension_settings[EXTENSION_KEY]);
    if (!enabled) {
        const existing = element('nmcnativeFloatingBall');
        if (existing) {
            existing.hidden = true;
        }
        return;
    }
    const ball = ensureFloatingBall();
    ball.hidden = false;
    applyFloatingBallPosition(ball);
    updateExternalPlayerWidgets();
}

function bindInteractiveActivate(node, handler) {
    node.addEventListener('click', handler);
    node.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            handler(event);
        }
    });
}

function createQrEntryButton() {
    let btn = element('nmcnativeQrEntryBtn');
    if (btn) {
        return btn;
    }
    btn = document.createElement('div');
    btn.id = 'nmcnativeQrEntryBtn';
    btn.className = 'qr--button menu_button interactable nmcnative-qr-entry';
    btn.tabIndex = 0;
    btn.setAttribute('role', 'button');
    btn.title = '打开/收起网易云音乐悬浮窗';
    btn.innerHTML = `
        <i class="fa-solid fa-music" aria-hidden="true"></i>
        <span class="nmcnative-qr-label">网易云</span>
        <span class="nmcnative-qr-live" aria-hidden="true"></span>
    `;
    bindInteractiveActivate(btn, event => {
        event.stopPropagation();
        toggleFloatingWindow();
    });
    return btn;
}

function syncQrBarEntry() {
    if (state.qrSyncing) {
        return;
    }
    state.qrSyncing = true;
    try {
        const enabled = extension_settings[EXTENSION_KEY]?.qrBarEntry !== false;
        if (!enabled) {
            if (state.qrObserver) {
                state.qrObserver.disconnect();
                state.qrObserver = null;
            }
            element('nmcnativeQrEntryBtn')?.remove();
            element('nmcnativeQrFallbackBar')?.remove();
            return;
        }

        const qrBar = document.getElementById('qr--bar');
        const sendForm = document.getElementById('send_form');
        const btn = createQrEntryButton();
        const qrBarVisible = Boolean(
            qrBar
            && window.getComputedStyle(qrBar).display !== 'none'
            && !qrBar.hidden,
        );

        if (qrBarVisible) {
            element('nmcnativeQrFallbackBar')?.remove();
            const host = qrBar.querySelector('.qr--buttons') || qrBar;
            if (btn.parentElement !== host) {
                host.append(btn);
            }
            if (!state.qrObserver) {
                state.qrObserver = new MutationObserver(() => {
                    if (!element('nmcnativeQrEntryBtn')?.isConnected) {
                        syncQrBarEntry();
                    }
                });
                state.qrObserver.observe(qrBar, { childList: true, subtree: true });
            }
        } else if (sendForm) {
            let fallback = element('nmcnativeQrFallbackBar');
            if (!fallback) {
                fallback = document.createElement('div');
                fallback.id = 'nmcnativeQrFallbackBar';
                fallback.className = 'qr--bar nmcnative-qr-fallback-bar';
                sendForm.prepend(fallback);
            }
            if (btn.parentElement !== fallback) {
                fallback.append(btn);
            }
        }
    } finally {
        state.qrSyncing = false;
    }
}

function syncWandMenuEntry() {
    const enabled = extension_settings[EXTENSION_KEY]?.wandMenuEntry !== false;
    if (!enabled) {
        element('nmcnativeWandMenuItem')?.remove();
        return;
    }
    const menu = document.getElementById('extensionsMenu');
    if (!menu) {
        return;
    }
    let item = element('nmcnativeWandMenuItem');
    if (!item) {
        item = document.createElement('div');
        item.id = 'nmcnativeWandMenuItem';
        item.className = 'list-group-item flex-container flexGap5 interactable nmcnative-wand-item';
        item.tabIndex = 0;
        item.setAttribute('role', 'button');
        item.innerHTML = `
            <div class="fa-solid fa-music extensionsMenuExtensionButton" aria-hidden="true"></div>
            <span>网易云音乐</span>
        `;
        bindInteractiveActivate(item, event => {
            event.stopPropagation();
            setFloatingWindowOpen(true);
            if (window.jQuery) {
                window.jQuery('#extensionsMenu').hide();
            } else {
                menu.style.display = 'none';
            }
        });
    }
    if (item.parentElement !== menu) {
        menu.append(item);
    }
}

function updateExternalPlayerWidgets() {
    const audio = element('nmcnativePlayerAudio');
    const playing = Boolean(audio?.src && !audio.paused);
    const song = state.playerSong;
    const winOpen = isFloatingWindowOpen();

    const ball = element('nmcnativeFloatingBall');
    if (ball) {
        ball.dataset.playing = String(playing);
        ball.dataset.hasSong = String(Boolean(song));
        ball.dataset.windowOpen = String(winOpen);
        const titleEl = element('nmcnativeBallTitle');
        if (titleEl) {
            titleEl.textContent = song?.name || '网易云';
        }
        const coverKey = `${song?.id || ''}|${song?.coverUrl || ''}`;
        if (ball.dataset.coverKey !== coverKey) {
            ball.dataset.coverKey = coverKey;
            renderArtworkSlot(element('nmcnativeBallCover'), song?.coverUrl, 'fa-music');
        }
        const playBtn = element('nmcnativeFloatingBallPlay');
        if (playBtn) {
            playBtn.hidden = !audio?.src;
            playBtn.title = playing ? '暂停' : '播放';
            playBtn.setAttribute('aria-label', playBtn.title);
            playBtn.innerHTML = `<i class="fa-solid ${playing ? 'fa-pause' : 'fa-play'}" aria-hidden="true"></i>`;
        }
    }

    const qrBtn = element('nmcnativeQrEntryBtn');
    if (qrBtn) {
        qrBtn.dataset.playing = String(playing);
        qrBtn.dataset.windowOpen = String(winOpen);
        qrBtn.title = song?.name
            ? `网易云音乐 · ${song.name}${playing ? '（播放中）' : ''}`
            : '打开/收起网易云音乐悬浮窗';
    }

    const lyricsPanelBtn = document.querySelector('#nmcnativeFloatingLyricsPanel [data-float-action="panel"]');
    if (lyricsPanelBtn) {
        lyricsPanelBtn.setAttribute('aria-pressed', String(winOpen));
    }
}

function syncExternalEntries() {
    const settings = extension_settings[EXTENSION_KEY] || {};
    const optBall = element('nmcnativeOptFloatingBall');
    const optQr = element('nmcnativeOptQrEntry');
    const optWand = element('nmcnativeOptWandEntry');
    const optInline = element('nmcnativeOptInlinePanel');
    if (optBall) {
        optBall.checked = settings.floatingBall !== false;
    }
    if (optQr) {
        optQr.checked = settings.qrBarEntry !== false;
    }
    if (optWand) {
        optWand.checked = settings.wandMenuEntry !== false;
    }
    if (optInline) {
        optInline.checked = settings.inlinePanel !== false;
    }
    ensureFloatingWindow();
    syncPanelMounting();
    syncFloatingBall();
    syncQrBarEntry();
    syncWandMenuEntry();
    if (!state.windowResizeBound) {
        state.windowResizeBound = true;
        const relayoutFloating = () => {
            const win = element('nmcnativeFloatingWindow');
            if (win && !win.hidden) {
                applyFloatingWindowPosition(win);
            }
            const ball = element('nmcnativeFloatingBall');
            if (ball && !ball.hidden) {
                applyFloatingBallPosition(ball);
            }
            const lyrics = element('nmcnativeFloatingLyricsPanel');
            if (lyrics && !lyrics.hidden) {
                applyFloatingLyricsPosition(lyrics);
            }
        };
        window.addEventListener('resize', relayoutFloating);
        window.addEventListener('orientationchange', () => window.setTimeout(relayoutFloating, 250));
        window.visualViewport?.addEventListener('resize', relayoutFloating);
    }
}

function cleanupExternalEntries() {
    if (state.qrObserver) {
        state.qrObserver.disconnect();
        state.qrObserver = null;
    }
    if (state.floatingLyricsCleanup) {
        state.floatingLyricsCleanup();
        state.floatingLyricsCleanup = null;
    }
    element('nmcnativeQrEntryBtn')?.remove();
    element('nmcnativeQrFallbackBar')?.remove();
    element('nmcnativeWandMenuItem')?.remove();
    element('nmcnativeFloatingBall')?.remove();
    element('nmcnativeFloatingWindow')?.remove();
    element('nmcnativeFloatingLyricsPanel')?.remove();
    element('nmcnativeLogWindow')?.remove();
    element('nmcnativeJsonRetryDialog')?.remove();
    element('nmcnativeUserCustomCss')?.remove();
}

function updateActiveLabel() {
    setText('nmcnativeActiveLabel', `${accountName(state.activeAccountId)}${state.activeAccountId ? ` (${state.activeAccountId})` : ''}`);
}

function initializeCollapsibleDrawer() {
    const header = element('nmcnativeDrawerHeader');
    const content = header?.closest('.inline-drawer')?.querySelector(':scope > .inline-drawer-content');
    const icon = header?.querySelector('.inline-drawer-icon');
    if (!header || !content || !icon) {
        return;
    }

    const storageKey = 'netease-music-companion-native-drawer-open';
    let initiallyOpen = false;
    try {
        initiallyOpen = localStorage.getItem(storageKey) === 'true';
    } catch {
        // Local storage can be unavailable in restricted browser contexts.
    }

    const applyExpandedState = expanded => {
        header.setAttribute('aria-expanded', String(expanded));
        if (expanded) {
            content.style.display = 'block';
            icon.classList.remove('down', 'fa-circle-chevron-down');
            icon.classList.add('up', 'fa-circle-chevron-up');
        } else {
            content.style.display = 'none';
            icon.classList.remove('up', 'fa-circle-chevron-up');
            icon.classList.add('down', 'fa-circle-chevron-down');
        }
    };

    applyExpandedState(initiallyOpen);
    header.addEventListener('click', event => {
        if (event.target.closest?.('#nmcnativeThemeToggle')) {
            return;
        }
        window.setTimeout(() => {
            const expanded = window.getComputedStyle(content).display !== 'none';
            header.setAttribute('aria-expanded', String(expanded));
            try {
                localStorage.setItem(storageKey, String(expanded));
            } catch {
                // Keep the drawer usable even if persistence is unavailable.
            }
        }, 500);
    });
    header.addEventListener('keydown', event => {
        if (event.target.closest?.('#nmcnativeThemeToggle')) {
            return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            header.click();
        }
    });
}

function bindEvents() {
    initializeCollapsibleDrawer();
    bindCharacterNameEvents();
    bindPromptEditorEvents();
    renderPromptEditor();
    bindFloatingLyricsStyleEvents();
    renderFloatingLyricsStyleControls();
    bindUiThemeStyleEvents();
    renderUiThemeStyleControls();
    const openFloatingBtn = element('nmcnativeOpenFloatingBtn');
    if (openFloatingBtn) {
        bindInteractiveActivate(openFloatingBtn, () => toggleFloatingWindow());
    }
    const openLogsBtn = element('nmcnativeOpenLogsBtn');
    if (openLogsBtn) {
        bindInteractiveActivate(openLogsBtn, () => void openLogWindow());
    }
    updateLogBadges();
    const dockBackBtn = element('nmcnativeDockBackBtn');
    if (dockBackBtn) {
        bindInteractiveActivate(dockBackBtn, () => setFloatingWindowOpen(false));
    }
    element('nmcnativeOptFloatingBall')?.addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].floatingBall = event.target.checked;
        saveSettingsDebounced();
        syncFloatingBall();
    });
    element('nmcnativeOptQrEntry')?.addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].qrBarEntry = event.target.checked;
        saveSettingsDebounced();
        syncQrBarEntry();
    });
    element('nmcnativeOptWandEntry')?.addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].wandMenuEntry = event.target.checked;
        saveSettingsDebounced();
        syncWandMenuEntry();
    });
    element('nmcnativeOptInlinePanel')?.addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].inlinePanel = event.target.checked;
        saveSettingsDebounced();
        syncPanelMounting();
    });
    document.querySelectorAll('[data-nmcnative-tab]').forEach(button => {
        button.addEventListener('click', () => activateTab(button.dataset.nmcnativeTab, { userInitiated: true }));
    });
    document.querySelectorAll('.nmcnative-playlist-shelf').forEach(shelf => {
        shelf.addEventListener('wheel', event => {
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && shelf.scrollWidth > shelf.clientWidth) {
                event.preventDefault();
                shelf.scrollLeft += event.deltaY;
            }
        }, { passive: false });
    });
    element('nmcnativeQuickQrLogin')?.addEventListener('click', () => {
        void withBusy('正在生成二维码...', () => showQrLogin());
    });
    document.querySelectorAll('[data-nmcnative-player-source]').forEach(button => {
        button.addEventListener('click', () => {
            const source = button.dataset.nmcnativePlayerSource;
            activatePlayerSource(source);
            if ((source === 'playlist' || source === 'tracks')
                && element('nmcnativePlayerPlaylist')?.value
                && state.playerPlaylistTracks.length === 0) {
                void withBusy('正在读取歌单歌曲...', () => loadPlayerPlaylistTracks({ autoplay: false }));
            }
        });
    });
    element('nmcnativePlaylistDrawerToggle')?.addEventListener('click', () => {
        togglePlaylistDrawer();
    });
    element('nmcnativeClosePlaylistDrawer')?.addEventListener('click', () => {
        setPlaylistDrawerOpen(false);
    });
    element('nmcnativeBackToPlaylists')?.addEventListener('click', () => {
        if (state.tracksOrigin === 'discover') {
            activateTab('discover', { userInitiated: true });
            return;
        }
        activatePlayerSource('playlist');
    });
    element('nmcnativeRefreshPlayerPlaylists')?.addEventListener('click', () => {
        void withBusy('正在刷新歌单...', async () => {
            await refreshPlayerPlaylists();
            setMessage(`已刷新 ${state.playerPlaylists.length} 个歌单。`, 'success');
        });
    });
    element('nmcnativeTogetherMode').addEventListener('change', event => {
        const nextMode = event.target.value === 'native' ? 'native' : 'local';
        extension_settings[EXTENSION_KEY].togetherCreationMode = nextMode;
        saveSettingsDebounced();
        void withBusy(
            '正在切换一起听模式...',
            async () => {
                if (nextMode === 'local') {
                    await api('/together/native/stop', { method: 'POST', body: {} }).catch(() => {});
                }
                await refreshNativeServiceState({ start: nextMode === 'native' });
                await refreshTogetherState().catch(() => {});
                renderTogetherVisibility({ logIssue: true });
            },
        ).then(() => {
            if (state.inTogetherRoom && canRunTogetherRequests()) {
                startTogetherPolling();
            } else {
                stopTogetherPolling();
            }
        });
    });
    element('nmcnativeBackendUrl').addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].backendUrl = event.target.value.trim() || DEFAULT_BACKEND;
        saveSettingsDebounced();
        void refreshStatus();
    });

    element('nmcnativeAccountSelect').addEventListener('change', () => {
        const select = element('nmcnativeAccountSelect');
        const button = element('nmcnativeDeleteAccount');
        if (state.busy) {
            select.value = state.activeAccountId;
            setMessage('当前有任务正在执行，请稍后再切换账号。', 'info');
            return;
        }
        const chosen = select.value;
        if (button) {
            button.disabled = !chosen || state.accounts.length <= 1;
        }
        if (chosen && chosen !== state.activeAccountId) {
            void withBusy('正在切换账号...', switchAccount).then(() => {
                if (select.value !== state.activeAccountId) {
                    select.value = state.activeAccountId;
                    renderAccounts();
                }
            });
        }
    });

    element('nmcnativeDeleteAccount').addEventListener('click', () => {
        void withBusy('正在删除账号...', async () => {
            const accountId = element('nmcnativeAccountSelect').value;
            if (!accountId) {
                throw new Error('请先选择要删除的账号');
            }
            if (state.accounts.length <= 1) {
                throw new Error('不能删除唯一账号');
            }
            const label = accountName(accountId);
            if (!confirm(`确定删除账号 ${label}？`)) {
                return;
            }
            const deletingActive = accountId === state.activeAccountId;
            if (deletingActive) {
                state.accountEpoch += 1; resetHeartbeatState();
            }
            const removed = await api('/remove-account', { method: 'POST', body: { accountId } });
            clearCommentedSongsForAccount(accountId);
            if (deletingActive) {
                state.activeAccountId = String(removed?.activeAccountId || '');
                state.activeAccountUid = '';
                closeQrPanel();
                stopTogetherPolling();
                resetTogetherPanel();
                resetTogetherMessageState();
                resetPlaylistControls();
            }
            const status = await refreshStatus({ silent: true, accountId: state.activeAccountId || undefined });
            if (deletingActive) {
                const tasks = [refreshCurrentPlaylist()];
                if (status.loggedIn) {
                    tasks.push(refreshPlaylists(), refreshPlayerPlaylists());
                }
                if (canRunTogetherRequests()) {
                    tasks.push(refreshTogetherState(), refreshTogetherMessageContacts());
                }
                await Promise.allSettled(tasks);
            }
            setMessage(
                deletingActive
                    ? `账号 ${label} 已删除，已自动切换到 ${accountName(state.activeAccountId)}。`
                    : `账号 ${label} 已删除。`,
                'success',
            );
        });
    });
    element('nmcnativeRenameAccount').addEventListener('click', () => {
        void withBusy('正在重命名账号...', async () => {
            const accountId = element('nmcnativeAccountSelect').value;
            const label = window.prompt('新的账号标签', accountName(accountId))?.trim();
            if (!label) {
                return;
            }
            await api('/rename-account', { method: 'POST', body: { accountId, label } });
            await refreshStatus({ silent: true, accountId: state.activeAccountId || undefined });
            setMessage('账号标签已更新。', 'success');
        });
    });
    element('nmcnativeAddAccount').addEventListener('click', () => {
        void withBusy('正在添加账号...', async () => {
            const accountId = window.prompt('账号 ID（1-32 位字母、数字或下划线）')?.trim();
            if (!accountId) {
                return;
            }
            const label = window.prompt(`账号标签，例如：${activeCharacterName()}小号`)?.trim();
            if (!label) {
                throw new Error('账号标签不能为空');
            }
            state.accountEpoch += 1; resetHeartbeatState();
            await api('/add-account', { method: 'POST', body: { accountId, label, activate: true } });
            state.activeAccountId = accountId;
            state.activeAccountUid = '';
            closeQrPanel();
            stopTogetherPolling();
            resetTogetherPanel();
            resetTogetherMessageState();
            resetPlaylistControls();
            renderCurrentPlaylist(null);
            await refreshStatus({ silent: true, accountId });
            const select = element('nmcnativeAccountSelect');
            if (select) {
                select.value = accountId;
            }
            renderAccounts();
            setMessage(`已添加并切换到账号「${label}」，请点击扫码登录。`, 'success');
        });
    });
    element('nmcnativeCheckStatus').addEventListener('click', () => {
        void withBusy('正在检查登录状态...', async () => {
            const status = await refreshStatus();
            if (status.loggedIn) {
                await refreshCurrentPlaylist();
            }
        });
    });
    element('nmcnativeQrLogin').addEventListener('click', () => {
        void withBusy('正在生成二维码...', () => showQrLogin());
    });
    element('nmcnativeRefreshQr').addEventListener('click', () => {
        void withBusy('正在刷新二维码...', () => showQrLogin());
    });
    element('nmcnativeCloseQr').addEventListener('click', closeQrPanel);
    element('nmcnativeLogout').addEventListener('click', () => {
        void withBusy('正在退出账号...', async () => {
            const accountId = element('nmcnativeAccountSelect').value;
            state.accountEpoch += 1; resetHeartbeatState();
            await api('/logout', { method: 'POST', body: { accountId } });
            closeQrPanel();
            resetTogetherPanel();
            resetTogetherMessageState();
            await refreshStatus({ silent: true });
            resetPlaylistControls();
            setMessage(`账号 ${accountName(accountId)} 已退出登录。`, 'success');
        });
    });

    element('nmcnativeTargetPlaylist').addEventListener('change', () => {
        updatePlaylistControls();
    });
    element('nmcnativeTargetPlaylistSearch').addEventListener('input', () => {
        renderTargetPlaylistChoices();
    });
    element('nmcnativeCreateByPersona').addEventListener('click', () => {
        void withBusy(`${activeCharacterName()} 正在策划歌单...`, () => runCreateFlow());
    });
    element('nmcnativeAddToCurrent').addEventListener('click', () => {
        void withBusy(`${activeCharacterName()} 正在为当前歌单选歌...`, () => runAddToCurrentFlow());
    });

    element('nmcnativePlayerPlaylistSearch').addEventListener('input', () => {
        renderPlayerPlaylistChoices();
    });
    element('nmcnativePlayerTrackSearch').addEventListener('input', () => {
        renderPlayerPlaylistTrackChoices();
    });
    element('nmcnativePlayerPlaylist').addEventListener('change', () => {
        if (element('nmcnativePlayerPlaylist')?.value) {
            void withBusy('正在播放所选歌单...', () => loadPlayerPlaylistTracks({ autoplay: true }));
        }
    });
    element('nmcnativePlayerToggle').addEventListener('click', () => {
        const audio = element('nmcnativePlayerAudio');
        if (!audio) {
            return;
        }
        if (!audio.src) {
            if (state.playerPlaylistTracks.length) {
                const firstTrack = state.playerPlaylistTracks[0];
                state.playerSelectionSource = 'playlist';
                void loadPlayerSong(firstTrack, {
                    autoplay: true,
                    queue: state.playerPlaylistTracks,
                }).catch(error => setMessage(error?.message || '播放失败', 'error'));
            } else if (element('nmcnativePlayerPlaylist')?.value) {
                void withBusy('正在读取歌单并播放...', () => loadPlayerPlaylistTracks({ autoplay: true }));
            } else {
                setPlaylistDrawerOpen(true, { source: 'playlist' });
            }
            return;
        }
        if (audio.paused) {
            void audio.play().catch(error => setMessage(error?.message || '播放失败', 'error'));
        } else {
            audio.pause();
        }
    });
    element('nmcnativePlayerSeek').addEventListener('input', event => {
        const audio = element('nmcnativePlayerAudio');
        const value = Number(event.target.value);
        if (audio && Number.isFinite(value)) {
            audio.currentTime = value;
        }
        renderPlayerProgress();
    });
    element('nmcnativePlayerPlaylistTrack').addEventListener('change', () => {
        state.playerSelectionSource = 'playlist';
    });
    element('nmcnativePlayerSearchResults')?.addEventListener('change', () => {
        state.playerSelectionSource = 'search';
    });
    element('nmcnativePlayTogetherSong').addEventListener('click', () => {
        void withBusy('正在读取一起听歌曲...', playCurrentTogetherSong);
    });
    element('nmcnativePlayerPrevious').addEventListener('click', () => {
        void playPreviousPlayerSong().catch(error => {
            setMessage(error?.message || '切换上一首失败', 'error');
        });
    });
    element('nmcnativePlayerNext').addEventListener('click', () => {
        void playNextPlayerSong().catch(error => {
            setMessage(error?.message || '切换下一首失败', 'error');
        });
    });
    element('nmcnativePlayMode')?.addEventListener('click', () => {
        const nextMode = PLAY_MODES[currentPlayMode()].next;
        if (nextMode === 'heartbeat') {
            void activateHeartbeatMode({ fromLikedDrawer: false });
            return;
        }
        setPlayMode(nextMode);
    });
    element('nmcnativeTracksPlayAll')?.addEventListener('click', () => {
        void playLoadedTracks({ shuffle: false }).catch(error => setMessage(error?.message || String(error), 'error'));
    });
    element('nmcnativeTracksShuffle')?.addEventListener('click', () => {
        void playLoadedTracks({ shuffle: true }).catch(error => setMessage(error?.message || String(error), 'error'));
    });
    element('nmcnativeTracksHeartbeat')?.addEventListener('click', () => {
        void activateHeartbeatMode({ fromLikedDrawer: true });
    });
    element('nmcnativePlayerRecNote')?.addEventListener('click', () => {
        activateTab('playlists', { userInitiated: true });
        const recSheet = element('nmcnativeRecHistoryDetails');
        if (recSheet) {
            recSheet.open = true;
        }
    });
    document.querySelectorAll('[data-nmcnative-rec-filter]').forEach(btn => {
        btn.addEventListener('click', () => {
            state.recHistoryFilter = btn.dataset.nmcnativeRecFilter === 'current' ? 'current' : 'all';
            resetRecClearConfirm();
            renderCharacterRecommendationHistory();
        });
    });
    element('nmcnativeRecClearBtn')?.addEventListener('click', () => {
        const now = performance.now();
        if (state.recClearConfirmUntil > now) {
            resetRecClearConfirm();
            extension_settings[EXTENSION_KEY].characterRecommendations = [];
            saveSettingsDebounced();
            renderCharacterRecommendationHistory();
            renderPlayerRecommendationNote();
            setMessage('已清空全部角色荐歌记录。', 'info');
            return;
        }
        state.recClearConfirmUntil = now + 3000;
        const btn = element('nmcnativeRecClearBtn');
        if (btn) {
            btn.textContent = '确认清空';
            btn.dataset.confirm = 'true';
        }
        if (state.recClearConfirmTimer) {
            window.clearTimeout(state.recClearConfirmTimer);
        }
        state.recClearConfirmTimer = window.setTimeout(() => {
            resetRecClearConfirm();
        }, 3000);
    });
    element('nmcnativeDailyPlayBtn')?.addEventListener('click', () => {
        void openDailyRecommendation({ autoplay: true, shuffle: false });
    });
    element('nmcnativeDailyShuffleBtn')?.addEventListener('click', () => {
        void openDailyRecommendation({ autoplay: true, shuffle: true });
    });
    element('nmcnativeDailyPeekBtn')?.addEventListener('click', () => {
        void openDailyRecommendation({ autoplay: false, openTracks: true });
    });
    element('nmcnativeDiscoverSearch')?.addEventListener('click', () => {
        void runDiscoverSearch();
    });
    element('nmcnativeDiscoverSearchInput')?.addEventListener('input', () => {
        syncDiscoverSearchClearButton();
        if (!element('nmcnativeDiscoverSearchInput')?.value && state.discoverMode === 'search') {
            exitDiscoverSearch();
        }
    });
    element('nmcnativeDiscoverSearchInput')?.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            void runDiscoverSearch();
        } else if (event.key === 'Escape' && state.discoverMode === 'search') {
            event.preventDefault();
            exitDiscoverSearch();
        }
    });
    element('nmcnativeDiscoverClear')?.addEventListener('click', () => {
        exitDiscoverSearch();
    });
    element('nmcnativeDiscoverBack')?.addEventListener('click', () => {
        exitDiscoverSearch();
    });
    document.querySelectorAll('[data-nmcnative-search-scope]').forEach(btn => {
        btn.addEventListener('click', () => {
            setDiscoverSearchScope(btn.dataset.nmcnativeSearchScope);
        });
    });
    element('nmcnativeSearchAllSongs')?.addEventListener('click', () => {
        setDiscoverSearchScope('songs');
    });
    element('nmcnativeSearchAllPlaylists')?.addEventListener('click', () => {
        setDiscoverSearchScope('playlists');
    });
    element('nmcnativeSearchPlayAll')?.addEventListener('click', () => {
        if (!state.discoverSearchSongs.length) {
            return;
        }
        state.playerSelectionSource = 'search';
        const first = shuffleEnabled()
            ? state.discoverSearchSongs[Math.floor(Math.random() * state.discoverSearchSongs.length)]
            : state.discoverSearchSongs[0];
        void loadPlayerSong(first, {
            autoplay: true,
            queue: state.discoverSearchSongs,
        }).catch(error => setMessage(error?.message || String(error), 'error'));
    });
    element('nmcnativeSearchMoreSongs')?.addEventListener('click', () => {
        void loadMoreDiscoverSearch('songs');
    });
    element('nmcnativeSearchMorePlaylists')?.addEventListener('click', () => {
        void loadMoreDiscoverSearch('playlists');
    });
    element('nmcnativeDiscoverMore')?.addEventListener('click', () => {
        if (!state.discoverLoading) {
            void loadDiscover({ append: true });
        }
    });
    element('nmcnativePlayerLike')?.addEventListener('click', () => {
        void toggleLikeCurrentSong().catch(error => {
            setMessage(error?.message || '收藏失败', 'error');
        });
    });
    renderPlayModeButton();
    applyPlayModeToAudio();
    renderDiscoverChips();
    renderDiscoverGrid();
    renderDailyHeroCard();
    renderTrackActions();
    renderLikeButton();
    renderCharacterRecommendationHistory();
    renderPlayerRecommendationNote();
    element('nmcnativeContinuousPlayback').addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].continuousPlayback = event.target.checked;
        saveSettingsDebounced();
    });
    element('nmcnativeLyricModeToggle')?.addEventListener('click', () => {
        const floating = floatingLyricsEnabled();
        const translation = lyricTranslationEnabled();
        if (!floating) {
            extension_settings[EXTENSION_KEY].lyricTranslation = false;
            setFloatingLyrics(true);
            setMessage('桌面歌词：仅歌词', 'info');
        } else if (!translation) {
            setLyricTranslation(true);
            setMessage('桌面歌词：歌词 + 翻译', 'info');
        } else {
            extension_settings[EXTENSION_KEY].lyricTranslation = false;
            setFloatingLyrics(false);
            setMessage('桌面歌词已关闭', 'info');
        }
    });
    element('nmcnativeLyricTranslation').addEventListener('change', event => {
        setLyricTranslation(event.target.checked);
    });
    element('nmcnativeFloatingLyrics').addEventListener('change', event => {
        setFloatingLyrics(event.target.checked);
    });
    element('nmcnativeCharacterAutoSelect').addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].characterAutoSelect = event.target.checked;
        saveSettingsDebounced();
    });
    element('nmcnativeConversationTools').addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].conversationTools = event.target.checked;
        saveSettingsDebounced();
        syncConversationTools();
        setMessage(
            event.target.checked
                ? '已注册网易云对话工具。还需在 SillyTavern 函数调用设置中启用 Function Calling。'
                : '已关闭网易云对话工具。',
            'info',
        );
    });
    element('nmcnativeSecondaryAiSave').addEventListener('click', () => {
        void withBusy('正在保存并测试副 API...', saveSecondaryAiConfig);
    });
    element('nmcnativePlayerAudio').addEventListener('timeupdate', () => {
        syncPlayerLyrics();
        renderPlayerProgress();
    });
    element('nmcnativePlayerAudio').addEventListener('seeked', syncPlayerLyrics);
    element('nmcnativePlayerLyrics')?.addEventListener('click', event => {
        const row = event.target.closest?.('.nmcnative-lyric-line');
        const audio = element('nmcnativePlayerAudio');
        const time = Number(row?.dataset.time);
        if (row && audio?.src && Number.isFinite(time)) {
            audio.currentTime = time;
        }
    });
    element('nmcnativePlayerAudio').addEventListener('loadedmetadata', renderPlayerProgress);
    element('nmcnativePlayerAudio').addEventListener('durationchange', renderPlayerProgress);
    element('nmcnativePlayerAudio').addEventListener('play', () => {
        renderPlayerProgress();
        renderPlayerPlaylistChoices();
        renderDailyHeroCard();
        renderFloatingLyrics();
    });
    element('nmcnativePlayerAudio').addEventListener('pause', () => {
        renderPlayerProgress();
        renderPlayerPlaylistChoices();
        renderDailyHeroCard();
        renderFloatingLyrics();
    });
    element('nmcnativePlayerAudio').addEventListener('ended', () => {
        void playNextPlayerSong({ automatic: true }).catch(error => {
            setMessage(error?.message || '自动播放下一首失败', 'error');
        });
    });
    element('nmcnativePlayerAudio').addEventListener('error', () => {
        const audio = element('nmcnativePlayerAudio');
        if (audio?.src && audio.dataset.songId) {
            const token = Number(audio.dataset.loadToken) || state.playerLoadToken;
            void reportAudioLoadFailure(audio.dataset.songId, state.playerSong?.name || '', token);
        }
    });
    element('nmcnativeGenerateTogetherReply').addEventListener('click', () => {
        void withBusy(`${activeCharacterName()} 正在回复...`, generateTogetherReply);
    });
    element('nmcnativeResendTogetherReply').addEventListener('click', () => {
        void withBusy(`${activeCharacterName()} 正在重发私信...`, resendGeneratedTogetherMessage);
    });
    element('nmcnativeTogetherIncludeLyrics').addEventListener('change', event => {
        extension_settings[EXTENSION_KEY].includeTogetherLyrics = event.target.checked;
        saveSettingsDebounced();
        setMessage(
            event.target.checked
                ? '私信生成将参考当前歌曲歌词与翻译。'
                : '私信生成只使用聊天、人设、世界书和预设，不读取歌词。',
            'info',
        );
    });
    element('nmcnativeRefreshTogetherMessages').addEventListener('click', () => {
        void withBusy('正在刷新网易云聊天记录...', async () => {
            await refreshTogetherMessageContacts();
            startMessagePolling();
            setMessage('网易云聊天记录已刷新。', 'success');
        });
    });
    element('nmcnativeTogetherReplyDetails').addEventListener('toggle', event => {
        if (!canRunTogetherRequests()) {
            stopMessagePolling();
            return;
        }
        if (event.target.open && state.messageContacts.length === 0) {
            void withBusy('正在读取网易云私信...', refreshTogetherMessageContacts);
            startMessagePolling();
        } else if (event.target.open) {
            startMessagePolling();
        } else {
            stopMessagePolling();
        }
    });
    element('nmcnativeLoadSongComments').addEventListener('click', () => {
        void withBusy('正在读取评论...', loadSongComments);
    });
    element('nmcnativeCharacterSongComment').addEventListener('click', () => {
        void withBusy(`${activeCharacterName()} 正在写评论...`, characterCommentOnSong);
    });
    element('nmcnativeRoomPlaylistDetails')?.addEventListener('toggle', event => {
        if (event.target.open && state.togetherEnabled && state.inTogetherRoom && !state.roomPlaylist.length && !state.busy) {
            void withBusy('正在读取一起听房间歌单...', refreshRoomPlaylist);
        }
    });
    element('nmcnativeRefreshRoomPlaylist').addEventListener('click', () => {
        const roomPlaylistDetails = element('nmcnativeRoomPlaylistDetails');
        if (roomPlaylistDetails) {
            roomPlaylistDetails.open = true;
        }
        void withBusy('正在读取一起听房间歌单...', refreshRoomPlaylist);
    });
    element('nmcnativeTogetherPlaylistSearch').addEventListener('input', () => {
        renderRoomPlaylistChoices();
    });
    element('nmcnativeAddToRoomPlaylist').addEventListener('click', () => {
        void withBusy('正在添加歌曲到房间...', addSelectedPlayerSongToRoom);
    });
    element('nmcnativePlayRoomSong').addEventListener('click', () => {
        void withBusy('正在切换房间歌曲...', playSelectedRoomSong);
    });
    element('nmcnativeTogetherPrevious').addEventListener('click', () => {
        void withBusy('正在切换上一首...', () => controlTogetherRoom('previous'));
    });
    element('nmcnativeTogetherToggle').addEventListener('click', () => {
        const command = element('nmcnativeTogetherToggle').dataset.paused === 'true'
            ? 'play'
            : 'pause';
        void withBusy('正在同步播放状态...', () => controlTogetherRoom(command));
    });
    element('nmcnativeTogetherNext').addEventListener('click', () => {
        void withBusy('正在切换下一首...', () => controlTogetherRoom('next'));
    });

    element('nmcnativeTogetherLink').addEventListener('change', () => {
        const value = element('nmcnativeTogetherLink').value.trim();
        if (!value) {
            showInvite('', '');
            return;
        }
        if (/^[A-Za-z0-9_-]{8,240}$/.test(value)) {
            setMessage('已识别到房间号，点「加入这个房间」即可。', 'info');
            return;
        }
        const safeUrl = safeInviteUrl(value);
        if (!safeUrl) {
            setMessage('请粘贴网易云音乐的一起听分享链接或房间号。', 'error');
            return;
        }
        showInvite('', safeUrl, { joined: false });
        setMessage('分享链接有效，点「加入这个房间」即可。', 'info');
    });
    element('nmcnativeCopyInvite').addEventListener('click', () => {
        void (async () => {
            const url = element('nmcnativeTogetherLink').value.trim() || element('nmcnativeCopyInvite').dataset.url;
            if (!url) {
                return;
            }
            try {
                await navigator.clipboard.writeText(url);
                setMessage('邀请链接已复制。', 'success');
            } catch {
                setMessage('浏览器未允许写入剪贴板，请手动选中链接复制。', 'error');
            }
        })();
    });
    element('nmcnativeSendInviteDm').addEventListener('click', () => {
        void withBusy('正在发送文字私信...', async () => {
            const rawUrl = element('nmcnativeTogetherLink').value.trim()
                || element('nmcnativeCopyInvite')?.dataset.url
                || '';
            const inviteUrl = safeInviteUrl(rawUrl);
            if (!inviteUrl) {
                throw new Error('请先开启房间生成链接，或粘贴有效的一起听分享链接');
            }
            const wasJoined = state.inTogetherRoom;
            const result = await api('/together/send-invite-dm', {
                method: 'POST',
                body: { inviteUrl },
            });
            showInvite('', result.inviteUrl, { joined: wasJoined });
            setMessage('已发送到你的网易云私信，请打开手机网易云 App 点链接加入。', 'success');
        });
    });
    element('nmcnativeJoinRoom').addEventListener('click', () => {
        void withBusy('正在加入房间...', async () => {
            const rawInput = element('nmcnativeTogetherLink').value.trim();
            const safeUrl = safeInviteUrl(rawInput);
            const body = safeUrl
                ? { inviteUrl: safeUrl }
                : /^[A-Za-z0-9_-]{8,240}$/.test(rawInput)
                    ? { roomId: rawInput }
                    : null;
            if (!body) {
                throw new Error('请先粘贴网易云一起听分享链接或房间号');
            }
            const result = await api('/together/join', {
                method: 'POST',
                body,
            });
            showInvite(result.roomId, result.inviteUrl);
            await refreshTogetherState().catch(() => {});
            setMessage('已加入一起听房间。', 'success');
        });
    });
    element('nmcnativeJoinRoomById').addEventListener('click', () => {
        void withBusy('正在按房间号加入...', async () => {
            const inputValue = element('nmcnativeTogetherLink').value.trim();
            const roomId = /^[A-Za-z0-9_-]{8,240}$/.test(inputValue)
                ? inputValue
                : window.prompt('输入一起听房间 ID')?.trim();
            if (!roomId) {
                return;
            }
            const result = await api('/together/join', {
                method: 'POST',
                body: { roomId },
            });
            showInvite(result.roomId, result.inviteUrl);
            await refreshTogetherState().catch(() => {});
            setMessage('已提交按房间号加入请求。', 'success');
        });
    });
    element('nmcnativeCreateRoom').addEventListener('click', () => {
        void withBusy('正在创建房间...', async () => {
            const mode = currentTogetherMode();
            const result = mode === 'native'
                ? await api('/together/native/create', {
                    method: 'POST',
                    body: {
                        accountId: state.activeAccountId || undefined,
                        expectedAccountUid: state.activeAccountUid || undefined,
                    },
                })
                : await api('/together/create', {
                    method: 'POST',
                    body: {
                        accountId: state.activeAccountId || undefined,
                        expectedAccountUid: state.activeAccountUid || undefined,
                    },
                });
            showInvite(result.roomId, result.inviteUrl);
            const needFallbackInviteSheet = mode !== 'native'
                || result.alreadyActive === true
                || result.nativeInviteSent !== true;
            if (needFallbackInviteSheet && result.inviteUrl) {
                const inviteDetails = element('nmcnativeInviteDetails');
                if (inviteDetails) {
                    inviteDetails.open = true;
                }
            }
            await refreshNativeServiceState();
            if (result.roomId) {
                await refreshRoomPlaylist().catch(() => {});
            }
            if (mode !== 'native') {
                setMessage('房间已开启！已在下方展开邀请链接，可一键复制或发到你私信。', 'success');
            } else if (result.alreadyActive === true) {
                setMessage(
                    '已复用当前正在进行的一起听房间（未重复发送原生邀请；如需邀请可复制下方链接或点「发至我的私信」）。',
                    'info',
                );
            } else if (result.nativeInviteSent === true) {
                setMessage('已开启房间，官方邀请已发到你的网易云客户端/手机 App。', 'success');
            } else {
                setMessage(
                    '房间已开启，但官方邀请未能自动发送到手机；已在下方展开邀请链接，可一键复制或点「发至我的私信」加入。',
                    'warning',
                );
            }
        });
    });
    element('nmcnativeToggleSongPolling').addEventListener('click', () => {
        void withBusy('正在刷新当前歌曲...', async () => {
            await refreshCurrentTogetherSong({ startNative: true });
            if (!state.togetherPollTimer) {
                startTogetherPolling({ pollNow: false });
            }
            setMessage('已刷新网易云当前播放歌曲。', 'success');
        });
    });
    element('nmcnativeSpeakSong').addEventListener('click', () => {
        void withBusy(`${activeCharacterName()} 正在写听歌短句...`, speakCurrentSongToUser);
    });
    element('nmcnativeLeaveRoom').addEventListener('click', () => {
        void withBusy('正在离开房间...', async () => {
            const roomBody = {
                accountId: state.activeAccountId || undefined,
                expectedAccountUid: state.activeAccountUid || undefined,
            };
            if (currentTogetherMode() === 'native') {
                await api('/together/native/close', { method: 'POST', body: roomBody });
            } else {
                await api('/together/leave', { method: 'POST', body: roomBody });
            }
            resetTogetherPanel();
            setMessage('已离开一起听房间。', 'success');
        });
    });

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && extension_settings[EXTENSION_KEY]?.activeTab === 'together' && canRunTogetherRequests()) {
            if (state.messagePollTimer) {
                void pollTogetherMessagesOnce();
            }
            if (state.togetherPollTimer) {
                void pollTogetherSongOnce();
            }
        }
    });
}

async function initializePanel() {
    initializeSettings();
    injectStyles();
    const container = document.getElementById('extensions_settings');
    if (!container) {
        console.error('[Netease Music Companion Native] #extensions_settings was not found');
        return;
    }
    container.insertAdjacentHTML('beforeend', panelHtml());
    applyCharacterNameCopy(element('netease-music-companion-native'));
    element('nmcnativeBackendUrl').value = extension_settings[EXTENSION_KEY].backendUrl;
    element('nmcnativeTogetherMode').value = extension_settings[EXTENSION_KEY].togetherCreationMode;
    element('nmcnativeContinuousPlayback').checked = extension_settings[EXTENSION_KEY].continuousPlayback;
    element('nmcnativeCharacterAutoSelect').checked = extension_settings[EXTENSION_KEY].characterAutoSelect;
    element('nmcnativeConversationTools').checked = extension_settings[EXTENSION_KEY].conversationTools;
    element('nmcnativeTogetherIncludeLyrics').checked = extension_settings[EXTENSION_KEY].includeTogetherLyrics;
    updateLyricOptionControls();
    syncExternalEntries();
    applyUiThemeStyle({ persist: false });
    applyCharacterNameCopy();
    renderFloatingLyrics();
    activateTab(extension_settings[EXTENSION_KEY].activeTab, { persist: false });
    activateSettingsSubtab(state.settingsSubtab);
    activatePlayerSource(extension_settings[EXTENSION_KEY].playerSource, { persist: false });
    setPlaylistDrawerOpen(extension_settings[EXTENSION_KEY].playlistDrawerOpen, { persist: false });
    bindEvents();
    syncConversationTools();
    resetPlaylistControls();
    renderTogetherVisibility();
    try {
        const status = await refreshStatus({ silent: true });
        updateActiveLabel();
        await refreshCurrentPlaylist();
        if (status.loggedIn) {
            await refreshPlaylists().catch(() => {});
            await refreshPlayerPlaylists().catch(() => {});
        }
        if (canRunTogetherRequests()) {
            await refreshTogetherState().catch(() => {});
            await refreshNativeServiceState().catch(() => {});
            await refreshTogetherMessageContacts().catch(() => {});
            if (extension_settings[EXTENSION_KEY].activeTab === 'together') {
                renderTogetherVisibility({ logIssue: true });
                startMessagePolling();
            }
        }
    } catch {
        setMessage('插件后端不可用。请确认 SillyTavern 已启用服务端插件并重启。', 'error');
    }
}

export function exit() {
    unbindCharacterNameEvents();
    unregisterConversationTools();
    cleanupExternalEntries();
}

jQuery(async () => {
    await initializePanel();
});

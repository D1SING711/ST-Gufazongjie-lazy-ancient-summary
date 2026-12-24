// @ts-nocheck
// 懒人古法总结 v1.13.0（完全独立、无任何其它扩展依赖）
//
// 功能：
//  - 摘要按楼层独立：每层 AI 回复可生成一条摘要（以楼层号标识，如 #28），保存在「摘要库存」
//    （chatMetadata.st_floor_summary.entries，随聊天文件持久化）；
//  - 发送新消息时自动总结：只在新发送用户消息后的普通生成里，自动总结「上一楼的 AI 回复」；重新生成不触发，
//    完成后自动继续发送这条消息；
//  - 合并总结：在摘要库存里手动勾选 ≥2 条摘要，可让 LLM 合并成一条区间「合并总结」；
//  - 折叠：超过「保留最近 AI 消息数」的楼层用 ST 原生 is_system 隐藏，其摘要注入上下文。
//
// 全部 API 通过 window.SillyTavern.getContext() 官方稳定接口获取，不使用相对路径 import。

const PROMPT_KEY = 'st_floor_summary';
const MAX_TRANSCRIPT_CHARS = 60000;
const LAUNCHER_ID = 'stfs_launcher';
const DRAWER_HOST_ID = 'stfs-settings-host';
const OVERLAY_ID = 'stfs_overlay';
const PLUGIN_VERSION = '1.13.0'; // 发布时与 manifest.json 的 version 保持一致
const PLUGIN_REPO = 'D1SING711/ST-Gufazongjie-lazy-ancient-summary';
const PLUGIN_REPO_URL = `https://github.com/${PLUGIN_REPO}`;
const UPDATE_MANIFEST_API_URL = `https://api.github.com/repos/${PLUGIN_REPO}/contents/manifest.json?ref=main`;
const UPDATE_MANIFEST_RAW_URL = `https://raw.githubusercontent.com/${PLUGIN_REPO}/main/manifest.json`;
const UPDATE_CHECK_TIMEOUT_MS = 12000;
const DEFAULT_MAX_TOKENS = 30000;
const DEFAULT_TEMPERATURE = 1;
const DEFAULT_BATCH_SIZE = 3; // N 层合并摘要：每批 AI 楼层数默认 3
const MIN_BATCH_SIZE = 2;
const MAX_BATCH_SIZE = 100;

/** N 层合并摘要的批大小：非法值回退默认 3，并夹到 2–100 的整数 */
function normalizeBatchSize(value) {
    if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_BATCH_SIZE;
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_BATCH_SIZE;
    return Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, Math.floor(n)));
}

const log = (...a) => console.log('[古法摘要]', ...a);
const warn = (...a) => console.warn('[古法摘要]', ...a);

const DEFAULT_PROMPT = [
    '你是剧情摘要助手。请为下面这一层 AI 回复（楼层号见正文）写一条独立摘要。',
    '它会在后续对话中替代原文（该楼层被折叠时）注入上下文，因此必须保留这一楼里所有仍然重要的信息。',
    '要求：',
    '1. 用第三人称、客观条目的形式书写：这一楼发生了什么、人物（含称呼）说了什么关键内容、作出了什么承诺 / 决定、获得了或失去了什么、关系或态度有什么变化、场景或时间如何推进。',
    '2. 不要续写、不要评价、不要抒情；不要复述原文措辞；省略寒暄与无关紧要的细节。',
    '3. 保留具体的人名、地名、物品名与数字。',
    '4. 使用与对话相同的语言书写，控制在 150 字以内。',
    '5. 直接输出摘要正文，不要任何前言、标题或楼层号。',
].join('\n');

// 摘要风格 / 长度预设（选择后会填入「每层摘要提示词」；手动改过提示词即变成「自定义」）
const SUMMARY_STYLE_PRESETS = [
    {
        id: 'minimal',
        label: '极简（50 字内）',
        text: [
            '你是剧情摘要助手。请为下面这一层 AI 回复写一条极简摘要（50 字以内）。',
            '要求：',
            '1. 只保留：谁做了什么、结果如何、必须记住的关键信息（承诺 / 决定 / 物品 / 状态变化）。',
            '2. 第三人称客观陈述；不要评价、不要续写、不要复述原文；不要标题 / 楼层号 / 前言。',
            '3. 使用与对话相同的语言；直接输出摘要正文。',
        ].join('\n'),
    },
    {
        id: 'standard',
        label: '标准（约 150 字，默认）',
        text: DEFAULT_PROMPT,
    },
    {
        id: 'detailed',
        label: '详细（200–300 字，保留关键细节）',
        text: [
            '你是剧情摘要助手。请为下面这一层 AI 回复写一条较详细的摘要（200–300 字）。',
            '要求：',
            '1. 按发生顺序写清：这一楼发生了什么、人物（含称呼）说了什么关键内容、作出的承诺 / 决定、关系或态度的变化、场景与时间的推进、重要物品与数字。',
            '2. 可以保留极少量关键对白原句（用引号）；不要评价、不要续写、不要抒情。',
            '3. 使用与对话相同的语言；不要标题 / 楼层号 / 前言；直接输出摘要正文。',
        ].join('\n'),
    },
];

function currentPromptStyle(s) {
    const p = String(s?.prompt || '').trim() || DEFAULT_PROMPT;
    for (const preset of SUMMARY_STYLE_PRESETS) {
        if (preset.text.trim() === p) return preset.id;
    }
    return 'custom';
}

/** 选择摘要风格预设：把预设文本填进「每层摘要提示词」 */
function applyPromptStyle(id) {
    if (id === 'custom') return;
    const preset = SUMMARY_STYLE_PRESETS.find(p => p.id === id);
    if (!preset) return;
    const s = settings();
    s.prompt = preset.text;
    saveSettings();
    const ta = modalRoot?.querySelector('#stfs_s_prompt');
    if (ta) ta.value = preset.text;
    const sel = modalRoot?.querySelector('#stfs_s_style');
    if (sel) sel.value = preset.id;
    toastr?.info?.(`已切换摘要预设：${preset.label}`);
}

// 合并总结长度预设（选择后会填入「合并总结提示词」；手动改过提示词即变成「自定义」）
function buildMergePrompt(limit) {
    return [
        '你是剧情摘要整理助手。下面给出同一段聊天中、按楼层顺序排列的若干条摘要（带楼层号）。',
        '请把它们合并成一份完整的「合并总结」：',
        '1. 去掉重复与已经过时的细节，保留所有仍然重要的人物、事件、约定、状态、物品与因果关系；',
        '2. 按时间顺序或主题组织，用第三人称客观写法，不要评价、不要续写；',
        '3. 不要编造未出现的信息；保留具体的人名、地名、数字；',
        `4. 使用与这些摘要相同的语言；篇幅控制在 ${limit} 字以内；`,
        '5. 直接输出合并后的正文，不要标题、不要解释、不要逐条重复楼层号。',
    ].join('\n');
}

const MERGE_STYLE_PRESETS = [
    { id: 'm300', label: '300 字以内', limit: 300, text: buildMergePrompt(300) },
    { id: 'm800', label: '800 字以内（默认）', limit: 800, text: buildMergePrompt(800) },
    { id: 'm1500', label: '1500 字以内', limit: 1500, text: buildMergePrompt(1500) },
];
const DEFAULT_MERGE_PROMPT = MERGE_STYLE_PRESETS[1].text; // 默认 800 字

// 原文范围总结的字数档位（选择后会填入 range_prompt；手动改过提示词即变成「自定义」）
function buildRangePrompt(limit) {
    return [
        '你是剧情摘要整理助手。下面给出同一段聊天中、按楼层顺序排列的若干层原始对话（包含用户与 AI 的发言，带楼层号）。请直接根据这些原文写一份完整、可独立阅读的「合并总结」。',
        '要求：',
        '1. 按时间顺序梳理这段剧情：发生了什么、人物（含称呼）说了什么关键内容、作出的承诺 / 决定、获得或失去的重要物品、关系与态度变化、场景与时间推进、尚未解决的线索。',
        '2. 省略重复和无关紧要的寒暄，但保留所有重要事件、设定、约定、状态与因果关系，不要遗漏关键转折。',
        '3. 用第三人称客观陈述；不要评价、不要续写、不要抒情；不要编造原文没有的信息。',
        '4. 保留具体的人名、地名、物品名与数字。',
        `5. 使用与原文相同的语言；篇幅控制在 ${limit} 字以内。`,
        '6. 直接输出总结正文，不要标题、前言，也不要逐条复述楼层号。',
    ].join('\n');
}

const RANGE_STYLE_PRESETS = [
    { id: 'r500', label: '500 字以内', limit: 500, text: buildRangePrompt(500) },
    { id: 'r800', label: '800 字以内', limit: 800, text: buildRangePrompt(800) },
    { id: 'r1500', label: '1500 字以内（默认）', limit: 1500, text: buildRangePrompt(1500) },
    { id: 'r2000', label: '2000 字以内', limit: 2000, text: buildRangePrompt(2000) },
    { id: 'r3000', label: '3000 字以内', limit: 3000, text: buildRangePrompt(3000) },
];
const DEFAULT_RANGE_PROMPT = RANGE_STYLE_PRESETS.find(p => p.id === 'r1500').text; // 默认 1500 字

function currentMergeStyle(s) {
    const p = String(s?.merge_prompt || '').trim() || DEFAULT_MERGE_PROMPT;
    for (const preset of MERGE_STYLE_PRESETS) {
        if (preset.text.trim() === p) return preset.id;
    }
    return 'custom';
}

/** 选择合并总结长度预设：把预设文本填进「合并总结提示词」 */
function applyMergeStyle(id) {
    if (id === 'custom') return;
    const preset = MERGE_STYLE_PRESETS.find(p => p.id === id);
    if (!preset) return;
    const s = settings();
    s.merge_prompt = preset.text;
    saveSettings();
    const ta = modalRoot?.querySelector('#stfs_s_merge_prompt');
    if (ta) ta.value = preset.text;
    const sel = modalRoot?.querySelector('#stfs_s_merge_style');
    if (sel) sel.value = preset.id;
    toastr?.info?.(`已切换合并总结长度预设：${preset.label}`);
}

/** 当前原文范围提示词对应的字数档位；手动改过（不匹配任何预设）返回 custom */
function currentRangeStyle(s) {
    const p = String(s?.range_prompt || '').trim() || DEFAULT_RANGE_PROMPT;
    for (const preset of RANGE_STYLE_PRESETS) {
        if (preset.text.trim() === p) return preset.id;
    }
    return 'custom';
}

/** 选择原文范围总结的字数预设：把预设文本填进「原文范围总结提示词」 */
function applyRangeStyle(id) {
    if (id === 'custom') return; // 保留当前文本，之后在文本框里手动编辑即变成自定义
    const preset = RANGE_STYLE_PRESETS.find(p => p.id === id);
    if (!preset) return;
    const s = settings();
    s.range_prompt = preset.text;
    saveSettings();
    const ta = modalRoot?.querySelector('#stfs_s_range_prompt');
    if (ta) ta.value = preset.text;
    const sel = modalRoot?.querySelector('#stfs_s_range_style');
    if (sel) sel.value = preset.id;
    toastr?.info?.(`已切换原文范围总结长度预设：${preset.label}`);
}

/* ---------- 正文时间锚点：自动注册「仅显示」隐藏正则（酒馆「正则」扩展） ---------- */
const ANCHOR_REGEX_ID = 'lazy-gufa-anchor-hide';
const ANCHOR_REGEX_NAME = '懒人古法总结 · 隐藏正文时间锚点标签（仅显示）';
// 时间锚点标签名：time_* 为新格式；bbs_* 为旧版格式（旧聊天 / 旧自定义提示词继续兼容）
const TIME_ANCHOR_TAG_NAMES = ['time_start', 'time_end', 'bbs_start', 'bbs_end'];
// 酒馆正则脚本使用的 findRegex（/.../gi 字符串）：隐藏新、旧两套锚点标签，并吞掉标签后的空白/换行
const ANCHOR_HIDE_FIND_REGEX = /<time_start\b[^>\r\n]*>[^<\r\n]*<\/time_start>[ \t]*\r?\n?|<time_end\b[^>\r\n]*>[^<\r\n]*<\/time_end>[ \t]*\r?\n?|<bbs_start\b[^>\r\n]*>[^<\r\n]*<\/bbs_start>[ \t]*\r?\n?|<bbs_end\b[^>\r\n]*>[^<\r\n]*<\/bbs_end>[ \t]*\r?\n?/gi.toString();

function makeAnchorRegexScript() {
    return {
        id: ANCHOR_REGEX_ID,
        scriptName: ANCHOR_REGEX_NAME,
        findRegex: ANCHOR_HIDE_FIND_REGEX,
        replaceString: '',
        trimStrings: [],
        placement: [2],        // AI_OUTPUT
        disabled: false,
        markdownOnly: true,    // 只影响显示：不改发给模型的提示词，也不写回聊天记录
        promptOnly: false,
        runOnEdit: true,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
    };
}

/** 同步「隐藏正文时间锚点标签」的全局正则脚本（酒馆正则扩展：extensionSettings.regex 数组） */
function syncAnchorRegexScript(rerender = false) {
    try {
        if (!ctx) return false;
        const es = ctx.extensionSettings;
        if (!es) return false;
        const on = !!settings().anchor_regex_hide;
        let list = Array.isArray(es.regex) ? es.regex : null;
        let changed = false;
        if (on) {
            if (!list) { list = es.regex = []; changed = true; }
            const found = list.find(x => x && (x.id === ANCHOR_REGEX_ID || x.scriptName === ANCHOR_REGEX_NAME));
            if (!found) { list.push(makeAnchorRegexScript()); changed = true; }
            else if (found.findRegex !== ANCHOR_HIDE_FIND_REGEX) {
                found.findRegex = ANCHOR_HIDE_FIND_REGEX; // 旧版 bbs_ 正则升级为兼容 time_* + 旧 bbs_ 的新正则
                changed = true;
            }
        } else if (list) {
            const next = list.filter(x => !(x && (x.id === ANCHOR_REGEX_ID || x.scriptName === ANCHOR_REGEX_NAME)));
            if (next.length !== list.length) { es.regex = next; changed = true; }
        }
        if (changed) {
            try { ctx.saveSettingsDebounced?.(); } catch { /* noop */ }
            if (rerender) rerenderMessagesForAnchorRegex();
        }
        return changed;
    } catch (e) { warn('同步正文锚点隐藏正则失败', e); return false; }
}

/** 让已渲染的消息重新跑一遍正则（隐藏 / 重新显示时间标签） */
function rerenderMessagesForAnchorRegex() {
    try {
        const chat = ctx?.chat || [];
        let n = 0;
        if (typeof ctx.updateMessageBlock !== 'function') return 0;
        for (let i = 0; i < chat.length; i++) {
            try {
                const r = ctx.updateMessageBlock(i, chat[i], { rerenderMessage: true });
                if (r && typeof r.catch === 'function') r.catch(() => {});
                n++;
            } catch { /* noop */ }
        }
        setTimeout(() => { try { updateAllUi(); } catch { /* noop */ } }, 80);
        return n;
    } catch { return 0; }
}

// 注入模板默认值：{from} 起始楼层 / {to} 结束楼层 / {count} 摘要条数
const DEFAULT_INJECT_PREFIX = '【懒人古法总结｜第 {from}–{to} 楼原文已折叠，以下为按楼层保存的摘要】';
const DEFAULT_INJECT_SUFFIX = '【懒人古法总结结束】';

// 「时间线」开启时追加到每层摘要系统提示词末尾的附加要求
// （故事内时间，写在摘要正文最前面，例如：【2086/8/30 07:40 - 18:15】内容……）
const TIMELINE_REQUIREMENT = [
    '【时间线要求】',
    '摘要必须从剧情内时间起头：用【】标注这一楼剧情在故事世界中的日期与时刻，格式示例：【2086/8/30 07:40 - 18:15】内容……',
    '- 时间以原文给出的剧情信息为准（含「次日清晨」这类相对时间，可照原文写）；能精确到时刻就写时刻，只有日期就写日期；一层楼跨多个时间点时写成起止范围。',
    '- 原文完全没有提到时间信息时，不要编造时间，直接输出摘要正文（不要加【】）。',
].join('\n');

// 「时间线」开启时追加到合并总结系统提示词末尾的要求：合并后的摘要同样以【时间范围】起头
const MERGE_TIMELINE_REQUIREMENT = [
    '【时间线要求（合并总结）】',
    '合并总结也必须从【】时间起头，格式与单层摘要一致，例如：【2086/8/30 07:40 - 2086/8/31 18:15】合并后的内容……',
    '- 时间范围取所给摘要中出现的最早时间到最晚时间；只有一个时间点就写该时间。',
    '- 以所给摘要中已有的【】时间为准，不要编造或修改日期。',
    '- 所给摘要里完全没有时间信息时，不要加【】，直接输出正文。',
].join('\n');

// 「时间线」开启时，原文范围总结的追加要求（时间来自原始正文或正文首尾的时间锚点）
const RANGE_TIMELINE_REQUIREMENT = [
    '【时间线要求（原文范围总结）】',
    '总结必须从剧情内时间起头：用【】标注这段剧情在故事世界中的日期与时刻，例如：【2086/8/30 07:40 - 2086/8/31 18:15】总结内容……',
    '- 时间范围取本段原文（以及原文首尾的时间锚点，如有）中出现的最早时间到最晚时间；只有一个时间点就写该时间。',
    '- 以原文给出的时间为准，不要编造或修改日期；原文完全没有时间信息时不要加【】，直接输出总结正文。',
].join('\n');

// 「正文时间锚点」：开启后作为系统消息发给【正文生成】（不是摘要 API），要求 AI 在回复首尾输出时间标签
const TIME_ANCHOR_KEY = 'st_floor_time_anchor';
function buildTimeAnchorPromptText(startTag, endTag) {
    return [
        '【时间锚点要求(系统强制)】',
        '在你每次输出正文的最前面和最后面，各放一个时间标签，标明这段剧情的开始时刻与结束时刻：',
        '',
        `<${startTag}>时间</${startTag}>`,
        '（正文……）',
        `<${endTag}>时间</${endTag}>`,
        '',
        '规则：',
        '- 时间要具体、可明确定位，风格与正文世界观一致：现代题材用数字日期时间（如 1988/9/29 21:30）；古风/奇幻题材用相应的纪年与时辰（如 庆历四年暮春·辰时三刻）。重点是「能定位到某一刻」，不强求阿拉伯数字。',
        '- 禁止“稍后”“不久”“某天”“同一天”等无法定位到具体时刻的模糊说法。',
        '- 以上一段的结束时间为基准，结合本段剧情合理推进（对话约几分钟、用餐约一小时、过夜跨到次日等）。',
        '- 若这是故事开篇、此前没有任何已知时间，请你自行设定一个符合本世界观的具体起始时刻，之后以此为基准推进——这是为记忆系统建立时间锚点所必需的合理设定，不算编造；但绝不能用“某天”这类无法定位的占位词敷衍。',
        '- 标签只各出现一次，分别紧贴正文最前与最后；标签内只有时间，不要写别的。',
        '- 这两个标签是给记忆系统读取的锚点，请务必每次都输出。',
    ].join('\n');
}
const DEFAULT_TIME_ANCHOR_PROMPT = buildTimeAnchorPromptText('time_start', 'time_end');
const LEGACY_TIME_ANCHOR_PROMPT = buildTimeAnchorPromptText('bbs_start', 'bbs_end');

/* ------------------------------------------------------------------ */
/* 运行状态                                                            */
/* ------------------------------------------------------------------ */

let ctx = null;             // getContext() 结果
let busy = false;           // 摘要工作（总结/合并/重建）进行中
let busyLabel = '';
let busyIsAutoBatch = false; // 当前 busy 是后台自动 N 层合并摘要（此时允许用户先把消息发送进队列）
let chatSaving = false;
let chatSaveTimer = 0;
let modalRoot = null;
let modalTab = 'cards';
let mountTries = 0;
let mountTimer = 0;
let suppressInterceptor = false;  // 摘要请求自身触发的生成拦截器直接跳过（防递归 / 防自等）
let batchApprovedAt = 0;          // 用户在发送确认框里同意「批量补摘」的时间戳
let pendingUserSend = null;       // MESSAGE_SENT 刚插入的新用户消息对象（只供紧接着的普通生成消费）
const dirtyEntries = new Map();   // 面板里尚未保存的编辑：entryId -> text
const selectedEntries = new Set();// 勾选待合并的条目 id
let mergeRangeText = '';          // 合并栏「按楼层范围选」输入框的记忆值
let chatSwitchTimer = 0;          // 切换聊天后的延迟重同步定时器
let chatEpoch = 0;                // 聊天切换代数：每次切聊天 +1，让切换前遗留的延迟保存失效
let summarySearch = '';           // 摘要搜索关键词
let summaryFilter = 'all';        // 摘要筛选：all | stale | failed | manual | uninjected
let undoSnapshot = null;          // 上一次可撤销操作的快照（内存级；切换聊天即清除）
let updateCheckState = { status: 'idle', latest: '', error: '' }; // idle | checking | latest | available | error | updating | updated | update-error
let installedPluginExtensionCache = null; // 酒馆扩展管理器里与当前插件匹配的安装（discover + manifest 核验后缓存）
let modalViewportRaf = 0;         // 视觉视口同步的 rAF 句柄（弹窗打开时才调度）
let modalViewportBound = false;   // resize / visualViewport 监听是否已绑定

/**
 * 重新调用 window.SillyTavern.getContext() 取最新上下文。
 * 官方文档要求：chat / chatMetadata / characterId / groupId 等会随聊天切换而更换，不能长期缓存。
 */
function refreshCtx() {
    try {
        const c = window.SillyTavern?.getContext?.();
        if (c) ctx = c;
    } catch { /* noop */ }
    return ctx;
}

/** 保存当前聊天的 chatMetadata（兼容：saveMetadataDebounced → saveMetadata） */
function saveMeta() {
    try {
        if (!ctx) return;
        if (typeof ctx.saveMetadataDebounced === 'function') { ctx.saveMetadataDebounced(); return; }
        if (typeof ctx.saveMetadata === 'function') {
            const r = ctx.saveMetadata();
            if (r && typeof r.catch === 'function') r.catch(() => { /* noop */ });
        }
    } catch (e) { warn('保存聊天元数据失败', e); }
}

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

function settings() {
    const es = ctx.extensionSettings || {};
    let s = es[PROMPT_KEY];
    if (!s || typeof s !== 'object') s = es[PROMPT_KEY] = {};
    const defaults = {
        enabled: true,
        keep_recent_ai: 6,      // 保留最近 AI 消息条数（超出折叠为摘要）
        depth: 9999,            // IN_CHAT 注入深度（默认 9999 = 尽量放在上下文末尾）
        role: 'system',         // system | user | assistant
        scan: false,            // 是否参与世界书扫描
        include_first: false,   // 保护第 0 楼（角色问候语）不折叠（默认否）
        auto_floor: true,       // 发送新消息时自动总结上一楼 AI 回复（重新生成 / 继续生成不触发）
        batch_auto: false,      // 可选：N 层合并摘要（默认关；开启后代替每层自动总结，等完整 N 个未摘要 AI 楼层离开保留窗口后自动总结原文）
        batch_size: DEFAULT_BATCH_SIZE, // 每批合并的 AI 楼层数 N（默认 3）
        timeline: true,         // 摘要附带时间线（剧情内时间标注 + 楼层发送时间）
        time_anchor: true,      // 正文时间锚点：给正文生成发系统消息，要求 AI 在回复首尾输出 <time_start>/<time_end> 时间标签（需 timeline 开启；默认开）
        anchor_regex_hide: true, // 自动在酒馆「正则」里注册一条仅显示（markdownOnly）的全局脚本，隐藏正文里的 <time_start>/<time_end> 标签（兼容旧 <bbs_start>/<bbs_end>）
        api_mode: 'main',       // main | custom
        api_channel: 'openai',  // openai | claude | custom
        api_url: '',
        api_key: '',
        api_model: '',
        api_profiles: [],       // 已保存的副 API 配置：[{id,name,channel,url,key,model}]
        active_api_profile: '', // 当前选中的已保存配置 id
        max_tokens: DEFAULT_MAX_TOKENS, // 默认 30000（部分本地模型在过小输出上限下会失败）
        temperature: DEFAULT_TEMPERATURE, // 默认 1
        api_timeout_sec: 180,   // 单次摘要 API 请求等待上限（秒）；超时直接算失败
        prompt: '',             // 每层摘要提示词，空 = 使用默认
        merge_prompt: '',       // 合并总结提示词，空 = 使用默认
        range_prompt: '',       // 按范围直接总结原文的提示词，空 = 使用默认
        timeline_prompt: '',    // 时间线提示词（timeline 开启时追加），空 = 使用默认
        time_anchor_prompt: '', // 正文时间锚点提示词（time_anchor 开启时作为系统消息发给正文 API），空 = 使用默认
        maint_remind: false,    // 批量维护：摘要库存覆盖的 AI 消息数达到阈值时提醒合并（默认关）
        maint_threshold: 30,    // 合并提醒阈值（AI 消息数）
        inject_warn: false,     // 注入体量预警：摘要注入 tokens 占上下文上限的比例超过阈值时提醒（默认关）
        inject_warn_pct: 50,    // 注入体量预警阈值（%）
        use_context: false,     // 摘要时读取当前上下文（已注入摘要 + 保留窗口内未隐藏楼层原文），默认关
        use_world_info: false,  // 摘要时读取世界书（getWorldInfoPrompt 扫描命中条目，附在摘要请求里）
        inject_prefix: DEFAULT_INJECT_PREFIX,  // 注入前缀，可用 {from} {to} {count}
        inject_suffix: DEFAULT_INJECT_SUFFIX,  // 注入结尾，可用 {from} {to} {count}
        theme: 'default',       // 界面风格：default | sakura | ocean | forest | amber | mono
        entry_points: { launcher: true, floating: false, drawer: true, menu: true }, // 打开位置
        defaults_rev: 5,        // 默认值迁移版本（内部用）
    };
    // v1.4 默认值调整：先记下旧版本（旧配置没有 defaults_rev 字段 → 0），再补默认值
    const prevDefaultsRev = Number(s.defaults_rev) || 0;
    // 逐项补齐默认值（后续版本新增的设置项也能自动带上）
    for (const [k, v] of Object.entries(defaults)) {
        if (s[k] === undefined) s[k] = v;
    }
    // 旧用户的设置里若仍是旧默认值，一次性迁到新默认值（之后可手动改回）
    if (prevDefaultsRev < 2) {
        if (Number(s.depth) === 2) s.depth = 9999;
        if (s.include_first === true) s.include_first = false;
        s.defaults_rev = 2;
    }
    // 原文范围总结的默认字数由旧的 800 调到 1500：只迁移一次旧默认文本，不碰自定义 / 新增的 800 档位
    if (prevDefaultsRev < 3) {
        if (String(s.range_prompt || '').trim() === buildRangePrompt(800).trim()) s.range_prompt = '';
        s.defaults_rev = 3;
    }
    // 正文时间锚点改名：旧默认提示词改为新默认；自定义提示词里的旧标签名一并迁移（旧聊天里的旧标签仍由解析/正则兼容）
    if (prevDefaultsRev < 4) {
        const savedAnchorPrompt = String(s.time_anchor_prompt || '');
        if (savedAnchorPrompt.trim() === LEGACY_TIME_ANCHOR_PROMPT.trim()) s.time_anchor_prompt = '';
        else if (/bbs_(?:start|end)/i.test(savedAnchorPrompt)) {
            s.time_anchor_prompt = savedAnchorPrompt.replace(/bbs_(start|end)/gi, (_m, kind) => `time_${kind.toLowerCase()}`);
        }
        s.defaults_rev = 4;
    }
    // v1.12.0 默认参数按实测调整：仅迁移仍是旧默认的值，迁移后用户可自由改回
    if (prevDefaultsRev < 5) {
        if (s.time_anchor === false) s.time_anchor = true;
        if (s.use_context === true) s.use_context = false;
        if (s.inject_warn === true) s.inject_warn = false;
        if (s.maint_remind === true) s.maint_remind = false;
        if (Number(s.max_tokens) === 800) s.max_tokens = DEFAULT_MAX_TOKENS;
        if (Number(s.temperature) === 0.6) s.temperature = DEFAULT_TEMPERATURE;
        s.defaults_rev = 5;
    }
    if (!s.entry_points || typeof s.entry_points !== 'object') s.entry_points = { ...defaults.entry_points };
    else for (const k of Object.keys(defaults.entry_points)) {
        if (s.entry_points[k] === undefined) s.entry_points[k] = defaults.entry_points[k];
    }
    // 至少保留一个打开入口：若四个都被关掉（旧配置/手改文件），回退为开启「扩展设置界面」入口
    if (!s.entry_points.launcher && !s.entry_points.floating && !s.entry_points.drawer && !s.entry_points.menu) {
        s.entry_points.drawer = true;
    }
    // 改名迁移：旧版默认注入模板里的旧名字 → 新名字（仅当仍是旧默认文本时）
    if (s.inject_prefix === '【古法摘要总结｜第 {from}–{to} 楼原文已折叠，以下为按楼层保存的摘要】') s.inject_prefix = DEFAULT_INJECT_PREFIX;
    if (s.inject_suffix === '【古法摘要总结结束】') s.inject_suffix = DEFAULT_INJECT_SUFFIX;
    // 旧版「指定连接配置」模式已移除 → 回退到跟随主 API
    if (s.api_mode !== 'main' && s.api_mode !== 'custom') s.api_mode = 'main';
    if (!Array.isArray(s.api_profiles)) s.api_profiles = [];
    if (typeof s.active_api_profile !== 'string') s.active_api_profile = '';
    return s;
}

const saveSettings = () => { try { ctx.saveSettingsDebounced?.(); } catch { /* noop */ } };

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function nowLabel() {
    return new Date().toLocaleString('zh-CN', { hour12: false });
}

function genId() {
    try { if (globalThis.crypto?.randomUUID) return crypto.randomUUID(); } catch { /* noop */ }
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function floorLabel(e) {
    return e.from === e.to ? `#${e.from}` : `#${e.from}–#${e.to}`;
}

/* ------------------------------------------------------------------ */
/* 每-聊天数据：摘要库存（entries）                                       */
/* ------------------------------------------------------------------ */

function store() {
    refreshCtx(); // 切换聊天后 chatMetadata 的引用会变 → 每次读取前都重新取 context
    if (!ctx?.chatMetadata) return null;
    const md = ctx.chatMetadata;
    let st = md[PROMPT_KEY];
    if (!st || typeof st !== 'object') st = md[PROMPT_KEY] = {};
    if (!Array.isArray(st.entries)) {
        const legacy = [];
        if (Array.isArray(st.cards) && st.cards.length) {
            // v1.1 的「区间卡片」→ 摘要条目（区间卡片即合并总结）
            for (const c of st.cards) {
                if (!c || !Number.isFinite(c.from) || !Number.isFinite(c.to)) continue;
                legacy.push({
                    id: c.id || genId(),
                    from: c.from,
                    to: c.to,
                    kind: c.from === c.to ? 'floor' : 'merged',
                    text: String(c.text ?? ''),
                    updatedAt: c.updatedAt || '',
                    hash: Number.isFinite(c.hash) ? c.hash : hashSpan(c.from, c.to),
                    stale: !!c.stale,
                    manual: !!c.manual,
                });
            }
            delete st.cards;
        } else if (st.summary && Number(st.upTo) >= 0) {
            // v1.0 的单一滚动摘要 → 一条合并总结
            legacy.push({
                id: genId(),
                from: 0,
                to: Number(st.upTo),
                kind: 'merged',
                text: String(st.summary),
                updatedAt: st.updatedAt || '',
                hash: hashSpan(0, Number(st.upTo)),
                stale: false,
                manual: false,
            });
        }
        st.entries = legacy;
        delete st.summary; delete st.upTo; delete st.upToHash; delete st.hash;
    }
    st.version = 3;
    return st;
}

function sortedEntries() {
    const st = store();
    if (!st) return [];
    return st.entries
        .filter(e => e && Number.isFinite(e.from) && Number.isFinite(e.to) && e.from <= e.to)
        .sort((a, b) => (a.from - b.from) || (a.to - b.to));
}

/** 找覆盖某一楼的条目（无论是否过期） */
function coveringEntry(floor) {
    for (const e of sortedEntries()) {
        if (e.from <= floor && floor <= e.to) return e;
    }
    return null;
}

function mesText(m) {
    if (!m) return '';
    const swipes = m.swipes;
    const t = Array.isArray(swipes) && typeof m.swipe_id === 'number' ? swipes[m.swipe_id] : m.mes;
    return String(t ?? '');
}

function hashMsg(i, m) {
    const s = `${i}|${m.is_user ? 'U' : 'A'}|${m.name || ''}|${m.swipe_id ?? 0}|${mesText(m)}`;
    let h = 5381;
    for (let k = 0; k < s.length; k++) h = ((h << 5) + h + s.charCodeAt(k)) | 0;
    return h;
}

/** 一段楼层区间的指纹（用于检测 编辑/删除/重滚 造成的过期） */
function hashSpan(from, to) {
    const chat = ctx?.chat || [];
    let h = 7;
    const a = Math.max(0, Number(from) | 0);
    const b = Math.min(Number(to) | 0, chat.length - 1);
    for (let i = a; i <= b; i++) {
        const m = chat[i];
        if (!m) continue;
        h = (Math.imul(h, 31) + hashMsg(i, m)) | 0;
    }
    return h;
}

/** 校验各条目是否与当前楼层内容一致；不一致则标记 stale */
function validateEntries() {
    const st = store();
    if (!st) return false;
    const chat = ctx.chat || [];
    let changed = false;
    for (const e of st.entries) {
        if (!e || !Number.isFinite(e.from) || !Number.isFinite(e.to)) continue;
        const bad = e.from < 0 || e.to >= chat.length || hashSpan(e.from, e.to) !== e.hash;
        if (bad && !e.stale) { e.stale = true; changed = true; }
        else if (!bad && e.stale) { e.stale = false; changed = true; }
    }
    if (changed) saveMeta();
    return changed;
}

/* ------------------------------------------------------------------ */
/* 折叠窗口计算与同步                                                   */
/* ------------------------------------------------------------------ */

function isAiFloor(m) {
    return !!m && m.is_user !== true && !(m.is_system && !m.extra?.st_fs);
}

/** 折叠窗口：返回 keepStart（从 keepStart 起到末尾保留全文；折叠区为 [from, keepStart)） */
function computeWindow() {
    const chat = ctx?.chat || [];
    const s = settings();
    const len = chat.length;
    const n = Math.max(1, Number(s.keep_recent_ai) || 1);
    if (!len) return { keepStart: 0, len: 0 };

    let keptAI = 0;
    let keepStart = 0; // AI 楼不足 n 条 → 不折叠
    for (let i = len - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m) continue;
        // 用户手动隐藏的楼层不计入（本插件折叠的楼层带 st_fs 标记，仍按正常楼层计数）
        if (m.is_system && !m.extra?.st_fs) continue;
        if (m.is_user) continue;
        keptAI++;
        if (keptAI >= n) { keepStart = i; break; }
    }
    return { keepStart, len };
}

/** 当前需要折叠的楼层区间（null 表示没有折叠区） */
function foldRange() {
    const s = settings();
    const { keepStart, len } = computeWindow();
    const from = s.include_first ? 1 : 0;
    if (keepStart <= from) return null;
    return { from, to: Math.min(keepStart - 1, len - 1) };
}

/**
 * 把折叠状态同步到 chat（is_system）并刷新楼层 DOM 属性。
 * 折叠区内的楼层强制隐藏并打 st_fs 标记；曾由插件折叠、现已回到保留窗口的楼层解除隐藏
 * （用户手动 /hide 的楼层不碰）。
 */
async function syncHidden({ commit = true } = {}) {
    if (!ctx || !Array.isArray(ctx.chat) || !settings().enabled) return false;
    const chat = ctx.chat;
    const s = settings();
    const { keepStart, len } = computeWindow();
    const from = s.include_first ? 1 : 0;

    let changed = false;
    for (let i = 0; i < len; i++) {
        const m = chat[i];
        if (!m) continue;
        const inRange = i >= from && i < keepStart;
        if (inRange) {
            if (m.extra?.st_fs_revealed) continue; // 用户临时显示：暂不折叠（继续生成 / 恢复折叠逻辑时清除）
            if (!m.is_system) {
                m.is_system = true;
                changed = true;
                if (!m.extra) m.extra = {};
                m.extra.st_fs = 1; // 仅给由本插件隐藏的楼层打标（随聊天文件保存）
            }
        } else if (m.is_system && m.extra?.st_fs) {
            m.is_system = false;
            delete m.extra.st_fs;
            changed = true;
        }
    }

    if (changed) {
        refreshDomAttributes();
        if (commit) await saveChatNow();
        else scheduleChatSave();
    }
    return changed;
}

/** 停用扩展：解除所有由插件折叠的楼层，保留用户手动隐藏的楼层 */
async function unhideAllStamped() {
    if (!ctx || !Array.isArray(ctx.chat)) return false;
    let changed = false;
    for (const m of ctx.chat) {
        if (!m || !m.extra || !m.extra.st_fs) continue;
        delete m.extra.st_fs;
        if (m.is_system) m.is_system = false;
        changed = true;
    }
    if (changed) {
        refreshDomAttributes();
        await saveChatNow();
    }
    return changed;
}

/* ------------------------------------------------------------------ */
/* 临时显示被隐藏的楼层（设置页 · 旧对话调整用）                          */
/* ------------------------------------------------------------------ */

/** 清掉所有「临时显示」标记（不动 is_system；随后 syncHidden 会重新折叠） */
function clearRevealedMarkers() {
    let n = 0;
    for (const m of ctx?.chat || []) {
        if (m?.extra?.st_fs_revealed) { delete m.extra.st_fs_revealed; n++; }
    }
    return n;
}

/** 临时显示指定楼层（只处理本插件折叠的楼层；不改用户自己手动隐藏的楼层） */
function revealFloors(list) {
    const chat = ctx?.chat || [];
    let n = 0;
    for (const i of list) {
        const m = chat[i];
        if (!m || !m.extra?.st_fs) continue;   // 只处理本插件折叠的
        if (!m.is_system) continue;            // 已经显示（或不是隐藏状态）
        m.is_system = false;
        m.extra.st_fs_revealed = 1;
        n++;
    }
    if (n) {
        refreshDomAttributes();
        scheduleChatSave();
        updateAllUi();
    }
    return n;
}

/** 一键全显示：临时显示当前所有由本插件折叠的楼层 */
function revealAllFloors() {
    const chat = ctx?.chat || [];
    const list = [];
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (m && m.is_system && m.extra?.st_fs) list.push(i);
    }
    if (!list.length) {
        toastr?.info?.('当前没有被本插件折叠（隐藏）的楼层');
        return 0;
    }
    const n = revealFloors(list);
    toastr?.success?.(`已临时显示 ${n} 层被折叠的楼层（继续聊天或点「恢复折叠逻辑」会重新折叠）`);
    updateAllUi();
    return n;
}

/** 按输入的范围（支持 0-50、#0–#50、1,3,5-9）临时显示楼层 */
function revealByRangeInput() {
    if (!modalRoot) return 0;
    const el = modalRoot.querySelector('#stfs_reveal_range');
    const raw = String(el?.value || '').trim();
    const ranges = parseFloorRange(raw);
    if (!ranges.length) {
        toastr?.warning?.('范围格式无法识别：请输入形如 0-50 的楼层范围（也支持 #0–#50、1,3,5-9）');
        return 0;
    }
    const chat = ctx?.chat || [];
    const set = new Set();
    for (const r of ranges) {
        for (let i = Math.max(0, r.from); i <= Math.min(chat.length - 1, r.to); i++) set.add(i);
    }
    const n = revealFloors([...set]);
    if (n > 0) {
        toastr?.success?.(`已临时显示 ${n} 层被折叠的楼层`);
        if (el) el.value = '';
    } else {
        toastr?.info?.('这些楼层里没有被本插件折叠（或已显示）的楼层');
    }
    updateAllUi();
    return n;
}

/** 「恢复折叠逻辑」：清掉临时显示标记并重新按折叠窗口隐藏 */
async function restoreFoldLogic() {
    const n = clearRevealedMarkers();
    const changed = await syncHidden({ commit: true });
    validateEntries();
    injectSummary();
    updateAllUi();
    toastr?.info?.(n ? `已恢复插件的折叠逻辑（重新隐藏 ${n} 层）` : '当前没有临时显示的楼层；已按折叠逻辑重新同步');
    return changed;
}

/** 将楼层 DOM 的 is_system 属性与数据同步（浅刷新，避免整页重绘） */
function refreshDomAttributes() {
    const chat = ctx?.chat || [];
    for (let i = 0; i < chat.length; i++) {
        const el = document.querySelector(`.mes[mesid="${i}"]`);
        if (el) el.setAttribute('is_system', String(!!chat[i]?.is_system));
    }
    decorateFoldedFloors();
}

/** 折叠楼层的「摘要」小标签（挂在楼层号 #N 旁边，点击打开面板对应条目） */
function decorateFoldedFloors() {
    try {
        const entries = sortedEntries();
        const chat = ctx?.chat || [];
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        const map = new Map(); // floor -> entry
        for (const e of entries) {
            const a = Math.max(0, Number(e.from) | 0);
            const b = Math.min(Number(e.to) | 0, chat.length - 1);
            for (let i = a; i <= b; i++) {
                if (chat[i]?.is_system) map.set(i, e);
            }
        }
        chatEl.querySelectorAll('.stfs-floor-chip').forEach(el => {
            const f = Number(el.dataset.floor);
            if (!map.has(f)) el.remove();
        });
        for (const [i, e] of map) {
            const mesEl = chatEl.querySelector(`.mes[mesid="${i}"]`);
            if (!mesEl) continue;
            let chip = mesEl.querySelector('.stfs-floor-chip');
            if (!chip) {
                const idEl = mesEl.querySelector('.mesIDDisplay');
                if (!idEl) continue;
                chip = document.createElement('span');
                chip.className = 'stfs-floor-chip';
                chip.dataset.floor = String(i);
                chip.innerHTML = '<i class="fa-solid fa-scroll"></i> 摘要';
                idEl.insertAdjacentElement('afterend', chip);
            }
            chip.dataset.card = e.id;
            chip.title = `该楼层已折叠进摘要（${floorLabel(e)}），点击查看 / 编辑`;
        }
    } catch (e) { /* 装饰失败不影响主流程 */ }
}

async function saveChatNow() {
    if (chatSaving) { scheduleChatSave(); return; }
    chatSaving = true;
    const epoch = chatEpoch;
    try {
        if (epoch !== chatEpoch) return; // 已经开始切换聊天：这次保存作废，别把旧数据写进新聊天
        await ctx.saveChat();
    }
    catch (e) { warn('保存聊天失败', e); }
    finally { chatSaving = false; }
}
function scheduleChatSave() {
    clearTimeout(chatSaveTimer);
    const epoch = chatEpoch;
    chatSaveTimer = setTimeout(() => { if (epoch !== chatEpoch) return; void saveChatNow(); }, 800);
}

/* ------------------------------------------------------------------ */
/* 缺失摘要 / 待办                                                      */
/* ------------------------------------------------------------------ */

/** 还没有任何摘要条目覆盖的 AI 楼层（不限于折叠区；用于「未摘要楼层」与批量补摘） */
function missingAiFloors() {
    if (!settings().enabled) return [];
    const chat = ctx?.chat || [];
    const entries = sortedEntries();
    const out = [];
    let ei = 0;
    for (let i = 0; i < chat.length; i++) {
        while (ei < entries.length && entries[ei].to < i) ei++;
        const covered = ei < entries.length && entries[ei].from <= i && i <= entries[ei].to;
        if (!covered && isAiFloor(chat[i])) out.push(i);
    }
    return out;
}

/**
 * 取下一条可自动合并的批次：只从「已经离开保留窗口」的折叠区里找连续 N 个没有摘要的 AI 楼层。
 * - 必须凑满 N 个，未满不会提前摘要；
 * - 遇到已有摘要条目就断开，绝不把已有摘要或仍在保留窗口里的楼层卷进来；
 * - 返回 { from, to, floors, size }，from/to 是这一批最早/最晚 AI 楼层的闭区间（中间的用户楼层一起取原文）。
 */
function nextAutoBatchRange() {
    const s = settings();
    if (!s.enabled || !s.batch_auto) return null;
    const size = normalizeBatchSize(s.batch_size);
    const fold = foldRange();
    if (!fold) return null;
    const chat = ctx?.chat || [];
    const run = [];
    for (let i = fold.from; i <= fold.to; i++) {
        if (coveringEntry(i)) { run.length = 0; continue; }
        if (!isAiFloor(chat[i])) continue;
        run.push(i);
        if (run.length >= size) {
            const floors = run.slice(0, size);
            return { from: floors[0], to: floors[floors.length - 1], floors, size };
        }
    }
    return null;
}

/** 需要留在保留窗口里的楼层（从 keepStart 起），用于提示/日志 */
/* ------------------------------------------------------------------ */
/* 摘要注入                                                            */
/* ------------------------------------------------------------------ */

const POS_IN_CHAT = () => ctx.extension_prompt_types?.IN_CHAT ?? 1;
const ROLE_NUM = () => ({
    system: ctx.extension_prompt_roles?.SYSTEM ?? 0,
    user: ctx.extension_prompt_roles?.USER ?? 1,
    assistant: ctx.extension_prompt_roles?.ASSISTANT ?? 2,
});

/** 把注入模板里的占位符替换成实际值（并尽量应用酒馆宏，如 {{user}}） */
function applyInjectTemplate(tpl, vars) {
    let v = String(tpl ?? '');
    v = v.replace(/\{from\}/g, String(vars.from));
    v = v.replace(/\{to\}/g, String(vars.to));
    v = v.replace(/\{count\}/g, String(vars.count));
    try { if (typeof ctx?.substituteParams === 'function') v = ctx.substituteParams(v); } catch { /* noop */ }
    return v;
}

function buildInjectionText() {
    const s = settings();
    if (!s.enabled) return '';
    const st = store();
    if (!st) return '';
    const fold = foldRange();
    if (!fold) return '';
    const entries = sortedEntries().filter(e => e.text && e.from <= fold.to && e.to >= fold.from);
    if (!entries.length) {
        return `（更早的第 ${fold.from}–${fold.to} 楼已折叠，暂无摘要。）`;
    }
    // 不再给每条摘要加〔#N 楼摘要〕/〔合并总结〕这类标签：直接拼接摘要正文，
    // 避免这些标注被发给 AI 后打断剧情行文 / 让模型模仿格式。外层可编辑的前缀与结尾仍然保留。
    const parts = entries.map(e => String(e.text ?? '').trim()).filter(t => t !== '');
    const vars = { from: fold.from, to: fold.to, count: entries.length };
    const prefix = applyInjectTemplate(s.inject_prefix, vars);
    const suffix = applyInjectTemplate(s.inject_suffix, vars);
    const chunks = [];
    if (prefix.trim() !== '') chunks.push(prefix.replace(/\s+$/, ''));
    chunks.push(parts.join('\n\n'));
    if (suffix.trim() !== '') chunks.push(suffix.replace(/^\s+/, ''));
    return chunks.join('\n');
}

function injectSummary() {
    if (!ctx?.setExtensionPrompt) return;
    const s = settings();
    const roles = ROLE_NUM();
    ctx.setExtensionPrompt(
        PROMPT_KEY,
        buildInjectionText(),
        POS_IN_CHAT(),
        Math.max(0, Number(s.depth) || 0),
        !!s.scan,
        roles[s.role] ?? roles.system,
    );
    injectTimeAnchor();
}

/** 「正文时间锚点」的系统消息文本：仅在 启用 + 时间线 + 正文时间锚点 都开启时返回（否则空字符串） */
function buildTimeAnchorPrompt() {
    const s = settings();
    if (!s.enabled || !s.timeline || !s.time_anchor) return '';
    return String(s.time_anchor_prompt || '').trim() || DEFAULT_TIME_ANCHOR_PROMPT;
}

/**
 * 把「正文时间锚点」作为系统消息注入【正文生成】的上下文（独立 key，不影响摘要 API 请求）。
 * 用 setExtensionPrompt：IN_CHAT + depth 0 + system 角色 → 紧贴本轮正文生成之前。
 */
function injectTimeAnchor() {
    if (!ctx?.setExtensionPrompt) return;
    try {
        const roles = ROLE_NUM();
        ctx.setExtensionPrompt(
            TIME_ANCHOR_KEY,
            buildTimeAnchorPrompt(),
            POS_IN_CHAT(),
            0,
            false,
            roles.system,
        );
    } catch (e) { warn('注入正文时间锚点失败', e); }
}

/* ------------------------------------------------------------------ */
/* 副 API 调用                                                         */
/* ------------------------------------------------------------------ */

function isRealGeneration(type) {
    const t = String(type ?? '').toLowerCase();
    if (t.includes('quiet')) return false;   // quiet / quiet_generate 等
    if (t === 'impersonate') return false;   // 用户视角代写
    return true;
}

function finishUrl(u, { needV1 }) {
    let url = String(u || '').trim();
    if (!url) return url;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    url = url.replace(/\/+$/, '');
    if (needV1 && /^https?:\/\/[^/?#]+$/.test(url)) url += '/v1'; // 纯域名自动补 /v1
    return url;
}

/** 统一取回上游 JSON 里的文本 */
function pickContent(data) {
    return String(
        data?.choices?.[0]?.message?.content
        ?? data?.choices?.[0]?.text
        ?? data?.content
        ?? '',
    ).trim();
}

function throwFromResponse(resp, data, rawText) {
    const em = typeof data?.error === 'string'
        ? data.error
        : data?.error?.message || data?.message || '';
    throw new Error(`副 API 请求失败 (${resp.status})${em ? '：' + em : (rawText ? '：' + rawText.slice(0, 160) : '')}`);
}

/** 单次摘要 API 的等待上限（毫秒）：设置项 api_timeout_sec，默认 180 秒 */
function timeoutMs() {
    const v = Number(settings().api_timeout_sec);
    const sec = Number.isFinite(v) && v > 0 ? v : 180;
    return sec * 1000;
}

/** 给 Promise 加超时：超时直接 reject（底层请求不一定能取消） */
function withTimeout(promise, label = 'API ') {
    const ms = timeoutMs();
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}响应超时（${Math.round(ms / 1000)} 秒）`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** fetch + 超时：用 AbortController 真正中止请求 */
async function fetchWithTimeout(url, options) {
    const ms = timeoutMs();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
        return await fetch(url, { ...options, signal: ctrl.signal });
    } catch (e) {
        if (ctrl.signal.aborted) throw new Error(`API 响应超时（${Math.round(ms / 1000)} 秒）`);
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

/** 摘要请求的最大输出 tokens（默认 30000；无效值回退默认） */
function configuredSummaryMaxTokens(s) {
    const raw = s?.max_tokens;
    if (raw === undefined || raw === null || raw === '') return DEFAULT_MAX_TOKENS;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.max(64, Math.floor(n)) : DEFAULT_MAX_TOKENS;
}

/** 摘要请求的温度（默认 1；允许显式设为 0，不会因为 0 是假值而回退） */
function configuredSummaryTemperature(s, max = 2) {
    const raw = s?.temperature;
    if (raw === undefined || raw === null || raw === '') return Math.min(max, DEFAULT_TEMPERATURE);
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : Math.min(max, DEFAULT_TEMPERATURE);
}

/** 直调酒馆后端 /api/backends/chat-completions/generate（自带 base-url + key，与主连接无关） */
async function viaCustomBackend(messages) {
    const s = settings();
    const url = '/api/backends/chat-completions/generate';
    const headers = ctx.getRequestHeaders();
    const model = String(s.api_model || '').trim();
    const maxTokens = configuredSummaryMaxTokens(s);
    const temperature = configuredSummaryTemperature(s);

    let body;
    if (s.api_channel === 'claude') {
        body = {
            chat_completion_source: 'claude',
            reverse_proxy: finishUrl(s.api_url, { needV1: true }),
            proxy_password: s.api_key || '',
            model,
            messages,
            max_tokens: maxTokens,
            temperature: configuredSummaryTemperature(s, 1),
            stream: false,
        };
    } else if (s.api_channel === 'custom') {
        body = {
            chat_completion_source: 'custom',
            custom_url: finishUrl(s.api_url, { needV1: false }),
            // custom 源的服务器默认 Authorization 排在自定义头之前，靠这里覆盖注入密钥
            // （内容为 JSON 字符串 —— YAML 是 JSON 超集，解析失败会被服务端静默忽略）
            custom_include_headers: JSON.stringify({ Authorization: `Bearer ${s.api_key || ''}` }),
            custom_include_body: JSON.stringify({ temperature, max_tokens: maxTokens }),
            model,
            messages,
            stream: false,
        };
    } else { // openai / 任意 OpenAI 兼容
        body = {
            chat_completion_source: 'openai',
            reverse_proxy: finishUrl(s.api_url, { needV1: true }),
            proxy_password: s.api_key || '',
            model,
            messages,
            temperature,
            max_tokens: maxTokens,
            stream: false,
        };
    }

    const resp = await fetchWithTimeout(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const rawText = await resp.text();
    let data = null;
    try { data = JSON.parse(rawText); } catch { /* 非 JSON */ }
    if (!resp.ok || data?.error) throwFromResponse(resp, data, rawText);
    const content = pickContent(data);
    if (!content) throw new Error('副 API 未返回文本内容');
    return content;
}

/** 跟随当前主 API（官方 quiet 通道 generateRaw） */
async function viaMain(messages) {
    if (typeof ctx.generateRaw !== 'function') throw new Error('当前酒馆版本不支持 generateRaw');
    const sys = messages.find(m => m.role === 'system')?.content ?? '';
    const user = messages.filter(m => m.role !== 'system').map(m => m.content).join('\n\n');
    const params = { prompt: user };
    if (sys) params.systemPrompt = sys;
    params.responseLength = configuredSummaryMaxTokens(settings());
    const out = await withTimeout(ctx.generateRaw(params), '主 API ');
    const text = String(out ?? '').trim();
    if (!text) throw new Error('主 API 未返回文本内容');
    return text;
}

async function callLLM(messages, kind = 'summary') {
    recordRequestStats(messages, kind);
    suppressInterceptor = true;
    try {
        const mode = settings().api_mode;
        if (mode === 'custom') return await viaCustomBackend(messages);
        return await viaMain(messages);
    } finally {
        suppressInterceptor = false;
    }
}

/** 拉取副 API 的模型列表（openai / custom 通道） */
async function fetchModels() {
    const s = settings();
    if (!String(s.api_url || '').trim()) throw new Error('请先填写接口地址');
    const headers = ctx.getRequestHeaders();
    let body;
    if (s.api_channel === 'custom') {
        body = {
            chat_completion_source: 'custom',
            custom_url: finishUrl(s.api_url, { needV1: false }),
            custom_include_headers: JSON.stringify({ Authorization: `Bearer ${s.api_key || ''}` }),
        };
    } else {
        body = {
            chat_completion_source: 'openai',
            reverse_proxy: finishUrl(s.api_url, { needV1: true }),
            proxy_password: s.api_key || '',
        };
    }
    const resp = await fetchWithTimeout('/api/backends/chat-completions/status', { method: 'POST', headers, body: JSON.stringify(body) });
    const rawText = await resp.text();
    let data = null;
    try { data = JSON.parse(rawText); } catch { /* noop */ }
    if (!resp.ok || data?.error) throwFromResponse(resp, data, rawText);
    const list = Array.isArray(data?.data) ? data.data : [];
    return list.map(x => x?.id).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* 摘要生成：单楼层摘要 / 区间重建 / 合并总结                            */
/* ------------------------------------------------------------------ */

function cleanOutput(text) {
    let t = String(text ?? '');
    t = t.replace(/<think>[\s\S]*?<\/think>/gi, '');
    t = t.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '');
    return t.trim();
}

function cleanForPrompt(text) {
    return String(text ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim();
}

/**
 * 正文时间锚点：从消息原文里解析 <time_start>…</time_start> / <time_end>…</time_end> 标签；
 * 同时兼容旧聊天的 <bbs_start>…</bbs_start> / <bbs_end>…</bbs_end>（同一封消息优先新标签）。
 * 返回 { start, end }（有任一个就返回，缺的用另一个补）；没有锚点返回 null。
 */
function extractTimeAnchors(text) {
    const src = String(text ?? '');
    const pick = (kind) => {
        for (const prefix of ['time', 'bbs']) {
            const m = src.match(new RegExp(`<${prefix}_${kind}(?:\\s[^>]*)?>\\s*([^<]{0,120}?)\\s*<\\/${prefix}_${kind}>`, 'i'));
            if (m) return m[1].trim();
        }
        return '';
    };
    const start = pick('start');
    const end = pick('end');
    if (!start && !end) return null;
    return { start: start || end, end: end || start };
}

/** 去掉正文里的时间锚点标签（新 time_* 与旧 bbs_* 都去掉，连同标签内的时间文字），避免它们被抄进摘要 */
function stripTimeAnchorTags(text) {
    let t = String(text ?? '');
    for (const tag of TIME_ANCHOR_TAG_NAMES) {
        t = t.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
    }
    return t
        .replace(/<\/?(?:time|bbs)_(?:start|end)\b[^>]*>/gi, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * 把一段楼层原文拼成可读转录（限长），并返回长度/截断信息。
 * 范围总结用它提前提示用户会不会截断，避免生成一条「名义覆盖全范围、实际漏掉后半段」的摘要。
 */
function buildTranscriptInfo(from, to) {
    const chat = ctx.chat || [];
    const blocks = [];
    let sourceChars = 0;
    for (let i = from; i <= to && i < chat.length; i++) {
        const m = chat[i];
        if (!m) continue;
        const text = cleanForPrompt(stripTimeAnchorTags(mesText(m)));
        if (!text) continue;
        sourceChars += text.length;
        blocks.push({
            index: i,
            line: `【第 ${i} 楼 · ${m?.is_user ? '用户' : 'AI'}${m?.name ? ' · ' + m.name : ''}】\n${text}`,
        });
    }
    const lines = [];
    let usedChars = 0;
    let includedCount = 0;
    let lastIncluded = from - 1;
    let truncated = false;
    for (const block of blocks) {
        const separator = lines.length ? 2 : 0; // 行之间用 \n\n 连接，也计入单次发送上限
        if (usedChars + separator + block.line.length > MAX_TRANSCRIPT_CHARS) { truncated = true; break; }
        lines.push(block.line);
        usedChars += separator + block.line.length;
        includedCount++;
        lastIncluded = block.index;
    }
    let text = lines.join('\n\n');
    if (truncated) text = '（注：本段楼层原文过长，后文已省略；请仅根据以下可见内容生成摘要。）\n\n' + text;
    return {
        text, truncated, includedCount,
        omittedCount: blocks.length - includedCount,
        lastIncluded, sourceChars, usedChars,
    };
}

/** 把一段楼层原文拼成可读转录（限长） */
function buildTranscript(from, to) {
    return buildTranscriptInfo(from, to).text;
}

/** 单楼层摘要的 user 消息：说明 + （上一楼用户消息作参考）+ 本楼原文 + （时间锚点联动） */
function buildFloorUserContent(floor) {
    const chat = ctx.chat || [];
    const parts = [];
    const s = settings();
    parts.push(`角色（AI）：${ctx.name2 || '？？？'}\n用户：${ctx.name1 || 'User'}\n本次要总结的楼层：#${floor}（AI 回复）`);
    const prev = floor > 0 ? chat[floor - 1] : null;
    if (prev && prev.is_user) {
        const ptxt = cleanForPrompt(stripTimeAnchorTags(mesText(prev))).slice(0, 600);
        if (ptxt) parts.push(`【上一层（#${floor - 1}，用户消息）· 仅作理解参考，不必写进摘要】\n${ptxt}`);
    }
    // 正文时间锚点 → 摘要时间联动：本楼正文首尾的 <time_start>/<time_end> 标签时间，直接作为摘要的【剧情时间】
    if (s.timeline) {
        const anchor = extractTimeAnchors(mesText(chat[floor]));
        if (anchor) {
            const span = anchor.start === anchor.end ? anchor.start : `${anchor.start} - ${anchor.end}`;
            parts.push(`【本楼时间锚点（来自正文首尾的 <time_start>/<time_end> 标签，比正文里的描述更准确）】\n时间：${span}\n写摘要开头的【剧情时间】时请直接采用这个时间（写成【${span}】），不要另行猜测。`);
        }
    }
    parts.push(`【第 ${floor} 楼原文（需要总结的内容）】\n${cleanForPrompt(stripTimeAnchorTags(mesText(chat[floor])))}`);
    return parts.join('\n\n');
}

/** 区间重建（合并总结「重新生成」）的 user 消息 */
function buildRangeUserContent(from, to, info = buildTranscriptInfo(from, to)) {
    const chat = ctx.chat || [];
    let content = `角色（AI）：${ctx.name2 || '？？？'}\n用户：${ctx.name1 || 'User'}\n本次需要整理第 ${from}–${to} 楼（共 ${to - from + 1} 个楼层）。\n\n【本段楼层原文】\n${info.text}`;
    if (settings().timeline) {
        const lines = [];
        for (let i = from; i <= to && i < chat.length; i++) {
            const a = extractTimeAnchors(mesText(chat[i]));
            if (a) lines.push(`#${i}: ${a.start === a.end ? a.start : `${a.start} → ${a.end}`}`);
        }
        if (lines.length) {
            content += `\n\n【本段各楼时间锚点（来自正文首尾的 <time_start>/<time_end> 标签，优先以此为准）】\n${lines.join('\n')}\n合并后的摘要开头请使用其中的最早时间到最晚时间作为【剧情时间】，不要另行猜测。`;
        }
    }
    return content;
}

/** 合并总结的 user 消息：所选摘要按楼层顺序列出 */
function buildMergeUserContent(entries) {
    const lines = entries.map(e => `〔${floorLabel(e)}〕\n${e.text}`);
    return `需要合并的摘要如下（按楼层顺序）：\n\n${lines.join('\n\n')}`;
}

/** 每层 / 区间摘要的 system 提示词：用户提示词（或默认）+ 可选的时间线附加要求 */
function floorSystemPrompt(s) {
    const base = String(s.prompt || '').trim() || DEFAULT_PROMPT;
    if (!s.timeline) return base;
    const tl = String(s.timeline_prompt || '').trim() || TIMELINE_REQUIREMENT;
    return `${base}\n\n${tl}`;
}

/** 原文范围总结的 system 提示词：独立的 range_prompt（或默认）+ 可选的时间线要求 */
function rangeSystemPrompt(s) {
    const base = String(s.range_prompt || '').trim() || DEFAULT_RANGE_PROMPT;
    if (!s.timeline) return base;
    return `${base}\n\n${RANGE_TIMELINE_REQUIREMENT}`;
}

/**
 * 摘要时附带的「当前上下文」块（只看目标楼层及之前，不读后面）：
 *   1) 已注入的摘要：只取「完全位于目标楼层之前」（entry.to < excludeFrom）的条目；
 *   2) 保留窗口内未被隐藏的楼层原文（!is_system）：只从 excludeTo 楼开始往前取，≤ excludeTo 的楼层。
 * 目标范围（excludeFrom–excludeTo）本身的原文不在这里读（它在「本段楼层原文」里）。
 * 不包含目标楼层之后的任何内容；也不包含角色卡 / 世界书等其它内容。
 */
function buildContextBlock(excludeFrom, excludeTo) {
    const chat = ctx.chat || [];
    const parts = [];
    const limitTo = Math.max(0, Math.min(chat.length - 1, Number.isFinite(Number(excludeTo)) ? Number(excludeTo) : chat.length - 1));

    // 1) 摘要：只取完全位于目标楼层之前、且属于当前注入折叠范围的条目
    const fold = foldRange();
    if (fold) {
        const pastEntries = sortedEntries().filter(e =>
            e.text && e.to < excludeFrom && e.to >= fold.from && e.from <= fold.to
        );
        const pastText = pastEntries.map(e => String(e.text ?? '').trim()).filter(Boolean).join('\n\n');
        if (pastText) {
            parts.push(`【第 ${pastEntries[0].from}–${pastEntries[pastEntries.length - 1].to} 楼的摘要（目标楼层之前，按楼层顺序）】\n${pastText}`);
        }
    }

    // 2) 原文：从目标楼层开始往前，不读目标楼层之后；被折叠隐藏的楼层不读（其摘要见上）
    const lines = [];
    let total = 0;
    for (let i = limitTo; i >= 0; i--) {
        if (i >= excludeFrom && i <= excludeTo) continue;
        const m = chat[i];
        if (!m || m.is_system) continue;
        const text = cleanForPrompt(stripTimeAnchorTags(mesText(m)));
        if (!text) continue;
        const line = `【第 ${i} 楼 · ${m.is_user ? '用户' : 'AI'}${m.name ? ' · ' + m.name : ''}】\n${text}`;
        if (total + line.length > MAX_TRANSCRIPT_CHARS) break;
        lines.unshift(line);
        total += line.length;
    }
    if (lines.length) parts.push('【保留窗口内的楼层原文（按时间顺序，只到目标楼层为止）】\n' + lines.join('\n\n'));
    if (!parts.length) return '';
    return `【当前对话上下文（截至第 ${limitTo} 楼，只含目标楼层之前的内容；仅供理解剧情与时间线参考，不要复述）】\n${parts.join('\n\n')}\n【上下文结束】`;
}

/** 记录某层摘要失败（插件内标注：未摘要楼层芯片上的 ⚠；下次发送新消息时自动重试） */
function markFloorFailure(floor, e) {
    try {
        const st = store();
        if (!st) return;
        if (!st.failures || typeof st.failures !== 'object') st.failures = {};
        st.failures[floor] = { message: String(e?.message || e || '未知错误').slice(0, 300), at: Date.now() };
        saveMeta();
        updateAllUi();
    } catch { /* noop */ }
}

/** 总结单层 AI 回复（失败会记录到 st.failures 并继续抛出；成功时清除该层失败标记） */
async function summarizeFloor(floor, opts = {}) {
    const mdRef = ctx?.chatMetadata;
    try {
        return await summarizeFloorInner(floor, opts);
    } catch (e) {
        // 若失败原因是「请求期间切换了聊天」→ 不要把失败标记写到新聊天的元数据里
        if (ctx?.chatMetadata === mdRef) markFloorFailure(floor, e);
        throw e;
    }
}

/**
 * 读取世界书：用酒馆的 getWorldInfoPrompt 按当前可见楼层文本做一次 dry-run 扫描（不触发事件），
 * 返回命中的世界书文本（worldInfoBefore/After/Depth，或 worldInfoString 兜底）。
 */
async function getWorldInfoText() {
    const fn = ctx?.getWorldInfoPrompt;
    if (typeof fn !== 'function') return '';
    try {
        const chat = ctx.chat || [];
        const texts = chat
            .filter(m => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim())
            .map(m => m.mes);
        if (!texts.length) return '';
        const maxCtx = Number(ctx.maxContext) > 0 ? Number(ctx.maxContext) : 4096;
        const wi = await fn(texts, maxCtx, true);
        if (!wi) return '';
        const parts = [];
        if (wi.worldInfoBefore) parts.push(String(wi.worldInfoBefore));
        if (wi.worldInfoAfter) parts.push(String(wi.worldInfoAfter));
        if (Array.isArray(wi.worldInfoDepth)) {
            for (const d of wi.worldInfoDepth) {
                if (Array.isArray(d?.entries)) parts.push(d.entries.map(String).join('\n'));
            }
        }
        if (!parts.length && wi.worldInfoString) parts.push(String(wi.worldInfoString));
        const text = parts.join('\n').trim();
        if (!text) return '';
        return `【世界书设定（World Info 扫描命中，仅供参考）】\n${text}\n【世界书设定结束】`;
    } catch (e) {
        console.warn('[古法摘要] 读取世界书失败', e);
        return '';
    }
}

/** 总结单层 AI 回复的内层实现；若该层已有单层条目则更新它 */
async function summarizeFloorInner(floor, { entry = null } = {}) {
    const chat = ctx.chat || [];
    const m = chat[floor];
    if (!m || m.is_user) throw new Error(`第 ${floor} 楼不是 AI 回复楼层`);
    if (entry && (entry.kind === 'merged' || entry.from !== entry.to)) throw new Error('该条目是合并总结，请用区间重建');
    const mdRef = ctx.chatMetadata;
    const s = settings();
    const system = floorSystemPrompt(s);
    const baseContent = buildFloorUserContent(floor);
    let userContent = s.use_context ? `${baseContent}\n\n${buildContextBlock(floor, floor)}` : baseContent;
    if (s.use_world_info) {
        const wiText = await getWorldInfoText();
        if (wiText) userContent += `\n\n${wiText}`;
    }
    const messages = [
        { role: 'system', content: system },
        { role: 'user', content: userContent },
    ];
    const raw = await callLLM(messages, 'floor');
    const text = cleanOutput(raw);
    if (!text) throw new Error('模型未返回有效内容');
    refreshCtx(); if (ctx.chatMetadata !== mdRef) throw new Error('聊天已切换，已取消写入摘要');

    const st = store();
    if (!st) throw new Error('聊天元数据不可用');
    if (st.failures && st.failures[floor]) delete st.failures[floor];
    let target = entry || st.entries.find(e => e.from === floor && e.to === floor) || null;
    if (target) {
        target.from = floor;
        target.to = floor;
        target.kind = 'floor';
        target.text = text;
        target.updatedAt = nowLabel();
        target.hash = hashSpan(floor, floor);
        target.stale = false;
        target.manual = false;
    } else {
        target = {
            id: genId(),
            from: floor,
            to: floor,
            kind: 'floor',
            text,
            updatedAt: nowLabel(),
            hash: hashSpan(floor, floor),
            stale: false,
            manual: false,
        };
        st.entries.push(target);
    }
    saveMeta();
    injectSummary();
    updateAllUi();
    return text;
}

/**
 * 请求模型总结一段原始楼层正文（requestKind: range = 重建已有区间摘要；raw-range = 按范围直接总结原文）。
 * 返回清洗后的摘要文本；不修改摘要库存，由调用方负责写入 / 替换。
 */
async function requestRangeSummaryText(from, to, { requestKind = 'range', transcript = null } = {}) {
    const chat = ctx?.chat || [];
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to >= chat.length) {
        throw new Error('楼层范围无效');
    }
    const mdRef = ctx.chatMetadata;
    const beforeHash = hashSpan(from, to);
    const s = settings();
    const info = transcript || buildTranscriptInfo(from, to);
    if (info.truncated) throw new Error(`范围 #${from}–#${to} 的原文超过单次发送上限（${MAX_TRANSCRIPT_CHARS} 字符），请缩小范围后分段总结`);
    if (!info.includedCount) throw new Error('所选范围没有可读取的正文内容');
    const system = rangeSystemPrompt(s);
    const baseContent = buildRangeUserContent(from, to, info);
    let userContent = s.use_context ? `${baseContent}\n\n${buildContextBlock(from, to)}` : baseContent;
    if (s.use_world_info) {
        const wiText = await getWorldInfoText();
        if (wiText) userContent += `\n\n${wiText}`;
    }
    const messages = [
        { role: 'system', content: system },
        { role: 'user', content: userContent },
    ];
    const raw = await callLLM(messages, requestKind);
    const text = cleanOutput(raw);
    if (!text) throw new Error('模型未返回有效内容');
    refreshCtx();
    if (ctx.chatMetadata !== mdRef) throw new Error('聊天已切换，已取消写入摘要');
    if (hashSpan(from, to) !== beforeHash) throw new Error('请求期间楼层内容发生变化，已取消写入总结');
    return text;
}

/** 用原始楼层原文重建一条区间条目（合并总结的「重新生成」） */
async function summarizeRange(from, to, entry) {
    if (!entry) throw new Error('缺少要更新的摘要条目');
    const text = await requestRangeSummaryText(from, to);

    entry.text = text;
    entry.from = from;
    entry.to = to;
    entry.kind = from === to ? 'floor' : 'merged';
    entry.updatedAt = nowLabel();
    entry.hash = hashSpan(from, to);
    entry.stale = false;
    entry.manual = false;
    const stR = store();
    if (stR?.failures) { for (let i = from; i <= to; i++) delete stR.failures[i]; }
    saveMeta();
    injectSummary();
    updateAllUi();
    return text;
}

/**
 * 通用的忙碌任务包装：同一时间只允许一个摘要任务；完成后刷新界面。
 * @returns {Promise<any>} fn 的返回值；被拒绝/失败时返回 undefined
 */
async function runBusy(label, fn) {
    if (busy) { toastr?.warning?.('摘要正在生成中，请稍候'); return undefined; }
    busy = true;
    busyLabel = label;
    updateAllUi();
    try {
        return await fn();
    } catch (e) {
        console.error('[古法摘要] 任务失败', e);
        toastr?.error?.(String(e?.message || e), '古法摘要：操作失败');
        return undefined;
    } finally {
        busy = false;
        busyLabel = '';
        updateAllUi();
    }
}

/** 重新生成一条已有条目（单层 → 单层摘要；区间 → 原文区间重建） */
function regenEntry(id) {
    const entry = store()?.entries.find(e => e.id === id);
    if (!entry) return;
    const label = floorLabel(entry);
    void runBusy(`重新生成 ${label} 摘要…`, async () => {
        pushUndo(`重新生成 ${label} 摘要`);
        if (entry.kind === 'merged' || entry.from !== entry.to) {
            await summarizeRange(entry.from, entry.to, entry);
        } else {
            await summarizeFloor(entry.from, { entry });
        }
        toastr?.success?.(`${label} 摘要已重新生成`);
    });
}

/** 手动为某个缺失摘要的楼层生成摘要 */
function genFloor(floor) {
    const chat = ctx?.chat || [];
    if (!isAiFloor(chat[floor])) { toastr?.warning?.(`#${floor} 不是可总结的 AI 回复楼层`); return; }
    void runBusy(`正在生成 #${floor} 楼摘要…`, async () => {
        await summarizeFloor(floor);
        toastr?.success?.(`#${floor} 楼摘要已生成`);
    });
}

/** 依次补摘给定楼层（调用方负责 busy 状态 / 界面刷新）；返回实际生成的层数 */
async function summarizeFloorsLoop(floors) {
    let done = 0;
    for (const f of floors) {
        busyLabel = `正在补摘 #${f} 楼（${done + 1}/${floors.length}）…`;
        updateAllUi();
        const chat = ctx.chat || [];
        if (!isAiFloor(chat[f]) || coveringEntry(f)) continue;
        await summarizeFloor(f);
        done++;
    }
    return done;
}

/** 批量补摘所有还没有摘要的 AI 楼层（「未摘要楼层」区块的批量补摘按钮） */
function fillMissing() {
    const floors = missingAiFloors();
    if (!floors.length) { toastr?.info?.('没有缺失摘要的 AI 楼层'); return; }
    void runBusy(`批量补摘（${floors.length} 层）…`, async () => {
        const done = await summarizeFloorsLoop(floors);
        if (done) toastr?.success?.(`已补齐 ${done} 层摘要`);
    });
}

/** 把勾选的若干条摘要合并成一条「合并总结」（原条目被取代） */
function mergeSelected() {
    if (busy) { toastr?.warning?.('摘要正在生成中，请稍候'); return; }
    const st = store();
    if (!st) return;
    const chosen = sortedEntries().filter(e => selectedEntries.has(e.id));
    if (chosen.length < 2) { toastr?.info?.('请至少勾选 2 条摘要再合并'); return; }
    const from = Math.min(...chosen.map(e => e.from));
    const to = Math.max(...chosen.map(e => e.to));
    const ok = window.confirm(
        `将勾选的 ${chosen.length} 条摘要（${chosen.map(e => floorLabel(e)).join('、')}）合并为一条「合并总结」？\n` +
        `合并后覆盖范围：#${from}–#${to}，原条目会被合并结果取代。`
    );
    if (!ok) return;
    pushUndo('合并摘要');

    void runBusy('正在合并所选摘要…', async () => {
        const mdRef = ctx.chatMetadata;
        const messages = [
            { role: 'system', content: (String(settings().merge_prompt || '').trim() || DEFAULT_MERGE_PROMPT)
                + (settings().timeline ? `\n\n${MERGE_TIMELINE_REQUIREMENT}` : '') },
            { role: 'user', content: buildMergeUserContent(chosen) },
        ];
        const raw = await callLLM(messages, 'merge');
        const text = cleanOutput(raw);
        if (!text) throw new Error('模型未返回有效内容');
        refreshCtx(); if (ctx.chatMetadata !== mdRef) throw new Error('聊天已切换，已取消写入摘要');

        const ids = new Set(chosen.map(e => e.id));
        st.entries = st.entries.filter(e => !ids.has(e.id));
        st.entries.push({
            id: genId(),
            from,
            to,
            kind: from === to ? 'floor' : 'merged',
            text,
            updatedAt: nowLabel(),
            hash: hashSpan(from, to),
            stale: false,
            manual: false,
            members: chosen.map(e => floorLabel(e)),
        });
        selectedEntries.clear();
        st.lastMerge = { from, to, at: Date.now() };
        mergeRangeText = '';
        saveMeta();
        injectSummary();
        updateAllUi();
        toastr?.success?.(`已将 ${chosen.length} 条摘要合并为 #${from}–#${to} 的合并总结；下一次可从 #${to + 1} 楼开始（如 ${to + 1}-${to + 30}）`);
    });
}

/**
 * 读取 [from,to] 的原始对话，直接生成一条覆盖该范围的摘要并写入库存。
 * 调用前必须已经校验范围且 info.truncated === false；失败不修改原摘要。
 */
async function summarizeRawFloors(from, to, { transcript = null, requestedTo = to } = {}) {
    const text = await requestRangeSummaryText(from, to, { requestKind: 'raw-range', transcript });
    refreshCtx();
    const st = store();
    if (!st) throw new Error('聊天元数据不可用');

    // 写入前再确认没有「部分重叠」的旧摘要：完整落在范围内的会被替换，伸出范围外的不能悄悄删掉。
    const partial = sortedEntries().filter(e => e.from <= to && e.to >= from && !(e.from >= from && e.to <= to));
    if (partial.length) {
        throw new Error(`范围与已有摘要 ${partial.slice(0, 4).map(e => floorLabel(e)).join('、')} 部分重叠，已取消写入`);
    }
    pushUndo(`总结第 ${from}–${to} 楼原文`);
    const removed = st.entries.filter(e => e && e.from >= from && e.to <= to);
    const removedIds = new Set(removed.map(e => e.id));
    st.entries = st.entries.filter(e => !removedIds.has(e?.id));
    for (const id of removedIds) {
        dirtyEntries.delete(id);
        selectedEntries.delete(id);
    }
    st.entries.push({
        id: genId(),
        from,
        to,
        kind: from === to ? 'floor' : 'merged',
        text,
        updatedAt: nowLabel(),
        hash: hashSpan(from, to),
        stale: false,
        manual: false,
    });
    if (st.failures && typeof st.failures === 'object') {
        for (let i = from; i <= to; i++) delete st.failures[i];
    }
    st.lastMerge = { from, to, at: Date.now() };
    mergeRangeText = '';
    saveMeta();
    injectSummary();
    updateAllUi();
    const tail = requestedTo > to
        ? `（因单次长度上限，本次只包含 #${from}–#${to}；剩余可输入 ${to + 1}-${requestedTo} 继续）`
        : '';
    toastr?.success?.(`已将 #${from}–#${to} 楼原文总结为一条摘要${tail}`);
    return text;
}

/** 记录自动批次失败（每个参与的 AI 楼层都标 ⚠；下次自动触发会重试同一批） */
function markAutoBatchFailure(floors, error) {
    try {
        const st = store();
        if (!st) return;
        if (!st.failures || typeof st.failures !== 'object') st.failures = {};
        const message = String(error?.message || error || '未知错误').slice(0, 300);
        const at = Date.now();
        for (const f of floors) st.failures[f] = { message, at };
        saveMeta();
        updateAllUi();
    } catch { /* noop */ }
}

/**
 * 自动 N 层合并摘要：等完整 N 个未摘要 AI 楼层已经落到保留窗口之外（折叠区），
 * 再把这 N 层（含中间用户消息）的原文一次总结成一条合并摘要。
 * 每次调用最多完成一批；失败只记录失败标记，不写入半成品，后续事件会自动重试。
 */
async function runAutoBatchSummary() {
    if (busy) return false;
    refreshCtx();
    if (!ctx || !settings().enabled || !settings().batch_auto) return false;
    const batch = nextAutoBatchRange();
    if (!batch) return false;
    const mdRef = ctx.chatMetadata;
    busy = true;
    busyIsAutoBatch = true;
    busyLabel = `正在自动合并 #${batch.from}–#${batch.to}（${batch.size} 层 AI 原文）…`;
    updateAllUi();
    try {
        const info = buildTranscriptInfo(batch.from, batch.to);
        if (info.truncated) {
            throw new Error(`本批 #${batch.from}–#${batch.to} 的原文约 ${info.sourceChars} 字，超过单次发送上限（${MAX_TRANSCRIPT_CHARS} 字符）。不会生成不完整的摘要；请调小每次合并的楼层数 N，或先用「总结原文」处理后手动调整`);
        }
        await summarizeRawFloors(batch.from, batch.to, { transcript: info, requestedTo: batch.to });
        return true;
    } catch (e) {
        if (ctx?.chatMetadata === mdRef) markAutoBatchFailure(batch.floors, e);
        toastr?.warning?.(`自动合并 #${batch.from}–#${batch.to}（${batch.size} 层）失败：${String(e?.message || e)}。本次未写入摘要，后续触发会自动重试。`);
        return false;
    } finally {
        busy = false;
        busyIsAutoBatch = false;
        busyLabel = '';
        updateAllUi();
    }
}

/**
 * 合并栏「总结原文」按钮：解析输入的范围、提示替换与长度限制，然后调用模型直接总结原始对话。
 * 例：输入 0-30 → 一次总结 #0–#30 的原文并生成一条覆盖该范围的合并总结，无需逐层摘要。
 */
function summarizeRawRange() {
    if (busy) { toastr?.warning?.('摘要正在生成中，请稍候'); return; }
    refreshCtx();
    if (!ctx) return;
    const inputEl = modalRoot?.querySelector('#stfs_merge_range');
    const rawInput = String(inputEl ? inputEl.value : mergeRangeText).trim();
    mergeRangeText = rawInput;
    const ranges = parseFloorRange(rawInput);
    if (!ranges.length) {
        toastr?.warning?.('范围格式无法识别：请输入形如 0-30 的连续楼层范围（也支持 #0–#30）');
        return;
    }
    if (ranges.length !== 1) {
        toastr?.warning?.('直接总结原文一次只支持一个连续范围，例如 0-30');
        return;
    }
    const from = ranges[0].from;
    const requestedTo = ranges[0].to;
    const chat = ctx?.chat || [];
    if (!chat.length) {
        toastr?.warning?.('当前聊天没有可总结的楼层');
        return;
    }
    if (requestedTo > chat.length - 1) {
        toastr?.warning?.(`结束楼层 #${requestedTo} 超出当前聊天（共 ${chat.length} 楼，最大 #${Math.max(0, chat.length - 1)}）`);
        return;
    }
    const st = store();
    if (!st) return;

    let info = buildTranscriptInfo(from, requestedTo);
    if (info.truncated && info.lastIncluded < from) {
        toastr?.warning?.(`#${from} 楼起的原文超过单次发送上限（${MAX_TRANSCRIPT_CHARS} 字符），没有任何完整楼层能发送；请缩小范围后分段总结`);
        return;
    }
    if (!info.includedCount) {
        toastr?.warning?.('这个范围内没有可读取的正文内容');
        return;
    }
    let to = requestedTo;
    let tooLong = false;
    let originalSourceChars = info.sourceChars;
    if (info.truncated) {
        tooLong = true;
        to = info.lastIncluded;
        info = buildTranscriptInfo(from, to); // 只保留能完整发送的楼层；不要带截断提示给模型
    }

    const existing = sortedEntries();
    const contained = existing.filter(e => e.from >= from && e.to <= to);
    const partial = existing.filter(e => e.from <= to && e.to >= from && !(e.from >= from && e.to <= to));
    if (partial.length) {
        const desc = partial.slice(0, 4).map(e => floorLabel(e)).join('、') + (partial.length > 4 ? ' 等' : '');
        toastr?.warning?.(`范围 #${from}–#${to} 与已有摘要 ${desc} 部分重叠，无法安全替换。请把范围设为完整覆盖已有摘要的范围，或先删除那条摘要再试。`);
        return;
    }
    const dirtyInside = contained.filter(e => dirtyEntries.has(e.id));
    const existingText = contained.length
        ? `范围内已有 ${contained.length} 条摘要（${contained.slice(0, 6).map(e => floorLabel(e)).join('、')}${contained.length > 6 ? ' …' : ''}），成功后会被这一条新摘要替换。`
        : '范围内没有旧摘要，将新建一条覆盖该范围的摘要。';
    const dirtyText = dirtyInside.length ? `\n注意：其中 ${dirtyInside.length} 条摘要有未保存的手动编辑，也会被替换。` : '';
    const lengthText = tooLong
        ? `\n\n⚠ 原文过长：原范围 #${from}–#${requestedTo} 正文约 ${originalSourceChars} 字，超过单次发送上限（${MAX_TRANSCRIPT_CHARS} 字符）。\n本次只能完整发送 #${from}–#${to} 共 ${info.includedCount} 层（约 ${info.usedChars} 字符，含楼层标注）；#${to + 1}–#${requestedTo} 的 ${requestedTo - to} 层不会被发送，本次也不会覆盖它们。\n继续 = 先总结 #${from}–#${to}；剩余楼层之后可另选范围继续。`
        : `\n本次会发送 ${info.includedCount} 层原文（约 ${info.usedChars} 字符，含楼层标注），调用一次摘要模型。`;
    const ok = window.confirm(
        `将第 ${from}–${to} 楼的原始对话直接总结为一条摘要？\n` +
        existingText + dirtyText + lengthText
    );
    if (!ok) return;

    void runBusy(`正在总结第 ${from}–${to} 楼原文…`, async () => {
        await summarizeRawFloors(from, to, { transcript: info, requestedTo });
    });
}

/** 解析楼层范围输入：支持 0-36 / #0–#36 / 0~36 / 1,3,5-9 / 单个楼层号 */
function parseFloorRange(input) {
    let raw = String(input ?? '').trim();
    if (!raw) return [];
    raw = raw.replace(/[#＃]/g, '').replace(/[–—~～到至]/g, '-');
    raw = raw.replace(/\s*-\s*/g, '-'); // 允许 "0 - 30" 这类连字符两侧带空格的范围
    const segs = raw.split(/[,，;；、\s]+/).filter(Boolean);
    const out = [];
    for (const seg of segs) {
        const m = seg.match(/^(\d+)\s*-\s*(\d+)$/);
        if (m) {
            let a = parseInt(m[1], 10);
            let b = parseInt(m[2], 10);
            if (a > b) [a, b] = [b, a];
            out.push({ from: a, to: b });
            continue;
        }
        if (/^\d+$/.test(seg)) {
            const v = parseInt(seg, 10);
            out.push({ from: v, to: v });
        }
    }
    return out;
}

/** 全选摘要库存里的所有条目 */
function selectAllEntries() {
    const entries = sortedEntries();
    if (!entries.length) { toastr?.info?.('摘要库存里还没有条目'); return 0; }
    selectedEntries.clear();
    for (const e of entries) selectedEntries.add(e.id);
    updateAllUi();
    toastr?.info?.(`已全选 ${entries.length} 条摘要`);
    return entries.length;
}

/** 按楼层范围输入选中与之相交的所有摘要条目（例：输入 0-36） */
function selectByRangeInput(text = mergeRangeText) {
    mergeRangeText = String(text ?? '');
    const ranges = parseFloorRange(mergeRangeText);
    if (!ranges.length) {
        toastr?.warning?.('范围格式无法识别：请输入形如 0-36 的楼层范围（也支持 #0–#36、1,3,5-9）');
        return 0;
    }
    const picked = sortedEntries().filter(e => ranges.some(r => e.from <= r.to && e.to >= r.from));
    if (!picked.length) {
        toastr?.info?.(`没有摘要条目落在范围 ${mergeRangeText} 内`);
        return 0;
    }
    selectedEntries.clear();
    for (const e of picked) selectedEntries.add(e.id);
    updateAllUi();
    const miss = missingAiFloors().filter(f => ranges.some(r => f >= r.from && f <= r.to));
    if (miss.length) {
        toastr?.info?.(`已按范围选中 ${picked.length} 条摘要；范围内还有 ${miss.length} 个未摘要 AI 楼层（#${miss.slice(0, 6).join('、#')}${miss.length > 6 ? '…' : ''}），可先点楼号芯片补摘`);
    } else {
        toastr?.success?.(`已按范围选中 ${picked.length} 条摘要`);
    }
    return picked.length;
}

/** 合并栏「上次合并」提示：告诉用户下一次范围该从哪开始 */
function lastMergeHint() {
    const lm = store()?.lastMerge;
    if (!lm || !Number.isFinite(lm.from) || !Number.isFinite(lm.to)) return '';
    const next = lm.to + 1;
    return `上次合并：#${lm.from}–#${lm.to} 楼 · 下一次可从 #${next} 开始，例如输入 ${next}-${next + 29}`;
}

/** 批量删除当前选中（逐条勾选 / 全选 / 按楼层范围选）的摘要条目 */
function deleteSelectedEntries() {
    if (busy) { toastr?.warning?.('摘要正在生成中，请稍候'); return; }
    const st = store();
    if (!st) return;
    const chosen = sortedEntries().filter(e => selectedEntries.has(e.id));
    if (!chosen.length) { toastr?.info?.('请先勾选要删除的摘要（可用「全选」或按楼层范围选）'); return; }
    const labelText = chosen.slice(0, 8).map(e => floorLabel(e)).join('、') + (chosen.length > 8 ? ' 等' : '');
    if (!window.confirm(`删除选中的 ${chosen.length} 条摘要（${labelText}）？\n对应楼层仍保持折叠；这些 AI 楼层会变为「未摘要」。`)) return;
    pushUndo(`删除 ${chosen.length} 条摘要`);
    const ids = new Set(chosen.map(e => e.id));
    st.entries = st.entries.filter(e => !ids.has(e.id));
    for (const id of ids) dirtyEntries.delete(id);
    selectedEntries.clear();
    if (st.lastMerge) {
        const lm = st.lastMerge;
        if (!st.entries.some(e => e.from <= lm.to && e.to >= lm.from)) delete st.lastMerge;
    }
    saveMeta();
    injectSummary();
    updateAllUi();
    toastr?.info?.(`已删除 ${chosen.length} 条摘要`);
}

function clearSelection() {
    selectedEntries.clear();
    updateAllUi();
}

/* ------------------------------------------------------------------ */
/* 条目操作（面板）                                                     */
/* ------------------------------------------------------------------ */

/**
 * 从摘要文本开头解析「剧情时间」：形如 【2086/8/30 07:40 - 18:15】内容……
 * 返回 { time, rest }；没有时间前缀时 time 为空、rest 为原文。
 */
function splitStoryTime(text) {
    const src = String(text ?? '');
    const m = src.match(/^\s*【([^【】\n]{1,80})】\s*/);
    if (!m) return { time: '', rest: src };
    const cand = m[1].trim();
    if (!/\d/.test(cand)) return { time: '', rest: src }; // 不像时间的【】内容不当剧情时间
    return { time: cand, rest: src.slice(m[0].length) };
}

/** 把摘要开头的剧情时间设为 newTime（空 = 去掉时间前缀）；返回新的摘要文本 */
function applyStoryTime(text, newTime) {
    const { rest } = splitStoryTime(text);
    const t = String(newTime ?? '').replace(/[【】\r\n]+/g, ' ').trim();
    return t ? `【${t}】${rest}` : rest;
}

/** 点击卡片上的剧情时间标签：修改 / 添加 / 去掉 */
function editEntryTime(id) {
    const st = store();
    const e = st?.entries.find(x => x.id === id);
    if (!e) return;
    const cur = splitStoryTime(e.text).time;
    const input = window.prompt(
        '修改这条摘要的剧情时间（留空 = 去掉时间标注）\n示例：2086/8/30 07:40 - 18:15',
        cur,
    );
    if (input === null) return;
    const nt = String(input).trim();
    pushUndo('修改剧情时间');
    e.text = applyStoryTime(e.text, nt);
    e.updatedAt = nowLabel();
    e.manual = true;
    saveMeta();
    injectSummary();
    updateAllUi();
    toastr?.success?.(nt ? '剧情时间已修改' : '已去掉这条摘要的剧情时间标注');
}

/** 展开 / 收起「导入旧总结」输入区 */
function toggleImportBox() {
    if (!modalRoot) return;
    const box = modalRoot.querySelector('#stfs_import_box');
    if (!box) return;
    box.hidden = !box.hidden;
    if (!box.hidden) {
        const f = modalRoot.querySelector('#stfs_import_from');
        const t = modalRoot.querySelector('#stfs_import_to');
        if (f && !f.value) f.value = '0';
        if (t && !t.value) t.value = String(Math.max(0, (ctx?.chat?.length || 1) - 1));
        try { f?.focus?.(); } catch { /* noop */ }
    }
}

/** 把用户粘贴的旧总结文字导入为一条覆盖 [from, to] 楼层范围的摘要条目 */
function doImportSummary() {
    if (!modalRoot) return;
    const fromEl = modalRoot.querySelector('#stfs_import_from');
    const toEl = modalRoot.querySelector('#stfs_import_to');
    const textEl = modalRoot.querySelector('#stfs_import_text');
    const text = String(textEl?.value || '').trim();
    const from = parseInt(fromEl?.value, 10);
    const to = parseInt(toEl?.value, 10);
    const chat = ctx?.chat || [];

    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
        toastr?.warning?.('请填写正确的楼层范围（例如 0 到 50，且起始 ≤ 结束）');
        return;
    }
    if (to > chat.length - 1) {
        toastr?.warning?.(`结束楼层 #${to} 超出当前聊天（共 ${chat.length} 楼，最大 #${Math.max(0, chat.length - 1)}）`);
        return;
    }
    if (!text) {
        toastr?.warning?.('请先粘贴要导入的总结文字');
        return;
    }
    const st = store();
    if (!st) return;
    const overlap = (st.entries || []).filter(e => e && e.from <= to && e.to >= from).length;
    const ok = window.confirm(
        `导入一条覆盖第 ${from}–${to} 楼 的总结？\n` +
        (overlap ? `该范围内已有 ${overlap} 条摘要，导入后会替换 / 移除它们。\n` : '') +
        '导入的文本将作为该范围的摘要保存，并参与注入。'
    );
    if (!ok) return;
    pushUndo('导入旧总结');

    st.entries = (st.entries || []).filter(e => !(e && e.from <= to && e.to >= from));
    st.entries.push({
        id: genId(),
        from,
        to,
        kind: from === to ? 'floor' : 'merged',
        text,
        updatedAt: nowLabel(),
        hash: hashSpan(from, to),
        stale: false,
        manual: true,
        imported: true,
    });
    if (st.failures && typeof st.failures === 'object') {
        for (let i = from; i <= to; i++) delete st.failures[i];
    }
    saveMeta();
    injectSummary();
    updateAllUi();
    if (textEl) textEl.value = '';
    const box = modalRoot.querySelector('#stfs_import_box');
    if (box) box.hidden = true;
    toastr?.success?.(`已导入第 ${from}–${to} 楼的旧总结`);
}

function saveEntryText(id, text) {
    const st = store();
    const e = st?.entries.find(x => x.id === id);
    if (!e) return;
    pushUndo('保存摘要修改');
    e.text = String(text ?? '').trim();
    e.updatedAt = nowLabel();
    e.manual = true;
    // 用户手工改过的摘要视为已审阅：以当前楼层内容重新对齐指纹，不再提示过期
    e.hash = hashSpan(e.from, e.to);
    e.stale = false;
    dirtyEntries.delete(id);
    saveMeta();
    injectSummary();
    updateAllUi();
    toastr?.success?.(`${floorLabel(e)} 摘要已保存`);
}

function deleteEntry(id) {
    const st = store();
    if (!st) return;
    const e = st.entries.find(x => x.id === id);
    if (!e) return;
    if (!window.confirm(`删除 ${floorLabel(e)} 的摘要？\n对应楼层仍保持折叠；若该楼层已折叠，会变为「待摘要」。`)) return;
    pushUndo(`删除 ${floorLabel(e)} 摘要`);
    st.entries = st.entries.filter(x => x.id !== id);
    dirtyEntries.delete(id);
    selectedEntries.delete(id);
    saveMeta();
    injectSummary();
    updateAllUi();
    toastr?.info?.('已删除该条摘要');
}

function locateEntry(id) {
    const e = sortedEntries().find(x => x.id === id);
    if (!e) return;
    closeModal();
    try {
        const el = document.querySelector(`#chat .mes[mesid="${e.from}"]`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch { /* noop */ }
}

function clearAllEntries() {
    const st = store();
    if (!st || !st.entries.length) { toastr?.info?.('当前没有摘要可清除'); return; }
    if (!window.confirm('清除本聊天的全部摘要条目？\n（折叠状态保留，已折叠的 AI 楼层会变为「待摘要」）')) return;
    pushUndo('清除全部摘要');
    st.entries = [];
    delete st.lastMerge;
    mergeRangeText = '';
    dirtyEntries.clear();
    selectedEntries.clear();
    saveMeta();
    injectSummary();
    updateAllUi();
    toastr?.info?.('已清除全部摘要');
}

async function rebuildAll() {
    if (busy) { toastr?.warning?.('摘要正在生成中，请稍候'); return; }
    if (!settings().enabled) { toastr?.warning?.('扩展当前处于停用状态'); return; }
    if (!window.confirm('按现有摘要条目重新生成全部摘要？\n（每条按自己的楼层区间重新生成；未覆盖的已折叠 AI 楼层也会一并生成）')) return;
    pushUndo('重建全部摘要');
    void runBusy('正在重建全部摘要…', async () => {
        let done = 0;
        for (const e of sortedEntries()) {
            const to = Math.min(e.to, (ctx.chat?.length ?? 1) - 1);
            if (to < e.from) continue;
            busyLabel = `正在重建 ${floorLabel(e)} 摘要（${done + 1}）…`;
            updateAllUi();
            if (e.kind === 'merged' || e.from !== e.to) await summarizeRange(e.from, to, e);
            else await summarizeFloor(e.from, { entry: e });
            done++;
        }
        for (const r of missingAiFloors()) {
            busyLabel = `正在补全 #${r} 楼摘要…`;
            updateAllUi();
            if (!coveringEntry(r)) { await summarizeFloor(r); done++; }
        }
        toastr?.success?.(`已重建 ${done} 条摘要`);
    });
}

async function doResync(feedback) {
    await syncHidden({ commit: true });
    validateEntries();
    injectSummary();
    updateAllUi();
    if (feedback) toastr?.info?.('已重新同步折叠状态');
}

/* ------------------------------------------------------------------ */
/* 发送前拦截 / 自动总结上一楼                                           */
/* ------------------------------------------------------------------ */

/** 当前聊天的最后一个 AI 回复楼层（跳过用户楼层与用户手动隐藏的楼层） */
function findLastAiFloor() {
    const chat = ctx?.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        if (isAiFloor(chat[i])) return i;
    }
    return -1;
}

/**
 * 记录用户刚发送的新消息（MESSAGE_SENT）。
 * MESSAGE_SENT 也会被旁白 / 评论 / 静默转正文等非用户消息触发，因此必须核验 is_user 且在末尾。
 */
function onUserMessageSent(messageId) {
    try {
        refreshCtx();
        const chat = ctx?.chat || [];
        const index = Number(messageId);
        const message = Number.isInteger(index) ? chat[index] : null;
        if (message?.is_user === true && index === chat.length - 1) {
            pendingUserSend = message;
        }
    } catch (e) { warn('记录新发送的用户消息失败', e); }
}

/**
 * 判断本次生成是否就是「发送新消息」触发的那一次，并消费标记。
 * - 只认普通生成：新版 type 为 'normal'，SillyTavern 1.12.x 的普通发送为 undefined；
 * - regenerate / swipe / continue 等，以及群聊重新生成、群聊同一轮的后续成员、工具续写，都不算；
 * - 必须有 MESSAGE_SENT 刚刚插入的用户消息对象作凭据，不能仅凭 type 判断
 *   （群聊重新生成 / 后续成员内部也用 'normal' 调用 Generate）。
 */
function consumeNewUserSend(type) {
    const t = String(type ?? '').trim().toLowerCase();
    if (t.includes('quiet')) return false; // 不消费，避免其它扩展的静默生成抢走标记
    const sent = pendingUserSend;
    pendingUserSend = null;
    if (t !== '' && t !== 'normal') return false;
    const chat = ctx?.chat || [];
    return !!sent && chat.length > 0 && chat[chat.length - 1] === sent;
}

/**
 * 用户尝试发送消息时调用（捕获阶段 click / Enter）。
 * 返回 true 表示已拦截（需要阻止事件继续传播）。
 */
function attemptSend() {
    refreshCtx();
    if (!ctx || !settings().enabled) return false;
    const s = settings();
    if (busy) {
        // 后台自动 N 层合并期间不拦截输入：先把消息发进队列，接下来的生成拦截器会等摘要完成后继续。
        if (!(busyIsAutoBatch && s.batch_auto)) {
            toastr?.warning?.(busyLabel
                ? `摘要工作还没完成（${busyLabel}），请稍候再发送。`
                : '摘要工作还没完成，请稍候再发送。');
            return true;
        }
    }
    if (s.batch_auto) return false; // N 层合并模式有独立的自动触发逻辑，不再走「每层一条」的发送前补摘
    if (!s.auto_floor) return false;

    const st = store();
    if (!st) return false;
    const last = findLastAiFloor();
    if (last < 0) return false;

    const missing = missingAiFloors();
    const failedFloors = Object.keys(st.failures || {}).map(Number).filter(n => Number.isFinite(n) && n >= 0);
    const failedSet = new Set(failedFloors);
    const lastStale = !!(coveringEntry(last)?.stale);
    if (!missing.length && !lastStale && !failedFloors.length) return false;

    // 真正「从没尝试过」的其它未摘要楼层 → 提醒用户，由用户决定是否批量补摘
    const extraMissing = missing.filter(f => f !== last && !failedSet.has(f));
    if (extraMissing.length) {
        const preview = missing.slice(0, 12).map(f => `#${f}`).join('、') + (missing.length > 12 ? ' …' : '');
        const msg =
            `检测到前面还有 ${missing.length} 个未摘要的 AI 楼层：${preview}\n` +
            (lastStale ? `（另：最后一楼 #${last} 的摘要已过期，会一并重新生成）\n` : '') +
            `\n是否在发送前自动「全部批量补摘」？\n` +
            `点「确定」= 你的消息照常发出 → 先批量补摘全部 ${missing.length} 层 → 补完后再把消息交给 AI（可能较慢）\n` +
            `点「取消」= 不补摘、取消本次发送（可到摘要面板的「未摘要楼层」里手动补摘 / 删除）`;
        if (!window.confirm(msg)) {
            toastr?.info?.('已取消发送：请先到摘要面板处理未摘要楼层（未摘要楼层 → 批量补摘），或删除不需要的楼层。');
            return true;
        }
        batchApprovedAt = Date.now();
    }

    // 放行本次发送：用户消息立刻进入聊天；摘要（只补上一楼 / 或批量补摘全部）完成后
    // 由 generate_interceptor 继续把消息真正发给 AI。
    return false;
}

/**
 * 发送前的摘要补摘 / 重新生成：在 generate_interceptor 里 await——
 * 此时用户消息已进入聊天，但还没真正发给 AI；全部做完（或失败）后才继续生成。
 * 返回 false 表示用户取消了（调用方应 abort 本次生成）。
 */
async function runPreSendSummaries() {
    const st = store();
    if (!st) return true;
    const last = findLastAiFloor();
    if (last < 0) return true;

    const missing = missingAiFloors();
    const failedFloors = Object.keys(st.failures || {}).map(Number).filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
    const failedSet = new Set(failedFloors);
    const lastStale = !!(coveringEntry(last)?.stale);
    if (!missing.length && !lastStale && !failedFloors.length) return true;

    const extraMissing = missing.filter(f => f !== last && !failedSet.has(f));
    if (extraMissing.length) {
        // 点击发送时已确认过（batchApprovedAt）→ 跳过；否则（斜杠命令等路径）在这里确认
        const approved = (Date.now() - batchApprovedAt) < 15000;
        batchApprovedAt = 0;
        if (!approved) {
            const preview = missing.slice(0, 12).map(f => `#${f}`).join('、') + (missing.length > 12 ? ' …' : '');
            const ok = window.confirm(`检测到前面还有 ${missing.length} 个未摘要的 AI 楼层：${preview}\n\n是否自动「全部批量补摘」后再把消息发给 AI？`);
            if (!ok) { toastr?.info?.('已取消本次发送：请先到摘要面板处理未摘要楼层。'); return false; }
        }
    } else {
        batchApprovedAt = 0;
    }

    busy = true;
    busyLabel = `补摘摘要中（${missing.length ? missing.length + ' 层缺失' : ''}${lastStale ? ' · 刷新最后一楼' : ''}）…`;
    updateAllUi();
    try {
        // 1) 重试上次失败的楼层（用户要求：下次发送新消息时自动重新补摘）
        for (const f of failedFloors) {
            const chat = ctx.chat || [];
            if (!isAiFloor(chat[f])) { if (st.failures) delete st.failures[f]; continue; }
            const ce = coveringEntry(f);
            if (ce && !ce.stale) { if (st.failures) delete st.failures[f]; continue; } // 已被其它条目覆盖好 → 无需重试
            busyLabel = `重试 #${f} 楼摘要…`;
            updateAllUi();
            try {
                if (ce && (ce.kind === 'merged' || ce.from !== ce.to)) await summarizeRange(ce.from, ce.to, ce);
                else if (ce) await summarizeFloor(f, { entry: ce });
                else await summarizeFloor(f);
            } catch (e) {
                toastr?.warning?.(`#${f} 楼摘要失败：${String(e?.message || e)}（已放行消息，下次发送新消息时会自动重试）`);
            }
        }
        // 2) 其它缺失摘要的 AI 楼层（含最后一楼）
        for (const f of missing) {
            if (failedSet.has(f)) continue; // 已在上面重试过
            busyLabel = `补摘 #${f} 楼摘要…`;
            updateAllUi();
            try { await summarizeFloor(f); }
            catch (e) {
                toastr?.warning?.(`#${f} 楼摘要失败：${String(e?.message || e)}（已放行消息，下次发送新消息时会自动重试）`);
            }
        }
        // 3) 最后一楼已有条目但过期 → 重新生成
        const e2 = coveringEntry(last);
        if (e2 && e2.stale) {
            busyLabel = `重新生成 #${last} 楼摘要…`;
            updateAllUi();
            try {
                if (e2.kind === 'merged' || e2.from !== e2.to) await summarizeRange(e2.from, e2.to, e2);
                else await summarizeFloor(e2.from, { entry: e2 });
            } catch (e) {
                toastr?.warning?.(`#${last} 楼摘要刷新失败：${String(e?.message || e)}（已放行消息）`);
            }
        }
    } finally {
        busy = false;
        busyLabel = '';
        updateAllUi();
    }
    return true;
}

/* ------------------------------------------------------------------ */
/* 聊天事件 & 生成前拦截器                                              */
/* ------------------------------------------------------------------ */

globalThis.stFloorSummaryInterceptor = async (chat, contextSize, abort, type) => {
    let isNewUserSend = false;
    try {
        refreshCtx(); // 拦截器可能在上一次 await / 切换聊天之后被调用 → 取最新 context
        if (!ctx || !settings().enabled) return;
        if (suppressInterceptor) return;          // 摘要 API 调用触发的生成不再进入本逻辑
        isNewUserSend = consumeNewUserSend(type);
        if (!isRealGeneration(type)) return;      // 摘要自身的 quiet 请求不参与，防递归
        if (busy) {
            // 其它摘要任务还在进行：用户消息已入聊天，等它完成后继续（不再 abort）
            toastr?.info?.('古法摘要：等待正在进行的摘要任务完成后再把消息发给 AI…');
            while (busy) await new Promise(r => setTimeout(r, 120));
        }
        // 用户继续生成 → 结束「临时显示」，恢复插件折叠逻辑
        clearRevealedMarkers();
        // 折叠窗口 & 注入（幂等）
        try {
            const changed = await syncHidden({ commit: false });
            if (changed) scheduleChatSave();
            injectSummary();
        } catch (e) { console.warn('[古法摘要] 同步折叠失败', e); }

        // 自动补摘只在「发送新消息」时执行；重新生成 / 切换回复 / 继续生成只同步折叠与注入
        const sNow = settings();
        if (isNewUserSend && (sNow.batch_auto || sNow.auto_floor)) {
            if (sNow.batch_auto) {
                // 只处理已离开保留窗口、且凑满 N 个的连续未摘要 AI 楼层；未凑满不调用模型
                await runAutoBatchSummary();
            } else {
                const go = await runPreSendSummaries();
                if (go === false) { abort?.(true); return; }
            }
        }
        injectSummary();
        recordInjectionSnapshot(); // 记录「上一次注入」的 token 快照（本次真正构建提示词前）
    } catch (e) {
        console.error('[古法摘要] 拦截器执行失败', e);
    }
};

let newMsgTimer = 0;
function onNewAiMessage() {
    clearTimeout(newMsgTimer);
    newMsgTimer = setTimeout(async () => {
        try {
            refreshCtx();
            if (!ctx || !settings().enabled) return;
            await syncHidden({ commit: true });
            validateEntries();
            injectSummary();
            updateAllUi();
            // 新 AI 回复把一批楼层挤出保留窗口后立即后台触发；页面关闭前没触发成功的话，下次发送前还会兜底检查
            if (settings().batch_auto) await runAutoBatchSummary();
        } catch (e) { warn('处理新消息失败', e); }
    }, 1000);
}

let structTimer = 0;
function onChatStructureChanged() {
    clearTimeout(structTimer);
    structTimer = setTimeout(async () => {
        try {
            refreshCtx();
            await syncHidden({ commit: false });
            scheduleChatSave();
            validateEntries();
            injectSummary();
            updateAllUi();
        } catch (e) { warn('同步聊天变更失败', e); }
    }, 350);
}

function registerEvents() {
    const { eventSource, eventTypes } = ctx;
    if (!eventSource || !eventTypes) return;

    const on = (ev, fn) => {
        try { eventSource.on(ev, fn); } catch (e) { warn('事件注册失败', ev, e); }
    };

    const aiRendered = eventTypes.CHARACTER_MESSAGE_RENDERED ?? 'character_message_rendered';
    try {
        if (typeof eventSource.makeLast === 'function') eventSource.makeLast(aiRendered, onNewAiMessage);
        else eventSource.on(aiRendered, onNewAiMessage);
    } catch { eventSource.on(aiRendered, onNewAiMessage); }

    on(eventTypes.MESSAGE_SENT ?? 'message_sent', onUserMessageSent);
    on(eventTypes.MESSAGE_EDITED ?? 'message_edited', onChatStructureChanged);
    on(eventTypes.MESSAGE_DELETED ?? 'message_deleted', onChatStructureChanged);
    on(eventTypes.MESSAGE_SWIPED ?? 'message_swiped', onChatStructureChanged);
    on(eventTypes.MESSAGE_SWIPE_DELETED ?? 'message_swipe_deleted', onChatStructureChanged);

    on(eventTypes.CHAT_CHANGED ?? 'chat_id_changed', () => {
        // 切换聊天：chat / chatMetadata / characterId 等都会换成新的 → 必须重新 getContext() 才能读到新聊天的摘要库存
        chatEpoch++;                         // 让切换前排队的延迟保存全部作废
        clearTimeout(chatSaveTimer);
        refreshCtx();
        dirtyEntries.clear();
        selectedEntries.clear();
        pendingUserSend = null;
        batchApprovedAt = 0;
        mergeRangeText = '';
        summarySearch = '';
        summaryFilter = 'all';
        undoSnapshot = null;
        lastInjected = null;                 // 「上一次注入」是当前聊天的快照，切走就清掉
        injectTokenCache = { text: null, tokens: null };
        clearTimeout(newMsgTimer);
        clearTimeout(structTimer);
        injectSummary();
        updateAllUi();
        // 等酒馆把新聊天完全装载好后再同步折叠 / 校验（并再次 refreshCtx，防时序问题）
        clearTimeout(chatSwitchTimer);
        chatSwitchTimer = setTimeout(async () => {
            try {
                refreshCtx();
                if (!ctx || !settings().enabled) { updateAllUi(); return; }
                dirtyEntries.clear();
                selectedEntries.clear();
                await syncHidden({ commit: true });
                validateEntries();
                injectSummary();
                updateAllUi();
                if (settings().batch_auto) void runAutoBatchSummary();
            } catch (e) { warn('切换聊天后刷新失败', e); }
        }, 300);
    });

    on(eventTypes.APP_READY ?? 'app_ready', () => {
        refreshCtx();
        ensureUiMounted();
        try { syncAnchorRegexScript(false); } catch { /* noop */ }
        injectSummary();
        void syncHidden({ commit: true })
            .then(() => {
                validateEntries(); injectSummary(); updateAllUi();
                if (settings().batch_auto) void runAutoBatchSummary();
            });
    });
}

/* ------------------------------------------------------------------ */
/* 界面：ST 扩展设置抽屉（精简版）                                       */
/* ------------------------------------------------------------------ */

const DRAWER_HTML = `
<div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>懒人古法总结</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <label class="checkbox_label stfs-drawer-check">
            <input id="stfs_drawer_enabled" type="checkbox" /> <span>启用懒人古法总结</span>
        </label>
        <div class="stfs-drawer-row">
            <label for="stfs_drawer_keep">保留最近 AI 消息数</label>
            <input id="stfs_drawer_keep" type="number" min="1" max="999" step="1" />
        </div>
        <div class="stfs-drawer-status" id="stfs_drawer_status"></div>
        <div class="stfs-drawer-actions">
            <button id="stfs_open_btn" class="menu_button menu_button_icon" type="button"><i class="fa-solid fa-scroll"></i><span>打开摘要库存</span></button>
            <button id="stfs_drawer_update" class="menu_button menu_button_icon" type="button"><i class="fa-solid fa-wand-magic-sparkles"></i><span>补齐缺失摘要</span></button>
        </div>
        <small class="stfs-drawer-note">摘要保存在「摘要库存」里。设置里可选择自动方式：默认「每层一条」会在发送新消息时总结上一楼 AI 回复；可选「N 层合并摘要」则等保留窗口外凑满 N 个未摘要 AI 楼层后，自动把原文一次总结成一条。在面板里可以编辑、重新生成，或手动合并多条摘要。</small>
    </div>
</div>`;

function mountDrawer() {
    if (document.getElementById(DRAWER_HOST_ID)) return true;
    const target = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!target) return false;
    const host = document.createElement('div');
    host.id = DRAWER_HOST_ID;
    host.className = 'extension_settings';
    host.innerHTML = DRAWER_HTML;
    target.appendChild(host);

    const en = host.querySelector('#stfs_drawer_enabled');
    en?.addEventListener('change', e => { settings().enabled = e.target.checked; void afterSettingChanged(true); });
    host.querySelector('#stfs_drawer_keep')?.addEventListener('change', e => {
        settings().keep_recent_ai = Math.max(1, Number(e.target.value) || 1);
        void afterSettingChanged(true);
    });
    host.querySelector('#stfs_open_btn')?.addEventListener('click', () => openModal('cards'));
    host.querySelector('#stfs_drawer_update')?.addEventListener('click', () => { fillMissing(); });
    updateDrawerUi();
    return true;
}

/* ------------------------------------------------------------------ */
/* 界面：聊天输入框旁的启动按钮                                          */
/* ------------------------------------------------------------------ */

function mountLauncher() {
    if (document.getElementById(LAUNCHER_ID)) return true;
    const right = document.getElementById('rightSendForm');
    if (!right) return false;
    const btn = document.createElement('div');
    btn.id = LAUNCHER_ID;
    btn.className = 'stfs-launcher';
    btn.title = '懒人古法总结：查看 / 编辑摘要库存';
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.innerHTML = '<i class="fa-solid fa-scroll"></i>';
    btn.addEventListener('click', () => openModal('cards'));
    btn.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openModal('cards'); } });
    right.insertBefore(btn, right.firstChild);
    return true;
}

const FLOATING_ID = 'stfs_floating';
const MENU_ITEM_ID = 'stfs_menu_item';

/** 屏幕右下角悬浮按钮（打开位置之一） */
function ensureFloating() {
    let el = document.getElementById(FLOATING_ID);
    if (!el) {
        el = document.createElement('div');
        el.id = FLOATING_ID;
        el.className = 'stfs-floating';
        el.title = '懒人古法总结';
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.innerHTML = '<i class="fa-solid fa-scroll"></i>';
        el.addEventListener('click', () => openModal('cards'));
        el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openModal('cards'); } });
        document.body.appendChild(el);
    }
    return el;
}

/** 输入框旁「魔法棒（扩展菜单）」里的菜单项：追加到 #extensionsMenu */
function ensureMenuEntry() {
    let el = document.getElementById(MENU_ITEM_ID);
    if (el) return el;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return null;
    el = document.createElement('div');
    el.id = MENU_ITEM_ID;
    el.className = 'list-group-item flex-container flexGap5';
    el.title = '懒人古法总结：打开摘要库存 / 设置';
    el.innerHTML = '<div class="fa-solid fa-scroll extensionsMenuExtensionButton"></div><span>懒人古法总结</span>';
    el.addEventListener('click', () => openModal('cards'));
    menu.appendChild(el);
    return el;
}

/** 根据「打开位置」设置显示 / 隐藏各个入口 */
function applyEntryPoints() {
    if (!ctx) return;
    let ep;
    try { ep = settings().entry_points || {}; } catch { return; }
    try {
        if (ep.launcher) { if (!document.getElementById(LAUNCHER_ID)) mountLauncher(); }
        else { document.getElementById(LAUNCHER_ID)?.remove(); }
    } catch { /* noop */ }
    try {
        const f = ensureFloating();
        f.style.display = ep.floating ? '' : 'none';
    } catch { /* noop */ }
    try {
        const host = document.getElementById(DRAWER_HOST_ID);
        if (host) host.style.display = ep.drawer ? '' : 'none';
        else if (ep.drawer) mountDrawer();
    } catch { /* noop */ }
    try {
        if (ep.menu) ensureMenuEntry();
        else document.getElementById(MENU_ITEM_ID)?.remove();
    } catch { /* noop */ }
}

/** 尝试切换某个打开入口：若会关掉最后一个入口则拒绝并提示，返回是否已应用 */
function trySetEntryPoint(key, checked) {
    const s = settings();
    const ep = s.entry_points || (s.entry_points = {});
    if (!checked) {
        const remaining = ['launcher', 'floating', 'drawer', 'menu'].filter(k => k !== key && ep[k]).length;
        if (remaining === 0) {
            toastr?.warning?.('至少要保留一个打开入口（输入框按钮 / 悬浮按钮 / 扩展设置界面 / 魔法棒菜单），否则就再也打不开这个面板了。');
            return false;
        }
    }
    ep[key] = !!checked;
    saveSettings();
    ensureUiMounted();
    return true;
}

function ensureUiMounted() {
    if (!ctx) return;
    const ep = settings().entry_points || {};
    let ok = true;
    try {
        if (ep.drawer && !document.getElementById(DRAWER_HOST_ID)) ok = mountDrawer() && ok;
        if (ep.launcher && !document.getElementById(LAUNCHER_ID)) ok = mountLauncher() && ok;
        if (ep.menu && !document.getElementById(MENU_ITEM_ID)) ok = !!ensureMenuEntry() && ok;
        if (ep.floating) ensureFloating();
    } catch (e) { warn('挂载界面失败', e); ok = false; }
    clearTimeout(mountTimer);
    if (!ok && mountTries < 40) {
        mountTries++;
        mountTimer = setTimeout(ensureUiMounted, 1000);
    }
    applyEntryPoints();
}

/* ------------------------------------------------------------------ */
/* 界面：摘要库存管理弹窗                                                */
/* ------------------------------------------------------------------ */

const MODAL_HTML = `
<div class="stfs-dialog" role="dialog" aria-modal="true" aria-label="懒人古法总结">
    <div class="stfs-header">
        <div class="stfs-title"><i class="fa-solid fa-scroll"></i><span>懒人古法总结</span></div>
        <button class="stfs-version" type="button" id="stfs_check_update" data-stfs="check-update" title="检查 GitHub 上是否有新版本">
            <span>v${PLUGIN_VERSION}</span>
            <span class="stfs-version-sep" aria-hidden="true">·</span>
            <i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i><span id="stfs_update_action">检查更新</span>
        </button>
        <span class="stfs-spacer"></span>
        <div class="stfs-header-actions">
            <button class="stfs-power-btn" type="button" id="stfs_power_btn" data-stfs="toggle-enabled" title="点击暂停 / 恢复整个插件"><i class="fa-solid fa-pause"></i><span>运行中 · 暂停</span></button>
            <button class="stfs-icon-btn" type="button" data-stfs="close" title="关闭（Esc）"><i class="fa-solid fa-xmark"></i></button>
        </div>
    </div>
    <div id="stfs_update_panel" class="stfs-update-panel" role="status" aria-live="polite" hidden></div>
    <div class="stfs-tabs">
        <button class="stfs-tab active" type="button" data-stfs-tab="cards"><i class="fa-solid fa-layer-group"></i> 摘要库存</button>
        <button class="stfs-tab" type="button" data-stfs-tab="stats"><i class="fa-solid fa-chart-column"></i> 数据统计</button>
        <button class="stfs-tab" type="button" data-stfs-tab="settings"><i class="fa-solid fa-sliders"></i> 设置</button>
    </div>

    <div class="stfs-pane" id="stfs_pane_cards">
        <div class="stfs-toolbar">
            <button class="stfs-btn" type="button" data-stfs="resync"><i class="fa-solid fa-arrows-rotate"></i> 重新同步折叠</button>
            <button class="stfs-btn" type="button" data-stfs="import-toggle"><i class="fa-solid fa-file-import"></i> 导入旧总结</button>
            <button class="stfs-btn" type="button" data-stfs="export-json" title="把当前聊天的摘要库存导出为 JSON 文件（备份 / 迁移用）"><i class="fa-solid fa-download"></i> 导出库存</button>
            <button class="stfs-btn" type="button" data-stfs="import-file" title="从 JSON 文件导入摘要库存（可替换或合并）"><i class="fa-solid fa-upload"></i> 导入库存</button>
            <input type="file" id="stfs_import_file" accept=".json,application/json" hidden />
            <span class="stfs-busy" id="stfs_busy"></span>
        </div>
        <div id="stfs_import_box" class="stfs-import-box" hidden>
            <div class="stfs-section-title">导入旧总结 <span class="stfs-muted">（把旧聊天的总结文字粘贴进来，选择它覆盖的楼层范围）</span></div>
            <div class="stfs-import-row">
                <label for="stfs_import_from">楼层范围</label>
                <input id="stfs_import_from" type="number" min="0" step="1" placeholder="0" />
                <span>–</span>
                <input id="stfs_import_to" type="number" min="0" step="1" placeholder="50" />
                <span class="stfs-muted">楼（含首尾）</span>
            </div>
            <textarea id="stfs_import_text" class="stfs-prompt" rows="6" placeholder="在这里粘贴旧聊天的总结文字……（可包含开头的时间【...】，会一样显示 / 可编辑）" spellcheck="false"></textarea>
            <div class="stfs-toolbar">
                <button class="stfs-btn primary" type="button" data-stfs="import-do"><i class="fa-solid fa-check"></i> 导入为摘要</button>
                <button class="stfs-btn" type="button" data-stfs="import-toggle">收起</button>
            </div>
            <p class="stfs-help">导入后会生成一条覆盖该楼层范围（如 0–50 楼）的摘要条目；范围内已有的旧摘要条目会被替换。文本可稍后在卡片里直接编辑。</p>
        </div>
        <div id="stfs_mergebar" class="stfs-mergebar"></div>
        <div class="stfs-filterbar">
            <div class="stfs-search-wrap">
                <i class="fa-solid fa-magnifying-glass"></i>
                <input id="stfs_search" type="search" placeholder="搜索摘要内容 / 楼号（如 #12）" autocomplete="off" />
            </div>
            <div class="stfs-filter-chips" id="stfs_filter_chips"></div>
        </div>
        <div id="stfs_cards"></div>
    </div>

    <div class="stfs-pane" id="stfs_pane_stats" hidden>
        <div id="stfs_stats"></div>
    </div>

    <div class="stfs-pane" id="stfs_pane_settings" hidden>
        <div class="stfs-section-title">折叠与注入</div>
        <div class="stfs-grid">
            <div class="stfs-field">
                <label for="stfs_s_keep">保留最近 AI 消息数</label>
                <input id="stfs_s_keep" type="number" min="1" max="999" step="1" />
                <p class="stfs-help">最近 N 条 AI 消息保留全文；更早的楼层自动折叠并改发摘要。</p>
            </div>
            <div class="stfs-field">
                <label for="stfs_s_depth">摘要注入深度</label>
                <input id="stfs_s_depth" type="number" min="0" max="99999" step="1" />
                <p class="stfs-help">IN_CHAT 深度：从聊天末尾往前数 N 条消息处插入摘要。默认 9999（尽量放在上下文末尾）。</p>
            </div>
            <div class="stfs-field">
                <label for="stfs_s_role">注入角色</label>
                <select id="stfs_s_role">
                    <option value="system">System</option>
                    <option value="user">User</option>
                    <option value="assistant">Assistant</option>
                </select>
            </div>
            <div class="stfs-field">
                <label for="stfs_s_inject_warn_pct">注入体量预警阈值（%）</label>
                <input id="stfs_s_inject_warn_pct" type="number" min="1" max="100" step="1" />
                <p class="stfs-help">摘要注入 tokens 超过上下文上限的这个百分比时，在摘要库存页提醒（默认 50%）。</p>
            </div>
        </div>
        <div class="stfs-checks">
            <label class="stfs-check"><input id="stfs_s_first" type="checkbox" /> <span>保护第 0 楼（问候语不折叠）</span></label>
            <label class="stfs-check"><input id="stfs_s_auto_floor" type="checkbox" /> <span>发送前自动总结上一楼 AI 回复</span></label>
            <label class="stfs-check"><input id="stfs_s_batch_auto" type="checkbox" /> <span>N 层合并摘要（可选；开启后代替上面的每层自动总结）</span></label>
            <label class="stfs-check"><input id="stfs_s_timeline" type="checkbox" /> <span>摘要附带时间线（剧情内时间写在摘要开头）</span></label>
            <label class="stfs-check" id="stfs_time_anchor_wrap" title="给正文生成发一条系统消息：要求 AI 在每次回复正首尾输出 time_start / time_end 时间标签"><input id="stfs_s_time_anchor" type="checkbox" /> <span>正文时间锚点（给正文 API 发系统消息：回复首尾加 &lt;time_start&gt;/&lt;time_end&gt; 时间标签）</span></label>
            <label class="stfs-check" id="stfs_anchor_regex_wrap" title="在酒馆「正则」里注册一条全局脚本（仅显示，markdownOnly）：隐藏正文里的 time_start / time_end 时间标签（旧 bbs_ 标签也兼容）"><input id="stfs_s_anchor_regex_hide" type="checkbox" /> <span>用正则隐藏正文里的时间锚点标签（自动注册到酒馆「正则」；仅显示、不改提示词）</span></label>
            <label class="stfs-check"><input id="stfs_s_use_context" type="checkbox" /> <span>摘要时读取当前上下文（已注入摘要 + 保留窗口）</span></label>
            <label class="stfs-check"><input id="stfs_s_use_world_info" type="checkbox" /> <span>摘要时读取世界书（World Info）</span></label>
            <label class="stfs-check"><input id="stfs_s_scan" type="checkbox" /> <span>摘要参与世界书扫描</span></label>
            <label class="stfs-check"><input id="stfs_s_inject_warn" type="checkbox" /> <span>注入体量预警（摘要注入占上下文比例超过阈值时提醒）</span></label>
        </div>
        <div class="stfs-batch-config" id="stfs_batch_config" hidden>
            <div class="stfs-field">
                <label for="stfs_s_batch_size">每次合并的 AI 楼层数 N（默认 3）</label>
                <input id="stfs_s_batch_size" type="number" min="2" max="100" step="1" />
                <p class="stfs-help">只在完整的 N 个未摘要 AI 楼层已经落到「保留窗口」之外后，自动把这些楼层的原文（含中间的用户消息）一次总结成一条摘要。仍在保留窗口里的楼层不会提前摘要；未凑满 N 个不会调用模型。</p>
            </div>
        </div>
        <p class="stfs-help">开启「发送前自动总结上一楼」后：只有发送新消息时才会补摘——你的消息照常发出，插件先补完所需摘要再把它交给 AI（补摘失败会放行并标注 ⚠，下次发送新消息时自动重试）；点「下一条回复（重新生成）」、重新生成或继续生成不会触发自动补摘。开启「时间线」后：摘要从剧情内时间起头（形如【2086/8/30 07:40 - 18:15】内容……）；关闭则摘要不含时间线。</p>
        <p class="stfs-help">开启「N 层合并摘要」后：它会接管自动摘要，上述「每层自动总结」暂时不生效（旧设置保留，关闭本项后会恢复）。新 AI 回复把一批楼层挤出保留窗口、且叠够 N 个连续未摘要 AI 楼层时，插件会在后台调用一次「原文范围总结」，生成一条覆盖这 N 层的合并摘要；也可以下一轮发送前兜底检查。失败不会写入摘要，⚠ 标记并在后续触发时重试；若单批原文超过 60000 字符上限会报错而不生成不完整摘要，请调小 N。没有手动触发按钮。</p>
        <p class="stfs-help">「摘要时读取当前上下文」：关闭时每层摘要只读本楼原文（+ 上一层用户消息作参考）；开启后在摘要提示词里附上「目标楼层之前的摘要 + 截至目标楼层为止的可见楼层原文」（只从要摘要的楼层往前读，<b>不读后面的楼层</b>）。被折叠隐藏的楼层不读取，也不包含角色卡等内容（世界书见下面的「摘要时读取世界书」开关）；所有副 API 模式都一样。会多一些 token 消耗。</p>
        <p class="stfs-help">「摘要时读取世界书」：开启后，摘要请求会附带按当前可见楼层文本扫描命中的世界书条目（调用酒馆 getWorldInfoPrompt，dry run 不触发事件）；关闭则不读。带入的设定文本也会算进「上次摘要请求」的 token 里。</p>

        <hr class="stfs-hr" />
        <div class="stfs-section-title">界面与入口</div>
        <div class="stfs-grid">
            <div class="stfs-field">
                <label for="stfs_s_theme">界面风格</label>
                <select id="stfs_s_theme">
                    <option value="default">暮紫（默认）</option>
                    <option value="sakura">樱粉</option>
                    <option value="ocean">海蓝</option>
                    <option value="forest">森绿</option>
                    <option value="amber">琥珀</option>
                    <option value="mono">墨灰极简</option>
                </select>
            </div>
        </div>
        <div class="stfs-checks">
            <label class="stfs-check"><input id="stfs_s_entry_launcher" type="checkbox" /> <span>输入框旁边按钮（📜）</span></label>
            <label class="stfs-check"><input id="stfs_s_entry_floating" type="checkbox" /> <span>悬浮按钮（右下角）</span></label>
            <label class="stfs-check"><input id="stfs_s_entry_drawer" type="checkbox" /> <span>扩展设置界面入口</span></label>
            <label class="stfs-check"><input id="stfs_s_entry_menu" type="checkbox" /> <span>魔法棒扩展菜单里的菜单项</span></label>
        </div>
        <p class="stfs-help">打开位置按需勾选：输入框旁的 📜 按钮、屏幕右下角悬浮按钮、酒馆扩展设置面板里的折叠栏、输入框旁魔法棒（扩展菜单）里的「懒人古法总结」菜单项。<b>至少保留一个</b>（关掉最后一个会被阻止并提示）。</p>

        <hr class="stfs-hr" />
        <div class="stfs-section-title">摘要生成（副 API）</div>
        <div class="stfs-grid">
            <div class="stfs-field">
                <label for="stfs_s_mode">调用方式</label>
                <select id="stfs_s_mode">
                    <option value="main">跟随主 API（当前聊天连接）</option>
                    <option value="custom">自定义副 API（独立地址 + 密钥）</option>
                </select>
            </div>
            <div class="stfs-field">
                <label for="stfs_s_maxtokens">最大输出 tokens</label>
                <input id="stfs_s_maxtokens" type="number" min="64" max="32000" step="64" />
            </div>
            <div class="stfs-field">
                <label for="stfs_s_temp">温度</label>
                <input id="stfs_s_temp" type="number" min="0" max="2" step="0.1" />
            </div>
            <div class="stfs-field">
                <label for="stfs_s_timeout">API 响应超时（秒）</label>
                <input id="stfs_s_timeout" type="number" min="5" max="3600" step="5" />
                <p class="stfs-help">单次摘要 API 请求的等待上限，默认 180 秒；超时直接算失败（放行消息并标注摘要失败，下次发送新消息时自动重试）。</p>
            </div>
        </div>

        <div class="stfs-sub" data-stfs-mode="custom" hidden>
            <div class="stfs-field">
                <label for="stfs_s_saved_profile">已保存的副 API 配置 <span class="stfs-muted">（可命名保存多套，随时切换）</span></label>
                <div class="stfs-inline">
                    <select id="stfs_s_saved_profile">
                        <option value="">— 选择已保存的配置 —</option>
                    </select>
                    <button class="stfs-btn" type="button" data-stfs="save-api-profile" title="把当前填写的接口类型 / 地址 / 密钥 / 模型保存为一份命名配置"><i class="fa-solid fa-floppy-disk"></i> 保存配置</button>
                    <button class="stfs-btn danger" type="button" data-stfs="del-api-profile" title="删除当前选中的已保存配置"><i class="fa-solid fa-trash-can"></i></button>
                </div>
                <p class="stfs-help">填好接口地址 / 密钥 / 模型后点「保存配置」并起个名字；之后在上面的下拉里选中就能一键切回来，不用再次输入。选中后再改字段 → 再点「保存配置」可更新这份配置。</p>
            </div>
            <div class="stfs-grid">
                <div class="stfs-field">
                    <label for="stfs_s_channel">接口类型</label>
                    <select id="stfs_s_channel">
                        <option value="openai">OpenAI 兼容（含各类中转）</option>
                        <option value="claude">Anthropic（Claude）</option>
                        <option value="custom">OpenAI 兼容 · 自定义请求头</option>
                    </select>
                </div>
                <div class="stfs-field">
                    <label for="stfs_s_url">接口地址</label>
                    <input id="stfs_s_url" type="text" autocomplete="off" placeholder="https://api.example.com/v1" />
                </div>
                <div class="stfs-field">
                    <label for="stfs_s_key">API 密钥</label>
                    <input id="stfs_s_key" type="password" autocomplete="off" placeholder="sk-...（本地服务可留空）" />
                </div>
                <div class="stfs-field">
                    <label for="stfs_s_model">模型</label>
                    <div class="stfs-inline">
                        <input id="stfs_s_model" type="text" list="stfs_models" autocomplete="off" placeholder="例如 gemini-2.5-flash / claude-haiku …" />
                        <button id="stfs_s_load_models" class="stfs-btn" type="button" title="从接口拉取可用模型"><i class="fa-solid fa-cloud-arrow-down"></i> 拉取模型</button>
                    </div>
                    <select id="stfs_s_model_pick" class="stfs-model-pick" hidden title="从拉取到的模型列表里选择"></select>
                    <datalist id="stfs_models"></datalist>
                </div>
            </div>
        </div>

        <hr class="stfs-hr" />
        <details class="stfs-acc">
            <summary>每层摘要提示词 <span class="stfs-muted">（可编辑，留空使用默认）</span></summary>
            <div class="stfs-acc-body">
                <div class="stfs-field">
                    <label for="stfs_s_style">摘要风格 / 长度预设</label>
                    <select id="stfs_s_style">
                        <option value="minimal">极简（50 字内）</option>
                        <option value="standard">标准（约 150 字，默认）</option>
                        <option value="detailed">详细（200–300 字）</option>
                        <option value="custom">自定义（手动编辑提示词）</option>
                    </select>
                    <p class="stfs-help">选择预设会替换「每层摘要提示词」的内容；手动改过提示词后会自动变成「自定义」。</p>
                </div>
                <textarea id="stfs_s_prompt" class="stfs-prompt" rows="8" spellcheck="false"></textarea>
                <div class="stfs-toolbar">
                    <button id="stfs_s_reset_prompt" class="stfs-btn" type="button"><i class="fa-solid fa-rotate-left"></i> 恢复默认提示词</button>
                </div>
            </div>
        </details>

        <hr class="stfs-hr" />
        <details class="stfs-acc">
            <summary>时间线提示词 <span class="stfs-muted">（开启「摘要附带时间线」时追加到每层摘要提示词后；可编辑，留空使用默认）</span></summary>
            <div class="stfs-acc-body">
                <textarea id="stfs_s_timeline_prompt" class="stfs-prompt" rows="5" spellcheck="false"></textarea>
                <div class="stfs-toolbar">
                    <button id="stfs_s_reset_timeline_prompt" class="stfs-btn" type="button"><i class="fa-solid fa-rotate-left"></i> 恢复默认时间线提示词</button>
                </div>
                <p class="stfs-help">默认要求：摘要用【剧情内时间】起头，例如：【2086/8/30 07:40 - 18:15】内容……；原文没有时间信息时不要编造。关闭「摘要附带时间线」时本提示词不会发给 AI。</p>
            </div>
        </details>

        <hr class="stfs-hr" />
        <details class="stfs-acc">
            <summary>正文时间锚点提示词 <span class="stfs-muted">（开启「摘要附带时间线」后才会出现「正文时间锚点」开关；开启后作为系统消息发给正文 API，不是摘要 API）</span></summary>
            <div class="stfs-acc-body">
                <textarea id="stfs_s_time_anchor_prompt" class="stfs-prompt" rows="12" spellcheck="false"></textarea>
                <div class="stfs-toolbar">
                    <button id="stfs_s_reset_time_anchor_prompt" class="stfs-btn" type="button"><i class="fa-solid fa-rotate-left"></i> 恢复默认正文时间锚点提示词</button>
                </div>
                <p class="stfs-help">默认要求：AI 每次输出正文时在最前 / 最后各放一个 &lt;time_start&gt;时间&lt;/time_start&gt; / &lt;time_end&gt;时间&lt;/time_end&gt; 时间标签（给记忆系统读取的时间锚点）。该消息只注入正文生成（setExtensionPrompt，独立 key，system 角色，深度 0），不会发给摘要 API。旧版 bbs_ 标签仍可识别。</p>
            </div>
        </details>

        <hr class="stfs-hr" />
        <details class="stfs-acc">
            <summary>合并总结提示词 <span class="stfs-muted">（合并所选摘要时使用，可编辑，留空使用默认）</span></summary>
            <div class="stfs-acc-body">
                <div class="stfs-field">
                    <label for="stfs_s_merge_style">合并总结长度预设</label>
                    <select id="stfs_s_merge_style">
                        <option value="m300">300 字以内</option>
                        <option value="m800">800 字以内（默认）</option>
                        <option value="m1500">1500 字以内</option>
                        <option value="custom">自定义（手动编辑提示词）</option>
                    </select>
                    <p class="stfs-help">选择预设会替换「合并总结提示词」里的字数要求；手动改过提示词后会自动变成「自定义」。</p>
                </div>
                <textarea id="stfs_s_merge_prompt" class="stfs-prompt" rows="6" spellcheck="false"></textarea>
                <div class="stfs-toolbar">
                    <button id="stfs_s_reset_merge_prompt" class="stfs-btn" type="button"><i class="fa-solid fa-rotate-left"></i> 恢复默认合并提示词</button>
                </div>
            </div>
        </details>

        <hr class="stfs-hr" />
        <details class="stfs-acc">
            <summary>原文范围总结提示词 <span class="stfs-muted">（「总结原文」和区间重建时使用；可编辑，留空使用默认）</span></summary>
            <div class="stfs-acc-body">
                <div class="stfs-field">
                    <label for="stfs_s_range_style">原文范围总结长度预设</label>
                    <select id="stfs_s_range_style">
                        <option value="r500">500 字以内</option>
                        <option value="r800">800 字以内</option>
                        <option value="r1500">1500 字以内（默认）</option>
                        <option value="r2000">2000 字以内</option>
                        <option value="r3000">3000 字以内</option>
                        <option value="custom">自定义（手动编辑提示词）</option>
                    </select>
                    <p class="stfs-help">选择档位会替换「原文范围总结提示词」里的字数要求；手动改过提示词后会自动变成「自定义」。默认 1500 字。这里只改提示词的字数要求，不会自动调整「最大输出 tokens」——选较长档位时请确认最大输出 tokens 足够，避免总结被截断。</p>
                </div>
                <textarea id="stfs_s_range_prompt" class="stfs-prompt" rows="9" spellcheck="false"></textarea>
                <div class="stfs-toolbar">
                    <button id="stfs_s_reset_range_prompt" class="stfs-btn" type="button"><i class="fa-solid fa-rotate-left"></i> 恢复默认原文范围总结提示词</button>
                </div>
                <p class="stfs-help">模型收到的是范围内的原始楼层对话（不是已有摘要）。时间线开启时还会追加「起止剧情时间」的要求；合并已有摘要仍使用上面的「合并总结提示词」。</p>
            </div>
        </details>

        <hr class="stfs-hr" />
        <details class="stfs-acc">
            <summary>注入模板 <span class="stfs-muted">（包裹注入摘要的前缀与结尾，可自由填写）</span></summary>
            <div class="stfs-acc-body">
                <div class="stfs-field">
                    <label for="stfs_s_inject_prefix">注入前缀</label>
                    <textarea id="stfs_s_inject_prefix" class="stfs-prompt" rows="2" spellcheck="false"></textarea>
                </div>
                <div class="stfs-field">
                    <label for="stfs_s_inject_suffix">注入结尾</label>
                    <textarea id="stfs_s_inject_suffix" class="stfs-prompt" rows="2" spellcheck="false"></textarea>
                </div>
                <div class="stfs-toolbar">
                    <button id="stfs_s_reset_inject" class="stfs-btn" type="button"><i class="fa-solid fa-rotate-left"></i> 恢复默认注入模板</button>
                </div>
                <p class="stfs-help">可用占位符：<code>{from}</code> 起始楼层、<code>{to}</code> 结束楼层、<code>{count}</code> 摘要条数；也支持酒馆宏（如 <code>{{user}}</code>）。留空则输出时省略该段。修改立即生效。</p>
            </div>
        </details>

        <hr class="stfs-hr" />
        <div class="stfs-section-title">维护</div>
        <div class="stfs-toolbar">
            <button class="stfs-btn danger" type="button" data-stfs="rebuild-all"><i class="fa-solid fa-arrows-rotate"></i> 重建全部摘要</button>
            <button class="stfs-btn danger" type="button" data-stfs="clear-all"><i class="fa-solid fa-broom"></i> 清除全部摘要</button>
            <button class="stfs-btn" type="button" data-stfs="resync2"><i class="fa-solid fa-repeat"></i> 重新同步折叠</button>
        </div>
        <p class="stfs-help">「重建全部摘要」按每条摘要自己的楼层区间重新生成；「清除全部摘要」只删除摘要文本，折叠状态保留，已折叠的 AI 楼层会变为「待摘要」。</p>
        <div class="stfs-grid">
            <div class="stfs-field">
                <label for="stfs_s_maint_threshold">合并提醒阈值（AI 消息数）</label>
                <input id="stfs_s_maint_threshold" type="number" min="5" max="999" step="1" />
                <p class="stfs-help">摘要库存覆盖的 AI 消息数达到这个数时，在摘要库存页提示合并较早的摘要（默认 30）。</p>
            </div>
        </div>
        <div class="stfs-checks">
            <label class="stfs-check"><input id="stfs_s_maint_remind" type="checkbox" /> <span>开启「建议合并」提醒</span></label>
        </div>

        <hr class="stfs-hr" />
        <div class="stfs-section-title">临时显示被隐藏的楼层 <span class="stfs-muted">（调整旧对话用，不常用）</span></div>
        <div id="stfs_reveal_info" class="stfs-help"></div>
        <div class="stfs-reveal-row">
            <label for="stfs_reveal_range">楼层 / 范围</label>
            <input id="stfs_reveal_range" type="text" placeholder="例如 3,5,10-20（也支持 0-50、#2、1~4）" autocomplete="off" />
            <button class="stfs-btn" type="button" data-stfs="reveal-range"><i class="fa-solid fa-eye"></i> 显示这些楼层</button>
        </div>
        <div class="stfs-toolbar">
            <button class="stfs-btn" type="button" data-stfs="reveal-all"><i class="fa-solid fa-eye"></i> 一键全显示</button>
            <button class="stfs-btn" type="button" data-stfs="reveal-restore"><i class="fa-solid fa-eye-slash"></i> 恢复折叠逻辑</button>
        </div>
        <p class="stfs-help">把由本插件折叠（隐藏）的楼层恢复为可见，方便翻看 / 调整旧对话。在下面输入楼层 / 范围（如 0-50、3,5,10-20），点「显示这些楼层」，或直接「一键全显示」。<b>继续聊天（发送 / 生成）时会自动恢复插件折叠逻辑</b>；也可随时点「恢复折叠逻辑」。不会动你自己手动隐藏的楼层。</p>
    </div>

    <div class="stfs-footer">
        <span class="stfs-foot-note">发送消息时：摘要补完后才把消息交给 AI。折叠楼层带「摘要」小标签，点击可回到这里。</span>
    </div>
</div>`;

const STFS_THEMES = ['default', 'sakura', 'ocean', 'forest', 'amber', 'mono'];

/** 把界面风格写到弹窗根节点（CSS 变量按 data-stfs-theme 覆写） */
function applyTheme() {
    try {
        const t = STFS_THEMES.includes(settings().theme) ? settings().theme : 'default';
        if (modalRoot) modalRoot.setAttribute('data-stfs-theme', t);
    } catch { /* noop */ }
}

/**
 * 手机浏览器弹出软键盘 / 双指缩放时，layout viewport 不变而 visualViewport 会缩小或平移；
 * position:fixed; inset:0 只跟 layout viewport，会让弹窗标题栏和关闭按钮跑出可见区域。
 * 有 visualViewport 时把它钉在可见区域，并让弹窗高度按可见区域约束。
 */
function syncModalViewport() {
    if (!modalRoot) return;
    const vv = window.visualViewport;
    if (!vv || modalRoot.hidden) {
        modalRoot.classList.remove('stfs-vv-synced');
        return;
    }
    const top = Math.max(0, Math.round(Number(vv.offsetTop) || 0));
    const left = Math.max(0, Math.round(Number(vv.offsetLeft) || 0));
    const width = Math.max(1, Math.round(Number(vv.width) || 0));
    const height = Math.max(1, Math.round(Number(vv.height) || 0));
    modalRoot.style.setProperty('--stfs-vv-top', `${top}px`);
    modalRoot.style.setProperty('--stfs-vv-left', `${left}px`);
    modalRoot.style.setProperty('--stfs-vv-width', `${width}px`);
    modalRoot.style.setProperty('--stfs-vv-height', `${height}px`);
    modalRoot.classList.add('stfs-vv-synced');
}

function scheduleModalViewportSync() {
    if (!modalRoot || modalRoot.hidden || modalViewportRaf) return;
    const run = () => { modalViewportRaf = 0; syncModalViewport(); };
    modalViewportRaf = typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(run)
        : setTimeout(run, 16);
}

function bindModalViewportGuards() {
    if (modalViewportBound) return;
    modalViewportBound = true;
    const schedule = () => scheduleModalViewportSync();
    try {
        if (typeof window.addEventListener === 'function') {
            window.addEventListener('resize', schedule, { passive: true });
            window.addEventListener('orientationchange', schedule, { passive: true });
        }
        const vv = window.visualViewport;
        if (vv && typeof vv.addEventListener === 'function') {
            vv.addEventListener('resize', schedule, { passive: true });
            vv.addEventListener('scroll', schedule, { passive: true });
        }
    } catch { /* 无法监听时仍保留 CSS 的 inset:0 + 百分比高度兜底 */ }
}

/* ---------- 版本号与检查更新 ---------- */

/** 解析插件版本号（支持 1.10.0、v1.10.0、1.10.0-beta.1）；无法识别返回 null */
function parsePluginVersion(value) {
    const m = String(value ?? '').trim().match(/^[vV]?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
    if (!m) return null;
    return { core: m[1].split('.').map(Number), pre: m[2] ? m[2].split('.') : [] };
}

/** 比较两个版本号：left > right 返回 1，相同 0，left < right 返回 -1；无法解析抛错 */
function comparePluginVersions(left, right) {
    const a = parsePluginVersion(left);
    const b = parsePluginVersion(right);
    if (!a || !b) throw new Error('无法识别的版本号');
    const length = Math.max(a.core.length, b.core.length);
    for (let i = 0; i < length; i++) {
        const diff = (a.core[i] || 0) - (b.core[i] || 0);
        if (diff) return diff > 0 ? 1 : -1;
    }
    // 预发布版本比同号正式版旧：1.10.0-beta.1 < 1.10.0
    if (!a.pre.length && b.pre.length) return 1;
    if (a.pre.length && !b.pre.length) return -1;
    for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
        if (a.pre[i] === undefined) return -1;
        if (b.pre[i] === undefined) return 1;
        const an = /^\d+$/.test(a.pre[i]);
        const bn = /^\d+$/.test(b.pre[i]);
        if (an && bn) {
            const diff = Number(a.pre[i]) - Number(b.pre[i]);
            if (diff) return diff > 0 ? 1 : -1;
        } else if (an) return -1;
        else if (bn) return 1;
        else if (a.pre[i] !== b.pre[i]) return a.pre[i] < b.pre[i] ? -1 : 1;
    }
    return 0;
}

/** GitHub contents API 返回的 manifest.json（base64）→ 清单对象 */
function decodeGithubManifestResponse(body) {
    if (!body || body.encoding !== 'base64' || typeof body.content !== 'string') {
        throw new Error('远端版本文件格式异常');
    }
    let manifest;
    try {
        const binary = atob(body.content.replace(/\s+/g, ''));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        manifest = JSON.parse(new TextDecoder('utf-8').decode(bytes));
    } catch {
        throw new Error('远端版本文件格式异常');
    }
    if (!manifest || typeof manifest !== 'object') throw new Error('远端版本文件格式异常');
    return manifest;
}

/**
 * 读取仓库 main 分支 manifest.json 的 version（只读公开内容，不需要 Token）。
 * 优先 GitHub contents API（发布后可立即读到）；被限流 / 临时失败时改读 raw.githubusercontent.com。
 */
async function fetchLatestPluginVersion() {
    if (typeof fetch !== 'function') throw new Error('当前环境不支持联网检查');
    const request = async (url, isApi) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
        try {
            const res = await fetch(url, {
                cache: 'no-store',
                signal: controller.signal,
                headers: isApi ? { Accept: 'application/vnd.github+json' } : {},
            });
            if (!res.ok) {
                const err = new Error((res.status === 403 || res.status === 429)
                    ? 'GitHub 请求受限，请稍后重试'
                    : `GitHub 返回 HTTP ${res.status}`);
                err.updateFallback = true;
                throw err;
            }
            let manifest;
            if (isApi) {
                let body;
                try { body = await res.json(); } catch { throw new Error('远端版本文件格式异常'); }
                manifest = decodeGithubManifestResponse(body);
            } else {
                try { manifest = await res.json(); } catch { throw new Error('远端版本文件格式异常'); }
            }
            const version = String(manifest?.version ?? '').trim().replace(/^v/i, '');
            if (!parsePluginVersion(version)) throw new Error('远端版本号无法识别');
            return version;
        } catch (err) {
            if (err?.name === 'AbortError') throw new Error('请求超时，请检查网络后重试');
            throw err;
        } finally { clearTimeout(timer); }
    };
    try {
        return await request(`${UPDATE_MANIFEST_API_URL}&t=${Date.now()}`, true);
    } catch (err) {
        if (!err?.updateFallback) throw err;
        try {
            return await request(`${UPDATE_MANIFEST_RAW_URL}?t=${Date.now()}`, false);
        } catch { throw err; }
    }
}

/* ---------- 界面内更新：调用酒馆官方扩展管理接口（与扩展管理器的 Update 按钮相同） ---------- */

/** 把常见的 GitHub 远程地址规范化，用于核对待更新的扩展确实是本插件仓库 */
function normalizeGithubRepoUrl(raw) {
    let s = String(raw ?? '').trim();
    if (!s) return '';
    s = s.replace(/^git@github\.com:/i, 'https://github.com/')
        .replace(/^ssh:\/\/git@github\.com\//i, 'https://github.com/')
        .replace(/^git:\/\/github\.com\//i, 'https://github.com/');
    try {
        const u = new URL(s);
        if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return '';
        return `${u.origin}${u.pathname}`.replace(/\/+$/g, '').replace(/\.git$/i, '').toLowerCase();
    } catch { return ''; }
}

function isPluginRepositoryUrl(raw) {
    return !!normalizeGithubRepoUrl(raw) && normalizeGithubRepoUrl(raw) === normalizeGithubRepoUrl(PLUGIN_REPO_URL);
}

/** 酒馆扩展管理接口的非 2xx 响应 → 可操作的中文错误 */
async function extensionApiErrorText(response) {
    let raw = '';
    try { raw = String(await response.text() || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); } catch { /* noop */ }
    if (response.status === 403) return '酒馆账号没有更新这个扩展的权限（全局扩展需要管理员）。请到扩展管理器更新，或使用 GitHub。';
    if (response.status === 404) return '酒馆未找到可更新的扩展或扩展更新接口（HTTP 404）。请到扩展管理器更新，或使用 GitHub。';
    if (/not a git repository/i.test(raw)) return '当前安装不是 Git 仓库，无法在界面内直接更新。请到扩展管理器重新安装，或前往 GitHub 更新。';
    if (/local changes|would be overwritten|conflict/i.test(raw)) return '本地修改或 Git 冲突阻止了更新。请先处理冲突，或到扩展管理器 / GitHub 手动更新。';
    if (response.status >= 500) {
        const detail = raw && !/^internal server error/i.test(raw) ? `：${raw.slice(0, 160)}` : '。可能是安装方式不受支持、本地有未提交修改、或无法连接 GitHub。';
        return `酒馆后端更新失败（HTTP ${response.status}）${detail}`;
    }
    return raw ? raw.slice(0, 200) : `酒馆扩展管理接口返回 HTTP ${response.status}`;
}

/** 和酒馆扩展管理器一样：/api/extensions/discover → 逐项读取 manifest → 找出正在运行的「懒人古法总结」 */
async function findInstalledPluginExtension() {
    if (installedPluginExtensionCache) return installedPluginExtensionCache;
    let res;
    try { res = await fetch('/api/extensions/discover', { cache: 'no-store' }); }
    catch { throw new Error('无法连接酒馆扩展管理接口，请确认酒馆服务正常后重试，或使用 GitHub 更新。'); }
    if (!res.ok) throw new Error(await extensionApiErrorText(res));
    let list;
    try { list = await res.json(); } catch { throw new Error('酒馆扩展列表返回格式异常。'); }
    if (!Array.isArray(list)) throw new Error('酒馆扩展列表返回格式异常。');

    const matches = [];
    for (const item of list) {
        if (!item || !['local', 'global'].includes(item.type) || typeof item.name !== 'string') continue;
        try {
            const mres = await fetch(`/scripts/extensions/${item.name}/manifest.json`, { cache: 'no-store' });
            if (!mres.ok) continue;
            const manifest = await mres.json();
            if (manifest?.display_name === '懒人古法总结'
                && manifest?.js === 'index.js'
                && manifest?.generate_interceptor === 'stFloorSummaryInterceptor') {
                matches.push({
                    name: item.name,
                    type: item.type,
                    apiName: item.name.replace(/^third-party\//, ''),
                    manifest,
                });
            }
        } catch { /* 跳过读不到的扩展，继续找本插件 */ }
    }
    if (!matches.length) {
        throw new Error('没有在酒馆扩展列表里找到本插件的 Git 安装。手动复制安装的扩展无法在界面内自动更新；请用扩展管理器重新安装，或前往 GitHub 更新。');
    }
    if (matches.length > 1) {
        throw new Error('找到多个同名的本插件安装，无法确定当前运行的是哪一个。请到酒馆扩展管理器更新，或前往 GitHub。');
    }
    installedPluginExtensionCache = matches[0];
    return matches[0];
}

/** 通过酒馆官方 POST 扩展接口请求（带酒馆的 CSRF / 鉴权请求头） */
async function postExtensionManager(apiPath, payload) {
    refreshCtx();
    const headers = { ...(ctx?.getRequestHeaders?.() || {}) };
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    try {
        return await fetch(apiPath, { method: 'POST', headers, body: JSON.stringify(payload) });
    } catch {
        throw new Error('无法连接酒馆的扩展更新接口，请确认酒馆服务正常后重试。');
    }
}

/**
 * 界面内更新：确认 → 用 /api/extensions/version 核验是 Git 安装且 origin 是本插件仓库
 * → POST /api/extensions/update（酒馆执行 git pull）→ 提示刷新页面。
 * 只有用户点击「立即更新」并再次确认后才执行；不会更改聊天或插件设置。
 */
async function updatePluginInPlace() {
    const state = updateCheckState;
    if (!['available', 'update-error'].includes(state.status)) return;
    if (busy) { toastr?.warning?.('摘要任务正在进行，请等它完成后再更新插件。'); return; }
    const ok = window.confirm(
        `确认更新「懒人古法总结」${state.latest ? `到 v${state.latest}` : ''}？\n` +
        '将通过酒馆官方扩展更新接口（git pull）更新当前安装的插件文件。\n' +
        '更新完成后需要刷新页面才会生效；请先保存正在编辑的内容。不会改动聊天记录或插件设置。'
    );
    if (!ok) return;
    const latest = state.latest || '';
    updateCheckState = { status: 'updating', latest, error: '', commit: '', upToDate: false };
    renderUpdateUi();
    try {
        const target = await findInstalledPluginExtension();
        const payload = { extensionName: target.apiName, global: target.type === 'global' };

        // 先核对：确实是 Git 安装，且远程 origin 是 D1SING711/ST-Gufazongjie-lazy-ancient-summary
        const infoRes = await postExtensionManager('/api/extensions/version', payload);
        if (!infoRes.ok) throw new Error(await extensionApiErrorText(infoRes));
        let info;
        try { info = await infoRes.json(); } catch { throw new Error('酒馆扩展版本接口返回格式异常。'); }
        if (!info || typeof info !== 'object') throw new Error('酒馆扩展版本接口返回格式异常。');
        if (!info.currentCommitHash) {
            throw new Error('当前安装不是 Git 仓库，无法在界面内直接更新。请到扩展管理器重新安装，或前往 GitHub 手动更新。');
        }
        if (!isPluginRepositoryUrl(info.remoteUrl)) {
            throw new Error('当前安装的 Git 远程地址不是本插件仓库，已停止界面内更新。请到扩展管理器确认安装来源。');
        }

        const res = await postExtensionManager('/api/extensions/update', payload);
        if (!res.ok) throw new Error(await extensionApiErrorText(res));
        let data;
        try { data = await res.json(); } catch { throw new Error('酒馆扩展更新接口返回格式异常。'); }
        if (!data || typeof data.isUpToDate !== 'boolean') throw new Error('酒馆扩展更新接口返回格式异常。');
        if (data.remoteUrl && !isPluginRepositoryUrl(data.remoteUrl)) {
            throw new Error('更新后返回的 Git 远程地址与本插件仓库不一致，请到扩展管理器检查安装。');
        }
        updateCheckState = {
            status: 'updated', latest, error: '',
            commit: String(data.shortCommitHash || ''),
            upToDate: !!data.isUpToDate,
        };
        if (data.isUpToDate) toastr?.info?.('酒馆报告本扩展已是最新提交，请刷新页面确认当前版本。');
        else toastr?.success?.(`懒人古法总结已更新${data.shortCommitHash ? `到 ${data.shortCommitHash}` : ''}，请刷新页面应用。`);
    } catch (err) {
        installedPluginExtensionCache = null;
        const msg = String(err?.message || err || '未知错误');
        updateCheckState = { status: 'update-error', latest, error: msg, commit: '', upToDate: false };
        toastr?.warning?.(`界面内更新失败：${msg}`);
    }
    renderUpdateUi();
}

/** 更新已拉取后由用户主动点击刷新，不自动打断正在输入 / 编辑的内容 */
function reloadPageForPluginUpdate() {
    try { window.location.reload(); }
    catch { toastr?.info?.('请手动刷新页面以应用更新。'); }
}

/** 版本检查结果条的内容（全部动态文本都转义） */
function buildUpdatePanelHtml(state) {
    const status = state?.status || 'idle';
    if (status === 'checking') {
        return '<span class="stfs-update-icon"><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i></span>'
            + '<span class="stfs-update-text">正在检查最新版本…</span>';
    }
    if (status === 'latest') {
        const remote = state.latest && state.latest !== PLUGIN_VERSION ? `（GitHub 上为 v${esc(state.latest)}）` : '';
        return '<span class="stfs-update-icon"><i class="fa-solid fa-circle-check" aria-hidden="true"></i></span>'
            + `<span class="stfs-update-text">已是最新版本 <strong>v${esc(PLUGIN_VERSION)}</strong>${remote}。</span>`;
    }
    if (status === 'available') {
        return '<span class="stfs-update-icon"><i class="fa-solid fa-circle-up" aria-hidden="true"></i></span>'
            + `<span class="stfs-update-text">发现新版本 <strong>v${esc(state.latest)}</strong>（当前 v${esc(PLUGIN_VERSION)}）。</span>`
            + '<div class="stfs-update-actions">'
            + '<button class="stfs-update-btn" type="button" data-stfs="update-plugin"><i class="fa-solid fa-cloud-arrow-down" aria-hidden="true"></i> 立即更新</button>'
            + `<a class="stfs-update-link" href="${PLUGIN_REPO_URL}" target="_blank" rel="noopener noreferrer" title="打开 GitHub 仓库">GitHub <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>`
            + '</div>'
            + '<span class="stfs-update-note">「立即更新」会通过酒馆官方扩展更新接口（git pull）更新当前 Git 安装；只更新本插件，完成后需手动刷新页面。若没有权限、不是 Git 安装或更新失败，可到扩展管理器更新，或打开 GitHub。</span>';
    }
    if (status === 'updating') {
        return '<span class="stfs-update-icon"><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i></span>'
            + '<span class="stfs-update-text"><strong>正在更新插件…</strong> 正在通过酒馆拉取最新文件，请稍候。</span>'
            + '<span class="stfs-update-note">更新期间请不要关闭页面。完成后会出现「刷新页面」按钮；不会自动打断你正在编辑的内容。</span>';
    }
    if (status === 'updated') {
        const commit = state.commit ? `（${esc(state.commit)}）` : '';
        const msg = state.upToDate
            ? `酒馆报告本扩展已是最新 Git 提交${commit}，但当前页面仍运行 v${esc(PLUGIN_VERSION)}。请刷新页面；若刷新后仍提示有更新，请到酒馆扩展管理器检查或重新安装。`
            : `更新完成${commit}，新版本文件已写入。请刷新页面以加载${state.latest ? ` v${esc(state.latest)}` : '新版'}。`;
        return '<span class="stfs-update-icon"><i class="fa-solid fa-circle-check" aria-hidden="true"></i></span>'
            + `<span class="stfs-update-text">${msg}</span>`
            + '<div class="stfs-update-actions">'
            + '<button class="stfs-update-btn" type="button" data-stfs="reload-page"><i class="fa-solid fa-rotate-right" aria-hidden="true"></i> 刷新页面</button>'
            + `<a class="stfs-update-link" href="${PLUGIN_REPO_URL}" target="_blank" rel="noopener noreferrer" title="打开 GitHub 仓库">GitHub <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>`
            + '</div>'
            + '<span class="stfs-update-note">刷新前页面仍由旧版本代码运行；未保存的编辑请先保存。</span>';
    }
    if (status === 'update-error') {
        return '<span class="stfs-update-icon"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i></span>'
            + `<span class="stfs-update-text">界面内更新失败：${esc(state.error || '未知错误')}</span>`
            + '<div class="stfs-update-actions">'
            + '<button class="stfs-update-btn" type="button" data-stfs="update-plugin"><i class="fa-solid fa-rotate-right" aria-hidden="true"></i> 重试更新</button>'
            + `<a class="stfs-update-link" href="${PLUGIN_REPO_URL}" target="_blank" rel="noopener noreferrer" title="打开 GitHub 仓库">GitHub <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>`
            + '</div>'
            + '<span class="stfs-update-note">如果持续失败：可能不是通过酒馆扩展管理器的 Git 安装、本地有未提交修改 / 冲突，或酒馆版本不支持该接口。请到扩展管理器更新，或前往 GitHub 手动更新。</span>';
    }
    if (status === 'error') {
        return '<span class="stfs-update-icon"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i></span>'
            + `<span class="stfs-update-text">检查更新失败：${esc(state.error || '未知错误')}</span>`
            + '<button class="stfs-mini" type="button" data-stfs="check-update">重试</button>';
    }
    return '';
}

/** 把检查状态同步到版本按钮与标题下方的结果条 */
function renderUpdateUi() {
    if (!modalRoot) return;
    const state = updateCheckState;
    const btn = modalRoot.querySelector('#stfs_check_update');
    if (btn) {
        const labels = {
            idle: '检查更新', checking: '检查中…', latest: '已是最新', available: '有新版本', error: '重试检查',
            updating: '更新中…', updated: '待刷新', 'update-error': '更新失败',
        };
        const label = labels[state.status] || labels.idle;
        const checking = state.status === 'checking';
        const updating = state.status === 'updating';
        const updated = state.status === 'updated';
        btn.classList.toggle('is-checking', checking || updating);
        btn.classList.toggle('is-latest', state.status === 'latest' || updated);
        btn.classList.toggle('has-update', state.status === 'available' || updating || state.status === 'update-error');
        btn.classList.toggle('is-error', state.status === 'error' || state.status === 'update-error');
        btn.disabled = checking || updating || updated;
        const action = btn.querySelector('#stfs_update_action');
        if (action) action.textContent = label;
        btn.title = updated ? '插件文件已拉取，请刷新页面以应用更新'
            : state.status === 'available' ? `发现新版本 v${state.latest}，点击重新检查`
                : updating ? '正在通过酒馆更新插件…'
                    : state.status === 'update-error' ? '界面内更新失败，点击版本号可重新检查更新'
            : state.status === 'latest' ? `当前已是最新版本 v${PLUGIN_VERSION}，点击重新检查`
                    : checking ? '正在检查 GitHub 上的最新版本…'
                        : state.status === 'error' ? '上次检查失败，点击重试'
                            : '点击检查 GitHub 上是否有新版本；发现新版后可在界面内立即更新';
        btn.setAttribute('aria-label', `懒人古法总结 v${PLUGIN_VERSION}：${label}`);
    }
    const panel = modalRoot.querySelector('#stfs_update_panel');
    if (!panel) return;
    if (state.status === 'idle') {
        panel.hidden = true;
        panel.className = 'stfs-update-panel';
        panel.innerHTML = '';
        return;
    }
    panel.hidden = false;
    panel.className = `stfs-update-panel is-${state.status}`;
    panel.innerHTML = buildUpdatePanelHtml(state);
}

/** 点击版本号：查询 GitHub 上的最新版本，只提示、不自动下载或安装 */
async function checkForUpdates() {
    if (['checking', 'updating', 'updated'].includes(updateCheckState.status)) return;
    updateCheckState = { status: 'checking', latest: '', error: '' };
    renderUpdateUi();
    try {
        const latest = await fetchLatestPluginVersion();
        const newer = comparePluginVersions(latest, PLUGIN_VERSION) > 0;
        updateCheckState = { status: newer ? 'available' : 'latest', latest, error: '' };
        if (newer) toastr?.success?.(`发现懒人古法总结新版本 v${latest}（当前 v${PLUGIN_VERSION}）`);
        else toastr?.info?.(`懒人古法总结已是最新版本 v${PLUGIN_VERSION}`);
    } catch (err) {
        const msg = String(err?.message || err || '未知错误');
        updateCheckState = { status: 'error', latest: '', error: msg };
        toastr?.warning?.(`检查更新失败：${msg}`);
    }
    renderUpdateUi();
}

function ensureModal() {
    if (modalRoot) return modalRoot;
    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.className = 'stfs-overlay';
    overlay.hidden = true;
    overlay.innerHTML = MODAL_HTML;
    document.body.appendChild(overlay);
    modalRoot = overlay;
    bindModalEvents(overlay);
    applyTheme();
    renderUpdateUi();
    bindModalViewportGuards();
    return overlay;
}

function openModal(tab = 'cards', opts = {}) {
    refreshCtx();
    if (!ctx) return;
    ensureModal();
    modalRoot.hidden = false;
    document.body.classList.add('stfs-modal-open');
    syncModalViewport();
    switchTab(tab || 'cards');
    updateAllUi();
    if (opts.highlightCard) highlightCard(opts.highlightCard);
}

function closeModal() {
    if (!modalRoot) return;
    modalRoot.hidden = true;
    modalRoot.classList.remove('stfs-vv-synced');
    document.body.classList.remove('stfs-modal-open');
    dirtyEntries.clear();
}

function switchTab(tab) {
    modalTab = tab === 'settings' ? 'settings' : tab === 'stats' ? 'stats' : 'cards';
    if (!modalRoot) return;
    modalRoot.querySelectorAll('[data-stfs-tab]').forEach(b => b.classList.toggle('active', b.dataset.stfsTab === modalTab));
    const pc = modalRoot.querySelector('#stfs_pane_cards');
    const ps = modalRoot.querySelector('#stfs_pane_settings');
    const pt = modalRoot.querySelector('#stfs_pane_stats');
    if (pc) pc.hidden = modalTab !== 'cards';
    if (ps) ps.hidden = modalTab !== 'settings';
    if (pt) pt.hidden = modalTab !== 'stats';
    if (modalTab === 'settings') syncSettingsForm();
    if (modalTab === 'stats') refreshOverview();
}

function highlightCard(id) {
    if (!modalRoot) return;
    let el = null;
    modalRoot.querySelectorAll('.stfs-card').forEach(c => { if (c.dataset.entry === id) el = c; });
    if (!el) return;
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* noop */ }
    el.classList.remove('stfs-flash');
    void el.offsetWidth; // 重启动画
    el.classList.add('stfs-flash');
}

/* ---------- 渲染：merge bar / 摘要条目 / 待摘要 ---------- */

function renderMergeBar() {
    if (!modalRoot) return;
    const bar = modalRoot.querySelector('#stfs_mergebar');
    if (!bar) return;
    const chosen = sortedEntries().filter(e => selectedEntries.has(e.id));
    const info = chosen.length
        ? `已选 ${chosen.length} 条摘要：${chosen.map(e => floorLabel(e)).join('、')}`
        : '勾选已有摘要可合并 / 删除；旧聊天没有逐层摘要时，填好下方范围直接点「总结原文」';
    const lm = store()?.lastMerge;
    const placeholder = lm && Number.isFinite(lm.to) ? `如 ${lm.to + 1}-${lm.to + 30}` : '如 0-36';
    const hint = lastMergeHint();
    bar.innerHTML = `
        <div class="stfs-merge-row">
            <span class="stfs-merge-info"><i class="fa-solid fa-object-group"></i> ${esc(info)}</span>
            <span class="stfs-spacer"></span>
            <button class="stfs-btn sm" type="button" data-stfs="select-all" ${busy ? 'disabled' : ''}>全选</button>
            <button class="stfs-btn primary sm" type="button" data-stfs="merge-selected" ${chosen.length < 2 || busy ? 'disabled' : ''}><i class="fa-solid fa-object-group"></i> 合并为合并总结</button>
            <button class="stfs-btn danger sm" type="button" data-stfs="delete-selected" ${chosen.length ? '' : 'disabled'}><i class="fa-solid fa-trash-can"></i> 删除所选</button>
            <button class="stfs-btn sm" type="button" data-stfs="merge-clear" ${chosen.length ? '' : 'disabled'}>清除选择</button>
        </div>
        <div class="stfs-merge-row">
            <span class="stfs-merge-range-label">楼层范围：</span>
            <input id="stfs_merge_range" class="stfs-merge-range" type="text" autocomplete="off" value="${esc(mergeRangeText)}" placeholder="${esc(placeholder)}" title="输入楼层范围，如 0-30；支持 #0–#30、1,3,5-9" />
            <button class="stfs-btn sm" type="button" data-stfs="select-range" ${busy ? 'disabled' : ''}>按范围选中摘要</button>
            <button class="stfs-btn primary sm" type="button" data-stfs="summarize-raw-range" ${busy ? 'disabled' : ''} title="把该范围的原始对话直接交给摘要模型，生成一条覆盖该范围的总结（无需逐层摘要）"><i class="fa-solid fa-wand-magic-sparkles"></i> 总结原文</button>
            <span class="stfs-merge-range-hint">支持 0-30、#0–#30、1,3,5-9；回车＝按范围选中摘要</span>
        </div>
        <div class="stfs-raw-range-note"><i class="fa-solid fa-wand-magic-sparkles"></i> 「总结原文」会直接读取该范围的原始对话（用户 + AI），一次生成一条覆盖该范围的合并总结，并替换范围内的旧摘要。</div>
        ${hint ? `<div class="stfs-merge-last"><i class="fa-solid fa-circle-check"></i> ${esc(hint)}</div>` : ''}`;
}

/* ------------------------------------------------------------------ */
/* 撤销 / 导出 / 导入 / 摘要维护                                          */
/* ------------------------------------------------------------------ */

/** 记录一份可撤销的快照（在破坏性操作之前调用）。只在当前聊天有效。 */
function pushUndo(label) {
    try {
        const st = store();
        if (!st) return;
        undoSnapshot = {
            md: ctx.chatMetadata,
            label: String(label || '操作'),
            at: Date.now(),
            entries: JSON.parse(JSON.stringify(st.entries || [])),
            failures: JSON.parse(JSON.stringify(st.failures || {})),
            lastMerge: st.lastMerge ? JSON.parse(JSON.stringify(st.lastMerge)) : null,
        };
    } catch (e) { warn('创建撤销快照失败', e); }
}

/** 撤销上一次可撤销操作（删除 / 清除 / 合并 / 重建 / 导入 / 保存修改 等） */
function undoLastAction() {
    try {
        if (!undoSnapshot) { toastr?.info?.('没有可撤销的操作'); return; }
        refreshCtx();
        if (undoSnapshot.md !== ctx.chatMetadata) {
            undoSnapshot = null;
            toastr?.warning?.('撤销只对当前聊天最近一次操作有效（已切换聊天）');
            updateAllUi();
            return;
        }
        const st = store();
        if (!st) return;
        st.entries = undoSnapshot.entries;
        st.failures = undoSnapshot.failures;
        if (undoSnapshot.lastMerge) st.lastMerge = undoSnapshot.lastMerge; else delete st.lastMerge;
        undoSnapshot = null;
        dirtyEntries.clear();
        selectedEntries.clear();
        saveMeta();
        injectSummary();
        updateAllUi();
        toastr?.success?.('已撤销上一次操作');
    } catch (e) { toastr?.error?.(String(e?.message || e), '撤销失败'); }
}

/** 导出用的数据对象（当前聊天的摘要库存） */
function buildExportPayload() {
    const st = store();
    return {
        format: 'lazy-gufa-summary-export',
        formatVersion: 1,
        exportedAt: new Date().toISOString(),
        chatId: ctx?.chatId || ctx?.getCurrentChatId?.() || '',
        count: st?.entries?.length || 0,
        entries: JSON.parse(JSON.stringify(st?.entries || [])),
        lastMerge: st?.lastMerge ? JSON.parse(JSON.stringify(st.lastMerge)) : null,
    };
}

function downloadTextFile(filename, text, mime = 'application/json') {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* noop */ } }, 1500);
}

/** 导出当前聊天的摘要库存为 JSON 文件 */
function exportInventory() {
    try {
        const payload = buildExportPayload();
        if (!payload.entries.length) { toastr?.info?.('当前聊天没有可导出的摘要'); return; }
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        downloadTextFile(`懒人古法总结_摘要库存_${stamp}.json`, JSON.stringify(payload, null, 2));
        toastr?.success?.(`已导出 ${payload.entries.length} 条摘要`);
    } catch (e) { toastr?.error?.(String(e?.message || e), '导出失败'); }
}

/** 把导入文件的 JSON 解析 / 清洗为可用的摘要条目 */
function normalizeImportedEntries(raw) {
    const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : null);
    if (!arr) throw new Error('不是有效的摘要导出文件（缺少 entries 数组）');
    const chatLen = ctx?.chat?.length || 0;
    const entries = [];
    let skipped = 0;
    for (const x of arr) {
        if (!x || typeof x !== 'object') { skipped++; continue; }
        const from = Number(x.from), to = Number(x.to);
        const text = String(x.text ?? '').trim();
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || !text) { skipped++; continue; }
        const inChat = to < chatLen;
        entries.push({
            id: genId(),
            from, to,
            kind: from === to ? 'floor' : 'merged',
            text,
            updatedAt: nowLabel(),
            hash: inChat ? hashSpan(from, to) : '',
            stale: !inChat,       // 超出当前聊天的条目导入后标过期
            manual: !!x.manual,
            imported: true,
        });
    }
    return { entries, skipped };
}

/** 导入摘要库存 JSON 文本：先确认，再选「替换」或「合并」 */
function importInventoryText(text) {
    let raw;
    try { raw = JSON.parse(text); } catch { toastr?.warning?.('不是有效的 JSON 文件'); return false; }
    let res;
    try { res = normalizeImportedEntries(raw); } catch (e) { toastr?.warning?.(String(e.message)); return false; }
    if (!res.entries.length) { toastr?.warning?.('没有可导入的摘要条目（格式不正确或内容为空）'); return false; }
    const st = store();
    if (!st) return false;
    if (!window.confirm(`读取到 ${res.entries.length} 条摘要${res.skipped ? `（另有 ${res.skipped} 条无效已跳过）` : ''}。\n\n点「确定」继续导入；点「取消」放弃。`)) return false;
    const replace = window.confirm(
        '导入方式：\n' +
        `点「确定」= 替换当前聊天的全部摘要（当前 ${st.entries?.length || 0} 条）\n` +
        '点「取消」= 合并到当前库存（与导入范围重叠的旧条目会被替换）'
    );
    pushUndo(replace ? '导入（替换库存）' : '导入（合并）');
    if (replace) {
        st.entries = res.entries;
        st.failures = {};
        delete st.lastMerge;
        selectedEntries.clear();
        dirtyEntries.clear();
    } else {
        for (const ne of res.entries) {
            st.entries = st.entries.filter(x => !(x && x.from <= ne.to && x.to >= ne.from));
            st.entries.push(ne);
            if (st.failures && typeof st.failures === 'object') for (let i = ne.from; i <= ne.to; i++) delete st.failures[i];
        }
    }
    saveMeta();
    injectSummary();
    updateAllUi();
    toastr?.success?.(`已导入 ${res.entries.length} 条摘要（${replace ? '替换' : '合并'}）`);
    return true;
}

/** 文件输入框选完 JSON 后读取文本并导入 */
function handleImportFileInput(el) {
    const file = el?.files?.[0];
    if (!file) return;
    try {
        const reader = new FileReader();
        reader.onload = () => { try { importInventoryText(String(reader.result || '')); } catch (e) { toastr?.error?.(String(e?.message || e), '导入失败'); } };
        reader.onerror = () => toastr?.error?.('读取文件失败');
        reader.readAsText(file);
    } catch (e) { toastr?.error?.(String(e?.message || e), '导入失败'); }
    finally { try { el.value = ''; } catch { /* noop */ } }
}

/** 「导入库存」按钮：触发隐藏的 file input */
function triggerImportFile() {
    const inp = modalRoot?.querySelector('#stfs_import_file');
    if (inp) { try { inp.click(); } catch { /* noop */ } }
    else toastr?.warning?.('找不到导入文件输入框');
}

/* ---------- 摘要搜索 / 筛选 ---------- */

const SUMMARY_FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'stale', label: '已过期' },
    { id: 'failed', label: '摘要失败' },
    { id: 'manual', label: '手动编辑' },
    { id: 'uninjected', label: '未参与注入' },
];

function entryHasFailure(e, failures) {
    if (!failures) return false;
    for (const k of Object.keys(failures)) {
        const f = Number(k);
        if (Number.isFinite(f) && e.from <= f && f <= e.to) return true;
    }
    return false;
}

/** 摘要条目是否通过当前的搜索词 + 筛选条件 */
function summaryEntryVisible(e, fold, failures) {
    const q = String(summarySearch || '').trim().toLowerCase();
    if (q) {
        const hay = `${floorLabel(e)} ${e.text || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
    }
    switch (summaryFilter) {
        case 'stale': return !!e.stale;
        case 'failed': return entryHasFailure(e, failures || {});
        case 'manual': return !!e.manual || !!e.imported;
        case 'uninjected': return !(fold && e.from <= fold.to && e.to >= fold.from);
        default: return true;
    }
}

/** 刷新筛选 chip 的计数 / 选中态与搜索框内容（不负责条目列表） */
function refreshFilterUi() {
    if (!modalRoot) return;
    const box = modalRoot.querySelector('#stfs_filter_chips');
    const inp = modalRoot.querySelector('#stfs_search');
    if (inp && document.activeElement !== inp) inp.value = summarySearch;
    if (!box) return;
    const st = store();
    const fold = foldRange();
    const all = sortedEntries();
    const failures = st?.failures || {};
    const counts = { all: all.length, stale: 0, failed: 0, manual: 0, uninjected: 0 };
    for (const e of all) {
        if (e.stale) counts.stale++;
        if (entryHasFailure(e, failures)) counts.failed++;
        if (e.manual || e.imported) counts.manual++;
        if (!(fold && e.from <= fold.to && e.to >= fold.from)) counts.uninjected++;
    }
    box.innerHTML = SUMMARY_FILTERS.map(f =>
        `<button type="button" class="stfs-filter-chip${summaryFilter === f.id ? ' active' : ''}" data-stfs-filter="${f.id}">${esc(f.label)}${counts[f.id] ? ` · ${counts[f.id]}` : ''}</button>`
    ).join('');
}

/* ---------- 批量维护 / 注入体量预警 ---------- */

/** 摘要库存覆盖的 AI 消息（楼层）数量 */
function coveredAiCount() {
    const chat = ctx?.chat || [];
    const entries = sortedEntries();
    let n = 0;
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_user === true) continue;
        if (entries.some(e => e.from <= i && i <= e.to)) n++;
    }
    return n;
}

/** 当前上下文可用的上限 tokens（拿不到返回 0） */
function getContextLimitTokens() {
    const c = ctx || {};
    const v = Number(c.maxContext);
    if (v > 0) return v;
    const v2 = Number(c.power_user?.max_context) || Number(c.powerUser?.max_context) || Number(c.max_context);
    return v2 > 0 ? v2 : 0;
}

/** 注入体量预警：返回 { tokens, maxCtx, pct, threshold } 或 null（关闭 / 拿不到上限 / 未超阈值） */
function injectionUsageWarning() {
    try {
        const s = settings();
        if (!s.inject_warn) return null;
        const maxCtx = getContextLimitTokens();
        if (!(maxCtx > 0)) return null;
        const tk = injectionTokenDisplay();
        const th = Math.max(1, Math.min(100, Number(s.inject_warn_pct) || 50));
        const pct = tk.tokens / maxCtx * 100;
        if (pct <= th) return null;
        return { tokens: tk.tokens, maxCtx, pct, threshold: th };
    } catch { return null; }
}

/** 批量重新生成所有「已过期」的摘要条目 */
function regenStaleEntries() {
    if (busy) { toastr?.warning?.('摘要正在生成中，请稍候'); return; }
    const staleList = sortedEntries().filter(e => e.stale);
    if (!staleList.length) { toastr?.info?.('没有已过期的摘要'); return; }
    if (!window.confirm(`重新生成全部 ${staleList.length} 条已过期摘要？`)) return;
    pushUndo('重新生成全部过期摘要');
    void runBusy(`重新生成 ${staleList.length} 条已过期摘要…`, async () => {
        let done = 0, failed = 0;
        for (const e of staleList) {
            const chat = ctx.chat || [];
            const to = Math.min(e.to, chat.length - 1);
            if (to < e.from) continue;
            busyLabel = `正在重新生成 ${floorLabel(e)}（${done + failed + 1}/${staleList.length}）…`;
            updateAllUi();
            try {
                if (e.kind === 'merged' || e.from !== e.to) await summarizeRange(e.from, to, e);
                else await summarizeFloor(e.from, { entry: e });
                done++;
            } catch (err) {
                failed++;
                warn('重新生成过期摘要失败', e, err);
            }
        }
        toastr?.success?.(`已重新生成 ${done} 条过期摘要${failed ? `，失败 ${failed} 条（已标 ⚠，下次发送新消息时自动重试）` : ''}`);
    });
}

function renderEntriesInner() {
    const st = store();
    const fold = foldRange();
    const allEntries = sortedEntries();
    const failures = st?.failures || {};
    const entries = allEntries.filter(e => summaryEntryVisible(e, fold, failures));
    const out = [];

    // ---- 批量维护 / 撤销 / 注入体量预警 ----
    const sNow = settings();
    const maint = [];
    if (undoSnapshot) {
        maint.push(`<span class="stfs-maint-item"><i class="fa-solid fa-rotate-left"></i> 可撤销：${esc(undoSnapshot.label)}</span><button class="stfs-btn sm" type="button" data-stfs="undo">撤销上一次操作</button>`);
    }
    const staleN = allEntries.filter(e => e.stale).length;
    if (staleN) {
        maint.push(`<span class="stfs-maint-item"><i class="fa-solid fa-triangle-exclamation"></i> ${staleN} 条摘要已过期</span><button class="stfs-btn sm" type="button" data-stfs="regen-stale" ${busy ? 'disabled' : ''}>重新生成全部过期</button>`);
    }
    const coveredAi = coveredAiCount();
    const maintTh = Math.max(1, Number(sNow.maint_threshold) || 30);
    if (sNow.maint_remind && coveredAi >= maintTh) {
        maint.push(`<span class="stfs-maint-item"><i class="fa-solid fa-lightbulb"></i> 摘要库存已覆盖 ${coveredAi} 条 AI 消息（提醒阈值 ${maintTh}）→ 建议把较早的一批合并为「合并总结」（用上方的按范围选中）</span><button class="stfs-btn sm" type="button" data-stfs="maint-remind-off">关闭提醒</button>`);
    }
    if (maint.length) out.push(`<div class="stfs-maint-box">${maint.join('')}</div>`);

    const usageWarn = injectionUsageWarning();
    if (usageWarn) {
        out.push(`<div class="stfs-inject-warn"><i class="fa-solid fa-gauge-high"></i> 注入体量预警：本次摘要注入约 ${Math.round(usageWarn.tokens)} tokens，占上下文上限 ${usageWarn.maxCtx} 的 ${usageWarn.pct.toFixed(0)}%（> ${usageWarn.threshold}%）。建议合并较早摘要，或减小「保留最近 AI 消息数」。</div>`);
    }

    // 未摘要楼层（所有尚无摘要的 AI 楼层）：点楼号单独补摘，或「批量补摘」
    const missing = missingAiFloors();
    if (missing.length) {
        const failedCount = missing.filter(f => failures[f]).length;
        out.push(`
        <div class="stfs-missing-box">
            <div class="stfs-missing-head">
                <span class="stfs-missing-title"><i class="fa-regular fa-file-lines"></i> 未摘要楼层 <span class="stfs-count">${missing.length}</span></span>
                <button class="stfs-btn sm" type="button" data-stfs="fill-missing" ${busy ? 'disabled' : ''}><i class="fa-solid fa-wand-magic-sparkles"></i> 批量补摘</button>
            </div>
            <div class="stfs-floor-chips">
                ${missing.map(f => {
                    const fail = failures[f];
                    const tip = fail
                        ? `摘要失败：${fail.message || '未知错误'}（下次发送新消息时会自动重试）`
                        : `点击生成 #${f} 楼摘要`;
                    return `<button class="stfs-floor-chip-btn${fail ? ' is-failed' : ''}" type="button" data-stfs-gen-floor="${f}" title="${esc(tip)}" ${busy ? 'disabled' : ''}>#${f}${fail ? ' ⚠' : ''}</button>`;
                }).join('')}
            </div>
            ${failedCount ? `<div class="stfs-fail-note"><i class="fa-solid fa-triangle-exclamation"></i> 有 ${failedCount} 层摘要失败（已标 ⚠）：已放行消息；下次发送新消息时会自动重试，也可点楼号手动补摘。</div>` : ''}
        </div>`);
    } else if (Object.keys(failures).length) {
        out.push(`<div class="stfs-fail-note stfs-fail-note-alone"><i class="fa-solid fa-triangle-exclamation"></i> 之前有 ${Object.keys(failures).length} 层摘要失败，但对应楼层都已不在未摘要列表里（可能已被删除/已补摘）。</div>`);
    }

    if (allEntries.length) {
        const isFiltered = entries.length !== allEntries.length || !!String(summarySearch || '').trim() || summaryFilter !== 'all';
        out.push(`<div class="stfs-section-title">摘要库存 <span class="stfs-count">${entries.length}</span>${isFiltered ? ` <span class="stfs-muted">/ 共 ${allEntries.length} 条（已筛选）</span>` : ''}</div>`);
        if (!entries.length) out.push('<div class="stfs-empty">没有符合搜索 / 筛选条件的摘要。</div>');
        // 显示顺序：最新的楼层在前（倒序）。逻辑用的 sortedEntries() 仍保持升序。
        for (const e of [...entries].reverse()) {
            const dirty = dirtyEntries.has(e.id);
            const textVal = dirty ? dirtyEntries.get(e.id) : e.text;
            const stTime = splitStoryTime(textVal).time;
            const inFold = !!fold && e.from <= fold.to && e.to >= fold.from;
            const partial = !!fold && e.from <= fold.to && e.to > fold.to;
            const sel = selectedEntries.has(e.id);
            const isMerged = e.kind === 'merged' || e.from !== e.to;
            const rangeLabel = floorLabel(e);
            const badges = [];
            if (isMerged) badges.push('<span class="stfs-badge merged">合并总结</span>');
            if (e.imported) badges.push('<span class="stfs-badge">导入旧总结</span>');
            if (e.stale) badges.push('<span class="stfs-badge warn">已过期 · 建议重新生成</span>');
            if (e.manual) badges.push('<span class="stfs-badge">手动编辑</span>');
            if (!inFold) badges.push('<span class="stfs-badge">未参与注入</span>');
            else if (partial) badges.push('<span class="stfs-badge">部分楼层已回到保留窗口</span>');
            out.push(`
            <div class="stfs-card${e.stale ? ' is-stale' : ''}${dirty ? ' is-dirty' : ''}${sel ? ' is-selected' : ''}" data-entry="${esc(e.id)}">
                <div class="stfs-card-head">
                    <label class="stfs-sel-wrap" title="勾选后可与其它摘要合并"><input type="checkbox" data-stfs-select="${esc(e.id)}" ${sel ? 'checked' : ''} /></label>
                    <span class="stfs-range"><i class="fa-solid fa-layer-group"></i> ${esc(rangeLabel)}</span>
                    <span class="stfs-card-meta">${String(textVal).length} 字</span>
                    ${stTime
                        ? `<button class="stfs-time-chip" type="button" data-stfs-entry-act="edit-time" data-id="${esc(e.id)}" title="剧情时间（点击修改）"><i class="fa-regular fa-clock"></i> ${esc(stTime)}</button>`
                        : `<button class="stfs-time-chip empty" type="button" data-stfs-entry-act="edit-time" data-id="${esc(e.id)}" title="设置这条摘要的剧情时间（如 2086/8/30 07:40 - 18:15）"><i class="fa-regular fa-clock"></i> 设剧情时间</button>`}
                    ${badges.join('')}
                    <span class="stfs-spacer"></span>
                    <button class="stfs-mini" type="button" data-stfs-entry-act="locate" data-id="${esc(e.id)}" title="滚动到对应楼层"><i class="fa-solid fa-location-dot"></i></button>
                    <button class="stfs-mini" type="button" data-stfs-entry-act="regen" data-id="${esc(e.id)}" title="重新生成这条摘要"><i class="fa-solid fa-rotate"></i> 重新生成</button>
                    <button class="stfs-mini danger" type="button" data-stfs-entry-act="del" data-id="${esc(e.id)}" title="删除这条摘要"><i class="fa-solid fa-trash-can"></i></button>
                </div>
                <textarea class="stfs-card-text" data-stfs-entry-text="${esc(e.id)}" rows="4" spellcheck="false">${esc(textVal)}</textarea>
                <div class="stfs-card-foot">
                    <span class="stfs-dirty-tag">● 已修改，未保存</span>
                    <button class="stfs-mini primary" type="button" data-stfs-entry-act="save" data-id="${esc(e.id)}">保存修改</button>
                </div>
            </div>`);
        }
    }

    if (!allEntries.length && !fold) {
        out.push(`<div class="stfs-empty">${settings().enabled
            ? '当前没有折叠楼层，也没有摘要。<br>当你发送下一条消息时，会自动总结上一楼的 AI 回复并存入摘要库存。'
            : '插件已暂停（不折叠 / 不注入 / 不自动摘要）。点右上角「已暂停 · 恢复」重新运行。'}</div>`);
    } else if (!fold && allEntries.length) {
        out.push('<div class="stfs-empty">当前没有折叠楼层（保留窗口覆盖了全部楼层），摘要暂不参与注入。</div>');
    }
    return out.join('');
}

/** 设置页「临时显示被隐藏的楼层」区块的 UI（只显示统计文字；不再逐个列楼号按钮，楼层多时太密） */
function refreshRevealUi() {
    if (!modalRoot) return;
    const info = modalRoot.querySelector('#stfs_reveal_info');
    if (!info) return;
    const chat = ctx?.chat || [];
    const hidden = [];
    let revealed = 0;
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m?.extra?.st_fs) continue;
        if (m.is_system) hidden.push(i);
        else if (m.extra.st_fs_revealed) revealed++;
    }
    const range = hidden.length ? `（#${hidden[0]}–#${hidden[hidden.length - 1]}）` : '';
    info.textContent = hidden.length
        ? `当前由本插件折叠（隐藏）：${hidden.length} 层${range}${revealed ? ` · 已临时显示 ${revealed} 层` : ''}`
        : (revealed ? `当前没有折叠楼层 · 已临时显示 ${revealed} 层` : '当前没有被本插件折叠的楼层');
}

function updateModalUi() {
    if (!modalRoot || modalRoot.hidden) return;
    refreshOverview();
    try { refreshRevealUi(); } catch { /* noop */ }
    try { refreshFilterUi(); } catch { /* noop */ }
    const ae = document.activeElement;
    const typingCard = !!(ae && modalRoot.contains(ae) && ae.tagName === 'TEXTAREA' && ae.classList.contains('stfs-card-text'));
    if (modalTab === 'cards') {
        if (!typingCard) {
            const host = modalRoot.querySelector('#stfs_cards');
            if (host) host.innerHTML = renderEntriesInner();
            renderMergeBar();
        }
    } else if (modalTab === 'settings') {
        syncSettingsForm();
    }
    updateModalBusy();
}

/* ---------- token 用量估算（本次注入 / 上一次注入） ---------- */

let lastInjected = null; // 上一次真正注入的快照：{ tokens, chars, exact, at, text }
let injectTokenCache = { text: null, tokens: null };

/** 估算 token（拿不到酒馆 tokenizer 时的兜底）：CJK 约 0.75 token/字，其它按 4 字符/token */
function estimateTokens(text) {
    const t = String(text || '');
    let cjk = 0;
    for (const ch of t) {
        const c = ch.codePointAt(0);
        if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++;
    }
    return Math.round(cjk * 0.75 + Math.max(0, t.length - cjk) / 4);
}

/** 用酒馆当前模型的 tokenizer 计数（异步）；不可用/失败时回退字符估算 */
async function countTokens(text) {
    const t = String(text || '');
    if (!t) return 0;
    try {
        if (typeof ctx?.getTokenCountAsync === 'function') {
            const n = await ctx.getTokenCountAsync(t);
            if (Number.isFinite(n)) return Math.round(n);
        }
    } catch { /* 回退估算 */ }
    return estimateTokens(t);
}

/** 当前注入文本的 token 显示：缓存命中直接用；否则先估算显示并异步用 tokenizer 校正 */
function injectionTokenDisplay() {
    const text = buildInjectionText();
    const chars = text.length;
    if (injectTokenCache.text === text && Number.isFinite(injectTokenCache.tokens)) {
        return { tokens: injectTokenCache.tokens, chars, approx: false };
    }
    if (injectTokenCache.text !== text) {
        injectTokenCache = { text, tokens: null };
        const mine = text;
        countTokens(text).then(n => {
            if (injectTokenCache.text === mine) {
                injectTokenCache.tokens = n;
                try { updateAllUi(); } catch { /* noop */ }
            }
        }).catch(() => {});
    }
    return { tokens: estimateTokens(text), chars, approx: true };
}

/** 记录「上一次注入」快照（生成拦截器完成、准备构建提示词时调用） */
function recordInjectionSnapshot() {
    try {
        const text = buildInjectionText();
        const snap = { text, chars: text.length, tokens: estimateTokens(text), exact: false, at: Date.now() };
        lastInjected = snap;
        countTokens(text).then(n => {
            if (lastInjected === snap) {
                snap.tokens = n;
                snap.exact = true;
                try { updateAllUi(); } catch { /* noop */ }
            }
        }).catch(() => {});
        refreshOverview();
    } catch { /* noop */ }
}

const REQUEST_KIND_LABELS = {
    floor: '单层摘要', range: '区间重建', 'raw-range': '原文范围总结', merge: '合并总结', summary: '摘要',
};

/** 记录一次「插件发给摘要 API」的请求上下文 token 总量（系统提示 + 用户消息），存入当前聊天元数据 */
function recordRequestStats(messages, kind = 'summary') {
    try {
        const st = store();
        if (!st) return;
        const sys = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
        const body = messages.filter(m => m.role !== 'system').map(m => m.content).join('\n\n');
        const all = `${sys}\n\n${body}`;
        const snap = {
            kind,
            at: Date.now(),
            chars: all.length,
            tokens: estimateTokens(all),
            systemTokens: estimateTokens(sys),
            userTokens: estimateTokens(body),
            exact: false,
        };
        st.lastRequest = snap;
        if (!Array.isArray(st.requestLog)) st.requestLog = [];
        st.requestLog.unshift(snap);
        if (st.requestLog.length > 10) st.requestLog.length = 10;
        saveMeta();
        refreshOverview();
        Promise.all([countTokens(sys), countTokens(body)]).then(([a, b]) => {
            if (st.lastRequest !== snap) return;
            snap.systemTokens = a;
            snap.userTokens = b;
            snap.tokens = a + b;
            snap.exact = true;
            saveMeta();
            try { updateAllUi(); } catch { /* noop */ }
        }).catch(() => {});
    } catch { /* noop */ }
}

/** 「上次摘要请求」chip 文本 */
function requestStatsChipText(lr) {
    if (!lr || !Number.isFinite(lr.tokens)) return '';
    const label = REQUEST_KIND_LABELS[lr.kind] || '摘要';
    const t = new Date(lr.at).toLocaleTimeString('zh-CN', { hour12: false });
    return `上次${label}请求 ${lr.tokens} tokens（系统 ${lr.systemTokens} + 正文 ${lr.userTokens}）· ${t}${lr.exact ? '' : ' · 估算'}`;
}

/** 「数据统计」页的渲染 */
function refreshOverview() {
    const host = modalRoot?.querySelector('#stfs_stats');
    if (!host) return;
    const st = store();
    const chat = ctx?.chat || [];
    const fold = foldRange();
    const s = settings();
    const entries = st?.entries || [];
    const missingCount = missingAiFloors().length;
    const staleCount = entries.filter(e => e.stale).length;
    const failCount = Object.keys(st?.failures || {}).length;
    const totalChars = entries.reduce((n, e) => n + (e.text?.length || 0), 0);
    const aiCount = chat.filter(m => m && m.is_user !== true).length;
    const userCount = Math.max(0, chat.length - aiCount);
    const mergedCount = entries.filter(e => e.kind === 'merged' || e.from !== e.to).length;
    const singleCount = entries.length - mergedCount;
    const tk = injectionTokenDisplay();
    const lr = st?.lastRequest;
    const lrKind = lr ? (REQUEST_KIND_LABELS[lr.kind] || '摘要') : '';
    const w = computeWindow();
    const timeStr = (at) => { try { return new Date(at).toLocaleString('zh-CN', { hour12: false }); } catch { return ''; } };
    const shortTime = (at) => { try { return new Date(at).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return ''; } };

    // 顶部三个数字卡片
    const cards = [];
    cards.push(`<div class="stfs-stat-card">
        <div class="stfs-stat-num">${tk.tokens}</div>
        <div class="stfs-stat-cap">本次注入摘要 tokens</div>
        <div class="stfs-stat-sub">${esc(String(tk.chars))} 字${tk.approx ? ' · 估算' : ''}</div>
    </div>`);
    if (lastInjected) {
        cards.push(`<div class="stfs-stat-card">
            <div class="stfs-stat-num">${lastInjected.tokens}</div>
            <div class="stfs-stat-cap">上一次注入 tokens</div>
            <div class="stfs-stat-sub">${esc(shortTime(lastInjected.at))}${lastInjected.exact ? '' : ' · 估算'}</div>
        </div>`);
    }
    if (lr && Number.isFinite(lr.tokens)) {
        cards.push(`<div class="stfs-stat-card">
            <div class="stfs-stat-num">${lr.tokens}</div>
            <div class="stfs-stat-cap">上次${esc(lrKind)}请求 tokens</div>
            <div class="stfs-stat-sub">系统 ${lr.systemTokens} + 正文 ${lr.userTokens}${lr.exact ? '' : ' · 估算'}</div>
        </div>`);
    } else {
        cards.push(`<div class="stfs-stat-card stfs-stat-empty">
            <div class="stfs-stat-num">—</div>
            <div class="stfs-stat-cap">上次摘要请求 tokens</div>
            <div class="stfs-stat-sub">还没有摘要请求</div>
        </div>`);
    }

    const row = (k, v) => `<div class="stfs-stat-row"><span class="stfs-stat-k">${esc(k)}</span><span class="stfs-stat-v">${esc(v)}</span></div>`;
    const sec = (title, body) => `<div class="stfs-stats-sec"><div class="stfs-section-title">${esc(title)}</div>${body}</div>`;

    // 最近一次摘要请求明细
    const reqRows = [];
    if (lr && Number.isFinite(lr.tokens)) {
        reqRows.push(row('请求类型', lrKind));
        reqRows.push(row('时间', timeStr(lr.at)));
        reqRows.push(row('总量', `${lr.tokens} tokens（系统 ${lr.systemTokens} + 正文 ${lr.userTokens}）${lr.exact ? '' : ' · 估算'}`));
        reqRows.push(row('请求字数', `${lr.chars ?? 0} 字`));
    } else {
        reqRows.push(row('状态', '还没有摘要请求记录'));
    }
    if (s.use_context) {
        try {
            const lastAi = findLastAiFloor();
            if (lastAi >= 0) {
                const block = buildContextBlock(lastAi, lastAi);
                reqRows.push(row('「读取当前上下文」附加', `≈ ${estimateTokens(block)} tokens`));
            }
        } catch { /* noop */ }
    } else {
        reqRows.push(row('「读取当前上下文」', '关'));
    }

    // 最近摘要请求记录
    const log = Array.isArray(st?.requestLog) ? st.requestLog.slice(0, 10) : [];
    let logHtml;
    if (log.length) {
        logHtml = `<div class="stfs-req-list">${log.map(r => {
            const kl = REQUEST_KIND_LABELS[r.kind] || '摘要';
            return `<div class="stfs-req-item"><span>${esc(shortTime(r.at))} · ${esc(kl)}</span><span>${r.tokens} tokens（系统 ${r.systemTokens} + 正文 ${r.userTokens}）${r.exact ? '' : ' · 估'}</span></div>`;
        }).join('')}</div>`;
    } else {
        logHtml = '<div class="stfs-empty">还没有摘要请求记录（做一次摘要 / 补摘 / 合并后会出现在这里）。</div>';
    }

    // 楼层与摘要概况
    const floorRows = [
        row('总楼层', `${chat.length} 楼（AI ${aiCount} · 用户 ${userCount}）`),
        row('折叠范围', fold ? `第 ${fold.from}–${fold.to} 楼（${fold.to - fold.from + 1} 层）` : '无折叠楼层'),
        row('保留窗口', `最近 ${s.keep_recent_ai} 条 AI 消息全文${w.keepStart < chat.length ? `（自 #${w.keepStart} 起）` : ''}`),
        row('摘要库存', `${entries.length} 条（单层 ${singleCount} · 合并 ${mergedCount}）· ${totalChars} 字`),
        row('未摘要楼层', `${missingCount} 层`),
        row('已过期 / 摘要失败', `${staleCount} 条 / ${failCount} 层`),
    ];
    if (st?.lastMerge && Number.isFinite(st.lastMerge.from)) {
        floorRows.push(row('上次合并', `#${st.lastMerge.from}–#${st.lastMerge.to}`));
    }

    // 当前设置摘要
    const modeLabel = s.api_mode === 'custom'
        ? `自定义副 API · ${s.api_channel}${s.api_model ? ' · ' + s.api_model : ''}`
        : '跟随主 API';
    const settingRows = [
        row('副 API 模式', modeLabel),
        row('自动摘要方式', s.batch_auto
            ? `每 ${normalizeBatchSize(s.batch_size)} 层合并原文（已接管每层自动总结）`
            : (s.auto_floor ? '发送前每层一条' : '关')),
        row('时间线', s.timeline ? '开' : '关'),
        row('正文时间锚点', s.time_anchor ? (s.timeline ? '开' : '开（需先开启时间线）') : '关'),
        row('读取当前上下文', s.use_context ? '开' : '关'),
        row('读取世界书', s.use_world_info ? '开' : '关'),
        row('保留最近 AI 消息数', String(s.keep_recent_ai)),
        row('注入体量预警', s.inject_warn ? `开（> ${s.inject_warn_pct}%）` : '关'),
        row('合并提醒', s.maint_remind ? `开（≥ ${s.maint_threshold} 条 AI 消息）` : '关'),
        row('注入', `深度 ${s.depth} · 角色 ${s.role} · 世界书扫描 ${s.scan ? '开' : '关'}`),
        row('界面风格', s.theme || 'default'),
    ];

    const ctxLimit = getContextLimitTokens();
    if (ctxLimit > 0) {
        floorRows.push(row('注入占上下文', `${tk.tokens} / ${ctxLimit} tokens（${(tk.tokens / ctxLimit * 100).toFixed(1)}%）`));
    }
    const usageWarn = injectionUsageWarning();
    const warnHtml = usageWarn
        ? `<div class="stfs-inject-warn"><i class="fa-solid fa-gauge-high"></i> 注入体量预警：本次摘要注入约 ${Math.round(usageWarn.tokens)} tokens，占上下文上限 ${usageWarn.maxCtx} 的 ${usageWarn.pct.toFixed(0)}%（> ${usageWarn.threshold}%）。</div>`
        : '';

    host.innerHTML = `
        <div class="stfs-stat-cards">${cards.join('')}</div>
        ${warnHtml}
        ${sec('摘要请求（最近一次）', `<div class="stfs-stat-list">${reqRows.join('')}</div>`)}
        ${sec('最近摘要请求记录（最多 10 条）', logHtml)}
        ${sec('楼层与摘要', `<div class="stfs-stat-list">${floorRows.join('')}</div>`)}
        ${sec('当前设置', `<div class="stfs-stat-list">${settingRows.join('')}</div>`)}
    `;
}

function updateModalBusy() {
    if (!modalRoot || modalRoot.hidden) return;
    const el = modalRoot.querySelector('#stfs_busy');
    if (el) el.textContent = busy ? (busyLabel || '摘要生成中…') : '';
    const b = modalRoot.querySelector('[data-stfs="fill-missing"]');
    if (b) b.disabled = busy;
}

function syncSettingsForm() {
    if (!modalRoot) return;
    const s = settings();
    const setVal = (sel, v) => { const el = modalRoot.querySelector(sel); if (el && document.activeElement !== el) el.value = v; };
    const setChk = (sel, v) => { const el = modalRoot.querySelector(sel); if (el) el.checked = !!v; };
    setVal('#stfs_s_keep', s.keep_recent_ai);
    setVal('#stfs_s_depth', s.depth);
    setVal('#stfs_s_role', s.role);
    setChk('#stfs_s_first', s.include_first);
    setChk('#stfs_s_auto_floor', s.auto_floor);
    setChk('#stfs_s_batch_auto', s.batch_auto);
    setVal('#stfs_s_batch_size', normalizeBatchSize(s.batch_size));
    setChk('#stfs_s_timeline', s.timeline);
    setChk('#stfs_s_time_anchor', s.time_anchor);
    setChk('#stfs_s_anchor_regex_hide', s.anchor_regex_hide);
    setChk('#stfs_s_use_context', s.use_context);
    setChk('#stfs_s_use_world_info', s.use_world_info);
    setChk('#stfs_s_scan', s.scan);
    setChk('#stfs_s_inject_warn', s.inject_warn);
    setVal('#stfs_s_inject_warn_pct', s.inject_warn_pct);
    setChk('#stfs_s_maint_remind', s.maint_remind);
    setVal('#stfs_s_maint_threshold', s.maint_threshold);
    setVal('#stfs_s_theme', s.theme);
    setChk('#stfs_s_entry_launcher', !!s.entry_points?.launcher);
    setChk('#stfs_s_entry_floating', !!s.entry_points?.floating);
    setChk('#stfs_s_entry_drawer', !!s.entry_points?.drawer);
    setChk('#stfs_s_entry_menu', !!s.entry_points?.menu);
    setVal('#stfs_s_mode', s.api_mode);
    setVal('#stfs_s_channel', s.api_channel);
    setVal('#stfs_s_url', s.api_url);
    setVal('#stfs_s_key', s.api_key);
    setVal('#stfs_s_model', s.api_model);
    setVal('#stfs_s_maxtokens', s.max_tokens);
    setVal('#stfs_s_temp', s.temperature);
    setVal('#stfs_s_timeout', s.api_timeout_sec);
    setVal('#stfs_s_prompt', s.prompt || DEFAULT_PROMPT);
    setVal('#stfs_s_style', currentPromptStyle(s));
    setVal('#stfs_s_timeline_prompt', s.timeline_prompt || TIMELINE_REQUIREMENT);
    setVal('#stfs_s_time_anchor_prompt', s.time_anchor_prompt || DEFAULT_TIME_ANCHOR_PROMPT);
    setVal('#stfs_s_merge_prompt', s.merge_prompt || DEFAULT_MERGE_PROMPT);
    setVal('#stfs_s_merge_style', currentMergeStyle(s));
    setVal('#stfs_s_range_prompt', s.range_prompt || DEFAULT_RANGE_PROMPT);
    setVal('#stfs_s_range_style', currentRangeStyle(s));
    setVal('#stfs_s_inject_prefix', s.inject_prefix);
    setVal('#stfs_s_inject_suffix', s.inject_suffix);
    syncSettingsVisibility();
}

function syncSettingsVisibility() {
    if (!modalRoot) return;
    const s = settings();
    modalRoot.querySelectorAll('.stfs-sub[data-stfs-mode]').forEach(el => {
        el.hidden = el.getAttribute('data-stfs-mode') !== s.api_mode;
    });
    // 正文时间锚点：只在「摘要附带时间线」开启时显示
    const tw = modalRoot.querySelector('#stfs_time_anchor_wrap');
    if (tw) tw.hidden = !s.timeline;
    const aw = modalRoot.querySelector('#stfs_anchor_regex_wrap');
    if (aw) aw.hidden = !s.timeline;
    // N 层合并摘要开启时，每层自动总结暂时停用（设置值保留，关闭 N 层模式后恢复）
    const af = modalRoot.querySelector('#stfs_s_auto_floor');
    if (af) {
        af.disabled = !!s.batch_auto;
        af.closest?.('label')?.classList.toggle('is-disabled', !!s.batch_auto);
    }
    const bc = modalRoot.querySelector('#stfs_batch_config');
    if (bc) bc.hidden = !s.batch_auto;
    refreshApiProfilesUi();
}

/* ---------- 副 API 已保存配置（命名配置档） ---------- */

function apiProfiles() {
    const s = settings();
    if (!Array.isArray(s.api_profiles)) s.api_profiles = [];
    return s.api_profiles;
}

/** 刷新「已保存的副 API 配置」下拉 */
function refreshApiProfilesUi() {
    if (!modalRoot) return;
    const sel = modalRoot.querySelector('#stfs_s_saved_profile');
    if (!sel) return;
    const list = apiProfiles();
    const cur = settings().active_api_profile || '';
    if (!list.some(p => p.id === cur)) settings().active_api_profile = '';
    sel.innerHTML = `<option value="">— 选择已保存的配置（${list.length}）—</option>` +
        list.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    sel.value = settings().active_api_profile || '';
}

/** 把当前自定义副 API 的字段保存为一份命名配置（同名覆盖 / 选中后改名更新） */
function saveCurrentApiProfile() {
    if (!modalRoot) return;
    const s = settings();
    const url = String(s.api_url || '').trim();
    if (!url) { toastr?.warning?.('请先填写接口地址，再保存配置'); return; }
    const list = apiProfiles();
    const cur = list.find(p => p.id === s.active_api_profile);
    let defName = cur?.name || '';
    if (!defName) { try { defName = new URL(url).hostname; } catch { /* noop */ } }
    const input = window.prompt('给这套副 API 配置起个名字（之后可在下拉里随时切换）', defName || '');
    if (input === null) return;
    const name = String(input).trim();
    if (!name) { toastr?.warning?.('名字不能为空'); return; }
    const snap = { channel: s.api_channel || 'openai', url, key: s.api_key || '', model: String(s.api_model || '').trim() };
    const dup = list.find(p => p.id !== cur?.id && String(p.name).trim() === name);
    if (dup) {
        if (!window.confirm(`已有一个叫「${name}」的配置，是否覆盖它？`)) return;
        Object.assign(dup, snap);
        s.active_api_profile = dup.id;
    } else if (cur && String(cur.name).trim() === name) {
        Object.assign(cur, snap); // 同名 → 更新当前配置
        s.active_api_profile = cur.id;
    } else {
        // 新名字（或尚未选中配置）→ 新建一套配置（原配置保持不变）
        const p = { id: 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name, ...snap };
        list.push(p);
        s.active_api_profile = p.id;
    }
    saveSettings();
    refreshApiProfilesUi();
    toastr?.success?.(`已保存副 API 配置：${name}`);
}

/** 切换到某份已保存的副 API 配置（填入接口类型 / 地址 / 密钥 / 模型） */
function applyApiProfile(id) {
    const s = settings();
    if (!id) { s.active_api_profile = ''; saveSettings(); return; }
    const p = apiProfiles().find(x => x.id === id);
    if (!p) { refreshApiProfilesUi(); return; }
    s.active_api_profile = p.id;
    s.api_channel = p.channel || 'openai';
    s.api_url = p.url || '';
    s.api_key = p.key || '';
    s.api_model = p.model || '';
    saveSettings();
    syncSettingsForm();
    const pick = modalRoot?.querySelector('#stfs_s_model_pick');
    if (pick) pick.hidden = true; // 模型列表属于上一个接口：切换配置后先隐藏，需要时再重新拉取
    toastr?.info?.(`已切换到副 API 配置：${p.name}`);
}

/** 删除当前选中的已保存配置（输入框内容保留，不清空） */
function deleteApiProfile() {
    const s = settings();
    const list = apiProfiles();
    const cur = list.find(p => p.id === s.active_api_profile);
    if (!cur) { toastr?.info?.('请先在下拉里选中要删除的已保存配置'); return; }
    if (!window.confirm(`删除已保存的副 API 配置「${cur.name}」？\n（当前输入框里的接口地址 / 密钥不会被清空）`)) return;
    s.api_profiles = list.filter(p => p.id !== cur.id);
    s.active_api_profile = '';
    saveSettings();
    refreshApiProfilesUi();
    toastr?.info?.(`已删除配置：${cur.name}`);
}

function updateDrawerUi() {
    const s = settings();
    const chat = ctx?.chat || [];
    const en = document.getElementById('stfs_drawer_enabled');
    if (en) en.checked = !!s.enabled;
    const keep = document.getElementById('stfs_drawer_keep');
    if (keep && document.activeElement !== keep) keep.value = s.keep_recent_ai;
    const status = document.getElementById('stfs_drawer_status');
    if (!status) return;
    if (!s.enabled) { status.textContent = '已暂停（点弹窗右上角可恢复）'; return; }
    const fold = foldRange();
    const st = store();
    const hidden = fold ? (fold.to - fold.from + 1) : 0;
    const n = st?.entries?.length || 0;
    const missing = missingAiFloors().length;
    status.textContent = `共 ${chat.length} 楼 · 已折叠 ${hidden} 楼${hidden ? `（第 ${fold.from}–${fold.to} 楼）` : ''} · 摘要库存 ${n} 条${missing ? ` · 未摘要 ${missing} 层` : ''}${s.batch_auto ? ` · N层合并开（N=${normalizeBatchSize(s.batch_size)}）` : ''}${busy ? ' · ' + (busyLabel || '生成中…') : ''}`;
}

/** 更新「快捷开关」按钮 / 入口的暂停状态显示 */
function updatePowerUi() {
    try {
        const on = !!settings().enabled;
        if (modalRoot) {
            const btn = modalRoot.querySelector('#stfs_power_btn');
            if (btn) {
                btn.classList.toggle('is-off', !on);
                btn.innerHTML = on
                    ? '<i class="fa-solid fa-pause"></i><span>运行中 · 暂停</span>'
                    : '<i class="fa-solid fa-play"></i><span>已暂停 · 恢复</span>';
                btn.title = on ? '点击暂停：暂时关闭折叠 / 注入 / 自动摘要' : '点击恢复运行';
                btn.setAttribute('aria-pressed', String(!on));
            }
        }
        for (const id of [LAUNCHER_ID, FLOATING_ID]) {
            const el = document.getElementById(id);
            if (el) {
                el.classList.toggle('is-paused', !on);
                if (id === LAUNCHER_ID) el.title = on ? '懒人古法总结：查看 / 编辑摘要库存' : '懒人古法总结（已暂停）：点击打开面板恢复';
                else el.title = on ? '懒人古法总结' : '懒人古法总结（已暂停）';
            }
        }
        const mi = document.getElementById(MENU_ITEM_ID);
        if (mi) mi.title = on ? '懒人古法总结：打开摘要库存 / 设置' : '懒人古法总结（已暂停）';
    } catch { /* noop */ }
}

/** 快捷开关：暂停 / 恢复整个插件（= 总开关 enabled） */
function togglePluginEnabled() {
    try {
        const s = settings();
        s.enabled = !s.enabled;
        saveSettings();
        void afterSettingChanged(true);
        toastr?.info?.(s.enabled ? '懒人古法总结：已恢复运行' : '懒人古法总结：已暂停（不折叠、不注入、不自动摘要）');
        updatePowerUi();
    } catch (e) { warn('切换运行状态失败', e); }
}

function pruneSelection() {
    const st = store();
    if (!st) { selectedEntries.clear(); return; }
    const ids = new Set(st.entries.map(e => e.id));
    for (const id of [...selectedEntries]) if (!ids.has(id)) selectedEntries.delete(id);
}

function updateAllUi() {
    refreshCtx(); // UI 读取的是当前聊天的数据：切换聊天后这里的 ctx 必须是新的
    try { pruneSelection(); } catch { /* noop */ }
    try { updateDrawerUi(); } catch { /* noop */ }
    try { updateModalUi(); } catch (e) { warn('更新面板失败', e); }
    try { updatePowerUi(); } catch { /* noop */ }
    try { decorateFoldedFloors(); } catch { /* noop */ }
}

function bindModalEvents(root) {
    root.addEventListener('click', (e) => {
        if (e.target === root) { closeModal(); return; }
        const tabBtn = e.target.closest?.('[data-stfs-tab]');
        if (tabBtn) { switchTab(tabBtn.dataset.stfsTab); return; }

        const filterBtn = e.target.closest?.('[data-stfs-filter]');
        if (filterBtn) { summaryFilter = filterBtn.dataset.stfsFilter; refreshFilterUi(); updateAllUi(); return; }

        const act = e.target.closest?.('[data-stfs-entry-act]');
        if (act) {
            const id = act.dataset.id;
            const kind = act.dataset.stfsEntryAct;
            if (kind === 'save') {
                const ta = act.closest('.stfs-card')?.querySelector('textarea.stfs-card-text');
                const val = ta ? ta.value : (dirtyEntries.get(id) ?? '');
                saveEntryText(id, val);
            } else if (kind === 'regen') regenEntry(id);
            else if (kind === 'del') deleteEntry(id);
            else if (kind === 'locate') locateEntry(id);
            else if (kind === 'edit-time') editEntryTime(id);
            return;
        }

        const gen = e.target.closest?.('[data-stfs-gen-floor]');
        if (gen) { genFloor(Number(gen.dataset.stfsGenFloor)); return; }

        const d = e.target.closest?.('[data-stfs]');
        if (d) {
            const a = d.dataset.stfs;
            if (a === 'close') closeModal();
            else if (a === 'check-update') void checkForUpdates();
            else if (a === 'update-plugin') void updatePluginInPlace();
            else if (a === 'reload-page') reloadPageForPluginUpdate();
            else if (a === 'fill-missing') fillMissing();
            else if (a === 'resync' || a === 'resync2') void doResync(true);
            else if (a === 'merge-selected') mergeSelected();
            else if (a === 'summarize-raw-range') summarizeRawRange();
            else if (a === 'merge-clear') clearSelection();
            else if (a === 'select-all') selectAllEntries();
            else if (a === 'select-range') selectByRangeInput();
            else if (a === 'delete-selected') deleteSelectedEntries();
            else if (a === 'import-toggle') toggleImportBox();
            else if (a === 'import-do') doImportSummary();
            else if (a === 'toggle-enabled') togglePluginEnabled();
            else if (a === 'reveal-range') revealByRangeInput();
            else if (a === 'reveal-all') revealAllFloors();
            else if (a === 'reveal-restore') void restoreFoldLogic();
            else if (a === 'save-api-profile') saveCurrentApiProfile();
            else if (a === 'del-api-profile') deleteApiProfile();
            else if (a === 'rebuild-all') void rebuildAll();
            else if (a === 'clear-all') clearAllEntries();
            else if (a === 'export-json') exportInventory();
            else if (a === 'import-file') triggerImportFile();
            else if (a === 'undo') undoLastAction();
            else if (a === 'regen-stale') regenStaleEntries();
            else if (a === 'maint-remind-off') {
                settings().maint_remind = false;
                saveSettings();
                syncSettingsForm();
                updateAllUi();
                toastr?.info?.('已关闭合并提醒（可在设置页「维护」里重新开启）');
            }
        }
    });

    root.addEventListener('change', (e) => {
        const el = e.target;
        if (!el) return;

        if (el.id === 'stfs_import_file') { handleImportFileInput(el); return; }

        // 勾选待合并条目
        if (el.matches?.('[data-stfs-select]')) {
            const id = el.getAttribute('data-stfs-select');
            if (el.checked) selectedEntries.add(id); else selectedEntries.delete(id);
            el.closest('.stfs-card')?.classList.toggle('is-selected', el.checked);
            renderMergeBar();
            return;
        }

        if (!el.id) return;
        const s = settings();
        switch (el.id) {
            case 'stfs_s_keep': s.keep_recent_ai = Math.max(1, Number(el.value) || 1); void afterSettingChanged(true); break;
            case 'stfs_s_first': s.include_first = el.checked; void afterSettingChanged(true); break;
            case 'stfs_s_auto_floor': s.auto_floor = el.checked; saveSettings(); updateAllUi(); break;
            case 'stfs_s_batch_auto':
                s.batch_auto = el.checked; saveSettings(); syncSettingsVisibility(); updateAllUi();
                if (s.batch_auto) {
                    toastr?.info?.(`已开启 N 层合并摘要：等保留窗口外凑满 ${normalizeBatchSize(s.batch_size)} 个未摘要 AI 楼层后自动总结为一条`);
                    void runAutoBatchSummary();
                }
                break;
            case 'stfs_s_batch_size':
                s.batch_size = normalizeBatchSize(el.value); el.value = s.batch_size; saveSettings(); updateAllUi();
                if (s.batch_auto) void runAutoBatchSummary();
                break;
            case 'stfs_s_timeline': s.timeline = el.checked; saveSettings(); injectSummary(); updateAllUi(); syncSettingsVisibility(); break;
            case 'stfs_s_time_anchor': s.time_anchor = el.checked; saveSettings(); injectSummary(); updateAllUi(); break;
            case 'stfs_s_anchor_regex_hide': {
                s.anchor_regex_hide = el.checked; saveSettings();
                const ch = syncAnchorRegexScript(true);
                if (ch) toastr?.info?.(s.anchor_regex_hide ? '已自动注册全局正则：隐藏正文时间锚点标签（仅显示）' : '已移除该全局正则（正文时间标签恢复显示）');
                break;
            }
            case 'stfs_s_merge_style': applyMergeStyle(el.value); break;
            case 'stfs_s_range_style': applyRangeStyle(el.value); break;
            case 'stfs_s_use_context': s.use_context = el.checked; saveSettings(); break;
            case 'stfs_s_use_world_info': s.use_world_info = el.checked; saveSettings(); break;
            case 'stfs_s_theme': s.theme = el.value; saveSettings(); applyTheme(); break;
            case 'stfs_s_entry_launcher':
            case 'stfs_s_entry_floating':
            case 'stfs_s_entry_drawer':
            case 'stfs_s_entry_menu': {
                const key = el.id.slice('stfs_s_entry_'.length);
                if (!trySetEntryPoint(key, el.checked)) el.checked = true; // 最后一个入口被拒 → 弹回勾选
                break;
            }
            case 'stfs_s_scan': s.scan = el.checked; saveSettings(); injectSummary(); break;
            case 'stfs_s_style': applyPromptStyle(el.value); break;
            case 'stfs_s_inject_warn': s.inject_warn = el.checked; saveSettings(); updateAllUi(); break;
            case 'stfs_s_inject_warn_pct': s.inject_warn_pct = Math.max(1, Math.min(100, Number(el.value) || 50)); saveSettings(); updateAllUi(); break;
            case 'stfs_s_maint_remind': s.maint_remind = el.checked; saveSettings(); updateAllUi(); break;
            case 'stfs_s_maint_threshold': s.maint_threshold = Math.max(1, Math.min(999, Number(el.value) || 30)); saveSettings(); updateAllUi(); break;
            case 'stfs_s_role': s.role = el.value; saveSettings(); injectSummary(); break;
            case 'stfs_s_depth': s.depth = Math.max(0, Number(el.value) || 0); saveSettings(); injectSummary(); break;
            case 'stfs_s_mode': s.api_mode = el.value; saveSettings(); syncSettingsVisibility(); break;
            case 'stfs_s_channel': s.api_channel = el.value; saveSettings(); break;
            case 'stfs_s_url': s.api_url = el.value.trim(); saveSettings(); break;
            case 'stfs_s_key': s.api_key = el.value; saveSettings(); break;
            case 'stfs_s_model': s.api_model = el.value.trim(); saveSettings(); break;
            case 'stfs_s_model_pick': if (el.value) {
                s.api_model = el.value; saveSettings();
                const mi = modalRoot?.querySelector('#stfs_s_model');
                if (mi) mi.value = el.value;
            } break;
            case 'stfs_s_saved_profile': applyApiProfile(el.value); break;
            case 'stfs_s_maxtokens': s.max_tokens = configuredSummaryMaxTokens({ max_tokens: el.value }); saveSettings(); break;
            case 'stfs_s_temp': s.temperature = configuredSummaryTemperature({ temperature: el.value }); saveSettings(); break;
            case 'stfs_s_timeout': s.api_timeout_sec = Math.max(5, Math.min(3600, Number(el.value) || 180)); saveSettings(); break;
            default: break;
        }
    });

    root.addEventListener('input', (e) => {
        const el = e.target;
        if (el?.matches?.('[data-stfs-entry-text]')) {
            const id = el.getAttribute('data-stfs-entry-text');
            dirtyEntries.set(id, el.value);
            el.closest('.stfs-card')?.classList.add('is-dirty');
        } else if (el?.id === 'stfs_s_prompt') {
            settings().prompt = el.value;
            saveSettings();
            const stSel = modalRoot?.querySelector('#stfs_s_style');
            if (stSel) stSel.value = currentPromptStyle(settings());
        } else if (el?.id === 'stfs_s_merge_prompt') {
            settings().merge_prompt = el.value;
            saveSettings();
            const mSel = modalRoot?.querySelector('#stfs_s_merge_style');
            if (mSel) mSel.value = currentMergeStyle(settings());
        } else if (el?.id === 'stfs_s_range_prompt') {
            settings().range_prompt = el.value;
            saveSettings();
            const rSel = modalRoot?.querySelector('#stfs_s_range_style');
            if (rSel) rSel.value = currentRangeStyle(settings());
        } else if (el?.id === 'stfs_s_timeline_prompt') {
            settings().timeline_prompt = el.value;
            saveSettings();
        } else if (el?.id === 'stfs_s_time_anchor_prompt') {
            settings().time_anchor_prompt = el.value;
            saveSettings();
            injectSummary(); // 时间锚点提示词是立即 setExtensionPrompt 的，改完要重新注入
        } else if (el?.id === 'stfs_s_inject_prefix' || el?.id === 'stfs_s_inject_suffix') {
            settings()[el.id === 'stfs_s_inject_prefix' ? 'inject_prefix' : 'inject_suffix'] = el.value;
            saveSettings();
            injectSummary();
            refreshOverview();
        } else if (el?.id === 'stfs_merge_range') {
            mergeRangeText = el.value;
        } else if (el?.id === 'stfs_search') {
            summarySearch = el.value;
            refreshFilterUi();
            updateAllUi();
        }
    });

    root.addEventListener('click', async (e) => {
        const btn = e.target.closest?.('#stfs_s_reset_prompt');
        if (btn) {
            settings().prompt = DEFAULT_PROMPT;
            saveSettings();
            const ta = root.querySelector('#stfs_s_prompt');
            if (ta) ta.value = DEFAULT_PROMPT;
            const pSel = root.querySelector('#stfs_s_style');
            if (pSel) pSel.value = currentPromptStyle(settings());
            toastr?.info?.('已恢复默认摘要提示词');
        }
        const mbtn = e.target.closest?.('#stfs_s_reset_merge_prompt');
        if (mbtn) {
            settings().merge_prompt = DEFAULT_MERGE_PROMPT;
            saveSettings();
            const ta = root.querySelector('#stfs_s_merge_prompt');
            if (ta) ta.value = DEFAULT_MERGE_PROMPT;
            const mSel = root.querySelector('#stfs_s_merge_style');
            if (mSel) mSel.value = currentMergeStyle(settings());
            toastr?.info?.('已恢复默认合并总结提示词（800 字）');
        }
        const rbtn = e.target.closest?.('#stfs_s_reset_range_prompt');
        if (rbtn) {
            settings().range_prompt = DEFAULT_RANGE_PROMPT;
            saveSettings();
            const ta = root.querySelector('#stfs_s_range_prompt');
            if (ta) ta.value = DEFAULT_RANGE_PROMPT;
            const rSel = root.querySelector('#stfs_s_range_style');
            if (rSel) rSel.value = currentRangeStyle(settings());
            toastr?.info?.('已恢复默认原文范围总结提示词（1500 字）');
        }
        const tbtn = e.target.closest?.('#stfs_s_reset_timeline_prompt');
        if (tbtn) {
            settings().timeline_prompt = TIMELINE_REQUIREMENT;
            saveSettings();
            const ta = root.querySelector('#stfs_s_timeline_prompt');
            if (ta) ta.value = TIMELINE_REQUIREMENT;
            toastr?.info?.('已恢复默认时间线提示词');
        }
        const tabtn = e.target.closest?.('#stfs_s_reset_time_anchor_prompt');
        if (tabtn) {
            settings().time_anchor_prompt = DEFAULT_TIME_ANCHOR_PROMPT;
            saveSettings();
            const ta = root.querySelector('#stfs_s_time_anchor_prompt');
            if (ta) ta.value = DEFAULT_TIME_ANCHOR_PROMPT;
            injectSummary();
            toastr?.info?.('已恢复默认正文时间锚点提示词');
        }
        const ibtn = e.target.closest?.('#stfs_s_reset_inject');
        if (ibtn) {
            settings().inject_prefix = DEFAULT_INJECT_PREFIX;
            settings().inject_suffix = DEFAULT_INJECT_SUFFIX;
            saveSettings();
            const p = root.querySelector('#stfs_s_inject_prefix');
            const sfx = root.querySelector('#stfs_s_inject_suffix');
            if (p) p.value = DEFAULT_INJECT_PREFIX;
            if (sfx) sfx.value = DEFAULT_INJECT_SUFFIX;
            injectSummary();
            refreshOverview();
            toastr?.info?.('已恢复默认注入模板');
        }
        const lm = e.target.closest?.('#stfs_s_load_models');
        if (lm) {
            try {
                lm.disabled = true;
                const models = await fetchModels();
                const uniq = Array.from(new Set(models.filter(Boolean)));
                const dl = root.querySelector('#stfs_models');
                if (dl) {
                    dl.innerHTML = '';
                    for (const m of uniq.slice(0, 500)) {
                        const opt = document.createElement('option');
                        opt.value = m;
                        dl.appendChild(opt);
                    }
                }
                const pick = root.querySelector('#stfs_s_model_pick');
                if (pick) {
                    pick.innerHTML = `<option value="">— 从拉取到的 ${uniq.length} 个模型中选择 —</option>` +
                        uniq.slice(0, 500).map(m => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
                    pick.hidden = !uniq.length;
                    pick.value = uniq.includes(settings().api_model) ? settings().api_model : '';
                }
                toastr?.success?.(`已拉取 ${uniq.length} 个模型；请用「模型」下方的下拉选择`);
            } catch (err) {
                toastr?.error?.(String(err?.message || err), '拉取模型失败');
            } finally {
                lm.disabled = false;
            }
        }
    });

    root.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target?.id === 'stfs_merge_range') {
            e.preventDefault();
            selectByRangeInput(e.target.value);
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modalRoot && !modalRoot.hidden) closeModal();
    });
}

/* ------------------------------------------------------------------ */
/* 发送拦截：捕获阶段监听发送按钮 / 输入框回车                            */
/* ------------------------------------------------------------------ */

function mountSendGuards() {
    document.addEventListener('click', (e) => {
        if (!e.target?.closest?.('#send_but')) return;
        if (attemptSend()) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
        }
    }, true);

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
        const t = e.target;
        if (!t || t.id !== 'send_textarea') return;
        if (attemptSend()) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
        }
    }, true);
}

/* ------------------------------------------------------------------ */
/* 设置变更后统一收尾                                                   */
/* ------------------------------------------------------------------ */

async function afterSettingChanged(resync) {
    saveSettings();
    if (!settings().enabled) {
        await unhideAllStamped();
    } else if (resync) {
        await syncHidden({ commit: true });
    }
    validateEntries();
    injectSummary();
    try { syncAnchorRegexScript(true); } catch { /* noop */ }
    updateAllUi();
    if (settings().batch_auto) void runAutoBatchSummary();
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

let sendGuardsMounted = false;

function init() {
    try {
        refreshCtx();
        if (!ctx) throw new Error('getContext 不可用');
        settings();
        ensureModal();
        ensureUiMounted();
        registerEvents();
        if (!sendGuardsMounted) { sendGuardsMounted = true; mountSendGuards(); }

        // 折叠楼层上的「摘要」小标签：点击打开面板对应条目
        document.addEventListener('click', (e) => {
            const chip = e.target?.closest?.('.stfs-floor-chip');
            if (!chip) return;
            e.preventDefault();
            openModal('cards', { highlightCard: chip.dataset.card });
        });

        injectSummary();
        try { syncAnchorRegexScript(true); } catch { /* noop */ }
        void syncHidden({ commit: false }).then(() => {
            scheduleChatSave();
            validateEntries();
            injectSummary();
            updateAllUi();
            if (settings().batch_auto) void runAutoBatchSummary();
        });
        updateAllUi();
        log('初始化完成');
    } catch (e) {
        console.error('[古法摘要] 初始化失败', e);
    }
}

function whenReady(tries = 0) {
    if (window.SillyTavern?.getContext) { init(); return; }
    if (tries > 120) { console.error('[古法摘要] 等待 SillyTavern 超时'); return; }
    setTimeout(() => whenReady(tries + 1), 500);
}

jQuery(() => whenReady());

/**
 * 聊天记录搜索 - SillyTavern / TauriTavern 扩展
 *
 * 在当前聊天记录中搜索关键词，支持正则表达式、全词匹配、大小写敏感、
 * 消息类型过滤，点击结果可跳转到对应消息并高亮。
 *
 * 兼容 SillyTavern 桌面版和 TauriTavern 移动版。
 * 不使用静态 ES module import，通过全局对象和动态 import 获取依赖。
 */

const MODULE_NAME = 'chat-search';
const MODULE_VERSION = '1.1.0';

// ==================== 全局对象获取 ====================

/** 通过全局 SillyTavern 对象获取上下文 */
function getContext() {
    if (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) {
        return SillyTavern.getContext();
    }
    return null;
}

/** 全局 toastr 通知 */
function getToastr() {
    return globalThis.toastr || window.toastr;
}

// 模块级变量（通过动态 import 填充）
let extSettings = null;
let saveSettingsFn = null;

// ==================== 动态加载依赖 ====================

async function loadDependencies() {
    // 加载 extensions.js → extension_settings
    try {
        const ext = await import('../../../extensions.js');
        if (ext.extension_settings) {
            extSettings = ext.extension_settings;
        }
    } catch (e) {
        console.warn(`[${MODULE_NAME}] extensions.js 加载失败，使用内存回退:`, e.message);
    }

    // 加载 script.js → saveSettingsDebounced
    try {
        const script = await import('../../../../script.js');
        if (script.saveSettingsDebounced) {
            saveSettingsFn = script.saveSettingsDebounced;
        }
    } catch (e) {
        console.warn(`[${MODULE_NAME}] script.js 加载失败:`, e.message);
        saveSettingsFn = globalThis.saveSettingsDebounced || function () {};
    }

    // 注册斜杠命令
    try {
        const slash = await import('../../../slash-commands.js');
        if (slash.registerSlashCommand) {
            slash.registerSlashCommand(
                'chat-search',
                () => openSearchPanel(),
                ['cs', 'searchchat'],
                '打开聊天记录搜索面板',
                true,
                true
            );
        }
    } catch (e) {
        console.warn(`[${MODULE_NAME}] 斜杠命令注册失败（不影响核心功能）:`, e.message);
    }
}

// ==================== 扩展配置 ====================

const defaultSettings = {
    caseSensitive: false,
    useRegex: false,
    wholeWord: false,
    filter: 'all', // all | user | character | system
    searchSwipes: false,
    contextLength: 80,
};

// 内存回退设置（当 extension_settings 不可用时）
const fallbackSettings = {};

// ==================== 设置管理 ====================

function getSettings() {
    if (extSettings && extSettings[MODULE_NAME] !== undefined) {
        extSettings[MODULE_NAME] = extSettings[MODULE_NAME] || {};
        if (Object.keys(extSettings[MODULE_NAME]).length === 0) {
            Object.assign(extSettings[MODULE_NAME], defaultSettings);
        }
        for (const key in defaultSettings) {
            if (extSettings[MODULE_NAME][key] === undefined) {
                extSettings[MODULE_NAME][key] = defaultSettings[key];
            }
        }
        return extSettings[MODULE_NAME];
    }
    // 回退到内存
    if (Object.keys(fallbackSettings).length === 0) {
        Object.assign(fallbackSettings, defaultSettings);
    }
    for (const key in defaultSettings) {
        if (fallbackSettings[key] === undefined) {
            fallbackSettings[key] = defaultSettings[key];
        }
    }
    return fallbackSettings;
}

function saveSettingsDebounced() {
    if (saveSettingsFn) saveSettingsFn();
}

// ==================== 运行时状态 ====================

let searchResults = [];
let currentResultIndex = -1;
let debounceTimer = null;
let panelOpen = false;

// ==================== 工具函数 ====================

function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function escapeRegExp(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripHtml(html) {
    if (!html) return '';
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    return tmp.textContent || tmp.innerText || '';
}

function debounce(fn, delay) {
    return function () {
        const args = arguments;
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => fn.apply(this, args), delay);
    };
}

function getMessageDisplayName(message) {
    if (!message) return '未知';
    const ctx = getContext();
    if (message.is_system) return message.name || '系统';
    if (message.is_user) return message.name || (ctx && ctx.name1) || '用户';
    return message.name || (ctx && ctx.name2) || '角色';
}

function getMessageIcon(message) {
    if (!message) return 'fa-comment';
    if (message.is_system) return 'fa-circle-info';
    if (message.is_user) return 'fa-user';
    return 'fa-robot';
}

function getMessageTypeLabel(message) {
    if (!message) return '';
    if (message.is_system) return '系统';
    if (message.is_user) return '用户';
    return '角色';
}

function truncateContext(text, matchStart, matchEnd, contextLength) {
    const before = text.substring(Math.max(0, matchStart - contextLength), matchStart);
    const match = text.substring(matchStart, matchEnd);
    const after = text.substring(matchEnd, Math.min(text.length, matchEnd + contextLength));
    return {
        before: escapeHtml(before),
        match: escapeHtml(match),
        after: escapeHtml(after),
        hasBefore: matchStart > contextLength,
        hasAfter: matchEnd + contextLength < text.length,
    };
}

// ==================== 搜索核心逻辑 ====================

function performSearch(query) {
    const settings = getSettings();
    const ctx = getContext();
    const chat = ctx ? ctx.chat : null;

    searchResults = [];
    currentResultIndex = -1;

    if (!query || !chat || chat.length === 0) {
        return [];
    }

    let regex;
    try {
        let pattern;
        let useUnicode = false;
        if (settings.useRegex) {
            pattern = query;
        } else if (settings.wholeWord) {
            pattern = escapeRegExp(query);
            pattern = `(?:^|[^\\p{L}\\p{N}_])(${pattern})(?![\\p{L}\\p{N}_])`;
            useUnicode = true;
        } else {
            pattern = escapeRegExp(query);
        }

        let flags = settings.caseSensitive ? 'g' : 'gi';
        if (useUnicode) flags += 'u';
        regex = new RegExp(pattern, flags);
    } catch (err) {
        return { error: '正则表达式无效: ' + err.message };
    }

    for (let i = 0; i < chat.length; i++) {
        const message = chat[i];
        if (!message || !message.mes) continue;

        if (settings.filter !== 'all') {
            if (settings.filter === 'user' && !message.is_user) continue;
            if (settings.filter === 'character' && (message.is_user || message.is_system)) continue;
            if (settings.filter === 'system' && !message.is_system) continue;
        }

        const searchText = stripHtml(message.mes);

        regex.lastIndex = 0;
        let match;
        while ((match = regex.exec(searchText)) !== null) {
            if (match.index === regex.lastIndex) {
                regex.lastIndex++;
            }

            let actualMatchText = match[0];
            let actualStart = match.index;

            if (settings.wholeWord && !settings.useRegex && match[1]) {
                actualMatchText = match[1];
                actualStart = match.index + match[0].indexOf(match[1]);
            }

            const actualEnd = actualStart + actualMatchText.length;
            const ctxResult = truncateContext(searchText, actualStart, actualEnd, settings.contextLength);

            searchResults.push({
                messageId: i,
                name: getMessageDisplayName(message),
                icon: getMessageIcon(message),
                typeLabel: getMessageTypeLabel(message),
                isUser: !!message.is_user,
                isSystem: !!message.is_system,
                sendDate: message.send_date || '',
                matchText: actualMatchText,
                contextBefore: ctxResult.before,
                contextMatch: ctxResult.match,
                contextAfter: ctxResult.after,
                hasBefore: ctxResult.hasBefore,
                hasAfter: ctxResult.hasAfter,
            });
        }

        if (settings.searchSwipes && message.swipes && message.swipes.length > 1) {
            for (let s = 0; s < message.swipes.length; s++) {
                if (s === (message.swipe_id || 0)) continue;
                const swipeText = stripHtml(message.swipes[s]);
                regex.lastIndex = 0;
                let swipeMatch;
                while ((swipeMatch = regex.exec(swipeText)) !== null) {
                    if (swipeMatch.index === regex.lastIndex) {
                        regex.lastIndex++;
                    }
                    const ctxResult = truncateContext(
                        swipeText,
                        swipeMatch.index,
                        swipeMatch.index + swipeMatch[0].length,
                        settings.contextLength
                    );
                    searchResults.push({
                        messageId: i,
                        swipeIndex: s,
                        name: getMessageDisplayName(message),
                        icon: getMessageIcon(message),
                        typeLabel: getMessageTypeLabel(message),
                        isUser: !!message.is_user,
                        isSystem: !!message.is_system,
                        sendDate: message.send_date || '',
                        matchText: swipeMatch[0],
                        contextBefore: ctxResult.before,
                        contextMatch: ctxResult.match,
                        contextAfter: ctxResult.after,
                        hasBefore: ctxResult.hasBefore,
                        hasAfter: ctxResult.hasAfter,
                    });
                }
            }
        }
    }

    return searchResults;
}

// ==================== 结果渲染 ====================

function renderResults(results) {
    const $ = jQuery;
    const $results = $('#chat-search-results');
    const $stats = $('#chat-search-stats');
    const $prev = $('#chat-search-prev');
    const $next = $('#chat-search-next');

    if (results && results.error) {
        $results.html(`<div class="chat-search-error"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(results.error)}</div>`);
        $stats.text('搜索出错');
        $prev.prop('disabled', true);
        $next.prop('disabled', true);
        return;
    }

    const count = results.length;

    if (count === 0) {
        const query = $('#chat-search-input').val();
        if (query) {
            $results.html(`<div class="chat-search-empty"><i class="fa-solid fa-magnifying-glass"></i><p>未找到匹配 "<strong>${escapeHtml(query)}</strong>" 的结果</p></div>`);
            $stats.text('0 个结果');
        } else {
            $results.html(`<div class="chat-search-empty"><i class="fa-solid fa-keyboard"></i><p>输入关键词开始搜索当前聊天记录</p></div>`);
            $stats.text('输入关键词开始搜索');
        }
        $prev.prop('disabled', true);
        $next.prop('disabled', true);
        return;
    }

    $stats.text(`找到 ${count} 个结果`);
    $prev.prop('disabled', count < 2);
    $next.prop('disabled', count < 2);

    const html = results
        .map((result, index) => {
            const prefix = result.hasBefore ? '<span class="chat-search-ellipsis">…</span>' : '';
            const suffix = result.hasAfter ? '<span class="chat-search-ellipsis">…</span>' : '';
            const swipeTag = result.swipeIndex !== undefined
                ? `<span class="chat-search-result-swipe">替代回复 #${result.swipeIndex + 1}</span>`
                : '';

            return `
                <div class="chat-search-result ${result.isUser ? 'is-user' : result.isSystem ? 'is-system' : 'is-character'}"
                     data-index="${index}" data-message-id="${result.messageId}">
                    <div class="chat-search-result-header">
                        <span class="chat-search-result-name">
                            <i class="fa-solid ${result.icon}"></i>
                            ${escapeHtml(result.name)}
                        </span>
                        <span class="chat-search-result-type">${escapeHtml(result.typeLabel)}</span>
                        ${swipeTag}
                        <span class="chat-search-result-pos">#${result.messageId + 1}</span>
                    </div>
                    <div class="chat-search-result-text">
                        ${prefix}<span class="chat-search-context">${result.contextBefore}</span><mark class="chat-search-highlight">${result.contextMatch}</mark><span class="chat-search-context">${result.contextAfter}</span>${suffix}
                    </div>
                </div>`;
        })
        .join('');

    $results.html(html);

    if (count > 0) {
        currentResultIndex = 0;
        updateActiveResult();
    }
}

function updateActiveResult() {
    const $ = jQuery;
    $('.chat-search-result').removeClass('active');
    if (currentResultIndex >= 0 && currentResultIndex < searchResults.length) {
        const $result = $(`.chat-search-result[data-index="${currentResultIndex}"]`);
        $result.addClass('active');
        const resultEl = $result[0];
        if (resultEl) {
            const container = $('#chat-search-results')[0];
            if (container) {
                const containerRect = container.getBoundingClientRect();
                const resultRect = resultEl.getBoundingClientRect();
                if (resultRect.top < containerRect.top || resultRect.bottom > containerRect.bottom) {
                    resultEl.scrollIntoView({ block: 'nearest' });
                }
            }
        }
    }

    const count = searchResults.length;
    $('#chat-search-prev').prop('disabled', count < 2 || currentResultIndex <= 0);
    $('#chat-search-next').prop('disabled', count < 2 || currentResultIndex >= count - 1);
}

// ==================== 消息跳转 ====================

function jumpToMessage(messageId) {
    const $ = jQuery;
    const $mes = $(`.mes[mesid="${messageId}"]`);
    if ($mes.length === 0) {
        const toastr = getToastr();
        if (toastr) toastr.warning('该消息不在当前视图中，可能需要加载更多消息');
        return;
    }

    $mes[0].scrollIntoView({ behavior: 'smooth', block: 'center' });

    $('.chat-search-jump-highlight').removeClass('chat-search-jump-highlight');
    $mes.addClass('chat-search-jump-highlight');
    setTimeout(() => {
        $mes.removeClass('chat-search-jump-highlight');
    }, 3000);
}

// ==================== 导航 ====================

function navigateResult(direction) {
    if (searchResults.length === 0) return;

    if (direction === 'next') {
        currentResultIndex = Math.min(currentResultIndex + 1, searchResults.length - 1);
    } else {
        currentResultIndex = Math.max(currentResultIndex - 1, 0);
    }

    updateActiveResult();

    if (currentResultIndex >= 0 && currentResultIndex < searchResults.length) {
        jumpToMessage(searchResults[currentResultIndex].messageId);
    }
}

// ==================== 搜索执行 ====================

const doSearch = debounce(function () {
    const query = jQuery('#chat-search-input').val().trim();
    const results = performSearch(query);
    renderResults(results);
}, 300);

function doSearchImmediate() {
    clearTimeout(debounceTimer);
    const query = jQuery('#chat-search-input').val().trim();
    const results = performSearch(query);
    renderResults(results);
}

function clearSearch() {
    const $ = jQuery;
    $('#chat-search-input').val('');
    searchResults = [];
    currentResultIndex = -1;
    renderResults([]);
}

// ==================== 面板控制 ====================

function openSearchPanel() {
    jQuery('#chat-search-overlay').removeClass('hidden');
    panelOpen = true;
    setTimeout(() => {
        jQuery('#chat-search-input').focus();
    }, 100);
}

function closeSearchPanel() {
    jQuery('#chat-search-overlay').addClass('hidden');
    panelOpen = false;
}

function toggleSearchPanel() {
    if (panelOpen) {
        closeSearchPanel();
    } else {
        openSearchPanel();
    }
}

// ==================== UI 创建 ====================

/** 在弹出菜单中添加"搜索聊天记录"选项 */
function createSearchMenuItem() {
    const $ = jQuery;
    if ($('#chat-search-menu-item').length) return; // 已存在则跳过

    // 通过文字内容查找菜单项（不依赖特定 DOM 选择器，兼容 TauriTavern）
    function findMenuItem(texts) {
        for (const text of texts) {
            const $match = $('div, a, li, span, button').filter(function () {
                return $(this).text().trim() === text;
            }).last();
            if ($match.length) return $match;
        }
        // 部分匹配
        for (const text of texts) {
            const $match = $('div, a, li, span, button').filter(function () {
                var t = $(this).text().trim();
                return t.indexOf(text) >= 0 && t.length < text.length + 15;
            }).last();
            if ($match.length) return $match;
        }
        return null;
    }

    // 尝试找到"管理聊天文件"菜单项，找不到就找"继续"
    const targetTexts = ['管理聊天文件', 'Manage chat files', 'Manage Chat Files'];
    const fallbackTexts = ['继续', 'Continue', 'AI 帮答', 'AI Help'];

    let $target = findMenuItem(targetTexts);
    if (!$target || !$target.length) {
        $target = findMenuItem(fallbackTexts);
    }

    if (!$target || !$target.length) {
        console.warn(`[${MODULE_NAME}] 未找到弹出菜单项，将在下次重试`);
        return false;
    }

    // 找到菜单项容器（向上查找有兄弟元素的祖先）
    let $menuItem = $target;
    if ($menuItem.is('span') || $menuItem.children().length === 0) {
        $menuItem = $menuItem.parent();
    }
    // 继续向上，直到找到有兄弟元素的容器（即菜单项本身）
    let safety = 0;
    while ($menuItem.length && $menuItem.siblings().length === 0 && !$menuItem.is('body') && safety < 5) {
        $menuItem = $menuItem.parent();
        safety++;
    }

    // 获取原始菜单项的标签名和 class，确保样式一致
    const itemTag = ($menuItem.prop('tagName') || 'div').toLowerCase();
    const itemClass = $menuItem.attr('class') || '';
    const itemStyle = $menuItem.attr('style') || '';

    // 创建新菜单项（使用与原菜单项相同的标签和 class）
    const newItemHtml = `<${itemTag} class="${itemClass}" id="chat-search-menu-item" style="cursor:pointer;${itemStyle}">
        <i class="fa-solid fa-magnifying-glass"></i>
        <span>&nbsp;搜索聊天记录</span>
    </${itemTag}>`;

    $menuItem.after(newItemHtml);

    console.log(`[${MODULE_NAME}] 搜索菜单项已添加到弹出菜单 (tag: ${itemTag}, class: ${itemClass})`);
    return true;
}

function createSearchButton() {
    const $ = jQuery;
    if ($('#chat-search-btn').length) return; // 已存在则跳过

    // 使用 SillyTavern / TauriTavern 原生 icon-widget 结构
    const iconButton = `
        <div id="chat-search-btn" class="nav-toggle icon-widget flex1" title="搜索聊天记录">
            <span class="flex1"><i class="fa-solid fa-magnifying-glass"></i></span>
        </div>`;

    const selectors = [
        '#top-settings .flex-container',
        '#top-settings .flexnowrap',
        '#top-settings > div',
        '#top-settings-header .flex-container',
        '#top-settings-header > div',
        '#top-settings-header',
        '#top-settings',
        '#send_form .text_complementary',
        '.text_complementary',
        '#send_form .flex1',
        '#chat-settings',
        '#top-settings .flex1',
        '#right-nav-panel .flex1',
    ];

    let mounted = false;
    for (const sel of selectors) {
        const $target = $(sel).first();
        if ($target.length) {
            $target.append(iconButton);
            mounted = true;
            console.log(`[${MODULE_NAME}] 搜索按钮已挂载到: ${sel}`);
            break;
        }
    }

    if (!mounted) {
        const floatBtn = `
            <div id="chat-search-btn" class="chat-search-btn chat-search-btn-floating" title="搜索聊天记录">
                <i class="fa-solid fa-magnifying-glass"></i>
            </div>`;
        $('body').append(floatBtn);
    }
}

function createSearchPanel() {
    const $ = jQuery;
    if ($('#chat-search-overlay').length) return;

    const settings = getSettings();

    const panel = `
        <div id="chat-search-overlay" class="chat-search-overlay hidden">
            <div id="chat-search-panel" class="chat-search-panel">
                <div class="chat-search-panel-header">
                    <h3>
                        <i class="fa-solid fa-magnifying-glass"></i>
                        聊天记录搜索
                    </h3>
                    <button id="chat-search-close" class="chat-search-close" title="关闭 (Esc)">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>

                <div class="chat-search-input-group">
                    <i class="fa-solid fa-magnifying-glass chat-search-input-icon"></i>
                    <input type="text" id="chat-search-input" class="chat-search-input"
                           placeholder="输入搜索关键词..." autocomplete="off" spellcheck="false">
                </div>

                <div class="chat-search-options">
                    <select id="chat-search-filter" class="chat-search-filter" title="消息类型过滤">
                        <option value="all">全部消息</option>
                        <option value="user">仅用户</option>
                        <option value="character">仅角色</option>
                        <option value="system">仅系统</option>
                    </select>
                    <label class="chat-search-checkbox" title="区分大小写">
                        <input type="checkbox" id="chat-search-case"> 大小写
                    </label>
                    <label class="chat-search-checkbox" title="使用正则表达式">
                        <input type="checkbox" id="chat-search-regex"> 正则
                    </label>
                    <label class="chat-search-checkbox" title="全词匹配">
                        <input type="checkbox" id="chat-search-whole"> 全词
                    </label>
                    <label class="chat-search-checkbox" title="同时搜索替代回复 (swipes)">
                        <input type="checkbox" id="chat-search-swipes"> Swipes
                    </label>
                </div>

                <div class="chat-search-toolbar">
                    <span id="chat-search-stats" class="chat-search-stats">输入关键词开始搜索</span>
                    <div class="chat-search-nav">
                        <button id="chat-search-prev" class="chat-search-nav-btn" title="上一个 (Shift+Enter)" disabled>
                            <i class="fa-solid fa-chevron-up"></i>
                        </button>
                        <button id="chat-search-next" class="chat-search-nav-btn" title="下一个 (Enter)" disabled>
                            <i class="fa-solid fa-chevron-down"></i>
                        </button>
                    </div>
                </div>

                <div id="chat-search-results" class="chat-search-results">
                    <div class="chat-search-empty">
                        <i class="fa-solid fa-keyboard"></i>
                        <p>输入关键词开始搜索当前聊天记录</p>
                    </div>
                </div>

                <div class="chat-search-footer">
                    <span><kbd>Enter</kbd> 跳转</span>
                    <span><kbd>Shift</kbd>+<kbd>Enter</kbd> 上一个</span>
                    <span><kbd>Esc</kbd> 关闭</span>
                    <span><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> 开关</span>
                </div>
            </div>
        </div>`;

    $('body').append(panel);

    $('#chat-search-filter').val(settings.filter);
    $('#chat-search-case').prop('checked', settings.caseSensitive);
    $('#chat-search-regex').prop('checked', settings.useRegex);
    $('#chat-search-whole').prop('checked', settings.wholeWord);
    $('#chat-search-swipes').prop('checked', settings.searchSwipes);
}

// ==================== 事件绑定 ====================

function bindEvents() {
    const $ = jQuery;

    $(document).on('click', '#chat-search-btn', toggleSearchPanel);

    // 弹出菜单中的"搜索聊天记录"选项
    $(document).on('click', '#chat-search-menu-item', function (e) {
        e.preventDefault();
        e.stopPropagation();
        // 关闭弹出菜单
        $('#dialogue_del_menu, #options, #options_sheld, .options_panel').css('display', 'none');
        // 打开搜索面板
        openSearchPanel();
    });
    $(document).on('click', '#chat-search-close', closeSearchPanel);
    $(document).on('click', '#chat-search-overlay', function (e) {
        if (e.target === this) closeSearchPanel();
    });

    $(document).on('input', '#chat-search-input', doSearch);

    $(document).on('keydown', '#chat-search-input', function (e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (e.shiftKey) {
                navigateResult('prev');
            } else {
                navigateResult('next');
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            closeSearchPanel();
        }
    });

    $(document).on('change', '#chat-search-filter', function () {
        getSettings().filter = $(this).val();
        saveSettingsDebounced();
        doSearchImmediate();
    });

    $(document).on('change', '#chat-search-case', function () {
        getSettings().caseSensitive = $(this).prop('checked');
        saveSettingsDebounced();
        doSearchImmediate();
    });

    $(document).on('change', '#chat-search-regex', function () {
        getSettings().useRegex = $(this).prop('checked');
        if ($(this).prop('checked')) {
            $('#chat-search-whole').prop('checked', false);
            getSettings().wholeWord = false;
        }
        saveSettingsDebounced();
        doSearchImmediate();
    });

    $(document).on('change', '#chat-search-whole', function () {
        getSettings().wholeWord = $(this).prop('checked');
        if ($(this).prop('checked')) {
            $('#chat-search-regex').prop('checked', false);
            getSettings().useRegex = false;
        }
        saveSettingsDebounced();
        doSearchImmediate();
    });

    $(document).on('change', '#chat-search-swipes', function () {
        getSettings().searchSwipes = $(this).prop('checked');
        saveSettingsDebounced();
        doSearchImmediate();
    });

    $(document).on('click', '#chat-search-prev', () => navigateResult('prev'));
    $(document).on('click', '#chat-search-next', () => navigateResult('next'));

    $(document).on('click', '.chat-search-result', function () {
        const index = parseInt($(this).data('index'));
        const messageId = parseInt($(this).data('message-id'));
        currentResultIndex = index;
        updateActiveResult();
        jumpToMessage(messageId);
    });

    $(document).on('keydown', function (e) {
        if (e.ctrlKey && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
            e.preventDefault();
            toggleSearchPanel();
        }
    });

    // 监听聊天切换事件（使用全局 eventSource）
    const es = globalThis.eventSource;
    const et = globalThis.event_types;
    if (es && et && et.CHAT_CHANGED) {
        es.on(et.CHAT_CHANGED, () => clearSearch());
    }
}

// ==================== 初始化 ====================

async function init() {
    // 动态加载依赖
    await loadDependencies();

    // 创建 UI
    createSearchMenuItem();  // 在弹出菜单中添加"搜索聊天记录"选项
    createSearchButton();    // 在工具栏添加图标按钮（备选）
    createSearchPanel();

    // 绑定事件
    bindEvents();

    console.log(`[${MODULE_NAME}] 聊天记录搜索扩展已加载 v${MODULE_VERSION}`);
}

// 使用 jQuery 或 DOMContentLoaded 启动
if (typeof jQuery !== 'undefined') {
    jQuery(init);
} else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}

// 延迟重试：确保在 TauriTavern 移动端上 UI 元素已就绪
// 移动端 DOM 加载较慢，需要多次尝试挂载按钮
function retryMountButton() {
    createSearchMenuItem();  // 弹出菜单选项
    createSearchButton();    // 工具栏图标
    createSearchPanel();
}

// app_ready 事件（SillyTavern / TauriTavern 应用就绪）
globalThis.eventSource?.on?.('app_ready', () => {
    setTimeout(retryMountButton, 500);
    setTimeout(retryMountButton, 2000);
});

// 多次延迟重试，覆盖各种加载时序
[1000, 2000, 3000, 5000].forEach(delay => {
    setTimeout(retryMountButton, delay);
});

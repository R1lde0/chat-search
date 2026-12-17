/**
 * 聊天记录搜索 - SillyTavern 第三方扩展
 *
 * 在当前聊天记录中搜索关键词，支持正则表达式、全词匹配、大小写敏感、
 * 消息类型过滤，点击结果可跳转到对应消息并高亮。
 */

import { extension_settings, getContext } from "../../../extensions.js";
import { saveSettingsDebounced, eventSource, event_types } from "../../../../script.js";

// ==================== 扩展配置 ====================

const extensionName = "chat-search";
const extensionFolderPath = `scripts/extensions/third-party/${extensionName}`;

const defaultSettings = {
    caseSensitive: false,
    useRegex: false,
    wholeWord: false,
    filter: "all", // all | user | character | system
    searchSwipes: false,
    contextLength: 80, // 结果上下文字符数
};

// ==================== 运行时状态 ====================

let searchResults = [];      // 当前搜索结果数组
let currentResultIndex = -1; // 当前选中的结果索引（用于上/下导航）
let debounceTimer = null;    // 搜索防抖计时器
let panelOpen = false;       // 面板是否打开

// ==================== 工具函数 ====================

/** 获取扩展设置 */
function getSettings() {
    extension_settings[extensionName] = extension_settings[extensionName] || {};
    if (Object.keys(extension_settings[extensionName]).length === 0) {
        Object.assign(extension_settings[extensionName], defaultSettings);
    }
    // 补齐缺失字段
    for (const key in defaultSettings) {
        if (extension_settings[extensionName][key] === undefined) {
            extension_settings[extensionName][key] = defaultSettings[key];
        }
    }
    return extension_settings[extensionName];
}

/** 转义 HTML 特殊字符，防止 XSS */
function escapeHtml(text) {
    if (!text) return "";
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
}

/** 转义正则表达式特殊字符 */
function escapeRegExp(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 去除 HTML 标签，返回纯文本 */
function stripHtml(html) {
    if (!html) return "";
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    return tmp.textContent || tmp.innerText || "";
}

/** 防抖函数 */
function debounce(fn, delay) {
    return function (...args) {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => fn.apply(this, args), delay);
    };
}

/** 获取消息的显示名称 */
function getMessageDisplayName(message) {
    if (!message) return "未知";
    if (message.is_system) return message.name || "系统";
    if (message.is_user) return message.name || getContext().name1 || "用户";
    return message.name || getContext().name2 || "角色";
}

/** 获取消息图标（按类型） */
function getMessageIcon(message) {
    if (!message) return "fa-comment";
    if (message.is_system) return "fa-circle-info";
    if (message.is_user) return "fa-user";
    return "fa-robot";
}

/** 获取消息类型标签 */
function getMessageTypeLabel(message) {
    if (!message) return "";
    if (message.is_system) return "系统";
    if (message.is_user) return "用户";
    return "角色";
}

/** 截取匹配周围的上下文文本 */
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

/**
 * 执行搜索
 * @param {string} query - 搜索关键词
 * @returns {Array} 搜索结果数组
 */
function performSearch(query) {
    const settings = getSettings();
    const context = getContext();
    const chat = context.chat;

    // 清空结果
    searchResults = [];
    currentResultIndex = -1;

    if (!query || !chat || chat.length === 0) {
        return [];
    }

    // 构建搜索正则表达式
    let regex;
    try {
        let pattern;
        let useUnicode = false;
        if (settings.useRegex) {
            pattern = query;
        } else if (settings.wholeWord) {
            pattern = escapeRegExp(query);
            // 使用 Unicode 属性转义匹配词边界（支持中英文）
            pattern = `(?:^|[^\\p{L}\\p{N}_])(${pattern})(?![\\p{L}\\p{N}_])`;
            useUnicode = true;
        } else {
            pattern = escapeRegExp(query);
        }

        let flags = settings.caseSensitive ? "g" : "gi";
        if (useUnicode) flags += "u";
        regex = new RegExp(pattern, flags);
    } catch (err) {
        return { error: "正则表达式无效: " + err.message };
    }

    // 遍历消息进行搜索
    for (let i = 0; i < chat.length; i++) {
        const message = chat[i];
        if (!message || !message.mes) continue;

        // 消息类型过滤
        if (settings.filter !== "all") {
            if (settings.filter === "user" && !message.is_user) continue;
            if (settings.filter === "character" && (message.is_user || message.is_system)) continue;
            if (settings.filter === "system" && !message.is_system) continue;
        }

        // 获取搜索文本（去除 HTML 标签）
        const searchText = stripHtml(message.mes);

        // 执行搜索
        regex.lastIndex = 0;
        let match;
        while ((match = regex.exec(searchText)) !== null) {
            // 防止零长度匹配导致死循环
            if (match.index === regex.lastIndex) {
                regex.lastIndex++;
            }

            const matchStart = match.index;
            // 对于全词匹配，使用第一个捕获组的位置
            let actualMatchText = match[0];
            let actualStart = matchStart;

            if (settings.wholeWord && !settings.useRegex && match[1]) {
                actualMatchText = match[1];
                actualStart = matchStart + match[0].indexOf(match[1]);
            }

            const actualEnd = actualStart + actualMatchText.length;
            const ctx = truncateContext(searchText, actualStart, actualEnd, settings.contextLength);

            searchResults.push({
                messageId: i,
                name: getMessageDisplayName(message),
                icon: getMessageIcon(message),
                typeLabel: getMessageTypeLabel(message),
                isUser: !!message.is_user,
                isSystem: !!message.is_system,
                sendDate: message.send_date || "",
                matchText: actualMatchText,
                contextBefore: ctx.before,
                contextMatch: ctx.match,
                contextAfter: ctx.after,
                hasBefore: ctx.hasBefore,
                hasAfter: ctx.hasAfter,
            });
        }

        // 如果启用搜索 swipes（替代回复）
        if (settings.searchSwipes && message.swipes && message.swipes.length > 1) {
            for (let s = 0; s < message.swipes.length; s++) {
                if (s === (message.swipe_id || 0)) continue; // 跳过当前 swipe（已搜索）
                const swipeText = stripHtml(message.swipes[s]);
                regex.lastIndex = 0;
                let swipeMatch;
                while ((swipeMatch = regex.exec(swipeText)) !== null) {
                    if (swipeMatch.index === regex.lastIndex) {
                        regex.lastIndex++;
                    }
                    const ctx = truncateContext(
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
                        sendDate: message.send_date || "",
                        matchText: swipeMatch[0],
                        contextBefore: ctx.before,
                        contextMatch: ctx.match,
                        contextAfter: ctx.after,
                        hasBefore: ctx.hasBefore,
                        hasAfter: ctx.hasAfter,
                    });
                }
            }
        }
    }

    return searchResults;
}

// ==================== 结果渲染 ====================

/** 渲染搜索结果列表 */
function renderResults(results) {
    const $results = $("#chat-search-results");
    const $stats = $("#chat-search-stats");
    const $prev = $("#chat-search-prev");
    const $next = $("#chat-search-next");

    // 处理错误
    if (results && results.error) {
        $results.html(`<div class="chat-search-error"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(results.error)}</div>`);
        $stats.text("搜索出错");
        $prev.prop("disabled", true);
        $next.prop("disabled", true);
        return;
    }

    const count = results.length;

    // 更新统计
    if (count === 0) {
        const query = $("#chat-search-input").val();
        if (query) {
            $results.html(`<div class="chat-search-empty"><i class="fa-solid fa-magnifying-glass"></i><p>未找到匹配 "<strong>${escapeHtml(query)}</strong>" 的结果</p></div>`);
            $stats.text("0 个结果");
        } else {
            $results.html(`<div class="chat-search-empty"><i class="fa-solid fa-keyboard"></i><p>输入关键词开始搜索当前聊天记录</p></div>`);
            $stats.text("输入关键词开始搜索");
        }
        $prev.prop("disabled", true);
        $next.prop("disabled", true);
        return;
    }

    $stats.text(`找到 ${count} 个结果`);
    $prev.prop("disabled", count < 2);
    $next.prop("disabled", count < 2);

    // 渲染结果列表
    const html = results
        .map((result, index) => {
            const prefix = result.hasBefore ? '<span class="chat-search-ellipsis">…</span>' : "";
            const suffix = result.hasAfter ? '<span class="chat-search-ellipsis">…</span>' : "";
            const swipeTag = result.swipeIndex !== undefined
                ? `<span class="chat-search-result-swipe">替代回复 #${result.swipeIndex + 1}</span>`
                : "";

            return `
                <div class="chat-search-result ${result.isUser ? "is-user" : result.isSystem ? "is-system" : "is-character"}"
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
        .join("");

    $results.html(html);

    // 默认选中第一个结果
    if (count > 0) {
        currentResultIndex = 0;
        updateActiveResult();
    }
}

/** 更新当前选中的结果样式 */
function updateActiveResult() {
    $(".chat-search-result").removeClass("active");
    if (currentResultIndex >= 0 && currentResultIndex < searchResults.length) {
        const $result = $(`.chat-search-result[data-index="${currentResultIndex}"]`);
        $result.addClass("active");
        // 确保选中项在可视区域内
        const resultEl = $result[0];
        if (resultEl) {
            const container = $("#chat-search-results")[0];
            const containerRect = container.getBoundingClientRect();
            const resultRect = resultEl.getBoundingClientRect();
            if (resultRect.top < containerRect.top || resultRect.bottom > containerRect.bottom) {
                resultEl.scrollIntoView({ block: "nearest" });
            }
        }
    }

    // 更新导航按钮状态
    const count = searchResults.length;
    $("#chat-search-prev").prop("disabled", count < 2 || currentResultIndex <= 0);
    $("#chat-search-next").prop("disabled", count < 2 || currentResultIndex >= count - 1);
}

// ==================== 消息跳转 ====================

/** 跳转到指定消息 */
function jumpToMessage(messageId) {
    const $mes = $(`.mes[mesid="${messageId}"]`);
    if ($mes.length === 0) {
        // 消息可能不在当前加载的范围内
        if (typeof toastr !== "undefined") {
            toastr.warning("该消息不在当前视图中，可能需要加载更多消息");
        }
        return;
    }

    // 平滑滚动到消息
    $mes[0].scrollIntoView({ behavior: "smooth", block: "center" });

    // 临时高亮目标消息
    $(".chat-search-jump-highlight").removeClass("chat-search-jump-highlight");
    $mes.addClass("chat-search-jump-highlight");
    setTimeout(() => {
        $mes.removeClass("chat-search-jump-highlight");
    }, 3000);
}

// ==================== 导航功能 ====================

/** 导航到上一个/下一个结果 */
function navigateResult(direction) {
    if (searchResults.length === 0) return;

    if (direction === "next") {
        currentResultIndex = Math.min(currentResultIndex + 1, searchResults.length - 1);
    } else {
        currentResultIndex = Math.max(currentResultIndex - 1, 0);
    }

    updateActiveResult();

    // 跳转到对应消息
    if (currentResultIndex >= 0 && currentResultIndex < searchResults.length) {
        jumpToMessage(searchResults[currentResultIndex].messageId);
    }
}

// ==================== 搜索执行 ====================

/** 执行搜索并渲染结果（带防抖） */
const doSearch = debounce(function () {
    const query = $("#chat-search-input").val().trim();
    const results = performSearch(query);
    renderResults(results);
}, 300);

/** 立即执行搜索（不带防抖） */
function doSearchImmediate() {
    clearTimeout(debounceTimer);
    const query = $("#chat-search-input").val().trim();
    const results = performSearch(query);
    renderResults(results);
}

/** 清空搜索 */
function clearSearch() {
    $("#chat-search-input").val("");
    searchResults = [];
    currentResultIndex = -1;
    renderResults([]);
}

// ==================== 面板控制 ====================

/** 打开搜索面板 */
function openSearchPanel() {
    $("#chat-search-overlay").removeClass("hidden");
    panelOpen = true;
    // 聚焦搜索框
    setTimeout(() => {
        $("#chat-search-input").focus();
    }, 100);
}

/** 关闭搜索面板 */
function closeSearchPanel() {
    $("#chat-search-overlay").addClass("hidden");
    panelOpen = false;
}

/** 切换面板显示状态 */
function toggleSearchPanel() {
    if (panelOpen) {
        closeSearchPanel();
    } else {
        openSearchPanel();
    }
}

// ==================== UI 创建 ====================

/** 创建搜索按钮 */
function createSearchButton() {
    const button = `
        <div id="chat-search-btn" class="chat-search-btn" title="搜索聊天记录 (Ctrl+Shift+F)">
            <i class="fa-solid fa-magnifying-glass"></i>
        </div>`;

    // 尝试添加到聊天顶部设置栏（兼容不同版本 SillyTavern 的 DOM 结构）
    const $header = $(
        "#chat-settings, " +
        "#top-settings .flex1, " +
        "#right-nav-panel .flex1, " +
        "#chat-settings-buttons, " +
        ".chat-header, " +
        "#options_button"
    ).first();
    if ($header.length) {
        $header.append(button);
    } else {
        // 回退：添加到 body 作为固定浮动按钮
        $("body").append(button);
        $("#chat-search-btn").addClass("chat-search-btn-floating");
    }
}

/** 创建搜索面板 */
function createSearchPanel() {
    const settings = getSettings();

    const panel = `
        <div id="chat-search-overlay" class="chat-search-overlay hidden">
            <div id="chat-search-panel" class="chat-search-panel">
                <!-- 头部 -->
                <div class="chat-search-panel-header">
                    <h3>
                        <i class="fa-solid fa-magnifying-glass"></i>
                        聊天记录搜索
                    </h3>
                    <button id="chat-search-close" class="chat-search-close" title="关闭 (Esc)">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>

                <!-- 搜索框 -->
                <div class="chat-search-input-group">
                    <i class="fa-solid fa-magnifying-glass chat-search-input-icon"></i>
                    <input type="text" id="chat-search-input" class="chat-search-input"
                           placeholder="输入搜索关键词..." autocomplete="off" spellcheck="false">
                </div>

                <!-- 选项栏 -->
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

                <!-- 统计和导航 -->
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

                <!-- 结果列表 -->
                <div id="chat-search-results" class="chat-search-results">
                    <div class="chat-search-empty">
                        <i class="fa-solid fa-keyboard"></i>
                        <p>输入关键词开始搜索当前聊天记录</p>
                    </div>
                </div>

                <!-- 底部提示 -->
                <div class="chat-search-footer">
                    <span><kbd>Enter</kbd> 跳转</span>
                    <span><kbd>Shift</kbd>+<kbd>Enter</kbd> 上一个</span>
                    <span><kbd>Esc</kbd> 关闭</span>
                    <span><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> 开关</span>
                </div>
            </div>
        </div>`;

    $("body").append(panel);

    // 恢复设置到 UI
    $("#chat-search-filter").val(settings.filter);
    $("#chat-search-case").prop("checked", settings.caseSensitive);
    $("#chat-search-regex").prop("checked", settings.useRegex);
    $("#chat-search-whole").prop("checked", settings.wholeWord);
    $("#chat-search-swipes").prop("checked", settings.searchSwipes);
}

// ==================== 事件绑定 ====================

/** 绑定所有事件 */
function bindEvents() {
    // 搜索按钮点击
    $(document).on("click", "#chat-search-btn", toggleSearchPanel);

    // 关闭按钮
    $(document).on("click", "#chat-search-close", closeSearchPanel);

    // 点击遮罩层关闭
    $(document).on("click", "#chat-search-overlay", function (e) {
        if (e.target === this) closeSearchPanel();
    });

    // 搜索输入
    $(document).on("input", "#chat-search-input", doSearch);

    // 搜索框键盘事件
    $(document).on("keydown", "#chat-search-input", function (e) {
        if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) {
                navigateResult("prev");
            } else {
                navigateResult("next");
            }
        } else if (e.key === "Escape") {
            e.preventDefault();
            closeSearchPanel();
        }
    });

    // 过滤器变化
    $(document).on("change", "#chat-search-filter", function () {
        getSettings().filter = $(this).val();
        saveSettingsDebounced();
        doSearchImmediate();
    });

    // 选项变化
    $(document).on("change", "#chat-search-case", function () {
        getSettings().caseSensitive = $(this).prop("checked");
        saveSettingsDebounced();
        doSearchImmediate();
    });

    $(document).on("change", "#chat-search-regex", function () {
        getSettings().useRegex = $(this).prop("checked");
        // 正则模式和全词匹配互斥
        if ($(this).prop("checked")) {
            $("#chat-search-whole").prop("checked", false);
            getSettings().wholeWord = false;
        }
        saveSettingsDebounced();
        doSearchImmediate();
    });

    $(document).on("change", "#chat-search-whole", function () {
        getSettings().wholeWord = $(this).prop("checked");
        // 全词匹配和正则模式互斥
        if ($(this).prop("checked")) {
            $("#chat-search-regex").prop("checked", false);
            getSettings().useRegex = false;
        }
        saveSettingsDebounced();
        doSearchImmediate();
    });

    $(document).on("change", "#chat-search-swipes", function () {
        getSettings().searchSwipes = $(this).prop("checked");
        saveSettingsDebounced();
        doSearchImmediate();
    });

    // 导航按钮
    $(document).on("click", "#chat-search-prev", () => navigateResult("prev"));
    $(document).on("click", "#chat-search-next", () => navigateResult("next"));

    // 搜索结果点击跳转
    $(document).on("click", ".chat-search-result", function () {
        const index = parseInt($(this).data("index"));
        const messageId = parseInt($(this).data("message-id"));
        currentResultIndex = index;
        updateActiveResult();
        jumpToMessage(messageId);
    });

    // 全局快捷键: Ctrl+Shift+F
    $(document).on("keydown", function (e) {
        if (e.ctrlKey && e.shiftKey && (e.key === "F" || e.key === "f")) {
            e.preventDefault();
            toggleSearchPanel();
        }
    });

    // 监听聊天切换事件，清除搜索
    if (eventSource && event_types) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            clearSearch();
        });
    }
}

// ==================== 斜杠命令注册 ====================

/** 注册斜杠命令 */
async function registerCommands() {
    try {
        const slashModule = await import("../../../slash-commands.js");
        if (slashModule.registerSlashCommand) {
            slashModule.registerSlashCommand(
                "chat-search",
                () => openSearchPanel(),
                ["cs", "searchchat"],
                "打开聊天记录搜索面板",
                true,
                true
            );
        }
    } catch (e) {
        console.warn("[ChatSearch] 斜杠命令注册失败（不影响核心功能）:", e);
    }
}

// ==================== 初始化 ====================

jQuery(() => {
    // 加载设置
    getSettings();

    // 创建 UI
    createSearchButton();
    createSearchPanel();

    // 绑定事件
    bindEvents();

    // 注册斜杠命令
    registerCommands();

    console.log("[ChatSearch] 聊天记录搜索扩展已加载。按 Ctrl+Shift+F 或点击放大镜按钮开始搜索。");
});

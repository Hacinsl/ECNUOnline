// ============================================================================
// login-guard.js —— 登录页灰幕守卫（content script）
//
// 只在 sso.ecnu.edu.cn/login 的文档上运行。
// 关键前提：TGC 有效时 /login 返回 3xx，浏览器根本不会为它创建文档，
//          所以这段代码天然只在「TGC 失效、真的把登录页渲染出来」时生效。
//
// 它做三件事：
//   1. document_start 就接管表单提交（捕获阶段），灰幕期间点「立即登录」、
//      在密码框里按回车，都会被取消 —— 避免手动登录和扩展刷新 TGC 互相打架；
//   2. 在「登录方式 tab + 账号密码表单」这块区域盖一层灰幕 + loading（三个登录方式
//      一起锁住，不能来回切），位置跟着它们走；
//   3. 接受后台推送的结果：
//        checking / reloading -> 继续盖着
//        failed               -> 撤幕，在表单下方提示原因，把页面还给用户
//
// 局限：content script 跑在隔离世界，改 HTMLFormElement.prototype 只影响自己，
//      所以页面 JS 直接调 form.submit() 的路径拦不住（要拦得注入 MAIN world）。
//      人类能触发的路径（点击、回车、ngSubmit）都会被下面的捕获监听挡住。
// ============================================================================

(() => {
    "use strict";

    const ext = globalThis.browser || globalThis.chrome;

    // 只在登录页本体上工作（允许结尾斜杠）
    if (!/^\/login\/?$/.test(location.pathname)) return;

    /* ------------------------------ 常量 ------------------------------ */

    const MASK_ID = "ecnu-tgc-guard-mask";
    const NOTICE_ID = "ecnu-tgc-guard-notice";
    const STYLE_ID = "ecnu-tgc-guard-style";

    // 实测结构：上方是登录方式 tab（账号密码 / 短信 / 通行密钥），下方是表单。
    //   表单：form#normalLoginForm（学工号 + 密码 + 「立即登录」），402x186
    //   tab： [role="tablist"]，402x48，紧贴表单上沿
    // 灰幕要盖的是「tab + 表单」的并集，所以两者都要量。
    const FORM_SELECTORS = ["#normalLoginForm", ".ant-tabs-tabpane-active", "#login-normal"];
    const TAB_SELECTORS = ['[role="tablist"]', "nz-tabs-nav"];

    const REVEAL_DELAY_MS = 180; // 短暂的成功/无事发生不应该闪一下灰幕
    const LOCK_TIMEOUT_MS = 15000; // 后台一直不回话就自己撤幕，别把页面锁死
    const NOTICE_TTL_MS = 8000;

    const CSS = `
#ecnu-tgc-guard-mask{position:fixed;z-index:2147483600;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;border-radius:6px;background:rgba(236,239,243,.82);-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);box-shadow:0 0 0 1px rgba(120,136,155,.16) inset;opacity:0;transition:opacity .16s ease;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#55606d;-webkit-user-select:none;user-select:none;cursor:progress}
#ecnu-tgc-guard-mask.ecnu-tgc-visible{opacity:1}
#ecnu-tgc-guard-mask .ecnu-tgc-spinner{width:20px;height:20px;border-radius:50%;border:2px solid rgba(110,128,148,.25);border-top-color:#5a6b7e;animation:ecnu-tgc-spin .8s linear infinite}
#ecnu-tgc-guard-mask .ecnu-tgc-text{font-size:13px}
#ecnu-tgc-guard-mask .ecnu-tgc-sub{font-size:11px;opacity:.62}
#ecnu-tgc-guard-mask.ecnu-tgc-nudge{animation:ecnu-tgc-nudge .28s ease}
@keyframes ecnu-tgc-spin{to{transform:rotate(360deg)}}
@keyframes ecnu-tgc-nudge{25%{transform:translateX(-3px)}75%{transform:translateX(3px)}}
#ecnu-tgc-guard-notice{position:fixed;z-index:2147483600;box-sizing:border-box;padding:8px 12px;border-radius:6px;background:#fff8e6;border:1px solid #f0d79a;color:#8a6410;font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.08);opacity:0;transition:opacity .16s ease;pointer-events:none}
#ecnu-tgc-guard-notice.ecnu-tgc-visible{opacity:1}
`;

    /* ------------------------------ 状态 ------------------------------ */

    let locked = true;
    let appliedRev = 0; // 只接受不旧于当前状态的消息，躲开 hello / 推送的先后竞争
    let mask = null;
    let notice = null;
    let tickTimer = 0;
    let revealTimer = 0;
    let timeoutTimer = 0;
    let noticeTimer = 0;

    /* ---------------------------- 样式与挂载 ---------------------------- */

    function appendToPage(el) {
        (document.body || document.documentElement).appendChild(el);
    }

    function ensureStyle() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement("style");
        style.id = STYLE_ID;
        style.textContent = CSS;
        (document.head || document.documentElement).appendChild(style);
    }

    /* ----------------------------- 定位 ----------------------------- */

    // 单个元素在视口里的位置；没渲染出来（display:none 时宽高为 0）返回 null
    function rectOf(sel) {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 40 && r.height > 40 ? r : null;
    }

    function firstRect(sels) {
        for (const sel of sels) {
            const r = rectOf(sel);
            if (r) return r;
        }
        return null;
    }

    // 返回 { box: 灰幕区域, form: 表单本身 }
    //   box  = tab 与表单的并集（锁住三个登录方式，不能来回切）
    //   form = 表单，只用来把失败提示贴在它下面
    function region() {
        const form = firstRect(FORM_SELECTORS);
        const tabs = firstRect(TAB_SELECTORS);

        if (!form) return tabs ? { box: tabs, form: null } : null;
        if (!tabs) return { box: form, form };

        const left = Math.min(form.left, tabs.left);
        const top = Math.min(form.top, tabs.top);
        const right = Math.max(form.right, tabs.right);
        const bottom = Math.max(form.bottom, tabs.bottom);

        return {
            box: { left, top, right, bottom, width: right - left, height: bottom - top },
            form,
        };
    }

    function tick() {
        const r = region();

        if (mask) {
            if (r) {
                const { box } = r;
                mask.style.visibility = "visible";
                mask.style.left = `${box.left - 8}px`;
                mask.style.top = `${box.top - 8}px`;
                mask.style.width = `${box.width + 16}px`;
                mask.style.height = `${box.height + 16}px`;
                // 不用再给内容加内边距偏移：flex 居中就是整个灰框的正中心
            } else {
                // 还没渲染出来（或整个登录卡片都不在），先藏着，别糊在页面中间
                mask.style.visibility = "hidden";
            }
        }

        const form = r?.form;
        if (notice) {
            if (form) {
                notice.style.left = `${form.left}px`;
                notice.style.top = `${form.bottom + 8}px`;
                notice.style.width = `${form.width}px`;
                notice.style.transform = "";
            } else {
                notice.style.left = "50%";
                notice.style.top = "18%";
                notice.style.width = "auto";
                notice.style.transform = "translateX(-50%)";
            }
            notice.style.visibility = "visible";
        }
    }

    function ensureTick() {
        if (tickTimer) return;
        tickTimer = setInterval(tick, 150);
        tick();
    }

    function maybeStopTick() {
        if (mask || notice || !tickTimer) return;
        clearInterval(tickTimer);
        tickTimer = 0;
    }

    /* ---------------------------- 灰幕本体 ---------------------------- */

    function ensureMask() {
        if (mask && mask.isConnected) return mask;

        const el = document.createElement("div");
        el.id = MASK_ID;
        el.setAttribute("role", "status");
        el.setAttribute("aria-live", "polite");

        const spinner = document.createElement("div");
        spinner.className = "ecnu-tgc-spinner";

        const text = document.createElement("div");
        text.className = "ecnu-tgc-text";
        text.textContent = "正在校验登录状态…";

        const sub = document.createElement("div");
        sub.className = "ecnu-tgc-sub";
        sub.textContent = "自动刷新中，请稍候";

        el.append(spinner, text, sub);
        appendToPage(el);
        mask = el;
        tick();

        clearTimeout(revealTimer);
        revealTimer = setTimeout(() => {
            revealTimer = 0;
            if (mask === el) el.classList.add("ecnu-tgc-visible");
        }, REVEAL_DELAY_MS);

        return el;
    }

    function setMaskText(text) {
        const t = mask?.querySelector(".ecnu-tgc-text");
        if (t) t.textContent = text || "正在校验登录状态…";
    }

    // 用户还想点登录时抖一下，比静默无反应友好
    function nudge() {
        if (!mask || !mask.classList.contains("ecnu-tgc-visible")) return;
        mask.classList.remove("ecnu-tgc-nudge");
        void mask.offsetWidth; // 强制重排，动画才能重播
        mask.classList.add("ecnu-tgc-nudge");
    }

    /* ---------------------------- 提示条 ---------------------------- */

    function showNotice(text) {
        clearTimeout(noticeTimer);

        const el = document.createElement("div");
        el.id = NOTICE_ID;
        el.textContent = text;
        appendToPage(el);

        if (notice) notice.remove();
        notice = el;

        ensureTick();
        requestAnimationFrame(() => el.classList.add("ecnu-tgc-visible"));

        noticeTimer = setTimeout(() => {
            noticeTimer = 0;
            const cur = notice;
            notice = null;
            if (cur) {
                cur.classList.remove("ecnu-tgc-visible");
                setTimeout(() => cur.remove(), 200);
            }
            maybeStopTick();
        }, NOTICE_TTL_MS);
    }

    /* ---------------------------- 锁定 / 解锁 ---------------------------- */

    function armTimeout() {
        clearTimeout(timeoutTimer);
        timeoutTimer = setTimeout(() => {
            timeoutTimer = 0;
            if (!locked) return;
            // 后台失联（扩展更新、SW 崩溃等）：宁可放开页面，也不能把人锁在登录页
            unlock("未能确认登录状态，请手动登录");
        }, LOCK_TIMEOUT_MS);
    }

    function lock(text) {
        locked = true;
        ensureStyle();
        ensureMask();
        setMaskText(text);
        ensureTick();
        armTimeout();
    }

    function unlock(reason) {
        locked = false;
        clearTimeout(timeoutTimer);
        timeoutTimer = 0;

        if (mask) {
            const dying = mask;
            mask = null;
            clearTimeout(revealTimer);
            revealTimer = 0;
            dying.classList.remove("ecnu-tgc-visible");
            setTimeout(() => dying.remove(), 200);
        }

        if (reason) showNotice(reason);
        maybeStopTick();
    }

    /* --------------------------- 拦表单提交 --------------------------- */

    // 捕获阶段挂在 document 上：比表单自己的监听、Angular 的 ngSubmit 都早，
    // preventDefault 掉默认提交动作，stopImmediatePropagation 连页面回调一起按住。
    document.addEventListener(
        "submit",
        (e) => {
            if (!locked) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            nudge();
        },
        true,
    );

    /* ----------------------------- 与后台通信 ----------------------------- */

    function applyState(st) {
        if (!st || typeof st.rev !== "number") return;
        if (st.rev < appliedRev) return; // 旧消息，丢掉
        appliedRev = st.rev;

        switch (st.state) {
            case "checking":
                lock(st.message || "正在获取登录凭据…");
                break;
            case "reloading":
                lock(st.message || "登录凭据已更新，正在刷新页面…");
                break;
            case "failed":
                unlock(st.message || "自动刷新登录凭据失败，请手动登录");
                break;
            default:
                // none：后台没有这个标签页的记录（扩展刚重启等），直接放开
                unlock("");
                break;
        }
    }

    ext.runtime.onMessage.addListener((msg) => {
        if (msg?.type === "guard") applyState(msg);
    });

    function requestGuardState() {
        let p;
        try {
            p = ext.runtime.sendMessage({ type: "guard-hello" });
        } catch {
            applyState({ state: "none", rev: 0 });
            return;
        }
        if (p && typeof p.then === "function") {
            p.then(applyState, () => applyState({ state: "none", rev: 0 }));
        }
        // 回调风格的旧实现不处理，交给 LOCK_TIMEOUT_MS 兜底
    }

    /* ------------------------------ 启动 ------------------------------ */

    lock("正在校验登录状态…");
    requestGuardState();
})();

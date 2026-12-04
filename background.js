// ============================================================================
// ECNU SSO TGC Keeper —— 教学 Demo
//
// 唯一职责：让 sso.ecnu.edu.cn 的 SOURCEID_TGC 始终可用。
// 流程：读 cookie -> 连同当前值调 /tgcWithCheck -> 服务端校验/重签 -> 值变了就写回
//
// 注意：Firefox 提供 Promise 风格的 browser.*，Chromium 只提供 chrome.*，
//       在这个范围内两者的方法名和参数完全一致，所以下面统一用 ext。
// ============================================================================

const ext = globalThis.browser || globalThis.chrome;

const SSO_ORIGIN = "https://sso.ecnu.edu.cn";
const SSO_URL = `${SSO_ORIGIN}/`;
const COOKIE_NAME = "SOURCEID_TGC";
const COOKIE_DOMAIN = "sso.ecnu.edu.cn";
const LOGIN_URL_PATTERN = `${SSO_ORIGIN}/login*`;

const ALARM_NAME = "tgc-refresh";
const ALARM_PERIOD_MIN = 60; // 定时保活，正式版可以按 TGC 实际寿命调整
const MIN_INTERVAL_MS = 3 * 1000; // 两次接口调用的最小间隔，多来的请求排队等待而非丢弃

const RETRY_MAX = 2; // 请求失败后最多重试次数（总尝试次数 = 1 + RETRY_MAX）
const RETRY_BASE_DELAY_MS = 500; // 重试退避基数，实际间隔为基数 * 2^(n-1)

const REGISTER_TIMEOUT_MS = 30000
const LOGIN_TIMEOUT_MS = 5000

const DEFAULTS = {
    serverBase: "https://ecnusso.hacinsl.top",
    uuid: "",
};

/* ---------------------------- 设置与状态 ---------------------------- */

async function getSettings() {
    const s = await ext.storage.local.get(DEFAULTS);
    return {
        serverBase: String(s.serverBase || "").replace(/\/+$/, ""),
        uuid: String(s.uuid || "").trim(),
    };
}

// 向会话存储写入状态，用于UI显示。传入的敏感信息需要脱敏。
async function report(status) {
    const entry = { ...status, at: Date.now() };
    await ext.storage.session.set({ lastStatus: entry });
    return entry;
}

// 截断显示
function tail(tgc) {
    return tgc ? `…${tgc.slice(-6)}` : "";
}

// 取响应头字段（名字大小写不敏感，存在则返回其值）
function headerValue(headers, name) {
    const hit = (headers || []).find((h) => h.name.toLowerCase() === name);
    return hit?.value || "";
}

/* ---------------------------- Cookie 读写 ---------------------------- */

async function readTgc() {
    return (await ext.cookies.get({ url: SSO_URL, name: COOKIE_NAME })) || null;
}

// 写 TGC，复用原本cookie的过期时间等信息。
async function writeTgc(value, prev) {
    const details = {
        url: SSO_URL, // 用 url 指定域与安全上下文
        name: COOKIE_NAME,
        value,
        path: prev?.path || "/",
        secure: true,
        httpOnly: prev ? prev.httpOnly : true,
        sameSite: prev?.sameSite || "lax",
    };
    if (prev?.expirationDate) details.expirationDate = prev.expirationDate;
    if (prev?.storeId) details.storeId = prev.storeId;

    const written = await ext.cookies.set(details);
    if (!written) throw new Error("failed to set cookie");
    return written;
}

/* ------------------------- 核心：确保 TGC 有效 ------------------------- */

let inflight = null;
let lastCallAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 获取 TGC 的对外入口，处理并发与冷却
async function ensureTgc(source, opts = {}) {
    if (inflight) return inflight;

    inflight = (async () => {
        if (!opts.force) {
            const wait = lastCallAt + MIN_INTERVAL_MS - Date.now();
            if (wait > 0) await sleep(wait);
        }
        return refreshTgcOnce(source);
    })();

    try {
        return await inflight;
    } finally {
        inflight = null;
    }
}

// 标记不可恢复的错误
function fatal(message) {
    const err = new Error(message);
    err.fatal = true;
    return err;
}

// 带重试逻辑的网络请求
async function requestTgcWithRetry(url) {
    let lastErr = null;

    for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
        if (attempt > 0) await sleep(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));

        try {
            const resp = await fetch(url, {
                credentials: "omit",
                cache: "no-store",
                signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
            });

            // 限流与服务端错误属于暂时性故障，需要重试
            if (resp.status === 429 || resp.status >= 500) throw new Error(`HTTP ${resp.status}`);

            // 4xx 试请求出错，不可恢复
            if (!resp.ok) throw fatal(`HTTP ${resp.status}`);

            const body = await resp.json(); // 解析失败按暂时性故障处理
            if (!body?.ok) throw fatal(typeof body?.msg === "string" ? body.msg : "接口返回错误");

            const tgc = body?.msg?.tgc;
            if (!tgc) throw new Error("响应未返回 TGC");

            return { tgc, attempts: attempt + 1 };
        } catch (err) {
            lastErr = err;
            lastErr.attempts = attempt + 1;
            if (err.fatal) break; // 对于不可恢复的错误不再重试
        }
    }

    throw lastErr;
}

// 调用 requestTgcWithRetry 完成 TGC 的获取与写入
async function refreshTgcOnce(source) {
    const { serverBase, uuid } = await getSettings();

    if (!uuid) {
        return report({ ok: false, changed: false, reason: "no-uuid", message: "UUID 未填写", source });
    }
    if (!serverBase) {
        return report({ ok: false, changed: false, reason: "no-server", message: "API Base 未填写", source });
    }

    const url = new URL("/tgcWithCheck", serverBase);
    url.searchParams.set("uuid", uuid);

    let prev = null;
    try {
        prev = await readTgc();
        if (prev?.value) url.searchParams.set("tgc", prev.value);
    } catch (err) {
        return report({ ok: false, changed: false, reason: "cookie-error", message: `读取 cookie 失败：${err.message}`, source });
    }

    lastCallAt = Date.now();

    let tgc;
    let attempts = 1;
    try {
        ({ tgc, attempts } = await requestTgcWithRetry(url.toString()));
    } catch (err) {
        return report({
            ok: false, changed: false, reason: "api-error",
            message: `API 返回失败：${err.message}`,
            source, attempts: err.attempts || 1,
        });
    }

    const changed = prev?.value !== tgc;
    if (changed) {
        try {
            await writeTgc(tgc, prev);
        } catch (err) {
            return report({
                ok: false, changed: false, reason: "write-error",
                message: `写入 cookie 失败：${err.message}`, source, tgcTail: tail(tgc),
            });
        }
    }

    return report({
        ok: true,
        changed,
        source,
        attempts,
        message: changed
            ? `${prev ? "已更新 TGC" : "已写入 TGC"}${attempts > 1 ? `（重试 ${attempts - 1} 次后成功）` : ""}`
            : "TGC 有效",
        tgcTail: tail(tgc),
    });
}

/* ------------------------------ 注册 ------------------------------ */

// 注册 Passkey 的对外接口
async function callRegister(payload) {
    const { serverBase } = await getSettings();
    if (!serverBase) throw new Error("API Base 未填写");

    const resp = await fetch(new URL("/register", serverBase).toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
    });

    const body = await resp.json().catch(() => null);
    if (!body) throw new Error(`HTTP ${resp.status}，响应不是 JSON`);
    if (!resp.ok || !body.ok) {
        throw new Error(typeof body.msg === "string" ? body.msg : `HTTP ${resp.status}`);
    }

    const uuid = body.msg?.uuid;
    if (!uuid) throw new Error("响应里没有 uuid");

    const pk = body.msg?.passkey || {};
    const info = {
        uuid,
        username: pk.Username || "",
        deviceName: pk.DeviceName || "",
        signCount: pk.SignCount ?? null,
    };

    // 把服务端返回的 Passkey 加入响应
    if (payload.type === "account" && Object.keys(pk).length) {
        info.passkeyJson = JSON.stringify(pk, null, 2);
    }

    return info;
}

/* ------------------------- 登录页灰幕守卫 ------------------------- */

// 向页面脚本推送当前状态，页面脚本主动获取的初始状态不由本部分负责
const guardStates = new Map(); // tabId -> { rev, state, message, at }
const guardBusy = new Set(); // 标签页锁，tabid在集合中表示当前标签页已触发后台逻辑
const GUARD_STATE_TTL_MS = 60 * 1000;
let guardRev = 0;

function setGuardState(tabId, state, message) {
    const now = Date.now();

    for (const [id, st] of guardStates) {
        if (now - st.at > GUARD_STATE_TTL_MS) guardStates.delete(id);
    }

    // rev 单调自增，页面脚本据此丢弃旧消息
    const next = { rev: ++guardRev, state, message: message || "", at: now };
    guardStates.set(tabId, next);

    // 本函数由监听浏览器的请求头事件直接触发，此时页面上可能还没有加载脚本
    try {
        const p = ext.tabs.sendMessage(tabId, { type: "guard", ...next });
        if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
        /* 没有接收方 */
    }

    return next;
}

/* ---------------------------- 触发时机 ---------------------------- */

async function ensureAlarm() {
    const existing = await ext.alarms.get(ALARM_NAME);
    if (!existing) {
        await ext.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: ALARM_PERIOD_MIN });
    }
}

// 附加组件安装后刷新
ext.runtime.onInstalled.addListener(() => {
    ensureAlarm();
    ensureTgc("installed");
});

// 附加组件启动时刷新
ext.runtime.onStartup.addListener(() => {
    ensureAlarm();
    ensureTgc("startup");
});

// 计时器到期时刷新
ext.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) ensureTgc("alarm");
});

// TGC cookie 被移除时刷新
ext.cookies.onChanged.addListener((info) => {
    const c = info.cookie;
    if (c.name !== COOKIE_NAME) return;
    if (c.domain !== COOKIE_DOMAIN && c.domain !== `.${COOKIE_DOMAIN}`) return;
    if (!info.removed) return; // 我们自己的 cookies.set 也会触发事件，忽略
    ensureTgc("cookie-removed");
});

// 登录页实际授权失败时刷新
// 判定授权失败后先给登录部分盖灰幕，再刷新 TGC：成功后刷新页面，若失败则删除灰幕并把原因交给页面提示。
ext.webRequest.onHeadersReceived.addListener(
    async (details) => {
        if (details.tabId < 0) return;

        const { statusCode } = details;

        // 返回 200 就算失效
        let invalid = statusCode === 200;

        if (!invalid && statusCode >= 300 && statusCode < 400) {
            const loc = headerValue(details.responseHeaders, "location");
            try {
                const target = new URL(loc, `${SSO_ORIGIN}/`);
                // 3xx 但跳回 /login 也算失效
                invalid = target.origin === SSO_ORIGIN && target.pathname.startsWith("/login");
            } catch {
                // 未知原因失败
                invalid = false;
            }
        }

        if (!invalid) return;

        // 标签页锁，防止同一页面多个请求反复触发处理逻辑
        if (guardBusy.has(details.tabId)) return;
        guardBusy.add(details.tabId);

        try {
            // 锁登录页，页面脚本渲染灰幕并拦掉手动登录，
            setGuardState(details.tabId, "checking", "正在获取登录凭据…");

            const res = await ensureTgc("login-page");

            if (res.ok && res.changed) {
                // 获得新 TGC；刷新页面
                setGuardState(details.tabId, "reloading", "登录凭据已更新，正在刷新页面…");
                try {
                    // 用请求 URL 重载，service 参数原样保留
                    await ext.tabs.update(details.tabId, { url: details.url });
                } catch {
                    /* 标签页可能已经关了 */
                }
                return;
            }

            // 刷新 TGC 失败，删除灰幕并提示用户手动登录
            const reason = res.ok ? "接口返回失效凭据" : res.message || res.reason || "刷新失败";
            setGuardState(details.tabId, "failed", `自动刷新登录凭据失败：${reason}，请手动登录`);
        } finally {
            guardBusy.delete(details.tabId);
        }
    },
    { urls: [LOGIN_URL_PATTERN], types: ["main_frame"] },
);

// 标签页关闭时删除对应的映射，避免 tabId 复用导致的状态混乱
ext.tabs.onRemoved.addListener((tabId) => {
    guardStates.delete(tabId);
    guardBusy.delete(tabId);
});

/* ---------------------------- 与 UI 通信 ---------------------------- */

ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
        // 登录页脚本初始化后，从此处获取当前的状态。
        // 返回值里带 rev，脚本据此丢弃后到的旧消息。
        if (msg?.type === "guard-hello") {
            const tabId = _sender?.tab?.id;
            const st = tabId !== undefined ? guardStates.get(tabId) : null;

            // 判断当前标签页是否有可以复用的旧状态，如果有就返回已有状态
            if (st && Date.now() - st.at <= GUARD_STATE_TTL_MS) {
                sendResponse({ ok: true, ...st });
            } else {
                if (tabId !== undefined) guardStates.delete(tabId);
                sendResponse({ ok: true, state: "none", rev: 0, message: "" });
            }
            return;
        }

        // 返回悬浮窗状态
        if (msg?.type === "state") {
            const settings = await getSettings();
            const cookie = await readTgc().catch(() => null);
            const st = await ext.storage.session.get({ lastStatus: null });
            sendResponse({
                settings: { serverBase: settings.serverBase, uuidSet: !!settings.uuid },
                cookie: cookie
                    ? {
                            present: true,
                            valueTail: tail(cookie.value),
                        }
                    : { present: false },
                lastStatus: st.lastStatus,
                pending: !!inflight,
            });
            return;
        }

        // 手动触发刷新
        if (msg?.type === "refresh") {
            sendResponse(await ensureTgc("manual", { force: true }));
            return;
        }

        // 触发注册
        if (msg?.type === "register") {
            try {
                let info;
                if (msg.mode === "account") {
                    const username = String(msg.username || "").trim();
                    const password = String(msg.password || "");
                    if (!username || !password) throw new Error("用户名和密码不能为空");
                    info = await callRegister({ type: "account", account: { username, password } });
                } else if (msg.mode === "passkey") {
                    let passkey;
                    try {
                        passkey = JSON.parse(String(msg.passkeyJson || ""));
                    } catch {
                        throw new Error("Passkey JSON 解析失败");
                    }
                    if (!passkey?.Username) throw new Error("Passkey JSON 里缺少 Username 字段");
                    info = await callRegister({ type: "passkey", passkey });
                } else {
                    throw new Error("未知的注册方式");
                }

                // 存储 UUID
                await ext.storage.local.set({ uuid: info.uuid });
                sendResponse({ ok: true, ...info });
            } catch (err) {
                sendResponse({ ok: false, message: err.message });
            }
            return;
        }

        sendResponse({ ok: false, message: "unknown message" });
    })();

    return true; // 表示异步 sendResponse
});

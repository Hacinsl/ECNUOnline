const ext = globalThis.browser || globalThis.chrome;

const $ = (id) => document.getElementById(id);

// 设置页面某处的状态
function setStatus(elId, text, cls) {
    const el = $(elId);
    el.textContent = text;
    el.className = cls || "";
}

function normalizeBase(raw) {
    const u = new URL(raw.trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error("只支持 http / https");
    return u.origin;
}

// 把用户填写的 API Base 地址转换成 match pattern，用于申请权限。
function originPattern(base) {
    const u = new URL(base);
    return `${u.protocol}//${u.hostname}/*`;
}

// Firefox 要求 permissions.request() 在用户输入事件的同步调用栈里执行：中途只要
// await 过任何东西（例如先 await permissions.contains），用户激活状态就丢了，会抛
// "permissions.request may only be called from a user input handler"。
// 所以这里不预先查询 contains —— 对已授予的权限 request 会直接 resolve(true)、不弹窗。
// 同时本函数不能是 async：保持同步返回 Promise，才能让调用点在 await 之前就发起请求。

// Firefox 要求 permissions.request() 在用户输入事件的同步调用栈里执行，因此本函数的调用不能发生在异步过程中。
function ensureHostPermission(base) {
    return ext.permissions.request({ origins: [originPattern(base)] });
}

async function load() {
    const s = await ext.storage.local.get({ serverBase: "https://ecnusso.hacinsl.top", uuid: "" });
    $("server").value = s.serverBase;
    $("uuid").value = s.uuid;
}

$("save-server").addEventListener("click", async () => {
    let base;
    try {
        base = normalizeBase($("server").value);
    } catch (err) {
        setStatus("status-server", `接口地址不合法：${err.message}`, "bad");
        return;
    }

    let granted;
    try {
        granted = await ensureHostPermission(base);
    } catch (err) {
        setStatus("status-server", `申请站点权限失败：${err.message}`, "bad");
        return;
    }
    if (!granted) {
        setStatus("status-server", "未授予该站点的访问权限，扩展无法调用接口", "bad");
        return;
    }

    await ext.storage.local.set({ serverBase: base });
    setStatus("status-server", "已保存。", "ok");
});

$("save-uuid").addEventListener("click", async () => {
    const uuid = $("uuid").value.trim();
    if (!/^[0-9a-fA-F-]{36}$/.test(uuid)) {
        setStatus("status-uuid", "UUID 格式不正确", "bad");
        return;
    }

    await ext.storage.local.set({ uuid });
    setStatus("status-uuid", "已保存。点击「测试」验证。", "ok");
});

$("test").addEventListener("click", async () => {
    setStatus("status-uuid", "调用中…", "warn");
    const res = await ext.runtime.sendMessage({ type: "refresh" });
    setStatus(
        "status-uuid",
        `${res.ok ? "✓" : "✗"} ${res.message}${res.tgcTail ? `（${res.tgcTail}）` : ""}`,
        res.ok ? "ok" : "bad"
    );
    await load();
});

/* ------------------- Passkey 一次性回显弹窗 ------------------- */

// 账号密码注册成功后，为服务端新生成的完整 Passkey 进行一次回显
function showPasskeyModal(jsonText) {
    const box = $("passkey-json");
    box.value = jsonText;
    $("passkey-copy-status").textContent = "";
    $("passkey-modal").hidden = false;
    box.scrollTop = 0;
    box.focus();
    box.select();
}

function hidePasskeyModal() {
    $("passkey-modal").hidden = true;
    $("passkey-json").value = "";
    $("passkey-copy-status").textContent = "";
}

async function copyPasskeyJson() {
    const box = $("passkey-json");
    const text = box.value;
    if (!text) throw new Error("没有可复制的内容");

    try {
        await navigator.clipboard.writeText(text);
    } catch {
        // 剪贴板 API 不可用时，退回到选中 + execCommand
        box.focus();
        box.select();
        if (!document.execCommand("copy")) throw new Error("复制失败，请手动选中复制");
    }

    $("passkey-copy-status").textContent = "✓ 已复制到剪贴板";
}

$("passkey-copy").addEventListener("click", () => {
    copyPasskeyJson().catch((err) => {
        $("passkey-copy-status").textContent = `✗ ${err.message}`;
    });
});

$("passkey-close").addEventListener("click", hidePasskeyModal);

/* ------------------------------- 注册 ------------------------------- */

// 注册请求放在本页面发起，与登录逻辑分开：登录流程较短且有重试机制，注册是一次性操作

const REGISTER_TIMEOUT_MS = 60000;

const isAbortError = (err) => err?.name === "TimeoutError" || err?.name === "AbortError";

// 请求 POST /register，成功返回 { uuid, username, deviceName, signCount, passkeyJson }
async function callRegister(base, payload) {
    let resp;
    try {
        resp = await fetch(new URL("/register", base).toString(), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            credentials: "omit",
            cache: "no-store",
            signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
        });
    } catch (err) {
        if (isAbortError(err)) throw new Error(`请求超时（${REGISTER_TIMEOUT_MS / 1000} 秒）`);
        throw new Error(`网络请求失败：${err.message}`);
    }

    let text;
    try {
        text = await resp.text();
    } catch (err) {
        if (isAbortError(err)) throw new Error(`读取响应超时（${REGISTER_TIMEOUT_MS / 1000} 秒）`);
        throw new Error(`读取响应失败：${err.message}`);
    }

    let body = null;
    try {
        body = JSON.parse(text);
    } catch {
        /* 下面统一报错 */
    }
    if (!body || typeof body !== "object") throw new Error(`HTTP ${resp.status}，响应不是 JSON`);

    if (!resp.ok || !body.ok) {
        throw new Error(typeof body.msg === "string" ? body.msg : `HTTP ${resp.status}`);
    }

    const uuid = body.msg?.uuid;
    if (!uuid) throw new Error("响应里没有 uuid");

    const pk = body.msg?.passkey || {};
    return {
        uuid,
        username: pk.Username || "",
        deviceName: pk.DeviceName || "",
        signCount: pk.SignCount ?? null,
        // 账号密码注册：把服务端新生成的 Passkey 完整回显一次，供用户保存
        passkeyJson: payload.type === "account" && Object.keys(pk).length ? JSON.stringify(pk, null, 2) : "",
    };
}

function currentMode() {
    return document.querySelector('input[name="regmode"]:checked').value;
}

function syncMode() {
    const mode = currentMode();
    $("mode-account").hidden = mode !== "account";
    $("mode-passkey").hidden = mode !== "passkey";
    setStatus("regStatus", "");
}

document.querySelectorAll('input[name="regmode"]').forEach((el) => {
    el.addEventListener("change", syncMode);
});

$("register").addEventListener("click", async () => {
    let base;
    try {
        base = normalizeBase($("server").value);
    } catch (err) {
        setStatus("regStatus", `接口地址不合法：${err.message}`, "bad");
        return;
    }

    // 权限申请不能在异步过程中调用
    if (!(await ensureHostPermission(base))) {
        setStatus("regStatus", "未授予该站点的访问权限，无法注册", "bad");
        return;
    }

    const mode = currentMode();
    let username = "";
    let payload;

    if (mode === "account") {
        username = $("reg-user").value.trim();
        const password = $("reg-pass").value;
        if (!username || !password) {
            setStatus("regStatus", "请填写账号和密码", "bad");
            return;
        }
        payload = { type: "account", account: { username, password } };
    } else {
        const raw = $("reg-passkey").value.trim();
        if (!raw) {
            setStatus("regStatus", "请粘贴 Passkey JSON", "bad");
            return;
        }
        let passkey;
        try {
            passkey = JSON.parse(raw);
        } catch {
            setStatus("regStatus", "Passkey JSON 解析失败", "bad");
            return;
        }
        if (!passkey?.Username) {
            setStatus("regStatus", "Passkey JSON 里缺少 Username 字段", "bad");
            return;
        }
        payload = { type: "passkey", passkey };
    }

    setStatus("regStatus", "注册中，可能需要几十秒，请勿关闭本页…", "warn");

    let info;
    try {
        info = await callRegister(base, payload);
    } catch (err) {
        // 无论成败都立刻清掉页面上的密码
        $("reg-pass").value = "";
        setStatus("regStatus", `✗ ${err.message}`, "bad");
        return;
    }

    $("reg-pass").value = "";
    await ext.storage.local.set({ uuid: info.uuid });

    // 将 UUID 填入对应输入框
    $("uuid").value = info.uuid;
    // 清除 UUID 的旧状态
    setStatus("status-uuid", "");

    setStatus(
        "regStatus",
        `✓ 注册成功：${info.username || "未知用户"}，UUID ${info.uuid}`,
        "ok"
    );

    if (mode === "account" && info.passkeyJson) {
        showPasskeyModal(info.passkeyJson);
    }
});

load();

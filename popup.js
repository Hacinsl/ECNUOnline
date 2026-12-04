const ext = globalThis.browser || globalThis.chrome;

const $ = (id) => document.getElementById(id);

function fmtDate(sec) {
    if (!sec) return "会话级";
    return new Date(sec * 1000).toLocaleString();
}

async function render() {
    const state = await ext.runtime.sendMessage({ type: "state" });

    $("server").textContent = state.settings.serverBase || "未设置";
    $("uuid").textContent = state.settings.uuidSet ? "已配置" : "未配置";

    const c = state.cookie;
    $("tgc").textContent = c.present ? c.valueTail : "不存在";
    $("tgc").className = "v " + (c.present ? "ok" : "bad");

    const st = state.lastStatus;
    const msg = $("msg");
    if (!st) {
        msg.textContent = "尚无记录";
        msg.className = "warn";
    } else {
        const time = new Date(st.at).toLocaleTimeString();
        msg.textContent = `[${time}] ${st.ok ? "✓" : "✗"} ${st.message}（来源：${st.source || "-"}）`;
        msg.className = st.ok ? "ok" : "bad";
    }
}

$("refresh").addEventListener("click", async () => {
    $("msg").textContent = "请求中…";
    $("msg").className = "warn";
    await ext.runtime.sendMessage({ type: "refresh" });
    await render();
});

$("settings").addEventListener("click", () => {
    ext.runtime.openOptionsPage();
});

render();

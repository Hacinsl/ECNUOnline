# ECNU Online

保持 ECNU 统一身份认证（`sso.ecnu.edu.cn`）登录态常在线：自动刷新凭据并写回浏览器，减少反复登录。
支持 Chrome / Edge / Firefox。

## 功能

- 自动刷新：在浏览器启动、拓展安装、时钟到期以及凭据被删除时自动刷新。
- 多设备复用：在 API 服务端缓存凭据，支持多设备跨会话复用。
- 密钥注册：支持提供账密后由服务端自动注册 Passkey 并回显。

## 安装

- Firefox：https://addons.mozilla.org/zh-CN/firefox/addon/ecnu-online/
- Edge：https://microsoftedge.microsoft.com/addons/detail/ecnu-online/llmcaadelkiomheiiljcphnclmgngflj
- Chrome：暂无 Chrome Web Store 上架计划。除非有谁赞助开发者注册费。

## API Base

服务端软件参见 [ssoServer](https://github.com/Hacinsl/ssoServer)。

可部署在本地或云端，也可使用项目作者维护的公有服务`https://ecnusso.hacinsl.top`。

**请注意**：除了基于名誉的基本承诺外，维护者不对本服务用户的账号安全性作任何额外保证。

## 隐私

- UUID 保存在浏览器存储中，安全性由用户自行负责。

## 自实现服务端

不推荐这么做。但如果你有兴趣的话……

```
GET  {base}/tgcWithCheck?uuid=<uuid>&tgc=<可选，传入当前 TGC>
     → 200 {"ok":true,"msg":{"tgc":"..."}}
POST {base}/register
     {"type":"account","account":{"username":"...","password":"..."}}
     {"type":"passkey","passkey":{...}}
     → 200 {"ok":true,"msg":{"uuid":"...","passkey":{...}}}
```

- 失败返回 `{"ok":false,"msg":"错误描述"}`；扩展侧视 429 外的 4xx 为不可恢复。
- `/register` 按 `Passkey.Username` 做 Upsert，同一账号重复注册会轮换原 Passkey、旧 UUID 随之失效。
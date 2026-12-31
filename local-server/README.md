# ClassSite 本地服务端（local-server）

同一台设备（班级电脑 / 测试电脑）上的低延迟本地 API 端口。网页与大屏随机点名通过本机回环
（`127.0.0.1`）把朗读文字交给 ClassSiteHub 插件，不再绕云端；也可经本机 SSE 把云端远程指令即时推给本机页面。

- 零依赖：只需要 Node.js 18 或更高版本（`node -v` 可确认），无需 `npm install`。
- 默认端口 **47660**，只监听 `127.0.0.1`（不监听局域网与公网，不占防火墙）。
- 默认向插件本地接口 `47653 → 47654 → 47655` 依次探测并转发 `/speak`（与插件侧约定一致）。

## 一、启动

Windows 班级电脑：

1. 双击 `local-server\start.cmd`（窗口保持打开即服务运行中）。
2. 看到 `[local-server] ready http://127.0.0.1:47660 (v1.0.0)` 即启动成功。
3. 开机自启（二选一）：
   - 按 `Win + R` 输入 `shell:startup` 回车，把 `start.cmd` 的快捷方式放进该文件夹；
   - 或「任务计划程序」新建任务：触发器「登录时」，操作「启动程序」→ `node.exe`，参数填 `"<仓库路径>\local-server\server.mjs"`，起始于填仓库目录。

命令行（任意系统）：

```bash
node local-server/server.mjs                  # 默认 127.0.0.1:47660
node local-server/server.mjs --port 47661     # 端口被占用时换一个
```

启动后浏览器打开 <http://127.0.0.1:47660/> 是本机状态页：可看插件连接状态、点「朗读测试」「推送测试」、看事件流。

## 二、网页侧怎么用

1. 插件设置页开启「本地朗读服务」（默认端口 47653，被占用自动换 47654 / 47655）。
2. 启动本服务端。
3. 大屏 → 随机点名 → 设置区「朗读」行点击 **点名朗读（本机插件）**；状态显示「已连接本地服务」即就绪。
4. 点名时：盲盒 / 宝箱隐藏姓名先读学号段（如「三十一到四十段」），揭晓姓名时读姓名；结果页读一次「本轮抽中：……」。

开关存在本机浏览器（`localStorage` 键 `cls_big_voice`），默认关闭；关闭时页面不发起任何本机请求。
本地服务或插件未就绪时静默跳过，不影响点名动画。

## 三、接口

| 方法 | 路径 | 用途 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 服务与插件状态 | 返回 `service/version/port/plugin/speak/events/bridge`；`Cache-Control: no-store` |
| POST | `/speak` | 转发朗读 | 请求体 `{text, replace?, source?, seq?}`，`text` 1–120 字；转发插件 `POST /speak`（带 `Origin` 与 `X-ClassSite-Local: 1`）；返回插件状态码，并附 `via/pluginPort/latencyMs` |
| GET | `/events` | SSE 事件流 | 连接即收到 `event: hello`；后续 `message`（本机推送）/ `command`（云端远程指令）/ `command-cancel`（撤销） |
| POST | `/push` | 本机推送 | 请求体任意对象（≤8KB，`type` 默认 `message`），广播给所有 SSE 连接；`speak:true` 时同时把 `text` 转发朗读 |
| GET | `/` | 本机状态页 | 查看状态、朗读测试、推送测试、事件流日志 |

约束：POST 请求体 ≤ 8KB；`text` 去首尾空白后 1–120 字；`Origin` 必须在白名单内（默认 `https://yuzikaaang.github.io`，另允许本机 `http://localhost` / `http://127.0.0.1` 任意端口，可用 `--strict-origins` 收紧）；拒绝白名单外来源（403）；不代理任意 URL、不执行命令、不读写业务数据。

## 四、可选：云端桥接（远程指令即时推送）

默认关闭。给出云端地址与插件令牌后启用：每 2 秒拉取 `GET /api/commands`，校验 `X-Signature`（若提供 `--hmac`），
把新指令经 SSE 即时推给本机页面（大屏页收到 `notice` 会弹出顶部通知条，15 秒后自动收起）。

```bash
node local-server/server.mjs \
  --cloud https://api.classsite.dpdns.org \
  --token <COMMANDS_READ_TOKEN> \
  --hmac <COMMANDS_HMAC_KEY> \
  --interval 2000
```

- 令牌与密钥从后台「系统 → 令牌管理」查看，**只填在本机**，不要写进仓库、资料库或截图。
- 加 `--voice` 时，带语音的通知（`voice` 为 `speech` / `both`）会立即转发插件朗读。
  插件自身也会按 15–300 秒轮询执行同一指令，可能重复朗读；二者只建议启用一个语音通道。
- 去重状态保存在 `local-server/.state.json`（已加入 `.gitignore`），重启后不重放旧指令。
- 除 `--token` / `--hmac` 外，也可用环境变量：`CLASS_CLOUD_BASE`、`CLASS_CLOUD_TOKEN`、`CLASS_CLOUD_HMAC`、`CLASS_BRIDGE_MS`、`CLASS_BRIDGE_VOICE`、`CLASS_BRIDGE_STATE`。
- 也可在 `local-server/config.json` 写配置（与命令行等价，优先级：命令行 > 环境变量 > config.json > 默认值）：

```json
{
  "port": 47660,
  "pluginPorts": [47653, 47654, 47655],
  "origins": ["https://yuzikaaang.github.io"],
  "cloud": {
    "base": "https://api.classsite.dpdns.org",
    "token": "",
    "hmac": "",
    "interval": 2000,
    "voice": false
  }
}
```

## 五、常见问题

| 现象 | 处理 |
| --- | --- |
| 启动提示端口被占用 | 换端口：`node local-server/server.mjs --port 47661`（网页侧默认只探测 47660，换端口后需同步修改 `voice.js` 里的 `LOCAL_PORTS`） |
| 状态页显示插件未运行 | 确认 ClassIsland 与 ClassSiteHub 插件已启动，插件设置页「本地朗读服务」已开启；插件本地端口默认 47653，回退 47654 / 47655 会被自动探测 |
| 状态页显示朗读通道不可用 | `reason` 为 `module_off` 表示插件朗读模块未开启；为 `no_voice` 表示本机没有中文语音（插件 `/health` 返回 `tts:false`） |
| 网页提示「访问本地网络」 | 新版 Edge / Chrome（145 起）首次从 HTTPS 页面访问 `127.0.0.1` 会请求授权，点击「点名朗读」开关时选择允许一次即可；若曾拒绝，页面状态显示「本地网络访问已被阻止」，可在地址栏左侧的网站设置中把「本地网络访问」改回允许，再关闭并重新打开开关 |
| 页面状态一直是「未开启」 | 在大屏点名设置区点击「点名朗读（本机插件）」开启；开关存在本机浏览器 |
| 页面状态显示「需允许浏览器访问本地网络」 | 浏览器尚未授权本次访问：再次点击「点名朗读」开关触发授权弹窗并选择允许；没有弹窗时检查浏览器是否禁用了本地网络访问 |
| 大屏未弹出远程指令通知 | 确认本服务端启动时带了 `--cloud` / `--token`；状态页「云端桥接」显示轮询次数与最近错误 |

## 六、安全与隐私

- 只绑 `127.0.0.1`，数据不出网卡；不监听局域网与公网。
- 姓名、学号段等文字只在本机页面与本服务端、插件之间传递，不上传云端。
- 页面可发起的只有 `/health`、`/speak`、`/push`（后两者校验来源白名单）；`/push` 只广播给本机 SSE 连接。
- 云端桥接为只读拉取（`GET /api/commands`），不新建指令、不写回执、不改云端数据。
- 令牌、密钥只保存在本机配置或环境变量；仓库内只有占位示例。

# Napuketto 控制台（桌面壳）

给 [Napuketto](https://www.npmjs.com/package/@napuketto/cli) 协议端套一层可视化桌面界面：多个 QQ 号一起管理、点一下启停、扫码登录、看实时日志、改配置、直接发 OneBot 动作调试。

Napuketto 本体只做命令行，配置是单个 TOML 文件。这个项目是社区侧的图形外壳，**不修改本体**，只把它的 CLI 当子进程拉起来。

![概览](docs/screenshots/overview.png)

## 环境要求

- Windows 10/11（目前只在 Windows 上验证过，代码没做平台绑定，但没在 macOS/Linux 上测过）
- Node.js 20 或更高（用便携版也行，`settings.json` 的 `nodePath` 指过去即可）
- 已装好 Napuketto 本体：`npm i @napuketto/cli`，也就是存在 `<appDir>/node_modules/@napuketto/cli/dist/index.mjs`

## 目录约定

默认假设本项目放在 Napuketto 根目录下面：

```
Napuketto/
├─ app/                  # Napuketto 本体
│  ├─ napuketto.toml     # 账号配置
│  └─ .napuketto/        # 数据目录（每个号一个子目录）
└─ desktop/              # 本项目
```

没有 `settings.json` 时，就按这个布局取默认路径（`appDir` = 上级目录下的 `app`）。

## 启动

```bash
npm install
npm start
```

国内网络装 Electron 二进制可能要指定镜像：

```bash
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
node node_modules/electron/install.js
```

关窗口默认只是收进托盘，账号继续在后台跑。要彻底退出用托盘菜单里的「退出」，或者把「关窗行为」里的开关关掉，之后点 × 就直接退出。

桌面快捷方式可以自己建：目标填 `node_modules\electron\dist\electron.exe`，参数填应用目录（`"F:\Napuketto\desktop"`），图标用仓库里的 `build/napuketto.ico`（和窗口、托盘同一个蓝圈，脚本现算出来的，不是外挂素材）。

**supervisor 是借 `cmd /c start` 拉起来的，故意放在桌面端的进程树外面。** 这样在任务管理器里「结束进程树」、或者误关了外层控制台，`supervisor` 和它托着的 QQ 号照样活；重新打开桌面端会认到现有的 supervisor，不会再造第二个。

## 功能

### 关窗行为

设置页里有一个「点关闭时收进托盘，不退出程序」的开关：

- **开着（默认）**：点窗口右上角的 × 只是把窗口藏起来，托盘图标点一下就能叫回来，账号不受影响
- **关掉**：点 × 直接退出桌面端，托盘图标一起消失

这个选择会写进 `settings.json` 的 `minimizeToTrayOnClose`，下次启动照样生效。

真退出（托盘菜单退出、或关掉上面那个开关后点 ×）时，**桌面端自己拉起来的号会被一起停掉**。原因很实际：这些进程是桌面端的子进程，程序一退它们就成孤儿，下次启动会被当成「外部实例」，两边各拉一份互相顶。`supervisor` 托管的号不受影响，退出桌面端它们照常在线。

### 概览

卡片式列出配置里的每个号，显示协议、端口、PID、重启次数和运行状态。每张卡片可以直接启动、重启、看日志；已经确认在等扫码的号会多出一个「二维码」按钮。

顶部的黄色横幅会提示「检测到外部实例」，右侧的 × 能把它收起来；只要状态没变（还是那个 supervisor、还是那些外部号），它不会再冒出来占位置。外部号还在的时候，卡片状态显示成「在线·外部」，一眼能分清是谁在管。

![账号详情](docs/screenshots/account-detail.png)

**点卡片正文进账号详情**，不用切页签就能改这个号的配置：

- 协议与端口：OneBot 令牌、HTTP 端口、WS 端口、两个启用开关
- 消息行为：心跳间隔、消息格式（`array` 分段 / `string` CQ 码）、是否上报自己发的消息
- 保存前会校验：令牌不能空、端口要在 1–65535 且不能和别的号撞、HTTP 与 WS 不能同号、消息格式只认 `array` 和 `string`。不通过就不写文件。

### 日志

实时流按账号和级别过滤，支持搜索和跟随。实时流只对本应用拉起的进程有效；外部实例只能看到磁盘上已有的历史日志（`<数据目录>/<QQ>/logs/*.log`），两种格式都会解析（pino JSON 行和终端文本行）。

![配置](docs/screenshots/config.png)

### 配置

左边表单是结构化编辑，右边是原始 TOML 高级编辑。

**表单保存走文本级补丁**（`toml-edit.js`）：只替换目标账号的 token、端口、开关那几行，注释、顺序、别人的账号都不动。高级编辑才是整份覆盖。两条路都会先跑 `config validate`，通过才写，写之前留一份 `<配置文件>.bak-<时间戳>`。

### 账号增删

「＋ 添加账号」直接写进 `napuketto.toml`：

- QQ 号必填，5–12 位数字，重号会被挡
- 令牌留空就随机生成一个 `napuketto_` 开头的
- 端口留空会自动挑一对相邻的空闲端口（配置里已占用的、系统里被别的程序占着的都跳过）
- 加完回概览点「启动」，用手机扫码登录，登录态落在 `<数据目录>/<QQ>`

每个账号块右下角「删除这个账号」：

- 正在跑会先停掉再删；被外部进程占着会拒绝，让你先停
- 默认只从 TOML 里移除，数据目录和登录态都留着；勾了「连数据目录一起删」才会连 `<数据目录>/<QQ>` 一起删掉
- **删最后一个账号时弹窗会变成「换掉」**：Napuketto 的校验器要求配置里至少有一个账号（`主配置缺少 accounts`），删到空会被 `config validate` 拒绝，所以必须填一个新号，旧的删掉、新的同一刻加进来

### 动作调试台

选账号、选动作（预置了 `get_login_info`、`get_status`、`send_private_msg`、`get_group_msg_history` 等）、填 JSON 参数，直接发到该账号的 OneBot HTTP 端口，回包原样显示，带耗时。

### 开机与自启

三个开关，管的是「谁来拉起谁」。

- **开机自动启动这个桌面端**：往 Windows 登录项（`HKCU\...\CurrentVersion\Run`）里登记本程序。开发态登记的是 `electron.exe "项目目录"`，打包后登记应用本体。每次启动都会按设置重新对齐一次，手动删过注册表也能补回来。
- **桌面端启动时一起拉起 Napuketto**：桌面端一起来就 detached 拉起 `supervisor`，账号交给 Napuketto 托管；关掉这一项，桌面端就自己逐个拉起「自动运行」开着的号。
- **每个号是否自动运行**：写的是 `napuketto.toml` 里的 `enabled`。关掉的号不会被自动拉起，但可以手动点「启动」。

页面里还有「立即启动 Napuketto / 停止 Napuketto」两个按钮，以及当前 supervisor 的 PID 和托管了几个号。概览卡片上也能直接切「自启：开/关」，不用切到设置页。

### 掉线重登的二维码

账号掉线、需要重新扫码时，二维码会在桌面窗口中自动弹出，不用去翻 `<数据目录>/<QQ>/cache/qr/qrcode.png`。判断依据是各账号的 `logs/napuketto.log`：出现 `waiting_scan` 就弹，`scanned` 换文案，`logged_in` 自动关掉弹窗。外部实例（不是本应用拉起的号）同样有效；早于本次启动两分钟的旧码不弹，避免开一次程序弹一堆过期二维码。

- **一个号一张卡**：两个号同时掉线就并排摆两张，谁先登上谁那张先消失，互不遮挡
- **自动隐藏**：那张号的状态变成「已登录」就收起来；码放着没人扫超过五分钟也自己收起（卡片上的「二维码」按钮随时能再叫出来）

## 它和命令行的边界

- **一个账号一个子进程。** 参数等价于 `node <cli> -q <QQ号> --data-dir <数据目录> --no-interactive`。
- **停止走官方 `stop` 子命令**，它会写停止哨兵，不会破坏登录态。
- **一个数据目录同时只能有一个属主。** 如果号已经被命令行版（`supervisor` 或 `napuketto -q`）拉起，卡片会标「外部实例」（登录成功时是「在线·外部」），控制台只能看、不能控。
- **接手要整体换手，不能单点抢号。** 点「接管启动」或横幅上的「接管：停掉再接管」时，程序先给整个 supervisor 发一次停止哨兵，盯着 `supervisor.json` 和 `runtime.json` 等到全部退干净，再自己把号拉起来。只停一个号是不行的：supervisor 会立刻把它重新拉起来，界面上就会出现「在线 → 停止中 → 又变回在线」的闪烁，而且每闪一次 QQ 会话就断一次，别的程序发进来的消息全丢。
- **supervisor 在跑时，桌面端绝不自己起号。** 只要 `supervisor.json` 里的进程还活着，点「启动」只会得到一句「supervisor 正在托管，先停掉它」的提示。反方向也挡着：桌面端自己管着号的时候点「立即启动 Napuketto」，会被告知先把这些号停掉。两边同时拉同一个 QQ 号的话，后进来的那份会把前一份顶下线，于是出现「一直掉线重登、两个号轮流不在线」的现象。
- **接管过程中账号会短暂下线**（一般十几秒），因为旧进程要么退干净、要么新进程起不来。
- **重启会等旧进程真的退出**再起新的，不会拿着「这个账号的进程已经在跑了」回你。
- **改端口、令牌、心跳这些要重启对应账号才生效**，界面保存后会提示。

## 已知限制

- 实时日志只对自己拉起的账号有效
- 只测过 OneBot 11，其它协议（satori / milky / kurobridge）只能在配置文件里手写
- 没做打包（没有 exe 安装包），要带图标发布请自己接 electron-builder
- 二维码靠轮询 `<数据目录>/<QQ>/cache/qr/qrcode.png`，不是解析终端字符块

## 设置

`settings.json` 不存在时用默认值；要指到别处就复制 `settings.example.json` 改名再改：

| 字段 | 含义 |
| --- | --- |
| `nodePath` | 跑 Napuketto CLI 的 Node 可执行文件 |
| `appDir` | Napuketto 本体所在目录 |
| `dataDir` | 数据目录（账号目录、日志、二维码都在这里） |
| `configFile` | `napuketto.toml` 的绝对路径 |
| `launchAtLogin` | 开机自动启动桌面端（界面上改，也会同步写注册表） |
| `startSupervisorOnLaunch` | 桌面端启动时是否连带拉起 Napuketto supervisor |
| `minimizeToTrayOnClose` | 点关闭按钮时收进托盘（`false` 表示直接退出） |

## 开发

```
src/           渲染层（原生 HTML/CSS/JS，无框架）
main.js        主进程：子进程托管、状态聚合、二维码轮询、配置读写、动作代理、托盘
preload.js     contextBridge，暴露 window.nap
toml-edit.js   文本级 TOML 补丁（只动目标行，保留注释）
```

改渲染层刷新窗口即可；改 `main.js` / `preload.js` 要重启。

调试界面不用接管桌面，加参数启动后用 CDP 读 DOM 或截图：

```bash
electron . --remote-debugging-port=9222
# 然后访问 http://127.0.0.1:9222/json/list
```

## 许可

MIT。Napuketto 本体版权归其作者所有，本项目只调用它的命令行接口。

'use strict';

const { app, BrowserWindow, Tray, Menu, ipcMain, shell, nativeImage, dialog } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const net = require('node:net');
const crypto = require('node:crypto');
const TOML = require('@iarna/toml');
const tomlEdit = require('./toml-edit.js');

// ── 路径与设置 ────────────────────────────────────────────────────────────────

const PROJECT_DIR = __dirname;
const NAPUKETTO_ROOT = path.dirname(PROJECT_DIR);
const SETTINGS_FILE = path.join(PROJECT_DIR, 'settings.json');

const DEFAULT_SETTINGS = {
  nodePath: path.join(NAPUKETTO_ROOT, 'tools', 'node24', 'node.exe'),
  appDir: path.join(NAPUKETTO_ROOT, 'app'),
  dataDir: path.join(NAPUKETTO_ROOT, 'app', '.napuketto'),
  configFile: path.join(NAPUKETTO_ROOT, 'app', 'napuketto.toml'),
  // 开机启动：桌面应用自己登记到 Windows 登录项。
  launchAtLogin: false,
  // 桌面应用起来时顺带拉起 Napuketto supervisor（账号由它托管）。
  startSupervisorOnLaunch: false,
  // 点窗口的关闭按钮时收进托盘，而不是退出。
  minimizeToTrayOnClose: true,
};

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return { ...DEFAULT_SETTINGS, ...raw };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(next) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8');
}

let settings = loadSettings();

const cliPath = () => path.join(settings.appDir, 'node_modules', '@napuketto', 'cli', 'dist', 'index.mjs');
const accountDir = (uin) => path.join(settings.dataDir, uin);
const qrPngPath = (uin) => path.join(accountDir(uin), 'cache', 'qr', 'qrcode.png');
const accountLogPath = (uin) => path.join(accountDir(uin), 'logs', 'napuketto.log');
const runtimeJsonPath = (uin) => path.join(accountDir(uin), 'runtime.json');
const instanceLockPath = (uin) => path.join(accountDir(uin), 'instance.lock');

// 应用启动时刻：比这更早的二维码文件一律当旧码，不弹窗。
const APP_STARTED_AT = Date.now();
// 二维码有效期约两分钟，启动时正在登录的号也能认出它的码。
const QR_FRESH_MS = 120000;

// ── 进程管理 ──────────────────────────────────────────────────────────────────

/**
 * uin -> { child, startingAt, stopping, exitCode, logs: [],
 *          qrStamp, qrDataUrl, qrSeenAt,
 *          loginState, loginStateAt, wasLoggedIn, logOffset, logRemainder }
 */
const runtime = new Map();
const MAX_LOG_LINES = 3000;

let mainWindow = null;
let tray = null;
let quitting = false;

function ensureRuntime(uin) {
  if (!runtime.has(uin)) {
    runtime.set(uin, {
      child: null,
      startingAt: 0,
      stopping: false,
      exitCode: null,
      logs: [],
      qrStamp: 0,
      qrDataUrl: null,
      qrSeenAt: 0,
      loginState: 'unknown',
      loginStateAt: 0,
      wasLoggedIn: false,
      logOffset: -1,
      logRemainder: '',
    });
  }
  return runtime.get(uin);
}

function broadcast(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const LOG_LINE = /^\[(\d{2}:\d{2}:\d{2}\.\d{3})\]\s+(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\s+\(([^)]*)\):\s*([\s\S]*)$/;

const PINO_LEVELS = { 10: 'TRACE', 20: 'DEBUG', 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL' };

function parseLogLine(text, uin) {
  const clean = text.replace(ANSI, '').replace(/\r$/, '');
  // 磁盘上的日志是 pino 的 JSON 行；终端的实时输出是 "[时间] 级别 (模块): 正文"。
  if (clean.startsWith('{')) {
    try {
      const o = JSON.parse(clean);
      const ms = Number(o.time);
      const real = Number.isFinite(ms);
      return {
        at: real ? ms : Date.now(),
        time: real ? new Date(ms).toTimeString().slice(0, 8) : '',
        level: PINO_LEVELS[o.level] ?? 'INFO',
        module: [o.name, o.module].filter(Boolean).join('/'),
        uin: String(o.account ?? uin ?? ''),
        text: String(o.msg ?? ''),
        plain: false,
      };
    } catch {
      /* 不是合法 JSON，走下面的正则 */
    }
  }
  const m = LOG_LINE.exec(clean);
  if (!m) return { at: Date.now(), time: '', level: 'INFO', module: '', uin, text: clean, plain: true };
  const [, time, level, module, rest] = m;
  const acct = /account=(\d+)/.exec(rest);
  return {
    at: Date.now(),
    time,
    level,
    module,
    uin: acct ? acct[1] : uin,
    text: rest.replace(/\s*account=\d+/, '').trim(),
    plain: false,
  };
}

function pushLog(uin, text) {
  const st = ensureRuntime(uin);
  const entry = parseLogLine(text, uin);
  st.logs.push(entry);
  if (st.logs.length > MAX_LOG_LINES) st.logs.splice(0, st.logs.length - MAX_LOG_LINES);
  broadcast('log:line', entry);
}

function attachLineReader(stream, uin) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim() !== '') pushLog(uin, line);
    }
    if (buffer.length > 65536) {
      pushLog(uin, buffer);
      buffer = '';
    }
  });
}

function accountProcessArgs(uin) {
  return [cliPath(), '-q', uin, '--data-dir', settings.dataDir, '--no-interactive'];
}

// ── 登录状态跟踪（读账号日志，谁起的进程都管用）──────────────────────────────

const LOGIN_STATES = ['waiting_scan', 'scanned', 'logged_in', 'failed'];

function setLoginState(uin, next, { silent = false } = {}) {
  const st = ensureRuntime(uin);
  const prev = st.loginState;
  if (prev === next) return;
  st.loginState = next;
  st.loginStateAt = Date.now();
  if (next === 'logged_in') {
    st.wasLoggedIn = true;
    st.qrDataUrl = null;
  }
  if (silent) return;
  if (next === 'logged_in') broadcast('qr:cleared', { uin, reason: 'logged_in' });
  dispatchLoginEvent(uin, next, prev);
}

function dispatchLoginEvent(uin, next, prev) {
  const relogin = next === 'waiting_scan' && (prev === 'logged_in' || prev === 'failed');
  broadcast('login:state', { uin, state: next, prev, relogin });
  broadcast('state:changed', collectState());
}

/** 从日志尾部推出当前登录态（应用刚起来时用，不触发弹窗）。 */
function seedLoginState(uin) {
  const st = ensureRuntime(uin);
  const file = accountLogPath(uin);
  let buf;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 65536);
      const tmp = Buffer.alloc(len);
      fs.readSync(fd, tmp, 0, len, size - len);
      buf = tmp.toString('utf8');
      st.logOffset = size;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    st.logOffset = -1;
    return;
  }
  let last = null;
  for (const line of buf.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      if (typeof o.state === 'string' && LOGIN_STATES.includes(o.state)) last = o.state;
    } catch {
      /* 半截行忽略 */
    }
  }
  if (last) setLoginState(uin, last, { silent: true });
}

/** 增量读账号日志，抓 QR 登录状态变化。 */
function drainAccountLog(uin) {
  const st = ensureRuntime(uin);
  const file = accountLogPath(uin);
  if (st.logOffset < 0) {
    seedLoginState(uin);
    return;
  }
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return;
  }
  if (!stat.isFile()) return;
  if (stat.size < st.logOffset) {
    // 文件被截断或重建：重新对齐尾部，别把旧状态当新事件。
    seedLoginState(uin);
    return;
  }
  if (stat.size === st.logOffset) return;

  let chunk = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const len = stat.size - st.logOffset;
      const tmp = Buffer.alloc(len);
      fs.readSync(fd, tmp, 0, len, st.logOffset);
      chunk = tmp.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return;
  }
  st.logOffset = stat.size;

  const text = st.logRemainder + chunk;
  const lines = text.split('\n');
  st.logRemainder = lines.pop() ?? '';
  if (st.logRemainder.length > 65536) st.logRemainder = '';

  for (const line of lines) {
    if (!line.trim().startsWith('{')) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!o || typeof o.state !== 'string') continue;
    if (!LOGIN_STATES.includes(o.state)) continue;
    if (String(o.account ?? uin) !== String(uin)) continue;
    setLoginState(uin, o.state);
  }
}

function startAccount(uin) {
  const st = ensureRuntime(uin);
  if (st.child && st.child.exitCode === null) {
    return { ok: false, message: '这个账号的进程已经在跑了' };
  }
  // supervisor 在的时候账号归它托管，桌面端再起一份会互相顶掉（同一个号会反复掉线重登）。
  const sup = supervisorInfo();
  if (sup.alive) {
    return {
      ok: false,
      code: 'SUPERVISOR_ACTIVE',
      message: `Napuketto supervisor（PID ${sup.pid}）正在托管账号，桌面端不另外起。要自己管就先点「停止 Napuketto」`,
      pid: sup.pid,
    };
  }
  const foreign = foreignOwner(uin);
  if (foreign) {
    return {
      ok: false,
      code: 'FOREIGN_OWNER',
      message: `该账号已被外部实例占用（进程 ${foreign.pid}），先接管再启动`,
      pid: foreign.pid,
    };
  }
  if (!fs.existsSync(cliPath())) {
    return { ok: false, message: `找不到 Napuketto 命令行入口：${cliPath()}` };
  }
  if (!fs.existsSync(settings.nodePath)) {
    return { ok: false, message: `找不到 Node 运行时：${settings.nodePath}` };
  }

  pushLog(uin, `[${nowTime()}] INFO (desktop/${process.pid}): 本应用正在启动该账号`);
  const child = spawn(settings.nodePath, accountProcessArgs(uin), {
    cwd: settings.appDir,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  st.child = child;
  st.startingAt = Date.now();
  st.stopping = false;
  st.exitCode = null;
  st.qrStamp = 0;
  st.qrDataUrl = null;
  st.qrSeenAt = 0;
  st.logOffset = -1;
  st.logRemainder = '';
  setLoginState(uin, 'starting', { silent: true });

  attachLineReader(child.stdout, uin);
  attachLineReader(child.stderr, uin);

  child.on('error', (error) => {
    pushLog(uin, `[${nowTime()}] ERROR (desktop/${process.pid}): 子进程启动失败 ${error.message}`);
    st.exitCode = -1;
    st.child = null;
    broadcast('state:changed', collectState());
  });

  child.on('exit', (code, signal) => {
    st.exitCode = code;
    st.child = null;
    st.startingAt = 0;
    st.stopping = false;
    st.logOffset = -1;
    st.logRemainder = '';
    setLoginState(uin, 'stopped', { silent: true });
    pushLog(uin, `[${nowTime()}] INFO (desktop/${process.pid}): 子进程已退出 code=${code} signal=${signal ?? '-'}`);
    broadcast('state:changed', collectState());
  });

  broadcast('state:changed', collectState());
  return { ok: true };
}

function nowTime() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function stopAccount(uin, { quiet = false } = {}) {
  const st = ensureRuntime(uin);
  const child = st.child;
  const foreign = child ? null : foreignOwner(uin);
  if (!child && !foreign) return { ok: true, message: '这个账号本来就没在跑' };

  if (!quiet) pushLog(uin, `[${nowTime()}] INFO (desktop/${process.pid}): 本应用正在停止该账号`);

  // 先用官方 stop 子命令优雅收尾（它会写停止哨兵并结束 runtime.json 里登记的进程树）。
  const args = [cliPath(), '-q', uin, '--data-dir', settings.dataDir, '--no-interactive', 'stop'];
  const stopper = spawn(settings.nodePath, args, {
    cwd: settings.appDir,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  stopper.stdout.on('data', (d) => {
    const text = String(d).replace(ANSI, '').trim();
    if (text) pushLog(uin, `[${nowTime()}] INFO (desktop/${process.pid}): ${text}`);
  });
  stopper.stderr.on('data', (d) => {
    const text = String(d).replace(ANSI, '').trim();
    if (text) pushLog(uin, `[${nowTime()}] WARN (desktop/${process.pid}): ${text}`);
  });

  st.stopping = true;
  const childAtRequest = st.child;
  setTimeout(() => {
    if (st.child && st.child === childAtRequest && st.child.exitCode === null) {
      try {
        st.child.kill();
      } catch {
        /* 已经没了 */
      }
    }
  }, 9000);

  broadcast('state:changed', collectState());
  return { ok: true };
}

async function restartAccount(uin) {
  stopAccount(uin);
  // 先等自己拉起来的那个进程真的退出，别拿着“已经在跑”回去。
  const st = ensureRuntime(uin);
  let guard = 0;
  while (st.child && st.child.exitCode === null && guard < 40) {
    await sleep(400);
    guard += 1;
  }
  if (st.child && st.child.exitCode === null) {
    return { ok: false, message: '旧进程 16 秒还没退，先点「停止」再手动启动' };
  }
  while (foreignOwner(uin) && guard < 70) {
    await sleep(400);
    guard += 1;
  }
  return startAccount(uin);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 接管前先把话说清：supervisor 和它托着的号必须整体退干净，桌面端才动手。
 * 只发一次停止哨兵，不停重试；每 500ms 看一次 supervisor.json 和 runtime.json。
 */
async function stopEverythingAndWait(timeoutMs = 30000) {
  const info = supervisorInfo();
  if (info.alive) {
    spawn(settings.nodePath, [cliPath(), '--data-dir', settings.dataDir, '--no-interactive', 'stop'], {
      cwd: settings.appDir,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      windowsHide: true,
      stdio: 'ignore',
    });
  }
  const began = Date.now();
  let lastForeign = null;
  while (Date.now() - began < timeoutMs) {
    await sleep(500);
    const supAlive = supervisorInfo().alive;
    lastForeign = collectState().accounts.find((a) => a.external && a.running) ?? null;
    if (!supAlive && !lastForeign) return { ok: true, stoppedSupervisor: Boolean(info.alive) };
  }
  return {
    ok: false,
    message: lastForeign
      ? `${lastForeign.uin} 还被占用（进程 ${lastForeign.pid ?? '未知'}），${Math.round(timeoutMs / 1000)} 秒内没退干净`
      : `supervisor ${info.pid ?? ''} ${Math.round(timeoutMs / 1000)} 秒内没退干净，可能有残留 node 进程`,
  };
}

// ── 开机启动 / 开机拉账号 ─────────────────────────────────────────────────────

/** 开发态是 electron.exe + 应用目录，打包后是应用本体。 */
function loginItemArgs() {
  return app.isPackaged ? [] : [app.getAppPath()];
}

function loginItemRegistered() {
  try {
    return Boolean(app.getLoginItemSettings({ path: process.execPath, args: loginItemArgs() }).openAtLogin);
  } catch {
    return false;
  }
}

function applyLoginItem(enabled) {
  app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath, args: loginItemArgs() });
  return loginItemRegistered();
}

function supervisorInfo() {
  const sup = readJsonSafe(path.join(settings.dataDir, 'supervisor.json'));
  if (!sup?.pid) return { pid: null, alive: false, accounts: [] };
  return { pid: sup.pid, alive: pidAlive(sup.pid), accounts: sup.accounts ?? [] };
}

/** 拉一个全量 supervisor，账号由 Napuketto 自己托着（detached，不跟桌面端共存亡）。 */
async function startSupervisor() {  const info = supervisorInfo();
  if (info.alive) return { ok: true, already: true, pid: info.pid };
  const ownRunning = collectState().accounts.filter((a) => a.ownedByApp && a.running);
  if (ownRunning.length) {
    return {
      ok: false,
      code: 'APP_OWNS_ACCOUNTS',
      message: `桌面端正在自己管 ${ownRunning.map((a) => a.uin).join('、')}，先把它们停掉再交给 supervisor`,
    };
  }
  if (!fs.existsSync(settings.nodePath)) return { ok: false, message: `找不到 Node 运行时：${settings.nodePath}` };
  if (!fs.existsSync(cliPath())) return { ok: false, message: `找不到 Napuketto 命令行入口：${cliPath()}` };
  // 借 cmd 的 start 把 supervisor 放到进程树外面：桌面端被整树结束（任务管理器「结束进程树」、
  // 关掉控制台宿主）时，supervisor 和账号不会跟着一起没。
  // 参数整条拼好再交给 cmd，走 windowsVerbatimArguments，避免 Node 再套一层引号把路径弄坏。
  const inner = `start "" /b "${settings.nodePath}" "${cliPath()}" --data-dir "${settings.dataDir}" --no-interactive`;
  const child = spawn(process.env.ComSpec || 'cmd.exe', [`/d /s /c "${inner}"`], {
    cwd: settings.appDir,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    windowsVerbatimArguments: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
  // cmd 自己会立刻退出，真正的 supervisor PID 从 supervisor.json 里读，这里等它落盘。
  let waited = 0;
  while (!supervisorInfo().alive && waited < 6000) {
    await sleep(300);
    waited += 300;
  }
  const started = supervisorInfo();
  return { ok: true, started: true, pid: started.pid ?? child.pid };
}

/** 配置里 enabled !== false 的号。 */
function enabledUins() {
  try {
    const doc = parseConfig(readConfigRaw()).doc;
    const list = Array.isArray(doc.accounts) ? doc.accounts : doc.accounts ? [doc.accounts] : [];
    return list
      .filter((entry) => entry.enabled !== false)
      .map((entry) => String(entry.qq ?? entry.uin ?? '').trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 桌面端启动时把该拉的拉起来：要么交给 supervisor，要么自己起若干个号。 */
async function autoStartOnLaunch() {
  if (settings.startSupervisorOnLaunch) {
    const result = await startSupervisor();
    return { mode: 'supervisor', ...result };
  }
  const started = [];
  const skipped = [];
  for (const uin of enabledUins()) {
    if (foreignOwner(uin)) {
      skipped.push(uin);
      continue;
    }
    const result = startAccount(uin);
    if (result.ok) started.push(uin);
    else skipped.push(uin);
  }
  return { mode: 'app', ok: true, started, skipped };
}

function pidAlive(pid) {
  if (!pid || Number.isNaN(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** 读 runtime.json，判断这个账号是否被本应用之外的进程占着。 */
function foreignOwner(uin) {
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(runtimeJsonPath(uin), 'utf8'));
  } catch {
    info = null;
  }
  let lock = null;
  try {
    lock = JSON.parse(fs.readFileSync(instanceLockPath(uin), 'utf8'));
  } catch {
    lock = null;
  }
  const st = ensureRuntime(uin);
  const ownPid = st.child?.pid ?? null;
  const lockPid = lock?.pid ?? null;
  if (lockPid && pidAlive(lockPid)) {
    const lockIsOurs = ownChildTreeIncludes(uin, lockPid);
    if (!lockIsOurs) return { pid: lockPid, source: 'instance.lock', runtime: info };
  }
  const runtimePid = info?.pid ?? null;
  if (runtimePid && runtimePid !== ownPid && pidAlive(runtimePid)) {
    return { pid: runtimePid, source: 'runtime.json', runtime: info };
  }
  return null;
}

/** 本应用拉起的子进程会再拉起 self-host 进程，锁的持有者是后者，得认。 */
function ownChildTreeIncludes(uin, pid) {
  const st = ensureRuntime(uin);
  if (!st.child) return false;
  if (st.child.pid === pid) return true;
  try {
    const info = JSON.parse(fs.readFileSync(runtimeJsonPath(uin), 'utf8'));
    if (info?.pid === st.child.pid) return true;
  } catch {
    /* 读不到就当不是自己的 */
  }
  // 自己的子进程还活着时，锁里的 selfHostPid 是新拉起来的那个；用 runtime.json 的 cmdline 前缀判断归属：
  // 子进程 cmdline 里带 data-dir 与 uin，且 runtime.json 的 pid 等于自己的子进程 pid 时视为自己人。
  try {
    const info = JSON.parse(fs.readFileSync(runtimeJsonPath(uin), 'utf8'));
    if (info?.pid === st.child.pid) return true;
    if (info?.selfHostPid === pid && info?.pid === st.child.pid) return true;
  } catch {
    /* ignore */
  }
  return false;
}

// ── 配置读取 ──────────────────────────────────────────────────────────────────

function readConfigRaw() {
  return fs.readFileSync(settings.configFile, 'utf8');
}

function parseConfig(raw) {
  const doc = TOML.parse(raw);
  const accounts = Array.isArray(doc.accounts) ? doc.accounts : doc.accounts ? [doc.accounts] : [];
  return { doc, accounts };
}

function normalizeAccounts(doc) {
  const list = Array.isArray(doc.accounts) ? doc.accounts : doc.accounts ? [doc.accounts] : [];
  return list.map((entry) => {
    const uin = String(entry.qq ?? entry.uin ?? '').trim();
    const ob = entry.onebot11 ?? {};
    const http = Array.isArray(ob.httpServers) ? ob.httpServers : [];
    const ws = Array.isArray(ob.wsServers) ? ob.wsServers : [];
    return {
      uin,
      enabled: entry.enabled !== false,
      hasOneBot: Boolean(entry.onebot11),
      token: ob.token ?? '',
      httpPort: http[0]?.port ?? null,
      httpToken: http[0]?.token ?? ob.token ?? '',
      httpEnabled: http[0]?.enabled !== false && http.length > 0,
      wsPort: ws[0]?.port ?? null,
      wsToken: ws[0]?.token ?? ob.token ?? '',
      wsEnabled: ws[0]?.enabled !== false && ws.length > 0,
      heartbeatInterval: ob.heartbeatInterval ?? null,
      reportSelfMessage: ob.reportSelfMessage === true,
      messagePostFormat: ob.messagePostFormat ?? 'array',
      protocols: Object.keys(entry).filter((k) => ['onebot11', 'satori', 'milky', 'kurobridge'].includes(k)),
    };
  });
}

// ── 状态聚合 ──────────────────────────────────────────────────────────────────

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function collectState() {
  let accounts = [];
  try {
    accounts = normalizeAccounts(parseConfig(readConfigRaw()).doc);
  } catch (error) {
    return { settings, error: `配置文件读不出来：${error.message}`, accounts: [] };
  }

  const supervisor = readJsonSafe(path.join(settings.dataDir, 'supervisor.json'));
  const supervisorAlive = supervisor?.pid ? pidAlive(supervisor.pid) : false;

  const rows = accounts.map((acc) => {
    const st = ensureRuntime(acc.uin);
    const rt = readJsonSafe(runtimeJsonPath(acc.uin));
    const foreign = foreignOwner(acc.uin);
    const ownRunning = Boolean(st.child && st.child.exitCode === null);
    const externalRunning = Boolean(foreign) && !ownRunning;
    const running = ownRunning || externalRunning;
    return {
      ...acc,
      running,
      ownedByApp: ownRunning,
      external: externalRunning,
      pid: ownRunning ? st.child.pid : rt?.pid ?? foreign?.pid ?? null,
      selfHostPid: rt?.selfHostPid ?? null,
      restartCount: rt?.restartCount ?? 0,
      startedAt: rt?.startedAt ?? null,
      stopping: st.stopping,
      starting: ownRunning && Date.now() - st.startingAt < 8000,
      loginState: st.loginState,
      loginStateAt: st.loginStateAt || null,
      qrAvailable: Boolean(st.qrDataUrl),
      lastExitCode: st.exitCode,
    };
  });

  return {
    settings,
    generatedAt: Date.now(),
    supervisor: supervisor ? { pid: supervisor.pid, alive: supervisorAlive, accounts: supervisor.accounts ?? [] } : null,
    accounts: rows,
  };
}

// ── 二维码轮询 ────────────────────────────────────────────────────────────────

function pollQr() {
  let accounts = [];
  try {
    accounts = normalizeAccounts(parseConfig(readConfigRaw()).doc);
  } catch {
    return;
  }
  for (const acc of accounts) {
    const uin = String(acc.uin ?? '');
    if (uin === '') continue;
    const st = ensureRuntime(uin);

    // 登录状态：读账号自己的日志，所以 supervisor / 外部实例起的号也能跟。
    drainAccountLog(uin);

    const file = qrPngPath(uin);
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (stat.size === 0) continue;
    if (stat.mtimeMs === st.qrStamp) continue;
    // 太旧的码不弹：应用启动两分钟以前写进来的一律当历史文件。
    if (stat.mtimeMs < APP_STARTED_AT - QR_FRESH_MS) continue;
    if (st.loginState === 'logged_in') continue;

    st.qrStamp = stat.mtimeMs;
    try {
      const buf = fs.readFileSync(file);
      if (buf.length === 0) continue;
      const prev = st.loginState;
      st.qrDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
      st.qrSeenAt = Date.now();
      // 之前是在线的号又出码，说明掉线要重登，走带 relogin 标记的那条路。
      if (prev === 'logged_in') setLoginState(uin, 'waiting_scan');
      else setLoginState(uin, 'waiting_scan', { silent: true });
      broadcast('qr:available', { uin, dataUrl: st.qrDataUrl, stamp: st.qrStamp });
      broadcast('state:changed', collectState());
    } catch {
      /* 正在写，下一次再读 */
    }
  }
}

// ── OneBot 动作调用 ───────────────────────────────────────────────────────────

async function callAction(uin, action, params) {
  const { doc } = parseConfig(readConfigRaw());
  const accounts = normalizeAccounts(doc);
  const acc = accounts.find((a) => a.uin === String(uin));
  if (!acc) return { ok: false, message: `配置里没有账号 ${uin}` };
  if (!acc.httpPort) return { ok: false, message: `账号 ${uin} 没配 OneBot HTTP 端口，动作台用不了` };

  const url = `http://127.0.0.1:${acc.httpPort}/${action}`;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(acc.httpToken ? { Authorization: `Bearer ${acc.httpToken}` } : {}),
      },
      body: JSON.stringify(params ?? {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { ok: res.ok, status: res.status, ms: Date.now() - started, url, data };
  } catch (error) {
    return { ok: false, message: error.name === 'AbortError' ? '请求超时（20 秒）' : error.message, ms: Date.now() - started, url };
  } finally {
    clearTimeout(timer);
  }
}

// ── 配置校验与保存 ────────────────────────────────────────────────────────────

function validateConfigText(text) {
  const tmp = path.join(app.getPath('temp'), `napuketto-config-${Date.now()}.toml`);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
  } catch (error) {
    return { ok: false, message: `临时文件写不进去：${error.message}` };
  }
  return new Promise((resolve) => {
    const child = spawn(
      settings.nodePath,
      [cliPath(), '--no-interactive', 'config', 'validate', '--config', tmp],
      { cwd: settings.appDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (out += String(d)));
    child.on('error', (error) => {
      fs.rm(tmp, { force: true }, () => {});
      resolve({ ok: false, message: `校验进程起不来：${error.message}` });
    });
    child.on('exit', (code) => {
      fs.rm(tmp, { force: true }, () => {});
      resolve({ ok: code === 0, code, message: out.replace(ANSI, '').trim() });
    });
  });
}

// ── 图标（运行时画一个，省得带二进制资源） ────────────────────────────────────

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i += 1) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeIcon(size = 64) {
  const width = size;
  const height = size;
  const px = Buffer.alloc(width * height * 4);
  const cx = width / 2;
  const cy = height / 2;
  const r = width * 0.46;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const d = Math.hypot(x - cx, y - cy) / r;
      if (d > 1) {
        px[i + 3] = 0;
        continue;
      }
      const t = (x / width) * 0.6 + (y / height) * 0.4;
      px[i] = Math.round(70 + 90 * t);
      px[i + 1] = Math.round(150 + 70 * (1 - t));
      px[i + 2] = Math.round(235 - 40 * t);
      px[i + 3] = 255;
      if (d > 0.9) px[i + 3] = Math.round(255 * (1 - (d - 0.9) / 0.1));
    }
  }
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    px.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return nativeImage.createFromBuffer(png);
}

// ── 窗口与托盘 ────────────────────────────────────────────────────────────────

function createWindow() {
  const icon = makeIcon(256);
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#0b0e14',
    icon,
    title: 'Napuketto 控制台',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', (event) => {
    if (quitting) return;
    // 关掉「关窗收进托盘」时，点关闭就真的退出。
    if (settings.minimizeToTrayOnClose === false) {
      quitting = true;
      app.quit();
      return;
    }
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.setMenuBarVisibility(false);
}

function toggleWindow() {
  if (!mainWindow) return createWindow();
  if (mainWindow.isVisible()) mainWindow.hide();
  else {
    mainWindow.show();
    mainWindow.focus();
  }
}

function createTray() {
  tray = new Tray(makeIcon(32));
  tray.setToolTip('Napuketto 控制台');
  const menu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { type: 'separator' },
    {
      label: '全部启动',
      click: () => {
        const state = collectState();
        for (const acc of state.accounts) startAccount(acc.uin);
      },
    },
    {
      label: '全部停止',
      click: () => {
        const state = collectState();
        for (const acc of state.accounts) stopAccount(acc.uin, { quiet: true });
      },
    },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', toggleWindow);
}

// ── IPC ───────────────────────────────────────────────────────────────────────

ipcMain.handle('app:state', () => collectState());

ipcMain.handle('app:settings', () => settings);

// ── 开机启动设置 ──────────────────────────────────────────────────────────────

ipcMain.handle('launch:get', () => ({
  launchAtLogin: Boolean(settings.launchAtLogin),
  startSupervisorOnLaunch: Boolean(settings.startSupervisorOnLaunch),
  registered: loginItemRegistered(),
  execPath: process.execPath,
  supervisor: supervisorInfo(),
}));

ipcMain.handle('launch:setLogin', (_e, enabled) => {
  settings.launchAtLogin = Boolean(enabled);
  saveSettings(settings);
  const registered = applyLoginItem(settings.launchAtLogin);
  return { ok: true, launchAtLogin: settings.launchAtLogin, registered };
});

ipcMain.handle('launch:setSupervisor', (_e, enabled) => {
  settings.startSupervisorOnLaunch = Boolean(enabled);
  saveSettings(settings);
  return { ok: true, startSupervisorOnLaunch: settings.startSupervisorOnLaunch };
});

ipcMain.handle('win:getClosePref', () => ({ minimizeToTrayOnClose: settings.minimizeToTrayOnClose !== false }));

ipcMain.handle('win:setClosePref', (_e, enabled) => {
  settings.minimizeToTrayOnClose = Boolean(enabled);
  saveSettings(settings);
  return { ok: true, minimizeToTrayOnClose: settings.minimizeToTrayOnClose };
});

ipcMain.handle('launch:startSupervisor', () => startSupervisor());
ipcMain.handle('launch:stopSupervisor', () => {
  const info = supervisorInfo();
  if (!info.alive) return { ok: false, message: 'Napuketto 现在没在跑' };
  try {
    process.kill(info.pid);
    return { ok: true, pid: info.pid };
  } catch (error) {
    return { ok: false, message: `停不掉：${error.message}` };
  }
});

ipcMain.handle('app:openPath', (_e, target) => {
  const map = { data: settings.dataDir, app: settings.appDir, config: settings.configFile };
  const resolved = map[target] ?? target;
  shell.openPath(resolved);
  return true;
});

ipcMain.handle('acc:start', (_e, uin) => startAccount(String(uin)));
ipcMain.handle('acc:stop', (_e, uin) => stopAccount(String(uin)));
ipcMain.handle('acc:restart', async (_e, uin) => restartAccount(String(uin)));

/** 接管单个号：让 supervisor 整体退出，再由桌面端自己拉起这一个。 */
ipcMain.handle('acc:takeover', async (_e, uin) => {
  const cleared = await stopEverythingAndWait();
  if (!cleared.ok) return cleared;
  return startAccount(String(uin));
});

/** 接管全部：同样先整体退出，再把 enabled 的号逐个拉起来。 */
ipcMain.handle('accs:takeoverAll', async () => {
  const cleared = await stopEverythingAndWait();
  if (!cleared.ok) return { ok: false, message: cleared.message, results: [] };
  const uins = enabledUins().length ? enabledUins() : collectState().accounts.map((a) => a.uin);
  const results = uins.map((uin) => ({ uin, ...startAccount(uin) }));
  return { ok: results.some((r) => r.ok), results };
});

ipcMain.handle('accs:startAll', (_e, uins) => {
  const targets = Array.isArray(uins) && uins.length ? uins : collectState().accounts.map((a) => a.uin);
  return targets.map((uin) => ({ uin, ...startAccount(String(uin)) }));
});

ipcMain.handle('accs:stopAll', (_e, uins) => {
  const targets = Array.isArray(uins) && uins.length ? uins : collectState().accounts.map((a) => a.uin);
  return targets.map((uin) => ({ uin, ...stopAccount(String(uin)) }));
});

ipcMain.handle('logs:get', (_e, { uin, limit = 800 } = {}) => {
  if (uin) return ensureRuntime(String(uin)).logs.slice(-limit);
  const all = [];
  for (const [key, st] of runtime) for (const line of st.logs) all.push({ ...line, uin: line.uin ?? key });
  all.sort((a, b) => a.at - b.at);
  return all.slice(-limit);
});

ipcMain.handle('logs:file', (_e, { uin, file = 'loader.log', limit = 300 } = {}) => {
  const p = path.join(accountDir(String(uin)), 'logs', file);
  try {
    const text = fs.readFileSync(p, 'utf8');
    return text.split('\n').slice(-limit).join('\n');
  } catch (error) {
    return `读不到 ${p}：${error.message}`;
  }
});

ipcMain.handle('logs:bootstrap', (_e, { limit = 200 } = {}) => {
  let accounts = [];
  try {
    accounts = normalizeAccounts(parseConfig(readConfigRaw()).doc);
  } catch {
    return [];
  }
  const out = [];
  for (const acc of accounts) {
    for (const file of ['loader.log', 'napuketto.log']) {
      const p = path.join(accountDir(acc.uin), 'logs', file);
      try {
        const lines = fs.readFileSync(p, 'utf8').split('\n').filter((line) => line.trim() !== '').slice(-limit);
        for (const line of lines) out.push(parseLogLine(line, acc.uin));
      } catch {
        /* 这个账号还没有日志文件 */
      }
    }
  }
  const base = Date.now() - out.length * 1000;
  return out.map((entry, i) => ({ ...entry, at: entry.at || base + i * 1000, historical: true })).sort((a, b) => a.at - b.at);
});

ipcMain.handle('qr:get', (_e, uin) => {
  const st = ensureRuntime(String(uin));
  if (st.qrDataUrl) return { ok: true, dataUrl: st.qrDataUrl };
  const file = qrPngPath(String(uin));
  try {
    const buf = fs.readFileSync(file);
    st.qrDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
    return { ok: true, dataUrl: st.qrDataUrl };
  } catch {
    return { ok: false, message: '这个账号当前没有待扫描的二维码' };
  }
});

ipcMain.handle('cfg:raw', () => {
  try {
    return { ok: true, raw: readConfigRaw(), path: settings.configFile };
  } catch (error) {
    return { ok: false, message: error.message };
  }
});

ipcMain.handle('cfg:validate', async (_e, raw) => validateConfigText(String(raw)));

ipcMain.handle('cfg:save', async (_e, raw) => {
  const text = String(raw);
  const result = await validateConfigText(text);
  if (!result.ok) return { ok: false, message: result.message || '校验没通过，未写入' };
  try {
    const backup = `${settings.configFile}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    if (fs.existsSync(settings.configFile)) fs.copyFileSync(settings.configFile, backup);
    fs.writeFileSync(settings.configFile, text, 'utf8');
    const again = await validateConfigText(text);
    return { ok: true, message: again.message, backup };
  } catch (error) {
    return { ok: false, message: error.message };
  }
});

ipcMain.handle('cfg:saveForm', async (_e, form) => {
  try {
    let text = readConfigRaw();
    for (const patch of form.accounts ?? []) {
      const clean = {};
      if (patch.token !== undefined && patch.token !== null) clean.token = String(patch.token);
      if (patch.httpPort !== undefined && patch.httpPort !== null) clean.httpPort = Number(patch.httpPort);
      if (patch.wsPort !== undefined && patch.wsPort !== null) clean.wsPort = Number(patch.wsPort);
      if (patch.httpEnabled !== undefined) clean.httpEnabled = Boolean(patch.httpEnabled);
      if (patch.wsEnabled !== undefined) clean.wsEnabled = Boolean(patch.wsEnabled);
      text = tomlEdit.patchAccount(text, String(patch.uin), clean);
    }
    if (form.dataDir) text = tomlEdit.patchGlobal(text, 'dataDir', JSON.stringify(String(form.dataDir)));
    if (form.autoRestart !== undefined) text = tomlEdit.patchGlobal(text, 'autoRestart', String(Boolean(form.autoRestart)));
    return await commitConfig(text);
  } catch (error) {
    return { ok: false, message: error.message };
  }
});

/** 校验、备份、写入。所有改配置的动作都从这里过。 */
async function commitConfig(text) {
  const result = await validateConfigText(text);
  if (!result.ok) return { ok: false, message: result.message || '校验没通过，未写入' };
  const backup = `${settings.configFile}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (fs.existsSync(settings.configFile)) fs.copyFileSync(settings.configFile, backup);
  fs.writeFileSync(settings.configFile, text, 'utf8');
  const again = await validateConfigText(text);
  return { ok: true, message: again.message, backup, raw: text };
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

/** 找一对相邻的空闲端口，避开配置里已经写着的。 */
async function pickPortPair(raw) {
  const used = new Set(tomlEdit.collectPorts(raw));
  const candidates = [];
  for (let base = 3110; base <= 3999; base += 10) candidates.push(base);
  for (let base = 3110; base <= 9999; base += 1) candidates.push(base);
  for (const base of candidates) {
    if (used.has(base) || used.has(base + 1)) continue;
    if ((await isPortFree(base)) && (await isPortFree(base + 1))) return [base, base + 1];
  }
  throw new Error('没找到一对空闲端口，请手动填');
}

ipcMain.handle('cfg:addAccount', async (_e, { uin, token, httpPort, wsPort } = {}) => {
  try {
    const qq = String(uin ?? '').trim();
    if (!/^\d{5,12}$/.test(qq)) return { ok: false, message: 'QQ 号要是 5 到 12 位数字' };
    let text = readConfigRaw();
    const existing = normalizeAccounts(parseConfig(text).doc);
    if (existing.some((a) => a.uin === qq)) return { ok: false, message: `配置里已经有 ${qq} 了` };
    if (existing.length >= 20) return { ok: false, message: '账号数超过 20 个，这个控制台不太适合再堆了' };

    let hp = httpPort ? Number(httpPort) : null;
    let wp = wsPort ? Number(wsPort) : null;
    if (!hp || !wp) {
      const pair = await pickPortPair(text);
      if (!hp) hp = pair[0];
      if (!wp) wp = pair[1];
    }
    if (hp === wp) return { ok: false, message: 'HTTP 端口和 WS 端口不能一样' };
    const used = new Set(tomlEdit.collectPorts(text));
    if (used.has(hp)) return { ok: false, message: `HTTP 端口 ${hp} 已经被配置里的账号占用` };
    if (used.has(wp)) return { ok: false, message: `WS 端口 ${wp} 已经被配置里的账号占用` };
    if (!(await isPortFree(hp))) return { ok: false, message: `HTTP 端口 ${hp} 已经被别的程序占着` };
    if (!(await isPortFree(wp))) return { ok: false, message: `WS 端口 ${wp} 已经被别的程序占着` };

    const given = token && String(token).trim() ? String(token).trim() : '';
    const secret = given || `napuketto_${crypto.randomBytes(9).toString('hex')}`;

    text = tomlEdit.appendAccount(text, { uin: qq, token: secret, httpPort: hp, wsPort: wp });
    const result = await commitConfig(text);
    if (!result.ok) return result;
    pushLog(qq, `[${nowTime()}] INFO (desktop/${process.pid}): 已加入配置，HTTP ${hp} / WS ${wp}`);
    broadcast('state:changed', collectState());
    return { ...result, uin: qq, token: secret, httpPort: hp, wsPort: wp };
  } catch (error) {
    return { ok: false, message: error.message };
  }
});

ipcMain.handle('cfg:removeAccount', async (_e, { uin, deleteData = false, replacementUin = '' } = {}) => {
  try {
    const qq = String(uin ?? '').trim();
    if (!qq) return { ok: false, message: '没给 QQ 号' };

    let text = readConfigRaw();
    const existing = normalizeAccounts(parseConfig(text).doc);
    if (!existing.some((a) => a.uin === qq)) return { ok: false, message: `配置里没有 ${qq}` };

    // Napuketto 的校验器要求至少一个账号，所以删最后一个时必须当场换个新号进来。
    const isLast = existing.length <= 1;
    let replacement = null;
    if (isLast) {
      const rep = String(replacementUin ?? '').trim();
      if (!/^\d{5,12}$/.test(rep)) {
        return { ok: false, message: '这是配置里最后一个账号。Napuketto 要求至少保留一个，请在弹窗里填个新号一起换掉' };
      }
      if (existing.some((a) => a.uin === rep)) return { ok: false, message: `配置里已经有 ${rep} 了` };
      const pair = await pickPortPair(text);
      if (!(await isPortFree(pair[0])) || !(await isPortFree(pair[1]))) {
        return { ok: false, message: `端口 ${pair[0]}/${pair[1]} 刚好被抢占，再点一次试试` };
      }
      const secret = `napuketto_${crypto.randomBytes(9).toString('hex')}`;
      text = tomlEdit.appendAccount(text, { uin: rep, token: secret, httpPort: pair[0], wsPort: pair[1] });
      replacement = { uin: rep, token: secret, httpPort: pair[0], wsPort: pair[1] };
    }

    // 自己拉起来的先停掉；别人占着的，不替用户强杀。
    const st = ensureRuntime(qq);
    if (st.child && st.child.exitCode === null) {
      stopAccount(qq);
      let guard = 0;
      while (st.child && st.child.exitCode === null && guard < 20) {
        await sleep(400);
        guard += 1;
      }
      if (st.child && st.child.exitCode === null) return { ok: false, message: '这个账号停不下来，先手动处理进程再来删' };
    } else if (foreignOwner(qq)) {
      const owner = foreignOwner(qq);
      return { ok: false, message: `这个账号被外部进程占着（PID ${owner.pid}），先停掉它再删` };
    }

    text = tomlEdit.removeAccount(text, qq);
    const result = await commitConfig(text);
    if (!result.ok) return result;

    let dataNote = '';
    if (deleteData) {
      const dir = accountDir(qq);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        dataNote = '，数据目录也删了';
      } catch (error) {
        dataNote = `，但数据目录没删掉：${error.message}`;
      }
    }
    runtime.delete(qq);
    broadcast('state:changed', collectState());
    if (replacement) {
      return {
        ...result,
        uin: qq,
        replacement,
        message: `已用 ${replacement.uin} 换掉 ${qq}${dataNote}。HTTP ${replacement.httpPort} / WS ${replacement.wsPort}，令牌 ${replacement.token}`,
      };
    }
    return { ...result, uin: qq, message: `已从配置里删掉 ${qq}${dataNote}` };
  } catch (error) {
    return { ok: false, message: error.message };
  }
});

ipcMain.handle('cfg:patchAccount', async (_e, { uin, patch } = {}) => {
  try {
    const qq = String(uin ?? '').trim();
    if (!qq) return { ok: false, message: '没给 QQ 号' };
    const source = patch ?? {};
    let text = readConfigRaw();
    const existing = normalizeAccounts(parseConfig(text).doc);
    if (!existing.some((a) => a.uin === qq)) return { ok: false, message: `配置里没有 ${qq}` };

    const clean = {};
    if (source.token !== undefined) {
      const token = String(source.token).trim();
      if (!token) return { ok: false, message: '令牌不能是空的，客户端会连不上' };
      clean.token = token;
    }
    if (source.heartbeatInterval !== undefined && source.heartbeatInterval !== null && source.heartbeatInterval !== '') {
      const hb = Number(source.heartbeatInterval);
      if (!Number.isFinite(hb) || hb < 0) return { ok: false, message: '心跳间隔要填 0 或正整数（毫秒）' };
      clean.heartbeatInterval = Math.trunc(hb);
    }
    if (source.reportSelfMessage !== undefined) clean.reportSelfMessage = Boolean(source.reportSelfMessage);
    if (source.messagePostFormat !== undefined) {
      const fmt = String(source.messagePostFormat);
      if (fmt !== 'array' && fmt !== 'string') return { ok: false, message: '消息格式只能是 array 或 string' };
      clean.messagePostFormat = fmt;
    }

    const taken = new Set(
      existing.filter((a) => a.uin !== qq).flatMap((a) => [a.httpPort, a.wsPort]).filter((p) => p !== null && p !== undefined),
    );
    if (source.httpPort !== undefined && source.httpPort !== null && source.httpPort !== '') {
      const port = Number(source.httpPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, message: 'HTTP 端口要在 1 到 65535 之间' };
      if (taken.has(port)) return { ok: false, message: `HTTP 端口 ${port} 被别的账号占着` };
      clean.httpPort = port;
    }
    if (source.wsPort !== undefined && source.wsPort !== null && source.wsPort !== '') {
      const port = Number(source.wsPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, message: 'WS 端口要在 1 到 65535 之间' };
      if (taken.has(port)) return { ok: false, message: `WS 端口 ${port} 被别的账号占着` };
      if (clean.httpPort !== undefined && clean.httpPort === port) return { ok: false, message: 'HTTP 和 WS 端口不能相同' };
      clean.wsPort = port;
    }
    if (source.httpEnabled !== undefined) clean.httpEnabled = Boolean(source.httpEnabled);
    if (source.wsEnabled !== undefined) clean.wsEnabled = Boolean(source.wsEnabled);
    if (source.enabled !== undefined) clean.enabled = Boolean(source.enabled);

    text = tomlEdit.patchAccount(text, qq, clean);
    const result = await commitConfig(text);
    if (!result.ok) return result;

    // 端口、令牌、心跳这些在进程启动时读，改完必须重启才生效。
    const needsRestart = ['token', 'heartbeatInterval', 'messagePostFormat', 'httpPort', 'wsPort', 'httpEnabled', 'wsEnabled'].some(
      (key) => clean[key] !== undefined,
    );
    pushLog(qq, `[${nowTime()}] INFO (desktop/${process.pid}): 配置已更新${needsRestart ? '，重启后生效' : ''}`);
    broadcast('state:changed', collectState());
    const onlyEnabled = clean.enabled !== undefined && !needsRestart;
    return {
      ...result,
      uin: qq,
      needsRestart,
      message: onlyEnabled
        ? clean.enabled
          ? '已标记为自动运行，下次启动桌面端或 Napuketto 时自动拉起'
          : '已取消自动运行，下次启动不会再自动拉起（当前进程不受影响）'
        : `已保存${needsRestart ? '，重启这个账号后生效' : ''}`,
    };
  } catch (error) {
    return { ok: false, message: error.message };
  }
});

ipcMain.handle('action:call', (_e, { uin, action, params }) => callAction(uin, action, params));

ipcMain.handle('app:pickDataDir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
});

ipcMain.handle('app:quit', () => {
  quitting = true;
  app.quit();
});

// ── 启动 ──────────────────────────────────────────────────────────────────────

app.setAppUserModelId('com.napuketto.desktop');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();
    createTray();
    // 注册表里的开机项每次启动都跟设置对齐，防止手动改过之后不一致。
    try {
      applyLoginItem(settings.launchAtLogin);
    } catch {
      /* 没有写注册表权限时不影响使用 */
    }
    setInterval(() => {
      if (mainWindow && mainWindow.isVisible()) broadcast('state:changed', collectState());
    }, 3000);
    setInterval(pollQr, 1500);
    // 等窗口就绪再拉账号，前端才好提示。
    setTimeout(async () => {
      try {
        const result = await autoStartOnLaunch();
        broadcast('launch:autoStart', result);
        broadcast('state:changed', collectState());
      } catch {
        /* 自动拉起失败不阻塞界面 */
      }
    }, 1500);
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', (event) => {
    // 本条只管“桌面端自己拉起的号”：supervisor 托管的号不归桌面端，退出不影响它们。
    // 不收拾自己拉起的号的话，程序一退它们就成孤儿，下次启动又会被当成外部实例，两边打架。
    const own = collectState().accounts.filter((a) => a.ownedByApp && a.running);
    if (!quitting && own.length) {
      event.preventDefault();
      quitting = true;
      (async () => {
        for (const acc of own) {
          stopAccount(acc.uin, { quiet: true });
        }
        const began = Date.now();
        while (Date.now() - began < 12000) {
          await sleep(400);
          const alive = collectState().accounts.filter((a) => a.ownedByApp && a.running);
          if (!alive.length) break;
        }
        app.exit(0);
      })();
      return;
    }
    quitting = true;
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      // 留驻托盘
    }
  });
}

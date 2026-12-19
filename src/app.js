'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const SAMPLES = {
  get_login_info: {},
  get_status: {},
  get_version_info: {},
  get_friend_list: {},
  get_group_list: {},
  get_group_info: { group_id: 369050673 },
  get_stranger_info: { user_id: 10001 },
  send_private_msg: { user_id: 10001, message: [{ type: 'text', data: { text: '来自控制台的测试消息' } }] },
  send_group_msg: { group_id: 10002, message: [{ type: 'text', data: { text: '来自控制台的测试消息' } }] },
  get_friend_msg_history: { user_id: 10001, count: 5 },
  get_group_msg_history: { group_id: 10002, count: 5 },
};

const state = {
  snapshot: null,
  logs: [],
  logUin: null,
  logLevel: 'ALL',
  logSearch: '',
  autoscroll: true,
  rawLoaded: false,
};

// ── 小工具 ────────────────────────────────────────────────────────────────────

function toast(text, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s, transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ── 标签页 ────────────────────────────────────────────────────────────────────

$$('.tab').forEach((tab) => {
  tab.addEventListener('click', async () => {
    $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    const name = tab.dataset.tab;
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${name}`));
    if (name === 'config') {
      buildConfigForm(state.snapshot ?? (await window.nap.state()));
      if (!state.rawLoaded) loadRawConfig();
    }
    if (name === 'logs') renderLogs();
    if (name === 'settings') loadLaunchSettings();
  });
});

// ── 状态渲染 ──────────────────────────────────────────────────────────────────

async function refreshState() {
  const snapshot = await window.nap.state();
  applyState(snapshot);
}

function applyState(snapshot) {
  state.snapshot = snapshot;
  if (snapshot.error) {
    $('#banner').hidden = false;
    $('#banner').innerHTML = '';
    $('#banner').appendChild(el('span', '', snapshot.error));
  } else {
    $('#brand-sub').textContent = snapshot.settings.dataDir;
  }
  renderBanner(snapshot);
  renderCards(snapshot);
  syncActionAccounts(snapshot);
  // 登录已经成功的号，二维码卡片别继续挂着（事件丢了也能收）。
  for (const uin of [...qrCards.keys()]) {
    const acc = (snapshot.accounts ?? []).find((a) => a.uin === uin);
    if (!acc) closeQr(uin);
    else if (acc.loginState === 'logged_in') closeQr(uin);
  }
  if ($('#panel-settings').classList.contains('active')) renderLaunchAccounts(snapshot);
}

let bannerDismissedSig = null;

function renderBanner(snapshot) {
  const banner = $('#banner');
  const sup = snapshot.supervisor;
  const ownedCount = (snapshot.accounts ?? []).filter((a) => a.ownedByApp).length;
  const externalCount = (snapshot.accounts ?? []).filter((a) => a.external).length;
  const sig = `${sup?.pid ?? 0}|${externalCount}`;
  if (bannerDismissedSig !== null && bannerDismissedSig !== sig) bannerDismissedSig = null;

  if (sup && sup.alive && externalCount > 0) {
    if (bannerDismissedSig === sig) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    banner.innerHTML = '';
    banner.appendChild(el('span', '', `检测到外部实例：supervisor ${sup.pid}，另有 ${externalCount} 个账号被别的进程占着。本应用要接管得先把它们停掉。`));
    const btn = el('button', 'btn small primary', '接管：停掉再接管');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '正在停…';
      const result = await window.nap.takeoverAll();
      if (!result.ok) {
        toast(result.message || '接管失败', 'bad');
        btn.disabled = false;
        btn.textContent = '接管：停掉再接管';
        refreshState();
        return;
      }
      const failed = (result.results ?? []).filter((r) => !r.ok);
      toast(failed.length ? `接管完成，${failed.length} 个号没起来` : '接管完成，账号现在归桌面端管', failed.length ? 'bad' : 'ok');
      setTimeout(refreshState, 800);
    });
    banner.appendChild(btn);
    const close = el('button', 'btn ghost small banner-close', '×');
    close.title = '先收起这条提示';
    close.addEventListener('click', () => {
      bannerDismissedSig = sig;
      banner.hidden = true;
    });
    banner.appendChild(close);
  } else if (externalCount > 0) {
    if (bannerDismissedSig === sig) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    banner.innerHTML = '';
    banner.appendChild(el('span', '', `有 ${externalCount} 个账号正被外部进程占用，本应用只能看不能控。`));
  } else if (snapshot.error) {
    bannerDismissedSig = null;
    banner.hidden = false;
  } else {
    bannerDismissedSig = null;
    banner.hidden = true;
  }
}

const LOGIN_LABEL = {
  starting: { cls: 'warn', text: '登录中' },
  waiting_scan: { cls: 'warn', text: '等待扫码' },
  scanned: { cls: 'warn', text: '已扫码' },
  failed: { cls: 'warn', text: '登录失败' },
  logged_in: { cls: 'on', text: '在线' },
};

function statusOf(acc) {
  if (acc.running && acc.external && acc.loginState === 'logged_in') return { cls: 'on', text: '在线·外部' };
  if (acc.running && acc.loginState && LOGIN_LABEL[acc.loginState]) return LOGIN_LABEL[acc.loginState];
  if (acc.running && acc.external) return { cls: 'warn', text: '外部实例' };
  if (acc.running) return { cls: 'on', text: acc.starting ? '启动中' : '运行中' };
  if (acc.stopping) return { cls: 'warn', text: '停止中' };
  if (acc.lastExitCode !== null && acc.lastExitCode !== undefined && acc.lastExitCode !== 0) {
    return { cls: 'off', text: `已退出 ${acc.lastExitCode}` };
  }
  return { cls: 'off', text: '已停止' };
}

const QR_STATES = ['waiting_scan', 'scanned', 'failed'];

let cardsSig = '';

function renderCards(snapshot) {
  const wrap = $('#accounts');
  const accounts = snapshot.accounts ?? [];
  $('#accounts-empty').hidden = accounts.length > 0;
  // 每 3 秒一次的广播会重排卡片，把正在点的按钮冲掉；内容没变就跳过重建。
  const sig = accounts
    .map((a) => [a.uin, a.running, a.pid, a.loginState, a.enabled, a.starting, a.stopping, a.lastExitCode, statusOf(a).text].join(':'))
    .join('|');
  if (sig === cardsSig && wrap.childElementCount) return;
  cardsSig = sig;
  wrap.innerHTML = '';

  for (const acc of accounts) {
    const st = statusOf(acc);
    const card = el('div', `card${acc.running ? ' running' : ''}${acc.external ? ' external' : ''}`);

    const head = el('div', 'card-head');
    const img = document.createElement('img');
    img.className = 'avatar';
    img.src = `https://q1.qlogo.cn/g?b=qq&nk=${acc.uin}&s=100`;
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.removeAttribute('src');
      img.style.background = '#1c2434';
    });
    head.appendChild(img);

    const idBox = el('div', 'card-id');
    idBox.appendChild(el('div', 'uin', acc.uin || '（未填 QQ 号）'));
    const protocols = acc.protocols.length ? acc.protocols.join(' / ') : '未启用任何协议';
    idBox.appendChild(el('div', 'meta', protocols));
    head.appendChild(idBox);

    const badge = el('div', `status ${st.cls}`);
    badge.appendChild(el('span', 'dot'));
    badge.appendChild(el('span', '', st.text));
    head.appendChild(badge);
    card.appendChild(head);

    const chips = el('div', 'chips-row');
    if (acc.hasOneBot) {
      chips.appendChild(el('span', `tag ${acc.httpEnabled ? 'ok' : 'off'}`, acc.httpPort ? `HTTP ${acc.httpPort}` : 'HTTP 未配'));
      chips.appendChild(el('span', `tag ${acc.wsEnabled ? 'ok' : 'off'}`, acc.wsPort ? `WS ${acc.wsPort}` : 'WS 未配'));
    } else {
      chips.appendChild(el('span', 'tag off', 'OneBot 11 未启用'));
    }
    if (acc.loginState === 'waiting_scan') chips.appendChild(el('span', 'tag warn', '等待扫码'));
    else if (acc.loginState === 'scanned') chips.appendChild(el('span', 'tag ok', '已扫码，等确认'));
    else if (acc.loginState === 'failed') chips.appendChild(el('span', 'tag warn', '登录失败'));
    else if (acc.loginState === 'logged_in') chips.appendChild(el('span', 'tag ok', '已登录'));
    if (acc.enabled === false) chips.appendChild(el('span', 'tag off', '不自动运行'));
    card.appendChild(chips);

    const actions = el('div', 'card-actions');
    if (acc.running && acc.ownedByApp) {
      const stopBtn = el('button', 'btn danger small', '停止');
      stopBtn.addEventListener('click', async () => {
        stopBtn.disabled = true;
        const r = await window.nap.stop(acc.uin);
        if (!r.ok) toast(r.message || '停止失败', 'bad');
        setTimeout(refreshState, 600);
      });
      actions.appendChild(stopBtn);
    } else {
      const startBtn = el('button', 'btn primary small', acc.external ? '接管启动' : '启动');
      startBtn.addEventListener('click', async () => {
        startBtn.disabled = true;
        if (acc.external) {
          startBtn.textContent = '正在停…';
          const r = await window.nap.takeover(acc.uin);
          if (!r.ok) toast(r.message || '接管失败', 'bad');
          else toast(`已接管 ${acc.uin}（supervisor 那边整个退出了，别的号要一起重新拉）`, 'ok');
          setTimeout(refreshState, 800);
          return;
        }
        const r = await window.nap.start(acc.uin);
        if (!r.ok) toast(r.message || '启动失败', 'bad');
        else toast(`已启动 ${acc.uin}`, 'ok');
        setTimeout(refreshState, 800);
      });
      actions.appendChild(startBtn);
    }

    const restartBtn = el('button', 'btn ghost small', '重启');
    restartBtn.addEventListener('click', async () => {
      restartBtn.disabled = true;
      const r = await window.nap.restart(acc.uin);
      if (!r.ok) toast(r.message || '重启失败', 'bad');
      setTimeout(refreshState, 900);
    });
    actions.appendChild(restartBtn);

    if (acc.qrAvailable || QR_STATES.includes(acc.loginState)) {
      const qrBtn = el('button', 'btn ghost small', '二维码');
      qrBtn.addEventListener('click', async () => {
        const r = await window.nap.qr(acc.uin);
        if (r.ok) showQr(acc.uin, r.dataUrl);
        else toast(r.message || '没有二维码', 'bad');
      });
      actions.appendChild(qrBtn);
    }

    const autoBtn = el('button', 'btn ghost small', acc.enabled === false ? '自启：关' : '自启：开');
    autoBtn.title = acc.enabled === false ? '点一下改为随机启动' : '点一下改为不随机启动';
    autoBtn.addEventListener('click', async () => {
      autoBtn.disabled = true;
      const next = acc.enabled === false;
      const r = await window.nap.patchAccount({ uin: acc.uin, patch: { enabled: next } });
      if (!r.ok) toast(r.message || '保存失败', 'bad');
      else toast(r.message || `已${next ? '开启' : '关闭'} ${acc.uin} 的自动运行`, 'ok');
      await refreshState();
    });
    actions.appendChild(autoBtn);

    const logBtn = el('button', 'btn ghost small', '日志');
    logBtn.addEventListener('click', () => {
      state.logUin = acc.uin;
      $$('.tab').find((t) => t.dataset.tab === 'logs')?.click();
      renderLogAccountChips();
      renderLogs();
    });
    actions.appendChild(logBtn);

    card.appendChild(actions);

    const foot = el('div', 'card-foot');
    foot.appendChild(el('span', '', `PID ${acc.pid ?? '—'}`));
    if (acc.selfHostPid) foot.appendChild(el('span', '', `内核 ${acc.selfHostPid}`));
    foot.appendChild(el('span', '', `重启 ${acc.restartCount}`));
    card.appendChild(foot);

    card.classList.add('clickable');
    card.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      openDetail(acc);
    });

    wrap.appendChild(card);
  }
}

// ── 二维码弹窗 ────────────────────────────────────────────────────────────────

// 一个号一张卡，多个号同时要扫码就并排摆开；登录成功或码过期自己消失。
const qrCards = new Map();
const QR_MAX_AGE_MS = 5 * 60 * 1000;

function renderQrStack() {
  const modal = $('#qr-modal');
  modal.hidden = qrCards.size === 0;
}

function showQr(uin, dataUrl) {
  const stack = $('#qr-stack');
  let entry = qrCards.get(uin);
  if (!entry) {
    const card = el('div', 'modal-card qr-card');
    const close = el('button', 'modal-close', '×');
    close.addEventListener('click', () => closeQr(uin));
    card.appendChild(close);
    card.appendChild(el('h3', '', `${uin} 扫码登录`));
    card.appendChild(el('p', 'hint', '用手机 QQ 扫这个码。登录成功后这张卡会自动消失。'));
    const wrap = el('div', 'qr-wrap');
    const img = document.createElement('img');
    img.alt = `${uin} 的登录二维码`;
    wrap.appendChild(img);
    card.appendChild(wrap);
    const open = el('button', 'btn ghost', '打开二维码文件所在目录');
    open.addEventListener('click', () => window.nap.openPath('data'));
    card.appendChild(open);
    stack.appendChild(card);
    entry = { card, img, addedAt: Date.now() };
    qrCards.set(uin, entry);
  }
  entry.img.src = dataUrl;
  entry.addedAt = Date.now();
  renderQrStack();
}

function closeQr(uin) {
  const entry = qrCards.get(uin);
  if (!entry) return;
  entry.card.remove();
  qrCards.delete(uin);
  renderQrStack();
}

// 兜底：码五分钟没人扫就自己收起，卡片上的「二维码」按钮还能重新叫出来。
setInterval(() => {
  const now = Date.now();
  for (const [uin, entry] of qrCards) {
    if (now - entry.addedAt > QR_MAX_AGE_MS) closeQr(uin);
  }
}, 30000);

window.nap.onQr(({ uin, dataUrl }) => {
  showQr(uin, dataUrl);
  toast(`${uin} 需要扫码登录，二维码已弹出`);
});

window.nap.onQrCleared(({ uin }) => {
  closeQr(uin);
  toast(`${uin} 登录成功`, 'ok');
  refreshState();
});

window.nap.onLoginState(({ uin, state: next, relogin }) => {
  if (relogin) toast(`${uin} 掉线了，正在重新登录，二维码马上弹出`, 'warn');
  if (next === 'failed') toast(`${uin} 登录失败或二维码过期`, 'bad');
  refreshState();
});

// ── 日志 ──────────────────────────────────────────────────────────────────────

window.nap.onLog((line) => {
  state.logs.push(line);
  if (state.logs.length > 4000) state.logs.splice(0, state.logs.length - 4000);
  if (passesFilter(line)) appendLogLine(line);
});

function logLineUin(line) {
  return line.uin ?? null;
}

function passesFilter(line) {
  if (state.logUin && String(logLineUin(line)) !== String(state.logUin)) return false;
  if (state.logLevel !== 'ALL') {
    const lv = line.level ?? 'INFO';
    if (state.logLevel === 'ERROR' ? !['ERROR', 'FATAL'].includes(lv) : lv !== state.logLevel) return false;
  }
  if (state.logSearch) {
    const hay = `${line.text ?? ''} ${line.module ?? ''}`.toLowerCase();
    if (!hay.includes(state.logSearch.toLowerCase())) return false;
  }
  return true;
}

function makeLogNode(line) {
  const row = el('div', `logline ${line.level ?? 'INFO'}`);
  row.appendChild(el('span', 't', line.time || fmtTime(line.at)));
  row.appendChild(el('span', 'lv', line.level ?? 'INFO'));
  row.appendChild(el('span', 'uin', line.uin ?? ''));
  row.appendChild(el('span', 'msg', line.text ?? ''));
  return row;
}

function appendLogLine(line) {
  const view = $('#logview');
  view.appendChild(makeLogNode(line));
  while (view.childElementCount > 1200) view.removeChild(view.firstChild);
  if (state.autoscroll) view.scrollTop = view.scrollHeight;
}

function renderLogs() {
  const view = $('#logview');
  view.innerHTML = '';
  const matched = state.logs.filter(passesFilter).slice(-1200);
  const frag = document.createDocumentFragment();
  for (const line of matched) frag.appendChild(makeLogNode(line));
  view.appendChild(frag);
  if (state.autoscroll) view.scrollTop = view.scrollHeight;
}

function renderLogAccountChips() {
  const wrap = $('#log-account-chips');
  wrap.innerHTML = '';
  const all = el('button', `chip${state.logUin === null ? ' on' : ''}`, '全部账号');
  all.addEventListener('click', () => {
    state.logUin = null;
    renderLogAccountChips();
    renderLogs();
  });
  wrap.appendChild(all);
  for (const acc of state.snapshot?.accounts ?? []) {
    const chip = el('button', `chip${state.logUin === acc.uin ? ' on' : ''}`, acc.uin);
    chip.addEventListener('click', () => {
      state.logUin = acc.uin;
      renderLogAccountChips();
      renderLogs();
    });
    wrap.appendChild(chip);
  }
}

$$('#log-level-chips .chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    state.logLevel = chip.dataset.level;
    $$('#log-level-chips .chip').forEach((c) => c.classList.toggle('on', c === chip));
    renderLogs();
  });
});

$('#log-search').addEventListener('input', (e) => {
  state.logSearch = e.target.value.trim();
  renderLogs();
});
$('#log-autoscroll').addEventListener('change', (e) => {
  state.autoscroll = e.target.checked;
  if (state.autoscroll) {
    const view = $('#logview');
    view.scrollTop = view.scrollHeight;
  }
});
$('#btn-log-clear').addEventListener('click', () => {
  state.logs = [];
  renderLogs();
});

// ── 配置 ──────────────────────────────────────────────────────────────────────

function buildConfigForm(snapshot) {
  const wrap = $('#config-form');
  wrap.innerHTML = '';
  const accounts = snapshot.accounts ?? [];
  if (!accounts.length) {
    wrap.appendChild(el('p', 'hint', '配置里没有账号。'));
    return;
  }
  for (const acc of accounts) {
    const block = el('div', 'account-block');
    const head = el('div', 'head');
    head.appendChild(el('span', '', acc.uin));
    head.appendChild(el('span', 'muted', acc.protocols.join(' / ') || '无协议'));
    block.appendChild(head);

    const row1 = el('div', 'grid2');
    const tokenWrap = el('div', 'form-row');
    tokenWrap.appendChild(el('label', '', 'OneBot token'));
    const tokenInput = document.createElement('input');
    tokenInput.className = 'input';
    tokenInput.dataset.field = 'token';
    tokenInput.dataset.uin = acc.uin;
    tokenInput.value = acc.token ?? '';
    tokenWrap.appendChild(tokenInput);
    row1.appendChild(tokenWrap);

    const portWrap = el('div', 'form-row');
    portWrap.appendChild(el('label', '', 'HTTP 端口'));
    const httpInput = document.createElement('input');
    httpInput.className = 'input';
    httpInput.type = 'number';
    httpInput.dataset.field = 'httpPort';
    httpInput.dataset.uin = acc.uin;
    httpInput.value = acc.httpPort ?? '';
    portWrap.appendChild(httpInput);
    row1.appendChild(portWrap);
    block.appendChild(row1);

    const row2 = el('div', 'grid2');
    const wsWrap = el('div', 'form-row');
    wsWrap.appendChild(el('label', '', 'WS 端口'));
    const wsInput = document.createElement('input');
    wsInput.className = 'input';
    wsInput.type = 'number';
    wsInput.dataset.field = 'wsPort';
    wsInput.dataset.uin = acc.uin;
    wsInput.value = acc.wsPort ?? '';
    wsWrap.appendChild(wsInput);
    row2.appendChild(wsWrap);

    const toggleWrap = el('div', 'form-row');
    toggleWrap.appendChild(el('label', '', '启用'));
    const toggles = el('div', 'inline');
    const httpCheck = document.createElement('label');
    httpCheck.className = 'check';
    const httpBox = document.createElement('input');
    httpBox.type = 'checkbox';
    httpBox.checked = Boolean(acc.httpEnabled);
    httpBox.dataset.field = 'httpEnabled';
    httpBox.dataset.uin = acc.uin;
    httpCheck.appendChild(httpBox);
    httpCheck.appendChild(document.createTextNode('HTTP'));
    const wsCheck = document.createElement('label');
    wsCheck.className = 'check';
    const wsBox = document.createElement('input');
    wsBox.type = 'checkbox';
    wsBox.checked = Boolean(acc.wsEnabled);
    wsBox.dataset.field = 'wsEnabled';
    wsBox.dataset.uin = acc.uin;
    wsCheck.appendChild(wsBox);
    wsCheck.appendChild(document.createTextNode('WS'));
    toggles.appendChild(httpCheck);
    toggles.appendChild(wsCheck);
    toggleWrap.appendChild(toggles);
    row2.appendChild(toggleWrap);
    block.appendChild(row2);

    const actions = el('div', 'block-actions');
    const delBtn = document.createElement('button');
    delBtn.className = 'btn ghost small';
    delBtn.textContent = '删除这个账号';
    delBtn.addEventListener('click', () => openDeleteModal(acc));
    actions.appendChild(delBtn);
    block.appendChild(actions);

    wrap.appendChild(block);
  }
  $('#cfg-dataDir').value = snapshot.settings.dataDir ?? '';
}

$('#btn-save-form').addEventListener('click', async () => {
  const out = $('#form-result');
  const accounts = {};
  $$('#config-form [data-field]').forEach((input) => {
    const uin = input.dataset.uin;
    accounts[uin] = accounts[uin] ?? { uin };
    const field = input.dataset.field;
    if (input.type === 'checkbox') accounts[uin][field] = input.checked;
    else if (input.type === 'number') accounts[uin][field] = input.value === '' ? null : Number(input.value);
    else accounts[uin][field] = input.value;
  });
  const form = { accounts: Object.values(accounts), dataDir: $('#cfg-dataDir').value.trim() };
  out.hidden = false;
  out.className = 'result';
  out.textContent = '正在校验…';
  const r = await window.nap.saveConfigForm(form);
  out.className = `result ${r.ok ? 'ok' : 'bad'}`;
  out.textContent = r.ok ? `已保存。${r.message || ''}\n备份：${r.backup ?? '（无）'}\n重启对应账号后生效。` : `没保存：${r.message}`;
  if (r.ok) {
    state.rawLoaded = false;
    toast('配置已保存', 'ok');
    refreshState();
  } else {
    toast('配置校验没通过', 'bad');
  }
});

$('#btn-pick-dataDir').addEventListener('click', async () => {
  const dir = await window.nap.pickDataDir();
  if (dir) $('#cfg-dataDir').value = dir;
});

// ── 添加账号 ──────────────────────────────────────────────────────────────────

function openAddModal() {
  $('#add-uin').value = '';
  $('#add-token').value = '';
  $('#add-http').value = '';
  $('#add-ws').value = '';
  const out = $('#add-result');
  out.hidden = true;
  out.textContent = '';
  $('#add-modal').hidden = false;
  $('#add-uin').focus();
}

function closeAddModal() {
  $('#add-modal').hidden = true;
}

$('#btn-add-account').addEventListener('click', openAddModal);
$('#add-close').addEventListener('click', closeAddModal);
$('#add-cancel').addEventListener('click', closeAddModal);
$('#add-modal').addEventListener('click', (event) => {
  if (event.target.id === 'add-modal') closeAddModal();
});

$('#add-confirm').addEventListener('click', async () => {
  const out = $('#add-result');
  const payload = {
    uin: $('#add-uin').value.trim(),
    token: $('#add-token').value.trim(),
    httpPort: $('#add-http').value.trim() ? Number($('#add-http').value.trim()) : null,
    wsPort: $('#add-ws').value.trim() ? Number($('#add-ws').value.trim()) : null,
  };
  if (!/^\d{5,12}$/.test(payload.uin)) {
    out.hidden = false;
    out.className = 'result bad';
    out.textContent = 'QQ 号要填 5 到 12 位数字。';
    return;
  }
  out.hidden = false;
  out.className = 'result';
  out.textContent = '正在写配置…';
  const r = await window.nap.addAccount(payload);
  if (!r.ok) {
    out.className = 'result bad';
    out.textContent = r.message;
    return;
  }
  out.className = 'result ok';
  out.textContent = `已加入 ${r.uin}。令牌：${r.token}\nHTTP ${r.httpPort} / WS ${r.wsPort}`;
  toast(`${r.uin} 已加入配置`, 'ok');
  state.rawLoaded = false;
  await refreshState();
  setTimeout(closeAddModal, 1200);
});

// ── 账号详情（点卡片进二级配置）────────────────────────────────────────────────

let detailUin = null;

function openDetail(acc) {
  if (!acc) return;
  detailUin = acc.uin;
  const st = statusOf(acc);
  $('#detail-uin').textContent = acc.uin || '（未填 QQ 号）';
  const protocols = acc.protocols.length ? acc.protocols.join(' / ') : '未启用任何协议';
  $('#detail-meta').textContent = protocols;

  const avatar = $('#detail-avatar');
  avatar.src = `https://q1.qlogo.cn/g?b=qq&nk=${acc.uin}&s=100`;
  avatar.onerror = () => avatar.removeAttribute('src');

  const badge = $('#detail-status');
  badge.className = `status ${st.cls}`;
  badge.lastElementChild.textContent = st.text;

  $('#det-token').value = acc.token ?? '';
  $('#det-http').value = acc.httpPort ?? '';
  $('#det-ws').value = acc.wsPort ?? '';
  $('#det-http-on').checked = Boolean(acc.httpEnabled);
  $('#det-ws-on').checked = Boolean(acc.wsEnabled);
  $('#det-heartbeat').value = acc.heartbeatInterval ?? '';
  $('#det-format').value = acc.messagePostFormat === 'string' ? 'string' : 'array';
  $('#det-report').checked = Boolean(acc.reportSelfMessage);

  $('#detail-start').disabled = Boolean(acc.running);
  $('#detail-stop').disabled = !acc.running;
  $('#detail-restart').disabled = false;

  const out = $('#detail-result');
  out.hidden = true;
  out.className = 'result';
  out.textContent = '';

  $('#detail-modal').hidden = false;
}

function closeDetail() {
  $('#detail-modal').hidden = true;
  detailUin = null;
}

async function refreshDetailAfterAction() {
  if (!detailUin) return;
  await refreshState();
  const acc = (state.snapshot?.accounts ?? []).find((a) => a.uin === detailUin);
  if (acc) openDetail(acc);
  else closeDetail();
}

$('#detail-close').addEventListener('click', closeDetail);
$('#detail-cancel').addEventListener('click', closeDetail);
$('#detail-modal').addEventListener('click', (event) => {
  if (event.target.id === 'detail-modal') closeDetail();
});

$('#detail-start').addEventListener('click', async () => {
  const acc = (state.snapshot?.accounts ?? []).find((a) => a.uin === detailUin);
  const r = await window.nap.start(detailUin);
  if (!r.ok) toast(r.message || '启动失败', 'bad');
  else toast(acc?.external ? `已接管 ${detailUin}` : `已启动 ${detailUin}`, 'ok');
  setTimeout(refreshDetailAfterAction, 900);
});

$('#detail-stop').addEventListener('click', async () => {
  const r = await window.nap.stop(detailUin);
  if (!r.ok) toast(r.message || '停止失败', 'bad');
  setTimeout(refreshDetailAfterAction, 900);
});

$('#detail-restart').addEventListener('click', async () => {
  const r = await window.nap.restart(detailUin);
  if (!r.ok) toast(r.message || '重启失败', 'bad');
  setTimeout(refreshDetailAfterAction, 1200);
});

$('#detail-logs').addEventListener('click', () => {
  state.logUin = detailUin;
  closeDetail();
  $$('.tab').find((t) => t.dataset.tab === 'logs')?.click();
  renderLogAccountChips();
  renderLogs();
});

$('#detail-delete').addEventListener('click', () => {
  const acc = (state.snapshot?.accounts ?? []).find((a) => a.uin === detailUin);
  closeDetail();
  if (acc) openDeleteModal(acc);
});

$('#detail-save').addEventListener('click', async () => {
  if (!detailUin) return;
  const out = $('#detail-result');
  out.hidden = false;
  out.className = 'result';
  out.textContent = '正在校验…';
  const numOrNull = (value) => (value === '' ? null : Number(value));
  const r = await window.nap.patchAccount({
    uin: detailUin,
    patch: {
      token: $('#det-token').value,
      httpPort: numOrNull($('#det-http').value),
      wsPort: numOrNull($('#det-ws').value),
      httpEnabled: $('#det-http-on').checked,
      wsEnabled: $('#det-ws-on').checked,
      heartbeatInterval: numOrNull($('#det-heartbeat').value),
      messagePostFormat: $('#det-format').value,
      reportSelfMessage: $('#det-report').checked,
    },
  });
  if (!r.ok) {
    out.className = 'result bad';
    out.textContent = r.message;
    toast('配置没保存', 'bad');
    return;
  }
  out.className = 'result ok';
  out.textContent = `${r.message}。备份：${r.backup ?? '（无）'}`;
  toast(`${detailUin} 配置已保存`, 'ok');
  state.rawLoaded = false;
  await refreshState();
});



// ── 删除账号 ──────────────────────────────────────────────────────────────────

let pendingDelete = null;

function openDeleteModal(acc) {
  pendingDelete = acc.uin;
  const total = (state.snapshot?.accounts ?? []).length;
  $('#del-title').textContent = total <= 1 ? `换掉 ${acc.uin}？` : `删掉 ${acc.uin}？`;
  $('#del-replace-row').hidden = total > 1;
  $('#del-replacement').value = '';
  if (total <= 1) {
    $('#del-hint').textContent = acc.running
      ? '这是配置里最后一个账号。Napuketto 要求至少保留一个，填个新号当场替换；控制台会先停掉旧的。'
      : '这是配置里最后一个账号。Napuketto 要求至少保留一个，填个新号当场替换。';
  } else {
    $('#del-hint').textContent = acc.running
      ? '这个账号正在运行，控制台会先把它停掉，再从配置里移除。'
      : '只从 napuketto.toml 里移除，登录状态和数据目录都会留着。';
  }
  $('#del-data').checked = false;
  const out = $('#del-result');
  out.hidden = true;
  out.textContent = '';
  $('#del-modal').hidden = false;
}

function closeDeleteModal() {
  $('#del-modal').hidden = true;
  pendingDelete = null;
}

$('#del-close').addEventListener('click', closeDeleteModal);
$('#del-cancel').addEventListener('click', closeDeleteModal);
$('#del-modal').addEventListener('click', (event) => {
  if (event.target.id === 'del-modal') closeDeleteModal();
});

$('#del-confirm').addEventListener('click', async () => {
  if (!pendingDelete) return;
  const out = $('#del-result');
  out.hidden = false;
  out.className = 'result';
  out.textContent = '正在处理…';
  const uin = pendingDelete;
  const replacementUin = $('#del-replace-row').hidden ? '' : $('#del-replacement').value.trim();
  if (!$('#del-replace-row').hidden && !/^\d{5,12}$/.test(replacementUin)) {
    out.className = 'result bad';
    out.textContent = '请填 5 到 12 位数字的新 QQ 号。';
    return;
  }
  const r = await window.nap.removeAccount({ uin, deleteData: $('#del-data').checked, replacementUin });
  if (!r.ok) {
    out.className = 'result bad';
    out.textContent = r.message;
    return;
  }
  toast(r.replacement ? `${uin} 已换成 ${r.replacement.uin}` : `${uin} 已删除`, 'ok');
  state.rawLoaded = false;
  if (r.replacement) {
    out.className = 'result ok';
    out.textContent = r.message;
    await refreshState();
    setTimeout(closeDeleteModal, 2200);
    return;
  }
  closeDeleteModal();
  await refreshState();
});

async function loadRawConfig() {
  const r = await window.nap.configRaw();
  if (!r.ok) {
    toast(r.message, 'bad');
    return;
  }
  $('#cfg-raw').value = r.raw;
  $('#cfg-path').textContent = r.path;
  state.rawLoaded = true;
}

$('#btn-reload-raw').addEventListener('click', loadRawConfig);

$('#btn-validate').addEventListener('click', async () => {
  const out = $('#raw-result');
  out.hidden = false;
  out.className = 'result';
  out.textContent = '正在校验…';
  const r = await window.nap.validateConfig($('#cfg-raw').value);
  out.className = `result ${r.ok ? 'ok' : 'bad'}`;
  out.textContent = r.ok ? `校验通过。${r.message || ''}` : `校验失败：\n${r.message}`;
});

$('#btn-save-raw').addEventListener('click', async () => {
  const out = $('#raw-result');
  out.hidden = false;
  out.className = 'result';
  out.textContent = '正在校验…';
  const r = await window.nap.saveConfig($('#cfg-raw').value);
  out.className = `result ${r.ok ? 'ok' : 'bad'}`;
  out.textContent = r.ok ? `已保存。${r.message || ''}\n备份：${r.backup ?? '（无）'}\n重启对应账号后生效。` : `没保存：${r.message}`;
  if (r.ok) {
    toast('配置已保存', 'ok');
    refreshState();
  }
});

// ── 动作台 ────────────────────────────────────────────────────────────────────

function syncActionAccounts(snapshot) {
  const select = $('#act-uin');
  const usable = (snapshot.accounts ?? []).filter((a) => a.httpPort);
  const current = select.value;
  select.innerHTML = '';
  if (!usable.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '（没有配 HTTP 端口的账号）';
    select.appendChild(opt);
    return;
  }
  for (const acc of usable) {
    const opt = document.createElement('option');
    opt.value = acc.uin;
    opt.textContent = `${acc.uin}　HTTP ${acc.httpPort}${acc.running ? '　运行中' : '　已停止'}`;
    select.appendChild(opt);
  }
  if (current && usable.some((a) => a.uin === current)) select.value = current;
}

$('#act-preset').addEventListener('change', (e) => {
  const preset = e.target.value;
  $('#row-custom-action').hidden = preset !== '__custom__';
  if (preset !== '__custom__' && SAMPLES[preset]) {
    $('#act-params').value = JSON.stringify(SAMPLES[preset], null, 2);
  }
});

$('#btn-fill-sample').addEventListener('click', () => {
  const preset = $('#act-preset').value;
  const sample = preset === '__custom__' ? {} : SAMPLES[preset] ?? {};
  $('#act-params').value = JSON.stringify(sample, null, 2);
});

$('#btn-send-action').addEventListener('click', async () => {
  const uin = $('#act-uin').value;
  const preset = $('#act-preset').value;
  const action = preset === '__custom__' ? $('#act-custom').value.trim() : preset;
  const out = $('#act-result');
  if (!uin) return toast('先选一个账号', 'bad');
  if (!action) return toast('动作名不能空', 'bad');
  let params = {};
  const raw = $('#act-params').value.trim();
  if (raw) {
    try {
      params = JSON.parse(raw);
    } catch (error) {
      out.className = 'result mono bad';
      out.textContent = `参数不是合法 JSON：${error.message}`;
      return;
    }
  }
  out.className = 'result mono';
  out.textContent = `POST ${action} …`;
  const r = await window.nap.action({ uin, action, params });
  if (r.ok === false && r.message) {
    out.className = 'result mono bad';
    out.textContent = `${r.message}\n${r.url ?? ''}`;
    return;
  }
  out.className = `result mono ${String(r.data?.status ?? '').includes('ok') || r.status === 200 ? 'ok' : ''}`;
  out.textContent = `${r.url}\nHTTP ${r.status}　耗时 ${r.ms}ms\n\n${JSON.stringify(r.data, null, 2)}`;
});

// ── 全局按钮 ──────────────────────────────────────────────────────────────────

$('#btn-start-all').addEventListener('click', async () => {
  const r = await window.nap.startAll();
  const failed = r.filter((x) => !x.ok);
  toast(failed.length ? `启动 ${r.length - failed.length} 个，失败 ${failed.length} 个：${failed.map((f) => f.message).join('；')}` : `已拉起 ${r.length} 个账号`, failed.length ? 'bad' : 'ok');
  setTimeout(refreshState, 800);
});

$('#btn-stop-all').addEventListener('click', async () => {
  const r = await window.nap.stopAll();
  toast(`已发送停止指令：${r.length} 个账号`, 'ok');
  setTimeout(refreshState, 1500);
});

$('#btn-open-data').addEventListener('click', () => window.nap.openPath('data'));

// ── 启动 ──────────────────────────────────────────────────────────────────────

setInterval(() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  $('#clock').textContent = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}, 1000);

window.nap.onState((snapshot) => {
  applyState(snapshot);
  // 配置页正在编辑时别重建表单，否则会把用户正在改的输入框冲掉。
  if (!$('#panel-config').classList.contains('active')) buildConfigForm(snapshot);
});

(async function boot() {
  const snapshot = await window.nap.state();
  applyState(snapshot);
  buildConfigForm(snapshot);
  renderLogAccountChips();
  const live = await window.nap.logs({ limit: 400 });
  const history = live.length ? [] : await window.nap.bootstrapLogs({ limit: 200 });
  state.logs = history.concat(live);
  renderLogs();
  setInterval(refreshState, 4000);
  loadLaunchSettings();
})();

// ── 开机与自启 ────────────────────────────────────────────────────────────────

let launchAccountsSig = '';

function renderLaunchAccounts(snapshot) {
  const wrap = $('#set-accounts');
  const accounts = snapshot?.accounts ?? [];
  // 每次状态广播都重建会把手正在点的复选框冲掉，结构没变就跳过。
  const sig = accounts.map((a) => `${a.uin}:${a.running ? 1 : 0}:${a.enabled === false ? 0 : 1}`).join('|');
  if (sig === launchAccountsSig && wrap.childElementCount) return;
  launchAccountsSig = sig;
  wrap.innerHTML = '';
  if (!accounts.length) {
    wrap.appendChild(el('p', 'hint', '配置里还没有账号。'));
    return;
  }
  for (const acc of accounts) {
    const row = el('label', 'check');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = acc.enabled !== false;
    box.addEventListener('change', async () => {
      box.disabled = true;
      const r = await window.nap.patchAccount({ uin: acc.uin, patch: { enabled: box.checked } });
      box.disabled = false;
      if (!r.ok) {
        box.checked = !box.checked;
        toast(r.message || '保存失败', 'bad');
        return;
      }
      toast(r.message || '已保存', 'ok');
      await refreshState();
    });
    row.appendChild(box);
    row.appendChild(el('span', '', ` ${acc.uin}　${acc.running ? '运行中' : '已停止'}`));
    wrap.appendChild(row);
  }
}

async function loadLaunchSettings() {
  const info = await window.nap.launchInfo();
  $('#set-launch-at-login').checked = Boolean(info.launchAtLogin);
  $('#set-supervisor-on-launch').checked = Boolean(info.startSupervisorOnLaunch);
  const closePref = await window.nap.closePref();
  $('#set-minimize-to-tray').checked = Boolean(closePref.minimizeToTrayOnClose);
  const sup = info.supervisor ?? {};
  $('#set-supervisor-state').textContent = sup.alive
    ? `Napuketto 状态：正在运行，supervisor PID ${sup.pid}，托管 ${(sup.accounts ?? []).length} 个号`
    : 'Napuketto 状态：没在运行';
  const mismatch = Boolean(info.launchAtLogin) !== Boolean(info.registered);
  $('#set-result').hidden = !mismatch;
  if (mismatch) {
    $('#set-result').className = 'result bad';
    $('#set-result').textContent = `登录项登记状态和设置不一致（设置为${info.launchAtLogin ? '开' : '关'}，注册表里${info.registered ? '已登记' : '没登记'}）。改一次开关就会重新对齐。`;
  }
  renderLaunchAccounts(state.snapshot);
}

$('#set-launch-at-login').addEventListener('change', async (e) => {
  const r = await window.nap.setLaunchAtLogin(e.target.checked);
  if (!r.ok) return toast(r.message || '设置失败', 'bad');
  toast(r.launchAtLogin === r.registered ? `开机启动已${r.launchAtLogin ? '打开' : '关闭'}` : '设置已保存，但注册表没写成功，检查权限', r.launchAtLogin === r.registered ? 'ok' : 'bad');
  loadLaunchSettings();
});

$('#set-supervisor-on-launch').addEventListener('change', async (e) => {
  const r = await window.nap.setStartSupervisor(e.target.checked);
  if (!r.ok) return toast(r.message || '设置失败', 'bad');
  toast(r.startSupervisorOnLaunch ? '桌面端启动时会一起拉起 Napuketto' : '桌面端不再自动拉起 Napuketto', 'ok');
  loadLaunchSettings();
});

$('#set-minimize-to-tray').addEventListener('change', async (e) => {
  const r = await window.nap.setMinimizeToTray(e.target.checked);
  if (!r.ok) {
    e.target.checked = !e.target.checked;
    return toast(r.message || '设置失败', 'bad');
  }
  toast(
    r.minimizeToTrayOnClose ? '点关闭只收进托盘，程序继续在后台跑' : '点关闭会直接退出程序',
    r.minimizeToTrayOnClose ? 'ok' : 'warn',
  );
});

$('#btn-sup-start').addEventListener('click', async () => {
  const r = await window.nap.startSupervisor();
  if (!r.ok) return toast(r.message || '启动失败', 'bad');
  toast(r.already ? 'Napuketto 本来就在跑' : `已拉起 Napuketto，PID ${r.pid}`, 'ok');
  setTimeout(loadLaunchSettings, 1200);
  setTimeout(refreshState, 1500);
});

$('#btn-sup-stop').addEventListener('click', async () => {
  const r = await window.nap.stopSupervisor();
  if (!r.ok) return toast(r.message || '停止失败', 'bad');
  toast('已给 Napuketto 发停止信号', 'ok');
  setTimeout(loadLaunchSettings, 1500);
});

window.nap.onAutoStart((payload) => {
  if (!payload) return;
  if (payload.mode === 'supervisor') {
    if (payload.started) toast(`已自动拉起 Napuketto，PID ${payload.pid}`, 'ok');
    else if (payload.already) toast('Napuketto 已经在跑，跳过自动启动');
    else if (payload.message) toast(payload.message, 'bad');
    return;
  }
  const started = payload.started ?? [];
  if (started.length) toast(`已自动启动 ${started.length} 个号：${started.join('、')}`, 'ok');
});

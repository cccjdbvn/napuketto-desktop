'use strict';

// 对 napuketto.toml 做「文本级」编辑：只在目标块里改必要的那几行，
// 其它内容（注释、顺序、别人的账号）原样保留。
// 只认本项目的固定结构：每个账号一个 [[accounts]] 段，账号下按表分组。

const HEADER_ACCOUNTS = /^\[\[accounts\]\]$/;

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 找出某个 QQ 号所在的 [[accounts]] 段，返回行区间 [start, end)。 */
function findAccountRange(lines, uin) {
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (HEADER_ACCOUNTS.test(lines[i].trim())) starts.push(i);
  }
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
    for (let i = start; i < end; i += 1) {
      const m = /^\s*qq\s*=\s*"([^"]+)"/.exec(lines[i]);
      if (m && m[1] === uin) return { start, end };
    }
  }
  return null;
}

/** 在给定行区间里定位一张表，返回表体区间 [start, end)。 */
function findTableRange(lines, header, from, to) {
  const re = new RegExp('^' + escapeRe(header) + '$');
  for (let i = from; i < to; i += 1) {
    if (re.test(lines[i].trim())) {
      let j = i + 1;
      while (j < to && !lines[j].trim().startsWith('[')) j += 1;
      return { header: i, start: i + 1, end: j };
    }
  }
  return null;
}

/** 在表里把 key 改成 value；表里没有这行就插到表体开头。 */
function setKey(lines, header, key, value, from, to) {
  const range = findTableRange(lines, header, from, to);
  if (!range) return false;
  const re = new RegExp('^\\s*' + escapeRe(key) + '\\s*=');
  for (let i = range.start; i < range.end; i += 1) {
    if (re.test(lines[i])) {
      lines[i] = `${key} = ${value}`;
      return true;
    }
  }
  lines.splice(range.start, 0, `${key} = ${value}`);
  return true;
}

function ensureTable(lines, header, bodyLines, from, to) {
  const range = findTableRange(lines, header, from, to);
  if (range) return range;
  const insertAt = to;
  const block = ['', header, ...bodyLines];
  lines.splice(insertAt, 0, ...block);
  return { header: insertAt + 1, start: insertAt + 2, end: insertAt + 2 + bodyLines.length };
}

/** 把一段账号内容渲染成 TOML 文本块。 */
function renderAccountBlock(account) {
  const {
    uin,
    token = '',
    httpPort = null,
    wsPort = null,
    httpEnabled = true,
    wsEnabled = true,
    note = '',
  } = account;
  const out = [];
  out.push('[[accounts]]');
  out.push(`qq = "${uin}"${note ? `   # ${note}` : ''}`);
  out.push('enabled = true');
  out.push('');
  out.push('[accounts.onebot11]');
  out.push(`token = "${token}"`);
  out.push('heartbeatInterval = 3000');
  out.push('reportSelfMessage = false');
  out.push('messagePostFormat = "array"');
  if (httpPort !== null) {
    out.push('');
    out.push('[[accounts.onebot11.httpServers]]');
    out.push(`enabled = ${httpEnabled}`);
    out.push('host = "127.0.0.1"');
    out.push(`port = ${httpPort}`);
  }
  if (wsPort !== null) {
    out.push('');
    out.push('[[accounts.onebot11.wsServers]]');
    out.push(`enabled = ${wsEnabled}`);
    out.push('host = "127.0.0.1"');
    out.push(`port = ${wsPort}`);
  }
  return out.join('\n');
}

/** 追加一个账号（保留原文与注释）。 */
function appendAccount(raw, account) {
  const text = raw.replace(/\s*$/, '');
  const lines = text.split('\n');
  if (findAccountRange(lines, account.uin)) throw new Error(`配置里已经有 ${account.uin} 了`);
  const block = renderAccountBlock(account);
  return `${text}\n\n${block}\n`;
}

/** 删掉一个账号的整段。 */
function removeAccount(raw, uin) {
  const lines = raw.split('\n');
  const range = findAccountRange(lines, uin);
  if (!range) throw new Error(`配置里找不到 ${uin}`);
  // 往上吞掉紧挨着的空行和注释行，避免留下孤立的注释。
  let start = range.start;
  while (start > 0 && (lines[start - 1].trim() === '' || lines[start - 1].trim().startsWith('#'))) start -= 1;
  lines.splice(start, range.end - start);
  return lines
    .join('\n')
    .replace(/([^\n])\n(\[)/g, '$1\n\n$2')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s*$/, '\n');
}

/** [accounts.onebot11] 下的标量键。 */
const ONEBOT_SCALARS = {
  token: (v) => `"${String(v).replace(/"/g, '\\"')}"`,
  heartbeatInterval: (v) => String(Math.trunc(Number(v))),
  reportSelfMessage: (v) => String(Boolean(v)),
  messagePostFormat: (v) => `"${String(v).replace(/"/g, '\\"')}"`,
};

/** 改某个账号的若干字段。 */
function patchAccount(raw, uin, patch) {
  const lines = raw.split('\n');
  const range = findAccountRange(lines, uin);
  if (!range) throw new Error(`配置里找不到 ${uin}`);

  const { start, end } = range;

  if (patch.enabled !== undefined) {
    const re = /^\s*enabled\s*=/;
    let done = false;
    for (let i = start + 1; i < end; i += 1) {
      if (lines[i].trim().startsWith('[')) break;
      if (re.test(lines[i])) {
        lines[i] = `enabled = ${patch.enabled}`;
        done = true;
        break;
      }
    }
    if (!done) lines.splice(start + 1, 0, `enabled = ${patch.enabled}`);
  }

  for (const [key, render] of Object.entries(ONEBOT_SCALARS)) {
    if (patch[key] === undefined || patch[key] === null) continue;
    const fresh = findAccountRange(lines, uin);
    const ok = setKey(lines, '[accounts.onebot11]', key, render(patch[key]), fresh.start, fresh.end);
    if (!ok) {
      const again = findAccountRange(lines, uin);
      ensureTable(lines, '[accounts.onebot11]', [`${key} = ${render(patch[key])}`], again.start, again.end);
    }
  }

  const servers = [
    { header: '[[accounts.onebot11.httpServers]]', port: patch.httpPort, enabled: patch.httpEnabled },
    { header: '[[accounts.onebot11.wsServers]]', port: patch.wsPort, enabled: patch.wsEnabled },
  ];

  for (const item of servers) {
    if (item.port === undefined && item.enabled === undefined) continue;
    // 表可能因为前面的插入而位移，每轮重新定位。
    const fresh = findAccountRange(lines, uin);
    const table = findTableRange(lines, item.header, fresh.start, fresh.end);
    if (!table) {
      if (item.port === null || item.port === undefined) continue;
      ensureTable(
        lines,
        item.header,
        [`enabled = ${item.enabled ?? true}`, 'host = "127.0.0.1"', `port = ${item.port}`],
        fresh.start,
        fresh.end,
      );
      continue;
    }
    const f2 = findAccountRange(lines, uin);
    if (item.port !== undefined && item.port !== null) setKey(lines, item.header, 'port', String(item.port), f2.start, f2.end);
    if (item.enabled !== undefined) setKey(lines, item.header, 'enabled', String(item.enabled), f2.start, f2.end);
  }

  return lines.join('\n');
}

/** 改全局的顶格键，比如 dataDir。 */
function patchGlobal(raw, key, valueText) {
  const lines = raw.split('\n');
  const re = new RegExp('^\\s*' + escapeRe(key) + '\\s*=');
  // 只在第一个 [[accounts]] 之前找：顶格全局键都在那里。
  let boundary = lines.findIndex((line) => HEADER_ACCOUNTS.test(line.trim()));
  if (boundary < 0) boundary = lines.length;
  for (let i = 0; i < boundary; i += 1) {
    if (re.test(lines[i])) {
      lines[i] = `${key} = ${valueText}`;
      return lines.join('\n');
    }
  }
  lines.splice(boundary, 0, `${key} = ${valueText}`);
  return lines.join('\n');
}

/** 收集配置里用到的所有端口，自动分配时避开它们。 */
function collectPorts(raw) {
  const ports = [];
  const re = /^\s*port\s*=\s*(\d+)/;
  for (const line of raw.split('\n')) {
    const m = re.exec(line);
    if (m) ports.push(Number(m[1]));
  }
  return ports;
}

module.exports = { findAccountRange, appendAccount, removeAccount, patchAccount, patchGlobal, collectPorts, renderAccountBlock };

#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'leaderboard.json');
const BANNED_FILE = path.join(DATA_DIR, 'banned.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.error(`[admin] 读取失败 ${filePath}:`, err.message);
    return fallback;
  }
}

function saveJson(filePath, data) {
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function sortRecords(list) {
  list.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (a.updatedAt || 0) - (b.updatedAt || 0);
  });
  return list;
}

function formatTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC+8';
}

function printHelp() {
  console.log(`
Don't Roast Me 排行榜本地管理工具（无需重启服务，修改自动实时生效）

用法:
  node admin.js list [数量]          查看当前周榜（默认前 20 名）
  node admin.js remove <昵称或设备ID>  删除指定玩家成绩并刷新排名
  node admin.js ban <昵称或设备ID>     拉黑该设备并删除其成绩（后续提交静默丢弃）
  node admin.js unban <设备ID>         解除设备拉黑
  node admin.js banned                 查看已拉黑设备列表
`);
}

const [, , cmd, ...rest] = process.argv;
const arg = rest.join(' ').trim();

if (!cmd || cmd === 'help' || cmd === '-h' || cmd === '--help') {
  printHelp();
  process.exit(0);
}

if (cmd === 'list') {
  const limit = Math.max(1, Number(arg) || 20);
  const records = sortRecords(loadJson(DATA_FILE, []));
  const active = records.filter((r) => r.score > 0);
  console.log(`当前有分玩家: ${active.length} / 总注册设备: ${records.length}`);
  console.log('排名 | 分数 | 昵称           | 设备ID                               | 更新时间');
  console.log('-'.repeat(92));
  active.slice(0, limit).forEach((r, idx) => {
    const rank = String(idx + 1).padStart(2, ' ');
    const score = String(r.score).padStart(4, ' ');
    const name = String(r.name || '').padEnd(14, ' ');
    const dev = String(r.deviceId || '').padEnd(36, ' ');
    console.log(`#${rank}  | ${score} | ${name} | ${dev} | ${formatTime(r.updatedAt)}`);
  });
  process.exit(0);
}

if (cmd === 'remove') {
  if (!arg) {
    console.error('请提供要删除的昵称或设备ID，例如: node admin.js remove DeepSeek1214');
    process.exit(1);
  }
  const records = loadJson(DATA_FILE, []);
  const targetLower = arg.toLowerCase();
  const matched = records.filter(
    (r) =>
      String(r.name || '').toLowerCase() === targetLower ||
      String(r.deviceId || '').toLowerCase() === targetLower
  );
  if (matched.length === 0) {
    console.log(`未找到匹配 "${arg}" 的记录。`);
    process.exit(0);
  }
  const remaining = sortRecords(
    records.filter(
      (r) =>
        String(r.name || '').toLowerCase() !== targetLower &&
        String(r.deviceId || '').toLowerCase() !== targetLower
    )
  );
  saveJson(DATA_FILE, remaining);
  console.log(`已删除 ${matched.length} 条记录（服务端将自动热重载，无需重启）：`);
  matched.forEach((r) => console.log(`  - ${r.name} (${r.score} 分, deviceId=${r.deviceId})`));
  process.exit(0);
}

if (cmd === 'ban') {
  if (!arg) {
    console.error('请提供要拉黑的昵称或设备ID，例如: node admin.js ban DeepSeek1214');
    process.exit(1);
  }
  const records = loadJson(DATA_FILE, []);
  const banned = new Set(loadJson(BANNED_FILE, []));
  const targetLower = arg.toLowerCase();
  const matched = records.filter(
    (r) =>
      String(r.name || '').toLowerCase() === targetLower ||
      String(r.deviceId || '').toLowerCase() === targetLower
  );
  const deviceIdsToBan = matched.length > 0 ? matched.map((r) => r.deviceId) : [arg];
  deviceIdsToBan.forEach((id) => banned.add(id));
  saveJson(BANNED_FILE, Array.from(banned));

  if (matched.length > 0) {
    const remaining = sortRecords(records.filter((r) => !banned.has(r.deviceId)));
    saveJson(DATA_FILE, remaining);
  }
  console.log(`已拉黑设备: ${deviceIdsToBan.join(', ')}`);
  if (matched.length > 0) {
    console.log(`同时清除了 ${matched.length} 条上榜记录（服务端将自动热重载）。`);
  }
  process.exit(0);
}

if (cmd === 'unban') {
  if (!arg) {
    console.error('请提供要解封的设备ID，例如: node admin.js unban <deviceId>');
    process.exit(1);
  }
  const banned = loadJson(BANNED_FILE, []);
  const next = banned.filter((id) => id !== arg);
  if (next.length === banned.length) {
    console.log(`黑名单中未找到: ${arg}`);
    process.exit(0);
  }
  saveJson(BANNED_FILE, next);
  console.log(`已解除拉黑: ${arg}`);
  process.exit(0);
}

if (cmd === 'banned') {
  const banned = loadJson(BANNED_FILE, []);
  if (banned.length === 0) {
    console.log('当前没有被拉黑的设备。');
  } else {
    console.log(`已拉黑设备 (${banned.length}):`);
    banned.forEach((id) => console.log(`  - ${id}`));
  }
  process.exit(0);
}

console.error(`未知命令: ${cmd}`);
printHelp();
process.exit(1);

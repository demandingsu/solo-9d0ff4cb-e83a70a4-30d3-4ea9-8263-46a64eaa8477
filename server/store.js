'use strict';

// 极简 JSON 持久化工具：
// - 数据目录由 DATA_DIR / ROLL_DATA_DIR 环境变量指定，默认 <项目根>/data；
// - 写入采用「同目录临时文件 + rename」原子替换：
//   进程在写盘途中被 SIGKILL / 强停时，正式文件要么是完整旧版本，要么是完整新版本，
//   绝不会出现半个 JSON（纸卷归属更正的崩溃原子性依赖这一点）。

const fs = require('fs');
const path = require('path');

function resolveDataDir() {
  const dir = process.env.DATA_DIR || process.env.ROLL_DATA_DIR;
  return dir ? path.resolve(dir) : path.join(__dirname, '..', 'data');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 读取 JSON；文件不存在时返回 fallback；解析失败向上抛出（由调用方决定隔离策略）。 */
function readJsonFile(file, fallback = null) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  return JSON.parse(raw);
}

/** 原子写入 JSON（临时文件 + rename）。 */
function writeJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const data = JSON.stringify(obj);
  fs.writeFileSync(tmp, data, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
    throw err;
  }
  return file;
}

module.exports = { resolveDataDir, ensureDir, readJsonFile, writeJsonAtomic };

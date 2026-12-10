'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Scheduler } = require('./scheduler');
const { RollRegistry } = require('./rolls');
const { parseBoxInput, HttpError, jsonBody } = require('./util');

const PORT = Number(process.env.PORT) || 8080;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 512 * 1024;

// 纸卷召回台账（独立于调度队列持久化；重启后自动恢复）
const rolls = new RollRegistry();
const scheduler = new Scheduler({ rolls });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const ENDPOINT_MAP = {
  'GET  /api/health': '服务存活、PID、运行时长、工位与策略概览',
  'GET  /api/state': '完整排查快照：工位、订单（等待/制签时长）、事件流、越序记录',
  'POST /api/orders': '提交单张或整批；body: {kind:"single"|"batch", boxNo?, boxNos?|boxes?|text?}',
  'POST /api/orders/:id/pause': '暂停一笔制签中的单（保留断点、释放工位）',
  'POST /api/orders/:id/resume': '恢复已暂停的单（重新排队、断点续制）',
  'POST /api/orders/:id/cancel': '取消订单',
  'POST /api/config': '在线切换运行配置：{mode:"fifo"|"single", labelMs?:40..5000, fairnessWaitMs?}',
  'POST /api/sample/load': '载入本地样例场景（重置队列并预置一笔正在制签的批单；历史签同步入纸卷台账）',
  'POST /api/reset': '清空全部订单、事件与纸卷台账，策略恢复 fifo（进程不重启）',
  'GET  /api/rolls': '纸卷台账完整快照：登记卷链、每条签当前归属、更正记录、落盘状态',
  'POST /api/rolls': '登记纸卷：{rollNo, stationId, orderId, boxNo} 用三元组指明本卷第一张签（兼容 snake_case 与多种别名）',
  'GET  /api/rolls/:rollNo': '单个纸卷的召回明细（逐张：工位/补打单号/盒号）',
  'POST /api/rolls/boundary/correct': '原子更正相邻两卷分界：{stationId?, laterRollNo|rollB, newAnchor|to:{orderId,boxNo}, reason?}',
  'POST /api/rolls/reset': '仅清空纸卷台账（签记录/登记/更正）并落盘',
  'POST /api/rolls/scenario': '载入纸卷召回排查样例（调度样例 + 两工位各两卷 + 可更正分界）',
  'GET  /api/recall': '同时查询纸卷号召回明细：?rollNos=R1,R2 或 ?rollA=R1&rollB=R2',
  'POST /api/recall/query': '同 GET /api/recall，body：{rollNos:[...]} 或 {rollA,rollB}',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendError(res, err) {
  const status = err.status || 500;
  if (status >= 500) console.error('[error]', err);
  jsonBody(res, status, { ok: false, error: err.message || '服务器内部错误', status });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  // 防路径穿越
  const filePath = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    return jsonBody(res, 403, { ok: false, error: '禁止访问' });
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      //  SPA 式回退到 index（本应用只有单页）
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(fallback, (e2, data) => {
        if (e2) return jsonBody(res, 404, { ok: false, error: '资源不存在' });
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(data);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=30',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  /** 从 query / body 的各种命名形态中提取纸卷号列表（去重保序）。 */
  function extractRollNos(body) {
    const out = [];
    const push = (v) => {
      if (v === null || v === undefined) return;
      String(v)
        .split(/[,，;；、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((x) => { if (!out.includes(x)) out.push(x); });
    };
    const sp = url.searchParams;
    for (const key of ['rollNos', 'rolls', 'rollNo', 'roll', 'paperRollNos', 'paperRoll', 'paper_roll_nos']) {
      sp.getAll(key).forEach(push);
    }
    for (const key of ['rollA', 'rollB', 'roll1', 'roll2', 'firstRoll', 'secondRoll', 'rollIdA', 'rollIdB']) {
      const v = sp.get(key);
      if (v) push(v);
    }
    if (body && typeof body === 'object') {
      for (const key of ['rollNos', 'rolls', 'paperRollNos', 'rollIds', 'roll_numbers']) {
        if (Array.isArray(body[key])) body[key].forEach(push);
        else if (body[key] !== undefined && body[key] !== null) push(body[key]);
      }
      for (const key of ['rollNo', 'roll', 'paperRollNo', 'paper_roll_no']) {
        if (body[key] !== undefined && body[key] !== null) push(body[key]);
      }
      for (const key of ['rollA', 'rollB', 'roll1', 'roll2', 'firstRollNo', 'secondRollNo', 'roll_a', 'roll_b']) {
        if (body[key] !== undefined && body[key] !== null) push(body[key]);
      }
    }
    return out;
  }

  const RECALL_GET_PATHS = new Set([
    '/api/recall', '/api/recall/rolls', '/api/recall/details', '/api/recall/list',
    '/api/rolls/recall', '/api/roll-recall', '/api/roll-recall/query',
    '/api/paper-recall', '/api/paper-recall/query', '/api/paper/recall', '/api/paper/recall/query',
  ]);
  const RECALL_POST_PATHS = new Set([
    '/api/recall', '/api/recall/query', '/api/recall/details', '/api/recall/list',
    '/api/rolls/recall', '/api/roll-recall', '/api/roll-recall/query',
    '/api/paper-recall', '/api/paper-recall/query', '/api/paper/recall', '/api/paper/recall/query',
  ]);
  const ROLL_REGISTER_PATHS = new Set([
    '/api/rolls', '/api/rolls/register', '/api/roll', '/api/roll/register',
    '/api/paper-rolls', '/api/paper-rolls/register', '/api/paper-roll', '/api/paper-roll/register',
    '/api/paper/rolls', '/api/paper/rolls/register',
  ]);
  const ROLL_LIST_PATHS = new Set(['/api/rolls', '/api/paper-rolls', '/api/paper/rolls']);
  const ROLL_RESET_PATHS = new Set(['/api/rolls/reset', '/api/paper-rolls/reset', '/api/paper/rolls/reset']);
  const ROLL_SCENARIO_PATHS = new Set(['/api/rolls/scenario', '/api/paper-rolls/scenario', '/api/paper/rolls/scenario']);
  const BOUNDARY_PATHS = new Set([
    '/api/rolls/boundary/correct', '/api/rolls/correct-boundary', '/api/rolls/boundary',
    '/api/rolls/correct', '/api/rolls/correct-boundary',
    '/api/recall/correct-boundary', '/api/recall/boundary/correct',
    '/api/boundary/correct', '/api/boundary',
    '/api/paper/boundary/correct', '/api/paper-rolls/boundary/correct', '/api/paper-rolls/boundary',
  ]);

  if (method === 'GET' && p === '/api/health') {
    const s = scheduler.getState();
    return jsonBody(res, 200, {
      ok: true,
      service: 'box-label-queue-diagnostic',
      pid: s.service.pid,
      bootedAt: s.service.bootedAt,
      uptimeMs: s.service.uptimeMs,
      stationCount: s.service.stationCount,
      activeStations: s.summary.activeStations,
      mode: s.config.mode,
      labelMs: s.config.labelMs,
      orders: s.summary.totalOrders,
      rolls: {
        registered: s.rolls.rollCount,
        labelRecords: s.rolls.labelCount,
        corrections: s.rolls.correctionCount,
        version: s.rolls.version,
        persistedAt: s.rolls.savedAt,
        restoredFromDisk: s.rolls.loadedFromFile,
      },
    });
  }

  if (method === 'GET' && p === '/api/state') {
    return jsonBody(res, 200, { ok: true, state: scheduler.getState() });
  }

  if (method === 'GET' && p === '/api') {
    return jsonBody(res, 200, { ok: true, endpoints: ENDPOINT_MAP });
  }

  if (method === 'POST' && p === '/api/orders') {
    const body = await readBody(req);
    // 兼容多种盒号载荷：boxNo（单张）、boxNos（数组）、boxes/text/boxInput（数组或分隔文本/区间）
    const rawInput = body.boxInput !== undefined
      ? body.boxInput
      : [body.boxNo, body.boxNos, body.boxes, body.text].filter((v) => v !== undefined);
    const boxes = parseBoxInput(
      rawInput.length === 1 && typeof rawInput[0] === 'string' ? rawInput[0] : rawInput,
    );
    let kind = body.kind;
    if (kind !== 'single' && kind !== 'batch') {
      kind = boxes.length === 1 ? 'single' : 'batch';
    }
    const order = scheduler.createOrder(boxes, kind, { source: 'manual' });
    return jsonBody(res, 201, { ok: true, order: scheduler.serializeOrder(order) });
  }

  const actionMatch = /^\/api\/orders\/([A-Za-z0-9_-]+)\/(pause|resume|cancel)$/.exec(p);
  if (method === 'POST' && actionMatch) {
    const [, id, action] = actionMatch;
    if (action === 'pause') scheduler.pauseOrder(id);
    else if (action === 'resume') scheduler.resumeOrder(id);
    else scheduler.cancelOrder(id);
    return jsonBody(res, 200, { ok: true, state: scheduler.getState() });
  }

  if (method === 'POST' && p === '/api/config') {
    const body = await readBody(req);
    const config = scheduler.updateConfig(body);
    return jsonBody(res, 200, { ok: true, config, state: scheduler.getState() });
  }

  if (method === 'POST' && p === '/api/sample/load') {
    const scenario = scheduler.loadSample();
    return jsonBody(res, 200, { ok: true, scenario, state: scheduler.getState() });
  }

  if (method === 'POST' && p === '/api/reset') {
    const config = scheduler.reset();
    return jsonBody(res, 200, { ok: true, config, state: scheduler.getState() });
  }

  // ------------------------------------------------------------ 纸卷召回排查

  if (method === 'GET' && ROLL_LIST_PATHS.has(p)) {
    return jsonBody(res, 200, { ok: true, ...rolls.snapshot() });
  }

  if (method === 'POST' && ROLL_REGISTER_PATHS.has(p)) {
    const body = await readBody(req);
    const result = rolls.registerRoll(body);
    return jsonBody(res, 201, result);
  }

  if (method === 'POST' && ROLL_RESET_PATHS.has(p)) {
    const snapshot = rolls.resetDomain();
    scheduler.persist();
    return jsonBody(res, 200, { ok: true, snapshot, state: scheduler.getState() });
  }

  if (method === 'POST' && ROLL_SCENARIO_PATHS.has(p)) {
    const scenario = scheduler.loadSample(); // 内部会重置并重建纸卷台账与样例签记录
    const paper = rolls.loadPaperScenario();
    return jsonBody(res, 200, { ok: true, scenario, paper, state: scheduler.getState(), rolls: rolls.snapshot() });
  }

  if (method === 'POST' && BOUNDARY_PATHS.has(p)) {
    const body = await readBody(req);
    const result = rolls.correctBoundary(body);
    return jsonBody(res, 200, result);
  }

  if (method === 'GET' && RECALL_GET_PATHS.has(p)) {
    const nos = extractRollNos(null);
    const recall = rolls.queryRecall(nos);
    return jsonBody(res, 200, { ok: true, ...recall, recall });
  }

  if (method === 'POST' && RECALL_POST_PATHS.has(p)) {
    const body = await readBody(req);
    const nos = extractRollNos(body);
    const recall = rolls.queryRecall(nos);
    return jsonBody(res, 200, { ok: true, ...recall, recall });
  }

  // 单卷明细：GET /api/rolls/:rollNo（放在所有固定动作路径之后）
  const rollDetailMatch = /^\/api\/(?:rolls|paper-rolls)\/([^/]+)$/.exec(p);
  if (method === 'GET' && rollDetailMatch) {
    const rollNo = decodeURIComponent(rollDetailMatch[1]);
    const recall = rolls.queryRecall([rollNo]);
    return jsonBody(res, 200, { ok: true, ...recall, recall });
  }

  // 形如 POST /api/rolls/:rollNo/boundary（把路径中的卷号作为后一卷）
  const rollActionMatch = /^\/api\/(?:rolls|paper-rolls)\/([^/]+)\/(boundary|correct-boundary|correct)$/.exec(p);
  if (method === 'POST' && rollActionMatch) {
    const [, pathRollNo] = rollActionMatch;
    const body = await readBody(req);
    if (body.laterRollNo === undefined && body.rollB === undefined && body.roll2 === undefined && body.rollNo === undefined) {
      body.laterRollNo = decodeURIComponent(pathRollNo);
    }
    const result = rolls.correctBoundary(body);
    return jsonBody(res, 200, result);
  }

  return jsonBody(res, 404, { ok: false, error: `接口不存在：${method} ${p}` });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }
  try {
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end();
      }
      serveStatic(req, res, url.pathname);
    } else {
      jsonBody(res, 405, { ok: false, error: 'Method Not Allowed' });
    }
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('==============================================================');
  console.log(' 标本库盒签集中补打 · 排队排查台');
  console.log(` 服务进程 PID=${process.pid}  监听 http://0.0.0.0:${PORT}`);
  console.log(` 本机访问 http://localhost:${PORT}  （API 概览 /api）`);
  console.log(' 固定工位：2 ｜ 策略：fifo（可在线切换 single，进程不重启）');
  console.log('==============================================================');
});

const shutdown = (sig) => {
  console.log(`\n[server] 收到 ${sig}，关闭中…`);
  scheduler.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => console.error('[uncaught]', err));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

module.exports = { server, scheduler, rolls };

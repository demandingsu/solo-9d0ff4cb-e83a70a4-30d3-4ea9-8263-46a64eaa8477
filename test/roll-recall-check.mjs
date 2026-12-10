// 纸卷褪色召回排查 · 端到端核验（零依赖）。
// 自行在独立端口与临时 DATA_DIR 拉起真实服务，覆盖：
//   三元组登记 / 区间归属规则 / 事后补登重排 / 两卷同查（多种载荷形态）/
//   相邻分界原子更正与入参校验 / 并发查询只见完整旧或完整新归属 /
//   SIGKILL 强停重启后签记录与已确认更正持久化 / 未换纸时新签续记当前卷 /
//   纸卷排查样例与前端资源。
// 运行：node test/roll-recall-check.mjs   （或 npm run e2e:roll）
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ROLL_E2E_PORT) || 18081;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'roll-recall-e2e-'));
const ROLL_FILE = path.join(DATA_DIR, 'roll-state.json');

let passed = 0;
let failed = 0;
function ok(cond, name, extra = '') {
  if (cond) { passed += 1; console.log(`  ✅ ${name}`); }
  else { failed += 1; console.error(`  ❌ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, opts = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function startServer() {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => { log += c.toString(); });
  child.stderr.on('data', (c) => { log += c.toString(); });
  child.log = () => log;
  return child;
}

async function waitHealthy(server, deadline = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadline) {
    try {
      const r = await api('/api/health');
      if (r.status === 200 && r.json?.ok && r.json.pid === server.pid) return r.json;
    } catch { /* 未起来 */ }
    await sleep(120);
  }
  throw new Error(`server ${server.pid} did not become healthy; log=\n${server.log().slice(-2000)}`);
}

async function waitOrdersDone(ids, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const r = await api('/api/state');
    const orders = r.json?.state?.orders || [];
    if (ids.every((id) => orders.find((o) => o.id === id)?.status === 'done')) return r.json.state;
    await sleep(120);
  }
  throw new Error('orders did not finish in time');
}

/** 校验一次召回响应在任意归属版本下都自洽：每卷签序列与其锚点切口一致、两卷不重叠。 */
function assertViewCoherent(recall, label) {
  if (!recall || recall.coherent !== true || recall.overlap !== false) return `${label}: 服务端一致性标记异常`;
  const byNo = new Map(recall.rolls.map((r) => [r.rollNo, r]));
  for (const r of recall.rolls) {
    if (!r.labels.length) return `${label}: 卷 ${r.rollNo} 无明细`;
    const seqs = r.labels.map((l) => l.seq);
    if (Math.min(...seqs) < r.anchor.seq) return `${label}: 卷 ${r.rollNo} 存在早于其锚点的签`;
    if (r.labels[0].seq !== r.anchor.seq) return `${label}: 卷 ${r.rollNo} 首张不是锚点签（${r.labels[0].seq}!=${r.anchor.seq}）`;
    for (const l of r.labels) {
      if (!l.stationId || !l.orderId || !l.boxNo) return `${label}: 明细缺少工位/单号/盒号字段`;
    }
  }
  const pair = ['R-LATE', 'R-KEEP'].filter((n) => byNo.has(n));
  if (pair.length === 2) {
    const late = byNo.get('R-LATE');
    const keep = byNo.get('R-KEEP');
    const lateMax = Math.max(...late.labels.map((l) => l.seq));
    const keepMin = Math.min(...keep.labels.map((l) => l.seq));
    if (lateMax >= keepMin) return `${label}: 相邻卷区间交叉（lateMax=${lateMax} keepMin=${keepMin}）`;
  }
  return null;
}

async function main() {
  let server = startServer();
  try {
    const h0 = await waitHealthy(server);
    console.log('▶ 服务已启动 PID=%d DATA_DIR=%s', h0.pid, DATA_DIR);
    ok(h0.stationCount === 2, '健康检查：固定 2 个工位');
    ok(h0.rolls && typeof h0.rolls.version === 'number' && h0.rolls.registered === 0, '健康检查携带纸卷台账概览且初始为空');

    // 前端资源与接口清单
    const page = await fetch(`${BASE}/`).then((r) => r.text());
    ok(page.includes('纸卷褪色召回排查') && page.includes('rolls.js'), '排查页包含纸卷召回区并加载 rolls.js');
    const rollJs = await fetch(`${BASE}/rolls.js`);
    const rollJsText = await rollJs.text();
    ok(rollJs.status === 200 && rollJsText.includes('RollConsole') && rollJsText.includes('/api/recall'), 'GET /rolls.js 可访问且包含召回逻辑');
    const apiMap = await api('/api');
    ok(apiMap.json.endpoints['POST /api/rolls'] && apiMap.json.endpoints['GET  /api/recall'], 'GET /api 清单包含纸卷登记与召回接口');

    await api('/api/reset', { method: 'POST' });
    await api('/api/config', { method: 'POST', body: { mode: 'fifo', labelMs: 60 } });

    // 两工位各一笔批单，产出稳定的历史签流
    const idA = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['PA-01', 'PA-02', 'PA-03', 'PA-04', 'PA-05', 'PA-06', 'PA-07', 'PA-08'] } })).json.order.id;
    const idB = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['PB-01', 'PB-02', 'PB-03', 'PB-04', 'PB-05', 'PB-06'] } })).json.order.id;
    const doneState = await waitOrdersDone([idA, idB]);
    ok(doneState.summary.totalLabelsEmitted === 14, '两批共 14 张签全部出齐并入台账', `total=${doneState.summary.totalLabelsEmitted}`);

    let snap = (await api('/api/rolls')).json;
    ok(snap.labelCount === 14 && snap.ledger.length === 14, 'GET /api/rolls 返回 14 条签台账');
    const s1 = snap.ledger.filter((l) => l.stationId === 1).sort((a, b) => a.seq - b.seq);
    const s2 = snap.ledger.filter((l) => l.stationId === 2).sort((a, b) => a.seq - b.seq);
    ok(JSON.stringify(s1.map((l) => l.boxNo)) === JSON.stringify(['PA-01', 'PA-02', 'PA-03', 'PA-04', 'PA-05', 'PA-06', 'PA-07', 'PA-08']),
      '工位1 签流按 PA-01..PA-08 顺序入账');
    ok(JSON.stringify(s2.map((l) => l.boxNo)) === JSON.stringify(['PB-01', 'PB-02', 'PB-03', 'PB-04', 'PB-05', 'PB-06']),
      '工位2 签流按 PB-01..PB-06 顺序入账');
    ok(s1.every((l) => l.orderId === idA) && s2.every((l) => l.orderId === idB), '台账记录携带正确补打单号');

    // 登记相邻两卷（三元组锚点）
    const regFade = await api('/api/rolls', { method: 'POST', body: { rollNo: 'R-FADE', stationId: 1, orderId: idA, boxNo: 'PA-01' } });
    ok(regFade.status === 201 && regFade.json.roll.rollNo === 'R-FADE', '登记 R-FADE（锚定工位1/单号/PA-01）成功 201');
    const regKeep = await api('/api/rolls', { method: 'POST', body: { rollNo: 'R-KEEP', stationId: 1, orderId: idA, boxNo: 'PA-04', note: '相邻好卷' } });
    ok(regKeep.status === 201, '登记相邻卷 R-KEEP（锚定 PA-04）成功');
    const regS2a = await api('/api/rolls', { method: 'POST', body: { rollNo: 'R-S2-1', stationId: 2, orderId: idB, boxNo: 'PB-01' } });
    const regS2b = await api('/api/rolls', { method: 'POST', body: { rollNo: 'R-S2-2', stationId: 2, orderId: idB, boxNo: 'PB-03' } });
    ok(regS2a.status === 201 && regS2b.status === 201, '工位2 两卷登记成功');

    let recall = (await api('/api/recall?rollNos=R-FADE,R-KEEP')).json;
    const byNo = Object.fromEntries(recall.rolls.map((r) => [r.rollNo, r]));
    ok(JSON.stringify(byNo['R-FADE'].labels.map((l) => l.boxNo)) === JSON.stringify(['PA-01', 'PA-02', 'PA-03']),
      '归属规则：R-FADE 从 PA-01 到下一卷锚点 PA-04 之前（PA-01..03）');
    ok(JSON.stringify(byNo['R-KEEP'].labels.map((l) => l.boxNo)) === JSON.stringify(['PA-04', 'PA-05', 'PA-06', 'PA-07', 'PA-08']),
      '归属规则：R-KEEP 从 PA-04 起覆盖到工位签流结尾');
    ok(recall.merged.every((l) => l.stationId === 1 && l.orderId === idA && l.boxNo), '召回明细逐张含工位/补打单号/盒号');

    // 多种查询形态等价
    const qA = (await api('/api/recall?rollA=R-FADE&rollB=R-KEEP')).json;
    ok(JSON.stringify(qA.rolls.map((r) => r.rollNo)) === JSON.stringify(['R-FADE', 'R-KEEP']) && qA.coherent,
      'GET /api/recall?rollA=&rollB= 双卷查询');
    const qB = (await api('/api/recall/query', { method: 'POST', body: { rollNos: ['R-FADE', 'R-KEEP'] } })).json;
    ok(qB.rolls[0].labels.length === 3 && qB.rolls[1].labels.length === 5, 'POST /api/recall/query {rollNos:[]}');
    const qC = (await api('/api/paper/recall', { method: 'POST', body: { rollA: 'R-FADE', rollB: 'R-KEEP' } })).json;
    ok(qC.rolls && qC.rolls.length === 2, '兼容别名路径 /api/paper/recall');

    // 入参校验
    const dup = await api('/api/rolls', { method: 'POST', body: { rollNo: 'R-FADE', stationId: 1, orderId: idA, boxNo: 'PA-02' } });
    ok(dup.status === 409, '重复纸卷号登记返回 409');
    const badAnchor = await api('/api/rolls', { method: 'POST', body: { rollNo: 'R-BAD', stationId: 1, orderId: idA, boxNo: 'NO-SUCH' } });
    ok(badAnchor.status === 404, '锚点三元组查不到签返回 404');
    const missing = await api('/api/rolls', { method: 'POST', body: { rollNo: 'R-MISS' } });
    ok(missing.status === 400, '缺少工位/单号/盒号返回 400');
    const unknownRoll = await api('/api/recall?rollNos=R-NOPE');
    ok(unknownRoll.status === 404, '查询未登记纸卷返回 404');
    const emptyRecall = await api('/api/recall');
    ok(emptyRecall.status === 400, '不带纸卷号查询返回 400');

    // 事后补登一卷（插入更早锚点 R-LATE @ PA-02），区间完整重排
    const regLate = await api('/api/rolls', { method: 'POST', body: { rollNo: 'R-LATE', stationId: 1, orderId: idA, boxNo: 'PA-02', note: '漏记后补登' } });
    ok(regLate.status === 201, '漏记卷 R-LATE 事后补登成功（锚定 PA-02）');
    const recall3 = (await api('/api/recall?rollNos=R-FADE,R-LATE,R-KEEP')).json;
    const m3 = Object.fromEntries(recall3.rolls.map((r) => [r.rollNo, r.labels.map((l) => l.boxNo)]));
    ok(JSON.stringify(m3['R-FADE']) === JSON.stringify(['PA-01']), '补登重排：R-FADE 收缩为 PA-01');
    ok(JSON.stringify(m3['R-LATE']) === JSON.stringify(['PA-02', 'PA-03']), '补登重排：R-LATE 归入 PA-02..PA-03');
    ok(JSON.stringify(m3['R-KEEP']) === JSON.stringify(['PA-04', 'PA-05', 'PA-06', 'PA-07', 'PA-08']), '补登重排：R-KEEP 区间不变');

    // 两工位照常出签：调快节奏并各投一笔长批，让更正并发期间签持续产出
    await api('/api/config', { method: 'POST', body: { labelMs: 220 } });
    const idLive1 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['LB-01', 'LB-02', 'LB-03', 'LB-04', 'LB-05', 'LB-06', 'LB-07', 'LB-08', 'LB-09', 'LB-10'] } })).json.order.id;
    const idLive2 = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['LC-01', 'LC-02', 'LC-03', 'LC-04', 'LC-05', 'LC-06', 'LC-07', 'LC-08'] } })).json.order.id;
    await sleep(120);

    // 原子性演练：反复更正 R-LATE/R-KEEP 分界（PA-06 <-> PA-04），并发查询 hammer。
    // 演练开始时 R-KEEP 锚点为登记时的 PA-04，所以第一轮先改到 PA-06（真实变更）。
    const toggleTargets = ['PA-06', 'PA-04'];
    let hammerBad = 0;
    let hammerResponses = 0;
    for (let round = 0; round < 6; round += 1) {
      const target = toggleTargets[round % 2];
      const corr = await api('/api/rolls/boundary/correct', {
        method: 'POST',
        body: { stationId: 1, laterRollNo: 'R-KEEP', newAnchor: { stationId: 1, orderId: idA, boxNo: target }, reason: `并发演练第 ${round + 1} 次分界更正` },
      });
      if (corr.status !== 200 || corr.json.changed !== true) { hammerBad += 1; console.error('    correction failed', corr.status, corr.json.error); }
      const probes = await Promise.all(Array.from({ length: 14 }, () => api('/api/recall?rollNos=R-LATE,R-KEEP')));
      for (const pr of probes) {
        hammerResponses += 1;
        const err = assertViewCoherent(pr.json, `hammer r${round}`);
        if (pr.status !== 200 || err) { hammerBad += 1; console.error('    incoherent view:', err, pr.status); }
      }
      await sleep(220); // 让 LB/LC 持续出签
    }
    ok(hammerBad === 0, `更正并发期间 ${hammerResponses} 次查询全部只看到完整自洽归属（旧或新）`, `bad=${hammerBad}`);

    // 非法更正
    const tooEarly = await api('/api/rolls/boundary/correct', { method: 'POST', body: { laterRollNo: 'R-KEEP', newAnchor: { orderId: idA, boxNo: 'PA-01' } } });
    ok(tooEarly.status === 400, '新分界早于前卷锚点被拒绝 400');
    const wrongStation = await api('/api/rolls/boundary/correct', { method: 'POST', body: { stationId: 2, laterRollNo: 'R-KEEP', newAnchor: { stationId: 2, orderId: idA, boxNo: 'PA-05' } } });
    ok(wrongStation.status === 400, '跨工位更正被拒绝 400');
    const optLock = await api('/api/rolls/boundary/correct', { method: 'POST', body: { laterRollNo: 'R-KEEP', newAnchor: { orderId: idA, boxNo: 'PA-07' }, expectedOldAnchor: { orderId: idA, boxNo: 'PA-02' } } });
    ok(optLock.status === 409, '乐观锁旧锚点不匹配返回 409');
    const firstRoll = await api('/api/rolls/boundary/correct', { method: 'POST', body: { laterRollNo: 'R-FADE', newAnchor: { orderId: idA, boxNo: 'PA-02' } } });
    ok(firstRoll.status === 400, '链上第一卷无相邻前卷，更正被拒绝 400');
    const badBoundaryAnchor = await api('/api/rolls/boundary/correct', { method: 'POST', body: { laterRollNo: 'R-KEEP', newAnchor: { orderId: idA, boxNo: 'ZZ-99' } } });
    ok(badBoundaryAnchor.status === 404, '新分界签不存在返回 404');

    // 等两个长批出齐；最终把分界确定在 PA-06（完整新归属）
    await waitOrdersDone([idLive1, idLive2], 25000);
    const finalCorr = await api('/api/rolls/boundary/correct', {
      method: 'POST',
      body: { stationId: 1, earlierRollNo: 'R-LATE', laterRollNo: 'R-KEEP', newAnchor: { stationId: 1, orderId: idA, boxNo: 'PA-06' }, reason: '强停前确认分界为 PA-06' },
    });
    ok(finalCorr.status === 200 && finalCorr.json.correction.newAnchor.boxNo === 'PA-06', '最终分界确认在 PA-06');

    const preKill = (await api('/api/recall?rollNos=R-FADE,R-LATE,R-KEEP,R-S2-1,R-S2-2')).json;
    const preKillSeqs = Object.fromEntries(preKill.rolls.map((r) => [r.rollNo, r.labels.map((l) => l.seq)]));
    const preKillCounts = { labels: (await api('/api/rolls')).json.labelCount, corrections: (await api('/api/rolls')).json.correctionCount, version: (await api('/api/rolls')).json.version };
    // 长批新签应续记在各自工位当前卷
    const keepAfterLive = preKill.rolls.find((r) => r.rollNo === 'R-KEEP');
    ok(['LB-01', 'LB-10'].every((b) => keepAfterLive.labels.some((l) => l.boxNo === b)), '工位1 照常出签期间，新签续记在当前卷 R-KEEP');
    const s2bRoll = preKill.rolls.find((r) => r.rollNo === 'R-S2-2');
    ok(s2bRoll.labels.some((l) => l.boxNo === 'LC-01') && s2bRoll.labels.some((l) => l.boxNo === 'LC-08'), '工位2 新批签续记在当前卷 R-S2-2');

    // 磁盘文件始终是完整合法 JSON，且无临时文件残留
    const disk = JSON.parse(fs.readFileSync(ROLL_FILE, 'utf8'));
    ok(disk.schema === 'box-label-roll-state/v1' && disk.version === preKillCounts.version, '强停前台账文件为完整 JSON 且版本一致');
    ok(!fs.readdirSync(DATA_DIR).some((f) => f.endsWith('.tmp')), '原子写临时文件已全部改名清理');
    ok(disk.corrections.some((c) => c.newAnchor.boxNo === 'PA-06'), '磁盘更正记录包含最终 PA-06 分界');

    // ------------------------------------------------------- SIGKILL 强停 + 重启
    console.log('\n— 强制 SIGKILL 服务并以同一 DATA_DIR 重启 —');
    server.kill('SIGKILL');
    await new Promise((resolve) => server.on('exit', resolve));
    await sleep(300);
    server = startServer();
    const h1 = await waitHealthy(server);
    ok(h1.pid !== h0.pid, `重启后 PID 变化（${h0.pid} -> ${h1.pid}）`);
    ok(h1.rolls.restoredFromDisk === true, '重启后纸卷台账标记为从磁盘恢复');
    ok(h1.rolls.registered === 5 && h1.rolls.labelRecords === preKillCounts.labels,
      `重启后纸卷数=5、签记录数=${preKillCounts.labels} 与停机前一致`, JSON.stringify(h1.rolls));
    ok(h1.rolls.corrections === preKillCounts.corrections, '重启后更正条数与停机前一致');

    const postKill = (await api('/api/recall?rollNos=R-FADE,R-LATE,R-KEEP,R-S2-1,R-S2-2')).json;
    const postKillSeqs = Object.fromEntries(postKill.rolls.map((r) => [r.rollNo, r.labels.map((l) => l.seq)]));
    ok(JSON.stringify(postKillSeqs) === JSON.stringify(preKillSeqs), '重启后五卷召回明细（按全局序号）与强停前完整新归属完全一致');
    const keepPost = postKill.rolls.find((r) => r.rollNo === 'R-KEEP');
    ok(keepPost.anchor.boxNo === 'PA-06' && keepPost.labels[0].boxNo === 'PA-06', '已确认的 PA-06 分界更正重启后继续生效（完整新归属）');
    const stateAfterRestart = (await api('/api/state')).json.state;
    const restoredA = stateAfterRestart.orders.find((o) => o.id === idA);
    ok(restoredA && restoredA.status === 'done' && restoredA.labels.length === 8, '重启后调度快照恢复：停机前订单与已出签记录仍可查');
    ok(stateAfterRestart.stations[0].currentRollNo === 'R-KEEP' && stateAfterRestart.stations[1].currentRollNo === 'R-S2-2',
      '重启后两工位「当前纸卷」延续停机前归属');

    // 未换纸：重启后新出的签接着记在停机前纸卷上
    const idResume = (await api('/api/orders', { method: 'POST', body: { kind: 'batch', boxes: ['RS-01', 'RS-02', 'RS-03'] } })).json.order.id;
    await waitOrdersDone([idResume], 12000);
    const keepAfterRestart = (await api('/api/recall?rollNos=R-KEEP')).json.rolls[0];
    ok(['RS-01', 'RS-02', 'RS-03'].every((b) => keepAfterRestart.labels.some((l) => l.boxNo === b)),
      '工位未换纸：重启后新出 RS-01..03 续记在停机前当前卷 R-KEEP');

    // 再确认一次更正并第二次强停重启，验证更正持久化的可重复性
    const corr2 = await api('/api/rolls/boundary/correct', {
      method: 'POST',
      body: { laterRollNo: 'R-KEEP', newAnchor: { orderId: idA, boxNo: 'PA-07' }, reason: '第二次重启前再确认分界' },
    });
    ok(corr2.status === 200 && corr2.json.correction.newAnchor.boxNo === 'PA-07', '第二次更正 PA-06 -> PA-07 成功');
    server.kill('SIGKILL');
    await new Promise((resolve) => server.on('exit', resolve));
    await sleep(300);
    server = startServer();
    await waitHealthy(server);
    const after2 = (await api('/api/recall?rollNos=R-LATE,R-KEEP')).json;
    const k2 = after2.rolls.find((r) => r.rollNo === 'R-KEEP');
    const l2 = after2.rolls.find((r) => r.rollNo === 'R-LATE');
    ok(k2.anchor.boxNo === 'PA-07' && k2.labels[0].boxNo === 'PA-07', '第二次强停重启后最新更正 PA-07 仍生效');
    ok(!k2.labels.some((l) => ['PA-04', 'PA-05', 'PA-06'].includes(l.boxNo)) && l2.labels.some((l) => l.boxNo === 'PA-06'),
      '重启后归属为完整新视图：PA-04..06 已归 R-LATE，PA-07 起归 R-KEEP');
    ok(k2.labels.some((l) => l.boxNo === 'RS-03'), '第一次重启后的续记签在第二次重启后仍可召回');

    // 纸卷排查样例端点（最后做：会重置为样例场景）
    const scenario = await api('/api/rolls/scenario', { method: 'POST' });
    ok(scenario.status === 200 && scenario.json.paper?.dualQuery?.[0] === 'R-FADE-2026' && scenario.json.scenario?.scenario === 'box-label-baseline',
      'POST /api/rolls/scenario 载入纸卷排查样例');
    const scRecall = (await api('/api/recall?rollNos=R-FADE-2026,R-GOOD-2026')).json;
    const sf = Object.fromEntries(scRecall.rolls.map((r) => [r.rollNo, r.labels.map((l) => l.boxNo)]));
    ok(JSON.stringify(sf['R-FADE-2026']) === JSON.stringify(['A-101', 'A-102']) && JSON.stringify(sf['R-GOOD-2026'].slice(0, 2)) === JSON.stringify(['A-103', 'A-104']),
      '样例双卷召回：R-FADE=A-101/102，R-GOOD 首张 A-103（含 A-104）');
    const scCorr = await api('/api/rolls/boundary/correct', {
      method: 'POST',
      body: { stationId: 1, laterRollNo: 'R-GOOD-2026', newAnchor: { stationId: 1, orderId: 'SB-B1', boxNo: 'A-104' } },
    });
    ok(scCorr.status === 200 && scCorr.json.changed === true, '样例相邻卷分界可更正到 A-104');
    const scAfter = (await api('/api/recall?rollNos=R-FADE-2026,R-GOOD-2026')).json;
    const saf = Object.fromEntries(scAfter.rolls.map((r) => [r.rollNo, r.labels.map((l) => l.boxNo)]));
    ok(saf['R-FADE-2026'].includes('A-103') && saf['R-GOOD-2026'][0] === 'A-104', '样例更正后 A-103 整段移入前卷、后卷首张变为 A-104');

    console.log(`\n════════ 纸卷召回核验结果：${passed} 通过 / ${failed} 失败 ════════`);
    if (failed > 0) {
      console.error('\n--- 服务日志末尾 ---\n' + server.log().slice(-3000));
      process.exitCode = 1;
    }
  } catch (err) {
    failed += 1;
    console.error('\n💥 纸卷 E2E 脚本异常：', err);
    console.error('\n--- 服务日志末尾 ---\n' + (server?.log?.() || '').slice(-3000));
    process.exitCode = 1;
  } finally {
    try { server?.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main();

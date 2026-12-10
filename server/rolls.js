'use strict';

// 纸卷褪色召回 · 纸卷台账与归属引擎（进程内、零依赖、可落盘恢复）。
//
// 领域模型（与排查页话术一致）：
// - 每一张已出盒签都是一条不可变台账记录 LabelLedger：
//   { seq(全局出签序号), stationId(工位 1|2), orderId(补打单号), boxNo(盒号),
//     index(单内序号), completedAt, source }。
//   三元组 (工位, 补打单号, 盒号) 唯一指明一张签。
// - 值班员登记一卷纸卷时，必须用上述三元组指明「这卷印出的第一张签」(anchor)。
// - 同一工位上的纸卷按其首张签在出签流中的先后形成一条链：
//     某卷 R 覆盖的签 = 本工位出签流中，从 R 的首张起，到下一卷首张之前的全部签；
//     链上最后一卷开放结尾，覆盖之后所有新出的签（工位没换纸就一直记在该卷上）。
//   因此「漏记一卷、事后补登」只需插入一个更早的锚点，区间会自动、完整地重排。
// - 相邻两卷的分界 = 后一卷的首张锚点；更正分界就是把后一卷锚点改指到另一张真实签。
//   更正与登记都在单个同步临界区内完成「内存提交 + 整份状态原子落盘」，
//   任何查询要么看到完整旧归属版本，要么看到完整新归属版本（viewVersion 单调）。
// - 状态文件为整份 JSON 的临时文件 + rename 原子替换；SIGKILL 中途退出后重启，
//   正式台账仍为上一个完整版本；已确认（已返回成功 / 已 rename）的更正继续生效。

const fs = require('fs');
const path = require('path');
const { HttpError, normalizeBox } = require('./util');
const { resolveDataDir, writeJsonAtomic } = require('./store');

const SCHEMA = 'box-label-roll-state/v1';
const STATION_IDS = [1, 2];
const MAX_ROLL_NO_LEN = 64;
const MAX_RECALL_ROLLS = 8;

function httpError(status, message) {
  return new HttpError(status, message);
}

/** 宽松解析工位：1 / 2 / "工位1" / "工位 2" / "S1" / "station-2" 均可。空值返回 null。 */
function normalizeStation(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value)) {
    if (value === 1 || value === 2) return value;
    throw httpError(400, `工位只能是 1 或 2（收到 ${value}）`);
  }
  if (typeof value === 'boolean') throw httpError(400, '工位参数不合法');
  const s = String(value).trim();
  const m = /(\d+)/.exec(s);
  if (!m) throw httpError(400, `无法识别工位：“${s}”（请填 1 或 2）`);
  const n = Number(m[1]);
  if (n !== 1 && n !== 2) throw httpError(400, `固定工位只有 1、2 两个（收到 ${n}）`);
  return n;
}

/** 纸卷号 / 单号文本规范化：去首尾空白、合并内部空白、去掉控制字符。 */
function cleanToken(value, fieldLabel, { max = 128, required = true } = {}) {
  if (value === null || value === undefined) {
    if (required) throw httpError(400, `缺少${fieldLabel}`);
    return '';
  }
  const s = String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ');
  if (!s) {
    if (required) throw httpError(400, `缺少${fieldLabel}`);
    return '';
  }
  if (s.length > max) throw httpError(400, `${fieldLabel}长度不能超过 ${max} 个字符`);
  return s;
}

function pickField(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== '') {
      return obj[k];
    }
  }
  return undefined;
}

/**
 * 从任意常见载荷形态中提取锚点三元组。
 * 支持嵌套 {anchor|newAnchor|to|boundary|boundaryLabel|targetAnchor:{...}}，
 * 也支持顶层 stationId/orderId/boxNo 与 snake_case 别名。
 */
function extractAnchor(body, { stationRequired = true } = {}) {
  const nested = pickField(body, ['anchor', 'newAnchor', 'to', 'boundary', 'boundaryLabel', 'targetAnchor', 'firstLabel']);
  const src = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? { ...body, ...nested }
    : body || {};

  const stationRaw = pickField(src, ['stationId', 'station_id', 'station', 'stationNo', 'station_no', 'workstation', 'stationCode', 'station']);
  const stationId = normalizeStation(stationRaw);
  if (stationRequired && stationId === null) {
    throw httpError(400, '缺少工位（stationId，取值 1 或 2）');
  }
  const orderId = cleanToken(
    pickField(src, ['orderId', 'order_id', 'orderNo', 'order_no', 'reprintOrderId', 'reprint_order_id',
      'reprintOrderNo', 'reprint_order_no', 'reprintOrder', 'order', 'orderCode']),
    '补打单号（orderId）',
    { max: 128 },
  );
  const boxNo = normalizeBox(pickField(src, ['boxNo', 'box_no', 'box', 'boxNumber', 'box_number', 'specimenBoxNo', 'specimen_box_no']));
  if (!boxNo) throw httpError(400, '缺少盒号（boxNo）');
  if (boxNo.length > 64) throw httpError(400, '盒号长度不能超过 64 个字符');
  return { stationId, orderId, boxNo };
}

function extractRollNo(body, keys = ['rollNo', 'roll_no', 'roll', 'paperRollNo', 'paper_roll_no', 'rollNumber', 'roll_number', 'paperRoll', 'rollId']) {
  const v = pickField(body, keys);
  if (v === undefined) return null;
  const no = cleanToken(v, '纸卷号', { max: MAX_ROLL_NO_LEN });
  return no;
}

class RollRegistry {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || resolveDataDir();
    this.file = opts.file || path.join(this.dataDir, 'roll-state.json');
    this.clock = opts.clock || (() => Date.now());

    this.bootedAt = this.clock();
    this.labels = [];                 // 出签台账（按全局出签顺序追加）
    this.labelKeyIndex = new Map();   // `${stationId}|${orderId}|${boxNo}` -> label rec
    this.labelSeq = 0;
    this.rolls = new Map();           // rollNo -> roll record
    this.corrections = [];            // 分界更正记录（追加）
    this.correctionSeq = 0;
    this.version = 0;                 // 归属视图版本：每次登记/更正/重置单调变化
    this.savedAt = null;
    this.loadedFromFile = false;
    this.loadWarning = null;
    this.saveError = null;

    this._load();
  }

  // ------------------------------------------------------------- 持久化

  _load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.loadWarning = `读取纸卷台账失败：${err.message}`;
        console.error('[rolls]', this.loadWarning);
      }
      return; // 首次启动：空台账
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      const backup = `${this.file}.corrupt-${this.clock()}`;
      try { fs.renameSync(this.file, backup); } catch { /* 隔离失败也不阻塞启动 */ }
      this.loadWarning = `纸卷台账文件损坏（${err.message}），已隔离为 ${path.basename(backup)}，本次从空台账启动`;
      console.error('[rolls]', this.loadWarning);
      return;
    }
    try {
      if (!data || typeof data !== 'object') throw new Error('状态文件结构不是对象');
      this.labels = Array.isArray(data.labels) ? data.labels.filter((l) => l && typeof l === 'object') : [];
      this.labelSeq = Number(data.labelSeq) || 0;
      for (const l of this.labels) {
        l.seq = Number(l.seq) || 0;
        if (l.seq > this.labelSeq) this.labelSeq = l.seq;
        if (l.stationId === undefined) l.stationId = normalizeStation(l.station);
        this.labelKeyIndex.set(`${l.stationId}|${l.orderId}|${l.boxNo}`, l);
      }
      const rollList = Array.isArray(data.rolls) ? data.rolls : [];
      for (const r of rollList) {
        if (!r || !r.rollNo) continue;
        this.rolls.set(String(r.rollNo), r);
      }
      this.corrections = Array.isArray(data.corrections) ? data.corrections : [];
      this.correctionSeq = Number(data.correctionSeq) || this.corrections.length;
      this.version = Number(data.version) || 0;
      this.savedAt = data.savedAt || null;
      this.loadedFromFile = true;
      if (this.corrections.length > 0 || this.rolls.size > 0 || this.labels.length > 0) {
        console.log(`[rolls] 已恢复纸卷台账：${this.labels.length} 张签记录、${this.rolls.size} 卷纸、${this.corrections.length} 条更正（版本 v${this.version}）`);
      }
    } catch (err) {
      this.loadWarning = `纸卷台账恢复失败：${err.message}；以空台账启动`;
      console.error('[rolls]', this.loadWarning);
    }
  }

  /** 整份状态原子落盘。同步调用，保证提交返回前数据已在磁盘。 */
  save() {
    const payload = {
      schema: SCHEMA,
      savedAt: this.clock(),
      labelSeq: this.labelSeq,
      version: this.version,
      correctionSeq: this.correctionSeq,
      labels: this.labels,
      rolls: [...this.rolls.values()],
      corrections: this.corrections,
    };
    writeJsonAtomic(this.file, payload);
    this.savedAt = payload.savedAt;
    this.saveError = null;
    return this.savedAt;
  }

  /** 清空整个纸卷领域（测试 / 值班员主动重置），并立即落盘空状态。 */
  resetDomain() {
    this.labels = [];
    this.labelKeyIndex.clear();
    this.labelSeq = 0;
    this.rolls.clear();
    this.corrections = [];
    this.correctionSeq = 0;
    this.version = 0;
    this.save();
    return this.snapshot();
  }

  // ------------------------------------------------------------- 出签台账

  /**
   * 记录一张已完成出签。同一三元组重复投递（例如强停恢复后引擎续做）幂等返回旧记录，
   * 保证召回明细不出现重复签。
   */
  recordLabel(entry = {}) {
    const stationId = normalizeStation(entry.stationId);
    const orderId = cleanToken(entry.orderId, '补打单号', { required: false, max: 128 });
    const boxNo = normalizeBox(entry.boxNo);
    if (!stationId || !orderId || !boxNo) return null;
    const key = `${stationId}|${orderId}|${boxNo}`;
    const existing = this.labelKeyIndex.get(key);
    if (existing) return existing;

    const seq = ++this.labelSeq;
    const rec = {
      id: `L${String(seq).padStart(6, '0')}`,
      seq,
      stationId,
      orderId,
      boxNo,
      index: Number.isInteger(entry.index) ? entry.index : (Number.isInteger(entry.seqWithinOrder) ? entry.seqWithinOrder : null),
      completedAt: Number(entry.completedAt) || this.clock(),
      source: entry.source || 'live',
    };
    this.labels.push(rec);
    this.labelKeyIndex.set(key, rec);
    this.save();
    return rec;
  }

  /** 批量补录历史签（样例场景），只落盘一次。 */
  seedLabels(entries = []) {
    const added = [];
    for (const entry of entries) {
      const stationId = normalizeStation(entry.stationId);
      const orderId = cleanToken(entry.orderId, '补打单号', { required: false, max: 128 });
      const boxNo = normalizeBox(entry.boxNo);
      if (!stationId || !orderId || !boxNo) continue;
      const key = `${stationId}|${orderId}|${boxNo}`;
      if (this.labelKeyIndex.has(key)) continue;
      const seq = ++this.labelSeq;
      const rec = {
        id: `L${String(seq).padStart(6, '0')}`,
        seq,
        stationId,
        orderId,
        boxNo,
        index: Number.isInteger(entry.index) ? entry.index : null,
        completedAt: Number(entry.completedAt) || this.clock(),
        source: entry.source || 'sample',
      };
      this.labels.push(rec);
      this.labelKeyIndex.set(key, rec);
      added.push(rec);
    }
    if (added.length) this.save();
    return added;
  }

  findLabelByAnchor(anchor) {
    if (!anchor || anchor.stationId === null || anchor.stationId === undefined) return null;
    return this.labelKeyIndex.get(`${anchor.stationId}|${anchor.orderId}|${anchor.boxNo}`) || null;
  }

  /** 某工位的出签流（按完成时刻、全局序号排序）。 */
  stationLabels(stationId) {
    return this.labels
      .filter((l) => l.stationId === stationId)
      .sort((a, b) => (a.completedAt - b.completedAt) || (a.seq - b.seq));
  }

  /** 某工位已登记纸卷链（按首张签在出签流中的位置排序）。 */
  chainForStation(stationId) {
    return [...this.rolls.values()]
      .filter((r) => r.stationId === stationId)
      .sort((a, b) => (a.anchorSeq - b.anchorSeq) || (a.registeredAt - b.registeredAt) || a.rollNo.localeCompare(b.rollNo));
  }

  /**
   * 计算当前归属视图：labelId -> rollNo。
   * 对每个工位沿出签流扫描，遇到某卷的锚点签即切换当前卷；
   * 第一个锚点之前的签不属于任何已登记卷（可事后补登）。
   * 单次同步遍历产出整张映射，保证一次查询内所有卷共享同一版本。
   */
  attributionMap() {
    const map = new Map();
    for (const stationId of STATION_IDS) {
      const chain = this.chainForStation(stationId);
      const anchorBySeq = new Map(chain.map((r) => [r.anchorSeq, r.rollNo]));
      let currentRoll = null;
      for (const l of this.stationLabels(stationId)) {
        if (anchorBySeq.has(l.seq)) currentRoll = anchorBySeq.get(l.seq);
        if (currentRoll) map.set(l.id, currentRoll);
      }
    }
    return map;
  }

  // ------------------------------------------------------------- DTO

  labelDto(l, rollNo = null) {
    return {
      id: l.id,
      seq: l.seq,
      stationId: l.stationId,
      orderId: l.orderId,
      boxNo: l.boxNo,
      index: l.index,
      completedAt: l.completedAt,
      source: l.source,
      rollNo,
    };
  }

  rollDto(roll, attribution = null) {
    const attr = attribution || this.attributionMap();
    const labels = this.labels
      .filter((l) => attr.get(l.id) === roll.rollNo)
      .sort((a, b) => (a.completedAt - b.completedAt) || (a.seq - b.seq))
      .map((l) => this.labelDto(l, roll.rollNo));
    const chain = this.chainForStation(roll.stationId);
    const isCurrent = chain.length > 0 && chain[chain.length - 1].rollNo === roll.rollNo;
    return {
      rollNo: roll.rollNo,
      stationId: roll.stationId,
      note: roll.note || '',
      registeredAt: roll.registeredAt,
      updatedAt: roll.updatedAt || null,
      revision: roll.revision || 1,
      source: roll.source || 'manual',
      anchor: {
        stationId: roll.anchor.stationId,
        orderId: roll.anchor.orderId,
        boxNo: roll.anchor.boxNo,
        seq: roll.anchorSeq,
        completedAt: roll.anchor.completedAt || null,
      },
      isCurrent,
      labelCount: labels.length,
      labels,
    };
  }

  chainDto(stationId, attribution = null, { withLabels = false } = {}) {
    const attr = attribution || this.attributionMap();
    return this.chainForStation(stationId).map((r) => {
      const dto = this.rollDto(r, attr);
      if (!withLabels) delete dto.labels;
      return dto;
    });
  }

  correctionDto(c) {
    return { ...c };
  }

  /** 完整快照（GET /api/rolls）。 */
  snapshot() {
    const now = this.clock();
    const attribution = this.attributionMap();
    const rolls = [...this.rolls.values()]
      .sort((a, b) => (a.stationId - b.stationId) || (a.anchorSeq - b.anchorSeq))
      .map((r) => {
        const dto = this.rollDto(r, attribution);
        delete dto.labels;
        return dto;
      });
    const ledger = this.labels
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .map((l) => this.labelDto(l, attribution.get(l.id) || null));
    return {
      schema: SCHEMA,
      serverTime: now,
      bootedAt: this.bootedAt,
      version: this.version,
      savedAt: this.savedAt,
      loadedFromFile: this.loadedFromFile,
      loadWarning: this.loadWarning,
      saveError: this.saveError,
      dataFile: this.file,
      labelCount: this.labels.length,
      rollCount: this.rolls.size,
      correctionCount: this.corrections.length,
      rolls,
      chains: {
        1: this.chainDto(1, attribution),
        2: this.chainDto(2, attribution),
      },
      corrections: this.corrections.slice(-50).reverse().map((c) => this.correctionDto(c)),
      ledger,
    };
  }

  /** 轻量快照（嵌入 /api/state，随 500ms 轮询下发）。 */
  snapshotLite() {
    const full = this.snapshot();
    const rollNoById = new Map(full.ledger.map((l) => [l.id, l.rollNo]));
    return {
      schema: SCHEMA,
      serverTime: full.serverTime,
      version: full.version,
      savedAt: full.savedAt,
      loadedFromFile: full.loadedFromFile,
      loadWarning: full.loadWarning,
      saveError: full.saveError,
      dataFile: full.dataFile,
      labelCount: full.labelCount,
      rollCount: full.rollCount,
      correctionCount: full.correctionCount,
      rolls: full.rolls,
      chains: full.chains,
      corrections: full.corrections.slice(0, 20),
      recentLabels: this.labels
        .slice(-80)
        .sort((a, b) => a.seq - b.seq)
        .map((l) => this.labelDto(l, rollNoById.get(l.id) || null)),
    };
  }

  // ------------------------------------------------------------- 登记

  /**
   * 登记一卷纸卷。payload 见文件头 / README。
   * 同步完成校验、插入链、版本递增与原子落盘。
   */
  registerRoll(payload = {}) {
    const rollNo = extractRollNo(payload);
    if (!rollNo) throw httpError(400, '请填写纸卷号（rollNo）');
    if (this.rolls.has(rollNo)) {
      throw httpError(409, `纸卷号 ${rollNo} 已登记；同一卷纸不要重复登记，如需移动分界请使用「更正相邻两卷分界」`);
    }
    const anchor = extractAnchor(payload, { stationRequired: true });
    const label = this.findLabelByAnchor(anchor);
    if (!label) {
      const hints = this._anchorHints(anchor.stationId);
      throw httpError(404,
        `找不到签记录：工位 ${anchor.stationId} / 补打单号 ${anchor.orderId} / 盒号 ${anchor.boxNo}。` +
        `首张签必须是本工位已经出签的记录。${hints}`);
    }
    const alreadyAnchor = [...this.rolls.values()].find((r) => r.anchorLabelId === label.id);
    if (alreadyAnchor) {
      throw httpError(409, `该签（${anchor.orderId} ${anchor.boxNo}）已经是纸卷 ${alreadyAnchor.rollNo} 的第一张签，不能同时作为另一卷的首张`);
    }

    const now = this.clock();
    const roll = {
      rollNo,
      stationId: label.stationId,
      anchorLabelId: label.id,
      anchorSeq: label.seq,
      anchor: {
        stationId: label.stationId,
        orderId: label.orderId,
        boxNo: label.boxNo,
        completedAt: label.completedAt,
      },
      note: cleanToken(payload.note || payload.remark || payload.memo || '', '备注', { required: false, max: 120 }),
      source: payload.source || 'manual',
      registeredAt: now,
      updatedAt: null,
      revision: 1,
    };
    this.rolls.set(rollNo, roll);
    this.version += 1;
    this.save();

    const attribution = this.attributionMap();
    return {
      ok: true,
      roll: this.rollDto(roll, attribution),
      chain: this.chainDto(roll.stationId, attribution),
      version: this.version,
      savedAt: this.savedAt,
    };
  }

  _anchorHints(stationId) {
    const recent = this.stationLabels(stationId).slice(-6);
    if (!recent.length) return `（工位 ${stationId} 目前还没有任何出签记录）`;
    const list = recent.map((l) => `${l.orderId}/${l.boxNo}`).join('、');
    return `工位 ${stationId} 最近的出签：${list}。`;
  }

  // ------------------------------------------------------------- 召回查询

  /** 按纸卷号列表查询召回明细；一次同步计算共享同一归属版本。 */
  queryRecall(rollNos) {
    const nos = (Array.isArray(rollNos) ? rollNos : [rollNos])
      .map((n) => String(n || '').trim())
      .filter(Boolean);
    if (nos.length === 0) throw httpError(400, '请提供至少一个纸卷号（rollNos 或 rollA / rollB）');
    if (nos.length > MAX_RECALL_ROLLS) {
      throw httpError(400, `一次最多同时查询 ${MAX_RECALL_ROLLS} 个纸卷号（排查台同时查两个）`);
    }
    const missing = nos.find((n) => !this.rolls.has(n));
    if (missing) {
      const known = [...this.rolls.keys()];
      throw httpError(404, `纸卷号不存在：${missing}。已登记纸卷：${known.length ? known.join('、') : '（暂无）'}`);
    }

    const attribution = this.attributionMap();
    const rolls = nos.map((no) => this.rollDto(this.rolls.get(no), attribution));
    const merged = [];
    for (const dto of rolls) {
      for (const l of dto.labels) merged.push(l);
    }
    merged.sort((a, b) => a.seq - b.seq || a.stationId - b.stationId);

    // 一致性自检：请求的各卷区间在同一视图下互不重叠（由锚点链天然保证）。
    const seen = new Set();
    let overlap = false;
    for (const l of merged) {
      const k = l.id;
      if (seen.has(k)) overlap = true;
      seen.add(k);
    }

    return {
      query: { rollNos: nos },
      version: this.version,
      serverTime: this.clock(),
      savedAt: this.savedAt,
      rolls,
      merged,
      overlap,
      coherent: !overlap,
    };
  }

  // ------------------------------------------------------------- 分界更正

  /**
   * 更正同一工位上相邻两卷的分界（移动后一卷的首张锚点）。
   *
   * 载荷的规范化形态见 index.js 路由注释与 README。核心字段：
   *   stationId?        可由 laterRollNo 推断
   *   laterRollNo|rollB|rollNo  分界后侧（后一卷）纸卷号
   *   earlierRollNo|rollA       可选，用于校验它确实是链上的直接前一卷
   *   newAnchor|to|boundary|anchor: { stationId?, orderId, boxNo }
   *   expectedOldAnchor?        可选乐观锁 {orderId,boxNo}
   *   reason?
   *
   * 提交是同步原子的：校验全部通过后才改状态、升版本、原子落盘；
   * 任何并发查询都只能读到提交前（完整旧归属）或提交后（完整新归属）。
   */
  correctBoundary(payload = {}) {
    const stationFromPayload = normalizeStation(pickField(payload, ['stationId', 'station_id', 'station', 'stationNo', 'workstation']));
    const laterNo = extractRollNo(payload, ['laterRollNo', 'later_roll_no', 'targetRollNo', 'target_roll_no',
      'rollB', 'roll_b', 'secondRoll', 'roll2', 'rollNo', 'roll']);
    const earlierNo = extractRollNo(payload, ['earlierRollNo', 'earlier_roll_no', 'firstRoll', 'rollA', 'roll_a', 'roll1']);
    if (!laterNo) throw httpError(400, '更正分界需要指定分界后侧的纸卷号（laterRollNo / rollB）');
    const later = this.rolls.get(laterNo);
    if (!later) throw httpError(404, `纸卷号不存在：${laterNo}`);

    const stationId = stationFromPayload || later.stationId;
    if (stationFromPayload && stationFromPayload !== later.stationId) {
      throw httpError(400, `工位不一致：纸卷 ${laterNo} 登记在工位 ${later.stationId}，请求指定工位 ${stationFromPayload}`);
    }

    const chain = this.chainForStation(stationId);
    const laterIdx = chain.findIndex((r) => r.rollNo === laterNo);
    if (laterIdx < 0) throw httpError(409, `纸卷 ${laterNo} 不在工位 ${stationId} 的纸卷链中`);
    const earlier = laterIdx > 0 ? chain[laterIdx - 1] : null;
    if (!earlier) {
      throw httpError(400, `纸卷 ${laterNo} 是工位 ${stationId} 上登记的第一卷，前面没有相邻纸卷，无法更正「相邻两卷的分界」`);
    }
    if (earlierNo && earlierNo !== earlier.rollNo) {
      throw httpError(409, `与 ${laterNo} 相邻的前一卷是 ${earlier.rollNo}，不是请求中的 ${earlierNo}`);
    }

    // 新分界锚点（缺省工位继承本链工位）
    const anchor = extractAnchor(payload, { stationRequired: false });
    if (anchor.stationId === null) anchor.stationId = stationId;
    if (anchor.stationId !== stationId) {
      throw httpError(400, `新分界签属于工位 ${anchor.stationId}，但更正的是工位 ${stationId} 上相邻两卷的分界`);
    }
    const newLabel = this.findLabelByAnchor(anchor);
    if (!newLabel) {
      throw httpError(404, `新分界签不存在：工位 ${stationId} / 补打单号 ${anchor.orderId} / 盒号 ${anchor.boxNo}；请选择本工位已出签的记录`);
    }

    // 可选乐观锁：调用方看到的旧锚点必须与当前一致
    const expected = pickField(payload, ['expectedOldAnchor', 'expected', 'from', 'oldAnchor']);
    if (expected && typeof expected === 'object') {
      const exp = {
        orderId: cleanToken(pickField(expected, ['orderId', 'orderNo', 'order_id']), '旧分界单号', { required: false }),
        boxNo: normalizeBox(pickField(expected, ['boxNo', 'box', 'box_no'])),
      };
      if ((exp.orderId && exp.orderId !== later.anchor.orderId) || (exp.boxNo && exp.boxNo !== later.anchor.boxNo)) {
        throw httpError(409, `分界已被他人更正：当前 ${laterNo} 的首张是 ${later.anchor.orderId}/${later.anchor.boxNo}，与请求期望的旧分界不一致；请刷新后重试`);
      }
    }

    // 区间合法性：新锚点必须严格晚于前卷锚点，且严格早于后一卷（链上的下一卷）锚点。
    const nextRoll = laterIdx + 1 < chain.length ? chain[laterIdx + 1] : null;
    if (newLabel.seq <= earlier.anchorSeq) {
      throw httpError(400, `新分界（${newLabel.orderId}/${newLabel.boxNo}）必须晚于前卷 ${earlier.rollNo} 的首张签（${earlier.anchor.orderId}/${earlier.anchor.boxNo}）`);
    }
    if (nextRoll && newLabel.seq >= nextRoll.anchorSeq) {
      throw httpError(400, `新分界（${newLabel.orderId}/${newLabel.boxNo}）必须早于后相邻卷 ${nextRoll.rollNo} 的首张签（${nextRoll.anchor.orderId}/${nextRoll.anchor.boxNo}），否则会越过下一卷`);
    }

    const oldAnchor = { ...later.anchor };
    const unchanged = oldAnchor.orderId === newLabel.orderId && oldAnchor.boxNo === newLabel.boxNo && oldAnchor.stationId === newLabel.stationId;
    if (unchanged) {
      const attribution = this.attributionMap();
      return {
        ok: true,
        changed: false,
        message: '新分界与当前分界一致，无需更正',
        correction: null,
        pair: { earlierRollNo: earlier.rollNo, laterRollNo: laterNo },
        earlierRoll: this.rollDto(earlier, attribution),
        laterRoll: this.rollDto(later, attribution),
        chain: this.chainDto(stationId, attribution),
        version: this.version,
      };
    }

    // ---------- 原子提交点（之后全部同步完成，查询无法插入中间态） ----------
    const now = this.clock();
    later.anchorLabelId = newLabel.id;
    later.anchorSeq = newLabel.seq;
    later.anchor = {
      stationId: newLabel.stationId,
      orderId: newLabel.orderId,
      boxNo: newLabel.boxNo,
      completedAt: newLabel.completedAt,
    };
    later.updatedAt = now;
    later.revision = (later.revision || 1) + 1;

    const correction = {
      id: `C${String(++this.correctionSeq).padStart(4, '0')}`,
      seq: this.correctionSeq,
      at: now,
      stationId,
      earlierRollNo: earlier.rollNo,
      laterRollNo: laterNo,
      oldAnchor: { ...oldAnchor },
      newAnchor: {
        stationId: newLabel.stationId,
        orderId: newLabel.orderId,
        boxNo: newLabel.boxNo,
        seq: newLabel.seq,
        completedAt: newLabel.completedAt,
      },
      reason: cleanToken(payload.reason || payload.note || payload.remark || '', '更正原因', { required: false, max: 200 }),
      source: payload.source || 'manual',
      versionAfter: this.version + 1,
    };
    this.corrections.push(correction);
    this.version += 1;
    this.save();
    // ---------- 提交结束：磁盘上已是完整新归属 ----------

    const attribution = this.attributionMap();
    return {
      ok: true,
      changed: true,
      correction,
      pair: { earlierRollNo: earlier.rollNo, laterRollNo: laterNo },
      earlierRoll: this.rollDto(earlier, attribution),
      laterRoll: this.rollDto(later, attribution),
      chain: this.chainDto(stationId, attribution),
      version: this.version,
      savedAt: this.savedAt,
      recall: this.queryRecall([earlier.rollNo, laterNo]),
    };
  }

  // ------------------------------------------------------------- 纸卷排查样例

  /**
   * 预置一套可直接演练的纸卷场景（要求调度样例已载入、历史签已入台账）：
   * 工位1：R-FADE（褪色卷，首张 A-101）与相邻 R-GOOD（首张 A-103）；
   * 工位2：R-S2-A（B-201）与 R-S2-B（B-202）。
   * 注意：调用方应先 scheduler.loadSample()（它会重置并重建台账）。
   */
  loadPaperScenario() {
    const reg = (rollNo, stationId, orderId, boxNo, note) => {
      const res = this.registerRoll({ rollNo, stationId, orderId, boxNo, note, source: 'scenario' });
      return res.roll;
    };
    // 样例 SB-B1 已出 A-101..A-104；SB-B2 已出 B-201..B-202（由 scheduler.loadSample 入台账）
    const fade = reg('R-FADE-2026', 1, 'SB-B1', 'A-101', '库房发现褪色的一卷，登记其首张签 A-101');
    const good = reg('R-GOOD-2026', 1, 'SB-B1', 'A-103', '与褪色卷相邻的正常纸卷，分界当前在 A-103');
    const s2a = reg('R-S2-A', 2, 'SB-B2', 'B-201', '工位2 当卷');
    const s2b = reg('R-S2-B', 2, 'SB-B2', 'B-202', '工位2 相邻卷');
    return {
      scenario: 'paper-roll-recall-baseline',
      rolls: [fade.rollNo, good.rollNo, s2a.rollNo, s2b.rollNo],
      dualQuery: ['R-FADE-2026', 'R-GOOD-2026'],
      boundaryPair: { stationId: 1, earlierRollNo: 'R-FADE-2026', laterRollNo: 'R-GOOD-2026' },
      hint: '可把 R-GOOD-2026 的首张从 A-103 更正到 A-104，观察两卷区间整段移动',
    };
  }
}

module.exports = {
  RollRegistry,
  SCHEMA,
  normalizeStation,
  extractAnchor,
  extractRollNo,
  STATION_IDS,
};

/* 纸卷褪色召回排查台前端（零依赖原生 JS，挂到 window.RollConsole，由 app.js 轮询钩子驱动） */
'use strict';

(function () {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const RC_COLORS = ['#1d4ed8', '#0f766e', '#b45309', '#7c3aed', '#b91c1c', '#0369a1', '#be185d'];

  const ui = {
    data: null,          // 最近一次 /api/state 中的 rolls 轻量快照
    lastSignature: null,
    lastQueryNos: null,  // 最近一次召回查询的纸卷号
    editor: null,        // 正在编辑的分界更正上下文
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function fmtClock(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function colorFor(no) {
    let h = 0;
    for (const ch of String(no || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return RC_COLORS[h % RC_COLORS.length];
  }
  function rollTag(no, extra = '') {
    if (!no) return `<span class="rc-tag rc-none ${extra}">未登记</span>`;
    const c = colorFor(no);
    return `<span class="rc-tag ${extra}" style="color:${c};border-color:${c}55;background:${c}14">${esc(no)}</span>`;
  }
  function toastSafe(message, kind) {
    if (typeof window.toast === 'function') window.toast(message, kind);
    else { console[kind === 'err' ? 'error' : 'log'](message); }
  }
  async function apiSafe(path, options) {
    // 复用 app.js 的全局 api（含统一错误抛出）；若不存在则内置一份
    if (typeof window.api === 'function') return window.api(path, options);
    const res = await fetch(path, {
      method: (options && options.method) || 'GET',
      headers: options && options.body ? { 'Content-Type': 'application/json' } : undefined,
      body: options && options.body ? JSON.stringify(options.body) : undefined,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || (json && json.ok === false)) throw new Error((json && json.error) || `请求失败（HTTP ${res.status}）`);
    return json;
  }
  async function refreshMain() {
    if (typeof window.refresh === 'function') return window.refresh();
  }

  /* ------------------------------------------------------- 快照驱动渲染 */

  function onState(d) {
    if (!d || !d.rolls) return;
    ui.data = d.rolls;
    renderStoreBadge();
    renderDatalists(d);
    renderAnchorPicker();
    renderChain();
    renderCorrections();
    renderPersistNote();
    // 主页面「清空队列 / 载入样例」会连带重置纸卷领域：若当前召回的卷已不存在，回到空态
    if (ui.lastQueryNos) {
      const known = new Set(ui.data.rolls.map((r) => r.rollNo));
      if (ui.lastQueryNos.some((n) => !known.has(n))) {
        ui.lastQueryNos = null;
        renderRecallEmpty('纸卷台账已随队列场景重置；请重新登记或查询纸卷号。');
      }
    }
  }

  function renderStoreBadge() {
    const r = ui.data;
    const badge = $('#rollStoreBadge');
    const text = $('#rollStoreText');
    if (!badge || !text) return;
    badge.classList.remove('is-error', 'is-ok');
    if (r.saveError) {
      badge.classList.add('is-error');
      text.textContent = '纸卷台账落盘异常';
      return;
    }
    badge.classList.add('is-ok');
    text.textContent = `台账 v${r.version} · ${r.labelCount} 签 / ${r.rollCount} 卷 / ${r.correctionCount} 更正${r.savedAt ? ` · 已保存 ${fmtClock(r.savedAt)}` : ''}`;
  }

  function renderDatalists(d) {
    const rollList = $('#rollNoList');
    if (rollList) {
      const nos = new Set(ui.data.rolls.map((r) => r.rollNo));
      $('#recallRollA')?.setAttribute('list', 'rollNoList');
      rollList.innerHTML = [...nos].map((n) => `<option value="${esc(n)}"></option>`).join('');
    }
    const orderList = $('#orderIdList');
    if (orderList) {
      const ids = new Set();
      (d.orders || []).forEach((o) => ids.add(o.id));
      (ui.data.recentLabels || []).forEach((l) => ids.add(l.orderId));
      orderList.innerHTML = [...ids].map((id) => `<option value="${esc(id)}"></option>`).join('');
    }
    const boxList = $('#boxNoList');
    if (boxList) {
      const boxes = new Set((ui.data.recentLabels || []).map((l) => l.boxNo));
      boxList.innerHTML = [...boxes].map((b) => `<option value="${esc(b)}"></option>`).join('');
    }
  }

  function renderAnchorPicker() {
    const wrap = $('#anchorPickerList');
    const count = $('#anchorPickerCount');
    if (!wrap) return;
    const labels = (ui.data.recentLabels || []).slice().reverse(); // 最新在前
    const sig = labels.map((l) => `${l.id}:${l.rollNo || ''}`).join('|');
    if (sig === ui.lastSignature) return; // 500ms 轮询下避免无谓重建（保留滚动位置）
    ui.lastSignature = sig;
    if (count) count.textContent = labels.length ? `（最近 ${labels.length} 张，点击回填）` : '';
    if (!labels.length) {
      wrap.innerHTML = `<div class="anchor-empty">尚无出签记录。先在上方提交补打并等工位出签，或点右侧「载入纸卷排查样例」。</div>`;
      return;
    }
    wrap.innerHTML = labels.map((l) => `
      <button type="button" class="anchor-row" data-station="${l.stationId}" data-order="${esc(l.orderId)}" data-box="${esc(l.boxNo)}" title="点击回填：工位${l.stationId} / ${esc(l.orderId)} / ${esc(l.boxNo)}">
        <span class="ar-time mono">${fmtClock(l.completedAt)}</span>
        <span class="ar-st">工位${l.stationId}</span>
        <span class="ar-order mono">${esc(l.orderId)}</span>
        <span class="ar-box mono">${esc(l.boxNo)}</span>
        ${l.rollNo ? rollTag(l.rollNo, 'ar-roll') : '<span class="ar-roll rc-none">未归属</span>'}
      </button>`).join('');
  }

  function renderChain() {
    const panel = $('#chainPanel');
    if (!panel) return;
    const chains = ui.data.chains || {};
    panel.innerHTML = [1, 2].map((sid) => {
      const chain = chains[String(sid)] || chains[sid] || [];
      const current = chain.length ? chain[chain.length - 1] : null;
      let body;
      if (!chain.length) {
        body = `<div class="chain-empty">工位 ${sid} 还没有登记纸卷。用左侧表单的「工位 ${sid} + 补打单号 + 盒号」登记本卷第一张签。</div>`;
      } else {
        const rollsHtml = chain.map((r, i) => {
          const c = colorFor(r.rollNo);
          const node = `
            <div class="chain-roll ${r.isCurrent ? 'is-current' : ''}" style="--rc:${c}">
              <div class="chain-roll-no">${rollTag(r.rollNo)}</div>
              <div class="chain-anchor" title="首张签">首张 <b class="mono">${esc(r.anchor.orderId)}</b> / <b class="mono">${esc(r.anchor.boxNo)}</b></div>
              <div class="chain-count">区间 <b>${r.labelCount}</b> 张${r.isCurrent ? ' · 开放结尾' : ''}</div>
            </div>`;
          if (i === chain.length - 1) return node;
          const next = chain[i + 1];
          return `${node}
            <div class="chain-boundary" title="更正 ${r.rollNo} 与 ${next.rollNo} 的分界">
              <span class="boundary-line"></span>
              <button type="button" class="btn btn-ghost btn-sm boundary-btn"
                data-action="edit-boundary" data-station="${sid}"
                data-earlier="${esc(r.rollNo)}" data-later="${esc(next.rollNo)}">更正分界</button>
              <span class="boundary-line"></span>
            </div>`;
        }).join('');
        body = `<div class="chain-track">${rollsHtml}</div>`;
      }
      return `
        <div class="chain-station">
          <div class="chain-station-head">
            <span class="chain-station-name">工位 ${sid}</span>
            <span class="chain-current">当前卷：${current ? rollTag(current.rollNo) : '<span class="muted">未登记</span>'}</span>
          </div>
          ${body}
        </div>`;
    }).join('');
  }

  function renderCorrections() {
    const box = $('#correctionList');
    const count = $('#correctionCount');
    if (!box) return;
    const list = ui.data.corrections || [];
    if (count) count.textContent = list.length ? `（最近 ${list.length} 条）` : '';
    if (!list.length) {
      box.innerHTML = `<div class="correction-empty">暂无分界更正。更正会以原子事务提交并写入台账文件，强停重启后仍然生效。</div>`;
      return;
    }
    box.innerHTML = list.map((c) => `
      <div class="correction-item">
        <div class="cor-head">
          <span class="cor-id mono">${esc(c.id)}</span>
          <span class="cor-time mono">${fmtClock(c.at)}</span>
          <span class="cor-st">工位${c.stationId}</span>
          <span class="cor-pair">${rollTag(c.earlierRollNo)} ⇄ ${rollTag(c.laterRollNo)}</span>
        </div>
        <div class="cor-move mono">分界后卷首张：${esc(c.oldAnchor.orderId)}/${esc(c.oldAnchor.boxNo)}
          <span class="cor-arrow">→</span> ${esc(c.newAnchor.orderId)}/${esc(c.newAnchor.boxNo)}</div>
        ${c.reason ? `<div class="cor-reason">${esc(c.reason)}</div>` : ''}
      </div>`).join('');
  }

  function renderPersistNote() {
    const el = $('#rollPersistNote');
    if (!el) return;
    const r = ui.data;
    el.innerHTML = `
      <div class="persist-line"><span class="persist-dot ${r.loadedFromFile ? 'ok' : ''}"></span>
        ${r.loadedFromFile ? '进程重启后已从台账文件恢复全部签记录、登记与已确认更正' : '台账随每次出签 / 登记 / 更正同步原子落盘（临时文件 + rename），SIGKILL 强停也只可能留下完整旧版或完整新版'}</div>
      <div class="persist-path mono" title="台账文件路径">${esc(r.dataFile || 'data/roll-state.json')}</div>
      ${r.loadWarning ? `<div class="persist-warn">${esc(r.loadWarning)}</div>` : ''}`;
  }

  /* ------------------------------------------------------- 召回结果渲染 */

  function renderRecallEmpty(message) {
    const box = $('#recallResults');
    if (!box) return;
    box.innerHTML = `
      <div class="empty-state roll-empty">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/></svg>
        </div>
        <p>${esc(message || '填入两个纸卷号后查询；结果按同一个归属版本一次性给出两卷的逐张明细，可直接用于召回核对。')}</p>
      </div>`;
  }

  function recallTable(roll) {
    const rows = roll.labels.map((l, i) => `
      <tr>
        <td class="rec-seq">${i + 1}</td>
        <td class="mono rec-time">${fmtClock(l.completedAt)}</td>
        <td><span class="st-pill">工位 ${l.stationId}</span></td>
        <td class="mono rec-order">${esc(l.orderId)}</td>
        <td class="mono rec-box">${esc(l.boxNo)}</td>
      </tr>`).join('');
    return `
      <div class="table-wrap recall-table-wrap">
        <table class="recall-table">
          <thead><tr><th>张序</th><th>出签时间</th><th>工位</th><th>补打单号</th><th>盒号</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="5" class="rec-empty">该卷区间内暂无签记录</td></tr>`}</tbody>
        </table>
      </div>`;
  }

  function renderRecall(payload) {
    const box = $('#recallResults');
    if (!box) return;
    const meta = `
      <div class="recall-meta">
        <span class="recall-version">归属视图 v${payload.version}</span>
        <span>共 ${payload.merged.length} 张 · ${payload.rolls.length} 卷</span>
        <span class="${payload.coherent ? 'recall-coherent ok' : 'recall-coherent bad'}">${payload.coherent ? '✓ 同一版本完整一致、无重叠' : '⚠ 归属不一致'}</span>
        ${payload.savedAt ? `<span class="muted">台账保存于 ${fmtClock(payload.savedAt)}</span>` : ''}
      </div>`;
    const cards = payload.rolls.map((r) => `
      <section class="recall-roll-card" style="--rc:${colorFor(r.rollNo)}">
        <header class="recall-roll-head">
          ${rollTag(r.rollNo, 'recall-roll-name')}
          <span class="st-pill">工位 ${r.stationId}</span>
          ${r.isCurrent ? '<span class="current-flag">当前在卷 · 开放结尾</span>' : ''}
          <span class="recall-count">${r.labelCount} 张</span>
        </header>
        <div class="recall-anchor-line">本卷第一张签：<b class="mono">工位${r.anchor.stationId} · ${esc(r.anchor.orderId)} · ${esc(r.anchor.boxNo)}</b></div>
        ${recallTable(r)}
      </section>`).join('');

    const mergedRows = payload.merged.map((l, i) => `
      <tr>
        <td>${i + 1}</td>
        <td class="mono">${fmtClock(l.completedAt)}</td>
        <td>工位 ${l.stationId}</td>
        <td class="mono">${esc(l.orderId)}</td>
        <td class="mono">${esc(l.boxNo)}</td>
        <td>${rollTag(l.rollNo)}</td>
      </tr>`).join('');

    box.innerHTML = `${meta}
      <div class="recall-cols">${cards}</div>
      <details class="recall-merged-details" open>
        <summary>两卷合并时间线（按出签先后逐张排列，含纸卷归属）</summary>
        <div class="table-wrap">
          <table class="recall-table merged-table">
            <thead><tr><th>#</th><th>出签时间</th><th>工位</th><th>补打单号</th><th>盒号</th><th>归属纸卷</th></tr></thead>
            <tbody>${mergedRows || '<tr><td colspan="6" class="rec-empty">没有匹配的签</td></tr>'}</tbody>
          </table>
        </div>
      </details>`;
  }

  /* ------------------------------------------------------- 动作 */

  async function submitRegister(e) {
    e.preventDefault();
    const btn = $('#rollRegisterBtn');
    const body = {
      rollNo: $('#rollNoInput').value.trim(),
      stationId: $('#rollStationSelect').value,
      orderId: $('#rollOrderInput').value.trim(),
      boxNo: $('#rollBoxInput').value.trim(),
      note: $('#rollNoteInput').value.trim(),
    };
    if (!body.rollNo) return toastSafe('请填写纸卷号', 'err');
    if (!body.orderId || !body.boxNo) return toastSafe('请用工位、补打单号、盒号指明本卷第一张签', 'err');
    btn.disabled = true;
    try {
      const r = await apiSafe('/api/rolls', { method: 'POST', body });
      toastSafe(`纸卷 ${r.roll.rollNo} 已登记：首张 ${r.roll.anchor.boxNo}，当前区间 ${r.roll.labelCount} 张`, 'ok');
      $('#rollNoInput').value = '';
      $('#rollNoteInput').value = '';
      await refreshMain();
    } catch (err) {
      toastSafe(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function runRecall() {
    const a = $('#recallRollA').value.trim();
    const b = $('#recallRollB').value.trim();
    const nos = [a, b].filter(Boolean);
    if (!nos.length) { toastSafe('请至少填写一个纸卷号', 'err'); return; }
    const btn = $('#rollQueryBtn');
    btn.disabled = true;
    try {
      const q = nos.length === 2
        ? `/api/recall?rollA=${encodeURIComponent(nos[0])}&rollB=${encodeURIComponent(nos[1])}`
        : `/api/recall?rollNos=${encodeURIComponent(nos[0])}`;
      const payload = await apiSafe(q);
      ui.lastQueryNos = nos;
      renderRecall(payload);
    } catch (err) {
      ui.lastQueryNos = null;
      renderRecallEmpty(`查询失败：${err.message}`);
      toastSafe(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function openBoundaryEditor(stationId, laterNo, earlierNo) {
    const editor = $('#correctionEditor');
    if (!editor) return;
    try {
      const snap = await apiSafe('/api/rolls');
      const chain = snap.chains[String(stationId)] || [];
      const idx = chain.findIndex((r) => r.rollNo === laterNo);
      if (idx <= 0) { toastSafe('该卷没有相邻前卷，无法更正分界', 'err'); return; }
      const earlier = chain[idx - 1];
      const later = chain[idx];
      const next = idx + 1 < chain.length ? chain[idx + 1] : null;
      const candidates = (snap.ledger || []).filter((l) => l.stationId === Number(stationId)
        && l.seq > earlier.anchor.seq
        && (!next || l.seq < next.anchor.seq));
      if (!candidates.length) { toastSafe('当前相邻区间内没有可作为新分界的签', 'err'); return; }
      const currentIdx = candidates.findIndex((l) => l.orderId === later.anchor.orderId && l.boxNo === later.anchor.boxNo);
      ui.editor = { stationId: Number(stationId), laterNo, earlierNo: earlier.rollNo, candidates };
      editor.classList.remove('hidden');
      editor.innerHTML = `
        <div class="cor-editor-head">
          <b>更正分界：</b>${rollTag(earlier.rollNo)} 与 ${rollTag(laterNo)}
          <span class="muted">（工位 ${stationId}）</span>
        </div>
        <p class="field-tip" style="margin:4px 0 8px">
          选择更正后「${esc(laterNo)} 的第一张签」（分界随之移动；区间内签会整段改归属，提交为原子操作）。
        </p>
        <label class="field-label" for="boundaryLabelSelect">新分界后的第一张签</label>
        <select id="boundaryLabelSelect">
          ${candidates.map((l, i) => `<option value="${i}" ${i === currentIdx ? 'selected' : ''}>#${l.seq} ${fmtClock(l.completedAt)} · ${esc(l.orderId)} · ${esc(l.boxNo)}</option>`).join('')}
        </select>
        <label class="field-label" for="boundaryReason" style="margin-top:8px">更正原因（可选）</label>
        <input id="boundaryReason" type="text" maxlength="200" placeholder="如：现场核对纸卷接头位置 / 值班员复核" />
        <div class="cor-editor-actions">
          <button type="button" class="btn btn-primary btn-sm" id="boundarySubmitBtn">确认更正（原子提交）</button>
          <button type="button" class="btn btn-ghost btn-sm" id="boundaryCancelBtn">取消</button>
        </div>`;
      $('#boundaryCancelBtn', editor).addEventListener('click', closeEditor);
      $('#boundarySubmitBtn', editor).addEventListener('click', submitBoundary);
      editor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      toastSafe(err.message, 'err');
    }
  }

  function closeEditor() {
    const editor = $('#correctionEditor');
    if (!editor) return;
    editor.classList.add('hidden');
    editor.innerHTML = '';
    ui.editor = null;
  }

  async function submitBoundary() {
    const ed = ui.editor;
    if (!ed) return;
    const sel = $('#boundaryLabelSelect');
    const reason = $('#boundaryReason') ? $('#boundaryReason').value.trim() : '';
    const candidate = ed.candidates[Number(sel.value)];
    const btn = $('#boundarySubmitBtn');
    btn.disabled = true;
    try {
      const r = await apiSafe('/api/rolls/boundary/correct', {
        method: 'POST',
        body: {
          stationId: ed.stationId,
          laterRollNo: ed.laterNo,
          newAnchor: { stationId: ed.stationId, orderId: candidate.orderId, boxNo: candidate.boxNo },
          reason,
        },
      });
      if (r.changed === false) { toastSafe('新分界与当前一致，未产生更正', 'info'); }
      else {
        toastSafe(`分界已原子更正：${r.correction.oldAnchor.boxNo} → ${r.correction.newAnchor.boxNo}；查询现在只看到完整新归属`, 'ok', 5200);
        if (r.recall) {
          ui.lastQueryNos = [ed.earlierNo, ed.laterNo];
          renderRecall(r.recall);
        }
      }
      closeEditor();
      await refreshMain();
    } catch (err) {
      toastSafe(err.message, 'err', 6000);
      btn.disabled = false;
    }
  }

  async function loadScenario() {
    const btn = $('#rollScenarioBtn');
    btn.disabled = true;
    try {
      const r = await apiSafe('/api/rolls/scenario', { method: 'POST' });
      const q = r.paper && r.paper.dualQuery ? r.paper.dualQuery : [];
      if (q[0]) $('#recallRollA').value = q[0];
      if (q[1]) $('#recallRollB').value = q[1];
      toastSafe('纸卷排查样例已载入：工位1 的 R-FADE-2026 / R-GOOD-2026 可直接查询与更正分界', 'ok', 5200);
      await refreshMain();
      if (q.length === 2) await runRecall();
    } catch (err) {
      toastSafe(err.message, 'err', 6000);
    } finally {
      btn.disabled = false;
    }
  }

  async function resetRolls() {
    if (!window.confirm('确定清空纸卷台账吗？\n\n将删除全部出签归属、纸卷登记与分界更正记录（调度队列中的订单不受影响），并立即落盘空台账。')) return;
    const btn = $('#rollResetBtn');
    btn.disabled = true;
    try {
      await apiSafe('/api/rolls/reset', { method: 'POST' });
      ui.lastQueryNos = null;
      closeEditor();
      renderRecallEmpty('纸卷台账已清空。可重新登记纸卷，或载入纸卷排查样例。');
      toastSafe('纸卷台账已清空并落盘', 'ok');
      await refreshMain();
    } catch (err) {
      toastSafe(err.message, 'err', 6000);
    } finally {
      btn.disabled = false;
    }
  }

  /* ------------------------------------------------------- 初始化 */

  function init() {
    const form = $('#rollRegisterForm');
    if (!form) return; // 页面结构未包含排查区时静默
    form.addEventListener('submit', submitRegister);
    $('#rollQueryForm').addEventListener('submit', (e) => { e.preventDefault(); runRecall(); });
    $('#rollScenarioBtn').addEventListener('click', loadScenario);
    $('#rollResetBtn').addEventListener('click', resetRolls);

    // 最近出签记录点击回填
    $('#anchorPickerList').addEventListener('click', (e) => {
      const row = e.target.closest('.anchor-row');
      if (!row) return;
      $('#rollStationSelect').value = String(row.dataset.station);
      $('#rollOrderInput').value = row.dataset.order || '';
      $('#rollBoxInput').value = row.dataset.box || '';
      $('#rollNoInput').focus();
      toastSafe(`已回填首张签：工位${row.dataset.station} / ${row.dataset.order} / ${row.dataset.box}，请填写纸卷号`, 'info', 2600);
    });

    // 链上「更正分界」按钮（事件委托，链面板随轮询重建）
    $('#chainPanel').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action="edit-boundary"]');
      if (!btn) return;
      openBoundaryEditor(btn.dataset.station, btn.dataset.later, btn.dataset.earlier);
    });

    renderRecallEmpty();
  }

  window.RollConsole = { init, onState };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

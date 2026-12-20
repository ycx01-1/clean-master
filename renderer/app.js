/* 清理助手 Pro · 渲染进程逻辑 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const CAT_ORDER = ['缓存垃圾', '更新残留', '应用缓存', '系统占用', '自动发现'];
const CAT_COLOR = { 缓存垃圾: '#0f9d63', 更新残留: '#2563eb', 应用缓存: '#c47a06', 系统占用: '#d13b2f', 自动发现: '#7c5cff' };
const RISK_TEXT = { safe: '放心删', caution: '看说明', keep: '别手删' };
const VERDICT = {
  safe: { ico: 'check-circle', title: '可以放心删', sub: '这是软件自动生成的缓存/临时文件，删掉后软件会自己重建，不会丢你的个人数据。' },
  caution: { ico: 'warning', title: '看清楚再删', sub: '这里可能有你的账号、下载内容或配置。点开下面的说明，确认没有你要的东西再删。' },
  keep: { ico: 'prohibit', title: '别直接删这个目录', sub: '这是系统/个人数据，直接删会出问题。请用下方提供的命令或设置来处理。' },
};

const S = {
  env: null, drive: 'C', items: [], found: [], bigfiles: [], staging: [], dups: [],
  dupSel: new Set(),
  sel: new Map(), details: new Map(), filter: '', activeId: null, catFilter: null,
  aiTab: 'doc', aiChat: [], aiItemId: null,
  aiCfg: { baseUrl: '', model: '', hasKey: false, enabled: true, keyTail: '' }, aiPending: false,
};

/* ---------- 工具 ---------- */
function fmt(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i >= 3 ? n.toFixed(2) : n >= 100 ? Math.round(n) : n.toFixed(1)) + ' ' + u[i];
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const basename = p => String(p || '').split('\\').filter(Boolean).pop() || p;

let toastTimer;
function toast(msg, err) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  t.hidden = false; clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, err ? 6000 : 3200);
}
async function call(method, ...args) {
  try {
    return await window.Engine[method](...args);
  } catch (e) { toast(method + ' 失败：' + e.message, true); throw e; }
}

/* ---------- 启动 ---------- */
async function boot() {
  try { S.env = await call('env'); } catch { return; }
  try { S.aiCfg = await window.Engine.aiConfig(); } catch {}
  renderDrives();
  const biggest = [...S.env.drives].sort((a, b) => (a.free / a.total) - (b.free / b.total))[0];
  if (biggest) S.drive = biggest.letter;
  renderDrives();
  loadStaging();
  scan(S.drive);
}

function renderDrives() {
  $('#tbDrives').innerHTML = S.env.drives.map(d => {
    const used = d.total - d.free, pct = Math.round(used / d.total * 100);
    const cls = pct > 92 ? 'crit' : pct > 82 ? 'tight' : '';
    return `<button class="tb-drive ${cls} ${d.letter === S.drive ? 'on' : ''}" data-drive="${d.letter}">
      <div class="td-top"><b>${d.letter}: 盘</b><span>剩 ${fmt(d.free)}</span></div>
      <div class="td-meter"><i style="width:${pct}%"></i></div>
    </button>`;
  }).join('');
}

/* ---------- 扫描（并发调度） ---------- */
let scanToken = 0; // 防止重复扫描竞态
async function scan(drive, force = false) {
  const myToken = ++scanToken;
  S.drive = drive; S.items = []; S.found = []; S.details.clear(); S.sel.clear(); S.activeId = null;
  renderDrives(); renderCatSummary(); renderList(); updateSel(); renderDetailEmpty();
  $('#scanProgress').hidden = false; $('#spFill').style.width = '2%';
  let rules;
  try { rules = await call('rules', drive); } catch { $('#scanProgress').hidden = true; return; }
  if (force) { try { await call('clearCache'); } catch {} }
  const t0 = Date.now();
  let done = 0;
  const CONC = 6; // 并发 worker 数：兼顾提速与磁盘 I/O
  let cursor = 0;
  async function worker() {
    while (cursor < rules.length && scanToken === myToken) {
      const i = cursor++;
      const r = rules[i];
      try {
        const s = await call('scanItem', { paths: r.paths, noScan: r.noScan, force: !!force });
        S.items.push({ ...r, ...s });
      } catch { S.items.push({ ...r, missing: true }); }
      done++;
      if (scanToken !== myToken) return;
      $('#spFill').style.width = Math.round(done / rules.length * 100) + '%';
      $('#spText').textContent = `正在扫描 ${drive}: 盘 · ${done}/${rules.length} · ${r.name}`;
      renderCatSummary(); renderList();
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  if (scanToken !== myToken) return;
  $('#scanProgress').hidden = true;
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  const gone = S.items.filter(x => x.missing).length;
  const cachedN = S.items.filter(x => x.cached).length;
  toast(`扫描完成（${sec}秒）：${S.items.length - gone} 项可查看` +
    (gone ? `（${gone} 项本机不存在，已隐藏）` : '') +
    (cachedN > 0 ? ` · ${cachedN} 项用缓存秒出，点「重新扫描」可强制刷新` : ''));
}

/* ---------- 一键智能清理 ---------- */
$('#btnSmartClean').addEventListener('click', async () => {
  const safe = S.items.filter(it => it.risk === 'safe' && !it.missing && !it.noScan && (it.bytes || 0) > 0);
  if (!safe.length) { toast('扫描完成后才能一键清理，当前没有可自动处理的放心删项', true); return; }
  // 自动勾选所有 safe 项
  S.sel.clear();
  safe.forEach(it => itemPaths(it).forEach(p => S.sel.set(p, { bytes: (it.bytes || 0) / itemPaths(it).length })));
  updateSel(); renderList();
  const bytes = safe.reduce((a, b) => a + (b.bytes || 0), 0);
  const caution = S.items.filter(it => it.risk === 'caution' && !it.missing).length;
  const ok = confirm(
    `⚡ 一键智能清理\n\n已自动勾选 ${safe.length} 个「放心删」项，预计可释放 ${fmt(bytes)}。\n` +
    `这些全是软件缓存/临时文件，删除后会自动重建，不会丢个人文件。\n\n` +
    (caution ? `另有 ${caution} 个「看说明」项未勾选——它们可能含你的数据，需要你自己判断。\n\n` : '') +
    `确认后这些项会先移入暂存区，随时可还原。继续吗？`
  );
  if (!ok) { S.sel.clear(); updateSel(); renderList(); return; }
  $('#btnStage').click();
});

/* ---------- 分类概览 ---------- */
function visibleItems() {
  const all = [...S.items, ...S.found].filter(x => !x.missing);
  const f = S.filter.trim().toLowerCase();
  let list = f ? all.filter(it => (it.name + ' ' + (it.paths || []).join(' ') + ' ' + (it.cat || '')).toLowerCase().includes(f)) : all;
  if (S.catFilter) list = list.filter(it => it.cat === S.catFilter);
  return list.sort((a, b) => {
    const ga = CAT_ORDER.indexOf(a.cat), gb = CAT_ORDER.indexOf(b.cat);
    if (ga !== gb) return (ga < 0 ? 99 : ga) - (gb < 0 ? 99 : gb);
    return (b.bytes || 0) - (a.bytes || 0);
  });
}
function renderCatSummary() {
  const cats = [...new Set(S.items.filter(x => !x.missing).map(x => x.cat))];
  const cards = cats.map(c => {
    const items = S.items.filter(x => x.cat === c && !x.missing);
    const bytes = items.reduce((a, b) => a + (b.bytes || 0), 0);
    return `<div class="cat-card ${S.catFilter === c ? 'on' : ''}" data-cat="${esc(c)}">
      <div class="cc-top"><span class="cc-dot" style="background:${CAT_COLOR[c] || '#888'}"></span>${esc(c)}</div>
      <div class="cc-size">${fmt(bytes)}</div>
      <div class="cc-cnt">${items.length} 项</div>
    </div>`;
  }).join('');
  $('#catSummary').innerHTML = cards;
}

/* ---------- 列表 ---------- */
function itemPaths(it) { return it.paths || [it.path]; }
function isSel(p) { return S.sel.has(p); }
function selState(it) {
  const ps = itemPaths(it); const n = ps.filter(isSel).length;
  return n === 0 ? 'none' : n === ps.length ? 'all' : 'part';
}
function renderList() {
  const list = $('#cleanList');
  const rows = visibleItems();
  $('#cleanEmpty').hidden = rows.length > 0;
  const html = []; let lastCat = null;
  for (const it of rows) {
    if (it.cat !== lastCat) {
      lastCat = it.cat;
      html.push(`<div class="cat-head"><span class="ch-dot" style="background:${CAT_COLOR[it.cat] || '#888'}"></span>${esc(it.cat)}</div>`);
    }
    html.push(rowHtml(it));
    if (it._open) html.push(childrenHtml(it));
  }
  list.innerHTML = html.join('');
}
function rowHtml(it) {
  const st = selState(it), path = itemPaths(it)[0] || '';
  const risk = it.risk || (it.auto ? 'caution' : 'safe');
  const sizeTxt = it.noScan ? '系统项' : (it.missing ? '不存在' : fmt(it.bytes));
  const staged = it._staged ? '<span class="tag staged">已入暂存</span>' : '';
  const auto = it.auto ? '<span class="tag">未收录</span>' : '';
  const trunc = it.truncated ? '<span class="tag" title="目录太大，扫描超时，实际大小可能更大">估算</span>' : '';
  const cachedTag = it.cached ? '<span class="tag cached" title="来自 10 分钟内的缓存结果；点右上「重新扫描」可强制刷新">缓存</span>' : '';
  return `<div class="item-row ${it._open ? 'open' : ''} ${S.activeId === it.id ? 'on' : ''}" data-id="${esc(it.id)}">
    <label class="chk"><input type="checkbox" data-pick="${esc(it.id)}" ${st === 'all' ? 'checked' : ''} ${risk === 'keep' ? 'disabled' : ''}></label>
    <div class="nm">
      <div class="t1">${esc(it.name)} ${auto} ${staged} ${trunc} ${cachedTag}</div>
      <div class="t2">${esc(path)}</div>
    </div>
    <div class="sz"><b>${sizeTxt}</b>${it.truncated ? '<span class="tiny">+</span>' : ''}</div>
    <div><span class="risk ${risk}">${RISK_TEXT[risk] || '确认'}</span></div>
    <div class="chev">${icon('caret-right', 14)}</div>
  </div>`;
}
function childrenHtml(it) {
  const path = itemPaths(it)[0], d = S.details.get(path);
  if (!d) return `<div class="children"><div class="children-head">正在读取目录明细…</div></div>`;
  if (d.error) return `<div class="children"><div class="children-head" style="color:var(--bad)">${esc(d.error)}</div></div>`;
  const kids = d.children.filter(c => c.bytes > 0).slice(0, 60);
  const head = `<div class="children-head"><span class="grow">共 ${d.children.length} 个子项 · ${fmt(d.total)}${d.truncated ? ' · 已截断' : ''}</span>
    <button class="link" data-ckall="${esc(it.id)}">全选</button><button class="link" data-cknone="${esc(it.id)}">清空</button></div>`;
  if (!kids.length) return `<div class="children">${head}<div class="children-head">这里没有可单独删的子项。</div></div>`;
  return `<div class="children">${head}` + kids.map(c => `<label class="child" data-child="${esc(c.path)}">
    <span class="chk"><input type="checkbox" ${isSel(c.path) ? 'checked' : ''} data-cpick="${esc(c.path)}"></span>
    <span class="cname">${c.isDir ? '▸ ' : ''}${esc(c.name)}${c.isDir ? ' <span class="hint">目录</span>' : ''}</span>
    <span class="csz">${fmt(c.bytes)}</span>
  </label>`).join('') + `</div>`;
}

/* ---------- 详情：一眼看懂 ---------- */
function renderDetailEmpty() {
  if (S.aiTab === 'ai') { renderAI(); return; }
  $('#dpBody').innerHTML = `<div class="detail-empty"><div class="de-ring">${icon('question', 20)}</div><p>点左侧任意一项</p>
    <p class="tiny">这里告诉你：这是什么、为什么占空间、删了会怎样、怎么恢复、该不该删。想追问就切到「问 AI」。</p></div>`;
}
function autoText(it) {
  const hints = (it.hints || []).map(h => '· ' + h).join(' ');
  const kinds = (it.kinds || []).join('、');
  return {
    what: `这是自动发现的大目录「${it.name}」，不在内置清单里。` + (kinds ? `从文件类型看主要是：${kinds}。` : '') + (hints ? ` 按命名判断：${hints}` : ' 命名上看不出用途，请先展开看内容。'),
    why: `该目录约 ${fmt(it.bytes)}，包含 ${(it.files || 0).toLocaleString()} 个文件。`,
    del: '因为不在内置清单里，删除前请务必展开子项逐个确认：里面可能同时有「程序文件」和「你的数据」。',
    restore: '移入暂存区后随时可还原；彻底删除后不可恢复。',
  };
}
function renderDetail(it) {
  const p = itemPaths(it)[0], d = S.details.get(p);
  const risk = it.risk || (it.auto ? 'caution' : 'safe');
  const v = VERDICT[risk] || VERDICT.caution;
  const txt = it.text || autoText(it);
  const types = (d && !d.error && d.ext) ? d.ext.slice(0, 6).map(t => {
    const max = d.ext[0]?.bytes || 1;
    return `<div class="type"><span>${esc(t.ext || '无扩展名')}</span><span class="tb"><i style="width:${Math.max(3, t.bytes / max * 100)}%"></i></span><span class="tv">${fmt(t.bytes)}</span></div>`;
  }).join('') : '';
  const cmdBlock = it.cmd ? `<div class="qa"><div class="q">${icon('wrench', 13)} 正确处理方式</div>
    <div class="cmdb"><code>${esc(it.cmd)}</code><button data-copy="${esc(it.cmd)}">${icon('copy', 12)} 复制</button></div>
    <p class="tiny" style="margin-top:6px">${esc(it.cmdNote || '')}</p></div>` : '';
  const canAct = risk !== 'keep';
  const actionBtn = canAct
    ? `<button class="btn" data-reveal="${esc(p)}">${icon('folder-open', 14)}打开位置</button>
       <button class="btn ${selState(it) === 'all' ? '' : 'primary'}" data-pick2="${esc(it.id)}">${selState(it) === 'all' ? '取消选择' : '选择此项'}</button>`
    : `<button class="btn" data-reveal="${esc(p)}">${icon('folder-open', 14)}打开位置</button>`;
  if (S.aiTab === 'ai') { renderAI(); return; }
  $('#dpBody').innerHTML = `<div class="detail-body">
    <h3>${esc(it.name)}</h3>
    <div class="dpath" data-reveal="${esc(p)}">${esc(p)} ${icon('caret-right', 11)}</div>
    <div class="verdict ${risk}">
      <div class="vd-top"><span class="vd-ico">${icon(v.ico, 16)}</span>${v.title}</div>
      <div class="vd-sub">${v.sub}</div>
    </div>
    <div class="kpis">
      <div class="kpi"><b>${it.bytes ? fmt(it.bytes) : (it.noScan ? '—' : '0 B')}</b><span>占用空间</span></div>
      <div class="kpi"><b>${d && !d.error ? fmt(d.total) : (it.bytes ? fmt(it.bytes) : '—')}</b><span>实测大小</span></div>
      <div class="kpi"><b>${d && !d.error ? d.files.toLocaleString() : (it.files || 0).toLocaleString()}</b><span>文件数</span></div>
      <div class="kpi"><b>${d && !d.error && d.newest ? new Date(d.newest).toLocaleDateString('zh-CN') : '—'}</b><span>最近修改</span></div>
    </div>
    <div class="qa"><div class="q">${icon('question', 13)} 这是什么</div><div class="a">${esc(txt.what)}</div></div>
    <div class="qa"><div class="q">${icon('trend-up', 13)} 为什么占这么多</div><div class="a">${esc(txt.why)}</div></div>
    <div class="qa"><div class="q">${icon('trash', 13)} 删了会怎样</div><div class="a strong">${esc(txt.del)}</div></div>
    <div class="qa"><div class="q">${icon('arrow-u-up-left', 13)} 怎么恢复</div><div class="a">${esc(txt.restore)}</div></div>
    ${types ? `<div class="qa"><div class="q">${icon('puzzle-piece', 13)} 里面主要是什么文件</div><div class="types">${types}</div></div>` : ''}
    ${cmdBlock}
    <div class="detail-actions">${actionBtn}</div>
    <button class="ai-ask-bar" data-ai-open>
      <span class="ab-ico">${icon('robot', 18)}</span>
      <span class="ab-txt"><b>还有疑问？问 AI</b><small>直接问"能不能删 / 为什么这么大 / 会不会丢文件"</small></span>
      <span class="ab-go">${icon('arrow-right', 15)}</span>
    </button>
  </div>`;
}

/* ---------- AI 问答面板 ---------- */
function activeItem() { return findItem(S.activeId); }
function aiRemoteOn() { return !!(S.aiCfg && S.aiCfg.enabled && S.aiCfg.hasKey); }
function renderAI() {
  const it = activeItem();
  const body = $('#dpBody');
  const remote = aiRemoteOn();
  if (!it) {
    body.innerHTML = `<div class="ai-wrap">
      <div class="ai-hero"><div class="ai-hero-ico">${icon('robot', 22)}</div><b>清理助手 AI</b>
        <p>先点左侧任意一项，我就能结合它的真实数据回答你的问题。${remote ? `已接入大模型「${esc(S.aiCfg.model)}」，会真正推理后回答。` : '当前是本地规则速答：用这一项的真实扫描数据和内置说明即时生成，不联网。'}</p></div>
      <div class="ai-hint">例如：这个能删吗？为什么占这么大？删了会怎样？会不会丢我的文件？</div>
      <button class="ai-foot ${remote ? 'remote' : ''}" id="aiModelBtn">${remote ? `大模型深度思考 · ${esc(S.aiCfg.model)} · 点击设置` : '本地规则速答（未接大模型）· 点击接入 DeepSeek 等'}</button>
    </div>`;
    return;
  }
  const name = it.name || '';
  const chips = window.AI ? window.AI.quick : [];
  const chipHtml = chips.map(q => `<button class="ai-chip" data-ai-q="${esc(q)}">${esc(q)}</button>`).join('');
  const msgs = S.aiChat.length
    ? S.aiChat.map(m => m.role === 'user'
        ? `<div class="ai-msg user"><div class="am-bubble">${esc(m.text)}</div></div>`
        : `<div class="ai-msg bot${m.pending ? ' pending' : ''}"><div class="am-avatar">${icon('robot', 13)}</div><div class="am-bubble">${m.pending ? `<span class="ai-think"><i></i><i></i><i></i></span> 正在思考…` : (window.AI ? window.AI.render(m.text) : esc(m.text))}</div></div>`).join('')
    : `<div class="ai-welcome"><div class="ai-hero-ico">${icon('robot', 22)}</div><b>关于「${esc(name)}」，随便问我</b>
        <p>${remote ? `已接入大模型「${esc(S.aiCfg.model)}」：每次都会把这一项的真实数据交给模型推理后回答。` : '本地规则速答：识别你的问题意图，再结合这一项的真实扫描数据与内置说明即时生成——不是预存固定答案，每一项回答都不同。'}</p></div>`;
  body.innerHTML = `<div class="ai-wrap">
    <div class="ai-ctx">正在讨论：<b>${esc(name)}</b><span class="tiny">${esc(itemPaths(it)[0] || '')}</span></div>
    <div class="ai-msgs" id="aiMsgs">${msgs}</div>
    <div class="ai-chips">${chipHtml}</div>
    <div class="ai-input-row">
      <input id="aiInput" type="text" placeholder="问点什么，比如：这个能删吗？" autocomplete="off">
      <button class="btn primary" id="aiSend">${icon('paper-plane-right', 13)}发送</button>
    </div>
    <button class="ai-foot ${remote ? 'remote' : ''}" id="aiModelBtn">${remote ? `大模型深度思考 · ${esc(S.aiCfg.model)} · 点击设置` : '本地规则速答（未接大模型）· 点击接入 DeepSeek 等'}</button>
  </div>`;
  const ms = $('#aiMsgs'); if (ms) ms.scrollTop = ms.scrollHeight;
}
async function aiAsk(q) {
  const it = activeItem();
  if (!it) { toast('请先点左侧选中一项', true); return; }
  q = String(q || '').trim();
  if (!q) return;
  if (S.aiPending) { toast('上一个问题还在思考中，稍等一下'); return; }
  S.aiChat.push({ role: 'user', text: q });
  const detail = S.details.get(itemPaths(it)[0]);
  if (!aiRemoteOn()) {
    let ans;
    try { ans = window.AI.answer(q, it, detail); }
    catch (e) { ans = '回答出错了：' + e.message; }
    S.aiChat.push({ role: 'bot', text: ans });
    renderAI();
    const inp = $('#aiInput'); if (inp) inp.focus();
    return;
  }
  S.aiPending = true;
  S.aiChat.push({ role: 'bot', text: '', pending: true });
  renderAI();
  try {
    const r = await window.Engine.aiChat({ question: q, system: window.AI.context(it, detail) });
    S.aiChat[S.aiChat.length - 1] = { role: 'bot', text: r.text || '（模型没有返回内容）' };
  } catch (e) {
    let local = '';
    try { local = window.AI.answer(q, it, detail); } catch {}
    S.aiChat[S.aiChat.length - 1] = { role: 'bot', text: `**大模型调用失败**：${e.message}\n\n下面先用本地规则速答给你参考：\n\n${local}` };
  } finally { S.aiPending = false; renderAI(); }
  const inp = $('#aiInput'); if (inp) inp.focus();
}
function switchDPTab(tab) {
  S.aiTab = tab;
  $$('.dp-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  if (tab === 'ai') {
    const it = activeItem();
    if (it && S.aiItemId !== it.id) { S.aiChat = []; S.aiItemId = it.id; }
    renderAI();
  } else {
    renderDetailEmpty();
    const it = activeItem();
    if (it) renderDetail(it);
  }
}

/* ---------- 交互 ---------- */
function findItem(id) { return [...S.items, ...S.found].find(x => x.id === id); }
async function openItem(id, expand) {
  const it = findItem(id); if (!it) return;
  S.activeId = id;
  if (expand !== undefined) {
    if (expand && !it._open) { it._open = true; const p = itemPaths(it)[0]; if (!S.details.has(p)) { renderList(); await loadDetail(it); } }
    else if (!expand) { it._open = !it._open; const p = itemPaths(it)[0]; if (it._open && !S.details.has(p)) { renderList(); await loadDetail(it); } }
  } else { const p = itemPaths(it)[0]; if (!it._open) it._open = true; if (!S.details.has(p)) await loadDetail(it); }
  if (S.aiTab === 'ai' && S.aiItemId !== it.id) { S.aiChat = []; S.aiItemId = it.id; }
  renderList(); renderDetail(it);
}
async function loadDetail(it) {
  const p = itemPaths(it)[0]; if (!p) return;
  if (S.details.has(p)) return;
  S.details.set(p, null); renderList();
  try { S.details.set(p, await call('detail', p)); }
  catch (e) { S.details.set(p, { error: '读取失败：' + e.message, children: [], total: 0 }); }
  renderList(); if (S.activeId === it.id) renderDetail(it);
}

function selectionBytes() { let b = 0; for (const v of S.sel.values()) b += v.bytes || 0; return b; }
function updateSel() {
  $('#selCount').textContent = S.sel.size; $('#selSize').textContent = fmt(selectionBytes());
  $('#btnStage').disabled = S.sel.size === 0;
}

function renderAiCfgModal() {
  const c = S.aiCfg || {};
  $('#aiBase').value = c.baseUrl || '';
  $('#aiModel').value = c.model || '';
  $('#aiKey').value = '';
  $('#aiKey').placeholder = c.hasKey ? ('已保存（尾号 ' + (c.keyTail || '****') + '），留空表示不改') : 'sk-...（不填则继续用本地规则速答）';
  $('#aiEnabled').checked = c.enabled !== false;
}

document.addEventListener('click', async e => {
  const t = e.target;
  // AI 模型设置
  if (t.closest('#aiModelBtn')) {
    renderAiCfgModal(); $('#aiModal').hidden = false;
    setTimeout(() => { const el = (S.aiCfg && S.aiCfg.hasKey) ? $('#aiModel') : $('#aiKey'); if (el) el.focus(); }, 40);
    return;
  }
  if (t.closest('[data-close-ai]')) { $('#aiModal').hidden = true; return; }
  // 详情面板 tab 切换
  const tab = t.closest('.dp-tab'); if (tab) { switchDPTab(tab.dataset.tab); return; }
  // AI 引导条 / 快捷问题 / 发送
  if (t.closest('[data-ai-open]')) { switchDPTab('ai'); return; }
  const chip = t.closest('[data-ai-q]'); if (chip) { aiAsk(chip.dataset.aiQ); return; }
  if (t.closest('#aiSend')) {
    const inp = $('#aiInput'); if (inp && inp.value.trim()) { aiAsk(inp.value); inp.value = ''; }
    return;
  }
  // 顶部 AI 助手按钮：切到 AI tab 并聚焦输入框
  if (t.closest('#btnAI')) {
    switchView('clean'); switchDPTab('ai');
    setTimeout(() => { const i = $('#aiInput'); if (i) i.focus(); }, 60);
    return;
  }
  // 重新扫描（强制绕过缓存）
  if (t.closest('#btnRescan')) { scan(S.drive, true); return; }
  // 磁盘切换
  const dr = t.closest('[data-drive]'); if (dr) { scan(dr.dataset.drive); return; }
  // 导航
  const nav = t.closest('.nav-item'); if (nav) { switchView(nav.dataset.view); return; }
  // 分类筛选
  const cat = t.closest('.cat-card'); if (cat) { S.catFilter = S.catFilter === cat.dataset.cat ? null : cat.dataset.cat; renderCatSummary(); renderList(); return; }
  // 子项勾选
  const cpick = t.closest('[data-cpick]'); if (cpick) {
    const p = cpick.dataset.cpick;
    const owner = [...S.items, ...S.found].find(x => { const d = S.details.get(itemPaths(x)[0]); return d && d.children && d.children.some(c => c.path === p); });
    const c = owner ? S.details.get(itemPaths(owner)[0]).children.find(c => c.path === p) : null;
    if (isSel(p)) S.sel.delete(p); else S.sel.set(p, { bytes: c?.bytes || 0 });
    updateSel(); renderList(); return;
  }
  // 整项勾选
  const pick = t.closest('[data-pick]'); if (pick) {
    const it = findItem(pick.dataset.pick); if (!it) return;
    const all = selState(it) === 'all';
    for (const p of itemPaths(it)) { if (all) S.sel.delete(p); else S.sel.set(p, { bytes: (it.bytes || 0) / itemPaths(it).length }); }
    updateSel(); renderList(); if (S.activeId === it.id) renderDetail(it); return;
  }
  const ckall = t.closest('[data-ckall]'); if (ckall) {
    const it = findItem(ckall.dataset.ckall); const d = S.details.get(itemPaths(it)[0]);
    d?.children.forEach(c => { if (c.bytes > 0) S.sel.set(c.path, { bytes: c.bytes }); });
    updateSel(); renderList(); return;
  }
  const cknone = t.closest('[data-cknone]'); if (cknone) {
    const it = findItem(cknone.dataset.cknone); const d = S.details.get(itemPaths(it)[0]);
    d?.children.forEach(c => S.sel.delete(c.path));
    updateSel(); renderList(); return;
  }
  const row = t.closest('.item-row[data-id]'); if (row) { openItem(row.dataset.id, t.closest('.chev') != null); return; }
  const p2 = t.closest('[data-pick2]'); if (p2) {
    const it = findItem(p2.dataset.pick2); const all = selState(it) === 'all';
    for (const p of itemPaths(it)) { if (all) S.sel.delete(p); else S.sel.set(p, { bytes: (it.bytes || 0) / itemPaths(it).length }); }
    updateSel(); renderList(); renderDetail(it); return;
  }
  const cp = t.closest('[data-copy]'); if (cp) {
    try { await navigator.clipboard.writeText(cp.dataset.copy); toast('已复制命令'); } catch { toast('复制失败，请手动选中', true); }
    return;
  }
  const rv = t.closest('[data-reveal]'); if (rv) { call('reveal', rv.dataset.reveal).catch(() => {}); return; }
  // 弹窗关闭
  if (t.dataset.close !== undefined || t.closest('[data-close]')) { $('#aboutModal').hidden = true; return; }
});

$('#selAll').addEventListener('change', e => {
  const rows = visibleItems().filter(it => it.risk !== 'keep');
  if (e.target.checked) rows.forEach(it => itemPaths(it).forEach(p => S.sel.set(p, { bytes: (it.bytes || 0) / itemPaths(it).length })));
  else S.sel.clear();
  updateSel(); renderList();
});
$('#search').addEventListener('input', e => { S.filter = e.target.value; renderList(); });
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target && e.target.id === 'aiInput') {
    const inp = e.target; if (inp.value.trim()) { aiAsk(inp.value); inp.value = ''; }
  }
});

/* ---------- 暂存区操作 ---------- */
$('#btnStage').addEventListener('click', async () => {
  const paths = [...S.sel.keys()]; if (!paths.length) return;
  if (!confirm(`将 ${paths.length} 项移入暂存区？\n\n文件不会立刻消失，会移到对应盘的「_清理暂存区」，确认没问题再彻底删除释放空间。`)) return;
  const btn = $('#btnStage'); btn.disabled = true; btn.textContent = '移动中…';
  try {
    const r = await call('stage', paths);
    const ok = r.results.filter(x => x.ok).length, bad = r.results.filter(x => !x.ok);
    toast(`已移入暂存区 ${ok} 项，合计 ${fmt(r.freed)}` + (bad.length ? `；${bad.length} 项失败：${bad[0].error}` : ''), bad.length > 0);
    S.sel.clear(); updateSel(); await loadStaging(); scan(S.drive);
  } catch (e) { toast('失败：' + e.message, true); }
  finally { btn.textContent = '移入暂存区'; updateSel(); }
});
async function loadStaging() {
  try { const r = await call('staging'); S.staging = r.entries || []; $('#navBinCount').textContent = S.staging.length; renderStaging(); }
  catch {}
}
function renderStaging() {
  const box = $('#stagingList');
  if (!S.staging.length) { box.innerHTML = '<div class="empty"><p>暂存区是空的。</p><p class="tiny">移入暂存区的文件可以从这里还原，或彻底删除释放空间。</p></div>'; return; }
  box.innerHTML = `<div class="stage-card"><div class="sc-head"><span>共 ${S.staging.length} 项</span><span>点「还原」放回原位置</span></div>
    ${S.staging.map(b => `<div class="stage-row">
      <input type="checkbox" data-bin="${esc(b.id)}">
      <div class="stage-main"><div class="bf-name">${esc(b.orig)}</div><div class="stage-path">暂存于 ${esc(b.staged)} · ${new Date(b.time).toLocaleString('zh-CN')}</div></div>
      <div class="stage-size">${fmt(b.bytes)}</div>
      <button class="btn" data-restore="${esc(b.id)}">还原</button>
    </div>`).join('')}
  </div>`;
}
$('#btnPurgeAll').addEventListener('click', async () => {
  const ids = $$('[data-bin]').filter(c => c.checked).map(c => c.dataset.bin);
  const all = ids.length === 0;
  if (!confirm(all ? `彻底删除暂存区里的全部 ${S.staging.length} 项？\n\n此操作不可恢复。` : `彻底删除选中的 ${ids.length} 项？不可恢复。`)) return;
  try { const r = await call('purge', ids, all); toast(`已彻底删除，释放 ${fmt(r.freed)}`); await loadStaging(); scan(S.drive); }
  catch (e) { toast(e.message, true); }
});
document.addEventListener('click', async e => {
  const rs = e.target.closest('[data-restore]'); if (!rs) return;
  try { const r = await call('restore', [rs.dataset.restore]); const x = r.results[0];
    toast(x?.ok ? '已还原到原位置' : '还原失败：' + (x?.error || ''), !x?.ok);
    await loadStaging();
  } catch (e) { toast(e.message, true); }
});

/* ---------- 大文件 ---------- */
$('#btnBigScan').addEventListener('click', async () => {
  const btn = $('#btnBigScan'); btn.disabled = true; btn.textContent = '扫描中…';
  $('#bigfileList').innerHTML = '<div class="empty"><p>正在全盘扫描大文件，约 1–2 分钟…</p></div>';
  try {
    const r = await call('bigFiles', S.drive, 100);
    S.bigfiles = r.items || []; renderBigFiles();
    toast(`找到 ${S.bigfiles.length} 个超过 100 MB 的文件`);
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = '扫描大文件'; }
});
function renderBigFiles() {
  const box = $('#bigfileList');
  if (!S.bigfiles.length) { box.innerHTML = '<div class="empty"><p>没有找到超过 100 MB 的文件。</p></div>'; return; }
  box.innerHTML = S.bigfiles.map(f => `<div class="bf-row">
    <div class="bf-ico">${icon('file', 18)}</div>
    <div class="bf-main"><div class="bf-name">${esc(basename(f.path))}</div><div class="bf-path">${esc(f.path)} · ${new Date(f.mtime).toLocaleDateString('zh-CN')}</div></div>
    <div class="bf-size">${fmt(f.size)}</div>
    <button class="btn" data-reveal="${esc(f.path)}">${icon('folder-open', 14)}打开位置</button>
  </div>`).join('');
}

/* ---------- 自动发现 ---------- */
$('#btnDiscover').addEventListener('click', async () => {
  const btn = $('#btnDiscover'); btn.disabled = true; btn.textContent = '发现中…';
  $('#discoverList').innerHTML = '<div class="empty"><p>正在逐个目录测体积，把大于 400 MB 的找出来…</p></div>';
  try {
    const r = await call('discover', S.drive, 0.4);
    S.found = (r.items || []).map((x, i) => ({ ...x, id: 'F' + (i + 1), auto: true, cat: '自动发现', paths: [x.path], risk: x.risk || 'caution',
      text: { what: `自动发现的大目录「${x.name}」，不在内置清单里。` + (x.kinds?.length ? `主要是${x.kinds.join('、')}。` : '') + (x.hints?.length ? ` 按命名判断：${x.hints.join('；')}` : ''),
        why: `约 ${fmt(x.bytes)}，${(x.files || 0).toLocaleString()} 个文件。`,
        del: '不在内置清单里，删除前请展开子项逐个确认，里面可能同时有程序文件和你的数据。',
        restore: '移入暂存区后随时可还原；彻底删除后不可恢复。' } }));
    renderDiscover(); toast(`发现 ${S.found.length} 个未收录的大目录`);
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = '开始发现'; }
});
function renderDiscover() {
  const box = $('#discoverList');
  if (!S.found.length) { box.innerHTML = '<div class="empty"><p>没有发现额外的大目录。</p></div>'; return; }
  box.innerHTML = S.found.map(f => `<div class="disc-row">
    <div class="disc-ico">${icon('binoculars', 18)}</div>
    <div class="disc-main"><div class="disc-name">${esc(f.name)} <span class="tag">未收录</span></div><div class="disc-path">${esc(f.path)}</div></div>
    <div><span class="risk ${f.risk}">${RISK_TEXT[f.risk]}</span></div>
    <div class="disc-size">${fmt(f.bytes)}</div>
    <button class="btn" data-goto-discover="${esc(f.id)}">查看</button>
  </div>`).join('');
}
document.addEventListener('click', e => {
  const g = e.target.closest('[data-goto-discover]'); if (!g) return;
  const it = S.found.find(x => x.id === g.dataset.gotoDiscover); if (!it) return;
  S.catFilter = null; S.filter = ''; $('#search').value = '';
  switchView('clean'); openItem(it.id, true);
});

/* ---------- 重复文件 ---------- */
$('#btnDupScan').addEventListener('click', async () => {
  const btn = $('#btnDupScan'); btn.disabled = true; btn.textContent = '扫描中…';
  $('#dupSummary').hidden = true;
  $('#dupList').innerHTML = '<div class="empty"><p>正在扫描重复文件：先按大小分组，再校验内容哈希…</p><p class="tiny">文件较多时约需 1–3 分钟，请稍候。</p></div>';
  try {
    const r = await call('duplicates', S.drive, 20);
    S.dups = r.groups || [];
    S.dupSel.clear();
    renderDups();
    const totalWasted = S.dups.reduce((a, g) => a + g.wasted, 0);
    $('#dupSummary').hidden = false;
    $('#dupSummary').innerHTML = `<div class="ds-card"><div><b>${S.dups.length}</b><span>组重复</span></div>
      <div><b>${S.dups.reduce((a, g) => a + g.copyCount - 1, 0)}</b><span>个多余副本</span></div>
      <div class="ds-hl"><b>${fmt(totalWasted)}</b><span>可释放</span></div>
      <div class="ds-note">扫描 ${r.scanned || 0} 个文件 · 耗时 ${r.elapsed || 0} 秒</div></div>`;
    $('#navDupCount').textContent = S.dups.length;
    toast(`找到 ${S.dups.length} 组重复文件，可释放 ${fmt(totalWasted)}`);
  } catch (e) { toast(e.message, true); $('#dupList').innerHTML = '<div class="empty"><p>扫描失败：' + esc(e.message) + '</p></div>'; }
  finally { btn.disabled = false; btn.textContent = '扫描重复文件'; }
});

function renderDups() {
  const box = $('#dupList');
  if (!S.dups.length) { box.innerHTML = '<div class="empty"><p>没有发现重复文件（≥20MB）。</p><p class="tiny">说明你的文件没有大量重复，很干净。</p></div>'; return; }
  box.innerHTML = S.dups.map((g, gi) => {
    const rows = g.copies.map(c => {
      const isKeep = c.isKeep || g.keep === c.path;
      const checked = S.dupSel.has(c.path);
      return `<label class="dup-copy ${isKeep ? 'keep' : ''}">
        ${isKeep
          ? '<span class="dk-badge">保留原件</span>'
          : `<input type="checkbox" data-dup="${esc(c.path)}" ${checked ? 'checked' : ''}>`}
        <span class="dc-main"><span class="dc-name">${esc(basename(c.path))}</span><span class="dc-path">${esc(c.path)}</span></span>
        <span class="dc-meta">${new Date(c.mtime).toLocaleDateString('zh-CN')}</span>
        <span class="dc-size">${fmt(c.size)}</span>
        ${isKeep ? '' : `<button class="dc-open" data-reveal="${esc(c.path)}" title="打开所在位置">${icon('folder-open', 15)}</button>`}
      </label>`;
    }).join('');
    return `<div class="dup-group">
      <div class="dg-head"><span class="dg-ico">${icon('copy', 15)}</span>
        <span class="dg-title">${esc(basename(g.keep))} <span class="tag">${g.copyCount} 份相同</span></span>
        <span class="dg-waste">删副本可省 <b>${fmt(g.wasted)}</b></span>
        <button class="link" data-dup-all="${gi}">选中其余副本</button>
      </div>
      <div class="dg-copies">${rows}</div>
    </div>`;
  }).join('');
  updateDupBar();
}

function updateDupBar() {
  const n = S.dupSel.size;
  let bytes = 0;
  for (const p of S.dupSel) {
    for (const g of S.dups) { const c = g.copies.find(x => x.path === p); if (c) { bytes += c.size; break; } }
  }
  const bar = $('#dupBar');
  if (!bar) return;
  $('#dupSelCount').textContent = n;
  $('#dupSelSize').textContent = fmt(bytes);
  $('#btnDupStage').disabled = n === 0;
}

document.addEventListener('change', e => {
  const c = e.target.closest('[data-dup]');
  if (!c) return;
  if (c.checked) S.dupSel.add(c.dataset.dup); else S.dupSel.delete(c.dataset.dup);
  updateDupBar();
});

document.addEventListener('click', e => {
  const all = e.target.closest('[data-dup-all]');
  if (!all) return;
  const g = S.dups[Number(all.dataset.dupAll)];
  if (!g) return;
  const copies = g.copies.filter(c => c.path !== g.keep && !c.isKeep);
  const allOn = copies.every(c => S.dupSel.has(c.path));
  copies.forEach(c => { if (allOn) S.dupSel.delete(c.path); else S.dupSel.add(c.path); });
  renderDups();
});

$('#btnDupStage').addEventListener('click', async () => {
  const paths = [...S.dupSel];
  if (!paths.length) return;
  if (!confirm(`将 ${paths.length} 个重复副本移入暂存区？\n\n每组原件都会保留，删掉的只是内容完全相同的多余副本。移入暂存区后随时可还原。`)) return;
  const btn = $('#btnDupStage'); btn.disabled = true; btn.textContent = '移动中…';
  try {
    const r = await call('stage', paths);
    const ok = r.results.filter(x => x.ok).length, bad = r.results.filter(x => !x.ok);
    toast(`已移入暂存区 ${ok} 个副本，可释放 ${fmt(r.freed)}` + (bad.length ? `；${bad.length} 项失败` : ''), bad.length > 0);
    S.dupSel.clear();
    await loadStaging();
    $('#btnDupScan').click();
  } catch (e) { toast(e.message, true); }
  finally { btn.textContent = '删除选中副本（移入暂存区）'; updateDupBar(); }
});

/* ---------- 视图切换 ---------- */
function switchView(view) {
  $$('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === view));
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('#bottombar').style.display = view === 'clean' ? 'flex' : 'none';
  $('#dupBar').hidden = view !== 'dup';
  if (view === 'dup') { $('#dupBar').style.display = 'flex'; updateDupBar(); }
  if (view === 'staging') loadStaging();
}

/* ---------- 关于 ---------- */
$('#btnAbout').addEventListener('click', () => {
  $('#aboutBody').innerHTML = `
    <h3>这是什么</h3>
    <p>一个本地运行的磁盘清理工具。它把 C / D 盘里「占地方但说不清是什么」的东西逐条列出来，每条都用大白话讲清楚<b>是什么、为什么占空间、删了会怎样、怎么恢复、该不该删</b>。看懂了再勾选。</p>
    <h3>怎么用（4 步）</h3>
    <p>1. 选盘 → 等扫描走完 → 点任意一行看右边说明。<br>
    2. 看右上角的结论横幅：<b style="color:var(--ok)">放心删</b> / <b style="color:var(--warn)">看说明</b> / <b style="color:var(--bad)">别手删</b>。<br>
    3. 想删的打勾 → 底部「移入暂存区」。<br>
    4. 确认没问题后 → 左侧「暂存区」→「彻底删除全部」才真正释放空间。</p>
    <h3>为什么是「暂存区」</h3>
    <p>直接删不可逆。本工具先把文件移到对应盘的 <code>_清理暂存区</code>，在彻底删除前随时可以还原。空间要等你点「彻底删除」才释放——用一点空间换后悔药。</p>
    <h3>怎么保证不删错</h3>
    <p>· 受保护路径（盘根、Windows、Program Files、用户目录本身等）硬编码拒绝。<br>
    · 每一项独立勾选，展开后还能只删某个子目录。<br>
    · 清单是人工核实过的真实路径，不是关键词乱猜。<br>
    · 红色「别手删」项不提供勾选，只给正确的系统命令。</p>
    <h3>隐私</h3>
    <p>默认完全本地运行，不联网、不上传、不埋点。只有你在「AI 模型设置」里填入自己的大模型 Key 并启用后，提问时才会把当前选中项的路径/大小/说明发给所填接口；本地规则速答始终离线。卸载：直接删除程序文件夹即可。</p>`;
  $('#aboutModal').hidden = false;
});

$('#aiCfgSave').addEventListener('click', async () => {
  const payload = {
    baseUrl: $('#aiBase').value.trim(), model: $('#aiModel').value.trim(),
    apiKey: $('#aiKey').value.trim(), enabled: $('#aiEnabled').checked,
  };
  try {
    S.aiCfg = await call('aiSaveConfig', payload);
    $('#aiModal').hidden = true;
    toast(S.aiCfg.hasKey ? `已保存：使用 ${S.aiCfg.model} 深度思考` : '已保存：未填写 Key，继续使用本地规则速答');
    if (S.aiTab === 'ai') renderAI();
  } catch (e) { toast('保存失败：' + e.message, true); }
});
$('#aiCfgClear').addEventListener('click', async () => {
  try {
    S.aiCfg = await call('aiSaveConfig', {
      baseUrl: $('#aiBase').value.trim(), model: $('#aiModel').value.trim(),
      clearKey: true, enabled: $('#aiEnabled').checked,
    });
    renderAiCfgModal(); toast('已清除 Key，回到本地规则速答');
    if (S.aiTab === 'ai') renderAI();
  } catch (e) { toast('清除失败：' + e.message, true); }
});

boot();

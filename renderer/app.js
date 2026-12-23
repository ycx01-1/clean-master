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
  aiCfg: {
    baseUrl: '', model: '', hasKey: false, mode: 'hybrid', keyTail: '',
    server: { enabled: true, port: 17890, running: false, url: 'http://127.0.0.1:17890', key: '', error: '' },
  },
  aiPending: false, aiGlobalChat: [], aiGlobalPending: false,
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
// 按钮切文字时保留图标（Phosphor 图标由 icon() 生成，不能直接改 textContent）
function setBtnLabel(btn, ico, text) { btn.innerHTML = icon(ico, 15) + esc(text); }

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
  S.aiGlobalChat = []; S.aiGlobalPending = false;
  try { window.Engine.syncItems({ drive, items: [] }); } catch {}
  renderDrives(); renderCatSummary(); renderList(); updateSel(); renderDetailEmpty();
  $('#scanProgress').hidden = false; $('#spFill').style.width = '2%';
  let rules;
  try { rules = await call('rules', drive); } catch { $('#scanProgress').hidden = true; return; }
  if (!rules.length) {
    $('#scanProgress').hidden = true;
    $('#cleanEmpty').hidden = false;
    $('#cleanEmpty').innerHTML = `<p>${esc(drive)}: 盘没有内置清理规则（规则库目前覆盖 C 盘与 D 盘）。</p><p class="tiny">请切到 C 盘，或用左侧「大文件 / 自动发现 / 重复文件」查看这个盘。</p>`;
    toast(`${drive}: 盘没有内置清理规则，已切回可用盘`, true);
    return;
  }
  $('#cleanEmpty').innerHTML = '<p>点右上「重新扫描」开始。</p>';
  if (force) { try { await window.Engine.clearCache(); } catch {} }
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
  // 把扫描结果快照同步给主进程：本地开放接口（/v1/items、/v1/ask）与整体问答都读它
  try { await window.Engine.syncItems({ drive, items: S.items }); } catch {}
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
  const vTitle = it.single && risk === 'keep' ? '别手动删这个文件' : v.title;
  const txt = it.text || autoText(it);
  const types = (d && !d.error && d.ext) ? d.ext.slice(0, 6).map(t => {
    const max = d.ext[0]?.bytes || 1;
    return `<div class="type"><span>${esc(t.ext || '无扩展名')}</span><span class="tb"><i style="width:${Math.max(3, t.bytes / max * 100)}%"></i></span><span class="tv">${fmt(t.bytes)}</span></div>`;
  }).join('') : '';
  const cmdBlock = it.cmd ? `<div class="qa"><div class="q">${icon('wrench', 13)} 正确处理方式</div>
    <div class="cmdb"><code>${esc(it.cmd)}</code><button data-copy="${esc(it.cmd)}">${icon('copy', 12)} 复制</button></div>
    <p class="tiny" style="margin-top:6px">${esc(it.cmdNote || '')}</p></div>` : '';
  const canAct = risk !== 'keep';
  // 单个文件的结论文案要按「文件」说，不能沿用目录那套（缓存/临时目录、下方命令）
  const vSub = it.single
    ? (risk === 'safe' ? '这类文件通常用完就没用了（安装包/日志/转储），确认对应软件已装好或不再需要即可移入暂存区。'
      : risk === 'keep' ? '这是系统或程序正在使用的文件，手动删会出问题；下面的说明写了该在哪里调整。'
      : '这是你的文件或程序资源，删前先看下面的说明，确认不需要或已有别处备份。')
    : v.sub;
  const actionBtn = canAct
    ? `<button class="btn" data-reveal="${esc(p)}">${icon('folder-open', 14)}打开位置</button>
       <button class="btn ${selState(it) === 'all' ? '' : 'primary'}" data-pick2="${esc(it.id)}">${selState(it) === 'all' ? '取消选择' : '选择此项'}</button>`
    : `<button class="btn" data-reveal="${esc(p)}">${icon('folder-open', 14)}打开位置</button>`;
  if (S.aiTab === 'ai') { renderAI(); return; }
  $('#dpBody').innerHTML = `<div class="detail-body">
    <h3>${esc(it.name)}</h3>
    <div class="dpath" data-reveal="${esc(p)}">${esc(p)} ${icon('caret-right', 11)}</div>
    <div class="verdict ${risk}">
      <div class="vd-top"><span class="vd-ico">${icon(v.ico, 16)}</span>${esc(vTitle)}</div>
      <div class="vd-sub">${esc(vSub)}</div>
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
// 实际生效的回答模式：local=本地规则；hybrid=本地判定+模型解读；remote=仅大模型。没配模型 Key 时一律走 local
function aiModeOn() {
  const c = S.aiCfg || {};
  if (c.mode === 'local' || !c.hasKey) return 'local';
  return c.mode === 'remote' ? 'remote' : 'hybrid';
}
function aiFootHtml(mode) {
  const c = S.aiCfg || {};
  if (mode === 'hybrid') return `<button class="ai-foot remote" id="aiModelBtn">${icon('sparkle', 11)}协同模式：本地判定 + ${esc(c.model || '大模型')} 深度解读 · 点击设置</button>`;
  if (mode === 'remote') return `<button class="ai-foot remote" id="aiModelBtn">${icon('sparkle', 11)}大模型逐题思考 · ${esc(c.model || '大模型')} · 点击设置</button>`;
  if (c.mode !== 'local' && !c.hasKey) return `<button class="ai-foot" id="aiModelBtn">本地规则速答（未填模型 Key）· 点击接入 DeepSeek 等</button>`;
  return `<button class="ai-foot" id="aiModelBtn">本地规则速答（离线 · 不联网）· 点击设置 / 接入大模型</button>`;
}
function aiSrcBadge(src) {
  if (src === 'hybrid') return `<span class="ai-src hybrid">${icon('sparkle', 11)}协同</span>`;
  if (src === 'remote') return `<span class="ai-src remote">${icon('sparkle', 11)}大模型</span>`;
  return `<span class="ai-src local">${icon('cpu', 11)}本地规则</span>`;
}
function renderAiMsg(m) {
  if (m.role === 'user') return `<div class="ai-msg user"><div class="am-bubble">${esc(m.text)}</div></div>`;
  const fmt = t => (window.AI ? window.AI.render(t || '') : esc(t || ''));
  const src = m.source || 'local';
  if (src === 'hybrid') {
    let modelHtml;
    if (m.pending) modelHtml = `<span class="ai-think"><i></i><i></i><i></i></span> <span class="ai-wait">${esc(S.aiCfg.model || '模型')} 正在基于本地判定做深度解读…</span>`;
    else if (m.error) modelHtml = `<span class="ai-warn">${icon('warning', 12)}<span><b>模型解读暂不可用</b>：${esc(m.error)}<br>上面的本地判定仍然有效；可在底部「点击设置」检查接口地址、Key 或网络。</span></span>`;
    else modelHtml = fmt(m.text);
    return `<div class="ai-msg bot${m.pending ? ' pending' : ''}"><div class="am-avatar">${icon('robot', 13)}</div><div class="am-bubble">
      <div class="ai-src-row">${aiSrcBadge('hybrid')}<span class="ai-src-note">本地判定（即时） + ${esc(S.aiCfg.model || '大模型')} 深度解读</span></div>
      <div class="ai-part local">${fmt(m.local)}</div>
      <div class="ai-sep"></div>
      <div class="ai-part model">${modelHtml}</div>
    </div></div>`;
  }
  const body = m.pending
    ? `<div class="ai-src-row">${aiSrcBadge('remote')}<span class="ai-src-note">${esc(S.aiCfg.model || '大模型')} 正在思考…</span></div><span class="ai-think"><i></i><i></i><i></i></span> <span class="ai-wait">已把这一项的真实数据交给模型推理，通常需要几秒</span>`
    : `<div class="ai-src-row">${aiSrcBadge(src)}${src === 'remote' ? `<span class="ai-src-note">${esc(S.aiCfg.model || '大模型')} 深度思考</span>` : '<span class="ai-src-note">离线规则识别，不联网</span>'}</div>${fmt(m.text)}`;
  return `<div class="ai-msg bot${m.pending ? ' pending' : ''}"><div class="am-avatar">${icon('robot', 13)}</div><div class="am-bubble">${body}</div></div>`;
}
function focusAiInput() { const inp = $('#aiInput'); if (inp) inp.focus(); }
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; }
  catch {
    try {
      const ta = document.createElement('textarea'); ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok;
    } catch { return false; }
  }
}
function renderAI() {
  const it = activeItem();
  const body = $('#dpBody');
  const mode = aiModeOn();
  const c = S.aiCfg || {};
  if (!it) {
    const chips = window.AI ? window.AI.quickGlobal : [];
    const chipHtml = chips.map(q => `<button class="ai-chip" data-ai-q="${esc(q)}">${esc(q)}</button>`).join('');
    const msgs = S.aiGlobalChat.length
      ? S.aiGlobalChat.map(renderAiMsg).join('')
      : `<div class="ai-welcome"><div class="ai-hero-ico">${icon('robot', 22)}</div><b>清理助手 AI</b>
          <p>没选中具体条目时，我可以回答整盘的情况：总共能释放多少、哪些能放心删、哪项最占空间。想逐项追问，就点左侧任意一项。</p></div>`;
    const ctxLine = S.items.length
      ? `正在讨论：<b>${esc(S.drive)}: 盘 · 整盘扫描结果</b><span class="tiny">共 ${S.items.filter(x => !x.missing).length} 项${mode === 'hybrid' ? ' · 协同模式' : mode === 'remote' ? ' · 大模型模式' : ' · 本地规则'}，也可以直接输入任何清理问题</span>`
      : `正在讨论：<b>还没有扫描结果</b><span class="tiny">请先等扫描完成，或者点左侧任意一项单独问我</span>`;
    body.innerHTML = `<div class="ai-wrap">
      <div class="ai-ctx">${ctxLine}</div>
      <div class="ai-msgs" id="aiMsgs">${msgs}</div>
      <div class="ai-chips">${chipHtml}</div>
      <div class="ai-input-row">
        <input id="aiInput" type="text" placeholder="问整体情况，比如：总共能释放多少空间？" autocomplete="off">
        <button class="btn primary" id="aiSend">${icon('paper-plane-right', 13)}发送</button>
      </div>
      ${aiFootHtml(mode)}
    </div>`;
    const ms = $('#aiMsgs'); if (ms) ms.scrollTop = ms.scrollHeight;
    return;
  }
  const name = it.name || '';
  const chips = window.AI ? window.AI.quick : [];
  const chipHtml = chips.map(q => `<button class="ai-chip" data-ai-q="${esc(q)}">${esc(q)}</button>`).join('');
  const intro = mode === 'hybrid'
    ? `协同模式：本地规则先给出判定（即时），再由「${esc(c.model || '大模型')}」在这套结论框架内做深度解读。`
    : mode === 'remote'
      ? `已接入大模型「${esc(c.model || '大模型')}」：每次都会把这一项的真实数据交给模型推理后回答。`
      : (c.mode !== 'local' && !c.hasKey ? '本地规则速答（还没填模型 Key）：识别你的问题意图，再结合这一项的真实扫描数据与内置说明即时生成。' : '本地规则速答：识别你的问题意图，再结合这一项的真实扫描数据与内置说明即时生成——不是预存固定答案，每一项回答都不同。');
  const msgs = S.aiChat.length
    ? S.aiChat.map(renderAiMsg).join('')
    : `<div class="ai-welcome"><div class="ai-hero-ico">${icon('robot', 22)}</div><b>关于「${esc(name)}」，随便问我</b>
        <p>${intro}</p></div>`;
  body.innerHTML = `<div class="ai-wrap">
    <div class="ai-ctx">正在讨论：<b>${esc(name)}</b><span class="tiny">${esc(itemPaths(it)[0] || '')}</span></div>
    <div class="ai-msgs" id="aiMsgs">${msgs}</div>
    <div class="ai-chips">${chipHtml}</div>
    <div class="ai-input-row">
      <input id="aiInput" type="text" placeholder="问点什么，比如：这个能删吗？" autocomplete="off">
      <button class="btn primary" id="aiSend">${icon('paper-plane-right', 13)}发送</button>
    </div>
    ${aiFootHtml(mode)}
  </div>`;
  const ms = $('#aiMsgs'); if (ms) ms.scrollTop = ms.scrollHeight;
}
async function aiAsk(q) {
  const it = activeItem();
  if (!it) return aiAskGlobal(q);
  q = String(q || '').trim();
  if (!q) return;
  if (S.aiPending) { toast('上一个问题还在思考中，稍等一下'); return; }
  S.aiChat.push({ role: 'user', text: q });
  const detail = S.details.get(itemPaths(it)[0]);
  let localAns = '';
  try { localAns = window.AI.answer(q, it, detail); }
  catch (e) { localAns = '本地规则计算出错：' + e.message; }
  const mode = aiModeOn();
  if (mode === 'local') {
    S.aiChat.push({ role: 'bot', source: 'local', text: localAns });
    renderAI(); focusAiInput();
    return;
  }
  S.aiPending = true;
  if (mode === 'hybrid') {
    // 协同：本地判定立刻出现，模型在同一结论框架内补充解读
    S.aiChat.push({ role: 'bot', source: 'hybrid', local: localAns, text: '', pending: true });
    renderAI();
    try {
      const r = await window.Engine.aiChat({ question: q, system: window.AI.context(it, detail, localAns) });
      S.aiChat[S.aiChat.length - 1] = { role: 'bot', source: 'hybrid', local: localAns, text: r.text || '（模型没有返回内容）' };
    } catch (e) {
      S.aiChat[S.aiChat.length - 1] = { role: 'bot', source: 'hybrid', local: localAns, text: '', error: (e && e.message) || '调用失败' };
    }
  } else {
    S.aiChat.push({ role: 'bot', source: 'remote', text: '', pending: true });
    renderAI();
    try {
      const r = await window.Engine.aiChat({ question: q, system: window.AI.context(it, detail) });
      S.aiChat[S.aiChat.length - 1] = { role: 'bot', source: 'remote', text: r.text || '（模型没有返回内容）' };
    } catch (e) {
      S.aiChat[S.aiChat.length - 1] = { role: 'bot', source: 'local', text: `**大模型调用失败**：${e.message}\n\n下面先用本地规则速答给你参考：\n\n${localAns}` };
    }
  }
  S.aiPending = false; renderAI(); focusAiInput();
}

// 整体问答：没选中具体条目时，针对整盘扫描结果回答（本地规则同样支持；协同/大模型走主进程统一入口）
async function aiAskGlobal(q) {
  q = String(q || '').trim();
  if (!q) return;
  if (S.aiGlobalPending) { toast('上一个问题还在回答中，稍等一下'); return; }
  S.aiGlobalChat.push({ role: 'user', text: q });
  let localAns = '';
  try { localAns = window.AI.answerGlobal(q, S.items, S.drive); }
  catch (e) { localAns = '本地规则计算出错：' + e.message; }
  const mode = aiModeOn();
  if (mode === 'local') {
    S.aiGlobalChat.push({ role: 'bot', source: 'local', text: localAns });
    renderAI(); focusAiInput();
    return;
  }
  S.aiGlobalPending = true;
  S.aiGlobalChat.push(mode === 'hybrid'
    ? { role: 'bot', source: 'hybrid', local: localAns, text: '', pending: true }
    : { role: 'bot', source: 'remote', text: '', pending: true });
  renderAI();
  try {
    const r = await window.Engine.aiAnswer({ question: q, mode });
    if (mode === 'hybrid') {
      if (r.engine === 'hybrid') S.aiGlobalChat[S.aiGlobalChat.length - 1] = { role: 'bot', source: 'hybrid', local: localAns, text: r.answer || '' };
      else if (r.fallback) S.aiGlobalChat[S.aiGlobalChat.length - 1] = { role: 'bot', source: 'hybrid', local: localAns, text: '', error: r.fallback };
      else S.aiGlobalChat[S.aiGlobalChat.length - 1] = { role: 'bot', source: 'local', text: localAns };
    } else if (r.engine === 'remote') {
      S.aiGlobalChat[S.aiGlobalChat.length - 1] = { role: 'bot', source: 'remote', text: r.answer || '' };
    } else {
      S.aiGlobalChat[S.aiGlobalChat.length - 1] = { role: 'bot', source: 'local', text: `**大模型调用失败**：${r.fallback || '未配置模型 Key'}\n\n下面先用本地规则速答给你参考：\n\n${localAns}` };
    }
  } catch (e) {
    S.aiGlobalChat[S.aiGlobalChat.length - 1] = mode === 'hybrid'
      ? { role: 'bot', source: 'hybrid', local: localAns, text: '', error: (e && e.message) || '调用失败' }
      : { role: 'bot', source: 'local', text: `**大模型调用失败**：${e.message}\n\n下面先用本地规则速答给你参考：\n\n${localAns}` };
  }
  S.aiGlobalPending = false; renderAI(); focusAiInput();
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
function findItem(id) { return [...S.items, ...S.found, ...S.bigfiles].find(x => x.id === id); }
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
  // 单个文件不用再遍历目录，直接按已知大小给详情（否则会对着文件路径 readdir 报错）
  if (it.single) {
    S.details.set(p, { single: true, total: it.bytes || 0, files: 1, newest: it.newest || 0, children: [], ext: [] });
    if (S.activeId === it.id) renderDetail(it);
    return;
  }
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

const AI_MODE_HINT = {
  local: '只用本地规则速答：离线、毫秒级，结合实测数据与内置说明生成，不调用任何模型。',
  hybrid: '协同（推荐）：本地规则先给出判定结论（风险、能不能删、处理命令），大模型只在这个结论框架内补充原因、影响和更细的操作建议；本地判定会立即显示。',
  remote: '仅大模型：每次都把这一项的真实数据直接交给大模型自由回答，更发散，但不如协同模式稳。',
};
function aiModeHintText(mode) {
  const hasKey = !!(S.aiCfg && S.aiCfg.hasKey);
  return AI_MODE_HINT[mode] + (hasKey ? '' : ' 目前还没填模型 Key，协同/仅大模型模式会自动回退本地规则。');
}
function renderAiCfgModal() {
  const c = S.aiCfg || {};
  const srv = c.server || {};
  $('#aiBase').value = c.baseUrl || '';
  $('#aiModel').value = c.model || '';
  $('#aiKey').value = '';
  $('#aiKey').placeholder = c.hasKey ? ('已保存（尾号 ' + (c.keyTail || '****') + '），留空表示不改') : 'sk-...（不填则只用本地规则速答）';
  // 回答模式
  const mode = ['local', 'hybrid', 'remote'].includes(c.mode) ? c.mode : 'hybrid';
  $$('#aiMode .seg-btn').forEach(b => {
    const on = b.dataset.mode === mode;
    b.classList.toggle('on', on); b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  $('#aiModeHint').textContent = aiModeHintText(mode);
  // 本地开放接口
  $('#aiSrvEnabled').checked = srv.enabled !== false;
  $('#aiSrvPort').value = srv.port || 17890;
  const base = String(srv.url || `http://127.0.0.1:${srv.port || 17890}`).replace(/\/+$/, '');
  const url = base + '/v1';
  const key = srv.key || '';
  $('#aiSrvUrl').value = url;
  $('#aiSrvKey').value = key || '（保存后生成）';
  const st = $('#aiSrvStatus');
  if (srv.enabled === false) { st.className = 'srv-status'; st.textContent = '已关闭'; }
  else if (srv.running) { st.className = 'srv-status on'; st.textContent = `运行中 · 端口 ${srv.actualPort || srv.port}`; }
  else { st.className = 'srv-status err'; st.textContent = srv.error ? ('启动失败：' + srv.error) : '未运行'; }
  const k = key || '<保存后生成的访问 Key>';
  $('#aiSrvExample').textContent = [
    '# 1) OpenAI 兼容客户端（Chatbox / Cherry Studio / Cursor / 任意脚本）',
    `接口地址（Base URL）：${url}`,
    `API Key：${k}`,
    '模型名：cleanmaster-pro',
    '',
    '# 2) curl 直接问（OpenAI 兼容格式）',
    `curl ${url}/chat/completions \\`,
    `  -H "Authorization: Bearer ${k}" -H "Content-Type: application/json" \\`,
    `  -d '{"model":"cleanmaster-pro","messages":[{"role":"user","content":"微信缓存能删吗？"}]}'`,
    '',
    '# 3) 原生接口：列出已扫描项 / 针对指定条目提问',
    `curl ${url}/items -H "Authorization: Bearer ${k}"`,
    `curl ${url}/ask -H "Authorization: Bearer ${k}" -H "Content-Type: application/json" \\`,
    `  -d '{"question":"这个能删吗？","name":"微信缓存"}'`,
  ].join('\n');
}
// 读取设置弹窗当前填写值（保存 / 重置 Key 共用）
function aiCfgFormValues() {
  const on = document.querySelector('#aiMode .seg-btn.on');
  return {
    baseUrl: $('#aiBase').value.trim(), model: $('#aiModel').value.trim(),
    apiKey: $('#aiKey').value.trim(), mode: on ? on.dataset.mode : 'hybrid',
    serverEnabled: $('#aiSrvEnabled').checked,
    serverPort: Number($('#aiSrvPort').value.trim()) || 17890,
  };
}

document.addEventListener('click', async e => {
  const t = e.target;
  // AI 设置弹窗
  if (t.closest('#aiModelBtn')) {
    renderAiCfgModal(); $('#aiModal').hidden = false;
    setTimeout(() => { const el = (S.aiCfg && S.aiCfg.hasKey) ? $('#aiModel') : $('#aiKey'); if (el) el.focus(); }, 40);
    return;
  }
  if (t.closest('[data-close-ai]')) { $('#aiModal').hidden = true; return; }
  const segEl = t.closest('#aiMode .seg-btn');
  if (segEl) {
    const mode = segEl.dataset.mode;
    $$('#aiMode .seg-btn').forEach(b => {
      const on = b === segEl;
      b.classList.toggle('on', on); b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    $('#aiModeHint').textContent = aiModeHintText(mode);
    return;
  }
  if (t.closest('#aiSrvCopyUrl')) {
    const ok = await copyText($('#aiSrvUrl').value);
    toast(ok ? '已复制接口地址' : '复制失败，请手动选中复制', !ok);
    return;
  }
  if (t.closest('#aiSrvCopyKey')) {
    const v = (S.aiCfg && S.aiCfg.server && S.aiCfg.server.key) || '';
    if (!v) { toast('还没有 Key，先点「保存」生成', true); return; }
    const ok = await copyText(v);
    toast(ok ? '已复制访问 Key' : '复制失败，请手动选中复制', !ok);
    return;
  }
  if (t.closest('#aiSrvRegen')) {
    try {
      S.aiCfg = await call('aiSaveConfig', { ...aiCfgFormValues(), regenerateKey: true });
      renderAiCfgModal();
      toast('已重置访问 Key，旧 Key 立即失效');
    } catch (e) { toast('重置失败：' + e.message, true); }
    return;
  }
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

/* ---------- 扫描流式进度：主进程边扫边推，界面不必等整轮扫完 ---------- */
let bigBuf = [], discBuf = [], bigSeen = 0, discSeen = 0, lastPaint = 0;
let bigSeq = 0;
const bigIds = new Map(); // 路径 → 稳定 id（边扫边长，id 不能随排序变）
function paintSoon(fn) {
  const now = Date.now();
  if (now - lastPaint < 250) return;
  lastPaint = now; fn();
}
// 大文件 → 可解释、可暂存的标准条目（和内置项、自动发现项同一套结构）
function bigItem(f) {
  let id = bigIds.get(f.path);
  if (!id) { id = 'B' + (++bigSeq); bigIds.set(f.path, id); }
  const name = basename(f.path);
  const risk = f.risk || 'caution';
  return {
    id, name, cat: '大文件', paths: [f.path], single: true,
    bytes: f.size || 0, files: 1, newest: f.mtime || 0, risk,
    kinds: f.kind ? [f.kind] : [], hints: f.hint ? [f.hint] : [],
    text: {
      what: `这是单个文件「${name}」` + (f.kind ? `，类型是${f.kind}` : '') + `，本身就有 ${fmt(f.size || 0)}。`,
      why: `全盘扫到它超过 100 MB，路径：${f.path}。单文件占这么多，通常来自安装包、镜像、视频或程序自带资源。`,
      del: f.hint || '删前先确认这个文件你不再需要，或已有别处备份。',
      restore: '移入暂存区后随时可还原；彻底删除后不可恢复。',
    },
  };
}
function mapFound(x, i) {
  return { ...x, id: 'F' + (i + 1), auto: true, cat: '自动发现', paths: [x.path], risk: x.risk || 'caution',
    text: { what: `自动发现的大目录「${x.name}」，不在内置清单里。` + (x.kinds?.length ? `主要是${x.kinds.join('、')}。` : '') + (x.hints?.length ? ` 按命名判断：${x.hints.join('；')}` : ''),
      why: `约 ${fmt(x.bytes)}，${(x.files || 0).toLocaleString()} 个文件。`,
      del: '不在内置清单里，删除前请展开子项逐个确认，里面可能同时有程序文件和你的数据。',
      restore: '移入暂存区后随时可还原；彻底删除后不可恢复。' } };
}
window.Engine.onScanProgress(d => {
  if (!d) return;
  if (d.kind === 'big') {
    if (d.item) { bigBuf.push(bigItem(d.item)); S.bigfiles = bigBuf.slice().sort((a, b) => b.bytes - a.bytes); }
    else if (typeof d.seen === 'number') bigSeen = d.seen;
    paintSoon(() => renderBigFiles(`正在扫描大文件… 已遍历 ${bigSeen.toLocaleString()} 个文件，已找到 ${bigBuf.length} 个超过 100 MB 的文件`));
  } else if (d.kind === 'discover') {
    if (d.item) { discBuf.push(d.item); S.found = discBuf.map(mapFound); }
    else if (typeof d.seen === 'number') discSeen = d.seen;
    paintSoon(() => renderDiscover(`正在算各目录体积… 已遍历 ${discSeen.toLocaleString()} 个文件，已发现 ${discBuf.length} 个超过 400 MB 的目录`));
  }
});

/* ---------- 大文件 ---------- */
$('#btnBigScan').addEventListener('click', async () => {
  const btn = $('#btnBigScan'); btn.disabled = true; setBtnLabel(btn, 'magnifying-glass', '扫描中…');
  bigBuf = []; bigSeen = 0; S.bigfiles = []; bigIds.clear(); bigSeq = 0;
  renderBigFiles('正在扫描大文件…');
  try {
    const r = await call('bigFiles', S.drive, 100);
    if (r.items && r.items.length) S.bigfiles = r.items.map(bigItem).sort((a, b) => b.bytes - a.bytes);
    renderBigFiles();
    toast(`找到 ${S.bigfiles.length} 个超过 100 MB 的文件`);
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; setBtnLabel(btn, 'magnifying-glass', '扫描大文件'); }
});
function renderBigFiles(tip) {
  const box = $('#bigfileList');
  if (!S.bigfiles.length) { box.innerHTML = `<div class="empty"><p>${esc(tip || '没有找到超过 100 MB 的文件。')}</p></div>`; return; }
  box.innerHTML = (tip ? `<div class="scan-tip">${esc(tip)}</div>` : '') + S.bigfiles.map(f => `<div class="bf-row">
    <div class="bf-ico">${icon('file', 18)}</div>
    <div class="bf-main">
      <div class="bf-name">${esc(f.name)} <span class="tag">${esc((f.kinds || [])[0] || '文件')}</span></div>
      <div class="bf-path">${esc(f.path)} · ${new Date(f.newest || 0).toLocaleDateString('zh-CN')}</div>
      <div class="bf-hint">${esc((f.hints || [])[0] || '')}</div>
    </div>
    <div><span class="risk ${f.risk}">${RISK_TEXT[f.risk] || '看说明'}</span></div>
    <div class="bf-size">${fmt(f.bytes)}</div>
    <button class="btn" data-big-view="${esc(f.id)}">${icon('question', 14)}说明</button>
    <button class="btn" data-big-stage="${esc(f.id)}">${icon('trash', 14)}移入暂存区</button>
  </div>`).join('');
}
async function stageBigFile(id) {
  const it = S.bigfiles.find(x => x.id === id); if (!it) return;
  if (!confirm(`把这个文件移入暂存区？\n\n${it.path}\n大小 ${fmt(it.bytes)}\n\n文件不会立刻消失，会移到对应盘的「_清理暂存区」，随时可还原，确认没问题再彻底删除。`)) return;
  try {
    const r = await call('stage', [it.path]);
    const x = (r.results || [])[0];
    if (x && x.ok) {
      toast(`已移入暂存区，可释放 ${fmt(x.bytes || it.bytes)}`);
      S.bigfiles = S.bigfiles.filter(f => f.id !== id);
      renderBigFiles();
      await loadStaging();
    } else toast('移入失败：' + ((x && x.error) || '未知原因'), true);
  } catch (e) { toast(e.message, true); }
}
document.addEventListener('click', e => {
  const v = e.target.closest('[data-big-view]');
  if (v) {
    const it = S.bigfiles.find(x => x.id === v.dataset.bigView); if (!it) return;
    S.catFilter = null; S.filter = ''; $('#search').value = '';
    switchView('clean'); openItem(it.id, true); return;
  }
  const s = e.target.closest('[data-big-stage]');
  if (s) stageBigFile(s.dataset.bigStage);
});

/* ---------- 自动发现 ---------- */
$('#btnDiscover').addEventListener('click', async () => {
  const btn = $('#btnDiscover'); btn.disabled = true; setBtnLabel(btn, 'binoculars', '发现中…');
  discBuf = []; discSeen = 0; S.found = [];
  renderDiscover('正在算各目录体积，把大于 400 MB 的找出来…');
  try {
    const r = await call('discover', S.drive, 0.4);
    if (r.items && r.items.length) S.found = r.items.map(mapFound);
    renderDiscover(); toast(`发现 ${S.found.length} 个未收录的大目录`);
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; setBtnLabel(btn, 'binoculars', '开始发现'); }
});
function renderDiscover(tip) {
  const box = $('#discoverList');
  if (!S.found.length) { box.innerHTML = `<div class="empty"><p>${esc(tip || '没有发现额外的大目录。')}</p></div>`; return; }
  box.innerHTML = (tip ? `<div class="scan-tip">${esc(tip)}</div>` : '') + S.found.map(f => `<div class="disc-row">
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
function renderDupSummary(note) {
  const totalWasted = S.dups.reduce((a, g) => a + g.wasted, 0);
  const el = $('#dupSummary');
  el.hidden = false;
  el.innerHTML = `<div class="ds-card"><div><b>${S.dups.length}</b><span>组重复</span></div>
    <div><b>${S.dups.reduce((a, g) => a + g.copyCount - 1, 0)}</b><span>个多余副本</span></div>
    <div class="ds-hl"><b>${fmt(totalWasted)}</b><span>可释放</span></div>
    ${note ? `<div class="ds-note">${esc(note)}</div>` : ''}</div>`;
  $('#navDupCount').textContent = S.dups.length;
  return totalWasted;
}

function dupProgressText(d) {
  if (!d) return '正在扫描…';
  if (d.phase === 'walk') return `正在遍历目录… 已发现 ${(d.seen || 0).toLocaleString()} 个文件`;
  if (d.phase === 'collect') return `正在核对文件大小… ${(d.scanned || 0).toLocaleString()} 个候选文件（≥20MB）`;
  if (d.phase === 'hash') return `正在校验内容指纹… 已比对 ${(d.hashed || 0).toLocaleString()} 个文件，发现 ${d.groups || 0} 组重复`;
  return '正在扫描…';
}

$('#btnDupScan').addEventListener('click', async () => {
  const btn = $('#btnDupScan'); btn.disabled = true; setBtnLabel(btn, 'copy', '扫描中…');
  $('#dupSummary').hidden = true;
  $('#dupList').innerHTML = '<div class="empty"><p><b id="dupProg">正在遍历目录…</b></p><p class="tiny">先按大小分组，再抽样哈希快筛，最后整文件 SHA256 确认；只比对 ≥20MB 的文件。</p></div>';
  try {
    try {
      if (window.Engine.onDupProgress) window.Engine.onDupProgress(d => { const el = $('#dupProg'); if (el) el.textContent = dupProgressText(d); });
    } catch {}
    const r = await call('duplicates', S.drive, 20);
    S.dups = r.groups || [];
    S.dupSel.clear();
    renderDups();
    const totalWasted = renderDupSummary(`扫描 ${r.scanned || 0} 个 ≥20MB 文件 · 耗时 ${r.elapsed || 0} 秒` + (r.truncated ? ' · 未扫完（时间上限）' : ''));
    toast(`找到 ${S.dups.length} 组重复文件，可释放 ${fmt(totalWasted)}`);
  } catch (e) { toast(e.message, true); $('#dupList').innerHTML = '<div class="empty"><p>扫描失败：' + esc(e.message) + '</p></div>'; }
  finally { btn.disabled = false; setBtnLabel(btn, 'copy', '扫描重复文件'); }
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
  const btn = $('#btnDupStage'); btn.disabled = true; setBtnLabel(btn, 'trash', '移动中…');
  try {
    const r = await call('stage', paths);
    const moved = new Set(r.results.filter(x => x.ok).map(x => x.path));
    const ok = moved.size, bad = r.results.filter(x => !x.ok);
    toast(`已移入暂存区 ${ok} 个副本，可释放 ${fmt(r.freed)}` + (bad.length ? `；${bad.length} 项失败` : ''), bad.length > 0);
    S.dupSel.clear();
    // 本地剔除已移走的副本，不必重新扫整盘（原实现会再等 1–2 分钟）
    S.dups = S.dups.map(g => {
      const copies = g.copies.filter(c => !moved.has(c.path));
      const extra = Math.max(0, copies.length - 1);
      return { ...g, copies, copyCount: copies.length, wasted: extra * g.eachSize };
    }).filter(g => g.copyCount >= 2);
    renderDups();
    renderDupSummary(`已移走 ${ok} 个副本（可还原），列表已剔除`);
    if (ok) await loadStaging();
  } catch (e) { toast(e.message, true); }
  finally { setBtnLabel(btn, 'trash', '删除选中副本（移入暂存区）'); updateDupBar(); }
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
    <h3>AI 怎么工作（本地规则 + 大模型协同）</h3>
    <p>· <b>本地规则</b>：离线、毫秒级 —— 识别你的问题意图，再结合这一项（或整盘）的真实扫描数据和内置说明生成回答，不联网。<br>
    · <b>协同（推荐）</b>：本地规则先给出判定结论（风险、能不能删、处理命令），再由你配置的大模型在这个结论框架内补充原因、影响和更细的操作建议，防止模型乱说；本地判定会立即显示。<br>
    · <b>仅大模型</b>：每次都把数据直接交给模型自由回答。<br>
    · 没填模型 Key 时自动走本地规则。点 AI 面板底部按钮可切换模式，支持 DeepSeek / Kimi / 通义 / 智谱 / Ollama 等任意 OpenAI 兼容接口。</p>
    <h3>本地开放接口（给别的程序用）</h3>
    <p>在「AI 与本地接口设置」里开启后，清理助手会在 <code>127.0.0.1</code>（仅本机）上提供一个带访问 Key 的接口：兼容 OpenAI 的 <code>/v1/chat/completions</code>，可直接填进 Chatbox、Cherry Studio 等客户端或脚本；也有原生 <code>/v1/items</code>、<code>/v1/ask</code>。不对外网开放，Key 可随时重置。</p>
    <h3>隐私</h3>
    <p>默认完全本地运行，不联网、不上传、不埋点。只有你填入自己的大模型 Key 且当前模式不是「本地规则」时，提问才会把当前选中项的路径/大小/说明发给所填接口；本地规则速答与本地接口始终离线。卸载：直接删除程序文件夹即可。</p>`;
  $('#aboutModal').hidden = false;
});

$('#aiCfgSave').addEventListener('click', async () => {
  const payload = aiCfgFormValues();
  try {
    S.aiCfg = await call('aiSaveConfig', payload);
    $('#aiModal').hidden = true;
    const c = S.aiCfg;
    if (c.mode === 'local') toast('已保存：本地规则速答（离线）');
    else if (!c.hasKey) toast('已保存：还没填模型 Key，暂走本地规则速答');
    else if (c.mode === 'hybrid') toast(`已保存：协同模式（本地判定 + ${c.model} 深度解读）`);
    else toast(`已保存：大模型 ${c.model} 逐题思考`);
    const srv = c.server || {};
    if (srv.enabled && srv.running) toast(`本地接口已就绪：${srv.url}/v1 · 端口 ${srv.actualPort || srv.port}`);
    else if (srv.enabled && !srv.running) toast('本地接口启动失败：' + (srv.error || '未知原因') + '（可能端口被占用，换个端口再保存）', true);
    if (S.aiTab === 'ai') renderAI();
  } catch (e) { toast('保存失败：' + e.message, true); }
});
$('#aiCfgClear').addEventListener('click', async () => {
  try {
    S.aiCfg = await call('aiSaveConfig', { ...aiCfgFormValues(), clearKey: true });
    renderAiCfgModal(); toast('已清除模型 Key，回到本地规则速答');
    if (S.aiTab === 'ai') renderAI();
  } catch (e) { toast('清除失败：' + e.message, true); }
});

boot();

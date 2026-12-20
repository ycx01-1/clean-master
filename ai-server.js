// 清理助手 Pro · 本地开放接口
// 让别的程序 / 脚本 / AI 客户端接入清理助手的问答能力：
//   · 原生接口： GET  /v1/health、GET /v1/items、POST /v1/ask
//   · OpenAI 兼容：GET /v1/models、POST /v1/chat/completions（支持 stream）
// 安全约束：只监听 127.0.0.1 回环地址；除 /v1/health 外都需要 Bearer Key（本机生成的 cm-... Key）。
const http = require('http');
const crypto = require('crypto');

let srv = null;
let opts = null; // { key, version, api }
let info = { running: false, port: 0, host: '127.0.0.1', url: '', error: '', startedAt: 0 };

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key',
    'Access-Control-Max-Age': '600',
  };
}
function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    ...corsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function oaiErr(res, code, message, type = 'invalid_request_error', errCode) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  sendJson(res, code, { error: { message, type, code: errCode || null } });
}

function authOk(req, key) {
  if (!key) return false;
  let got = '';
  const h = String(req.headers['authorization'] || '');
  if (/^Bearer\s+/i.test(h)) got = h.replace(/^Bearer\s+/i, '').trim();
  else if (req.headers['x-api-key']) got = String(req.headers['x-api-key']).trim();
  if (!got) return false;
  const a = Buffer.from(got, 'utf8'), b = Buffer.from(key, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大（上限 128KB）')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// OpenAI 消息内容可能是字符串，也可能是 [{type:'text', text:'...'}]
function msgText(m) {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map(p => typeof p === 'string' ? p : ((p && (p.text || p.content)) || '')).join('\n');
  }
  return String(m.content == null ? '' : m.content);
}

function estTokens(s) {
  const t = String(s || '');
  let n = 0;
  for (const ch of t) n += ch.charCodeAt(0) > 255 ? 1 : 0.28;
  return Math.max(1, Math.ceil(n));
}

// 把回答切成小段，配合流式输出
function chunkText(text, size = 36) {
  const arr = Array.from(String(text || ''));
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size).join(''));
  return out.length ? out : [''];
}

function streamChat(res, body, answer) {
  const id = 'chatcmpl-' + crypto.randomBytes(8).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  const model = String(body.model || 'cleanmaster-pro');
  const base = { id, object: 'chat.completion.chunk', created, model };
  const write = obj => res.write('data: ' + JSON.stringify(obj) + '\n\n');
  res.writeHead(200, {
    ...corsHeaders(),
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  write({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  for (const part of chunkText(answer, 36)) {
    write({ ...base, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
  }
  write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  const usage = { prompt_tokens: 0, completion_tokens: estTokens(answer), total_tokens: estTokens(answer) };
  write({ ...base, choices: [], usage });
  res.write('data: [DONE]\n\n');
  res.end();
}

async function handle(req, res) {
  const api = opts.api;
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = (url.pathname.replace(/\/+$/, '') || '/').replace(/^\/v1(?=\/|$)/, '') || '/';

  if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders()); res.end(); return; }

  // 免鉴权：健康检查 / 首页说明
  if (p === '/' || p === '/index') {
    sendJson(res, 200, {
      ok: true, name: '清理助手 Pro 本地接口', version: opts.version,
      auth: 'Authorization: Bearer <本地访问 Key> 或 x-api-key',
      endpoints: ['GET /v1/health', 'GET /v1/items', 'POST /v1/ask', 'GET /v1/models', 'POST /v1/chat/completions'],
    });
    return;
  }
  if (p === '/health' && req.method === 'GET') {
    let extra = {};
    try { extra = api.health() || {}; } catch {}
    sendJson(res, 200, { ok: true, name: '清理助手 Pro', version: opts.version, time: Date.now(), ...extra });
    return;
  }

  // 以下全部需要 Key
  if (!authOk(req, opts.key)) {
    oaiErr(res, 401, 'API Key 无效或缺失。请在清理助手的「AI 与本地接口设置」里复制访问 Key，请求头带上 Authorization: Bearer <key>。', 'invalid_request_error', 'invalid_api_key');
    return;
  }

  if (p === '/models' && req.method === 'GET') {
    const created = info.startedAt ? Math.floor(info.startedAt / 1000) : 0;
    sendJson(res, 200, {
      object: 'list',
      data: [
        { id: 'cleanmaster-pro', object: 'model', created, owned_by: 'cleanmaster-local' },
        { id: 'cleanmaster-local', object: 'model', created, owned_by: 'cleanmaster-local' },
      ],
    });
    return;
  }

  if (p === '/items' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, ...(api.items() || { items: [] }) });
    return;
  }

  if (p === '/ask' && req.method === 'POST') {
    let body;
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch { oaiErr(res, 400, '请求体必须是合法 JSON'); return; }
    try {
      const r = await api.ask(body || {});
      sendJson(res, 200, { ok: true, ...r });
    } catch (e) { oaiErr(res, 400, (e && e.message) || '回答失败'); }
    return;
  }

  if (p === '/chat/completions' && req.method === 'POST') {
    let body;
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch { oaiErr(res, 400, '请求体必须是合法 JSON'); return; }
    if (!Array.isArray(body.messages) || !body.messages.length) { oaiErr(res, 400, 'messages 不能为空'); return; }
    const users = body.messages.filter(m => m && m.role === 'user');
    if (!users.length) { oaiErr(res, 400, 'messages 里至少需要一条 user 消息'); return; }
    const question = msgText(users[users.length - 1]).trim();
    if (!question) { oaiErr(res, 400, '最后一条 user 消息不能为空'); return; }

    let r;
    try {
      r = await api.ask({
        question,
        item: body.cleanmaster_item || null,
        mode: body.cleanmaster_mode || undefined,
        autoMatch: body.cleanmaster_item ? false : true,
      });
    } catch (e) { oaiErr(res, 400, (e && e.message) || '回答失败'); return; }

    const answer = String(r && r.answer ? r.answer : '');
    if (body.stream) { streamChat(res, body, answer); return; }

    const id = 'chatcmpl-' + crypto.randomBytes(8).toString('hex');
    const created = Math.floor(Date.now() / 1000);
    const pt = estTokens(question), ct = estTokens(answer);
    sendJson(res, 200, {
      id, object: 'chat.completion', created, model: String(body.model || 'cleanmaster-pro'),
      choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
      usage: { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct },
    });
    return;
  }

  oaiErr(res, 404, '未知接口：' + url.pathname);
}

function listenOn(port) {
  return new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      handle(req, res).catch(e => {
        try { oaiErr(res, 500, (e && e.message) || '服务内部错误'); } catch {}
      });
    });
    const onErr = e => { s.removeListener('listening', onOk); reject(e); };
    const onOk = () => { s.removeListener('error', onErr); s.on('error', () => {}); resolve(s); };
    s.once('error', onErr);
    s.once('listening', onOk);
    s.listen(port, '127.0.0.1');
  });
}

async function start(o) {
  await stop();
  if (!o || !o.key) throw new Error('缺少本地接口访问 Key');
  opts = { key: String(o.key), version: String(o.version || ''), api: o.api || {} };
  const base = Math.max(1024, Math.min(65535, Number(o.port) || 17890));
  const ports = [base];
  for (let i = 1; i <= 12 && base + i <= 65535; i++) ports.push(base + i);
  ports.push(0); // 最后让系统任选空闲端口

  let lastErr = null;
  for (const pt of ports) {
    try {
      const s = await listenOn(pt);
      srv = s;
      const actual = s.address().port;
      info = { running: true, port: actual, host: '127.0.0.1', url: `http://127.0.0.1:${actual}`, error: '', startedAt: Date.now() };
      return { ...info };
    } catch (e) {
      lastErr = e;
      if (e && e.code !== 'EADDRINUSE' && e.code !== 'EACCES') break;
    }
  }
  info = { running: false, port: 0, host: '127.0.0.1', url: '', error: (lastErr && lastErr.message) || '启动失败', startedAt: 0 };
  throw lastErr || new Error('本地接口启动失败');
}

async function stop() {
  const s = srv;
  srv = null;
  if (s) {
    await new Promise(resolve => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      try { s.close(fin); } catch { fin(); }
      try { if (typeof s.closeAllConnections === 'function') s.closeAllConnections(); } catch {}
      setTimeout(fin, 600);
    });
  }
  info = { running: false, port: 0, host: '127.0.0.1', url: '', error: '', startedAt: 0 };
}

function status() { return { ...info }; }

module.exports = { start, stop, status };

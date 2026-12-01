/* PromptGate 控制台 —— 零依赖原生实现 */

/* ------------------------------- 基础 ------------------------------- */

const state = {
  token: localStorage.getItem('pg_token') || '',
  view: 'overview',
  channels: [],
  prompts: [],
  upstreams: [],
  apps: [],
  logs: [],
  overview: null,
  logFilter: 'all',
  promptChannelFilter: '',
  pgMessages: [{ role: 'user', content: '帮我写一封给客户的道歉邮件，语气诚恳但要专业' }],
  pgTab: 'request',
  pgResult: null,
  upM: null,
};

const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtNum = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)}w` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n ?? 0));
const fmtTime = (iso) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
};
const ORIGIN = location.origin;

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !path.includes('login')) {
    logout();
    throw new Error('登录已过期');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toast').appendChild(el);
  setTimeout(() => {
    el.style.transition = '.25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 250);
  }, 2400);
}

function copyPre(btn) {
  const text = btn.parentElement.querySelector('pre').innerText;
  copyText(text);
}
function copyText(text) {
  const value = String(text ?? '');
  if (!value) {
    toast('没有可复制的内容', 'err');
    return;
  }

  // 旧版兜底：http 页面、iframe 预览等场景下 Clipboard API 不可用或没有权限
  const legacyCopy = () => {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
    document.body.appendChild(ta);
    const prevFocus = document.activeElement;
    ta.select();
    ta.setSelectionRange(0, value.length);
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    if (prevFocus && prevFocus.focus) prevFocus.focus();
    return ok;
  };

  const done = (ok) => {
    if (ok) {
      toast('已复制到剪贴板', 'ok');
      return;
    }
    // 兜底：浏览器彻底拒绝自动复制时，把内容摊开并选中，让用户按 ⌘/Ctrl+C
    openModal({
      title: '手动复制',
      body: `<div class="tiny muted" style="margin-bottom:8px">浏览器阻止了自动写入剪贴板，内容已为你选中，直接按 <b>⌘/Ctrl + C</b> 即可。</div>
             <pre class="code" id="copyFallback">${esc(value)}</pre>`,
      footer: `<button class="btn primary" onclick="closeModal()">关闭</button>`,
    });
    const pre = $('#copyFallback');
    if (pre && window.getSelection) {
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  };

  // 部分浏览器要求文档处于聚焦状态才允许写剪贴板
  try {
    window.focus();
  } catch {
    /* 忽略 */
  }

  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(value).then(
      () => done(true),
      () => done(legacyCopy())
    );
    return;
  }

  done(legacyCopy());
}

/* ------------------------------- 弹窗 ------------------------------- */

function openModal({ title, body, footer, wide = false, onMount }) {
  $('#modalRoot').innerHTML = `
    <div class="mask" onclick="if(event.target===this)closeModal()">
      <div class="modal ${wide ? 'wide' : ''}">
        <div class="modal-head"><h3>${esc(title)}</h3><div class="x" onclick="closeModal()">×</div></div>
        <div class="modal-body">${body}</div>
        ${footer ? `<div class="modal-foot">${footer}</div>` : ''}
      </div>
    </div>`;
  onMount?.();
}
function closeModal() {
  $('#modalRoot').innerHTML = '';
}

/* ------------------------------- 登录 ------------------------------- */

async function login() {
  const pwd = $('#pwd').value;
  try {
    const { token } = await api('/api/auth/login', { method: 'POST', body: { password: pwd } });
    state.token = token;
    localStorage.setItem('pg_token', token);
    enterApp();
  } catch (e) {
    $('#loginErr').textContent = e.message;
  }
}

function logout() {
  state.token = '';
  localStorage.removeItem('pg_token');
  $('#shell').hidden = true;
  $('#login').style.display = 'grid';
}

async function enterApp() {
  try {
    await api('/api/auth/me');
  } catch {
    return;
  }
  $('#login').style.display = 'none';
  $('#shell').hidden = false;
  buildNav();
  go('overview');
}

/* ------------------------------- 导航 ------------------------------- */

const ICONS = {
  overview: '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/>',
  channels: '<path d="M12 3l9 5-9 5-9-5 9-5zM3 12l9 5 9-5M3 16.5l9 5 9-5"/>',
  prompts: '<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8M8 13h5"/>',
  upstreams: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  apps: '<circle cx="7.5" cy="15.5" r="3.5"/><path d="M10.5 12.5L20 3M15 8l3 3M18 5l3 3"/>',
  playground: '<path d="M4 5h16M4 12h16M4 19h9"/><circle cx="19" cy="19" r="2"/>',
  logs: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
};

const NAV = [
  { id: 'overview', label: '总览', group: '监控', icon: 'overview', title: '总览', sub: '平台运行状态与注入概览' },
  { id: 'channels', label: '提示词通道', group: '配置', icon: 'channels', title: '提示词通道', sub: '配置提示词的提供来源，按优先级依次注入' },
  { id: 'prompts', label: '提示词库', group: '配置', icon: 'prompts', title: '提示词库', sub: '管理可注入的提示词模板，支持变量占位与版本记录' },
  { id: 'upstreams', label: '上游模型', group: '配置', icon: 'upstreams', title: '上游模型', sub: '配置模型服务商与密钥，供中转模式使用' },
  { id: 'apps', label: '接入点', group: '配置', icon: 'apps', title: '接入点', sub: '签发平台密钥、绑定通道，查看两种接入方式的示例' },
  { id: 'playground', label: '调试台', group: '调试', icon: 'playground', title: '调试台', sub: '预览注入后的完整请求，并可直接调用模型验证效果' },
  { id: 'logs', label: '请求日志', group: '调试', icon: 'logs', title: '请求日志', sub: '每一次网关请求的注入明细与耗时' },
];

function buildNav() {
  const items = document.querySelectorAll('.nav-item');
  items.forEach((el) => {
    const nav = NAV.find((n) => n.id === el.dataset.view);
    if (!nav) return;
    el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[nav.icon]}</svg><span>${nav.label}</span><span class="nav-badge" data-badge="${nav.id}"></span>`;
    el.onclick = () => go(nav.id);
  });
}

function go(view) {
  state.view = view;
  const nav = NAV.find((n) => n.id === view);
  $('#pageTitle').textContent = nav.title;
  $('#pageSub').textContent = nav.sub;
  $('#pageActions').innerHTML = '';
  document.querySelectorAll('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
  render();
}

async function render() {
  await refreshData();
  const v = state.view;
  if (v === 'channels') renderChannels();
  if (v === 'prompts') renderPrompts();
  if (v === 'upstreams') renderUpstreams();
  if (v === 'apps') renderApps();
  if (v === 'playground') renderPlayground();
  if (v === 'logs') renderLogs();
  if (v === 'overview') renderOverview();
  updateBadges();
}

function updateBadges() {
  const map = {
    channels: state.channels.length,
    prompts: state.prompts.length,
    apps: state.apps.length,
    upstreams: state.upstreams.length,
  };
  document.querySelectorAll('[data-badge]').forEach((b) => {
    const n = map[b.dataset.badge];
    b.textContent = n ? n : '';
  });
}

// 首次进入时先拉取必要数据
async function refreshData() {
  try {
    if (state.view === 'channels' && !state.channels.length) state.channels = (await api('/api/channels')).data;
    if (state.view === 'prompts') {
      state.channels = (await api('/api/channels')).data;
      state.prompts = (await api('/api/prompts')).data;
    }
    if (state.view === 'upstreams') state.upstreams = (await api('/api/upstreams')).data;
    if (state.view === 'apps') {
      state.apps = (await api('/api/apps')).data;
      state.channels = (await api('/api/channels')).data;
      state.upstreams = (await api('/api/upstreams')).data;
    }
    if (state.view === 'playground') {
      state.apps = (await api('/api/apps')).data;
      state.channels = (await api('/api/channels')).data;
    }
    if (state.view === 'logs') state.logs = (await api('/api/logs?limit=200')).data;
    if (state.view === 'overview') state.overview = await api('/api/overview');
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ------------------------------- 总览 ------------------------------- */

function renderOverview() {
  $('#pageActions').innerHTML = `<button class="btn sm" onclick="render()">刷新</button>`;
  const d = state.overview;
  if (!d) return ($('#view').innerHTML = `<div class="card">加载中…</div>`);
  const s = d.stats;
  const max = Math.max(1, ...d.buckets);
  const now = new Date();
  const bars = d.buckets
    .map((n, i) => {
      const h = new Date(now.getTime() - (11 - i) * 3600000).getHours();
      const pct = Math.round((n / max) * 100);
      return `<div class="bar-wrap" title="${n} 次请求"><div class="bar ${n ? '' : 'empty'}" style="height:${Math.max(pct, 3)}%"></div><div class="bar-lbl">${h}</div></div>`;
    })
    .join('');
  const totalHits = d.channelHits.reduce((a, b) => a + b.count, 0) || 1;
  const rank = d.channelHits.length
    ? d.channelHits
        .slice(0, 6)
        .map(
          (c) => `<div class="rank-row"><div class="top"><b>${esc(c.name)}</b><span>${c.count} 次 · ${Math.round((c.count / totalHits) * 100)}%</span></div>
        <div class="rank-bar"><i style="width:${Math.round((c.count / totalHits) * 100)}%"></i></div></div>`
        )
        .join('')
    : `<div class="muted tiny">暂无注入记录，去调试台跑一次请求试试</div>`;

  const rows = d.recent.length
    ? d.recent
        .map(
          (l) => `<tr>
        <td class="mono muted">${fmtTime(l.ts)}</td>
        <td class="strong">${esc(l.app_name)}</td>
        <td><span class="badge ${l.mode === 'relay' ? 'accent' : 'cyan'}">${l.mode === 'relay' ? '中转' : '透传'}</span></td>
        <td class="mono">${esc(l.model)}</td>
        <td class="mono">${esc(l.channels.join(' ') || '—')}</td>
        <td class="mono">${l.latency_ms}ms</td>
        <td>${l.status === 200 ? '<span class="badge ok">200</span>' : `<span class="badge danger">${l.status}</span>`}</td>
      </tr>`
        )
        .join('')
    : `<tr><td colspan="7" class="empty-row">还没有请求记录</td></tr>`;

  $('#view').innerHTML = `
    <div class="stats">
      <div class="stat"><div class="k">近 24 小时请求</div><div class="v">${fmtNum(s.requests24h)}<small>次</small></div><div class="h">累计 ${fmtNum(s.requests)} 次</div></div>
      <div class="stat"><div class="k">成功率</div><div class="v">${s.successRate}<small>%</small></div><div class="h">按 HTTP 200 统计</div></div>
      <div class="stat"><div class="k">平均延迟</div><div class="v">${s.avgLatency}<small>ms</small></div><div class="h">端到端网关耗时</div></div>
      <div class="stat"><div class="k">累计注入字符</div><div class="v">${fmtNum(s.injectedChars)}</div><div class="h">${d.counts.prompts} 条启用提示词</div></div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head"><h3>请求趋势（近 12 小时）</h3><div class="spacer"></div><span class="badge muted">按小时</span></div>
        <div class="bars">${bars}</div>
      </div>
      <div class="card">
        <div class="card-head"><h3>通道注入占比</h3><div class="spacer"></div><span class="badge muted">${d.channelHits.length} 个通道命中</span></div>
        <div class="rank">${rank}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h3>最近请求</h3><div class="spacer"></div><a href="#" onclick="go('logs');return false" class="tiny">查看全部 →</a></div>
      <table><thead><tr><th>时间</th><th>接入点</th><th>模式</th><th>模型</th><th>命中通道</th><th>耗时</th><th>状态</th></tr></thead>
      <tbody>${rows}</tbody></table>
    </div>

    <div class="grid-3 mt16">
      <div class="card"><div class="card-head"><h3>通道</h3></div><div class="stat" style="border:none;padding:0;background:none"><div class="v">${d.counts.channels}</div><div class="h">个启用中，可自由组合</div></div></div>
      <div class="card"><div class="card-head"><h3>接入点</h3></div><div class="stat" style="border:none;padding:0;background:none"><div class="v">${d.counts.apps}</div><div class="h">个应用，独立密钥与限流</div></div></div>
      <div class="card"><div class="card-head"><h3>上游</h3></div><div class="stat" style="border:none;padding:0;background:none"><div class="v">${d.counts.upstreams}</div><div class="h">个模型服务商</div></div></div>
    </div>`;
}

/* ------------------------------- 通道 ------------------------------- */

const TYPE_META = {
  builtin: { label: '内置模板库', icon: '☰', cls: '' },
  http: { label: '远程 HTTP', icon: '⇄', cls: 'cyan' },
  file: { label: '本地文件', icon: '▤', cls: 'warn' },
  webhook: { label: 'Webhook', icon: '⚡', cls: 'ok' },
};

function renderChannels() {
  $('#pageActions').innerHTML = `<button class="btn primary sm" onclick="editChannel()">+ 新建通道</button>`;
  const list = state.channels
    .map((c) => {
      const t = TYPE_META[c.type] || TYPE_META.builtin;
      const cfg = c.config || {};
      const cfgText =
        c.type === 'http' || c.type === 'webhook'
          ? cfg.url || '未配置 URL'
          : c.type === 'file'
            ? cfg.path || '未配置路径'
            : '本地 SQLite 存储';
      return `<div class="ch-card">
        <div class="ch-icon ${t.cls}">${t.icon}</div>
        <div class="ch-body">
          <div class="ch-title">
            <strong>${esc(c.name)}</strong>
            <span class="badge ${t.cls === 'cyan' ? 'cyan' : t.cls === 'warn' ? 'warn' : t.cls === 'ok' ? 'ok' : 'accent'}">${t.label}</span>
            ${c.enabled ? '' : '<span class="badge muted">已停用</span>'}
          </div>
          <div class="ch-desc">${esc(c.description || '暂无描述')}</div>
          <div class="ch-meta">
            <span>优先级 ${c.priority}</span>
            <span>${esc(cfgText)}</span>
            <span>${c.prompt_count} 条提示词</span>
          </div>
        </div>
        <div class="ch-actions">
          <button class="switch ${c.enabled ? 'on' : ''}" onclick="toggleChannel('${c.id}',${!c.enabled})" title="启用/停用"></button>
          ${c.type === 'builtin' ? `<button class="btn sm ghost" onclick="go('prompts');state.promptChannelFilter='${c.id}';render()">提示词</button>` : ''}
          <button class="btn sm ghost" onclick="editChannel('${c.id}')">编辑</button>
          <button class="btn sm ghost danger" onclick="delChannel('${c.id}')">删除</button>
        </div>
      </div>`;
    })
    .join('');

  $('#view').innerHTML = `
    <div class="card" style="margin-bottom:16px;display:flex;gap:14px;align-items:center">
      <div style="flex:1">
        <div style="font-size:13px;font-weight:600;margin-bottom:4px">四种提示词提供通道，可自由组合</div>
        <div class="tiny muted">通道按优先级从小到大依次执行；任何通道拉取失败都不会中断请求（除非开启 strict）。一个接入点可同时绑定多个通道，注入内容会按 prepend / append 位置合并进 system 提示词。</div>
      </div>
    </div>
    <div class="ch-list">${list || '<div class="card empty-row">还没有通道</div>'}</div>`;
}

function editChannel(id) {
  const c = id ? state.channels.find((x) => x.id === id) : null;
  const cfg = c?.config || {};
  const type = c?.type || 'builtin';
  const cfgFields = {
    builtin: `<div class="field"><label class="check"><input type="checkbox" id="f_strict" ${cfg.strict ? 'checked' : ''}/> strict 模式（模板异常时中断请求）</label><div class="hint">内置模板库从本地 SQLite 读取，无需额外配置</div></div>`,
    http: `<div class="field"><label>提示词地址</label><input id="f_url" type="text" placeholder="https://example.com/prompts.json" value="${esc(cfg.url || '')}"/>
        <div class="hint">支持纯文本或多条提示词 JSON；命中 JSON 时可用 <code class="mono">json_path</code> 指定取值路径</div></div>
      <div class="row-2"><div class="field"><label>json_path（可选）</label><input id="f_json_path" type="text" placeholder="data.prompts" value="${esc(cfg.json_path || '')}"/></div>
      <div class="field"><label>超时（毫秒）</label><input id="f_timeout" type="number" value="${cfg.timeout_ms || 5000}"/></div></div>
      <div class="field"><label>请求头（JSON）</label><textarea id="f_headers" placeholder='{"Authorization":"Bearer xxx"}'>${esc(JSON.stringify(cfg.headers || {}, null, 2))}</textarea></div>`,
    file: `<div class="field"><label>文件或目录路径</label><input id="f_path" type="text" placeholder="/srv/prompts" value="${esc(cfg.path || '')}"/>
        <div class="hint">目录模式下按文件名排序，逐个文件注入，适合 GitOps 维护</div></div>
      <div class="field"><label>扩展名过滤</label><input id="f_ext" type="text" value="${esc(cfg.extensions || '.md,.txt,.prompt')}"/></div>`,
    webhook: `<div class="field"><label>回调地址</label><input id="f_url" type="text" placeholder="https://example.com/inject" value="${esc(cfg.url || '')}"/>
        <div class="hint">平台以 POST 发送 {app, model, messages, vars}，回调返回 {prompts:[{name,content,position}]}</div></div>
      <div class="field"><label>超时（毫秒）</label><input id="f_timeout" type="number" value="${cfg.timeout_ms || 5000}"/></div>
      <div class="field"><label>请求头（JSON）</label><textarea id="f_headers">${esc(JSON.stringify(cfg.headers || {}, null, 2))}</textarea></div>`,
  };

  openModal({
    title: c ? '编辑通道' : '新建通道',
    body: `
      <div class="row-2">
        <div class="field"><label>通道名称</label><input id="f_name" type="text" value="${esc(c?.name || '')}" placeholder="如：基础人格通道"/></div>
        <div class="field"><label>通道类型</label>
          <select id="f_type" onchange="editChannelType(this.value)">${Object.entries(TYPE_META)
            .map(([k, v]) => `<option value="${k}" ${type === k ? 'selected' : ''}>${v.label}</option>`)
            .join('')}</select></div>
      </div>
      <div class="row-3">
        <div class="field"><label>优先级（小者先执行）</label><input id="f_priority" type="number" value="${c?.priority ?? 100}"/></div>
        <div class="field"><label>状态</label><select id="f_enabled"><option value="1" ${!c || c.enabled ? 'selected' : ''}>启用</option><option value="0" ${c && !c.enabled ? 'selected' : ''}>停用</option></select></div>
      </div>
      <div class="field"><label>描述</label><input id="f_desc" type="text" value="${esc(c?.description || '')}" placeholder="这条通道负责什么"/></div>
      <div class="hr"></div>
      <div id="cfgFields">${cfgFields[type]}</div>`,
    footer: `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" onclick="saveChannel('${id || ''}')">保存</button>`,
  });
}

function editChannelType(type) {
  const holder = $('#cfgFields');
  const map = {
    builtin: `<div class="field"><label class="check"><input type="checkbox" id="f_strict"/> strict 模式（模板异常时中断请求）</label><div class="hint">内置模板库从本地 SQLite 读取，无需额外配置</div></div>`,
    http: `<div class="field"><label>提示词地址</label><input id="f_url" type="text" placeholder="https://example.com/prompts.json"/></div>
      <div class="row-2"><div class="field"><label>json_path</label><input id="f_json_path" type="text" placeholder="data.prompts"/></div>
      <div class="field"><label>超时（毫秒）</label><input id="f_timeout" type="number" value="5000"/></div></div>
      <div class="field"><label>请求头（JSON）</label><textarea id="f_headers">{}</textarea></div>`,
    file: `<div class="field"><label>文件或目录路径</label><input id="f_path" type="text" placeholder="/srv/prompts"/></div>
      <div class="field"><label>扩展名过滤</label><input id="f_ext" type="text" value=".md,.txt,.prompt"/></div>`,
    webhook: `<div class="field"><label>回调地址</label><input id="f_url" type="text" placeholder="https://example.com/inject"/></div>
      <div class="field"><label>超时（毫秒）</label><input id="f_timeout" type="number" value="5000"/></div>
      <div class="field"><label>请求头（JSON）</label><textarea id="f_headers">{}</textarea></div>`,
  };
  holder.innerHTML = map[type] || map.builtin;
}

async function saveChannel(id) {
  const type = $('#f_type').value;
  const config = { strict: !!$('#f_strict')?.checked };
  if (type === 'http' || type === 'webhook') {
    config.url = $('#f_url').value.trim();
    config.timeout_ms = Number($('#f_timeout').value) || 5000;
    try {
      config.headers = JSON.parse($('#f_headers').value || '{}');
    } catch {
      return toast('请求头不是合法 JSON', 'err');
    }
  }
  if (type === 'http' && $('#f_json_path')?.value) config.json_path = $('#f_json_path').value.trim();
  if (type === 'file') {
    config.path = $('#f_path').value.trim();
    config.extensions = $('#f_ext').value.trim();
  }
  const payload = {
    name: $('#f_name').value.trim(),
    type,
    priority: Number($('#f_priority').value) || 100,
    enabled: $('#f_enabled').value === '1',
    description: $('#f_desc').value.trim(),
    config,
  };
  if (!payload.name) return toast('请填写通道名称', 'err');
  try {
    await api(id ? `/api/channels/${id}` : '/api/channels', { method: id ? 'PUT' : 'POST', body: payload });
    closeModal();
    toast('已保存', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function toggleChannel(id, enabled) {
  try {
    await api(`/api/channels/${id}`, { method: 'PUT', body: { enabled } });
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function delChannel(id) {
  const c = state.channels.find((x) => x.id === id);
  openModal({
    title: '删除通道',
    body: `<div>确认删除通道 <b>${esc(c?.name)}</b>？其下 <b>${c?.prompt_count || 0}</b> 条提示词会一并删除，且不可恢复。</div>`,
    footer: `<button class="btn" onclick="closeModal()">取消</button><button class="btn danger" onclick="doDelChannel('${id}')">确认删除</button>`,
  });
}
async function doDelChannel(id) {
  try {
    await api(`/api/channels/${id}`, { method: 'DELETE' });
    closeModal();
    toast('已删除', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ------------------------------- 提示词 ------------------------------- */

function renderPrompts() {
  $('#pageActions').innerHTML = `<button class="btn primary sm" onclick="editPrompt()">+ 新建提示词</button>`;
  const q = ($('#pq')?.value || '').toLowerCase();
  const rows = state.prompts
    .filter((p) => (!state.promptChannelFilter || p.channel_id === state.promptChannelFilter) && (!q || p.name.toLowerCase().includes(q) || p.content.toLowerCase().includes(q)))
    .map(
      (p) => `<tr>
      <td class="strong">${esc(p.name)}${p.description ? `<div class="tiny muted" style="font-weight:400">${esc(p.description)}</div>` : ''}</td>
      <td><span class="badge">${esc(p.channel_name)}</span></td>
      <td><span class="badge ${p.position === 'prepend' ? 'accent' : 'cyan'}">${p.position === 'prepend' ? '前置' : '后置'}</span></td>
      <td class="mono">${p.priority}</td>
      <td class="mono">v${p.version}</td>
      <td class="mono muted">${p.content.length} 字符</td>
      <td>${p.enabled ? '<span class="badge ok">启用</span>' : '<span class="badge muted">停用</span>'}</td>
      <td style="text-align:right;white-space:nowrap">
        <button class="btn sm ghost" onclick="previewPrompt('${p.id}')">预览</button>
        <button class="btn sm ghost" onclick="editPrompt('${p.id}')">编辑</button>
        <button class="btn sm ghost danger" onclick="delPrompt('${p.id}')">删除</button>
      </td>
    </tr>`
    )
    .join('');

  $('#view').innerHTML = `
    <div class="flex" style="margin-bottom:16px;gap:10px">
      <select style="width:230px" onchange="state.promptChannelFilter=this.value;renderPrompts()">
        <option value="">全部通道</option>
        ${state.channels.map((c) => `<option value="${c.id}" ${state.promptChannelFilter === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
      </select>
      <input id="pq" type="text" placeholder="搜索名称或内容…" style="width:260px" value="${esc(q)}" oninput="renderPromptsPreserve()"/>
      <div class="spacer" style="flex:1"></div>
      <span class="tiny muted">共 ${state.prompts.length} 条</span>
    </div>
    <div class="card" style="padding:16px 8px">
      <table><thead><tr><th>名称</th><th>所属通道</th><th>位置</th><th>优先级</th><th>版本</th><th>长度</th><th>状态</th><th class="ta"></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="8" class="empty-row">没有匹配的提示词</td></tr>'}</tbody></table>
    </div>`;
}

function renderPromptsPreserve() {
  const v = $('#view');
  const input = $('#pq');
  const pos = input.selectionStart;
  renderPrompts();
  const el = $('#pq');
  el.focus();
  el.setSelectionRange(pos, pos);
}

function editPrompt(id) {
  const p = id ? state.prompts.find((x) => x.id === id) : null;
  openModal({
    title: p ? '编辑提示词' : '新建提示词',
    wide: true,
    body: `
      <div class="row-2">
        <div class="field"><label>名称</label><input id="p_name" type="text" value="${esc(p?.name || '')}" placeholder="如：角色与边界"/></div>
        <div class="field"><label>所属通道</label>
          <select id="p_channel">${state.channels.map((c) => `<option value="${c.id}" ${p?.channel_id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
      </div>
      <div class="row-3">
        <div class="field"><label>注入位置</label><select id="p_position">
          <option value="prepend" ${p?.position === 'prepend' ? 'selected' : ''}>前置（原始 system 之前）</option>
          <option value="append" ${!p || p.position === 'append' ? 'selected' : ''}>后置（原始 system 之后）</option>
        </select></div>
        <div class="field"><label>优先级</label><input id="p_priority" type="number" value="${p?.priority ?? 100}"/></div>
        <div class="field"><label>状态</label><select id="p_enabled"><option value="1" ${!p || p.enabled ? 'selected' : ''}>启用</option><option value="0" ${p && !p.enabled ? 'selected' : ''}>停用</option></select></div>
      </div>
      <div class="row-2">
        <div class="field"><label>描述</label><input id="p_desc" type="text" value="${esc(p?.description || '')}"/></div>
        <div class="field"><label>模型过滤（逗号分隔，留空为全部）</label><input id="p_filter" type="text" value="${esc(p?.model_filter || '')}" placeholder="gpt-4,claude"/></div>
      </div>
      <div class="field">
        <label>提示词内容 <span class="muted tiny">支持 {{model}} {{date}} {{app.name}} {{vars.xxx}} {{last_user_message}}</span></label>
        <textarea id="p_content" style="min-height:220px" placeholder="你是……" oninput="detectVars()">${esc(p?.content || '')}</textarea>
        <div class="hint" id="varHint"></div>
      </div>`,
    footer: `<button class="btn" onclick="previewPrompt('${id || ''}', true)">预览渲染</button><div style="flex:1"></div><button class="btn" onclick="closeModal()">取消</button><button class="btn primary" onclick="savePrompt('${id || ''}')">保存</button>`,
    onMount: detectVars,
  });
}

function detectVars() {
  const text = $('#p_content')?.value || '';
  const vars = [...new Set([...text.matchAll(/\{\{\s*([\w.$-]+)\s*\}\}/g)].map((m) => m[1]))];
  const el = $('#varHint');
  if (!el) return;
  el.innerHTML = vars.length ? `检测到变量：${vars.map((v) => `<span class="badge accent">${esc(v)}</span>`).join('')}` : '未使用变量占位符';
}

async function savePrompt(id) {
  const content = $('#p_content').value;
  const vars = [...new Set([...content.matchAll(/\{\{\s*([\w.$-]+)\s*\}\}/g)].map((m) => m[1]))];
  const payload = {
    channel_id: $('#p_channel').value,
    name: $('#p_name').value.trim(),
    description: $('#p_desc').value.trim(),
    content,
    position: $('#p_position').value,
    priority: Number($('#p_priority').value) || 100,
    enabled: $('#p_enabled').value === '1',
    model_filter: $('#p_filter').value.trim(),
    variables: vars,
  };
  if (!payload.name) return toast('请填写名称', 'err');
  try {
    await api(id ? `/api/prompts/${id}` : '/api/prompts', { method: id ? 'PUT' : 'POST', body: payload });
    closeModal();
    toast('已保存', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function previewPrompt(id, keepModal) {
  const body = { call: false };
  if (keepModal) {
    body.content = $('#p_content').value;
    body.channel_ids = [$('#p_channel').value];
  } else {
    body.prompt_id = id;
    const p = state.prompts.find((x) => x.id === id);
    body.channel_ids = p ? [p.channel_id] : [];
  }
  try {
    const r = await api('/api/prompts/preview', { method: 'POST', body });
    const sys = r.messages.find((m) => m.role === 'system');
    openModal({
      title: '注入预览',
      wide: true,
      body: `
        <div class="tiny muted" style="margin-bottom:8px">下面是该通道注入后，最终发给模型的 system 提示词（示例用户消息：示例问题）</div>
        <div class="sys-block">${esc(sys?.content || '（无注入）')}</div>
        ${r.warnings?.length ? `<div class="hr"></div><div class="tiny" style="color:var(--warn)">未解析的变量：${r.warnings.map(esc).join('、')}</div>` : ''}`,
      footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
    });
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function delPrompt(id) {
  try {
    await api(`/api/prompts/${id}`, { method: 'DELETE' });
    toast('已删除', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ------------------------------- 上游 ------------------------------- */

function renderUpstreams() {
  $('#pageActions').innerHTML = `<button class="btn primary sm" onclick="editUpstream()">+ 新建上游</button>`;
  const list = state.upstreams
    .map(
      (u) => `<div class="ch-card">
      <div class="ch-icon ${u.protocol === 'anthropic' ? 'warn' : ''}">${u.protocol === 'anthropic' ? 'A' : '◎'}</div>
      <div class="ch-body">
        <div class="ch-title"><strong>${esc(u.name)}</strong>
          <span class="badge ${u.protocol === 'anthropic' ? 'warn' : 'accent'}">${u.protocol}</span>
          ${u.has_key ? '' : '<span class="badge muted">未配置 Key · 走 Mock</span>'}
          ${u.enabled ? '' : '<span class="badge muted">已停用</span>'}
        </div>
        <div class="ch-desc mono tiny">${esc(u.base_url)}</div>
        <div class="ch-meta">
          <span>默认模型 ${esc(u.default_model || '—')}</span>
          <span>${(u.models || []).length} 个模型</span>
          <span>密钥 ${esc(u.api_key_masked || '未设置')}</span>
        </div>
      </div>
      <div class="ch-actions">
        <button class="btn sm ghost" onclick="testUpstream('${u.id}')">测试连通</button>
        <button class="btn sm ghost" onclick="editUpstream('${u.id}')">编辑</button>
        <button class="btn sm ghost danger" onclick="delUpstream('${u.id}')">删除</button>
      </div>
    </div>`
    )
    .join('');
  $('#view').innerHTML = `<div class="ch-list">${list || '<div class="card empty-row">还没有上游</div>'}</div>
    <div class="card mt16 tiny muted">未填写 API Key 的上游会自动使用内置 Mock 回复，便于在没有任何密钥的情况下验证注入链路。</div>`;
}

function editUpstream(id) {
  const u = id ? state.upstreams.find((x) => x.id === id) : null;
  state.upM = {
    id: id || '',
    all: [...(u?.models || [])],
    selected: new Set(u?.models || []),
  };
  openModal({
    title: u ? '编辑上游' : '新建上游',
    body: `
      <div class="field"><label>名称</label><input id="u_name" type="text" value="${esc(u?.name || '')}" placeholder="如：DeepSeek 生产"/></div>
      <div class="row-2">
        <div class="field"><label>协议</label><select id="u_protocol">
          <option value="openai" ${u?.protocol === 'openai' ? 'selected' : ''}>OpenAI 兼容</option>
          <option value="anthropic" ${u?.protocol === 'anthropic' ? 'selected' : ''}>Anthropic</option>
        </select></div>
        <div class="field"><label>超时（毫秒）</label><input id="u_timeout" type="number" value="${u?.timeout_ms || 120000}"/></div>
      </div>
      <div class="field"><label>Base URL</label><input id="u_base" type="text" value="${esc(u?.base_url || '')}" placeholder="https://api.deepseek.com/v1"/>
        <div class="hint">平台会自动拼接 <code class="mono">/chat/completions</code> 或 <code class="mono">/v1/messages</code></div></div>
      <div class="field"><label>API Key ${u?.has_key ? '<span class="tiny muted">（留空则不修改）</span>' : ''}</label>
        <input id="u_key" type="password" placeholder="${u?.has_key ? '已配置，留空保持不变' : 'sk-...'}" autocomplete="off"/>
        <div class="hint">使用 AES-256-GCM 加密存储，仅在转发请求时解密</div></div>

      <div class="hr"></div>

      <div class="field">
        <label>可用模型</label>
        <div class="flex" style="gap:8px;flex-wrap:wrap">
          <button class="btn sm" id="u_fetch" onclick="fetchUpstreamModels()">⇣ 从上游拉取模型</button>
          <button class="btn sm ghost" onclick="selectAllModels(true)">全选</button>
          <button class="btn sm ghost" onclick="selectAllModels(false)">清空</button>
          <span class="tiny muted" id="u_fetchHint" style="margin-left:auto"></span>
        </div>
        <div class="chips mt8" id="u_chips"></div>
        <div class="flex mt8" style="gap:8px">
          <input id="u_manual" type="text" placeholder="也可手动输入模型名，回车添加" onkeydown="if(event.key==='Enter'){event.preventDefault();addManualModel()}"/>
          <button class="btn sm" onclick="addManualModel()">添加</button>
        </div>
      </div>

      <div class="field"><label>默认模型</label>
        <input id="u_default" type="text" list="modelOpts" value="${esc(u?.default_model || '')}" placeholder="从上面点选，或直接输入"/>
        <div class="hint">调用方未指定 model 时使用；下拉候选来自已选模型</div>
        <datalist id="modelOpts"></datalist>
      </div>

      <div class="field"><label class="check"><input type="checkbox" id="u_enabled" ${!u || u.enabled ? 'checked' : ''}/> 启用</label></div>`,
    footer: `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" onclick="saveUpstream('${id || ''}')">保存</button>`,
    onMount: () => {
      renderUpstreamChips();
      const hint = $('#u_fetchHint');
      if (hint) hint.textContent = u?.has_key || !u ? '' : '先填写 Key';
    },
  });
}

/* ---------- 上游模型：拉取与点选 ---------- */

function renderUpstreamChips() {
  const box = $('#u_chips');
  if (!box || !state.upM) return;
  const { all, selected } = state.upM;
  box.innerHTML = all.length
    ? all
        .map(
          (m) =>
            `<span class="chip ${selected.has(m) ? 'on' : ''}" onclick="toggleModel('${esc(m).replace(/'/g, "\\'")}')">${esc(m)}</span>`
        )
        .join('')
    : `<span class="tiny muted">还没有模型，点上方「从上游拉取模型」或手动添加</span>`;

  const dl = $('#modelOpts');
  if (dl) dl.innerHTML = [...selected].map((m) => `<option value="${esc(m)}"></option>`).join('');

  const hint = $('#u_fetchHint');
  if (hint && all.length) hint.textContent = `已选 ${selected.size} / ${all.length}`;
}

function toggleModel(name) {
  const s = state.upM.selected;
  if (s.has(name)) s.delete(name);
  else s.add(name);
  if (!$('#u_default').value.trim()) $('#u_default').value = [...s][0] || '';
  renderUpstreamChips();
}

function selectAllModels(on) {
  if (!state.upM) return;
  state.upM.selected = on ? new Set(state.upM.all) : new Set();
  if (on && !$('#u_default').value.trim()) $('#u_default').value = state.upM.all[0] || '';
  renderUpstreamChips();
}

function addManualModel() {
  const input = $('#u_manual');
  const name = input.value.trim();
  if (!name) return;
  if (!state.upM.all.includes(name)) state.upM.all.push(name);
  state.upM.selected.add(name);
  if (!$('#u_default').value.trim()) $('#u_default').value = name;
  input.value = '';
  renderUpstreamChips();
}

async function fetchUpstreamModels() {
  const btn = $('#u_fetch');
  const base_url = $('#u_base').value.trim();
  const api_key = $('#u_key').value.trim();
  const protocol = $('#u_protocol').value;
  if (!base_url) {
    toast('请先填写 Base URL', 'err');
    $('#u_base').focus();
    return;
  }
  if (!api_key && !state.upM.id) {
    toast('请先填写 API Key', 'err');
    $('#u_key').focus();
    return;
  }

  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '拉取中…';
  try {
    const r = await api('/api/upstreams/models', {
      method: 'POST',
      body: { base_url, api_key, protocol, upstream_id: state.upM.id },
    });
    const fetched = r.models || [];
    const merged = [...new Set([...state.upM.all, ...fetched])];
    state.upM.all = merged;
    // 首次拉取且没有手动选择时默认全选，之后只追加不改变已有选择
    if (state.upM.selected.size === 0) {
      state.upM.selected = new Set(fetched);
      if (!$('#u_default').value.trim()) $('#u_default').value = fetched[0] || '';
    }
    renderUpstreamChips();
    $('#u_fetchHint').textContent = `拉取到 ${fetched.length} 个 · 已选 ${state.upM.selected.size}`;
    toast(`已从上游拉取 ${fetched.length} 个模型`, 'ok');
  } catch (e) {
    $('#u_fetchHint').textContent = '拉取失败';
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function saveUpstream(id) {
  const payload = {
    name: $('#u_name').value.trim(),
    base_url: $('#u_base').value.trim(),
    protocol: $('#u_protocol').value,
    default_model: $('#u_default').value.trim(),
    models: state.upM ? [...state.upM.selected] : [],
    timeout_ms: Number($('#u_timeout').value) || 120000,
    enabled: $('#u_enabled').checked,
  };
  if ($('#u_key').value.trim()) payload.api_key = $('#u_key').value.trim();
  if (!payload.name || !payload.base_url) return toast('名称与 Base URL 必填', 'err');
  if (!payload.models.length && payload.default_model) payload.models = [payload.default_model];
  try {
    await api(id ? `/api/upstreams/${id}` : '/api/upstreams', { method: id ? 'PUT' : 'POST', body: payload });
    closeModal();
    toast('已保存', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function testUpstream(id) {
  toast('正在测试…');
  try {
    const r = await api(`/api/upstreams/${id}/test`, { method: 'POST' });
    if (r.mock) toast(r.message, 'ok');
    else if (r.ok) toast('连通正常，模型已返回响应', 'ok');
    else toast(r.error || '连接失败', 'err');
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function delUpstream(id) {
  try {
    await api(`/api/upstreams/${id}`, { method: 'DELETE' });
    toast('已删除', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ------------------------------- 接入点 ------------------------------- */

function renderApps() {
  $('#pageActions').innerHTML = `<button class="btn primary sm" onclick="editApp()">+ 新建接入点</button>`;
  const cards = state.apps
    .map((a) => {
      const relaySnippet = `# PG_API_KEY = 该接入点的平台密钥（列表中可显示/复制）
curl ${ORIGIN}/v1/chat/completions \\
  -H "Authorization: Bearer $PG_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${(a.model_map && Object.keys(a.model_map)[0]) || 'deepseek-chat'}","messages":[{"role":"user","content":"你好"}]}'`;
      const ptSnippet = `# UPSTREAM_API_KEY = 你自己的上游模型密钥，平台不存储
curl ${ORIGIN}/pt/${a.slug}/v1/chat/completions \\
  -H "Authorization: Bearer $UPSTREAM_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}'`;
      const pySnippet = `import os
from openai import OpenAI

client = OpenAI(
    base_url="${ORIGIN}/v1",           # 透传模式改为 ${ORIGIN}/pt/${a.slug}/v1
    api_key=os.environ["PG_API_KEY"],  # 透传模式直接填上游 Key
)
print(client.chat.completions.create(
    model="deepseek-chat",
    messages=[{"role": "user", "content": "你好"}],
).choices[0].message.content)`;
      return `<div class="card" style="margin-bottom:14px">
        <div class="card-head">
          <strong style="font-size:15px">${esc(a.name)}</strong>
          <span class="badge mono">/pt/${esc(a.slug)}</span>
          ${a.mode !== 'passthrough' ? '<span class="badge accent">中转</span>' : ''}
          ${a.mode !== 'relay' ? '<span class="badge cyan">透传</span>' : ''}
          ${a.enabled ? '' : '<span class="badge muted">已停用</span>'}
          <div class="spacer"></div>
          <button class="btn sm ghost" onclick="rotateApp('${a.id}')">轮换密钥</button>
          <button class="btn sm ghost" onclick="editApp('${a.id}')">编辑</button>
          <button class="btn sm ghost danger" onclick="delApp('${a.id}')">删除</button>
        </div>
        <div class="kv">
          <div class="k">平台密钥</div>
          <div class="v"><span class="mono" id="key-${a.id}">${esc(a.key.slice(0, 14))}${'•'.repeat(12)}</span>
            <button class="btn sm ghost" style="margin-left:6px" onclick="revealKey('${a.id}')">显示</button>
            <button class="btn sm ghost" onclick="copyText('${a.key}')">复制</button></div>
          <div class="k">绑定通道</div>
          <div class="v">${a.channel_names.map((n) => `<span class="badge accent" style="margin-right:4px">${esc(n)}</span>`).join('') || '<span class="muted">未绑定</span>'}</div>
          <div class="k">上游</div>
          <div class="v">${esc(a.upstream_name || '未指定')}</div>
          <div class="k">限制</div>
          <div class="v">${a.rate_limit ? `限流 ${a.rate_limit} 次/分钟` : '不限流'} · ${a.allow_client_channels ? '允许客户端覆盖通道' : '通道由平台决定'}</div>
        </div>
        <div class="mt12">
          <div class="tabs" style="margin-bottom:10px;border:none">
            <button class="on" onclick="switchSnippet(this,'relay-${a.id}')">中转模式 · curl</button>
            <button onclick="switchSnippet(this,'pt-${a.id}')">透传模式 · curl</button>
            <button onclick="switchSnippet(this,'py-${a.id}')">Python SDK</button>
          </div>
          <div id="relay-${a.id}" class="snippet"><pre class="code">${esc(relaySnippet)}</pre><button class="copy-btn" onclick="copyPre(this)">复制</button></div>
          <div id="pt-${a.id}" class="snippet" hidden><pre class="code">${esc(ptSnippet)}</pre><button class="copy-btn" onclick="copyPre(this)">复制</button></div>
          <div id="py-${a.id}" class="snippet" hidden><pre class="code">${esc(pySnippet)}</pre><button class="copy-btn" onclick="copyPre(this)">复制</button></div>
        </div>
      </div>`;
    })
    .join('');

  $('#view').innerHTML = `
    <div class="card" style="margin-bottom:16px;position:relative;overflow:hidden">
      <div style="position:absolute;inset:0;background:radial-gradient(600px 200px at 0% 0%, rgba(123,131,255,.09), transparent 70%);pointer-events:none"></div>
      <div style="font-size:13px;font-weight:600;margin-bottom:6px">两种接入模式，同一个 OpenAI 兼容接口</div>
      <div class="tiny muted" style="line-height:1.9">
        <b style="color:#a8adff">中转模式</b>：客户端只持有平台签发的 <code class="mono">pg_</code> 密钥，真实上游密钥保存在平台并加密落库，适合对外统一出口、统一计费与审计。<br/>
        <b style="color:#6fe3f0">透传模式</b>：客户端自带上游密钥，平台只做权限校验与提示词注入后转发，密钥不落库、不写日志，适合给已有客户分发注入层。
      </div>
    </div>
    ${cards || '<div class="card empty-row">还没有接入点</div>'}`;
}

function switchSnippet(btn, target) {
  const wrap = btn.closest('.card');
  wrap.querySelectorAll('.snippet').forEach((s) => (s.hidden = true));
  wrap.querySelector(`#${target}`).hidden = false;
  btn.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
}

async function revealKey(id) {
  const el = $(`#key-${id}`);
  if (el.dataset.shown) {
    el.textContent = el.dataset.masked;
    delete el.dataset.shown;
    return;
  }
  try {
    const { key } = await api(`/api/apps/${id}/secret`);
    el.dataset.masked = el.textContent;
    el.textContent = key;
    el.dataset.shown = '1';
  } catch (e) {
    toast(e.message, 'err');
  }
}

function editApp(id) {
  const a = id ? state.apps.find((x) => x.id === id) : null;
  const selected = a?.channel_ids || state.channels.map((c) => c.id);
  openModal({
    title: a ? '编辑接入点' : '新建接入点',
    wide: true,
    body: `
      <div class="row-2">
        <div class="field"><label>名称</label><input id="a_name" type="text" value="${esc(a?.name || '')}" placeholder="如：官网客服"/></div>
        <div class="field"><label>Slug（透传模式路径）</label><input id="a_slug" type="text" value="${esc(a?.slug || '')}" placeholder="kefu" ${a ? 'disabled' : ''}/>
          <div class="hint">透传地址：/pt/<b>${esc(a?.slug || 'slug')}</b>/v1/chat/completions</div></div>
      </div>
      <div class="row-2">
        <div class="field"><label>开启模式</label><select id="a_mode">
          <option value="both" ${a?.mode === 'both' ? 'selected' : ''}>中转 + 透传</option>
          <option value="relay" ${a?.mode === 'relay' ? 'selected' : ''}>仅中转</option>
          <option value="passthrough" ${a?.mode === 'passthrough' ? 'selected' : ''}>仅透传</option>
        </select></div>
        <div class="field"><label>上游模型</label><select id="a_upstream">
          ${state.upstreams.map((u) => `<option value="${u.id}" ${a?.upstream_id === u.id ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}
        </select></div>
      </div>
      <div class="field"><label>绑定提示词通道</label>
        <div style="display:flex;flex-wrap:wrap;gap:8px;padding:4px 0">
          ${state.channels
            .map(
              (c) => `<label class="check" style="background:#0c0f16;border:1px solid var(--line);padding:7px 11px;border-radius:8px">
              <input type="checkbox" class="a_ch" value="${c.id}" ${selected.includes(c.id) ? 'checked' : ''}/> ${esc(c.name)}
              <span class="tiny muted">P${c.priority}</span></label>`
            )
            .join('') || '<span class="muted tiny">还没有通道</span>'}
        </div>
        <div class="hint">按通道优先级合并注入；勾选多个即为「多通道叠加」</div>
      </div>
      <div class="row-2">
        <div class="field"><label>限流（次/分钟，0 为不限）</label><input id="a_rate" type="number" value="${a?.rate_limit ?? 0}"/></div>
        <div class="field"><label>模型映射（JSON）</label><input id="a_map" type="text" value="${esc(JSON.stringify(a?.model_map || {}))}" placeholder='{"gpt-4o":"deepseek-chat"}'/></div>
      </div>
      <div class="flex gap16">
        <label class="check"><input type="checkbox" id="a_allow" ${a?.allow_client_channels ? 'checked' : ''}/> 允许客户端用 X-PG-Channels 覆盖通道</label>
        <label class="check"><input type="checkbox" id="a_enabled" ${!a || a.enabled ? 'checked' : ''}/> 启用</label>
      </div>`,
    footer: `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" onclick="saveApp('${id || ''}')">保存</button>`,
  });
}

async function saveApp(id) {
  const channel_ids = [...document.querySelectorAll('.a_ch:checked')].map((c) => c.value);
  let model_map = {};
  try {
    model_map = JSON.parse($('#a_map').value || '{}');
  } catch {
    return toast('模型映射不是合法 JSON', 'err');
  }
  const payload = {
    name: $('#a_name').value.trim(),
    slug: $('#a_slug').value.trim(),
    mode: $('#a_mode').value,
    upstream_id: $('#a_upstream').value,
    channel_ids,
    model_map,
    rate_limit: Number($('#a_rate').value) || 0,
    allow_client_channels: $('#a_allow').checked,
    enabled: $('#a_enabled').checked,
  };
  if (!payload.name) return toast('请填写名称', 'err');
  try {
    const r = await api(id ? `/api/apps/${id}` : '/api/apps', { method: id ? 'PUT' : 'POST', body: payload });
    closeModal();
    if (r.key) openModal({
      title: '接入点已创建',
      body: `<div class="tiny muted" style="margin-bottom:10px">平台密钥只在此处完整展示一次，也可随时在列表中点「显示」查看。</div>
        <pre class="code">${esc(r.key)}</pre><button class="copy-btn" onclick="copyPre(this)">复制</button>`,
      footer: `<button class="btn primary" onclick="closeModal()">知道了</button>`,
    });
    else toast('已保存', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function rotateApp(id) {
  try {
    const { key } = await api(`/api/apps/${id}/rotate`, { method: 'POST' });
    openModal({
      title: '新密钥已生成',
      body: `<div class="tiny" style="color:var(--warn);margin-bottom:10px">旧密钥立即失效，请尽快更新调用方配置。</div><pre class="code">${esc(key)}</pre><button class="copy-btn" onclick="copyPre(this)">复制</button>`,
      footer: `<button class="btn primary" onclick="closeModal()">知道了</button>`,
    });
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function delApp(id) {
  try {
    await api(`/api/apps/${id}`, { method: 'DELETE' });
    toast('已删除', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ------------------------------- 调试台 ------------------------------- */

function renderPlayground() {
  if (!state.apps.length) {
    $('#view').innerHTML = `<div class="card empty-row">请先创建接入点</div>`;
    return;
  }
  const app = state.apps.find((a) => a.id === (state.pgApp || state.apps[0].id)) || state.apps[0];
  const models = ['deepseek-chat', ...new Set(Object.keys(app.model_map || {}))];
  $('#view').innerHTML = `
    <div class="pg-grid">
      <div class="card">
        <div class="card-head"><h3>请求构造</h3></div>
        <div class="field"><label>接入点</label>
          <select id="pg_app" onchange="state.pgApp=this.value;renderPlayground()">
            ${state.apps.map((a) => `<option value="${a.id}" ${app.id === a.id ? 'selected' : ''}>${esc(a.name)}（${a.channel_names.length} 通道）</option>`).join('')}
          </select>
        </div>
        <div class="row-2">
          <div class="field"><label>模拟模式</label><select id="pg_mode"><option value="relay">中转</option><option value="passthrough">透传</option></select></div>
          <div class="field"><label>模型</label><input id="pg_model" type="text" value="${esc(models[0])}"/></div>
        </div>
        <div class="field"><label>变量（JSON，对应 {{vars.xxx}}）</label>
          <textarea id="pg_vars" style="min-height:64px" placeholder='{"scene":"售后","hotline":"400-800"}'>${esc(JSON.stringify(state.pgVars || {}, null, 2))}</textarea>
        </div>
        <div class="field"><label>消息</label><div id="pgMsgs"></div>
          <button class="btn sm ghost" onclick="addMsgRow('user','')">+ 添加消息</button>
        </div>
        <button class="btn primary" style="width:100%;justify-content:center" onclick="runPlayground(true, this)">调用模型</button>
        <div class="flex mt8" style="gap:8px">
          <button class="btn" style="flex:1;justify-content:center" onclick="runPlayground(false, this)">仅预览注入</button>
        </div>
      </div>

      <div class="card" style="min-width:0">
        <div class="tabs" id="pgTabs">
          <button class="${state.pgTab === 'request' ? 'on' : ''}" onclick="pgSetTab('request')">注入后请求</button>
          <button class="${state.pgTab === 'response' ? 'on' : ''}" onclick="pgSetTab('response')">模型响应</button>
          <button class="${state.pgTab === 'detail' ? 'on' : ''}" onclick="pgSetTab('detail')">注入明细</button>
        </div>
        <div id="pgOut"></div>
      </div>
    </div>`;
  renderMsgRows();
  renderPgOut();
}

function renderMsgRows() {
  const holder = $('#pgMsgs');
  if (!holder) return;
  holder.innerHTML = state.pgMessages
    .map(
      (m, i) => `<div class="msg-row">
      <select onchange="state.pgMessages[${i}].role=this.value">
        ${['system', 'user', 'assistant'].map((r) => `<option value="${r}" ${m.role === r ? 'selected' : ''}>${r}</option>`).join('')}
      </select>
      <textarea oninput="state.pgMessages[${i}].content=this.value" placeholder="消息内容…">${esc(m.content)}</textarea>
      <button class="del" onclick="state.pgMessages.splice(${i},1);renderMsgRows()">✕</button>
    </div>`
    )
    .join('');
}

function addMsgRow(role, content) {
  state.pgMessages.push({ role, content });
  renderMsgRows();
}

function pgSetTab(tab) {
  state.pgTab = tab;
  document.querySelectorAll('#pgTabs button').forEach((b, i) => b.classList.toggle('on', ['request', 'response', 'detail'][i] === tab));
  renderPgOut();
}

function renderPgOut() {
  const el = $('#pgOut');
  if (!el) return;
  const r = state.pgResult;
  if (!r) return (el.innerHTML = `<div class="pg-empty">点击左侧「调用模型」或「仅预览注入」，查看注入效果</div>`);

  if (state.pgTab === 'request') {
    const sys = r.messages.find((m) => m.role === 'system');
    const others = r.messages.filter((m) => m.role !== 'system');
    el.innerHTML = `
      ${sys ? `<div class="tiny muted" style="margin-bottom:6px">system（含注入 ${r.injected.length} 条 / ${sys.content.length} 字符）</div>
        <div class="sys-block">${esc(sys.content)}</div>` : '<div class="muted tiny">无 system 提示词</div>'}
      <div class="mt12">${others.map((m) => `<div class="msg-block"><span class="role">${esc(m.role)}</span>${esc(m.content)}</div>`).join('')}</div>
      ${r.warnings?.length ? `<div class="tiny mt8" style="color:var(--warn)">未解析变量：${r.warnings.map(esc).join('、')}</div>` : ''}`;
    return;
  }
  if (state.pgTab === 'response') {
    if (r.error) return (el.innerHTML = `<div class="msg-block" style="border-color:rgba(255,107,129,.35);color:#ff9aa7">${esc(r.error)}</div>`);
    if (!r.response) return (el.innerHTML = `<div class="pg-empty">本次仅预览注入，未调用模型</div>`);
    const text = r.response.choices?.[0]?.message?.content || '';
    el.innerHTML = `${r.mock ? '<div class="badge warn" style="margin-bottom:10px">Mock 上游（未配置真实 Key）</div>' : ''}
      <div class="msg-block" style="white-space:pre-wrap">${esc(text)}</div>
      <div class="kv mt12">
        <div class="k">model</div><div class="v mono">${esc(r.response.model || '-')}</div>
        <div class="k">输入 Tokens</div><div class="v mono">${r.response.usage?.prompt_tokens ?? '-'}</div>
        <div class="k">输出 Tokens</div><div class="v mono">${r.response.usage?.completion_tokens ?? '-'}</div>
      </div>
      <div class="hr"></div>
      <pre class="code">${esc(JSON.stringify(r.response, null, 2).slice(0, 2000))}</pre><button class="copy-btn" onclick="copyPre(this)">复制</button>`;
    return;
  }
  // detail
  el.innerHTML = `
    <div class="kv" style="margin-bottom:14px">
      <div class="k">注入条数</div><div class="v mono">${r.injected.length}</div>
      <div class="k">注入字符</div><div class="v mono">${r.injected.reduce((n, i) => n + i.chars, 0)}</div>
    </div>
    ${r.channels
      .map(
        (c) => `<div class="card" style="padding:12px 14px;margin-bottom:8px;background:#0b0e15">
        <div class="flex-between"><div><b style="font-size:13px">${esc(c.name)}</b> <span class="badge" style="margin-left:6px">${c.type}</span></div>
        <span class="tiny muted">优先级 ${c.priority} · ${c.count} 条</span></div>
        ${c.error ? `<div class="tiny mt8" style="color:var(--danger)">通道异常：${esc(c.error)}</div>` : ''}
      </div>`
      )
      .join('')}
    ${r.injected
      .map(
        (i) => `<div class="inj-item"><div style="flex:1"><div class="n">${esc(i.name)}</div><div class="c">${esc(i.channel)} · ${i.position === 'prepend' ? '前置' : '后置'} · 优先级 ${i.priority} · ${i.chars} 字符</div></div></div>`
      )
      .join('') || '<div class="muted tiny">没有提示词被注入</div>'}`;
}

async function runPlayground(call, btn) {
  const appId = $('#pg_app').value;
  let vars = {};
  try {
    vars = JSON.parse($('#pg_vars').value || '{}');
  } catch {
    return toast('变量不是合法 JSON', 'err');
  }
  state.pgVars = vars;
  btn = btn || document.querySelector('#view .btn.primary');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = call ? '调用中…' : '生成中…';
  try {
    const r = await api('/api/playground', {
      method: 'POST',
      body: {
        app_id: appId,
        model: $('#pg_model').value.trim(),
        messages: state.pgMessages.filter((m) => m.content.trim()),
        vars,
        call,
      },
    });
    state.pgResult = r;
    renderPgOut();
    if (call) pgSetTab('response');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ------------------------------- 日志 ------------------------------- */

function renderLogs() {
  $('#pageActions').innerHTML = `<button class="btn sm" onclick="render()">刷新</button><button class="btn sm danger" onclick="clearLogs()">清空</button>`;
  const rows = state.logs
    .filter((l) => (state.logFilter === 'all' ? true : state.logFilter === 'ok' ? l.status === 200 : l.status !== 200))
    .map(
      (l) => `<tr style="cursor:pointer" onclick="openLog('${l.id}')">
      <td class="mono muted">${new Date(l.ts).toLocaleString('zh-CN', { hour12: false })}</td>
      <td class="strong">${esc(l.app_name)}</td>
      <td><span class="badge ${l.mode === 'relay' ? 'accent' : 'cyan'}">${l.mode === 'relay' ? '中转' : '透传'}</span></td>
      <td class="mono">${esc(l.model)}</td>
      <td class="mono">${l.injected.length} 条 / ${l.injected_chars} 字符</td>
      <td class="mono">${l.prompt_tokens + l.completion_tokens}</td>
      <td class="mono">${l.latency_ms}ms</td>
      <td>${l.status === 200 ? '<span class="badge ok">200</span>' : `<span class="badge danger">${l.status}</span>`}</td>
    </tr>`
    )
    .join('');
  $('#view').innerHTML = `
    <div class="flex" style="margin-bottom:16px">
      <div class="seg">
        ${[['all', '全部'], ['ok', '成功'], ['error', '失败']].map(([k, v]) => `<button class="${state.logFilter === k ? 'on' : ''}" onclick="state.logFilter='${k}';renderLogs()">${v}</button>`).join('')}
      </div>
      <span class="tiny muted" style="margin-left:8px">最近 ${state.logs.length} 条</span>
    </div>
    <div class="card" style="padding:16px 8px">
      <table><thead><tr><th>时间</th><th>接入点</th><th>模式</th><th>模型</th><th>注入</th><th>Tokens</th><th>耗时</th><th>状态</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="8" class="empty-row">暂无日志</td></tr>'}</tbody></table>
    </div>`;
}

function openLog(id) {
  const l = state.logs.find((x) => x.id === id);
  if (!l) return;
  openModal({
    title: '请求详情',
    wide: true,
    body: `
      <div class="kv">
        <div class="k">时间</div><div class="v mono">${new Date(l.ts).toLocaleString('zh-CN', { hour12: false })}</div>
        <div class="k">接入点</div><div class="v">${esc(l.app_name)} · ${esc(l.app_id)}</div>
        <div class="k">模式</div><div class="v">${l.mode === 'relay' ? '中转（平台密钥）' : '透传（客户端密钥）'}</div>
        <div class="k">模型</div><div class="v mono">${esc(l.model)}</div>
        <div class="k">状态</div><div class="v">${l.status}${l.error ? ` · <span style="color:var(--danger)">${esc(l.error)}</span>` : ''}</div>
        <div class="k">耗时</div><div class="v mono">${l.latency_ms}ms</div>
        <div class="k">Tokens</div><div class="v mono">prompt ${l.prompt_tokens} / completion ${l.completion_tokens}</div>
        <div class="k">来源 IP</div><div class="v mono">${esc(l.ip || '-')}</div>
      </div>
      <div class="hr"></div>
      <div style="font-size:12px;color:var(--muted);margin-bottom:8px">命中通道</div>
      <div>${(l.channels || []).map((c) => `<span class="badge accent" style="margin-right:6px">${esc(c)}</span>`).join('') || '<span class="muted tiny">无</span>'}</div>
      <div class="hr"></div>
      <div style="font-size:12px;color:var(--muted);margin-bottom:8px">注入提示词</div>
      ${(l.injected || []).map((i) => `<div class="inj-item"><div><div class="n">${esc(i.name)}</div><div class="c">${esc(i.channel)} · ${i.chars} 字符</div></div></div>`).join('') || '<span class="muted tiny">无</span>'}
      <div class="hr"></div>
      <div style="font-size:12px;color:var(--muted);margin-bottom:6px">用户消息摘要</div>
      <div class="msg-block">${esc(l.preview || '-')}</div>`,
    footer: `<button class="btn" onclick="closeModal()">关闭</button>`,
  });
}

async function clearLogs() {
  try {
    await api('/api/logs', { method: 'DELETE' });
    toast('日志已清空', 'ok');
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ------------------------------- 启动 ------------------------------- */

$('#loginBtn').onclick = login;
$('#pwd').addEventListener('keydown', (e) => e.key === 'Enter' && login());
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeModal());

if (state.token) enterApp();

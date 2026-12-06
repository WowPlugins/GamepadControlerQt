/* =====================================================================
   relay.js —— 独立「服务器中转」窗口（WebviewWindow "relay-win"）

   职责：
     1. 读取 / 保存 relay.json
     2. 启动 / 停止内嵌中转，展示两条路由与活动连接数
     3. 测试连接（只解析 + 建一次 TCP）
     4. 每 250ms 增量拉取中转日志
   ===================================================================== */

const { invoke } = window.__TAURI__.core; // 后端命令
const { getCurrentWindow } = window.__TAURI__.window; // 窗口控制

let lastSeq = 0;          // 已拉取到的日志序号
let relayRunning = false; // 中转是否运行中
let actionError = '';     // 本次操作错误（保存/启动/测试失败时展示）
let busy = false;         // 启停请求进行中

// $：按 id 获取 DOM 元素的简写
function $(id) { return document.getElementById(id); }

// setBusy：启停过程中禁用按钮，避免重复请求
function setBusy(value) {
  busy = value;
  $('relay-save').disabled = value;
  $('relay-test').disabled = value;
  $('relay-start').disabled = value || relayRunning;
  $('relay-stop').disabled = value || !relayRunning;
}

// showError：在右栏展示一条操作错误
function showError(msg) {
  actionError = String(msg || '');
  $('relay-error').textContent = actionError;
  $('relay-error').style.display = actionError ? 'block' : 'none';
}

// clearError：清空操作错误
function clearError() {
  actionError = '';
  $('relay-error').textContent = '';
  $('relay-error').style.display = 'none';
}

// flash：按钮临时显示操作结果
function flash(btn, text) {
  const original = btn.textContent;
  btn.textContent = text;
  clearTimeout(btn._flash);
  btn._flash = setTimeout(() => { btn.textContent = original; }, 1200);
}

// ---------------------------------------------------------------
// 配置读写
// ---------------------------------------------------------------
function fillConfig(cfg) {
  $('relay-server').value = cfg.server || '';
  $('relay-pair').value = cfg.pair_code || '';
  $('relay-auth-port').value = cfg.auth_port;
  $('relay-world-port').value = cfg.world_port;
  $('relay-dns-ttl').value = cfg.dns_ttl;
  $('relay-connect-timeout').value = cfg.connect_timeout;
  $('relay-keepalive').value = cfg.keepalive;
  $('relay-auto').checked = !!cfg.auto_start;
}

function num(id, fallback) {
  const raw = $(id).value.trim();
  if (raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function collectConfig() {
  return {
    auto_start: $('relay-auto').checked,
    server: $('relay-server').value.trim(),
    pair_code: $('relay-pair').value.trim(),
    auth_port: num('relay-auth-port', 0),
    world_port: num('relay-world-port', 0),
    dns_ttl: num('relay-dns-ttl', 0),
    connect_timeout: num('relay-connect-timeout', 0),
    keepalive: num('relay-keepalive', 0),
  };
}

async function saveConfig(silent) {
  const config = collectConfig();
  await invoke('relay_save_config', { config });
  clearError();
  if (!silent) flash($('relay-save'), relayRunning ? '已保存，重启生效' : '已保存');
  return config;
}

// ---------------------------------------------------------------
// 状态 / 日志
// ---------------------------------------------------------------
async function refreshStatus() {
  try {
    const st = await invoke('relay_get_status');
    relayRunning = !!st.running;

    const chip = $('relay-chip');
    chip.textContent = st.running ? '运行中' : (st.last_error ? '异常' : '已停止');
    chip.className = 'chip log-status ' + (st.running ? 'active' : 'off');
    chip.title = st.last_error || '';

    $('relay-status-server').textContent = st.server || '未配置';
    $('relay-conns').textContent = String(st.running ? st.active_conns : 0);

    $('relay-routes').textContent = (st.routes && st.routes.length)
      ? st.routes.map((r) => r.listen + '  ->  ' + r.target).join('\n')
      : '未启动';

    const error = st.last_error || actionError;
    $('relay-error').textContent = error || '';
    $('relay-error').style.display = error ? 'block' : 'none';

    setBusy(busy);
  } catch (e) {
    console.error('relay_get_status:', e);
  }
}

function appendLogs(entries) {
  if (!entries.length) return;
  const view = $('relay-log');
  const empty = $('relay-log-empty');
  if (empty) empty.remove();

  const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 24;
  const frag = document.createDocumentFragment();
  for (const e of entries) {
    const line = document.createElement('div');
    line.className = 'log-line ' + (e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : '');
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = e.time;
    const text = document.createElement('span');
    text.className = 'log-text';
    text.textContent = e.text; // textContent 避免日志内容被当作 HTML
    line.appendChild(time);
    line.appendChild(text);
    frag.appendChild(line);
  }
  view.appendChild(frag);

  const lines = view.querySelectorAll('.log-line');
  for (let i = 0; i < lines.length - 1000; i++) lines[i].remove(); // 限制 DOM 行数
  if (atBottom) view.scrollTop = view.scrollHeight;
}

async function pollLogs() {
  try {
    const page = await invoke('relay_get_logs', { after: lastSeq });
    lastSeq = page.next;
    appendLogs(page.entries || []);
    $('relay-log-count').textContent = page.total + ' 条';
  } catch (e) {
    console.error('relay_get_logs:', e);
  }
}

// ---------------------------------------------------------------
// 动作
// ---------------------------------------------------------------
async function startRelay() {
  if (busy) return;
  setBusy(true);
  try {
    await saveConfig(true); // 使用当前表单值启动
    await invoke('relay_start');
    $('relay-test-result').textContent = '';
    clearError();
  } catch (e) {
    showError(e);
  } finally {
    setBusy(false);
    refreshStatus();
  }
}

async function stopRelay() {
  if (busy) return;
  setBusy(true);
  try {
    await invoke('relay_stop');
    clearError();
  } catch (e) {
    showError(e);
  } finally {
    setBusy(false);
    refreshStatus();
  }
}

async function testRelay() {
  if (busy) return;
  setBusy(true);
  const result = $('relay-test-result');
  result.style.color = '#a3a8b2';
  result.textContent = '正在解析并连接…';
  try {
    const config = collectConfig();
    const lines = await invoke('relay_test', { config });
    result.style.color = '#7fc9c4';
    result.textContent = lines.join('\n');
    clearError();
  } catch (e) {
    result.style.color = '#f07a7a';
    result.textContent = String(e);
  } finally {
    setBusy(false);
  }
}

// ---------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------
$('relay-save').addEventListener('click', () => {
  saveConfig(false).catch((e) => showError(e));
});
$('relay-test').addEventListener('click', testRelay);
$('relay-start').addEventListener('click', startRelay);
$('relay-stop').addEventListener('click', stopRelay);
$('relay-log-clear').addEventListener('click', () => {
  $('relay-log').innerHTML = '<div id="relay-log-empty" class="log-empty faint">暂无日志，启动中转后这里会实时显示</div>';
  $('relay-log-count').textContent = '0 条';
});
$('relay-close').addEventListener('click', () => {
  getCurrentWindow().close().catch((e) => console.error('关闭中转窗口失败:', e));
});

// 点击波纹动效（与主窗口一致）
document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('.btn, .chip');
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const d = Math.max(rect.width, rect.height);
  const span = document.createElement('span');
  span.className = 'ripple';
  span.style.width = d + 'px';
  span.style.height = d + 'px';
  span.style.left = (e.clientX - rect.left - d / 2) + 'px';
  span.style.top = (e.clientY - rect.top - d / 2) + 'px';
  el.appendChild(span);
  setTimeout(() => span.remove(), 600);
});

// ---------------------------------------------------------------
// 轮询与首帧
// ---------------------------------------------------------------
setInterval(() => { if (!document.hidden) refreshStatus(); }, 500); // 500ms 刷新状态
setInterval(() => { if (!document.hidden) pollLogs(); }, 250);     // 250ms 增量日志

(async () => {
  try {
    fillConfig(await invoke('relay_get_config')); // 读取已有配置
  } catch (e) {
    console.error('relay_get_config:', e);
    showError(e);
  }
  await refreshStatus();
  await pollLogs();
  getCurrentWindow().show(); // 内容就绪后再显示窗口，避免白屏
})();
setTimeout(() => getCurrentWindow().show(), 1500); // 兜底显示

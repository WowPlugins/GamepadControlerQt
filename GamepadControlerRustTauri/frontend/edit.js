/* =====================================================================
   edit.js —— 独立「编辑层」窗口（WebviewWindow "edit-win"）
   层 id 通过 URL hash 传入（edit.html#<layerId>）；主窗口复用该窗口
   时会广播 'edit-layer' 事件携带新的层 id。每 50ms 轮询渲染。
   ===================================================================== */

// 解构出 Tauri invoke（调用后端 Rust 命令）
const { invoke } = window.__TAURI__.core;
// 解构出 getCurrentWindow（用于关闭本窗口）
const { getCurrentWindow } = window.__TAURI__.window;
// 解构出 listen（用于接收主窗口广播的层 id）
const { listen } = window.__TAURI__.event;

// ---------------------------------------------------------------------
// 常量（与后端 core/input_types.rs android_key 一致）
// ---------------------------------------------------------------------
// COMMON_KEYS：可映射的键盘键列表（补全，含字母/数字/功能键/特殊键/方向键/符号键/小键盘），
// [Android 键码, 显示名]（显示名与后端 key_code_to_name 一致，用于子命令勾选态匹配）
const COMMON_KEYS = [
  // 字母 A-Z
  [29, 'A'], [30, 'B'], [31, 'C'], [32, 'D'], [33, 'E'], [34, 'F'], [35, 'G'], [36, 'H'],
  [37, 'I'], [38, 'J'], [39, 'K'], [40, 'L'], [41, 'M'], [42, 'N'], [43, 'O'], [44, 'P'],
  [45, 'Q'], [46, 'R'], [47, 'S'], [48, 'T'], [49, 'U'], [50, 'V'], [51, 'W'], [52, 'X'],
  [53, 'Y'], [54, 'Z'],
  // 数字 0-9
  [7, '0'], [8, '1'], [9, '2'], [10, '3'], [11, '4'], [12, '5'], [13, '6'], [14, '7'],
  [15, '8'], [16, '9'],
  // 功能键 F1-F12
  [131, 'F1'], [132, 'F2'], [133, 'F3'], [134, 'F4'], [135, 'F5'], [136, 'F6'],
  [137, 'F7'], [138, 'F8'], [139, 'F9'], [140, 'F10'], [141, 'F11'], [142, 'F12'],
  // 修饰键
  [59, 'Shift'], [113, 'Ctrl'], [57, 'Alt'],
  // 特殊键
  [62, 'Space'], [66, 'Enter'], [61, 'Tab'], [111, 'Esc'], [67, 'Backspace'],
  [124, 'Insert'], [123, 'Home'], [122, 'End'], [92, 'PageUp'], [93, 'PageDown'],
  // 方向键
  [19, '↑'], [20, '↓'], [21, '←'], [22, '→'],
  // 符号键
  [68, '`'], [69, '-'], [70, '='], [71, '['], [72, ']'], [73, '\\'], [74, ';'],
  [75, "'"], [55, ','], [56, '.'], [76, '/'],
  // 锁键
  [115, 'CapsLock'], [143, 'NumLock'], [116, 'ScrollLock'],
  // 小键盘 0-9
  [144, 'Num0'], [145, 'Num1'], [146, 'Num2'], [147, 'Num3'], [148, 'Num4'],
  [149, 'Num5'], [150, 'Num6'], [151, 'Num7'], [152, 'Num8'], [153, 'Num9'],
];

// SUB_COMMAND_KEYS：子命令可选的特殊功能按键（仅键盘动作显示），
// 只提供键盘上方的特殊功能按键，不含普通字母/数字
const SUB_COMMAND_KEYS = [
  // 修饰键
  [59, 'Shift'], [113, 'Ctrl'], [57, 'Alt'],
  // 常用特殊键
  [66, 'Enter'], [61, 'Tab'], [111, 'Esc'], [62, 'Space'],
  // 方向键
  [19, '↑'], [20, '↓'], [21, '←'], [22, '→'],
  // 编辑/导航键
  [67, 'Backspace'], [124, 'Insert'], [123, 'Home'], [122, 'End'],
  [92, 'PageUp'], [93, 'PageDown'], [115, 'CapsLock'],
  // 功能键 F1-F12
  [131, 'F1'], [132, 'F2'], [133, 'F3'], [134, 'F4'], [135, 'F5'], [136, 'F6'],
  [137, 'F7'], [138, 'F8'], [139, 'F9'], [140, 'F10'], [141, 'F11'], [142, 'F12'],
];

// KINDS：动作类型列表，[后端枚举名, 中文显示名, 悬浮说明]
const KINDS = [
  ['none', '未设置', '清除该按键的映射（含长按动作）'], // 未设置：清除该按键的映射（含长按）
  ['keyboard', '键盘', '按下触发时发送该按键并保持，松开时释放；可叠加子命令组成组合键'], // 键盘按键
  ['mouse', '鼠标点击', '按下时按下该鼠标键，松开时释放（适合开火、右键等）'], // 鼠标点击
  ['mousetoggle', '鼠标长按', '按一次按下并锁存该鼠标键，再按一次释放（适合持续引导/按住）'], // 鼠标长按锁存
  ['wheelup', '滚轮上', '每次按下向上滚动一格；可叠加子命令作为修饰键'], // 鼠标滚轮上滚
  ['wheeldown', '滚轮下', '每次按下向下滚动一格；可叠加子命令作为修饰键'], // 鼠标滚轮下滚
  ['switchlayer', '切层', '按住该键激活目标操作层，松开回退到公共层'], // 切换层
  ['switchlayerandkey', '切层+按键', '按住时激活目标层并同时按下所选组合键，松开一并释放'], // 切层同时按下组合键（松开一并释放）
  ['lookaround', '视角控制', '用右摇杆控制游戏视角（按住该键期间生效）'], // 右摇杆视角控制
  ['mousemove', '鼠标移动', '用左摇杆模拟鼠标移动'], // 鼠标移动
  ['interactionkey', '交互键', '临时解锁鼠标锁存，把光标移到屏幕中央右键点击一次，再恢复锁存与光标位置'], // 交互键：临时解锁锁存，屏幕中央左右键各点一次
  ['releasemousetoggle', '释放鼠标锁存', '立即释放当前锁存中的鼠标左右键，并把光标移到游戏画面中央'], // 释放鼠标左右键长按锁存
  ['swapmousetoggle', '交换左右键锁存', '把锁存中的鼠标键在左键与右键之间交换'], // 交换鼠标左右键长按锁存
  ['finelook', '鼠标精细移动', '按住时右摇杆灵敏度降低（精细瞄准）'], // 按住时右摇杆低灵敏度
  ['fastlook', '鼠标快速移动', '按住时右摇杆灵敏度提高（快速转向）'], // 按住时右摇杆高灵敏度
  ['turnaround', '快速转身', '按下即按所选方向和幅度快速转动视角一次'], // 按下即按所选方向/幅度转动视角一次
  ['toggleoverlayexpand', '悬浮窗展开/收起', '切换悬浮窗的展开/收起状态'], // 切换悬浮窗展开状态
  ['statemacro', '解锁右键+居中+按键', '先解除右键锁存并把光标移到游戏画面中央，再按住所选按键/组合键；松开触发键时释放（可配状态条件）。执行后会临时禁用 WASD 自动锁定，直到鼠标点击 / Esc / 键盘点击 / 释放鼠标锁存后恢复并重新锁定右键'], // 解锁右键锁存 -> 光标居中 -> 按住组合键（可配状态条件）
  ['rightlooklock', '切换右键视角锁定', '按一次：光标移到画面左下角之外并按住右键（锁定视角）；再按一次：松开右键、等待游戏退出 mouselook 后把光标移到画面中央；左键锁存中不执行'], // 按一次锁定右键（光标移出画面），再按一次解锁并居中光标
];

// STATE_OPTIONS：可用的角色状态（与插件 SLState 的 STATE_DEFS 一致）
const STATE_OPTIONS = [
  ['stealthed', '潜行中'], ['chatOpen', '聊天窗打开'], ['inCombat', '战斗中'], ['mounted', '骑乘中'],
  ['hasTarget', '有目标'], ['hasPet', '有宠物'], ['isDead', '死亡'], ['isGhost', '灵魂状态'],
  ['isFalling', '下落中'], ['isSwimming', '游泳中'],
];

// LONG_PRESS_KINDS：可作为「长按动作」的类型（纯切层由映射引擎按下即处理、状态宏不可作长按；
// 「切层+按键」可用于长按——超阈值后才切层并按下组合键；「未设置」用于取消长按）
const LONG_PRESS_KINDS = KINDS.filter(([k]) => k === 'none' || (k !== 'switchlayer' && k !== 'statemacro'));

// TRIGGER_MODES：触发方式列表，[后端值, 中文显示名, 说明]
// 仅对「未设置长按动作」的键盘/小键盘/鼠标点击生效
const TRIGGER_MODES = [
  ['up', '抬起触发', '松手时点按一次'],
  ['down', '按下触发', '按下立刻执行、按住保持、松开释放'],
  ['hold', '长按按住', '短按松手点按；长按超过阈值后一直按住、松手释放'],
  ['threshold', '长按触发', '短按松手点按；长按超过阈值立刻点按一次、不用松手'],
];

// MOUSE_BUTTONS：可映射的鼠标按键列表，[枚举名, 中文显示名]
const MOUSE_BUTTONS = [
  ['LEFT', '鼠标左键'], // 左键
  ['RIGHT', '鼠标右键'], // 右键
  ['MIDDLE', '鼠标中键'], // 中键
  ['FORWARD', '鼠标前进键'], // 前进键（侧键）
  ['BACK', '鼠标后退键'], // 后退键（侧键）
];

// NO_TARGET_KINDS：无需选择额外目标的动作类型，选中即生效
const NO_TARGET_KINDS = ['none', 'wheelup', 'wheeldown', 'lookaround', 'mousemove', 'interactionkey', 'releasemousetoggle', 'swapmousetoggle', 'finelook', 'fastlook', 'toggleoverlayexpand', 'rightlooklock'];

// ---------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------
// esc：HTML 转义，防止特殊字符破坏页面结构
function esc(s) {
  // 依次替换 & < > " 为对应 HTML 实体
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 生成单引号包裹的 JS 字符串字面量，用于双引号 onclick 属性内的实参
// （JSON.stringify 会生成双引号，嵌进双引号 onclick 属性会断裂 HTML，故改用单引号）
function q(s) {
  // 先转义反斜杠，再转义单引号，最后用单引号包裹，得到安全的 JS 字符串字面量
  return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
}

// $：按 id 获取 DOM 元素的简写
function $(id) { return document.getElementById(id); }

// ---------------------------------------------------------------------
// 状态：层 id 取自 URL hash（edit.html#<layerId>）
// ---------------------------------------------------------------------
let editLayerId = decodeURIComponent(location.hash.replace(/^#/, '')) || 'Common'; // 当前编辑的层 id，默认公共层
let selectedButton = 'A'; // 当前选中的手柄按键
let editKind = 'none'; // 当前选中的动作类型（无映射时为"未设置"）
let editLongKind = null; // 当前选中的长按动作类型（null = 未配置长按）
let currentTriggerMode = 'up'; // 当前按键的触发方式（up / down / hold / threshold，默认抬起触发）
let currentLongPressMs = 200; // 当前按键的长按判定阈值（毫秒，用于加减按钮）
let prevEdit = null; // 上一次渲染内容对比串，避免重复渲染
let prevSelectKey = null; // 上一次「激活按钮」下拉框内容指纹，避免重建 DOM 把展开中的下拉框重置
let renameLayerMode = false; // 是否正在重命名操作集
let renameLayerId = null; // 当前重命名的操作集 id
let renameLayerValue = ''; // 当前重命名的名称值
let currentConds = []; // 当前按键短按的状态条件 [{stateId, expected}]
let currentLogic = 'or'; // 短按状态条件组合方式（or / and）
let currentLongConds = []; // 当前按键长按的状态条件
let currentLongLogic = 'or'; // 长按状态条件组合方式（or / and）
let currentKeyCode = 0; // 当前按键已配置的键码（切换动作类型时沿用，避免回退成旧类型）
let currentMouse = 'LEFT'; // 当前按键已配置的鼠标键（切换动作类型时沿用）
let currentTargets = []; // 当前操作集可切换的目标层（点击「切层」时落到第一个）
let currentLongKeyCode = 0; // 长按动作已配置的键码（切换长按类型时沿用）
let currentLongMouse = 'LEFT'; // 长按动作已配置的鼠标键（切换长按类型时沿用）

// 同步当前选中按键的映射类型。
// 首次打开编辑页时 editKind 只是初始值「未设置」，必须显式拉一次，
// 否则 A/B/X/Y 已配置的映射不显示，要切到别的按键再切回来才出现。
function syncSelectedKind() {
  return invoke('get_mapping', { layerId: editLayerId, button: selectedButton }).then((map) => {
    editKind = map.has_mapping && !map.placeholder ? map.kind : 'none'; // 空动作占位（仅长按）按未设置显示
    editLongKind = map.long_press ? map.long_press.kind : null; // 同步长按动作类型
    currentTriggerMode = map.trigger_mode || 'up'; // 同步触发方式
    prevEdit = null; // 强制下一轮重新渲染
  });
}

// 主窗口复用本窗口并切换目标层时，通过事件推送新的层 id
listen('edit-layer', (e) => { // 注册 edit-layer 事件监听
  const id = (e.payload && e.payload.layerId) || 'Common'; // 读取事件携带的层 id，缺省为公共层
  editLayerId = id; // 更新当前编辑的层 id
  selectedButton = 'A'; // 重置选中按键为 A
  editKind = 'none'; // 重置动作类型为未设置
  editLongKind = null; // 重置长按动作类型为未配置
  prevEdit = null; // 清空对比串，强制下一轮重新渲染
  prevSelectKey = null; // 清空下拉框指纹，切换层后强制重建选项
  syncSelectedKind(); // 读取新层 A 键的现有映射类型
});

// 复用窗口时若仅 URL hash 变化（未收到 edit-layer 事件），也要同步切换层
window.addEventListener('hashchange', () => {
  const id = decodeURIComponent(location.hash.replace(/^#/, '')) || 'Common';
  if (id === editLayerId) return; // 层未变化则忽略
  editLayerId = id; // 更新当前编辑的层 id
  selectedButton = 'A'; // 重置选中按键
  editKind = 'none'; // 重置动作类型
  editLongKind = null; // 重置长按动作类型
  prevEdit = null; // 强制重新渲染
  prevSelectKey = null; // 强制重建下拉框选项
  syncSelectedKind(); // 同步 A 键的映射类型
});

// ---------------------------------------------------------------------
// 轮询
// ---------------------------------------------------------------------
let ticking = false; // 轮询重入锁，防止上一次 invoke 未返回时又发起一次
async function tick() {
  if (ticking) return; // 上一次轮询未结束则跳过
  ticking = true; // 标记轮询进行中
  try {
    const info = await invoke('get_layer_edit_snapshot', { layerId: editLayerId }); // 获取当前层编辑快照（按键网格/层名等）
    const map = await invoke('get_mapping', { layerId: editLayerId, button: selectedButton }); // 获取当前选中按键的映射
    const key = JSON.stringify(info) + '|' + JSON.stringify(map); // 组合成对比串
    if (key !== prevEdit) { // 有变化才渲染
      prevEdit = key; // 记录本次内容
      renderEdit(info, map); // 渲染编辑界面
    }
  } catch (e) {
    console.error('edit tick:', e); // 出错打印日志（不中断定时器）
  }
  ticking = false; // 轮询结束，解除锁
}
setInterval(tick, 50); // 每 50ms 轮询一次

// ---------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------
function renderEdit(info, map) {
  currentKeyCode = map.key_code || 0; // 记录当前键码，供切换动作类型时沿用
  currentMouse = map.mouse_button || 'LEFT'; // 记录当前鼠标键
  currentTargets = info.switch_targets || []; // 记录可切换的目标层
  const btnDisplay = (info.buttons.find((b) => b.name === selectedButton) || {}).display || selectedButton; // 当前选中按键的显示名
  const selBtn = info.buttons.find((b) => b.name === selectedButton) || {}; // 当前选中按键的网格数据（含回落开关）
  $('edit-title').textContent = '编辑层: ' + info.layer_name; // 标题显示层名
  $('edit-current').textContent = '当前: ' + btnDisplay + ' (' + map.desc + ')'; // 显示当前按键与其映射描述
  // 公共层恒为激活层，不存在"激活按钮"：隐藏该控件（写入公共层的切层映射是无效动作，
  // 还会把公共层上该按键原有的映射覆盖掉，故后端也做了同样的拦截）
  const isCommon = editLayerId === 'Common'; // 是否正在编辑公共层
  $('edit-layer-select-label').style.display = isCommon ? 'none' : ''; // 标签显隐
  $('edit-layer-select').style.display = isCommon ? 'none' : ''; // 下拉框显隐

  // 激活按钮下拉框：仅当"按键集合 / 选中的激活按钮"变化时才重建 DOM。
  // 重建 innerHTML 会重置（并关闭）正在展开的下拉框，而手柄按键按下/松开会不断触发本函数重渲染，
  // 表现为"选完没反应"，故先用指纹比对跳过无变化的重建。
  const selectKey = info.buttons.map((b) => b.name).join(',') + '|' + (info.trigger_button || '');
  if (selectKey !== prevSelectKey) { // 内容有变化才重建
    prevSelectKey = selectKey; // 记录本次指纹
    const sel = $('edit-layer-select'); // 激活按钮下拉框
    // 未设置激活按钮时补一个占位项（value 为空串，提交时由 layerActiveButton 忽略）
    const placeholder = info.trigger_button ? '' : '<option class="disabled" value="">未设置激活按钮</option>';
    sel.innerHTML = placeholder + info.buttons.map((b) => // 遍历所有手柄按键生成选项
      '<option value="' + b.name + '"' + (b.name === info.trigger_button ? 'selected' : '') + '>' + esc(b.display) + '</option>'
    ).join('');
    sel.value = info.trigger_button || ''; // 同步选中项（无激活按钮时回到占位项）
  }

  // 手柄按钮网格：每个格子显示「按键名 + 点击映射 + 长按映射」，
  // 点击用青色、长按用橙色分别标注，未映射置灰；长文本自动换行，不省略
  $('edit-grid').innerHTML = info.buttons.map((b) => { // 遍历所有手柄按键生成网格按钮
    // 映射行：未映射显示灰色"未映射"；有长按动作时单独一行标注，与点击区分
    // 打开「只切换层」时在对应行追加标记，便于一眼区分
    const fbMarks = []; // 回落阻断标记
    if (!isCommon) { // 公共层不显示回落信息
      if (b.fallback_click === false) fbMarks.push('短按不回落');
      if (b.fallback_long === false) fbMarks.push('长按不回落');
    }
    let lines = b.desc
      ? '<span class="pad-line click">短按: ' + esc(b.desc) + (b.click_layer_only ? '（只切层）' : '') + '</span>' // 短按/主动作
      : '<span class="pad-line none">未映射' + (fbMarks.length ? '（' + fbMarks.join('/') + '）' : '') + '</span>'; // 无映射（标注回落阻断）
    if (b.long_desc) { // 配置了长按动作
      lines += '<span class="pad-line long">长按: ' + esc(b.long_desc) + (b.long_layer_only ? '（只切层）' : '') + '</span>'; // 长按动作单独一行
    }
    return '<div class="pad-btn' + // 按键按钮基础样式
      (b.name === selectedButton ? ' sel' : '') + // 选中的按键加 sel 高亮
      (b.pressed && b.name !== selectedButton ? ' pressed' : '') + '" ' + // 物理按下的其他按键加 pressed 样式
      'onclick="App.selectButton(' + q(b.name) + ')">' + // 点击切换选中按键（单引号实参）
      '<span class="pad-name">' + esc(b.display) + '</span>' + // 按键名
      lines + // 点击/长按映射行
      '</div>'; // 格子结束
  }).join('');

  // 动作类型 chips（data-tip 提供悬浮说明）
  $('edit-kinds').innerHTML = KINDS.map(([k, label, tip]) => // 遍历动作类型生成 chip
    '<div class="chip' + (k === editKind ? ' active' : '') + '" ' + // 当前类型加 active 高亮
    'data-tip="' + esc(tip) + '" ' + // 悬停显示动作说明
    'onclick="App.setKind(' + q(k) + ')">' + label + '</div>' // 点击切换动作类型
  ).join('');

  // 目标区
  $('edit-target').innerHTML = targetHTML(info, editKind, map); // 按动作类型渲染目标选择区

  // 子命令（键盘/滚轮/切层+按键动作提供组合键；其余动作类型不提供）
  const showSubs = editKind === 'keyboard' || editKind === 'wheelup' || editKind === 'wheeldown' || editKind === 'statemacro' || editKind === 'switchlayerandkey'; // 是否显示子命令区（键盘/滚轮/状态宏/切层+按键支持组合键）
  $('edit-subs').style.display = showSubs ? '' : 'none'; // 隐藏/显示子命令 chips 容器
  $('edit-subs-label').style.display = showSubs ? '' : 'none'; // 隐藏/显示子命令标题
  if (showSubs) { // 仅键盘动作渲染子命令
    const subSet = new Set(map.subs); // 已勾选的子命令集合（用于判断 active）
    $('edit-subs').innerHTML = SUB_COMMAND_KEYS.map(([code, label]) => // 遍历特殊功能按键生成子命令 chip
      '<div class="chip sub' + (subSet.has(label) ? ' active' : '') + '" ' + // 已勾选的子命令加 active
      'onclick="App.toggleSub(' + code + ')">' + label + '</div>' // 点击切换子命令（数字实参无需引号）
    ).join('');
    $('edit-subs-label').textContent = // 子命令标题，显示当前已选数量
      '短按子命令（最多3个，当前: ' + (map.subs.length ? map.subs.join(' + ') : '无子命令') + '）';
  }
  // 「只切换层」开关：点击开关常显（公共层无切层修饰键，不显示）；长按开关仅在配置了长按动作时显示
  $('edit-click-only-row').style.display = isCommon ? 'none' : 'flex'; // 公共层隐藏点击开关
  $('edit-click-only').checked = map.click_layer_only === true; // 点击开关（缺省关闭）
  // 回落开关：整块仅非公共层显示；短按/长按分别控制，缺省都回落
  $('edit-fallback-section').style.display = isCommon ? 'none' : '';
  $('edit-fallback-click').checked = selBtn.fallback_click !== false;
  $('edit-fallback-long').checked = selBtn.fallback_long !== false;
  $('edit-fallback-hint').textContent = map.placeholder
    ? '当前按键只配置了长按动作：短按不会注入任何键，也不会回落到公共层。'
    : map.has_mapping
    ? '当前按键在本层已有映射，回落开关只在清除本层映射后生效。'
    : '当前按键在本层未映射：关闭后对应短按/长按不会再使用公共层映射。';
  $('edit-long-only-row').style.display = map.long_press ? 'flex' : 'none'; // 长按未配置时隐藏
  $('edit-long-only').checked = map.long_press_layer_only === true; // 长按开关（缺省关闭）

  renderStateConditions(map); // 渲染短按状态条件配置区
  renderLongStateConditions(map); // 渲染长按状态条件配置区
  renderTrigger(map); // 渲染触发方式配置区
  renderLongPress(info, map); // 渲染长按动作配置区（需求2）
  renderComboSwitch(info); // 渲染双键组合激活配置区
}

// renderComboSwitch：渲染「双键组合激活」行（同时按下两个手柄键切到本层，可选同时按组合键）
let prevComboKey = null; // 上一次下拉框内容指纹，避免轮询刷新重置展开中的下拉框
function renderComboSwitch(info) {
  const isCommon = editLayerId === 'Common'; // 公共层恒激活，无需组合激活
  $('combo-layer-row').style.display = isCommon ? 'none' : 'flex';
  if (isCommon) { prevComboKey = null; return; } // 清空指纹，切回操作层时强制重建
  const cs = info.combo_switch || null; // 已配置的组合（null = 未配置）
  const fp = (info.buttons || []).map((b) => b.name).join(',') + '|' +
    (cs ? cs.button_a + ',' + cs.button_b + ',' + cs.key_code : '');
  if (fp === prevComboKey) return; // 内容未变化则保留用户当前选择
  prevComboKey = fp;
  const opts = (cur) => '<option value="">未设置</option>' + (info.buttons || []).map((b) =>
    '<option value="' + b.name + '"' + (b.name === cur ? ' selected' : '') + '>' + esc(b.display) + '</option>'
  ).join('');
  $('combo-btn-a').innerHTML = opts(cs ? cs.button_a : ''); // 组合键 1
  $('combo-btn-b').innerHTML = opts(cs ? cs.button_b : ''); // 组合键 2
  const curKey = cs ? String(cs.key_code || 0) : '0'; // 当前按键（0 = 只切层）
  $('combo-key-select').innerHTML = '<option value="0"' + (curKey === '0' ? ' selected' : '') + '>不按键（只切层）</option>' +
    COMMON_KEYS.map(([code, label]) =>
      '<option value="' + code + '"' + (String(code) === curKey ? ' selected' : '') + '>' + label + '</option>'
    ).join('');
}

// renderStateConditions：渲染短按「生效状态条件」区
function renderStateConditions(map) {
  currentConds = (map.state_conditions || []).map((c) => ({ stateId: c.stateId, expected: c.expected })); // 复制到前端状态，供点击时增量修改
  currentLogic = map.state_logic || 'or'; // or / and
  renderConditionBlock('edit-states', 'edit-states-label', 'edit-state-logic', currentConds, currentLogic, false);
}

// renderLongStateConditions：渲染长按「生效状态条件」区
function renderLongStateConditions(map) {
  currentLongConds = (map.long_state_conditions || []).map((c) => ({ stateId: c.stateId, expected: c.expected }));
  currentLongLogic = map.long_state_logic || 'or';
  renderConditionBlock('edit-long-states', 'edit-long-states-label', 'edit-long-state-logic', currentLongConds, currentLongLogic, true);
}

// renderConditionBlock：短按/长按共用的状态 chips 渲染
function renderConditionBlock(chipsId, labelId, logicId, conds, logic, isLong) {
  const byId = {}; // stateId -> expected 便于快速查找
  conds.forEach((c) => { byId[c.stateId] = c.expected; }); // 建立索引
  const cycleFn = isLong ? 'cycleLongState' : 'cycleState'; // 点击处理函数名
  const logicFn = isLong ? 'setLongLogic' : 'setLogic'; // 逻辑切换处理函数名
  $(chipsId).innerHTML = STATE_OPTIONS.map(([id, label]) => { // 遍历 10 个状态生成 chip
    let cls = 'chip'; // 基础样式
    let suffix = ''; // 后缀提示
    if (byId[id] === true) { cls += ' active'; suffix = ' = 真'; } // 期望为真
    else if (byId[id] === false) { cls += ' off'; suffix = ' = 假'; } // 期望为假
    return '<div class="' + cls + '" onclick="App.' + cycleFn + '(' + q(id) + ')">' + label + suffix + '</div>'; // 点击循环切换
  }).join('');
  $(logicId).innerHTML = [['or', '逻辑或（任一满足）'], ['and', '逻辑与（全部满足）']].map(([k, label]) => // 组合方式 chip
    '<div class="chip' + (k === logic ? ' active' : '') + '" onclick="App.' + logicFn + '(' + q(k) + ')">' + label + '</div>'
  ).join('');
  $(logicId).style.display = conds.length > 1 ? '' : 'none'; // 只有多条条件时才需要选择组合方式
  $(labelId).textContent = (isLong ? '长按' : '短按') + '生效状态条件' + (conds.length
    ? '（当前 ' + conds.length + ' 条）'
    : '（不选则始终生效）');
}

// cycleCondition：状态 chip 的三态循环（未选 -> 为真 -> 为假 -> 未选）并提交后端
function cycleCondition(conds, logic, stateId, longPress) {
  const idx = conds.findIndex((c) => c.stateId === stateId); // 查找该状态是否已配置
  if (idx < 0) conds.push({ stateId: stateId, expected: true }); // 未选 -> 为真
  else if (conds[idx].expected === true) conds[idx].expected = false; // 为真 -> 为假
  else conds.splice(idx, 1); // 为假 -> 未选
  invoke('set_state_conditions', { layerId: editLayerId, button: selectedButton, conditions: conds, logic: logic, longPress: longPress }); // 提交到后端
  prevEdit = null; // 强制下一轮重新渲染
}

// renderTrigger：渲染「触发方式」配置区（仅对未设置长按动作的键盘/鼠标点击生效）
function renderTrigger(map) {
  currentTriggerMode = map.trigger_mode || 'up'; // 同步触发方式
  const lp = !!map.long_press; // 是否配置了长按动作（配置后触发方式不生效）
  $('edit-trigger-kinds').innerHTML = TRIGGER_MODES.map(([k, label, tip]) =>
    '<div class="chip' + (k === currentTriggerMode ? ' active' : '') + '" ' + // 当前方式高亮
    'data-tip="' + esc(tip) + '" ' + // 悬停说明
    'onclick="App.setTriggerMode(' + q(k) + ')">' + label + '</div>' // 点击切换触发方式
  ).join('');
  const cur = TRIGGER_MODES.find(([k]) => k === currentTriggerMode) || TRIGGER_MODES[0]; // 当前方式说明
  $('edit-trigger-tip').textContent = lp
    ? '已配置长按动作：触发方式不生效，短按为松开点按、长按为阈值触发。'
    : cur[2];
}

// renderLongPress：渲染「长按动作」配置区（按键没有短按动作时也可直接配置长按）
function renderLongPress(info, map) {
  const lp = map.long_press || null; // 已配置的长按动作（ActionView）或 null
  const showLongState = !!lp; // 长按状态条件仅在已配置长按动作时显示
  $('edit-long-section').style.display = ''; // 长按区始终显示：新层未映射的按键也能直接配置长按
  $('edit-long-states-label').style.display = showLongState ? '' : 'none';
  $('edit-long-states').style.display = showLongState ? '' : 'none';
  if (!showLongState) $('edit-long-state-logic').style.display = 'none';
  $('edit-long-subs-label').style.display = 'none'; // 先隐藏，下面按条件显示
  $('edit-long-subs').style.display = 'none';
  $('edit-long-ms-row').style.display = (lp || currentTriggerMode === 'hold' || currentTriggerMode === 'threshold') ? '' : 'none'; // 阈值行：配置长按动作，或触发方式为长按类时显示
  $('edit-long-clear').style.display = lp ? '' : 'none'; // 取消长按按钮仅在已配置长按时显示

  // 长按动作类型 chips（data-tip 提供悬浮说明）
  $('edit-long-kinds').innerHTML = LONG_PRESS_KINDS.map(([k, label, tip]) => // 遍历可选类型
    '<div class="chip' + ((k === 'none' ? !editLongKind : k === editLongKind) ? ' active' : '') + '" ' + // 未配置时「未设置」高亮
    'data-tip="' + esc(tip) + '" ' + // 悬停显示动作说明
    'onclick="App.setLongKind(' + q(k) + ')">' + label + '</div>' // 点击切换长按类型
  ).join('');

  // 长按目标区：未选类型时给出提示
  $('edit-long-target').innerHTML = editLongKind
    ? targetHTML(info, editLongKind, lp || {}, true) // 复用目标选择区，长按样式
    : '<div class="faint">选择长按动作类型后配置目标；未选择则无长按</div>';

  // 长按子命令（键盘/滚轮/切层+按键且已配置长按时显示）
  const showLongSubs = lp && (editLongKind === 'keyboard' || editLongKind === 'wheelup' || editLongKind === 'wheeldown' || editLongKind === 'switchlayerandkey');
  $('edit-long-subs-label').style.display = showLongSubs ? '' : 'none';
  $('edit-long-subs').style.display = showLongSubs ? '' : 'none';
  if (showLongSubs) {
    const longSubSet = new Set(lp.subs); // 已勾选的长按子命令
    $('edit-long-subs').innerHTML = SUB_COMMAND_KEYS.map(([code, label]) =>
      '<div class="chip sub' + (longSubSet.has(label) ? ' active' : '') + '" ' +
      'onclick="App.toggleLongSub(' + code + ')">' + label + '</div>'
    ).join('');
    $('edit-long-subs-label').textContent =
      '长按子命令（最多3个，当前: ' + (lp.subs.length ? lp.subs.join(' + ') : '无子命令') + '）';
  }

  currentLongPressMs = map.long_press_ms || 200; // 记录当前阈值，供加减按钮计算
  currentLongKeyCode = (lp && lp.key_code) || 0; // 记录长按动作键码（切换长按类型时沿用）
  currentLongMouse = (lp && lp.mouse_button) || 'LEFT'; // 记录长按鼠标键（切换长按类型时沿用）
  $('edit-long-ms').textContent = currentLongPressMs + 'ms'; // 显示长按阈值
}

// targetHTML：根据动作类型返回目标选择区 HTML
// kind：动作类型；act：动作视图（含 key_code / mouse_button / layer_name）；isLong：是否为长按动作
function targetHTML(info, kind, act, isLong) {
  const a = act || {}; // 防御：未配置时视为空对象
  const preset = isLong ? 'Long' : ''; // 长按使用独立的处理器前缀（setLongKey / setLongMouse / setLongLayer）
  if (kind === 'none') { // 未设置：无主动作可配置
    return '<div class="faint">未设置：当前按键无映射，选择其他类型后即可配置</div>';
  }
  if (kind === 'keyboard') { // 键盘动作 → 显示按键选择
    return '<div class="dim">选择按键</div><div class="chips-row">' +
      COMMON_KEYS.map(([code, label]) => // 遍历按键生成 chip
        '<div class="chip ' + (code === a.key_code ? ' active' : '') + '" ' + // 当前按键加 active 高亮
        'onclick="App.set' + preset + 'Key(' + code + ')">' + label + '</div>' // 点击设置键盘映射（数字实参）
      ).join('') + '</div>';
  }
  if (kind === 'statemacro') { // 状态宏 → 选择要发送的按键（按住期间解锁右键锁存并居中光标）
    return '<div class="dim">选择要发送的按键（触发时先解锁右键锁存并居中光标）</div><div class="chips-row">' +
      COMMON_KEYS.map(([code, label]) => // 遍历按键生成 chip
        '<div class="chip ' + (code === a.key_code ? ' active' : '') + '" ' + // 当前按键加 active 高亮
        'onclick="App.setMacroKey(' + code + ')">' + label + '</div>' // 点击设置状态宏主键
      ).join('') + '</div>';
  }
  if (kind === 'mouse' || kind === 'mousetoggle') { // 鼠标动作 → 显示鼠标键选择
    return '<div class="dim">选择鼠标键</div><div class="chips-row">' +
      MOUSE_BUTTONS.map(([name, label]) => // 遍历鼠标键生成 chip
        '<div class="chip' + (name.toLowerCase() === (a.mouse_button || '').toLowerCase() ? ' active' : '') + '" ' + // 当前鼠标键加 active 高亮
        'onclick="App.set' + preset + 'Mouse(' + q(name) + ')">' + label + '</div>' // 点击设置鼠标映射（单引号实参）
      ).join('') + '</div>';
  }
  if (kind === 'switchlayer') { // 切层动作 → 显示目标层选择
    return '<div class="dim">选择目标层</div><div class="chips-row">' +
      info.switch_targets.map((t) => // 遍历可切换的目标层生成 chip
        '<div class="chip' + (t.name.toLowerCase() === (a.layer_name || '').toLowerCase() ? ' active' : '') + '" ' + // 当前目标层加 active 高亮
        'onclick="App.set' + preset + 'Layer(' + q(t.name) + ')">' + esc(t.display) + '</div>' // 点击设置切层映射
      ).join('') + '</div>';
  }
  if (kind === 'switchlayerandkey') { // 切层+按键 → 先选目标层，再选按住时要按下的键
    if (!info.switch_targets.length) { // 没有可切换的操作层时无法配置
      return '<div class="faint">请先创建操作层，再配置「切层+按键」</div>';
    }
    const curLayer = a.layer_name || info.switch_targets[0].name; // 未选层时默认第一个目标层
    const curKey = a.key_code || 0; // 未选按键时为 0（只切层不按键）
    return '<div class="dim">选择目标层</div><div class="chips-row">' +
      info.switch_targets.map((t) => // 遍历可切换的目标层生成 chip
        '<div class="chip' + (t.name.toLowerCase() === curLayer.toLowerCase() ? ' active' : '') + '" ' + // 当前目标层加 active 高亮
        'onclick="App.set' + preset + 'Combo(' + q(t.name) + ',' + curKey + ')">' + esc(t.display) + '</div>' // 短按/长按分别提交
      ).join('') + '</div>' +
      '<div class="dim">选择按键（按住时切层并按下，松开时一并释放）</div><div class="chips-row">' +
      COMMON_KEYS.map(([code, label]) => // 遍历按键生成 chip
        '<div class="chip ' + (code === curKey ? 'active' : '') + '" ' + // 当前按键加 active 高亮
        'onclick="App.set' + preset + 'Combo(' + q(curLayer) + ',' + code + ')">' + label + '</div>' // 保留已选目标层
      ).join('') + '</div>';
  }
  if (kind === 'turnaround') { // 快速转身 → 选择方向与幅度（按下即执行一次）
    const px = (a.key_code && a.key_code !== 0) ? a.key_code : 800; // 缺省 800px（约 180°）
    const right = px > 0; // 正数向右，负数向左
    const mag = Math.abs(px); // 当前幅度（像素）
    const DEGS = [[400, '90°'], [800, '180°'], [1200, '270°'], [1600, '360°']]; // 幅度档位
    return '<div class="dim">方向（按下执行一次，无需按住）</div><div class="chips-row">' +
      '<div class="chip' + (right ? ' active' : '') + '" onclick="App.set' + preset + 'Turn(' + mag + ')">向右</div>' +
      '<div class="chip' + (!right ? ' active' : '') + '" onclick="App.set' + preset + 'Turn(' + (-mag) + ')">向左</div>' +
      '</div><div class="dim">幅度（约）</div><div class="chips-row">' +
      DEGS.map(([v, label]) => // 遍历幅度档位生成 chip
        '<div class="chip' + (v === mag ? ' active' : '') + '" onclick="App.set' + preset + 'Turn(' + (right ? v : -v) + ')">' + label + '</div>'
      ).join('') + '</div>';
  }
  return '<div class="faint">该动作无需额外目标，点击上方类型即生效</div>'; // 无需目标的动作提示
}

// ---------------------------------------------------------------------
// 动作
// ---------------------------------------------------------------------
// App：编辑窗口动作集合，供内联 onclick 调用
const App = {
  selectButton(name) { // 切换选中手柄按键
    selectedButton = name; // 更新选中按键
    invoke('get_mapping', { layerId: editLayerId, button: name }).then((map) => { // 查询新按键的映射
      editKind = map.has_mapping && !map.placeholder ? map.kind : 'none'; // 空动作占位（仅长按）按未设置显示
      editLongKind = map.long_press ? map.long_press.kind : null; // 同步长按动作类型
      prevEdit = null; // 强制下一轮重新渲染
    });
  },
  setKind(k) { // 切换动作类型
    editKind = k; // 更新动作类型
    if (k === 'none') { // 未设置：清除该按键的映射（含长按与子命令）
      invoke('clear_mapping', { layerId: editLayerId, button: selectedButton });
    } else if (NO_TARGET_KINDS.includes(k)) { // 若该类型无需额外目标则直接生效
      invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: null, mouseButton: null, layerName: null }); // 直接写入映射
    } else if (k === 'keyboard' || k === 'statemacro') { // 键盘/状态宏：需要选键，先沿用已有键码（无则空格）落库
      // 不立即落库的话，切到别的按键再切回来会重新读回旧类型，表现为「改了类型却没保存」
      invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: currentKeyCode || 62, mouseButton: null, layerName: null });
    } else if (k === 'mouse' || k === 'mousetoggle') { // 鼠标类：先沿用已有鼠标键（无则左键）落库
      invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: null, mouseButton: currentMouse || 'LEFT', layerName: null });
    } else if (k === 'switchlayer' || k === 'switchlayerandkey') { // 切层类：先落到第一个目标层（没有目标层则无法落库）
      const t = currentTargets[0]; // 取第一个可切换的目标层
      if (t) { // 有目标层才写入
        invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: k === 'switchlayerandkey' ? currentKeyCode : null, mouseButton: null, layerName: t.name });
      }
    } else if (k === 'turnaround') { // 快速转身：先落默认幅度（向右 180°），再点方向调整
      invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: 800, mouseButton: null, layerName: null });
    }
    prevEdit = null; // 强制下一轮重新渲染
  },
  setKey(code) { // 设置键盘映射
    invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: 'keyboard', keyCode: code, mouseButton: null, layerName: null }); // 写入键盘键码映射
  },
  setMouse(name) { // 设置鼠标按键映射
    invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: editKind, mouseButton: name, keyCode: null, layerName: null }); // 写入鼠标键映射
  },
  setLayer(name) { // 设置切层映射
    invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: 'switchlayer', layerName: name, keyCode: null, mouseButton: null }); // 写入目标层映射
  },
  setCombo(layer, code) { // 设置切层+按键：同时写入目标层与要按下的主键
    invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: 'switchlayerandkey', layerName: layer || null, keyCode: code || null, mouseButton: null });
    prevEdit = null; // 强制重新渲染
  },
  setMacroKey(code) { // 设置状态宏要发送的主键
    invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: 'statemacro', keyCode: code, mouseButton: null, layerName: null }); // 写入状态宏映射
  },
  setTurn(px) { // 设置快速转身：px 正=向右，负=向左，绝对值=像素幅度
    invoke('set_mapping', { layerId: editLayerId, button: selectedButton, kind: 'turnaround', keyCode: px, mouseButton: null, layerName: null });
    prevEdit = null; // 强制重新渲染
  },
  setLongTurn(px) { // 设置长按快速转身
    invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: 'turnaround', keyCode: px, mouseButton: null, layerName: null });
    prevEdit = null; // 强制重新渲染
  },
  cycleState(stateId) { cycleCondition(currentConds, currentLogic, stateId, false); }, // 短按状态：未选 -> 为真 -> 为假 -> 未选
  cycleLongState(stateId) { cycleCondition(currentLongConds, currentLongLogic, stateId, true); }, // 长按状态：同一套循环
  setLogic(logic) { // 切换短按条件组合方式（逻辑或 / 逻辑与）
    currentLogic = logic; // 更新前端状态
    invoke('set_state_conditions', { layerId: editLayerId, button: selectedButton, conditions: currentConds, logic: logic, longPress: false }); // 提交到后端
    prevEdit = null; // 强制重新渲染
  },
  setLongLogic(logic) { // 切换长按条件组合方式
    currentLongLogic = logic;
    invoke('set_state_conditions', { layerId: editLayerId, button: selectedButton, conditions: currentLongConds, logic: logic, longPress: true });
    prevEdit = null;
  },
  clearMapping() { // 清除当前按键映射
    editKind = 'none'; // 同步本地类型为未设置，避免界面仍停留在旧类型
    editLongKind = null; // 主动作被清除，长按动作一并消失
    invoke('clear_mapping', { layerId: editLayerId, button: selectedButton });
    prevEdit = null; // 强制重新渲染
  },
  toggleSub(code) { // 切换子命令（追加/移除）
    invoke('toggle_sub', { layerId: editLayerId, button: selectedButton, keyCode: code });
  },
  setLayerOnly() { // 切换「只切换层」开关（点击/长按分别保存）
    invoke('set_layer_only', {
      layerId: editLayerId,
      button: selectedButton,
      click: $('edit-click-only').checked, // 点击开关状态
      longPress: $('edit-long-only').checked, // 长按开关状态
    });
  },
  setFallback() { // 切换「短按/长按未映射时回落公共层」开关
    invoke('set_layer_fallback', {
      layerId: editLayerId,
      button: selectedButton,
      click: $('edit-fallback-click').checked,
      longPress: $('edit-fallback-long').checked,
    });
  },
  // ---- 长按动作（需求2） ----
  setTriggerMode(mode) { // 切换触发方式
    currentTriggerMode = mode; // 更新前端状态
    invoke('set_trigger_mode', { layerId: editLayerId, button: selectedButton, mode: mode }); // 提交到后端
    prevEdit = null; // 强制重新渲染
  },
  setLongKind(k) { // 切换长按动作类型
    if (k === 'none') { // 未设置：取消长按动作
      editLongKind = null; // 清空本地长按类型
      invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: null, keyCode: null, mouseButton: null, layerName: null });
      prevEdit = null; // 强制重新渲染
      return;
    }
    editLongKind = k; // 更新长按类型
    if (NO_TARGET_KINDS.includes(k)) { // 无需额外目标则直接写入
      invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: null, mouseButton: null, layerName: null });
    } else if (k === 'keyboard') { // 键盘：先沿用已有键码（无则空格）落库，避免切换按键后回退成旧类型
      invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: currentLongKeyCode || 62, mouseButton: null, layerName: null });
    } else if (k === 'mouse' || k === 'mousetoggle') { // 鼠标类：先沿用已有鼠标键（无则左键）落库
      invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: null, mouseButton: currentLongMouse || 'LEFT', layerName: null });
    } else if (k === 'switchlayer') { // 切层：先落到第一个目标层
      const t = currentTargets[0]; // 取第一个可切换的目标层
      if (t) { // 有目标层才写入
        invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: null, mouseButton: null, layerName: t.name });
      }
    } else if (k === 'switchlayerandkey') { // 切层+按键：先落到第一个目标层（键可后选）
      const t = currentTargets[0];
      if (t) {
        invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: currentLongKeyCode || null, mouseButton: null, layerName: t.name });
      }
    } else if (k === 'turnaround') { // 快速转身：先落默认幅度（向右 180°）
      invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: k, keyCode: 800, mouseButton: null, layerName: null });
    }
    prevEdit = null; // 强制重新渲染
  },
  setLongKey(code) { // 设置长按键盘动作
    invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: 'keyboard', keyCode: code, mouseButton: null, layerName: null });
  },
  setLongMouse(name) { // 设置长按鼠标动作
    invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: editLongKind, mouseButton: name, keyCode: null, layerName: null });
  },
  setLongLayer(name) { // 设置长按切层动作
    invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: 'switchlayer', layerName: name, keyCode: null, mouseButton: null });
  },
  setLongCombo(layer, code) { // 设置长按「切层+按键」：长按超阈值后切层并按下该键
    invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: 'switchlayerandkey', layerName: layer || null, keyCode: code || null, mouseButton: null });
    prevEdit = null; // 强制重新渲染
  },
  toggleLongSub(code) { // 切换长按子命令
    invoke('toggle_long_press_sub', { layerId: editLayerId, button: selectedButton, keyCode: code });
  },
  adjustLongMs(delta) { // 调整长按阈值（步长 50ms，限幅 100~5000）
    const next = Math.min(5000, Math.max(100, currentLongPressMs + delta)); // 计算新阈值
    currentLongPressMs = next; // 记录到前端状态
    $('edit-long-ms').textContent = next + 'ms'; // 立即更新显示
    invoke('set_long_press_ms', { layerId: editLayerId, button: selectedButton, ms: next }); // 通知后端
  },
  clearLongPress() { // 取消长按动作
    editLongKind = null; // 清空前端类型
    invoke('set_long_press', { layerId: editLayerId, button: selectedButton, kind: null, keyCode: null, mouseButton: null, layerName: null });
    prevEdit = null; // 强制重新渲染
  },
  close() { getCurrentWindow().close(); }, // 关闭本窗口
  renameLayer() {
    renameLayerMode = true; // 标记为重命名模式
    renameLayerId = editLayerId; // 记录要重命名的操作层
    renderRenameLayerRow(); // 显示输入行
    $('rename-layer-input').focus(); // 聚焦输入框
  },
  renameLayerOk() {
    invoke('rename_layer', {layerId: renameLayerId, layerName: $('rename-layer-input').value})
    this.renameLayerCancel();
  },
  renameLayerCancel() {
    renameLayerMode = false; // 取消重命名模式
    renameLayerValue = ''; // 清空输入值
    renderRenameLayerRow();
  },
  layerActiveButton(layerId, keyName) {
    if (!keyName) return; // 占位项（"未设置激活按钮"）的 value 为空串，不提交
    // 【坑】Tauri 2 的 #[tauri::command] 默认把 Rust 参数名转成 camelCase 再匹配
    // （tauri-macros 的 argument_case 默认 ArgumentCase::Camel），
    // 因此后端 layer_id / button_name 必须写成 layerId / buttonName；
    // 传 layer_id / button_name 会以「invalid args ... missing required key」失败，
    // 且 invoke 返回的 Promise 被拒绝，不加 catch 时表现为"点了没反应"。
    invoke('change_layer_trigger_button', { layerId: layerId, buttonName: keyName })
      .catch((e) => console.error('change_layer_trigger_button:', e)); // 打印失败原因，避免再次静默无反应
  },
  applyComboSwitch() { // 应用双键组合激活配置
    const a = $('combo-btn-a').value; // 组合键 1
    const b = $('combo-btn-b').value; // 组合键 2
    if (!a || !b) { // 两个键都要选
      flashTip('请先选择两个手柄按键'); // 提示用户
      return;
    }
    if (a === b) { // 同一个键无法组成组合
      flashTip('两个按键不能相同');
      return;
    }
    const code = parseInt($('combo-key-select').value || '0', 10) || 0; // 0 = 只切层
    invoke('set_combo_switch', { layerId: editLayerId, buttonA: a, buttonB: b, keyCode: code });
    prevComboKey = null; // 强制下一轮重建下拉框
    prevEdit = null;
  },
  clearComboSwitch() { // 清除双键组合激活配置
    invoke('set_combo_switch', { layerId: editLayerId, buttonA: null, buttonB: null, keyCode: null });
    prevComboKey = null; // 强制下一轮重建下拉框
    prevEdit = null;
  },
};

// renderRenameLayerRow：根据 renameLayerMode 决定重命名输入行的显示与内容
function renderRenameLayerRow() {
  const rr = $('rename-layer-row'); // 输入行容器
  if (renameLayerMode) { // 处于重命名模式时显示
    rr.style.display = 'flex'; // 显示输入行
    $('rename-layer-hint').textContent = '重命名操作层'; // 提示文字
    const inp = $('rename-layer-input'); // 输入框
    if (document.activeElement !== inp) inp.value = renameLayerValue; // 输入框未被聚焦时才回填，避免覆盖正在输入的内容
  } else {
    rr.classList.add('hide');
    setTimeout(() => {
      rr.style.display = 'none'; // 非编辑模式隐藏输入行
      rr.classList.remove('hide');
    }, 220);
  }
}

// ---------------------------------------------------------------------
// 静态按钮绑定 + 点击波纹
// ---------------------------------------------------------------------
$('edit-rename-layer').addEventListener('click', () => App.renameLayer()); // 重命名层按钮，点击后显示重命名输入行
$('rename-layer-ok').addEventListener('click', () => App.renameLayerOk()); // 确认重命名按钮，点击后提交重命名请求
$('rename-layer-cancel').addEventListener('click', () => App.renameLayerCancel()); // 取消重命名按钮，点击后隐藏输入行
$('edit-close').addEventListener('click', () => App.close()); // 关闭按钮
$('edit-clear').addEventListener('click', () => App.clearMapping()); // 清除映射按钮
$('edit-long-clear').addEventListener('click', () => App.clearLongPress()); // 取消长按动作按钮
$('edit-layer-select').addEventListener('change', (e) => App.layerActiveButton(editLayerId, e.target.value));
$('combo-apply').addEventListener('click', () => App.applyComboSwitch()); // 应用双键组合激活
$('combo-clear').addEventListener('click', () => App.clearComboSwitch()); // 清除双键组合激活

document.addEventListener('pointerdown', (e) => { // 监听指针按下（事件委托，适用于动态生成的元素）
  const el = e.target.closest('.btn, .chip, .pad-btn, .mini'); // 命中可点击元素
  if (!el) return; // 未命中则忽略
  const rect = el.getBoundingClientRect(); // 获取元素位置与尺寸
  const d = Math.max(rect.width, rect.height); // 波纹直径取宽高较大值
  const span = document.createElement('span'); // 创建波纹元素
  span.className = 'ripple'; // 应用波纹样式
  span.style.width = d + 'px'; // 波纹宽度
  span.style.height = d + 'px'; // 波纹高度
  span.style.left = (e.clientX - rect.left - d / 2) + 'px'; // 波纹水平位置（以点击点为圆心）
  span.style.top = (e.clientY - rect.top - d / 2) + 'px'; // 波纹垂直位置
  el.appendChild(span); // 挂入波纹节点
  setTimeout(() => span.remove(), 600); // 动画结束后移除
});

// ---------------------------------------------------------------------
// 悬浮提示：悬停带 data-tip 的元素时显示自绘气泡（fixed 定位，不被滚动容器裁剪）
// ---------------------------------------------------------------------
const tipEl = $('edit-tip'); // 提示气泡容器
let tipTarget = null; // 当前正在显示提示的元素

function hideTip() { // 隐藏提示气泡
  if (tipEl.style.display !== 'none') tipEl.style.display = 'none';
  tipTarget = null;
}

// flashTip：在窗口顶部居中短暂显示一条提示（用于表单校验，风格与悬浮提示一致）
function flashTip(msg) {
  tipTarget = null; // 不绑定具体元素，避免被 mouseover 逻辑误清
  tipEl.textContent = msg;
  tipEl.style.display = 'block'; // 先显示才能测宽度
  const t = tipEl.getBoundingClientRect();
  tipEl.style.left = Math.max(8, (window.innerWidth - t.width) / 2) + 'px';
  tipEl.style.top = '16px';
  clearTimeout(flashTip._t);
  flashTip._t = setTimeout(() => { if (!tipTarget) hideTip(); }, 2000);
}

function showTip(el) { // 显示提示：优先在元素上方，空间不足时显示在下方
  tipTarget = el;
  tipEl.textContent = el.getAttribute('data-tip');
  tipEl.style.display = 'block'; // 先显示才能测量实际尺寸
  const r = el.getBoundingClientRect(); // 目标元素位置
  const t = tipEl.getBoundingClientRect(); // 气泡尺寸
  let left = r.left + r.width / 2 - t.width / 2; // 水平居中对齐
  left = Math.max(8, Math.min(left, window.innerWidth - t.width - 8)); // 收敛到视口内
  let top = r.top - t.height - 8; // 优先放在上方
  if (top < 8) top = r.bottom + 8; // 上方空间不足则放到下方
  tipEl.style.left = left + 'px';
  tipEl.style.top = top + 'px';
}

document.addEventListener('mouseover', (e) => { // 事件委托：进入带 data-tip 的元素时显示
  const el = e.target.closest && e.target.closest('[data-tip]');
  if (!el || el === tipTarget) return;
  showTip(el);
});
document.addEventListener('mouseout', (e) => { // 离开元素时隐藏
  const el = e.target.closest && e.target.closest('[data-tip]');
  if (el && el === tipTarget) hideTip();
});
window.addEventListener('blur', hideTip); // 窗口失焦时隐藏
document.addEventListener('scroll', hideTip, true); // 任意容器滚动时隐藏（避免气泡错位）

// ---------------------------------------------------------------------
// 窗口显示策略：
//   - 带 ?prewarm=1（应用启动时预热创建）：保持隐藏，用户点击后由 main.js 调用 show() 显示
//   - 不带 prewarm（用户点击后才新建）：首帧渲染完成后自动显示，避免打开瞬间白屏闪动
// ---------------------------------------------------------------------
// 启动即同步一次映射类型（预热窗口与新建窗口都适用），避免首帧显示"未设置"
syncSelectedKind();

if (!new URLSearchParams(location.search).has('prewarm')) { // 非预热窗口才自动显示
  (async () => {
    try {
      await tick(); // 立即先执行一轮渲染
    } catch (e) {
      console.error('首帧渲染失败:', e); // 渲染出错打印日志
    }
    getCurrentWindow().show(); // 内容就绪后再显示窗口，杜绝白屏
  })();
  // 兜底：若首帧渲染异常导致未显示，1.5 秒后强制显示，避免窗口"打不开"
  setTimeout(() => getCurrentWindow().show(), 1500);
}

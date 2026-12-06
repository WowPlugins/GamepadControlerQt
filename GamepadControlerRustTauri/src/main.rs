// =====================================================================
// main.rs —— 程序入口（Tauri）
//
// 装配顺序：
//   1. 构建共享状态（AppCore + LookRunner + XInputGamepadSource）
//   2. 从 exe 同目录加载配置文件（无则生成默认）
//   3. 启动 Tauri：主窗口（自动创建）+ 悬浮窗（setup 中创建，默认隐藏）
// 退出：RunEvent::Exit 统一钩子——停止映射释放注入 + 自动保存配置
//
// 数据流：XInputGamepadSource → AppCore(SteamInput→Mapper) → SendInput
//          └─ 前端(WebView) ── invoke 命令 ──> 后端(commands.rs)
// =====================================================================

// 【Rust 语法】内部属性（crate 级属性，以 #! 开头作用于整个 crate）：指定 Windows 子系统为 "windows"，编译为 GUI 程序，不弹出控制台窗口
#![windows_subsystem = "windows"]

// 【Rust 语法】mod 声明子模块：Rust 会在同目录自动查找对应文件（commands.rs / core 目录 / ui 目录）
mod commands; // 声明 Tauri IPC 命令模块（对应 commands.rs）
mod core; // 声明核心模块（映射引擎、配置管理、输入类型）
mod relay; // 声明服务器中转模块（内嵌 rust-relay client）
mod ui; // 声明 UI 模块（共享状态 AppShared 等）

// 【Rust 语法】use 导入：把外部 crate / 标准库的类型引入当前作用域，简化调用路径；花括号内为多个项
use std::sync::atomic::AtomicBool; // 原子布尔：跨线程安全地读写布尔标志
use std::sync::{Arc, Mutex}; // Arc（引用计数共享所有权）+ Mutex（互斥锁，提供多线程安全可变访问）
use tauri::Manager; // Tauri 的 Manager trait：提供 state() / get_webview_window() 等实例方法
use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS}; // Windows API：获取最近错误码 + "已存在"错误常量
use windows::Win32::System::Threading::CreateMutexW; // Windows API：创建命名互斥体，用于单实例检测
use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, MrmPlatformVersion_Windows10_0_0_0, SW_RESTORE, SetForegroundWindow, ShowWindow}; // Windows API：查找窗口、置顶聚焦、控制显隐

/// 已有实例运行时聚焦其主窗口（按主窗口标题查找并恢复/置顶）
// 【Rust 语法】fn 定义函数：无参数、无返回值；调用 Windows 原生 API（FFI）是不安全操作，必须放在 unsafe 块中
fn focus_existing_main_window() { // 已有实例时聚焦其主窗口
    unsafe { // 进入不安全块，允许调用原生 Windows API
        // 按窗口标题查找已有实例的主窗口（FindWindowW 返回 Result，失败即未找到）
        // 【Rust 语法】let-else 语句：模式匹配 Result，匹配 Ok(hwnd) 则绑定 hwnd，否则执行 else 分支
        let Ok(hwnd) = FindWindowW(None, windows::core::w!("Gamepad 键鼠映射")) else { // 按窗口标题查找主窗口
            return; // 未找到主窗口则不做聚焦
        }; // let-else 语句结束
        // 【Rust 语法】HWND 是包装结构体，.0 访问内部原始句柄；is_null() 判断句柄是否为空
        if !hwnd.0.is_null() { // 句柄非空（说明窗口存在）才继续处理
            ShowWindow(hwnd, SW_RESTORE); // 最小化则恢复显示
            let _ = SetForegroundWindow(hwnd); // 置顶聚焦
        } // if 结束
    } // unsafe 块结束
} // 函数结束

/// 全局共享状态：跨线程共享的核心 + 悬浮窗显隐标志 + 悬浮窗透明度
// 【Rust 语法】struct 结构体：pub 公开声明，含具名字段；该类型经 .manage() 注入 Tauri 状态，命令中可用 State<AppState> 获取
pub struct AppState { // 全局共享状态结构体
    pub shared: Arc<ui::shared::AppShared>, // 核心共享对象：Arc 使其可在多个线程间共享所有权
    pub overlay_visible: Arc<AtomicBool>, // 悬浮窗显隐标志：AtomicBool 原子布尔，无需锁即可跨线程读写
} // 结构体定义结束

// 【Rust 语法】fn main 程序入口：crate 根函数，程序从此处开始执行
fn main() { // 程序主入口
    // ---- 0. 单进程限制：命名互斥体检测是否已有实例在运行 ----
    // 【Rust 语法】let 变量绑定 + 块表达式：= 右侧是代码块，块的最后一行（handle）即为表达式的值
    let _single_instance = { // 变量名以下划线开头：避免"未使用变量"警告，仅用于持有互斥体句柄
        // 创建命名互斥体；若已存在（ERROR_ALREADY_EXISTS）说明已有实例在运行。
        // 名称位于 Global 命名空间，多个进程共享（w! 宏只能接收字符串字面量）
        let handle = unsafe { // 在 unsafe 块内调用创建互斥体的 API
            CreateMutexW(None, true, windows::core::w!("Global\\GamepadControlerTauriSingleInstance")) // 创建命名互斥体并请求初始所有权
        }; // unsafe 块结束，返回值绑定到 handle
        // 【Rust 语法】比较运算：== 返回布尔；GetLastError 返回上次调用失败的错误码
        let already_running = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS; // 互斥体已存在则说明已有实例在运行
        if already_running { // 若已有实例在运行
            // 已有实例 → 聚焦其主窗口后直接退出本实例
            focus_existing_main_window(); // 聚焦已有实例的主窗口
            return; // 直接退出当前（第二个）实例
        } // if 结束
        // 首次实例：持有互斥体句柄直到进程退出（否则句柄释放后互斥体会被销毁）
        handle // 块表达式的值：把句柄交给 _single_instance 长期持有
    }; // 块表达式结束
    let _ = _single_instance; // 显式消费变量，避免未使用警告（让句柄存活到 main 结束）

    // ---- 1. 构建共享状态并加载配置 ----
    // 每次启动先清空上一次运行留下的日志文件（日志窗口展示的就是本次运行的日志）
    core::debug_log::reset_file();
    // 【Rust 语法】:: 路径调用：ui::shared::AppShared::new() 是模块内类型上的关联函数；Arc::new 把对象放堆上并共享所有权
    let shared = Arc::new(ui::shared::AppShared::new()); // 构建跨线程共享的核心状态
    { // 【Rust 语法】独立代码块：限定变量作用域，使锁在块结束时自动释放
        let profile = core::config_manager::load(); // 从 exe 同目录加载配置文件，返回 ControllerProfile
        // 按配置恢复调试日志开关（默认关闭；开启时日志写入 debug.log 与内存缓冲）
        core::debug_log::set_enabled(profile.global_settings.debug_log);
        // 【Rust 语法】if-let 模式匹配：尝试获取 Mutex 锁；Ok 则解出可变引用 core，Err（锁中毒）则整块跳过
        if let Ok(mut core) = shared.core.lock() { // 加锁成功后取得核心的可变访问
            core.load_profile(profile); // 把加载的配置载入核心
        } // if-let 结束（此处锁自动释放）
        // 把配置里的状态读取开关/周期/像素锚点同步给像素读取线程
        // （AppShared 构造时核心还是默认配置，不在这里同步会导致重启后读取不生效）
        shared.sync_state_config();
    } // 作用域块结束

    // ---- 1.5 自动保存线程：配置一旦被编辑（profile_rev 变化）即自动落盘 ----
    { // 独立作用域：克隆共享状态，线程长期持有
        let shared_watch = Arc::clone(&shared); // 克隆 Arc 引用给后台线程
        std::thread::spawn(move || { // 启动常驻后台线程（随进程退出而结束）
            let mut last_rev = 0u64; // 上次已保存的配置版本号（0 = 启动后尚未保存过）
            loop { // 无限循环
                std::thread::sleep(std::time::Duration::from_millis(500)); // 每 0.5 秒检查一次，兼顾实时性与写盘频率
                let profile = { // 取配置快照的块表达式（锁离开块即释放）
                    let core = match shared_watch.core.lock() { // 尝试加锁
                        Ok(c) => c, // 正常取到锁
                        Err(e) => e.into_inner(), // 锁中毒时仍取出内部数据继续
                    }; // match 结束
                    if core.profile_rev == last_rev { // 版本号未变化说明没有编辑
                        continue; // 跳过本次，避免无意义的序列化与写盘
                    } // if 结束
                    last_rev = core.profile_rev; // 记录已处理的版本号
                    core.steam.profile.clone() // 复制配置快照（锁在块结束时释放）
                }; // 块表达式结束
                core::config_manager::save(&profile); // 自动保存到配置文件
            } // loop 结束
        }); // spawn 结束
    } // 作用域块结束

    // ---- 2. 启动 Tauri ----
    // 服务器中转管理器：注入 Tauri State，setup 中按配置决定是否自动启动
    let relay_mgr = Arc::new(relay::RelayManager::new());
    let relay_for_setup = Arc::clone(&relay_mgr);
    // 【Rust 语法】方法链：Builder::default() 构造默认构建器，后续逐方法配置
    tauri::Builder::default() // 创建 Tauri 应用构建器
        // 【Rust 语法】.manage()：把 AppState 实例注入 Tauri 状态管理，命令中可用 State<AppState> 获取
        .manage(AppState { // 注入全局共享状态
            shared, // 字段简写：等价于 shared: shared，把共享状态移入
            overlay_visible: Arc::new(AtomicBool::new(true)), // 原子布尔初始化为 true（程序启动默认显示悬浮窗）
        }) // AppState 结构体字面量结束
        .manage(relay_mgr) // 注入中转管理器
        // 【Rust 语法】属性宏 tauri::generate_handler!：把命令函数列表编译为前端 invoke 的分发器
        .invoke_handler(tauri::generate_handler![ // 注册所有前端可调用的 IPC 命令
            commands::get_snapshot, // 主窗口整体快照
            commands::get_version, // 程序版本号
            commands::get_overlay_snapshot, // 悬浮窗快照
            commands::start_mapping, // 开始映射
            commands::stop_mapping, // 停止映射
            commands::add_operation_set, // 新增操作集
            commands::rename_operation_set, // 重命名操作集
            commands::copy_operation_set, // 复制操作集
            commands::delete_operation_set, // 删除操作集
            commands::switch_operation_set, // 切换操作集
            commands::adjust_setting, // 调整全局设置
            commands::save_config, // 保存配置
            commands::reset_config, // 重置配置
            commands::toggle_overlay, // 切换悬浮窗显隐
            commands::set_overlay_opacity, // 设置悬浮窗透明度
            commands::quit_app, // 退出应用
            commands::get_layer_edit_snapshot, // 层编辑快照
            commands::get_mapping, // 读取按键映射
            commands::set_mapping, // 写入按键映射
            commands::clear_mapping, // 清空按键映射
            commands::toggle_sub, // 切换子命令
            commands::set_layer_only, // 设置「只切换层」开关（点击/长按）
            commands::set_layer_fallback, // 设置未映射时是否回落公共层
            commands::open_app, // 打开应用
            commands::rename_layer, // 重命名层集
            commands::add_layer, // 新增操作层
            commands::delete_layer, // 删除操作层
            commands::set_combo_switch, // 配置双键组合激活
            commands::change_layer_trigger_button, // 改变层的激活按钮
            commands::set_long_press, // 配置长按动作
            commands::set_trigger_mode, // 配置按键触发方式
            commands::set_state_conditions, // 配置映射的状态条件
            commands::set_state_read_enabled, // 开关角色状态读取
            commands::set_state_read_interval, // 设置状态读取周期
            commands::set_state_pixel_pos, // 设置像素锚点坐标
            commands::set_debug_log, // 设置调试日志开关
            commands::get_logs, // 增量读取调试日志
            commands::read_log_file, // 读取日志文件（日志窗口打开时展示）
            commands::clear_logs, // 清空调试日志
            commands::set_long_press_ms, // 设置长按判定阈值
            commands::toggle_long_press_sub, // 切换长按子命令
            commands::pick_wow_exe, // 浏览选择 WoW 可执行文件
            commands::set_wow_exe, // 从历史记录选择 WoW 可执行文件
            commands::get_overlay_opacity,
            // 物理键盘组合键规则
            commands::get_keyboard_rules, // 读取键盘规则列表
            commands::add_keyboard_rule, // 新增键盘规则
            commands::delete_keyboard_rule, // 删除键盘规则
            commands::set_keyboard_rule_enabled, // 开关单条键盘规则
            commands::set_keyboard_rules_enabled, // 开关键盘规则总开关
            commands::set_keyboard_rule_combo, // 设置组合键
            commands::set_keyboard_rule_action, // 设置规则动作
            commands::toggle_keyboard_rule_sub, // 切换规则子命令
            commands::set_keyboard_rule_state_conditions, // 设置规则状态条件
            commands::set_keyboard_rule_suspend_wasd_lock, // 状态宏：临时禁用 WASD 自动锁定开关
            // 服务器中转（内嵌 rust-relay client）
            relay::commands::relay_get_config, // 读取中转配置
            relay::commands::relay_save_config, // 保存中转配置
            relay::commands::relay_start, // 启动中转
            relay::commands::relay_stop, // 停止中转
            relay::commands::relay_get_status, // 读取中转状态
            relay::commands::relay_get_logs, // 增量读取中转日志
            relay::commands::relay_test, // 测试连接
        ]) // 命令数组宏结束
        // 【Rust 语法】闭包：|app| 为参数列表；在应用初始化完成后、运行前回调，用于创建额外窗口
        .setup(move |app| { 
            // setup 钩子：创建悬浮窗
            // 悬浮窗：无边框透明置顶小窗，启动默认显示；前端 overlay.html 负责渲染（圆角由 CSS 实现）
            let _overlay = tauri::WebviewWindowBuilder::new( // 创建 Webview 窗口构建器（句柄无需使用，前缀 _ 避免未用警告）
                app, // 传入应用句柄
                "overlay", // 窗口标签名，供 get_webview_window("overlay") 查找
                tauri::WebviewUrl::App("overlay.html".into()), // 加载前端打包资源中的 overlay.html
            ) // WebviewWindowBuilder::new 调用结束
            .title("手柄悬浮窗") // 设置窗口标题
            .inner_size(160.0, 40.0) // 初始尺寸（收起态迷你圆角矩形，前端 fitSize 会精确贴合）
            .resizable(false) // 禁止窗口缩放
            .decorations(false) // 无系统边框与标题栏
            .transparent(true) // 启用窗口透明背景
            .always_on_top(true) // 窗口始终置顶
            .skip_taskbar(true) // 不在任务栏显示
            .visible(true) // 启动默认显示，由 toggle_overlay 控制显隐
            // 【Rust 语法】? 错误传播：Result 为 Ok 则取值，Err 则从 setup 闭包提前返回该错误
            .build()?; // 构建窗口，失败则 ? 传播错误

            // 按 relay.json 的 auto_start 决定是否随程序自动开启服务器中转
            let relay_mgr = Arc::clone(&relay_for_setup);
            tauri::async_runtime::spawn(async move {
                let cfg = relay::RelayConfig::load();
                if cfg.auto_start && !cfg.server.trim().is_empty() {
                    let _ = relay_mgr.start_with_config(cfg).await;
                }
            });

            Ok(()) // 【Rust 语法】Ok 包装单元类型 ()：表示 setup 处理成功
        }) // setup 闭包结束
        // 【Rust 语法】generate_context! 宏：编译期生成应用上下文（含前端资源）；expect 在 Err 时 panic 并打印信息
        .build(tauri::generate_context!()) // 构建 Tauri 应用（内嵌前端资源）
        .expect("error while running tauri application") // 构建失败则崩溃并提示错误
        // 【Rust 语法】闭包：参数 app_handle（应用句柄）与 event（运行事件枚举）
        .run(|app_handle, event| { // 启动应用事件循环
            // 【Rust 语法】match 匹配枚举：主窗口点 X → 退出整个程序；应用退出 → 清理
            match event {
                // 主窗口点 X：exit(0) 会销毁包括 overlay 在内的所有窗口 →
                // 窗口表清空 → 触发 ExitRequested → Exit（下方清理分支照常执行）
                tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { .. }, .. } if label == "main" => {
                    app_handle.exit(0); // 以退出码 0 结束整个应用事件循环
                }
                tauri::RunEvent::Exit => { // 应用退出前：停止映射释放全部注入（防止卡键）+ 自动保存配置文件
                    let state = app_handle.state::<AppState>(); // 从应用句柄取回 manage 注入的 AppState
                    let relay = app_handle.state::<Arc<relay::RelayManager>>(); // 取回中转管理器
                    relay.stop(); // 同步停止中转，释放 3724/8085 监听
                    state.shared.stop_mapping(); // 释放所有按键注入，防止卡键
                    // 【Rust 语法】块表达式：块内最后一行作为值赋给 profile
                    let profile = { // 取当前配置快照
                        // 【Rust 语法】unwrap()：从 Result 取出 Ok 值，Err（锁中毒）则 panic
                        let core = state.shared.core.lock().unwrap(); // 对核心加锁
                        core.steam.profile.clone() // 取当前配置快照
                    }; // 块结束，profile 拿到配置副本（此处锁已释放）
                    core::config_manager::save(&profile); // 自动保存到配置文件
                }
                _ => {} // 其余运行事件不处理
            } // match 结束
        }); // run 调用与闭包结束
} // main 函数结束

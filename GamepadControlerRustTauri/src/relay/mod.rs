// =====================================================================
// relay/mod.rs —— 内嵌服务器中转（client 端）
//
// 由 RelayManager 统一管理启停，状态注入 Tauri State：
//   - 启动：读取 relay.json → 绑定两条本地监听 → 转发到服务器 IPv6
//   - 停止：通知所有任务退出并中止连接，立即释放端口
//   - 自动启动：程序启动时根据配置决定是否开启
// =====================================================================

pub mod client;
pub mod commands;
pub mod config;

pub use client::RelayLogPage;
pub use config::RelayConfig;

use serde::Serialize;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use client::{RelayLog, RunningRelay};

/// 单条路由的展示状态
#[derive(Clone, Serialize)]
pub struct RouteStatus {
    pub listen: String,
    pub target: String,
    pub listening: bool,
}

/// 主界面 / 中转窗口共享的状态快照
#[derive(Clone, Serialize)]
pub struct RelayStatus {
    pub running: bool,
    pub server: String,
    pub routes: Vec<RouteStatus>,
    pub active_conns: u32,
    pub last_error: Option<String>,
}

pub struct RelayManager {
    inner: Mutex<Option<RunningRelay>>, // 当前运行句柄（None = 已停止）
    log: Arc<RelayLog>,                 // 环形日志，跨启停保留
    last_error: Mutex<Option<String>>,  // 最近一次启动/运行错误
    start_lock: tokio::sync::Mutex<()>, // 串行化启动/停止，避免并发绑定端口
}

impl RelayManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
            log: Arc::new(RelayLog::new()),
            last_error: Mutex::new(None),
            start_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// 按磁盘配置启动
    pub async fn start(&self) -> Result<RelayStatus, String> {
        self.start_with_config(RelayConfig::load()).await
    }

    /// 按指定配置启动（自动启动时复用，避免重复读盘）
    pub async fn start_with_config(&self, cfg: RelayConfig) -> Result<RelayStatus, String> {
        let _guard = self.start_lock.lock().await;

        if self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
        {
            return Err("中转已在运行".into());
        }

        // 校验失败也写入最近错误，避免主界面状态行一闪而过
        let routes = match cfg.validate().and_then(|_| cfg.routes()) {
            Ok(routes) => routes,
            Err(e) => {
                *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(e.clone());
                self.log.error(format!("启动失败: {e}"));
                return Err(e);
            }
        };

        match client::start_client(&cfg, &routes, Arc::clone(&self.log)).await {
            Ok(running) => {
                *self.inner.lock().unwrap_or_else(|e| e.into_inner()) = Some(running);
                *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = None;
                self.log.info(format!("中转已启动：{}", cfg.server.trim()));
                Ok(self.status())
            }
            Err(e) => {
                *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(e.clone());
                self.log.error(format!("启动失败: {e}"));
                Err(e)
            }
        }
    }

    /// 同步停止（退出钩子使用：不等待任务结束，进程随后退出）
    pub fn stop(&self) -> RelayStatus {
        let running = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(running) = running {
            running.abort_all();
            self.log.info("中转已停止".into());
        }
        self.status()
    }

    /// 异步停止（界面按钮使用：等监听任务真正退出，重启时端口立即可用）
    pub async fn stop_async(&self) -> RelayStatus {
        let _guard = self.start_lock.lock().await;
        let running = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(running) = running {
            running.abort_all();
            for task in running.tasks {
                let _ = task.await; // abort 后 await 会立即返回
            }
            self.log.info("中转已停止".into());
        }
        self.status()
    }

    pub fn status(&self) -> RelayStatus {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(running) = inner.as_ref() {
            RelayStatus {
                running: true,
                server: running.server.clone(),
                routes: running.route_statuses(),
                active_conns: running.stats.active_conns.load(Ordering::Relaxed),
                last_error: None,
            }
        } else {
            RelayStatus {
                running: false,
                server: RelayConfig::load().server,
                routes: Vec::new(),
                active_conns: 0,
                last_error: self
                    .last_error
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone(),
            }
        }
    }

    pub fn logs(&self, after: u64) -> RelayLogPage {
        self.log.page(after)
    }
}

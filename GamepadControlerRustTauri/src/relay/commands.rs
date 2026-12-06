// =====================================================================
// relay/commands.rs —— 中转相关的 Tauri IPC 命令
// =====================================================================

use std::sync::Arc;
use tauri::State;

use super::client::test_target;
use super::{RelayConfig, RelayLogPage, RelayManager, RelayStatus};

/// 读取中转配置
#[tauri::command]
pub fn relay_get_config() -> RelayConfig {
    RelayConfig::load()
}

/// 保存中转配置（校验通过才写盘）
#[tauri::command]
pub fn relay_save_config(config: RelayConfig) -> Result<(), String> {
    config.validate()?;
    config.save()
}

/// 启动中转
#[tauri::command]
pub async fn relay_start(mgr: State<'_, Arc<RelayManager>>) -> Result<RelayStatus, String> {
    let mgr = Arc::clone(mgr.inner());
    mgr.start().await
}

/// 停止中转（等待任务退出，端口立即可复用）
#[tauri::command]
pub async fn relay_stop(
    mgr: State<'_, Arc<RelayManager>>,
) -> Result<RelayStatus, String> {
    let mgr = Arc::clone(mgr.inner());
    Ok(mgr.stop_async().await)
}

/// 读取中转运行状态（主界面每 500ms 轮询）
#[tauri::command]
pub fn relay_get_status(mgr: State<'_, Arc<RelayManager>>) -> RelayStatus {
    mgr.status()
}

/// 增量读取中转日志
#[tauri::command]
pub fn relay_get_logs(mgr: State<'_, Arc<RelayManager>>, after: u64) -> RelayLogPage {
    mgr.logs(after)
}

/// 测试连接：只解析并尝试建立 TCP 连接，不启动监听
#[tauri::command]
pub async fn relay_test(config: RelayConfig) -> Result<Vec<String>, String> {
    config.validate()?;
    let routes = config.routes()?;
    let mut lines = Vec::new();
    for (_, target) in routes {
        lines.push(test_target(&target, &config.pair_code, config.connect_timeout).await?);
    }
    Ok(lines)
}

// =====================================================================
// relay/config.rs —— 服务器中转配置（独立 relay.json）
//
// 与 steamlike_config.json 平级放在 exe 同目录，互不影响：
//   - 手柄映射配置仍由 config_manager 管理
//   - 中转配置只在主界面「服务器中转」窗口里读写
// =====================================================================

use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv6Addr};
use std::path::PathBuf;
use std::sync::Mutex;

const CONFIG_FILE: &str = "relay.json"; // 配置文件名

// 串行化写盘，避免自动保存与手动保存同时写同一个文件
static SAVE_LOCK: Mutex<()> = Mutex::new(());

/// 服务器中转配置（client 端）
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct RelayConfig {
    pub auto_start: bool,     // 程序启动时是否自动开启中转
    pub server: String,       // 服务器域名或 IP（不带端口、不带方括号）
    pub auth_port: u16,       // 认证端口（默认 3724）
    pub world_port: u16,      // 世界端口（默认 8085）
    pub dns_ttl: u64,         // DNS 缓存时间（秒）
    pub connect_timeout: u64, // 连接服务器超时（秒）
    pub keepalive: u64,       // TCP keepalive 空闲时间（秒，0 = 关闭）
    pub pair_code: String,    // 与服务端一致的配对码；留空表示服务端未启用
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            auto_start: false,
            server: String::new(),
            auth_port: 3724,
            world_port: 8085,
            dns_ttl: 60,
            connect_timeout: 8,
            keepalive: 30,
            pair_code: String::new(),
        }
    }
}

impl RelayConfig {
    /// 配置文件路径：exe 同目录 / relay.json
    pub fn path() -> PathBuf {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."))
            .join(CONFIG_FILE)
    }

    /// 读取配置；文件缺失时生成默认配置，解析失败时返回默认值但不覆盖原文件
    pub fn load() -> Self {
        let path = Self::path();
        match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str::<RelayConfig>(&text).unwrap_or_default(),
            Err(_) => {
                let cfg = Self::default();
                let _ = cfg.save(); // 首次运行生成默认配置；失败也不影响启动
                cfg
            }
        }
    }

    /// 保存配置到 exe 同目录
    pub fn save(&self) -> Result<(), String> {
        let path = Self::path();
        let text = serde_json::to_string_pretty(self)
            .map_err(|e| format!("序列化中转配置失败: {e}"))?;
        let _guard = SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::fs::write(&path, text).map_err(|e| format!("写入 {} 失败: {e}", path.display()))
    }

    /// 校验配置，返回中文错误信息
    pub fn validate(&self) -> Result<(), String> {
        if self.auth_port == 0 || self.world_port == 0 {
            return Err("端口必须在 1-65535 之间".into());
        }
        if self.auth_port == self.world_port {
            return Err("认证端口和世界端口不能相同".into());
        }
        if self.connect_timeout == 0 || self.connect_timeout > 60 {
            return Err("连接超时需在 1-60 秒之间".into());
        }
        if self.dns_ttl > 3600 {
            return Err("DNS 缓存时间不能超过 3600 秒".into());
        }
        if self.keepalive > 3600 {
            return Err("keepalive 不能超过 3600 秒".into());
        }
        if self.pair_code.contains('\r') || self.pair_code.contains('\n') {
            return Err("配对码不能包含换行符".into());
        }
        self.routes()?; // 顺带校验服务器地址格式
        Ok(())
    }

    /// 生成两条转发路由：(本地监听地址, 目标地址)
    pub fn routes(&self) -> Result<Vec<(String, String)>, String> {
        let server = self.server.trim();
        if server.is_empty() {
            return Err("服务器域名不能为空".into());
        }
        Ok(vec![
            (
                format!("127.0.0.1:{}", self.auth_port),
                target_for(server, self.auth_port)?,
            ),
            (
                format!("127.0.0.1:{}", self.world_port),
                target_for(server, self.world_port)?,
            ),
        ])
    }
}

/// 把「域名 / IPv4 / IPv6」统一拼成可解析的 host:port
///
/// 关键点：方括号只用于 IPv6 字面量。域名绝不能写成 `[www.example.com]:3724`，
/// 否则系统 getaddrinfo 会把方括号当成主机名的一部分而解析失败。
pub fn target_for(server: &str, port: u16) -> Result<String, String> {
    let host = server.trim();
    if host.is_empty() {
        return Err("服务器域名不能为空".into());
    }
    if host.contains("://") || host.contains('/') || host.contains('\\') {
        return Err("服务器只填域名或 IP，不要带 http:// 或路径".into());
    }
    if host.chars().any(|c| c.is_whitespace()) {
        return Err("服务器域名不能包含空格".into());
    }
    // 兼容用户从旧配置直接粘贴的 [域名] / [IPv6]
    let inner = host.trim_start_matches('[').trim_end_matches(']');
    if inner.is_empty() {
        return Err("服务器域名不能为空".into());
    }
    if inner.parse::<Ipv6Addr>().is_ok() {
        return Ok(format!("[{inner}]:{port}")); // IPv6 字面量必须加方括号
    }
    if inner.parse::<IpAddr>().is_ok() {
        return Ok(format!("{inner}:{port}")); // IPv4 字面量
    }
    if inner.contains(':') {
        return Err("域名不能带端口；IPv6 地址请直接填写地址".into());
    }
    Ok(format!("{inner}:{port}")) // 普通域名
}

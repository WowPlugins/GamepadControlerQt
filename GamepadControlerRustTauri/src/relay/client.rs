// =====================================================================
// relay/client.rs —— 内嵌服务器中转（client 端）
//
// 只保留 rust-relay client 的核心能力：
//   监听 127.0.0.1:3724/8085 → DNS 解析服务器域名 → 建立连接 → 双向转发
//
// 与独立版 rust-relay 的区别：
//   - 不含服务端监听、DDNS、命令行参数、独立日志文件
//   - 运行在 Tauri 自带的 tokio 运行时上
//   - 日志写入内存环形缓冲，由 relay 窗口增量拉取
// =====================================================================

use std::collections::VecDeque;
use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use socket2::{SockRef, TcpKeepalive};
use tokio::io::{copy_bidirectional, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, RwLock};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::timeout;
use windows::Win32::System::SystemInformation::GetLocalTime;

use super::config::RelayConfig;
use super::RouteStatus;

/// 内存中保留的最大日志行数
const MAX_LOG_LINES: usize = 500;

// ---------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------

/// 一条中转日志
#[derive(Clone, Serialize)]
pub struct RelayLogEntry {
    pub seq: u64,
    pub time: String,
    pub level: String,
    pub text: String,
}

/// 增量日志页
#[derive(Serialize)]
pub struct RelayLogPage {
    pub entries: Vec<RelayLogEntry>,
    pub next: u64,
    pub total: usize,
}

struct LogRing {
    entries: VecDeque<RelayLogEntry>,
    next_seq: u64,
}

/// 线程安全的中转日志环形缓冲
pub struct RelayLog {
    inner: Mutex<LogRing>,
}

impl RelayLog {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(LogRing {
                entries: VecDeque::with_capacity(MAX_LOG_LINES),
                next_seq: 0,
            }),
        }
    }

    pub fn info(&self, text: String) {
        self.push("info", text);
    }

    pub fn warn(&self, text: String) {
        self.push("warn", text);
    }

    pub fn error(&self, text: String) {
        self.push("error", text);
    }

    fn push(&self, level: &str, text: String) {
        let mut ring = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        ring.next_seq += 1;
        let seq = ring.next_seq;
        if ring.entries.len() >= MAX_LOG_LINES {
            ring.entries.pop_front();
        }
        ring.entries.push_back(RelayLogEntry {
            seq,
            time: now_hms(),
            level: level.to_string(),
            text,
        });
    }

    /// 取出 seq > after 的日志
    pub fn page(&self, after: u64) -> RelayLogPage {
        let ring = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        RelayLogPage {
            entries: ring
                .entries
                .iter()
                .filter(|e| e.seq > after)
                .cloned()
                .collect(),
            next: ring.next_seq,
            total: ring.entries.len(),
        }
    }
}

fn now_hms() -> String {
    let st = unsafe { GetLocalTime() };
    format!("{:02}:{:02}:{:02}", st.wHour, st.wMinute, st.wSecond)
}

// ---------------------------------------------------------------------
// 运行态
// ---------------------------------------------------------------------

pub struct RelayStats {
    pub active_conns: AtomicU32,
}

impl RelayStats {
    fn new() -> Self {
        Self {
            active_conns: AtomicU32::new(0),
        }
    }
}

/// 一次启动后的运行句柄
pub struct RunningRelay {
    pub server: String,
    pub shutdown: broadcast::Sender<()>,
    pub tasks: Vec<JoinHandle<()>>,
    pub conns: Arc<Mutex<JoinSet<()>>>,
    pub stats: Arc<RelayStats>,
    pub routes: Vec<RouteStatus>,
}

impl RunningRelay {
    /// 通知所有任务退出并中止连接
    pub fn abort_all(&self) {
        let _ = self.shutdown.send(());
        for task in &self.tasks {
            task.abort();
        }
        let mut set = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        set.abort_all();
    }

    pub fn route_statuses(&self) -> Vec<RouteStatus> {
        self.routes.clone()
    }
}

/// 启动 client 中转：先绑定全部监听端口，全部成功才进入运行态
pub async fn start_client(
    cfg: &RelayConfig,
    routes: &[(String, String)],
    log: Arc<RelayLog>,
) -> Result<RunningRelay, String> {
    let mut listeners = Vec::new();
    for (listen, target) in routes {
        match TcpListener::bind(listen).await {
            Ok(listener) => listeners.push((listener, listen.clone(), target.clone())),
            Err(e) => {
                return Err(format!("监听 {listen} 失败: {e}（端口可能被占用）"));
            }
        }
    }

    let (tx, _) = broadcast::channel(1);
    let stats = Arc::new(RelayStats::new());
    let conns = Arc::new(Mutex::new(JoinSet::new()));
    let mut tasks = Vec::new();
    let mut route_statuses = Vec::new();

    for (listener, listen, target) in listeners {
        log.info(format!("监听 {listen} -> {target}"));
        route_statuses.push(RouteStatus {
            listen: listen.clone(),
            target: target.clone(),
            listening: true,
        });
        let rx = tx.subscribe();
        let stats = Arc::clone(&stats);
        let conns = Arc::clone(&conns);
        let log = Arc::clone(&log);
        let cfg = cfg.clone();
        tasks.push(tokio::spawn(async move {
            accept_loop(listener, target, cfg, rx, stats, conns, log).await;
        }));
    }

    Ok(RunningRelay {
        server: cfg.server.trim().to_string(),
        shutdown: tx,
        tasks,
        conns,
        stats,
        routes: route_statuses,
    })
}

// ---------------------------------------------------------------------
// 监听 / 转发
// ---------------------------------------------------------------------

async fn accept_loop(
    listener: TcpListener,
    target: String,
    cfg: RelayConfig,
    mut shutdown: broadcast::Receiver<()>,
    stats: Arc<RelayStats>,
    conns: Arc<Mutex<JoinSet<()>>>,
    log: Arc<RelayLog>,
) {
    let cache = Arc::new(DnsCache::new(
        &target,
        Duration::from_secs(cfg.dns_ttl),
        Arc::clone(&log),
    ));

    loop {
        tokio::select! {
            _ = shutdown.recv() => break, // 收到停止信号
            accepted = listener.accept() => {
                match accepted {
                    Ok((inbound, peer)) => {
                        let cache = Arc::clone(&cache);
                        let stats = Arc::clone(&stats);
                        let log = Arc::clone(&log);
                        let log_for_err = Arc::clone(&log);
                        let cfg = cfg.clone();
                        let target = target.clone();
                        {
                            // 锁只覆盖 JoinSet 的同步操作，不跨越 await
                            let mut set = conns.lock().unwrap_or_else(|e| e.into_inner());
                            while set.try_join_next().is_some() {} // 顺手回收已结束任务
                            set.spawn(async move {
                                if let Err(e) =
                                    handle_conn(inbound, peer, target, cfg, cache, stats, log).await
                                {
                                    log_for_err.error(format!("{peer}: {e}"));
                                }
                            });
                        }
                    }
                    Err(e) => {
                        log.warn(format!("accept 失败: {e}，100ms 后重试"));
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
            }
        }
    }
}

async fn handle_conn(
    mut inbound: TcpStream,
    peer: SocketAddr,
    target: String,
    cfg: RelayConfig,
    cache: Arc<DnsCache>,
    stats: Arc<RelayStats>,
    log: Arc<RelayLog>,
) -> io::Result<()> {
    stats.active_conns.fetch_add(1, Ordering::Relaxed);
    let _conn_guard = ConnGuard { stats };

    set_keepalive(&inbound, cfg.keepalive);
    let _ = inbound.set_nodelay(true);

    let literal = is_literal_ip(&target);
    let mut addr = if literal {
        target
            .parse::<SocketAddr>()
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, format!("目标地址非法: {e}")))?
    } else {
        cache.pick(false).await?
    };

    let mut outbound = match connect_with_timeout(addr, cfg.connect_timeout).await {
        Ok(s) => s,
        Err(first) => {
            if literal {
                return Err(first);
            }
            // DNS 缓存可能指向旧地址：强制重解析后重试一次
            log.warn(format!("连接 {addr} 失败（{first}），强制重解析后重试"));
            addr = cache.pick(true).await?;
            connect_with_timeout(addr, cfg.connect_timeout).await?
        }
    };

    set_keepalive(&outbound, cfg.keepalive);
    let _ = outbound.set_nodelay(true);

    // 服务端启用配对码时必须先完成握手，通过后才允许转发游戏流量
    if let Err(e) = pair_handshake(&mut outbound, &cfg.pair_code).await {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, e));
    }

    log.info(format!("{peer} 已连接 -> {addr}"));
    let (up, down) = copy_bidirectional(&mut inbound, &mut outbound).await?;
    log.info(format!("{peer} 断开（上行 {up} B，下行 {down} B）"));
    Ok(())
}

struct ConnGuard {
    stats: Arc<RelayStats>,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.stats.active_conns.fetch_sub(1, Ordering::Relaxed);
    }
}

async fn connect_with_timeout(addr: SocketAddr, secs: u64) -> io::Result<TcpStream> {
    match timeout(Duration::from_secs(secs.max(1)), TcpStream::connect(addr)).await {
        Ok(result) => result,
        Err(_) => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            format!("连接 {addr} 超时"),
        )),
    }
}

fn set_keepalive(stream: &TcpStream, secs: u64) {
    if secs == 0 {
        return;
    }
    let sock = SockRef::from(stream);
    let _ = sock.set_keepalive(true);
    let _ = sock.set_tcp_keepalive(&TcpKeepalive::new().with_time(Duration::from_secs(secs)));
}

fn is_literal_ip(target: &str) -> bool {
    target.parse::<SocketAddr>().is_ok()
}

// ---------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------

/// 单条路由的 DNS 缓存（优先 IPv6）
struct DnsCache {
    target: String,
    ttl: Duration,
    cached: RwLock<Option<(SocketAddr, Instant)>>,
    log: Arc<RelayLog>,
}

impl DnsCache {
    fn new(target: &str, ttl: Duration, log: Arc<RelayLog>) -> Self {
        Self {
            target: target.to_string(),
            ttl,
            cached: RwLock::new(None),
            log,
        }
    }

    async fn pick(&self, force: bool) -> io::Result<SocketAddr> {
        if !force && !self.ttl.is_zero() {
            if let Some((addr, at)) = *self.cached.read().await {
                if at.elapsed() < self.ttl {
                    return Ok(addr);
                }
            }
        }
        let addr = resolve_one(&self.target).await?;
        *self.cached.write().await = Some((addr, Instant::now()));
        self.log.info(format!("DNS {} -> {}", self.target, addr));
        Ok(addr)
    }
}

async fn resolve_one(target: &str) -> io::Result<SocketAddr> {
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host(target).await?.collect();
    addrs
        .iter()
        .copied()
        .find(|a| a.is_ipv6())
        .or_else(|| addrs.first().copied())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("{target} 没有解析到任何地址"),
            )
        })
}

/// 「测试连接」：只解析并尝试建立一次 TCP 连接，不启动监听
pub async fn test_target(
    target: &str,
    pair_code: &str,
    connect_timeout: u64,
) -> Result<String, String> {
    let addr = resolve_one(target)
        .await
        .map_err(|e| format!("解析 {target} 失败: {e}"))?;
    let start = Instant::now();
    match timeout(
        Duration::from_secs(connect_timeout.max(1)),
        TcpStream::connect(addr),
    )
    .await
    {
        Ok(Ok(mut stream)) => {
            let pair_note = match pair_handshake(&mut stream, pair_code).await {
                Ok(()) if pair_code.trim().is_empty() => "",
                Ok(()) => "，配对成功",
                Err(e) => return Err(format!("{target} -> {addr} {e}")),
            };
            Ok(format!(
                "{target} -> {addr} 连接成功{pair_note}（{} ms）",
                start.elapsed().as_millis()
            ))
        }
        Ok(Err(e)) => Err(format!("{target} -> {addr} 连接失败: {e}")),
        Err(_) => Err(format!("{target} -> {addr} 连接超时")),
    }
}

/// 服务端等待配对响应的最长时间（秒），与 rust-relay 保持一致
const PAIR_TIMEOUT: Duration = Duration::from_secs(5);

/// 与服务端完成配对码挑战响应握手。
///
/// 协议（见 rust-relay README）：
///   服务端 → `CHALLENGE <16字节随机数 hex>\n`
///   客户端 → `<HMAC-SHA256(配对码, 随机数) 的 hex>\n`
///   服务端 → `OK\n` 通过并开始转发 / `ERR\n` 拒绝并断开
/// 配对码本身不上网；配对码为空时跳过握手（服务端未启用校验）。
async fn pair_handshake(stream: &mut TcpStream, code: &str) -> Result<(), String> {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;

    let code = code.trim();
    if code.is_empty() {
        return Ok(());
    }

    timeout(PAIR_TIMEOUT, async {
        // 1) 读取服务端挑战
        let challenge = read_pair_line(stream, 64).await?;
        let nonce_hex = challenge.strip_prefix("CHALLENGE ").ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("配对挑战格式异常: {challenge}"),
            )
        })?;
        let nonce = hex::decode(nonce_hex.trim()).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("挑战随机数解码失败: {e}"),
            )
        })?;
        if nonce.len() != 16 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "挑战随机数长度异常",
            ));
        }

        // 2) HMAC-SHA256(配对码, 随机数) → hex + 换行
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(code.as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "配对码不能为空"))?;
        mac.update(&nonce);
        let reply = format!("{}\n", hex::encode(mac.finalize().into_bytes()));
        stream.write_all(reply.as_bytes()).await?;
        stream.flush().await?;

        // 3) 读取 OK / ERR
        let resp = read_pair_line(stream, 16).await?;
        match resp.trim() {
            "OK" => Ok(()),
            "ERR" => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "配对码错误，服务器拒绝连接",
            )),
            other => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("配对响应异常: {other}"),
            )),
        }
    })
    .await
    .map_err(|_| "等待配对响应超时（5 秒）".to_string())?
    .map_err(|e| e.to_string())
}

/// 逐字节读取一行（不含换行符），避免预读后续业务数据
async fn read_pair_line(stream: &mut TcpStream, max_len: usize) -> io::Result<String> {
    let mut buf = Vec::with_capacity(32);
    let mut byte = [0u8; 1];
    loop {
        if stream.read(&mut byte).await? == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "服务端在配对阶段断开连接",
            ));
        }
        if byte[0] == b'\n' {
            break;
        }
        if byte[0] != b'\r' {
            buf.push(byte[0]);
        }
        if buf.len() >= max_len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "配对响应过长",
            ));
        }
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

use crate::local_file::scoped_file;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited, LengthLimitError};
use hyper::{
    body::{Bytes, Incoming},
    header::{self, HeaderValue},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    convert::Infallible,
    fs,
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    path::PathBuf,
    sync::{atomic::{AtomicU32, AtomicU64, Ordering}, Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{ipc::Channel, CloseRequestApi, DragDropEvent, Emitter, Manager, Resource, ResourceId, Webview, Window, WindowEvent};
use tauri_plugin_fs::FsExt;
use tokio::{net::TcpListener, sync::watch, task::JoinSet};
use tokio_util::sync::CancellationToken;
use tower_http::services::ServeFile;

mod upload;
use upload::FileStore;

type ShareBody = UnsyncBoxBody<Bytes, io::Error>;
const MAX_CONNECTIONS: usize = 32;
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;
const MAX_TEXT_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_TEXT_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_TEXT_ITEMS: usize = 1000;
static NEXT_SESSION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Default)]
pub struct LanServiceRegistry {
    state: Arc<Mutex<RegistryState>>,
}

#[derive(Default)]
struct RegistryState {
    closing: bool,
    active: HashMap<String, ActiveShare>,
}

#[derive(Clone)]
struct ActiveShare {
    cancel: CancellationToken,
    done: watch::Receiver<bool>,
}

struct ShareRegistration {
    registry: LanServiceRegistry,
    id: String,
    cancel: CancellationToken,
    done: watch::Sender<bool>,
}

impl Drop for ShareRegistration {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.registry.state.lock().unwrap_or_else(|error| error.into_inner()).active.remove(&self.id);
        let _ = self.done.send(true);
    }
}

async fn wait_for_done(mut done: watch::Receiver<bool>) {
    while !*done.borrow_and_update() {
        if done.changed().await.is_err() {
            break;
        }
    }
}

impl LanServiceRegistry {
    fn register(&self, id: String, cancel: CancellationToken, done: watch::Receiver<bool>, sender: watch::Sender<bool>) -> Result<ShareRegistration, String> {
        let mut state = self.state.lock().map_err(|_| "无法启动共享服务。")?;
        if state.closing {
            return Err("软件正在关闭。".into());
        }
        if state.active.contains_key(&id) {
            return Err("共享会话已存在。".into());
        }
        state.active.insert(id.clone(), ActiveShare { cancel: cancel.clone(), done });
        Ok(ShareRegistration { registry: self.clone(), id, cancel, done: sender })
    }

    fn close_window(&self, window: &Window, api: &CloseRequestApi) {
        let active = {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            if state.active.is_empty() {
                state.closing = true;
                return;
            }
            api.prevent_close();
            if state.closing {
                return;
            }
            state.closing = true;
            state.active.values().cloned().collect::<Vec<_>>()
        };
        for service in &active {
            service.cancel.cancel();
        }
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            for service in active {
                wait_for_done(service.done).await;
            }
            let _ = window.close();
        });
    }
}

#[derive(Default)]
pub struct LanDropState {
    next_id: AtomicU32,
    pending: Mutex<Option<DropOffer>>,
}

struct DropOffer {
    id: u32,
    window: String,
    paths: Vec<PathBuf>,
    created: Instant,
}

pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        window.state::<LanServiceRegistry>().close_window(window, api);
    }
    if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, position }) = event {
        let state = window.state::<LanDropState>();
        let id = state.next_id.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut pending) = state.pending.lock() {
            *pending = Some(DropOffer {
                id,
                window: window.label().to_owned(),
                paths: paths.clone(),
                created: Instant::now(),
            });
        } else {
            return;
        }
        let _ = window.emit("lan-share-file-drop", json!({ "id": id, "position": { "x": position.x, "y": position.y } }));
    }
}

struct LanAddress {
    ip: Ipv4Addr,
    name: String,
    virtual_adapter: bool,
}

fn is_virtual_adapter(name: &str, point_to_point: bool) -> bool {
    let name = name.to_ascii_lowercase();
    point_to_point
        || [
            "vethernet", "hyper-v", "virtual", "vmware", "docker", "wsl", "vpn",
            "tailscale", "zerotier",
        ]
        .iter()
        .any(|word| name.contains(word))
        || ["veth", "vmnet", "vbox", "virbr", "br-", "utun", "tun", "tap", "wg"]
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

fn lan_addresses() -> Result<Vec<LanAddress>, String> {
    // Connecting a UDP socket selects the local route without sending any data.
    let preferred = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .and_then(|socket| {
            socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9))?;
            socket.local_addr()
        })
        .ok()
        .map(|address| address.ip());
    let mut addresses = Vec::new();
    for interface in if_addrs::get_if_addrs().map_err(|error| error.to_string())? {
        if !matches!(interface.oper_status, if_addrs::IfOperStatus::Up | if_addrs::IfOperStatus::Unknown) {
            continue;
        }
        let IpAddr::V4(ip) = interface.ip() else {
            continue;
        };
        if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() || ip.is_broadcast() {
            continue;
        }
        if !addresses.iter().any(|entry: &LanAddress| entry.ip == ip) {
            addresses.push(LanAddress {
                ip,
                virtual_adapter: is_virtual_adapter(&interface.name, interface.is_p2p()),
                name: interface.name,
            });
        }
    }
    addresses.sort_by_key(|entry| {
        (
            !entry.ip.is_private(),
            entry.virtual_adapter,
            preferred != Some(IpAddr::V4(entry.ip)),
            entry.ip.is_link_local(),
            entry.ip,
        )
    });
    Ok(addresses)
}

#[tauri::command]
pub async fn lan_share_interfaces() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let addresses = lan_addresses()?;
        Ok(Value::Array(addresses.into_iter().map(|entry| {
            json!({ "ip": entry.ip.to_string(), "name": entry.name })
        }).collect()))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Clone)]
struct SharedFile {
    original: PathBuf,
    resolved: PathBuf,
    name: String,
    size: u64,
    modified: Option<SystemTime>,
}

fn prepare_file(scope: &tauri::fs::Scope, original: PathBuf) -> Result<SharedFile, String> {
    let resolved = scoped_file(scope, &original)?;
    let metadata = fs::metadata(&resolved).map_err(|error| error.to_string())?;
    let name = original.file_name().unwrap_or(original.as_os_str()).to_string_lossy().into_owned();
    Ok(SharedFile { original, resolved, name, size: metadata.len(), modified: metadata.modified().ok() })
}

fn prepare_files(scope: &tauri::fs::Scope, paths: Vec<PathBuf>) -> Result<Vec<SharedFile>, String> {
    paths.into_iter().map(|path| prepare_file(scope, path)).collect()
}

fn file_info(file: SharedFile) -> Value {
    json!({ "path": file.original.to_string_lossy(), "name": file.name, "size": file.size })
}

#[tauri::command]
pub async fn lan_share_files_info(webview: Webview, paths: Vec<PathBuf>) -> Result<Value, String> {
    let scope = webview.fs_scope();
    tauri::async_runtime::spawn_blocking(move || {
        let files = prepare_files(&scope, paths)?;
        Ok(Value::Array(files.into_iter().map(file_info).collect()))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn lan_share_accept_drop(webview: Webview, id: u32) -> Result<Value, String> {
    let paths = {
        let state = webview.state::<LanDropState>();
        let mut pending = state.pending.lock().map_err(|_| "无法处理拖入的文件。")?;
        if !pending.as_ref().is_some_and(|offer| {
            offer.id == id && offer.window == webview.window().label()
                && offer.created.elapsed() < Duration::from_secs(10)
        }) {
            return Err("拖放已失效，请重新拖入文件。".into());
        }
        pending.take().expect("matching drop offer exists").paths
    };
    let scope = webview.fs_scope();
    tauri::async_runtime::spawn_blocking(move || {
        let mut files = Vec::new();
        let mut rejected = 0;
        for path in paths {
            if path.is_absolute() && path.to_str().is_some() && path.is_file()
                && scope.allow_file(&path).is_ok()
            {
                if let Ok(file) = prepare_file(&scope, path) {
                    files.push(file_info(file));
                    continue;
                }
            }
            rejected += 1;
        }
        Ok(json!({ "files": files, "rejected": rejected }))
    }).await.map_err(|error| error.to_string())?
}

struct SharedText {
    revision: u32,
    value: String,
    submitted: Option<(String, [u8; 32])>,
    removed: bool,
}

impl SharedText {
    fn info(&self, id: usize) -> Value {
        json!({ "id": id, "revision": self.revision, "value": self.value })
    }
}

struct TextState {
    items: Vec<Option<SharedText>>,
}

impl TextState {
    fn new(mut texts: Vec<String>) -> Result<Self, String> {
        while texts.last().is_some_and(String::is_empty) {
            texts.pop();
        }
        if texts.len() > MAX_TEXT_ITEMS || texts.iter().any(|text| text.len() > MAX_TEXT_BYTES)
            || texts.iter().map(String::len).sum::<usize>() > MAX_TEXT_TOTAL_BYTES
        {
            return Err("共享文本过多或过大（最多 1000 条，单条 8 MiB，合计 64 MiB）。".into());
        }
        Ok(Self { items: texts.into_iter().map(|value| {
            (!value.is_empty()).then_some(SharedText { revision: 1, value, submitted: None, removed: false })
        }).collect() })
    }

    fn drafts(&self) -> Vec<String> {
        if !self.items.iter().flatten().any(|text| !text.removed) {
            return Vec::new();
        }
        self.items.iter().filter_map(|item| match item {
            Some(text) if text.removed => None,
            Some(text) => Some(text.value.clone()),
            None => Some(String::new()),
        }).collect()
    }

    fn snapshot(&self) -> Vec<Value> {
        self.items.iter().enumerate().filter_map(|(id, item)| item.as_ref().filter(|text| !text.removed).map(|text| text.info(id))).collect()
    }

    fn total_bytes(&self) -> usize {
        self.items.iter().flatten().map(|text| text.value.len()).sum()
    }

    fn final_snapshot(&self) -> Value {
        let items: Vec<_> = self.items.iter().enumerate().filter_map(|(id, item)| {
            item.as_ref().filter(|text| !text.removed).map(|text| {
                let mut info = text.info(id);
                if let Some((request_id, _)) = &text.submitted {
                    info["requestId"] = json!(request_id);
                }
                info
            })
        }).collect();
        json!({ "drafts": self.drafts(), "items": items })
    }

    fn remove(&mut self, id: Option<usize>) -> Vec<Value> {
        let mut removed = Vec::new();
        for (index, item) in self.items.iter_mut().enumerate() {
            if id.is_some_and(|id| id != index) {
                continue;
            }
            if let Some(text) = item {
                if !text.removed {
                    text.removed = true;
                    text.revision = text.revision.saturating_add(1);
                    text.value = String::new();
                }
                removed.push(json!({ "id": index, "revision": text.revision }));
            }
        }
        removed
    }
}

struct SharedContent {
    files: Arc<FileStore>,
    texts: Arc<Mutex<TextState>>,
}

struct ShareData {
    address: SocketAddr,
    scope: tauri::fs::Scope,
    content: SharedContent,
    page: Bytes,
    session: String,
    cancel: CancellationToken,
    on_text_changed: Channel<Value>,
    on_file_received: Channel<Value>,
}

struct ShareSession {
    cancel: CancellationToken,
    done: watch::Receiver<bool>,
    texts: Arc<Mutex<TextState>>,
    files: Arc<FileStore>,
}

impl Resource for ShareSession {
    fn close(self: Arc<Self>) {
        self.cancel.cancel();
    }
}

impl Drop for ShareSession {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

fn share_page(session: &str) -> Bytes {
    let mut html = String::from(include_str!("lan_share_page.html"));
    html.push_str(&format!(r#"<section class="share-section" id="shared-files-section" data-session="{session}">
      <div class="text-heading"><h2>共享文件</h2><div class="text-actions"><button id="refresh-files" class="button secondary" type="button">刷新文件</button></div></div>
      <input id="file-picker" type="file" multiple hidden>
      <button id="file-dropzone" class="file-dropzone" type="button" disabled><strong>上传文件</strong><span>拖入文件或点击选择（支持多个）</span></button>
      <p id="files-status" class="copy-status" role="status" aria-live="polite">正在加载共享文件…</p>
      <ul id="upload-queue" class="upload-queue" aria-label="文件上传进度"></ul>
      <ul id="shared-files-list" class="files" aria-label="共享文件列表"></ul>
    </section>
    <section class="share-section" id="shared-text-section" data-session="{session}">
      <div class="text-heading"><h2>共享文本</h2><div class="text-actions"><button id="refresh-texts" class="button secondary" type="button">刷新文本</button><button id="add-text" class="button" type="button" disabled>添加文本</button></div></div>
      <p id="texts-status" class="copy-status" role="status" aria-live="polite">正在加载共享文本…</p>
      <div id="shared-text-list"></div>
      <section id="new-text" class="shared-text-item new-text" hidden>
        <h3>添加文本</h3><textarea id="new-text-value" aria-label="新共享文本" placeholder="输入或粘贴要共享的文本" rows="5"></textarea>
        <div class="text-actions"><button id="submit-text" class="button" type="button" disabled>提交文本</button><button id="cancel-text" class="button secondary" type="button">取消</button></div>
        <p id="new-text-status" class="copy-status" role="status" aria-live="polite"></p>
      </section></section><script src="/files.js" defer></script><script src="/copy.js" defer></script></main></body></html>"#));
    Bytes::from(html)
}

fn attachment_header(name: &str) -> HeaderValue {
    let fallback: String = name.chars().map(|ch| {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') { ch } else { '_' }
    }).collect();
    let encoded = utf8_percent_encode(name, NON_ALPHANUMERIC);
    HeaderValue::from_str(&format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"))
        .unwrap_or(HeaderValue::from_static("attachment; filename=\"download\""))
}

fn fixed_response(status: StatusCode, content_type: &'static str, bytes: Bytes, head: bool) -> Response<ShareBody> {
    let length = bytes.len();
    let body = if head { Bytes::new() } else { bytes };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, length)
        .body(Full::new(body).map_err(|error: Infallible| match error {}).boxed_unsync())
        .expect("static HTTP response headers are valid")
}

fn message(status: StatusCode, text: &'static str, head: bool) -> Response<ShareBody> {
    fixed_response(status, "text/plain; charset=utf-8", Bytes::from_static(text.as_bytes()), head)
}

fn json_response(status: StatusCode, value: Value, head: bool) -> Response<ShareBody> {
    fixed_response(status, "application/json; charset=utf-8", Bytes::from(value.to_string()), head)
}

fn parse_index(value: &str) -> Option<usize> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

fn valid_host(request: &Request<Incoming>, address: SocketAddr) -> bool {
    let hosts = request.headers().get_all(header::HOST);
    if hosts.iter().count() != 1 || request.uri().authority().is_some() || request.uri().scheme().is_some() {
        return false;
    }
    hosts.iter().next().and_then(|value| value.to_str().ok()).is_some_and(|host| {
        host == address.to_string() || (address.port() == 80 && host == address.ip().to_string())
    })
}

fn valid_write_origin(request: &Request<Incoming>, address: SocketAddr) -> bool {
    let origins = request.headers().get_all(header::ORIGIN);
    origins.iter().count() == 1 && origins.iter().next().and_then(|value| value.to_str().ok()).is_some_and(|origin| {
        origin == format!("http://{address}") || (address.port() == 80 && origin == format!("http://{}", address.ip()))
    })
}

struct TextWriteError {
    status: StatusCode,
    message: &'static str,
    item: Option<Value>,
}

impl TextWriteError {
    fn new(status: StatusCode, message: &'static str) -> Self {
        Self { status, message, item: None }
    }

    fn conflict(message: &'static str, item: Value) -> Self {
        Self { status: StatusCode::CONFLICT, message, item: Some(item) }
    }

    fn removed() -> Self {
        Self::new(StatusCode::GONE, "该文本已被共享方移除。")
    }

    fn payload(self) -> Value {
        json!({ "message": self.message, "item": self.item, "removed": self.status == StatusCode::GONE })
    }

    fn response(self) -> Response<ShareBody> {
        json_response(self.status, self.payload(), false)
    }
}

fn append_text(state: &mut TextState, request_id: &str, value: String) -> Result<(Value, bool), TextWriteError> {
    let hash: [u8; 32] = Sha256::digest(value.as_bytes()).into();
    for (id, item) in state.items.iter().enumerate() {
        let Some(text) = item else { continue };
        if let Some((key, previous_hash)) = &text.submitted {
            if key == request_id {
                if text.removed {
                    return Err(TextWriteError::removed());
                }
                if previous_hash == &hash {
                    return Ok((text.info(id), false));
                }
                return Err(TextWriteError::conflict("此前的提交已保存，当前输入尚未提交。", text.info(id)));
            }
        }
    }
    if value.is_empty() {
        return Err(TextWriteError::new(StatusCode::BAD_REQUEST, "请输入要共享的文本。"));
    }
    if state.items.len() >= MAX_TEXT_ITEMS || state.total_bytes() + value.len() > MAX_TEXT_TOTAL_BYTES {
        return Err(TextWriteError::new(StatusCode::PAYLOAD_TOO_LARGE, "共享文本已达到数量或总大小上限。"));
    }
    let id = state.items.len();
    let text = SharedText { revision: 1, value, submitted: Some((request_id.to_owned(), hash)), removed: false };
    let info = text.info(id);
    state.items.push(Some(text));
    Ok((info, true))
}

fn update_text(state: &mut TextState, id: usize, revision: u64, value: String) -> Result<(Value, bool), TextWriteError> {
    let Some(text) = state.items.get(id).and_then(Option::as_ref) else {
        return Err(TextWriteError::new(StatusCode::NOT_FOUND, "共享文本不存在。"));
    };
    if text.removed {
        return Err(TextWriteError::removed());
    }
    if text.value == value {
        return Ok((text.info(id), false));
    }
    if u64::from(text.revision) != revision {
        return Err(TextWriteError::conflict("此文本已被其他设备修改，请读取最新版后再保存。", text.info(id)));
    }
    if state.total_bytes() - text.value.len() + value.len() > MAX_TEXT_TOTAL_BYTES {
        return Err(TextWriteError::new(StatusCode::PAYLOAD_TOO_LARGE, "共享文本已达到总大小上限。"));
    }
    let text = state.items[id].as_mut().expect("text was checked");
    let Some(revision) = text.revision.checked_add(1) else {
        return Err(TextWriteError::new(StatusCode::CONFLICT, "文本版本已达到上限，请重新开始共享。"));
    };
    text.revision = revision;
    text.value = value;
    Ok((text.info(id), true))
}

async fn write_text(request: Request<Incoming>, data: &ShareData, id: Option<usize>) -> Response<ShareBody> {
    if !valid_write_origin(&request, data.address) {
        return message(StatusCode::FORBIDDEN, "请在当前共享页面内提交文本。", false);
    }
    if !request.headers().get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(';').next().unwrap_or_default().trim().eq_ignore_ascii_case("application/json"))
    {
        return message(StatusCode::UNSUPPORTED_MEDIA_TYPE, "仅支持 JSON 文本提交。", false);
    }
    let body = match tokio::time::timeout(Duration::from_secs(15), Limited::new(request.into_body(), MAX_TEXT_BODY_BYTES).collect()).await {
        Ok(Ok(body)) => body.to_bytes(),
        Ok(Err(error)) if error.is::<LengthLimitError>() => return message(StatusCode::PAYLOAD_TOO_LARGE, "提交内容过大。", false),
        Ok(Err(_)) => return message(StatusCode::BAD_REQUEST, "无法读取提交内容。", false),
        Err(_) => return message(StatusCode::REQUEST_TIMEOUT, "提交超时，请重试。", false),
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return message(StatusCode::BAD_REQUEST, "文本提交格式无效。", false);
    };
    if payload.get("session").and_then(Value::as_str) != Some(data.session.as_str()) {
        return json_response(StatusCode::CONFLICT, json!({ "stale": true, "message": "共享已重新启动，请重新打开共享链接。" }), false);
    }
    let Some(value) = payload.get("value").and_then(Value::as_str) else {
        return message(StatusCode::BAD_REQUEST, "文本内容无效。", false);
    };
    if value.len() > MAX_TEXT_BYTES {
        return message(StatusCode::PAYLOAD_TOO_LARGE, "单条文本最多 8 MiB。", false);
    }
    let result = {
        let Ok(mut state) = data.content.texts.lock() else {
            return message(StatusCode::INTERNAL_SERVER_ERROR, "无法访问共享文本。", false);
        };
        if data.cancel.is_cancelled() {
            return message(StatusCode::SERVICE_UNAVAILABLE, "共享正在停止。", false);
        }
        if let Some(id) = id {
            let Some(revision) = payload.get("revision").and_then(Value::as_u64) else {
                return message(StatusCode::BAD_REQUEST, "文本版本无效。", false);
            };
            update_text(&mut state, id, revision, value.to_owned())
        } else {
            let Some(request_id) = payload.get("requestId").and_then(Value::as_str)
                .filter(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())) else {
                return message(StatusCode::BAD_REQUEST, "提交编号无效。", false);
            };
            append_text(&mut state, request_id, value.to_owned())
        }
    };
    match result {
        Ok((item, changed)) => {
            if changed {
                let _ = data.on_text_changed.send(item.clone());
            }
            let status = if id.is_none() && changed { StatusCode::CREATED } else { StatusCode::OK };
            json_response(status, json!({ "item": item }), false)
        }
        Err(error) => error.response(),
    }
}

async fn download_file(request: Request<Incoming>, scope: tauri::fs::Scope, file: SharedFile) -> Response<ShareBody> {
    let head = request.method() == Method::HEAD;
    let checked_file = file.clone();
    let valid = tauri::async_runtime::spawn_blocking(move || {
        let resolved = scoped_file(&scope, &checked_file.original)?;
        let metadata = fs::metadata(&resolved).map_err(|error| error.to_string())?;
        if resolved != checked_file.resolved || metadata.len() != checked_file.size || metadata.modified().ok() != checked_file.modified {
            return Err("文件已发生变化。".to_owned());
        }
        Ok::<_, String>(resolved)
    }).await;
    let Ok(Ok(path)) = valid else {
        return message(StatusCode::CONFLICT, "文件已变化或不可访问，请让共享方重新开始共享。", head);
    };
    match ServeFile::new(path).try_call(request).await {
        Ok(response) => {
            let mut response = response.map(|body| body.boxed_unsync());
            if response.status().is_success() {
                response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
                response.headers_mut().insert(header::CONTENT_DISPOSITION, attachment_header(&file.name));
            }
            response
        }
        Err(_) => message(StatusCode::INTERNAL_SERVER_ERROR, "文件读取失败，请稍后重试。", head),
    }
}

async fn handle_request(request: Request<Incoming>, data: Arc<ShareData>) -> Response<ShareBody> {
    let head = request.method() == Method::HEAD;
    if !valid_host(&request, data.address) {
        return message(StatusCode::BAD_REQUEST, "请使用共享方提供的 IP 和端口访问。", head);
    }
    if request.method() == Method::POST {
        if request.uri().path() == "/api/files/upload" {
            return upload::receive_file(request, data).await;
        }
        if request.uri().path() == "/api/texts" {
            return write_text(request, &data, None).await;
        }
        if let Some(id) = request.uri().path().strip_prefix("/api/texts/").and_then(parse_index) {
            return write_text(request, &data, Some(id)).await;
        }
    }
    if request.method() != Method::GET && !head {
        let mut response = message(StatusCode::METHOD_NOT_ALLOWED, "仅支持浏览与下载。", head);
        response.headers_mut().insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
        return response;
    }
    if request.uri().path() == "/" {
        return fixed_response(StatusCode::OK, "text/html; charset=utf-8", data.page.clone(), head);
    }
    if request.uri().path() == "/copy.js" {
        return fixed_response(
            StatusCode::OK,
            "application/javascript; charset=utf-8",
            Bytes::from_static(include_bytes!("lan_share_copy.js")),
            head,
        );
    }
    if request.uri().path() == "/files.js" {
        return fixed_response(StatusCode::OK, "application/javascript; charset=utf-8", Bytes::from_static(include_bytes!("lan_share_files.js")), head);
    }
    if request.uri().path() == "/api/files" {
        return match data.content.files.public_snapshot() {
            Ok((version, items)) => json_response(StatusCode::OK, json!({ "session": data.session, "version": version, "items": items }), head),
            Err(_) => message(StatusCode::INTERNAL_SERVER_ERROR, "无法访问共享文件列表。", head),
        };
    }
    if let Some(id) = request.uri().path().strip_prefix("/api/files/upload/").filter(|id| upload::valid_upload_id(id)) {
        if request.uri().query() != Some(format!("session={}", data.session).as_str()) {
            return json_response(StatusCode::CONFLICT, json!({ "stale": true, "message": "共享已重新启动，请重新打开共享链接。" }), head);
        }
        return data.content.files.status_response(id, head);
    }
    if request.uri().path() == "/api/texts" {
        let Ok(state) = data.content.texts.lock() else {
            return message(StatusCode::INTERNAL_SERVER_ERROR, "无法访问共享文本。", head);
        };
        let snapshot = state.snapshot();
        drop(state);
        return json_response(StatusCode::OK, json!({ "session": data.session, "items": snapshot }), head);
    }
    if let Some(id) = request.uri().path().strip_prefix("/download/text/") {
        if request.uri().query().is_some_and(|query| query != format!("session={}", data.session)) {
            return message(StatusCode::CONFLICT, "共享已重新启动，请重新打开共享链接。", head);
        }
        let Ok(state) = data.content.texts.lock() else {
            return message(StatusCode::INTERNAL_SERVER_ERROR, "无法访问共享文本。", head);
        };
        let text = parse_index(id).and_then(|id| state.items.get(id).and_then(Option::as_ref).filter(|text| !text.removed).map(|text| (id, text.value.clone())));
        drop(state);
        if let Some((id, text)) = text {
            let mut response = fixed_response(StatusCode::OK, "text/plain; charset=utf-8", Bytes::from(text), head);
            response.headers_mut().insert(header::CONTENT_DISPOSITION, attachment_header(&format!("shared-text-{}.txt", id + 1)));
            return response;
        }
        return message(StatusCode::NOT_FOUND, "共享文本不存在。", head);
    }
    let Some(index) = request.uri().path().strip_prefix("/download/").and_then(parse_index) else {
        return message(StatusCode::NOT_FOUND, "共享内容不存在。", head);
    };
    if request.uri().query().is_some_and(|query| query != format!("session={}", data.session)) {
        return message(StatusCode::CONFLICT, "共享已重新启动，请重新打开共享链接。", head);
    }
    match data.content.files.get(index) {
        Ok(Some(file)) => download_file(request, data.scope.clone(), file).await,
        Ok(None) => message(StatusCode::NOT_FOUND, "共享文件不存在。", head),
        Err(_) => message(StatusCode::INTERNAL_SERVER_ERROR, "无法访问共享文件列表。", head),
    }
}

async fn serve_request(request: Request<Incoming>, data: Arc<ShareData>) -> Result<Response<ShareBody>, Infallible> {
    let mut response = handle_request(request, data).await;
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response.headers_mut().insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"));
    Ok(response)
}

async fn serve(listener: TcpListener, data: Arc<ShareData>, cancel: CancellationToken) -> Result<(), String> {
    let mut connections = JoinSet::new();
    let result = loop {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => break Ok(()),
            _ = connections.join_next(), if !connections.is_empty() => {},
            accepted = listener.accept(), if connections.len() < MAX_CONNECTIONS => {
                match accepted {
                    Ok((socket, _)) => {
                        let data = data.clone();
                        connections.spawn(async move {
                            let service = service_fn(move |request| serve_request(request, data.clone()));
                            let _ = http1::Builder::new()
                                .timer(TokioTimer::new())
                                .header_read_timeout(Duration::from_secs(15))
                                .keep_alive(false)
                                .serve_connection(TokioIo::new(socket), service)
                                .await;
                        });
                    }
                    Err(error) => break Err(error.to_string()),
                }
            }
        }
    };
    drop(listener);
    cancel.cancel();
    data.content.files.wait_idle().await;
    connections.shutdown().await;
    result
}

async fn bind_available_port(ip: Ipv4Addr, port: u16) -> Result<TcpListener, String> {
    for candidate in port..=u16::MAX {
        match TcpListener::bind((ip, candidate)).await {
            Ok(listener) => return Ok(listener),
            // Windows can return WSAEACCES for an exclusively bound or reserved port.
            Err(error) if error.kind() == io::ErrorKind::AddrInUse
                || (cfg!(windows) && error.raw_os_error() == Some(10013)) => {
                if (candidate - port) % 64 == 63 {
                    tokio::task::yield_now().await;
                }
            }
            Err(error) => return Err(format!("无法绑定端口 {candidate}，请检查网络地址和端口。 {error}")),
        }
    }
    Err(format!("端口 {port} 至 65535 均不可用，请修改端口后重试。"))
}

#[tauri::command]
pub async fn lan_share_start(
    webview: Webview,
    ip: Ipv4Addr,
    port: u16,
    paths: Vec<PathBuf>,
    texts: Vec<String>,
    on_ended: Channel<Value>,
    on_text_changed: Channel<Value>,
    on_file_received: Channel<Value>,
) -> Result<Value, String> {
    if port == 0 {
        return Err("请输入有效的端口（1—65535）。".into());
    }
    let scope = webview.fs_scope();
    let file_scope = scope.clone();
    let time = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let session = format!("{time:x}-{:x}", NEXT_SESSION.fetch_add(1, Ordering::Relaxed));
    let receive_dir = webview.path().download_dir().or_else(|_| webview.path().app_local_data_dir())
        .map_err(|error| error.to_string())?.join("开发工具箱共享接收").join(&session);
    let store_dir = receive_dir.clone();
    let content = tauri::async_runtime::spawn_blocking(move || -> Result<SharedContent, String> {
        if !lan_addresses()?.iter().any(|entry| entry.ip == ip) {
            return Err("本机地址不可用，请刷新后重新选择。".into());
        }
        let texts = Arc::new(Mutex::new(TextState::new(texts)?));
        let files = Arc::new(FileStore::new(prepare_files(&file_scope, paths)?, store_dir));
        Ok(SharedContent { files, texts })
    }).await.map_err(|error| error.to_string())??;
    let listener = bind_available_port(ip, port).await?;
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    let page = share_page(&session);
    let cancel = CancellationToken::new();
    let (done_tx, done_rx) = watch::channel(false);
    let registration = webview.state::<LanServiceRegistry>().register(session.clone(), cancel.clone(), done_rx.clone(), done_tx)?;
    let texts = content.texts.clone();
    let files = content.files.clone();
    let file_snapshot = files.desktop_snapshot()?;
    let text_snapshot = texts.lock().map_err(|_| "无法访问共享文本。")?.snapshot();
    let data = Arc::new(ShareData { address, scope, content, page, session, cancel: cancel.clone(), on_text_changed, on_file_received });
    let rid = webview.resources_table().add(ShareSession { cancel: cancel.clone(), done: done_rx, texts: texts.clone(), files: files.clone() });
    tauri::async_runtime::spawn(async move {
        let result = serve(listener, data, cancel).await;
        drop(registration);
        if let Err(error) = result {
            let final_texts = texts.lock().ok().map(|state| state.final_snapshot());
            let _ = on_ended.send(json!({ "error": error, "texts": final_texts, "fileSnapshot": files.desktop_snapshot().ok() }));
        }
    });
    Ok(json!({ "rid": rid, "url": format!("http://{address}/"), "port": address.port(), "receiveDir": receive_dir.to_string_lossy(), "fileSnapshot": file_snapshot, "texts": text_snapshot }))
}

#[tauri::command]
pub async fn lan_share_stop(webview: Webview, rid: ResourceId) -> Result<Value, String> {
    let session = webview.resources_table().get::<ShareSession>(rid).map_err(|error| error.to_string())?;
    session.cancel.cancel();
    wait_for_done(session.done.clone()).await;
    let texts = session.texts.lock().map_err(|_| "无法访问共享文本。")?.final_snapshot();
    let files = session.files.desktop_snapshot()?;
    webview.resources_table().close(rid).map_err(|error| error.to_string())?;
    Ok(json!({ "texts": texts, "fileSnapshot": files }))
}

#[tauri::command]
pub async fn lan_share_add_files(webview: Webview, rid: ResourceId, paths: Vec<PathBuf>) -> Result<Value, String> {
    let session = webview.resources_table().get::<ShareSession>(rid).map_err(|error| error.to_string())?;
    let scope = webview.fs_scope();
    tauri::async_runtime::spawn_blocking(move || {
        let files = prepare_files(&scope, paths)?;
        session.files.add_files(files, &session.cancel)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn lan_share_remove_files(webview: Webview, rid: ResourceId, id: Option<usize>) -> Result<Value, String> {
    let session = webview.resources_table().get::<ShareSession>(rid).map_err(|error| error.to_string())?;
    session.files.remove_files(id, &session.cancel)
}

#[tauri::command]
pub async fn lan_share_save_text(
    webview: Webview,
    rid: ResourceId,
    id: Option<usize>,
    revision: Option<u64>,
    request_id: Option<String>,
    value: String,
) -> Result<Value, Value> {
    if value.len() > MAX_TEXT_BYTES {
        return Err(json!({ "message": "单条文本最多 8 MiB。" }));
    }
    let session = webview.resources_table().get::<ShareSession>(rid).map_err(|error| json!({ "message": error.to_string() }))?;
    let mut state = session.texts.lock().map_err(|_| json!({ "message": "无法访问共享文本。" }))?;
    if session.cancel.is_cancelled() {
        return Err(json!({ "message": "共享正在停止。" }));
    }
    let result = if let Some(id) = id {
        let revision = revision.ok_or_else(|| json!({ "message": "文本版本无效。" }))?;
        update_text(&mut state, id, revision, value)
    } else {
        let request_id = request_id.as_deref().filter(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or_else(|| json!({ "message": "提交编号无效。" }))?;
        append_text(&mut state, request_id, value)
    };
    result.map(|(item, _)| item).map_err(TextWriteError::payload)
}

#[tauri::command]
pub async fn lan_share_remove_texts(webview: Webview, rid: ResourceId, id: Option<usize>) -> Result<Vec<Value>, String> {
    let session = webview.resources_table().get::<ShareSession>(rid).map_err(|error| error.to_string())?;
    let mut state = session.texts.lock().map_err(|_| "无法访问共享文本。")?;
    if session.cancel.is_cancelled() {
        return Err("共享正在停止。".into());
    }
    Ok(state.remove(id))
}

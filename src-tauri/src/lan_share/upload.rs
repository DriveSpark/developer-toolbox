use super::{
    file_info, json_response, message, prepare_file, valid_write_origin, ShareBody, ShareData,
    SharedFile,
};
use http_body_util::BodyExt;
use hyper::{body::Incoming, header, Request, Response, StatusCode};
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::{NamedTempFile, TempPath};
use tokio::{fs::File, io::AsyncWriteExt, sync::Notify};
use tokio_util::sync::CancellationToken;

const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_RECEIVED_BYTES: u64 = 10 * 1024 * 1024 * 1024;
const MAX_UPLOADS: usize = 4;
const MAX_RECEIVED_FILES: usize = 1000;

struct CompletedUpload {
    index: usize,
    name: String,
    size: u64,
}

struct FileState {
    files: Vec<Option<SharedFile>>,
    version: u64,
    pending: HashMap<String, u64>,
    completed: HashMap<String, CompletedUpload>,
    received_bytes: u64,
}

pub(super) struct FileStore {
    state: Mutex<FileState>,
    idle: Notify,
    receive_dir: PathBuf,
    directory: Mutex<Option<PathBuf>>,
}

fn public_info(file: &SharedFile, id: usize) -> Value {
    json!({ "id": id, "name": file.name, "size": file.size })
}

impl FileState {
    fn public_items(&self) -> Vec<Value> {
        self.files.iter().enumerate().filter_map(|(id, file)| file.as_ref().map(|file| public_info(file, id))).collect()
    }

    fn desktop_snapshot(&self) -> Value {
        let files: Vec<_> = self.files.iter().enumerate().filter_map(|(id, file)| {
            file.as_ref().map(|file| {
                let mut info = file_info(file.clone());
                info["id"] = json!(id);
                info
            })
        }).collect();
        json!({ "version": self.version, "files": files })
    }

    fn receipt(&self, id: usize) -> Option<Value> {
        self.files.get(id).and_then(Option::as_ref).map(|file| {
            json!({ "item": public_info(file, id), "version": self.version, "items": self.public_items() })
        })
    }
}

impl FileStore {
    pub(super) fn new(files: Vec<SharedFile>, receive_dir: PathBuf) -> Self {
        Self {
            state: Mutex::new(FileState {
                files: files.into_iter().map(Some).collect(),
                version: 0,
                pending: HashMap::new(),
                completed: HashMap::new(),
                received_bytes: 0,
            }),
            idle: Notify::new(),
            receive_dir,
            directory: Mutex::new(None),
        }
    }

    pub(super) fn public_snapshot(&self) -> Result<(u64, Vec<Value>), String> {
        let state = self.state.lock().map_err(|_| "无法访问共享文件列表。")?;
        Ok((state.version, state.public_items()))
    }

    pub(super) fn desktop_snapshot(&self) -> Result<Value, String> {
        let state = self.state.lock().map_err(|_| "无法访问共享文件列表。")?;
        Ok(state.desktop_snapshot())
    }

    pub(super) fn get(&self, id: usize) -> Result<Option<SharedFile>, String> {
        let state = self.state.lock().map_err(|_| "无法访问共享文件列表。")?;
        Ok(state.files.get(id).and_then(Option::as_ref).cloned())
    }

    pub(super) fn add_files(&self, files: Vec<SharedFile>, cancel: &CancellationToken) -> Result<Value, String> {
        let mut state = self.state.lock().map_err(|_| "无法访问共享文件列表。")?;
        if cancel.is_cancelled() {
            return Err("共享正在停止。".into());
        }
        let mut added = 0;
        for file in files {
            if !state.files.iter().flatten().any(|entry| entry.original == file.original) {
                state.files.push(Some(file));
                added += 1;
            }
        }
        if added > 0 {
            state.version += 1;
        }
        let mut snapshot = state.desktop_snapshot();
        snapshot["added"] = json!(added);
        Ok(snapshot)
    }

    pub(super) fn remove_files(&self, id: Option<usize>, cancel: &CancellationToken) -> Result<Value, String> {
        let mut state = self.state.lock().map_err(|_| "无法访问共享文件列表。")?;
        if cancel.is_cancelled() {
            return Err("共享正在停止。".into());
        }
        let changed = if let Some(id) = id {
            state.files.get_mut(id).and_then(Option::take).is_some()
        } else {
            let mut changed = false;
            for file in &mut state.files {
                changed |= file.take().is_some();
            }
            changed
        };
        if changed {
            state.version += 1;
        }
        Ok(state.desktop_snapshot())
    }

    pub(super) async fn wait_idle(&self) {
        loop {
            let notified = self.idle.notified();
            if self.state.lock().map(|state| state.pending.is_empty()).unwrap_or(true) {
                return;
            }
            notified.await;
        }
    }

    fn new_temp_file(&self) -> Result<NamedTempFile, String> {
        let mut directory = self.directory.lock().map_err(|_| "无法访问接收目录。")?;
        if directory.is_none() {
            let parent = self.receive_dir.parent().ok_or("无效的接收目录。")?;
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            let resolved_parent = fs::canonicalize(parent).map_err(|error| error.to_string())?;
            fs::create_dir(&self.receive_dir).map_err(|error| error.to_string())?;
            let resolved = fs::canonicalize(&self.receive_dir).map_err(|error| error.to_string())?;
            if resolved.parent() != Some(resolved_parent.as_path()) {
                return Err("接收目录位置无效。".into());
            }
            *directory = Some(resolved);
        }
        let resolved = fs::canonicalize(&self.receive_dir).map_err(|error| error.to_string())?;
        if directory.as_ref() != Some(&resolved) {
            return Err("接收目录已发生变化。".into());
        }
        tempfile::Builder::new()
            .prefix(".upload-")
            .suffix(".part")
            .tempfile_in(&self.receive_dir)
            .map_err(|error| error.to_string())
    }

    fn reserve(self: &Arc<Self>, meta: &UploadMeta, cancel: &CancellationToken) -> Result<Reservation, Response<ShareBody>> {
        let Ok(mut state) = self.state.lock() else {
            return Err(message(StatusCode::INTERNAL_SERVER_ERROR, "无法访问共享文件列表。", false));
        };
        if cancel.is_cancelled() {
            return Err(message(StatusCode::SERVICE_UNAVAILABLE, "共享正在停止。", false));
        }
        if let Some(record) = state.completed.get(&meta.id) {
            if record.name != meta.name || record.size != meta.size {
                return Err(message(StatusCode::CONFLICT, "该上传编号已用于其他文件。", false));
            }
            return state.receipt(record.index).map(Reservation::Existing).ok_or_else(|| {
                message(StatusCode::GONE, "文件已被共享方移除。", false)
            });
        }
        if state.pending.contains_key(&meta.id) {
            return Err(message(StatusCode::CONFLICT, "该文件仍在上传，请稍后重试。", false));
        }
        if state.pending.len() >= MAX_UPLOADS {
            return Err(message(StatusCode::TOO_MANY_REQUESTS, "当前上传任务较多，请稍后重试。", false));
        }
        let reserved: u64 = state.pending.values().copied().sum();
        if state.completed.len() + state.pending.len() >= MAX_RECEIVED_FILES
            || state.received_bytes + reserved + meta.size > MAX_RECEIVED_BYTES
        {
            return Err(message(StatusCode::PAYLOAD_TOO_LARGE, "本次共享已达到接收文件数量或大小上限。", false));
        }
        state.pending.insert(meta.id.clone(), meta.size);
        Ok(Reservation::New(UploadLease { store: self.clone(), id: meta.id.clone() }))
    }

    pub(super) fn status_response(&self, id: &str, head: bool) -> Response<ShareBody> {
        let Ok(state) = self.state.lock() else {
            return message(StatusCode::INTERNAL_SERVER_ERROR, "无法访问共享文件列表。", head);
        };
        if let Some(record) = state.completed.get(id) {
            return match state.receipt(record.index) {
                Some(receipt) => json_response(StatusCode::OK, receipt, head),
                None => message(StatusCode::GONE, "文件已被共享方移除。", head),
            };
        }
        if state.pending.contains_key(id) {
            return message(StatusCode::CONFLICT, "该文件仍在上传，请稍后重试。", head);
        }
        message(StatusCode::NOT_FOUND, "尚未收到该文件。", head)
    }
}

struct UploadMeta {
    id: String,
    name: String,
    size: u64,
}

enum Reservation {
    Existing(Value),
    New(UploadLease),
}

struct UploadLease {
    store: Arc<FileStore>,
    id: String,
}

impl UploadLease {
    fn commit(&self, meta: UploadMeta, file: SharedFile) -> Result<(Value, Value), String> {
        let mut state = self.store.state.lock().map_err(|_| "无法访问共享文件列表。")?;
        let index = state.files.len();
        let item = public_info(&file, index);
        state.files.push(Some(file));
        state.version += 1;
        state.received_bytes += meta.size;
        state.completed.insert(meta.id, CompletedUpload { index, name: meta.name, size: meta.size });
        Ok((json!({ "item": item, "version": state.version, "items": state.public_items() }), state.desktop_snapshot()))
    }
}

impl Drop for UploadLease {
    fn drop(&mut self) {
        if let Ok(mut state) = self.store.state.lock() {
            state.pending.remove(&self.id);
        }
        self.store.idle.notify_one();
    }
}

fn single_header<'a>(request: &'a Request<Incoming>, name: &str) -> Option<&'a str> {
    let headers = request.headers().get_all(name);
    if headers.iter().count() != 1 {
        return None;
    }
    headers.iter().next()?.to_str().ok()
}

pub(super) fn valid_upload_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn decode_filename(encoded: &str) -> Option<String> {
    if encoded.len() > 1024 {
        return None;
    }
    let bytes = encoded.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() || !bytes[index + 1].is_ascii_hexdigit() || !bytes[index + 2].is_ascii_hexdigit() {
                return None;
            }
            index += 3;
        } else {
            index += 1;
        }
    }
    let name = percent_decode_str(encoded).decode_utf8().ok()?.into_owned();
    if name.is_empty() || name.len() > 220 || name.encode_utf16().count() > 180
        || name == "." || name == ".." || name.ends_with(['.', ' '])
        || name.chars().any(|ch| ch.is_control() || matches!(ch, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return None;
    }
    let stem = name.split('.').next()?.trim_end().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ["COM", "LPT"].iter().any(|prefix| stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        }));
    (!reserved).then_some(name)
}

fn metadata(request: &Request<Incoming>, data: &ShareData) -> Result<UploadMeta, Response<ShareBody>> {
    if !valid_write_origin(request, data.address) {
        return Err(message(StatusCode::FORBIDDEN, "请在当前共享页面内上传文件。", false));
    }
    if single_header(request, "x-share-session") != Some(data.session.as_str()) {
        return Err(json_response(StatusCode::CONFLICT, json!({ "stale": true, "message": "共享已重新启动，请重新打开共享链接。" }), false));
    }
    if !single_header(request, "content-type").is_some_and(|value| value.eq_ignore_ascii_case("application/octet-stream")) {
        return Err(message(StatusCode::UNSUPPORTED_MEDIA_TYPE, "仅支持原始文件上传。", false));
    }
    let Some(id) = single_header(request, "x-upload-id").filter(|id| valid_upload_id(id)) else {
        return Err(message(StatusCode::BAD_REQUEST, "上传编号无效。", false));
    };
    let Some(name) = single_header(request, "x-file-name").and_then(decode_filename) else {
        return Err(message(StatusCode::BAD_REQUEST, "文件名无效或过长，请重命名后重试。", false));
    };
    let Some(size) = single_header(request, "x-file-size").and_then(|value| value.parse::<u64>().ok()) else {
        return Err(message(StatusCode::BAD_REQUEST, "文件大小无效。", false));
    };
    if size > MAX_FILE_BYTES {
        return Err(message(StatusCode::PAYLOAD_TOO_LARGE, "单个文件最大支持 2 GiB。", false));
    }
    if request.headers().contains_key(header::CONTENT_LENGTH)
        && single_header(request, "content-length").and_then(|value| value.parse::<u64>().ok()) != Some(size)
    {
        return Err(message(StatusCode::BAD_REQUEST, "文件大小与上传内容不匹配。", false));
    }
    Ok(UploadMeta { id: id.to_owned(), name, size })
}

type UploadError = (StatusCode, &'static str);

async fn stream_file(body: &mut Incoming, file: &mut File, size: u64, cancel: &CancellationToken) -> Result<(), UploadError> {
    let mut written = 0u64;
    loop {
        let frame = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err((StatusCode::SERVICE_UNAVAILABLE, "上传已取消。")),
            result = tokio::time::timeout(Duration::from_secs(45), body.frame()) => result,
        };
        match frame {
            Ok(Some(Ok(frame))) => {
                if let Ok(chunk) = frame.into_data() {
                    written = written.checked_add(chunk.len() as u64)
                        .filter(|total| *total <= size)
                        .ok_or((StatusCode::BAD_REQUEST, "上传内容超出声明的文件大小。"))?;
                    file.write_all(&chunk).await.map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "写入文件失败，请检查电脑磁盘空间。"))?;
                }
            }
            Ok(None) if written == size => return Ok(()),
            Ok(None) | Ok(Some(Err(_))) => return Err((StatusCode::BAD_REQUEST, "文件上传中断或长度不完整。")),
            Err(_) => return Err((StatusCode::REQUEST_TIMEOUT, "上传超时，请重试。")),
        }
    }
}

fn collision_name(name: &str, number: usize) -> String {
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|stem| stem.to_str()).unwrap_or(name);
    match path.extension().and_then(|extension| extension.to_str()) {
        Some(extension) => format!("{stem} ({number}).{extension}"),
        None => format!("{stem} ({number})"),
    }
}

fn persist_file(mut temp: TempPath, dir: &Path, name: &str, scope: &tauri::fs::Scope) -> Result<SharedFile, &'static str> {
    for number in 1..=MAX_RECEIVED_FILES + 1 {
        let filename = if number == 1 { name.to_owned() } else { collision_name(name, number) };
        let target = dir.join(filename);
        match temp.persist_noclobber(&target) {
            Ok(()) => {
                let result = scope.allow_file(&target).map_err(|error| error.to_string())
                    .and_then(|_| prepare_file(scope, target.clone()));
                return match result {
                    Ok(file) => Ok(file),
                    Err(_) => {
                        if fs::remove_file(&target).is_err() {
                            Err("文件已保存，但无法加入共享列表。请检查电脑端接收目录。")
                        } else {
                            Err("无法将收到的文件加入共享列表，请重新上传。")
                        }
                    }
                };
            }
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => temp = error.path,
            Err(_) => return Err("无法保存收到的文件，请检查接收目录。"),
        }
    }
    Err("同名文件过多，请重命名后上传。")
}

fn discard_temp(temp: TempPath, error: UploadError) -> Response<ShareBody> {
    if temp.close().is_err() {
        return message(StatusCode::INTERNAL_SERVER_ERROR, "上传未完成，临时文件清理失败，请检查电脑端接收目录。", false);
    }
    message(error.0, error.1, false)
}

async fn upload_worker(mut body: Incoming, data: Arc<ShareData>, meta: UploadMeta, lease: UploadLease, cancel: CancellationToken) -> Response<ShareBody> {
    let store = lease.store.clone();
    let prepared = tauri::async_runtime::spawn_blocking(move || store.new_temp_file()).await;
    let Ok(Ok(temp)) = prepared else {
        return message(StatusCode::INTERNAL_SERVER_ERROR, "无法创建接收文件，请检查电脑端接收目录和磁盘空间。", false);
    };
    let (file, temp) = temp.into_parts();
    let mut file = File::from_std(file);
    let result = stream_file(&mut body, &mut file, meta.size, &cancel).await;
    let flushed = file.flush().await;
    drop(file.into_std().await);
    if let Err(error) = result {
        return discard_temp(temp, error);
    }
    if flushed.is_err() {
        return discard_temp(temp, (StatusCode::INTERNAL_SERVER_ERROR, "写入文件失败，请检查电脑磁盘空间。"));
    }
    if cancel.is_cancelled() {
        return discard_temp(temp, (StatusCode::SERVICE_UNAVAILABLE, "上传已取消。"));
    }
    let dir = lease.store.receive_dir.clone();
    let name = meta.name.clone();
    let scope = data.scope.clone();
    let persisted = tauri::async_runtime::spawn_blocking(move || persist_file(temp, &dir, &name, &scope)).await;
    let file = match persisted {
        Ok(Ok(file)) => file,
        Ok(Err(error)) => return message(StatusCode::INTERNAL_SERVER_ERROR, error, false),
        Err(_) => return message(StatusCode::INTERNAL_SERVER_ERROR, "保存文件失败，请检查电脑端接收目录。", false),
    };
    let path = file.original.clone();
    match lease.commit(meta, file) {
        Ok((receipt, desktop)) => {
            let _ = data.on_file_received.send(desktop);
            json_response(StatusCode::CREATED, receipt, false)
        }
        Err(_) => {
            let _ = fs::remove_file(path);
            message(StatusCode::INTERNAL_SERVER_ERROR, "无法将收到的文件加入共享列表。", false)
        }
    }
}

pub(super) async fn receive_file(request: Request<Incoming>, data: Arc<ShareData>) -> Response<ShareBody> {
    let meta = match metadata(&request, &data) {
        Ok(meta) => meta,
        Err(response) => return response,
    };
    let lease = match data.content.files.reserve(&meta, &data.cancel) {
        Ok(Reservation::Existing(receipt)) => return json_response(StatusCode::OK, receipt, false),
        Ok(Reservation::New(lease)) => lease,
        Err(response) => return response,
    };
    let cancel = data.cancel.child_token();
    let _guard = cancel.clone().drop_guard();
    // The worker owns the temporary file even if Hyper drops the request future.
    match tokio::spawn(upload_worker(request.into_body(), data, meta, lease, cancel)).await {
        Ok(response) => response,
        Err(_) => message(StatusCode::INTERNAL_SERVER_ERROR, "文件上传失败，请重试。", false),
    }
}

use md5::Md5;
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::{
    ipc::Channel, DragDropEvent, Emitter, Manager, Resource, ResourceId, Webview, Window, WindowEvent,
};
use tauri_plugin_fs::FsExt;

const CHUNK_SIZE: usize = 4 * 1024 * 1024;

pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, position }) = event {
        let allowed = paths.len() == 1
            && paths[0].to_str().is_some()
            && paths[0].is_file()
            && window.fs_scope().allow_file(&paths[0]).is_ok();
        let paths: Vec<_> = paths.iter().map(|path| path.to_string_lossy()).collect();
        let _ = window.emit(
            "checksum-file-drop",
            json!({ "paths": paths, "position": { "x": position.x, "y": position.y }, "allowed": allowed }),
        );
    }
}

fn scoped_file(scope: &tauri::fs::Scope, path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() || !scope.is_allowed(path) {
        return Err("请选择或拖入可访问的单个文件。".into());
    }
    let path = fs::canonicalize(path).map_err(|error| error.to_string())?;
    if !scope.is_allowed(&path) {
        return Err("无法访问该文件，请重新选择。".into());
    }
    if !fs::metadata(&path)
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("请选择普通文件，暂不支持文件夹。".into());
    }
    Ok(path)
}

#[tauri::command]
pub async fn checksum_file_info(webview: Webview, path: PathBuf) -> Result<Value, String> {
    let scope = webview.fs_scope();
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = scoped_file(&scope, &path)?;
        let metadata = fs::metadata(resolved).map_err(|error| error.to_string())?;
        let name = path
            .file_name()
            .unwrap_or(path.as_os_str())
            .to_string_lossy();
        Ok(json!({ "name": name, "size": metadata.len() }))
    })
    .await
    .map_err(|error| error.to_string())?
}

struct ChecksumJob {
    path: PathBuf,
    started: AtomicBool,
    cancelled: AtomicBool,
}

impl Resource for ChecksumJob {
    fn close(self: Arc<Self>) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
pub fn checksum_create_job(webview: Webview, path: PathBuf) -> ResourceId {
    webview.resources_table().add(ChecksumJob {
        path,
        started: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
    })
}

fn check_cancelled(job: &ChecksumJob) -> Result<(), String> {
    if job.cancelled.load(Ordering::Relaxed) {
        Err("已取消计算。".into())
    } else {
        Ok(())
    }
}

fn hash_file<D: Digest>(
    job: &ChecksumJob,
    path: &Path,
    progress: &Channel<Value>,
) -> Result<String, String> {
    check_cancelled(job)?;
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let before = file.metadata().map_err(|error| error.to_string())?;
    if !before.is_file() {
        return Err("请选择普通文件。".into());
    }
    let total = before.len();
    let mut loaded = 0u64;
    let mut buffer = vec![0u8; CHUNK_SIZE];
    let mut hasher = D::new();
    let mut last_progress = Instant::now();
    progress
        .send(json!({ "loaded": loaded, "total": total }))
        .map_err(|error| error.to_string())?;
    while loaded < total {
        check_cancelled(job)?;
        let remaining = (total - loaded).min(CHUNK_SIZE as u64) as usize;
        let read = match file.read(&mut buffer[..remaining]) {
            Ok(0) => return Err("文件长度已发生变化，请重新计算。".into()),
            Ok(read) => read,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.to_string()),
        };
        hasher.update(&buffer[..read]);
        loaded += read as u64;
        if loaded == total || last_progress.elapsed() >= Duration::from_millis(100) {
            progress
                .send(json!({ "loaded": loaded, "total": total }))
                .map_err(|error| error.to_string())?;
            last_progress = Instant::now();
        }
    }
    check_cancelled(job)?;
    let after = file.metadata().map_err(|error| error.to_string())?;
    if after.len() != total || before.modified().ok() != after.modified().ok() {
        return Err("文件在计算过程中发生变化，请重新计算。".into());
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

#[tauri::command]
pub async fn checksum_run_job(
    webview: Webview,
    rid: ResourceId,
    algorithm: String,
    on_progress: Channel<Value>,
) -> Result<String, String> {
    let job = webview
        .resources_table()
        .get::<ChecksumJob>(rid)
        .map_err(|error| error.to_string())?;
    if job.started.swap(true, Ordering::Relaxed) {
        return Err("该校验任务已启动。".into());
    }
    let scope = webview.fs_scope();
    tauri::async_runtime::spawn_blocking(move || {
        check_cancelled(&job)?;
        let path = scoped_file(&scope, &job.path)?;
        match algorithm.as_str() {
            "md5" => hash_file::<Md5>(&job, &path, &on_progress),
            "sha1" => hash_file::<Sha1>(&job, &path, &on_progress),
            "sha256" => hash_file::<Sha256>(&job, &path, &on_progress),
            "sha512" => hash_file::<Sha512>(&job, &path, &on_progress),
            _ => Err("无效的校验算法。".into()),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

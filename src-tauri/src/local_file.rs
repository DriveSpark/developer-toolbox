use std::{
    fs,
    path::{Path, PathBuf},
};

pub(crate) fn scoped_file(scope: &tauri::fs::Scope, path: &Path) -> Result<PathBuf, String> {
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

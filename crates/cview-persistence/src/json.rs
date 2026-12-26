//! 키 정렬 JSON 인코딩 보조.
//!
//! 원본: Swift `JSONEncoder.outputFormatting = [.sortedKeys]` 를 쓰던 자리
//! (`DataStore.swift` `saveSetting`, `SettingsStore.swift` `encodeAllDomains`,
//! `UserRecordFile.swift` `encode`, `SettingsSnapshotFile.swift` `write`).
//! 같은 값은 항상 같은 바이트가 나와야 같은 값 가드가 걸린다. `serde_json` 의 `preserve_order`
//! 기능이 켜져도 정렬이 유지되도록 객체를 키 순서대로 다시 만든다.

use serde::Serialize;
use serde_json::{Map, Value};

/// 객체 키를 재귀적으로 정렬한 값.
pub fn sorted_value(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(String, Value)> = map.into_iter().collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            let mut out = Map::new();
            for (k, v) in entries {
                out.insert(k, sorted_value(v));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sorted_value).collect()),
        other => other,
    }
}

/// 키 정렬 압축 JSON 바이트.
pub fn to_sorted_vec<T: Serialize + ?Sized>(value: &T) -> serde_json::Result<Vec<u8>> {
    serde_json::to_vec(&sorted_value(serde_json::to_value(value)?))
}

/// 키 정렬 pretty JSON 바이트.
pub fn to_sorted_vec_pretty<T: Serialize + ?Sized>(value: &T) -> serde_json::Result<Vec<u8>> {
    serde_json::to_vec_pretty(&sorted_value(serde_json::to_value(value)?))
}

/// 이 사용자만 읽고 쓰게 한다(폴더 0700, 파일 0600). 권한을 지원하지 않는 디스크도 있어 실패해도 이어 간다. Windows 는 사용자
/// 폴더의 권한을 물려받아 할 일이 없다.
pub(crate) fn restrict_to_owner(path: &std::path::Path, directory: bool) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if directory { 0o700 } else { 0o600 };
        if let Err(e) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
            && e.kind() != std::io::ErrorKind::NotFound
        {
            tracing::debug!("파일 권한을 좁히지 못했습니다: {e}");
        }
    }
    #[cfg(not(unix))]
    let _ = (path, directory);
}

/// 임시 파일에 쓴 뒤 rename 하는 원자적 쓰기(Swift `Data.write(to:options:.atomic)`). 설정·기록이라 이 사용자만 읽게 만든다.
pub fn write_atomic(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."));
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let tmp = dir.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn atomic_files_are_private_even_when_replacing_an_open_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.json");
        std::fs::write(&path, b"old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        super::write_atomic(&path, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

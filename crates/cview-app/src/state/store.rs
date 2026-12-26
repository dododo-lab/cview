//! 데이터 스토어 경로·열기 — 손상 파일 복구(백업 되돌리기·옆으로 옮기기)와 되돌린 뒤 설정 미러 우선.

use std::path::{Path, PathBuf};

use cview_persistence::DataStore;

use super::{SETTINGS_SNAPSHOT_FILE_NAME, STORE_FILE_NAME};

/// 스토어 경로.
pub fn store_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STORE_FILE_NAME)
}

/// 스토어 열기 — 사전 점검·업그레이드 전 백업·열기 기록(store-health.json)이 붙은 경로로 연다.
/// 파일이 손상돼 열리지 않으면(예전엔 매번 저장 없이 실행) 최신 백업으로 되돌리고, 백업이 없으면 손상 파일을
/// `.corrupt-<시각>` 으로 옮겨 두고 새로 시작한다. 지우지는 않는다. 손상이 아닌 오류(잠김 등)는 저장 없이 실행.
pub(super) fn open_store(data_dir: &Path) -> Option<DataStore> {
    use cview_persistence::store_backup::StoreBackup;
    use cview_persistence::store_open_health::StoreOpenHealthRecorder;
    let path = store_path(data_dir);
    let health = StoreOpenHealthRecorder::new(data_dir.join(StoreOpenHealthRecorder::FILE_NAME));
    let backup = StoreBackup::new(&path);
    let build = env!("CARGO_PKG_VERSION");
    let existed = path.exists();
    let error = match DataStore::create_container_at(&path, &health, &backup, build) {
        Ok(store) => {
            if !existed {
                renew_archive_scope(&store);
            }
            return Some(store);
        }
        Err(e) => e,
    };
    let message = error.to_string().to_lowercase();
    let corrupt = [
        "not a database",
        "malformed",
        "corrupt",
        "file is encrypted",
    ]
    .iter()
    .any(|k| message.contains(k));
    if !corrupt {
        tracing::error!("데이터 스토어를 열지 못했습니다 — 저장 없이 실행: {error}");
        return None;
    }
    if let Some(latest) = backup.list().into_iter().next() {
        match backup.restore(&latest) {
            Ok(()) => {
                tracing::warn!("손상된 스토어를 백업 {} 으로 되돌렸습니다", latest.id);
                if let Ok(store) = DataStore::open(&path) {
                    renew_archive_scope(&store);
                    prefer_settings_mirror_after_restore(&store, data_dir);
                    return Some(store);
                }
            }
            Err(e) => tracing::error!("백업 복원 실패: {e:?}"),
        }
    }
    // 백업이 없거나 복원도 열리지 않으면 손상 파일을 옆으로 옮기고 새로 시작한다.
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    for name in backup.store_file_names() {
        let file = path.with_file_name(&name);
        if file.exists() {
            let _ = std::fs::rename(
                &file,
                path.with_file_name(format!("{name}.corrupt-{stamp}")),
            );
        }
    }
    match DataStore::open(&path) {
        Ok(store) => {
            tracing::warn!("손상된 스토어를 .corrupt-{stamp} 로 옮기고 새로 시작합니다");
            renew_archive_scope(&store);
            Some(store)
        }
        Err(e) => {
            tracing::error!("데이터 스토어를 열지 못했습니다 — 저장 없이 실행: {e}");
            None
        }
    }
}

/// 새로 만들었거나 백업에서 되돌린 스토어는 서버 보관본에 따로 쌓는다 — 잃어버린 스토어의 보관본을 덮거나 지우지 않게.
fn renew_archive_scope(store: &DataStore) {
    if let Err(e) = store.renew_archive_scope() {
        tracing::error!("새 스토어의 서버 보관 구역을 정하지 못했습니다: {e}");
    }
}

/// 백업으로 되돌린 스토어의 설정을 미러(`settings.json`)로 덮는다.
///
/// 백업은 업그레이드 직전이나 사용자가 "지금 백업"을 누른 때의 것이라 대개 몇 주 묵었다. 미러는 설정을
/// 저장할 때마다 함께 쓴다. 예전엔 백업이 설정 행을 되살려 미러 복원(빈 스토어일 때만)을 건너뛰었다.
/// 그래서 백업 뒤에 바꾼 설정이 조용히 옛 값으로 돌아갔고, 다음 저장이 미러까지 옛 값으로 덮어 영영 잃었다.
fn prefer_settings_mirror_after_restore(store: &DataStore, data_dir: &Path) {
    let mirror = cview_persistence::SettingsSnapshotFile::read(Some(
        &data_dir.join(SETTINGS_SNAPSHOT_FILE_NAME),
    ));
    let Some(mirror) = mirror.filter(|m| !m.is_empty()) else {
        return;
    };
    match store.save_settings(&mirror) {
        Ok(()) => tracing::warn!(
            "되돌린 백업의 설정을 최신 미러로 덮었습니다({}개 도메인)",
            mirror.len()
        ),
        Err(e) => tracing::error!("미러 설정을 되돌린 스토어에 쓰지 못했습니다: {e}"),
    }
}

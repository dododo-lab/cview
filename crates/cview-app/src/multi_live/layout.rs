//! 레이아웃 저장([`FileLayoutPrefsStore`])과 레이아웃 이름·포커스 요청 정리.

use cview_app_core::viewmodels::multi_live::layout::LayoutPrefsStore;
use cview_app_core::viewmodels::multi_live::{
    MultiLiveFocusDirection, MultiLiveGridLayoutMode, MultiLiveLayoutRatios,
};

// MARK: - 레이아웃 저장

/// 마지막 레이아웃(모드·비율·포커스 방향)을 데이터 폴더의 JSON 파일로 둔다
/// (Swift UserDefaults `multiLiveLayoutPrefs`).
pub struct FileLayoutPrefsStore {
    dir: std::path::PathBuf,
}

impl FileLayoutPrefsStore {
    pub fn new(dir: impl Into<std::path::PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    fn path(&self, key: &str) -> std::path::PathBuf {
        let safe: String = key
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        self.dir.join(format!("{safe}.json"))
    }
}

impl LayoutPrefsStore for FileLayoutPrefsStore {
    fn get(&self, key: &str) -> Option<Vec<u8>> {
        std::fs::read(self.path(key)).ok()
    }
    fn set(&self, key: &str, data: Vec<u8>) {
        // 원자적으로(임시 파일 + 이름 바꾸기) — 쓰는 중 앱이 죽어도 배치 파일이 잘리지 않게.
        if let Err(e) = cview_persistence::json::write_atomic(&self.path(key), &data) {
            tracing::warn!("멀티라이브 레이아웃 저장 실패: {e}");
        }
    }
}

/// 포커스 레이아웃 변경 요청을 정리한다 — 방향은 알려진 값만, 비율은 허용 범위로 자른다.
pub fn focus_layout_update(
    direction: Option<&str>,
    ratio: Option<f64>,
) -> (Option<MultiLiveFocusDirection>, Option<f64>) {
    (
        direction.and_then(MultiLiveFocusDirection::from_raw),
        ratio
            .filter(|r| r.is_finite())
            .map(MultiLiveLayoutRatios::clamped_focus),
    )
}

/// 레이아웃 이름 ↔ 모드.
pub fn layout_name(mode: MultiLiveGridLayoutMode) -> &'static str {
    match mode {
        MultiLiveGridLayoutMode::Focus => "focus",
        MultiLiveGridLayoutMode::Custom => "custom",
        MultiLiveGridLayoutMode::Preset => "grid",
    }
}

pub fn layout_from_name(name: &str) -> Option<MultiLiveGridLayoutMode> {
    match name {
        "focus" => Some(MultiLiveGridLayoutMode::Focus),
        "grid" => Some(MultiLiveGridLayoutMode::Preset),
        "custom" => Some(MultiLiveGridLayoutMode::Custom),
        _ => None,
    }
}

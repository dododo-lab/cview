//! (Windows) NSIS 설치 파일을 조작 없는 모드로 실행한다.

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

use crate::commands::CommandError;

const DETACHED_PROCESS: u32 = 0x0000_0008;

/// Tauri NSIS 설치 파일: `/P` 진행 창만 · `/R` 설치 후 다시 실행 · `/UPDATE` 바로 가기·자동 시작 유지.
/// 설치 파일이 실행 중인 CView 를 닫고 설치한다.
pub fn launch_installer(installer: &Path) -> Result<(), CommandError> {
    Command::new(installer)
        .args(["/P", "/R", "/UPDATE"])
        .creation_flags(DETACHED_PROCESS)
        .spawn()
        .map(|_| ())
        .map_err(|e| CommandError(format!("설치 파일을 실행하지 못했습니다: {e}")))
}

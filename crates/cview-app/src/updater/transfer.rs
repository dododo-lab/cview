//! 설치 파일 받기 — 응답 머리 시간 제한, 받으며 크기·SHA-256 확인, 맞지 않으면 지우기.

use std::path::Path;
use std::time::{Duration, Instant};

use cview_app_core::services::update_service::GitHubAsset;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use super::err;
use crate::commands::CmdResult;

/// 응답 머리를 기다리는 한도. 본문 조각은 60초 한도가 따로 있다.
pub(super) const HEAD_TIMEOUT: Duration = Duration::from_secs(60);

/// 응답 머리를 `limit` 까지만 기다린다 — 예전엔 `send()` 에 시간 제한이 없어, 연결 뒤 네트워크가 바뀌면
/// 설치가 "확인하는 중"에 멈추고 `INSTALLING` 이 풀리지 않아 앱을 다시 켤 때까지 다시 시도할 수 없었다.
pub(super) async fn response_head<F: std::future::Future>(
    fut: F,
    limit: Duration,
) -> CmdResult<F::Output> {
    tokio::time::timeout(limit, fut).await.map_err(|_| {
        err("업데이트 서버가 응답하지 않아 중단했습니다 — 네트워크를 확인하고 다시 시도해 주세요")
    })
}

/// 받아 둔 파일이 피드의 SHA-256 과 같은가(없거나 읽지 못하면 `false`).
pub(super) fn file_matches(file: &Path, expected: &[u8; 32]) -> bool {
    let Ok(mut input) = std::fs::File::open(file) else {
        return false;
    };
    let mut hasher = Sha256::new();
    std::io::copy(&mut input, &mut hasher).is_ok() && hasher.finalize().as_slice() == expected
}

/// 설치 파일을 받으며 크기·SHA-256 을 확인한다. 맞지 않으면 파일을 지운다.
pub(super) async fn download(
    progress: &(dyn Fn(u64, u64) + Send + Sync),
    asset: &GitHubAsset,
    file: &Path,
    expected: &[u8; 32],
) -> CmdResult<()> {
    let total = u64::try_from(asset.size).unwrap_or(0);
    // 설치 파일은 바이트 그대로 받는다 — 자동 압축 풀기는 Content-Length 를 지워 진행률·크기 확인을 망친다(reqwest gzip·brotli 기능).
    let client = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(15))
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .build()
        .map_err(|e| err(format!("다운로드 연결 초기화 실패: {e}")))?;
    let mut resp = response_head(
        client
            .get(asset.browser_download_url.clone())
            .header("User-Agent", "CView-Rust")
            .send(),
        HEAD_TIMEOUT,
    )
    .await?
    .map_err(|e| err(format!("설치 파일 다운로드를 시작하지 못했습니다: {e}")))?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(err(format!("설치 파일 다운로드 실패 (HTTP {status})")));
    }
    if resp.content_length().is_some_and(|len| len != total) {
        return Err(err("설치 파일 크기가 릴리스 정보와 다릅니다"));
    }

    let part = file.with_extension("part");
    let mut out = tokio::fs::File::create(&part)
        .await
        .map_err(|e| err(format!("설치 파일을 저장하지 못했습니다: {e}")))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last = Instant::now();
    progress(0, total);
    let outcome: CmdResult<()> = async {
        loop {
            let chunk = tokio::time::timeout(Duration::from_secs(60), resp.chunk())
                .await
                .map_err(|_| err("다운로드가 60초 동안 멈춰 중단했습니다"))?
                .map_err(|e| err(format!("다운로드가 끊겼습니다: {e}")))?;
            let Some(chunk) = chunk else { break };
            received += chunk.len() as u64;
            if received > total {
                return Err(err("설치 파일이 릴리스 정보보다 큽니다"));
            }
            hasher.update(&chunk);
            out.write_all(&chunk)
                .await
                .map_err(|e| err(format!("설치 파일을 저장하지 못했습니다: {e}")))?;
            if last.elapsed() >= Duration::from_millis(120) {
                last = Instant::now();
                progress(received, total);
            }
        }
        // 차례로 — 쓰기가 실패했으면 동기화하지 않고 그 까닭을 알린다.
        let save_failed = |e: std::io::Error| err(format!("설치 파일을 저장하지 못했습니다: {e}"));
        out.flush().await.map_err(save_failed)?;
        out.sync_all().await.map_err(save_failed)?;
        progress(received, total);
        if received != total {
            return Err(err("설치 파일을 끝까지 받지 못했습니다"));
        }
        if hasher.finalize().as_slice() != expected {
            return Err(err(
                "받은 설치 파일의 SHA-256 이 릴리스 정보와 다릅니다 — 설치하지 않았습니다",
            ));
        }
        Ok(())
    }
    .await;
    drop(out);
    if let Err(e) = outcome {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(e);
    }
    tokio::fs::rename(&part, file)
        .await
        .map_err(|e| err(format!("설치 파일을 저장하지 못했습니다: {e}")))
}

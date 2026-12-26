//! 단독 시청 화면의 시청 기록 — 시작·끝·1분 체크포인트, 비정상 종료로 남은 기록 닫기.

use cview_persistence::DataStore;
use cview_player::coordinator::StreamPhase;

use super::AppServices;
use super::lock;

impl AppServices {
    /// 시청 기록 시작 — 채널 행을 저장하고 최근 시청을 갱신한다.
    pub fn begin_watch_record(&self, info: &cview_core::models::LiveInfo) {
        self.end_watch_record();
        let (Some(store), Some(channel)) = (&self.data_store, &info.channel) else {
            return;
        };
        let favorite = store.is_favorite(&channel.channel_id).unwrap_or(false);
        if let Err(e) = store.save_channel(channel, favorite) {
            tracing::debug!("채널 저장 실패: {e}");
        }
        if let Err(e) = store.update_last_watched(&channel.channel_id) {
            tracing::debug!("최근 시청 기록 실패: {e}");
        }
        let thumb = info.resolved_live_image_url().map(|u| u.to_string());
        match store.start_watch_record(
            &channel.channel_id,
            &channel.channel_name,
            thumb.as_deref(),
            info.live_category_value.as_deref(),
            chrono::Utc::now(),
        ) {
            Ok(started) => {
                *lock(&self.watch_record) = Some((channel.channel_id.clone(), started));
                let player = self.player.clone();
                spawn_watch_checkpoints(
                    store.clone(),
                    channel.channel_id.clone(),
                    started,
                    move || player.read().stream_phase.clone(),
                );
            }
            Err(e) => tracing::debug!("시청 기록 시작 실패: {e}"),
        }
    }

    /// 진행 중인 시청 기록을 끝낸다.
    pub fn end_watch_record(&self) {
        let record = lock(&self.watch_record).take();
        if let (Some(store), Some((channel_id, started))) = (&self.data_store, record)
            && let Err(e) = store.end_watch_record(&channel_id, started, chrono::Utc::now())
        {
            tracing::debug!("시청 기록 종료 실패: {e}");
        }
    }
}

/// 앞 실행이 비정상 종료로 남긴 열린 시청 기록을 마지막 체크포인트까지로 닫는다. 시작할 때는 재생 중인 것이
/// 없으므로 열린 기록은 모두 끊긴 것이다. 예전엔 이 복구를 부르는 곳이 없어 통계 › 시청 기록에 그 채널이
/// "시청 중"으로 계속 남았다.
pub(super) fn recover_interrupted_watch_records(store: Option<&DataStore>) {
    let Some(store) = store else { return };
    match store.recover_interrupted_watch_records(chrono::Utc::now()) {
        Ok(0) => {}
        Ok(n) => tracing::info!("끊긴 시청 기록 {n}개를 닫았습니다"),
        Err(e) => tracing::warn!("끊긴 시청 기록 복구 실패: {e}"),
    }
}

/// 단독 시청 화면의 시청 기록 체크포인트 — 멀티라이브 패인처럼 1분마다 시청 시간을 저장한다. 기록이 닫히면
/// (정지·다른 방송) 체크포인트가 기록을 찾지 못해 스스로 끝난다. 예전엔 체크포인트가 없어 보는 동안 통계가
/// "시청 중 · 0초"였고, 앱이 비정상 종료되면 그 시청이 0초로 남았다.
///
/// 재생 중이 아니면(일시정지·연결 중 쉼) 시간을 더하지 않고 시각만 옮기고, 방송이 끝나면 기록을 닫는다. 오류는 끝 상태가
/// 아니어서(네트워크가 돌아오면 코디네이터가 같은 채널을 다시 연결한다) [`WATCH_ERROR_GRACE_TICKS`] 동안은 시각만 옮기며
/// 기다리고, 그 안에 재생이 돌아오면 같은 기록에 이어 쌓는다 — 예전엔 오류를 보자마자 닫아 복구 뒤 시청이 통계에서 빠졌다.
/// 그보다 오래 오류면 닫는다 —
/// 예전엔 재생 상태를 보지 않아 '방송이 종료되었습니다' 화면을 띄워 둔 채(또는 다른 메뉴를 보는 동안) 몇 시간이고 그 채널
/// 시청 시간이 쌓였고, 통계는 내내 "시청 중"이었다.
pub(super) fn spawn_watch_checkpoints(
    store: DataStore,
    channel_id: String,
    started: chrono::DateTime<chrono::Utc>,
    phase: impl Fn() -> StreamPhase + Send + 'static,
) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    tokio::spawn(async move {
        let mut error_ticks = 0u32;
        loop {
            tokio::time::sleep(WATCH_CHECKPOINT_INTERVAL).await;
            let id = channel_id.clone();
            let now = phase();
            if matches!(now, StreamPhase::Error(_)) {
                error_ticks += 1;
            } else {
                error_ticks = 0;
            }
            let result = match now {
                StreamPhase::Error(_) if error_ticks <= WATCH_ERROR_GRACE_TICKS => {
                    store
                        .off_main(move |s| s.touch_watch_record(&id, started, chrono::Utc::now()))
                        .await
                }
                StreamPhase::StreamEnded | StreamPhase::Error(_) => {
                    let _ = store
                        .off_main(move |s| s.end_watch_record(&id, started, chrono::Utc::now()))
                        .await;
                    return;
                }
                p if !p.requires_playback_resources() => {
                    store
                        .off_main(move |s| s.touch_watch_record(&id, started, chrono::Utc::now()))
                        .await
                }
                _ => {
                    store
                        .off_main(move |s| {
                            s.checkpoint_watch_record(&id, started, chrono::Utc::now())
                        })
                        .await
                }
            };
            match result {
                Ok(true) => {}
                Ok(false) => return,
                Err(e) => tracing::debug!("시청 기록 체크포인트 실패: {e}"),
            }
        }
    });
}

/// 오류 상태를 기록을 닫지 않고 기다리는 체크포인트 횟수(1분 간격이라 15분).
pub(super) const WATCH_ERROR_GRACE_TICKS: u32 = 15;

pub(super) const WATCH_CHECKPOINT_INTERVAL: std::time::Duration =
    std::time::Duration::from_secs(60);

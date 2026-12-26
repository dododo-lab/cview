//! 팔로잉 변화 알림 루프(SYS-04) — 팔로잉 목록을 주기적으로 받아 직전 폴과 비교해 방송 시작·카테고리·제목 변경을 알린다.

use std::time::Duration;

use cview_app_core::caching::following_store::to_live_channel_item;
use cview_app_core::services::background_update::{BackgroundUpdateBaseline, BackgroundUpdateDiff};
use cview_app_core::services::notification_service::{NoopNotifier, NotificationService};
use cview_core::utils::following_poll::FollowingPollReason;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::state::AppServices;

/// 폴 결과의 계정 세대가 기준선을 잡은 세대와 다르면(로그아웃 → 다른 계정 로그인) 기준선을 버린다 —
/// 그 결과는 새 계정의 첫 기준선이 되고 알림을 내지 않는다.
pub(super) fn rebase_on_account_change(
    baseline: &mut Option<BackgroundUpdateBaseline>,
    seen: &mut Option<u64>,
    generation: u64,
) {
    if *seen != Some(generation) {
        *baseline = None;
        *seen = Some(generation);
    }
}

/// 방송이 끝난 뒤 이만큼 안에 다시 켜지면 '방송 시작'을 다시 알리지 않는다 — 송출이 잠깐 끊겨(OBS 재시작 등) 한
/// 주기 동안 꺼졌다 돌아오면 예전엔 같은 방송에 "방송 시작!" 이 두 번·세 번 떴다.
const LIVE_RESTART_QUIET: Duration = Duration::from_secs(10 * 60);

/// [61차] 재개 판정 시각 — 단조 시계와 벽시계를 함께 둔다. macOS 의 단조 시계(`Instant`)는 잠든 동안 흐르지 않아,
/// 밤에 끝난 방송이 뚜껑을 닫아 둔 아침에 새로 켜져도 '끝난 지 1분'으로 보여 '방송 시작' 알림을 삼켰다.
#[derive(Clone, Copy)]
pub(super) struct QuietNow {
    pub(super) mono: std::time::Instant,
    pub(super) wall: std::time::SystemTime,
}

impl QuietNow {
    pub(super) fn now() -> Self {
        Self {
            mono: std::time::Instant::now(),
            wall: std::time::SystemTime::now(),
        }
    }

    /// `earlier` 부터 흐른 시간 — 둘 중 긴 쪽(잠든 시간은 벽시계만 센다). 벽시계가 뒤로 갔으면 단조 시계만 본다.
    fn since(&self, earlier: &Self) -> Duration {
        let wall = self
            .wall
            .duration_since(earlier.wall)
            .unwrap_or(Duration::ZERO);
        self.mono.saturating_duration_since(earlier.mono).max(wall)
    }
}

/// 채널별 마지막으로 방송이 끝난 것을 본 시각.
#[derive(Default)]
pub(super) struct LiveRestartQuiet {
    pub(super) ended_at: std::collections::HashMap<String, QuietNow>,
}

impl LiveRestartQuiet {
    /// 앞 폴에 방송 중이었는데 이번 폴에 없는 채널을 '끝남'으로 적는다(오래된 기록은 버린다).
    pub(super) fn note_poll(
        &mut self,
        previous_online: &std::collections::HashSet<String>,
        current_online: &std::collections::HashSet<String>,
        now: QuietNow,
    ) {
        self.ended_at
            .retain(|_, at| now.since(at) < LIVE_RESTART_QUIET);
        for id in previous_online.difference(current_online) {
            self.ended_at.insert(id.clone(), now);
        }
    }

    /// 방금 끝났다가 다시 켜진 방송인가.
    pub(super) fn is_restart(&self, channel_id: &str, now: QuietNow) -> bool {
        self.ended_at
            .get(channel_id)
            .is_some_and(|at| now.since(at) < LIVE_RESTART_QUIET)
    }
}

/// 알림 루프 깨우기 — 잠자기 복귀·네트워크 복귀 때 남은 주기(최대 15분)를 기다리지 않고 곧바로 한 번 확인한다.
/// macOS 의 tokio 타이머는 잠든 시간을 세지 않아, 예전엔 깬 뒤 남은 주기를 다 채운 뒤에야 '방송 시작' 알림이 왔다.
fn live_notifications_wake() -> &'static tokio::sync::Notify {
    static WAKE: std::sync::OnceLock<tokio::sync::Notify> = std::sync::OnceLock::new();
    WAKE.get_or_init(tokio::sync::Notify::new)
}

/// 알림 루프를 지금 한 번 돌린다(잠자기·네트워크 복귀).
pub fn wake_live_notifications() {
    live_notifications_wake().notify_one();
}

/// 한 번에 띄울 알림 상한 — 넘치면 나머지는 요약 한 건으로 알린다.
const MAX_NOTIFICATIONS_PER_POLL: usize = 5;

/// 실패한 폴 뒤 다음 시도까지의 상한(초) — 주기(최대 15분)를 다 기다리지 않는다.
const FAILED_POLL_RETRY_SECS: f64 = 30.0;

/// 넘친 알림 요약 문구. 순수 함수.
pub(crate) fn overflow_summary(extra: usize) -> Option<(String, String)> {
    (extra > 0).then(|| {
        (
            "팔로잉 소식".to_string(),
            format!("외 {extra}건의 방송 소식이 더 있습니다 — 사이드바에서 확인하세요"),
        )
    })
}

/// [63차] 알림이 꺼져 있거나 로그아웃 상태일 때 설정·로그인을 다시 보는 간격(초). 네트워크는 쓰지 않는다.
const IDLE_RECHECK_SECS: f64 = 10.0;

/// [63차] 다음 바퀴까지 기다릴 시간(초). 순수 함수.
/// 예전엔 알림이 꺼져 있던(또는 로그아웃) 동안에도 주기(최대 15분)를 통째로 기다려, 설정·메뉴 막대에서 알림을 켜거나
/// 로그인한 뒤 그만큼 지나서야 기준선을 잡았다 — 그 사이 켜진 방송은 기준선에 '이미 방송 중'으로 들어가 '방송 시작' 알림이 끝내 오지 않았다.
pub(super) fn next_wait_secs(interval: f64, failed: bool, polling: bool) -> f64 {
    if !polling {
        interval.min(IDLE_RECHECK_SECS)
    } else if failed {
        interval.min(FAILED_POLL_RETRY_SECS)
    } else {
        interval
    }
}

/// 데이터 절약 중 팔로잉 폴 간격 하한(초) — 화면 자동 새로고침(prefs-effects.js)과 같은 3분.
const DATA_SAVER_MIN_POLL_SECS: f64 = 180.0;

/// 백그라운드 팔로잉 폴 간격. 40차(network N04): 데이터 절약 중이면 화면처럼 최소 3분 — 예전엔 화면만 3분으로 늘리고
/// 이 루프는 핫스팟에서도 설정 주기(최소 30초)마다 목록 전체(여러 쪽 + 채널 상세)를 받았다.
pub(super) fn background_poll_interval(auto_refresh_interval: f64, data_saver: bool) -> f64 {
    let floor = if data_saver {
        DATA_SAVER_MIN_POLL_SECS
    } else {
        30.0
    };
    auto_refresh_interval.clamp(floor, 900.0)
}

/// 화면·메뉴 막대가 지난 팔로잉 결과를 다시 쓰는 창의 기준 주기. 알림 루프가 돌지 않으면 보통은 없다(기본 55초 창).
///
/// 데이터 절약 중이면 알림을 껐어도 절약 주기를 준다 — 예전엔 55초 창으로 돌아가, 60초마다 도는 메뉴 막대 갱신이 매번 팔로잉
/// 전체를 새로 받아 절약 하한(3분)을 비켜 갔다. 순수 함수.
pub(super) fn following_cadence(polling: bool, data_saver: bool, interval: f64) -> Option<f64> {
    (polling || data_saver).then_some(interval)
}

/// 팔로잉 변화 알림 루프. 문구는 원본 `NotificationService` 규칙을 그대로 쓴다.
pub fn spawn_live_notifications(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let texts = NotificationService::new(std::sync::Arc::new(NoopNotifier));
        let mut baseline: Option<BackgroundUpdateBaseline> = None;
        // 기준선을 잡은 계정 세대 — 그 사이 로그아웃·다른 계정 로그인이 있었으면 새 계정의 방송 중 채널이
        // 한꺼번에 "방송 시작"으로 뜨지 않게 기준선부터 다시 잡는다.
        let mut baseline_generation: Option<u64> = None;
        let mut restarts = LiveRestartQuiet::default();
        tokio::time::sleep(Duration::from_secs(20)).await;
        loop {
            let services = app.state::<AppServices>();
            let general = services.settings.general();
            let data_saver = general
                .data_saver
                .active(crate::network_path::current().is_some_and(|p| p.conserve()));
            let interval = background_poll_interval(general.auto_refresh_interval, data_saver);
            // 이 루프가 주기 갱신을 맡는 동안에는 저장소에 주기를 알려, 화면 진입(사이드바·인사이트·홈)이
            // 주기의 1.15배 안의 결과를 다시 쓰게 한다 — 주기가 60초를 조금 넘길 때마다 전체 목록(여러 페이지 +
            // 채널 상세)을 또 받던 것을 막는다(perf/baseline-2.md 대기 중 24요청/분).
            let polling = general.notifications_enabled && services.auth.is_authenticated();
            services
                .following
                .set_scheduled_cadence(following_cadence(polling, data_saver, interval));
            // 첫 바퀴(기준 잡기)는 알림을 내지 않는다 — 시작할 때 미리 받은 팔로잉(prefetch, 20초 전)이 주기 안이면
            // 그것으로 기준만 잡는다. 예전엔 시작 20초 뒤 전체 목록·상세를 한 번 더 받았다.
            let reused = if polling && baseline.is_none() {
                services.following.fresh_result(interval)
            } else {
                None
            };
            let mut failed = false;
            let polled = match reused {
                Some(r) => Some(r),
                None if polling => {
                    let r = services
                        .following
                        .poll(FollowingPollReason::Scheduled)
                        .await;
                    failed = r.is_none();
                    r
                }
                None => None,
            };
            if !polling {
                baseline = None;
            } else if let Some(result) = polled {
                rebase_on_account_change(
                    &mut baseline,
                    &mut baseline_generation,
                    result.generation,
                );
                let items: Vec<_> = result.channels.iter().map(to_live_channel_item).collect();
                // 기준선은 이번 결과로 늘 바뀌므로(아래 끝에서 다시 채운다) 복제하지 않고 꺼내 쓴다 — 예전엔 폴마다 방송 중
                // 채널 집합·제목·카테고리 표를 통째로 복제했다.
                let had_baseline = baseline.is_some();
                let prev = baseline.take().unwrap_or_default();
                let diff = BackgroundUpdateDiff::new(&items, &prev);
                let now = QuietNow::now();
                if had_baseline {
                    let per = services.settings.channel_notifications();
                    let mut out = Vec::new();
                    if general.notify_on_live_start {
                        out.extend(
                            diff.newly_online
                                .iter()
                                .filter(|c| per.is_live_notification_enabled(&c.channel_id))
                                .filter(|c| !restarts.is_restart(&c.channel_id, now))
                                .map(|c| texts.online_notification(c)),
                        );
                    }
                    if general.notify_on_category_change {
                        out.extend(
                            diff.category_changed
                                .iter()
                                .filter(|c| {
                                    per.is_category_change_notification_enabled(&c.channel_id)
                                })
                                .map(|c| texts.category_notification(c)),
                        );
                    }
                    if general.notify_on_title_change {
                        out.extend(
                            diff.title_changed
                                .iter()
                                .filter(|c| per.is_title_change_notification_enabled(&c.channel_id))
                                .map(|c| texts.title_notification(c)),
                        );
                    }
                    // 한꺼번에 몰리면(재연결·깨어남 직후 등) 5건까지 띄우고 나머지는 요약 한 건으로 — 예전엔 조용히 버렸다.
                    if !out.is_empty() {
                        crate::tray::note_notification_shown(); // [64차] notify_send 와 같다
                    }
                    let extra = out.len().saturating_sub(MAX_NOTIFICATIONS_PER_POLL);
                    if let Some((title, body)) = overflow_summary(extra) {
                        let _ = app.notification().builder().title(title).body(body).show();
                    }
                    for n in out.into_iter().take(MAX_NOTIFICATIONS_PER_POLL) {
                        let _ = app
                            .notification()
                            .builder()
                            .title(n.title)
                            .body(n.body)
                            .show();
                    }
                }
                if had_baseline {
                    restarts.note_poll(&prev.online_ids, &diff.next_baseline.online_ids, now);
                } else {
                    restarts = LiveRestartQuiet::default();
                }
                baseline = Some(diff.next_baseline);
            }
            // 실패(깬 직후·네트워크 전환 중)면 주기를 다 기다리지 않고 곧 다시 — 잠자기·네트워크 복귀 신호가 오면 바로.
            let wait = next_wait_secs(interval, failed, polling);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs_f64(wait)) => {}
                _ = live_notifications_wake().notified() => {
                    // 깬 직후 네트워크가 붙을 틈을 준다(와이파이 재연결·DNS).
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
            }
        }
    });
}

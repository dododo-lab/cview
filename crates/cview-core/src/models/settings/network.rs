//! 네트워크 설정·프리셋.

use serde::{Deserialize, Serialize};

// MARK: - 네트워크 설정

/// 네트워크 설정. 누락된 신규 키는 기본값만 채워 기존 사용자의 네트워크 설정을 보존한다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NetworkSettings {
    pub request_rate_limit: i64,
    #[serde(rename = "maxConcurrentAPIRequests")]
    pub max_concurrent_api_requests: i64,
    pub api_resource_timeout: i64,
    pub pause_refresh_when_offline: bool,
    pub reduce_background_activity: bool,
    pub cache_expiry: i64,
    pub retry_count: i64,
    pub max_reconnect_attempts: i64,
    pub auto_reconnect: bool,
    pub connection_timeout: i64,
    pub stream_connection_timeout: i64,
    pub reconnect_base_delay: f64,
    pub max_connections_per_host: i64,
    pub force_stream_proxy: bool,
    /// 자동 프리셋 — 켜져 있으면 앱이 시청 상황에 맞춰 위 값들을 프리셋으로 바꿔 넣는다.
    pub auto_preset: bool,
}

impl Default for NetworkSettings {
    fn default() -> Self {
        Self {
            request_rate_limit: 10,
            max_concurrent_api_requests: 4,
            api_resource_timeout: 12,
            pause_refresh_when_offline: true,
            reduce_background_activity: true,
            cache_expiry: 300,
            retry_count: 3,
            max_reconnect_attempts: 10,
            auto_reconnect: true,
            connection_timeout: 15,
            stream_connection_timeout: 10,
            reconnect_base_delay: 1.0,
            max_connections_per_host: 6,
            force_stream_proxy: true,
            auto_preset: false,
        }
    }
}

impl NetworkSettings {
    /// 구 저장본·외부 복원값도 실행 계층의 안전 범위로 제한한다.
    pub fn effective_api_rate_limit(&self) -> i64 {
        self.request_rate_limit.clamp(1, 30)
    }

    pub fn effective_api_concurrency(&self) -> i64 {
        self.max_concurrent_api_requests.clamp(1, 12)
    }

    /// API 타임아웃(초, 5~60).
    pub fn effective_api_timeout(&self) -> i64 {
        self.api_resource_timeout.clamp(5, 60)
    }

    pub fn effective_api_attempts(&self) -> i64 {
        self.retry_count.clamp(1, 10)
    }

    /// 프리셋에 정의된 값과 현재 값이 같은지 비교하여 프리셋 자동 감지.
    /// 자동 프리셋이 켜져 있으면 값과 상관없이 `Auto`.
    pub fn matching_preset(&self) -> NetworkPreset {
        if self.auto_preset {
            return NetworkPreset::Auto;
        }
        NetworkPreset::ALL
            .into_iter()
            .filter(|p| !matches!(p, NetworkPreset::Custom | NetworkPreset::Auto))
            .find(|p| *self == p.settings())
            .unwrap_or(NetworkPreset::Custom)
    }
}

/// 네트워크 프리셋.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NetworkPreset {
    Auto,
    Balanced,
    Stability,
    LowLatency,
    Performance,
    Custom,
}

impl NetworkPreset {
    pub const ALL: [NetworkPreset; 6] = [
        Self::Auto,
        Self::Balanced,
        Self::Stability,
        Self::LowLatency,
        Self::Performance,
        Self::Custom,
    ];

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Auto => "자동",
            Self::Balanced => "밸런스",
            Self::Stability => "안정 우선",
            Self::LowLatency => "저지연 우선",
            Self::Performance => "고성능",
            Self::Custom => "커스텀",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Auto => "시청 상황에 맞춰 밸런스·고성능·안정 우선을 고름",
            Self::Balanced => "일반 시청에 적합한 기본 설정",
            Self::Stability => "느린 네트워크에서도 끊김 없는 안정적인 연결",
            Self::LowLatency => "빠른 응답 우선. 불안정한 네트워크에서 끊김 가능",
            Self::Performance => "멀티라이브 등 다수 동시 스트림에 최적화",
            Self::Custom => "수동으로 각 항목을 직접 조정",
        }
    }

    pub fn icon(self) -> &'static str {
        match self {
            Self::Auto => "wand.and.stars",
            Self::Balanced => "scale.3d",
            Self::Stability => "shield.checkered",
            Self::LowLatency => "bolt.fill",
            Self::Performance => "gauge.with.dots.needle.67percent",
            Self::Custom => "slider.horizontal.3",
        }
    }

    /// 프리셋 값. `Auto` 는 지금 고른 프리셋을 알 수 없으므로 밸런스 값에 자동 표시만 켠다 —
    /// 실제 값은 [`Self::auto_choice`] 로 고른 프리셋에 `auto_preset` 을 켜서 넣는다.
    pub fn settings(self) -> NetworkSettings {
        let base = NetworkSettings::default();
        match self {
            Self::Auto => NetworkSettings {
                auto_preset: true,
                ..base
            },
            Self::Balanced | Self::Custom => base,
            Self::Stability => NetworkSettings {
                request_rate_limit: 5,
                cache_expiry: 600,
                retry_count: 5,
                max_reconnect_attempts: 20,
                auto_reconnect: true,
                connection_timeout: 30,
                stream_connection_timeout: 20,
                reconnect_base_delay: 2.0,
                max_connections_per_host: 4,
                force_stream_proxy: true,
                ..base
            },
            Self::LowLatency => NetworkSettings {
                request_rate_limit: 20,
                cache_expiry: 60,
                retry_count: 2,
                max_reconnect_attempts: 5,
                auto_reconnect: true,
                connection_timeout: 8,
                stream_connection_timeout: 5,
                reconnect_base_delay: 0.5,
                max_connections_per_host: 10,
                force_stream_proxy: true,
                ..base
            },
            Self::Performance => NetworkSettings {
                request_rate_limit: 15,
                cache_expiry: 600,
                retry_count: 3,
                max_reconnect_attempts: 15,
                auto_reconnect: true,
                connection_timeout: 20,
                stream_connection_timeout: 15,
                reconnect_base_delay: 1.5,
                max_connections_per_host: 16,
                force_stream_proxy: true,
                ..base
            },
        }
    }

    /// 자동 프리셋이 고를 프리셋. 최근 재생 오류가 있으면 안정 우선, 동시 스트림이 둘 이상이면
    /// 고성능, 그 밖에는 밸런스.
    pub fn auto_choice(active_streams: usize, unstable: bool) -> NetworkPreset {
        if unstable {
            Self::Stability
        } else if active_streams >= 2 {
            Self::Performance
        } else {
            Self::Balanced
        }
    }
}

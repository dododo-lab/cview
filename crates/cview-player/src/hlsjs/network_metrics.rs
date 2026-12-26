//! `Sources/CViewPlayer/HLSJSNetworkMetrics.swift` 포팅 — hls.js 메트릭 스냅샷의 네트워크 부분 파싱.
//!
//! JS 가 보낸 JSON(`metrics.network`)을 상한·유한성 검사를 거쳐 받아들인다. 전송 표본은 페이지의
//! "나이(age)" 를 Rust 쪽 monotonic 시각(`sampled_at`)으로 바꿔 절대 시각으로 저장한다.

use serde_json::{Map, Value};

/// 한 번의 body 전송 표본. 시각은 `sampled_at` 과 같은 monotonic 축(초).
///
/// `Clone` 을 손으로 쓴 것은 `clone_from` 이 `id` 문자열의 버퍼를 다시 쓰게 하려고다 — 대역폭 코디네이터가 tick 마다
/// 패인 표본(최대 128개)을 이전 표본 자리에 덮어쓴다([`crate::bandwidth_coordinator`]).
#[derive(Debug, PartialEq)]
pub struct StreamTransferSample {
    pub id: String,
    pub bytes: f64,
    pub request_start: f64,
    pub first_byte: f64,
    pub end: f64,
    pub media_duration: f64,
    pub is_part: bool,
}

impl Clone for StreamTransferSample {
    fn clone(&self) -> Self {
        Self {
            id: self.id.clone(),
            bytes: self.bytes,
            request_start: self.request_start,
            first_byte: self.first_byte,
            end: self.end,
            media_duration: self.media_duration,
            is_part: self.is_part,
        }
    }

    fn clone_from(&mut self, source: &Self) {
        self.id.clone_from(&source.id);
        self.bytes = source.bytes;
        self.request_start = source.request_start;
        self.first_byte = source.first_byte;
        self.end = source.end;
        self.media_duration = source.media_duration;
        self.is_part = source.is_part;
    }
}

impl StreamTransferSample {
    pub fn new(
        id: impl Into<String>,
        bytes: f64,
        request_start: f64,
        first_byte: f64,
        end: f64,
        media_duration: f64,
    ) -> Self {
        Self {
            id: id.into(),
            bytes,
            request_start,
            first_byte,
            end,
            media_duration,
            is_part: false,
        }
    }

    /// 공유 업스트림 용량을 세울 수 있는 표본인가(루프백 즉시 전달 등은 제외).
    ///
    /// LL-HLS 파트는 뺀다 — 파트는 인코더가 만드는 속도로 흘러나와(블로킹 요청이 다음 파트가 생길 때까지 붙잡힘) 받는 시간이
    /// 회선 속도가 아니라 방송 비트레이트를 잰다. 예전엔 파트 표본이 섞여 용량이 방송 비트레이트 근처로 낮게 잡혀 멀티라이브
    /// 패인 화질을 불필요하게 깎았다. 파트만 있는 세션은 유효 표본이 없어 상한을 걸지 않는다(`observed_capacity` → `None`).
    pub fn is_usable(&self, now: f64, freshness: f64) -> bool {
        self.usable_with_id(&self.id, now, freshness)
    }

    /// `is_usable` 을 다른 id 로 — 파서가 id 를 복사하기 전에 판정한다.
    fn usable_with_id(&self, id: &str, now: f64, freshness: f64) -> bool {
        !self.is_part
            && !id.is_empty()
            && id.chars().count() <= 64
            && self.bytes.is_finite()
            && self.bytes >= 16_384.0
            && self.bytes <= 128.0 * 1024.0 * 1024.0
            && self.request_start.is_finite()
            && self.first_byte.is_finite()
            && self.end.is_finite()
            && self.request_start <= self.first_byte
            && self.end - self.first_byte >= 0.02
            && self.request_start >= now - freshness
            && self.end <= now + 0.25
    }
}

/// 요청 종류별 집계.
#[derive(Debug, Clone, PartialEq)]
pub struct HlsJsRequestMetrics {
    pub kind: String,
    pub success: i64,
    pub error: i64,
    pub timeout: i64,
    pub abort: i64,
    pub ttfb_p90: f64,
    pub total_p90: f64,
    pub first_byte_budget_ms: f64,
    pub total_budget_ms: f64,
}

/// 네트워크 메트릭 스냅샷.
#[derive(Debug, Clone, PartialEq)]
pub struct HlsJsNetworkMetrics {
    pub requests: Vec<HlsJsRequestMetrics>,
    pub transfers: Vec<StreamTransferSample>,
    pub media_source_kind: String,
    pub playlist_media_age_ms: f64,
    pub playlist_segment_stale_ratio: f64,
    pub part_samples: i64,
    pub part_ttfb_p90: f64,
    pub part_total_p90: f64,
}

fn number(row: &Map<String, Value>, key: &str, fallback: f64) -> f64 {
    match row.get(key).and_then(Value::as_f64) {
        Some(v) if v.is_finite() => v,
        _ => fallback,
    }
}

/// 배열의 객체 행 — 빌려서 읽는다(2초 metrics 마다 전송 표본 최대 128행을 통째로 복제하지 않게).
fn rows<'a>(data: &'a Map<String, Value>, key: &str) -> Vec<&'a Map<String, Value>> {
    data.get(key)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_object).collect())
        .unwrap_or_default()
}

impl Default for HlsJsNetworkMetrics {
    fn default() -> Self {
        Self::empty()
    }
}

impl HlsJsNetworkMetrics {
    pub fn empty() -> Self {
        Self::parse(&Map::new(), 0.0)
    }

    pub fn from_value(data: &Value, sampled_at: f64) -> Self {
        match data.as_object() {
            Some(map) => Self::parse(map, sampled_at),
            None => Self::empty(),
        }
    }

    pub fn parse(data: &Map<String, Value>, sampled_at: f64) -> Self {
        // Swift 의 `[[String: Any]]` 캐스트는 원소 하나라도 사전이 아니면 배열 전체를 버린다.
        let all_objects = |key: &str| {
            data.get(key)
                .and_then(Value::as_array)
                .is_none_or(|a| a.iter().all(Value::is_object))
        };
        let requests = if all_objects("requests") {
            rows(data, "requests")
                .into_iter()
                .take(8)
                .filter_map(|row| {
                    let kind = row.get("kind")?.as_str()?;
                    if kind.chars().count() > 32 {
                        return None;
                    }
                    let count = |k: &str| number(row, k, 0.0).clamp(0.0, i32::MAX as f64) as i64;
                    Some(HlsJsRequestMetrics {
                        kind: kind.to_string(),
                        success: count("success"),
                        error: count("error"),
                        timeout: count("timeout"),
                        abort: count("abort"),
                        ttfb_p90: number(row, "ttfbP90", 0.0).max(0.0),
                        total_p90: number(row, "totalP90", 0.0).max(0.0),
                        first_byte_budget_ms: number(row, "firstByteBudgetMs", 0.0).max(0.0),
                        total_budget_ms: number(row, "totalBudgetMs", 0.0).max(0.0),
                    })
                })
                .collect()
        } else {
            Vec::new()
        };
        let transfers = if all_objects("transfers") {
            rows(data, "transfers")
                .into_iter()
                .take(128)
                .filter_map(|row| {
                    // id 문자열은 쓸 표본으로 판정된 뒤에만 만든다 — LL-HLS 파트(is_usable 이 늘 버린다)마다 할당했다 버렸다.
                    let id = row.get("id")?.as_str()?;
                    let start_age = number(row, "requestAge", -1.0);
                    let first_age = number(row, "firstByteAge", -1.0);
                    let end_age = number(row, "endAge", -1.0);
                    if !(start_age >= first_age
                        && first_age >= end_age
                        && end_age >= 0.0
                        && start_age <= 30.0
                        && sampled_at.is_finite())
                    {
                        return None;
                    }
                    let mut sample = StreamTransferSample {
                        id: String::new(),
                        bytes: number(row, "bytes", 0.0),
                        request_start: sampled_at - start_age,
                        first_byte: sampled_at - first_age,
                        end: sampled_at - end_age,
                        media_duration: number(row, "mediaDuration", 0.0).max(0.0),
                        is_part: row.get("isPart").and_then(Value::as_bool).unwrap_or(false),
                    };
                    if !sample.usable_with_id(id, sampled_at, 30.0) {
                        return None;
                    }
                    sample.id = id.to_string();
                    Some(sample)
                })
                .collect()
        } else {
            Vec::new()
        };
        Self {
            requests,
            transfers,
            media_source_kind: data
                .get("mediaSourceKind")
                .and_then(Value::as_str)
                .map_or_else(|| "unknown".into(), |s| s.chars().take(32).collect()),
            playlist_media_age_ms: number(data, "playlistMediaAgeMs", -1.0),
            playlist_segment_stale_ratio: number(data, "playlistSegmentStaleRatio", 0.0)
                .clamp(0.0, 1.0),
            part_samples: number(data, "partSamples", 0.0).clamp(0.0, 64.0) as i64,
            part_ttfb_p90: number(data, "partTtfbP90", 0.0).max(0.0),
            part_total_p90: number(data, "partTotalP90", 0.0).max(0.0),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_and_bounds() {
        let data = json!({
            "requests": [
                {"kind": "fragment", "success": 10, "error": -2, "timeout": 1e12, "abort": 1,
                 "ttfbP90": 0.2, "totalP90": -1, "firstByteBudgetMs": 900, "totalBudgetMs": 3000},
                {"kind": "x".repeat(40)},
                {"success": 1}
            ],
            "transfers": [
                {"id": "a", "bytes": 100000, "requestAge": 3.0, "firstByteAge": 2.5, "endAge": 1.0, "mediaDuration": 2, "isPart": false},
                {"id": "part", "bytes": 100000, "requestAge": 3.0, "firstByteAge": 2.5, "endAge": 1.0, "mediaDuration": 1, "isPart": true},
                {"id": "small", "bytes": 10, "requestAge": 3.0, "firstByteAge": 2.5, "endAge": 1.0},
                {"id": "order", "bytes": 100000, "requestAge": 1.0, "firstByteAge": 2.5, "endAge": 1.0},
                {"id": "old", "bytes": 100000, "requestAge": 31.0, "firstByteAge": 2.5, "endAge": 1.0}
            ],
            "mediaSourceKind": "ManagedMediaSource",
            "playlistSegmentStaleRatio": 4,
            "partSamples": 100,
        });
        let m = HlsJsNetworkMetrics::from_value(&data, 100.0);
        assert_eq!(m.requests.len(), 1);
        let r = &m.requests[0];
        assert_eq!((r.success, r.error, r.timeout), (10, 0, i32::MAX as i64));
        assert_eq!(r.total_p90, 0.0);
        assert_eq!(m.transfers.len(), 1);
        let t = &m.transfers[0];
        assert_eq!((t.request_start, t.first_byte, t.end), (97.0, 97.5, 99.0));
        // LL 파트 표본은 용량 추정에 쓰지 않는다.
        assert_eq!(t.id, "a");
        assert!(!t.is_part);
        assert_eq!(m.media_source_kind, "ManagedMediaSource");
        assert_eq!(m.playlist_media_age_ms, -1.0);
        assert_eq!(m.playlist_segment_stale_ratio, 1.0);
        assert_eq!(m.part_samples, 64);
        let e = HlsJsNetworkMetrics::empty();
        assert!(e.requests.is_empty() && e.transfers.is_empty());
        assert_eq!(e.media_source_kind, "unknown");
    }

    #[test]
    fn usable_rules() {
        let ok = StreamTransferSample::new("a", 20_000.0, 1.0, 1.0, 1.5, 2.0);
        assert!(ok.is_usable(2.0, 30.0));
        assert!(!StreamTransferSample::new("", 20_000.0, 1.0, 1.0, 1.5, 2.0).is_usable(2.0, 30.0));
        assert!(
            !StreamTransferSample::new("a", 20_000.0, 1.0, 1.0, 1.01, 2.0).is_usable(2.0, 30.0)
        );
        assert!(!StreamTransferSample::new("a", 20_000.0, 1.0, 1.0, 3.0, 2.0).is_usable(2.0, 30.0));
        assert!(!ok.is_usable(40.0, 30.0));
        // 같은 표본이라도 LL 파트면 쓰지 않는다.
        let mut part = ok.clone();
        part.is_part = true;
        assert!(!part.is_usable(2.0, 30.0));
    }

    /// 32차: 페이지는 이제 LL 파트 행을 싣지 않는다 — 파트가 섞인 예전 메시지와 조각만 실린 메시지가 같은 표본을 낸다.
    #[test]
    fn dropping_part_rows_keeps_the_same_samples() {
        let seg = |id: &str, age: f64| {
            json!({"id": id, "bytes": 1_200_000, "requestAge": age, "firstByteAge": age - 0.05,
                   "endAge": age - 0.4, "mediaDuration": 2, "isPart": false})
        };
        let part = |id: &str, age: f64| {
            json!({"id": id, "bytes": 300_000, "requestAge": age, "firstByteAge": age - 0.03,
                   "endAge": age - 0.45, "mediaDuration": 0.5, "isPart": true})
        };
        let mut mixed = Vec::new();
        let mut segments_only = Vec::new();
        for k in 0..15 {
            let s = seg(&format!("1:{k}"), 29.0 - k as f64 * 2.0);
            mixed.push(s.clone());
            segments_only.push(s);
            for p in 0..4 {
                mixed.push(part(
                    &format!("1:{k}.{p}"),
                    29.5 - k as f64 * 2.0 - p as f64 * 0.5,
                ));
            }
        }
        let old = HlsJsNetworkMetrics::from_value(&json!({ "transfers": mixed }), 500.0);
        let now = HlsJsNetworkMetrics::from_value(&json!({ "transfers": segments_only }), 500.0);
        assert_eq!(old.transfers.len(), 15);
        assert_eq!(old.transfers, now.transfers);
        assert_eq!(old, now);
    }
}

//! 재생목록 관찰(조각 표 갱신·방송 재시작 감지)과 LL-HLS 파트 캐시·조립.

use std::collections::HashMap;
use std::time::Instant;

use bytes::Bytes;
use url::Url;

use super::{
    PART_CACHE_MAX_BYTES, PART_CACHE_MAX_COUNT, RESTART_BACKJUMP, SegMeta, State, VARIANT_STALE,
    VariantState, part_owner, segment_key, variant_key,
};
use crate::manifest::parser::HlsManifestParser;

impl State {
    // MARK: 재생목록

    pub(super) fn ingest(
        &mut self,
        text: &str,
        url: &Url,
        base_url: Option<&Url>,
        now: Instant,
    ) -> bool {
        if self.stopped || !text.contains("#EXTINF") {
            return false;
        }
        let base = base_url.unwrap_or(url);
        let Ok(playlist) = HlsManifestParser.parse_media_playlist(text, base) else {
            return false;
        };
        let Some(last_seq) = playlist.segments.last().map(|s| s.id) else {
            return false;
        };
        let vkey = variant_key(url);
        let vid = match self.variants.iter().find(|v| v.key == vkey) {
            Some(v) => v.id,
            None => {
                let id = self.next_variant_id;
                self.next_variant_id = self.next_variant_id.wrapping_add(1);
                self.variants.push(VariantState {
                    id,
                    key: vkey,
                    segments: Vec::new(),
                    part_keys: HashMap::new(),
                    target_duration: 0.0,
                    last_seen: now,
                });
                id
            }
        };
        self.current_variant = Some(vid);

        // 방송이 다시 시작해 번호가 처음부터 — 기록은 두고 이어 붙일 기준만 새로 잡는다(불연속으로 이어진다).
        if self
            .tail_seq
            .is_some_and(|t| last_seq.saturating_add(RESTART_BACKJUMP) < t)
        {
            tracing::info!("[TIMESHIFT] 시퀀스가 처음으로 돌아갔다 — 기록 기준을 새로 잡는다");
            self.tail_seq = None;
            self.clear_staging();
            self.failed.clear();
            self.floor_seq = Some(last_seq);
        }
        if self.floor_seq.is_none() {
            self.floor_seq = Some(last_seq);
        }

        let previous: HashMap<String, Instant> = self
            .variants
            .iter()
            .find(|v| v.id == vid)
            .map(|v| {
                v.segments
                    .iter()
                    .map(|m| (m.key.clone(), m.first_seen))
                    .collect()
            })
            .unwrap_or_default();
        let mut metas = Vec::with_capacity(playlist.segments.len());
        for s in &playlist.segments {
            if s.byte_range.is_some() || s.encryption_info.is_some() || s.is_gap {
                continue;
            }
            let init = match &s.init_segment {
                Some(i) if i.byte_range.is_some() => continue,
                Some(i) => Some(self.init_id_for(&i.uri)),
                None => None,
            };
            let usable_parts =
                !s.parts.is_empty() && s.parts.iter().all(|p| !p.gap && p.byte_range.is_none());
            let key = segment_key(&s.uri);
            let first_seen = previous.get(&key).copied().unwrap_or(now);
            metas.push(SegMeta {
                seq: s.id,
                key,
                url: s.uri.clone(),
                duration: s.duration.max(0.0),
                init,
                continuity: s.discontinuity_sequence,
                pdt: s.program_date_time,
                variant: vid,
                parts: if usable_parts {
                    s.parts.iter().map(|p| segment_key(&p.uri)).collect()
                } else {
                    Vec::new()
                },
                first_seen,
            });
        }
        let mut part_keys = HashMap::new();
        for p in &playlist.partial_segments {
            if p.gap || p.byte_range.is_some() {
                continue;
            }
            if let Some(owner) = part_owner(&p.id) {
                part_keys.insert(segment_key(&p.uri), owner);
            }
        }
        if let Some(hint) = &playlist.preload_hint
            && hint.hint_type.eq_ignore_ascii_case("PART")
            && hint.byte_range_start.is_none()
            && hint.byte_range_length.is_none()
        {
            let owner = playlist
                .partial_segments
                .last()
                .and_then(|p| part_owner(&p.id))
                .unwrap_or(last_seq + 1);
            part_keys.entry(segment_key(&hint.uri)).or_insert(owner);
        }
        if let Some(v) = self.variants.iter_mut().find(|v| v.id == vid) {
            v.segments = metas;
            v.part_keys = part_keys;
            v.target_duration = playlist.target_duration;
            v.last_seen = now;
        }
        self.variants
            .retain(|v| v.id == vid || now.duration_since(v.last_seen) < VARIANT_STALE);
        self.try_assemble(now);
        self.flush(now);
        true
    }

    // MARK: 파트

    pub(super) fn insert_part(&mut self, key: String, data: Bytes) {
        if data.is_empty() || self.parts.contains_key(&key) {
            return;
        }
        self.part_bytes += data.len();
        self.parts.insert(key.clone(), data);
        self.part_order.push_back(key);
        while self.parts.len() > PART_CACHE_MAX_COUNT || self.part_bytes > PART_CACHE_MAX_BYTES {
            let Some(old) = self.part_order.pop_front() else {
                break;
            };
            if let Some(d) = self.parts.remove(&old) {
                self.part_bytes -= d.len();
            }
        }
    }

    pub(super) fn take_part(&mut self, key: &str) -> Option<Bytes> {
        let d = self.parts.remove(key)?;
        self.part_bytes -= d.len();
        self.part_order.retain(|k| k != key);
        Some(d)
    }

    /// 파트가 모두 모인 완성 세그먼트를 이어 붙여 대기열에 넣는다.
    pub(super) fn try_assemble(&mut self, now: Instant) {
        let ready: Vec<SegMeta> = match self.current() {
            Some(v) => v
                .segments
                .iter()
                .filter(|m| {
                    !m.parts.is_empty()
                        && self.is_wanted(m.seq)
                        && m.parts.iter().all(|k| self.parts.contains_key(k))
                })
                .cloned()
                .collect(),
            None => return,
        };
        for meta in ready {
            let total: usize = meta
                .parts
                .iter()
                .filter_map(|k| self.parts.get(k))
                .map(Bytes::len)
                .sum();
            let mut joined = Vec::with_capacity(total);
            for k in &meta.parts {
                if let Some(d) = self.take_part(k) {
                    joined.extend_from_slice(&d);
                }
            }
            self.stage(meta, Bytes::from(joined), now);
        }
    }
}

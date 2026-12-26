//! 대기열 → 링 — 순서 맞추기·빈틈 불연속·링 덧붙이기·축출·init 정리.

use std::collections::HashSet;
use std::time::Instant;

use bytes::Bytes;

use super::{
    INIT_KEEP, MAX_FETCH_ATTEMPTS, RingEntry, STAGING_MAX_BYTES, STAGING_MAX_COUNT,
    STAGING_TIMEOUT, SegMeta, Staged, State,
};

impl State {
    // MARK: 대기열 → 링

    pub(super) fn stage(&mut self, meta: SegMeta, data: Bytes, now: Instant) {
        if data.is_empty() || !self.is_wanted(meta.seq) {
            return;
        }
        self.failed.remove(&meta.seq);
        self.staging_bytes += data.len();
        self.staging.insert(
            meta.seq,
            Staged {
                meta,
                data,
                at: now,
            },
        );
    }

    pub(super) fn clear_staging(&mut self) {
        self.staging.clear();
        self.staging_bytes = 0;
    }

    /// 이 구간의 시퀀스 중 곧 올 것(받는 중이거나 직접 받을 후보)이 있는가.
    pub(super) fn is_coming(&self, from: i64, to_exclusive: i64) -> bool {
        let floor = self.floor_seq.unwrap_or(i64::MIN);
        let current = self.current();
        (from..to_exclusive).take(64).any(|seq| {
            self.busy.contains(&seq)
                || (self.fetch_enabled
                    && seq > floor
                    && self.failed.get(&seq).copied().unwrap_or(0) < MAX_FETCH_ATTEMPTS
                    && current.is_some_and(|v| v.segments.iter().any(|m| m.seq == seq)))
        })
    }

    pub(super) fn flush(&mut self, now: Instant) {
        while let Some((seq, at, init)) = self
            .staging
            .first_key_value()
            .map(|(&seq, s)| (seq, s.at, s.meta.init))
        {
            if self.tail_seq.is_some_and(|t| seq <= t) {
                self.pop_staged(seq);
                continue;
            }
            let age = now.saturating_duration_since(at);
            let crowded =
                self.staging.len() > STAGING_MAX_COUNT || self.staging_bytes > STAGING_MAX_BYTES;
            if let Some(t) = self.tail_seq
                && seq != t + 1
                && !crowded
                && age < STAGING_TIMEOUT
                && self.is_coming(t + 1, seq)
            {
                break;
            }
            if !self.init_ready(init) {
                if age < STAGING_TIMEOUT * 2 && !crowded {
                    break;
                }
                tracing::debug!("[TIMESHIFT] init 을 받지 못해 조각을 버린다 (seq {seq})");
                self.pop_staged(seq);
                continue;
            }
            if let Some(s) = self.pop_staged(seq) {
                self.push_ring(s.meta, s.data);
            }
        }
    }

    pub(super) fn pop_staged(&mut self, seq: i64) -> Option<Staged> {
        let s = self.staging.remove(&seq)?;
        self.staging_bytes -= s.data.len();
        Some(s)
    }

    pub(super) fn push_ring(&mut self, meta: SegMeta, data: Bytes) {
        if let Some(p) = self.ring.back() {
            let discontinuous = meta.seq != p.seq + 1
                || meta.init != p.init
                || meta.continuity != p.continuity
                || meta.variant != p.variant;
            if discontinuous {
                self.disc_seq += 1;
            }
        }
        let local_id = self.next_local_id;
        self.next_local_id += 1;
        self.ring_bytes += data.len();
        self.ring_duration += meta.duration;
        self.tail_seq = Some(meta.seq);
        self.failed.retain(|&s, _| s > meta.seq);
        self.ring.push_back(RingEntry {
            local_id,
            seq: meta.seq,
            duration: meta.duration,
            init: meta.init,
            continuity: meta.continuity,
            variant: meta.variant,
            pdt: meta.pdt,
            disc_seq: self.disc_seq,
            data,
        });
        self.evict();
    }

    /// 오래된 것부터 버린다. 바이트 한도는 늘 지킨다. 길이 한도는 되감아 보는 자리(와 그 앞 하나)를 남기되 두 배까지만.
    pub(super) fn evict(&mut self) {
        while let Some(front) = self.ring.front() {
            let over_budget = self.ring_bytes > self.budget;
            let over_time = self.ring_duration > self.max_duration;
            if !over_budget && !over_time {
                break;
            }
            if !over_budget
                && self.served_id.is_some_and(|s| front.local_id >= s - 1)
                && self.ring_duration <= self.max_duration * 2.0
            {
                break;
            }
            let Some(old) = self.ring.pop_front() else {
                break;
            };
            self.ring_bytes -= old.data.len();
            self.ring_duration = (self.ring_duration - old.duration).max(0.0);
        }
        if self.ring.is_empty() {
            self.ring_duration = 0.0;
        }
        self.prune_inits();
    }

    pub(super) fn prune_inits(&mut self) {
        if self.inits.len() <= INIT_KEEP {
            return;
        }
        let mut used: HashSet<i64> = self.ring.iter().filter_map(|e| e.init).collect();
        used.extend(self.staging.values().filter_map(|s| s.meta.init));
        for v in &self.variants {
            used.extend(v.segments.iter().filter_map(|m| m.init));
        }
        self.inits.retain(|i| used.contains(&i.id));
    }
}

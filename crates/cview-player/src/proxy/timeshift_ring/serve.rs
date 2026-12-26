//! 직접 받기 작업 고르기·결과 반영과 되감기 재생목록·조각 서빙·초기화.

use std::collections::HashSet;
use std::time::Instant;

use bytes::Bytes;
use chrono::SecondsFormat;

use super::{
    FETCH_GRACE, Job, MAX_FETCH_ATTEMPTS, PAUSED_KEEP_SEGMENTS, RingEntry, SegMeta, State,
    TimeshiftRecordingConfig,
};

impl State {
    // MARK: 직접 받기

    pub(super) fn next_job(&mut self, now: Instant) -> Option<Job> {
        self.flush(now);
        if self.stopped || !self.fetch_enabled {
            return None;
        }
        if let (Some(paused_at), Some(front)) = (self.paused_at, self.ring.front())
            && front.local_id > 0
            && front.local_id >= paused_at - PAUSED_KEEP_SEGMENTS
        {
            return None;
        }
        // 1) 대기 중인 조각이 기다리는 init.
        let waiting_inits: HashSet<i64> =
            self.staging.values().filter_map(|s| s.meta.init).collect();
        if let Some(i) = self.inits.iter_mut().find(|i| {
            i.data.is_none() && i.attempts < MAX_FETCH_ATTEMPTS && waiting_inits.contains(&i.id)
        }) {
            i.attempts += 1;
            return Some(Job::Init {
                id: i.id,
                url: i.url.clone(),
            });
        }
        // 2) 완성으로 오른 지 조금 지났는데 아직 없는 세그먼트(가장 앞 것부터).
        let floor = self.floor_seq.unwrap_or(i64::MAX);
        let candidate = self.current().and_then(|v| {
            v.segments
                .iter()
                .filter(|m| {
                    m.seq > floor
                        && self.is_wanted(m.seq)
                        && self.failed.get(&m.seq).copied().unwrap_or(0) < MAX_FETCH_ATTEMPTS
                        && now.saturating_duration_since(m.first_seen) >= FETCH_GRACE
                })
                .min_by_key(|m| m.seq)
                .cloned()
        });
        if let Some(meta) = candidate {
            self.busy.insert(meta.seq);
            return Some(Job::Segment(meta));
        }
        // 3) hls.js 가 라이브 목록을 읽지 않는 동안(되감기) 직접 다시 읽는다.
        let target = self.current().map_or(2.0, |v| v.target_duration).max(1.0);
        let stale = self.last_observed.is_none_or(|t| {
            now.saturating_duration_since(t).as_secs_f64() > (target * 1.5).max(2.0)
        });
        let due = self
            .last_poll
            .is_none_or(|t| now.saturating_duration_since(t).as_secs_f64() >= target);
        if stale
            && due
            && let Some(url) = self.last_playlist.clone()
        {
            self.last_poll = Some(now);
            return Some(Job::Playlist(url));
        }
        None
    }

    pub(super) fn finish_segment(&mut self, meta: SegMeta, data: Option<Bytes>, now: Instant) {
        self.busy.remove(&meta.seq);
        match data.filter(|d| !d.is_empty()) {
            Some(d) => self.stage(meta, d, now),
            None => *self.failed.entry(meta.seq).or_insert(0) += 1,
        }
        self.flush(now);
    }

    pub(super) fn finish_init(&mut self, id: i64, data: Option<Bytes>, now: Instant) {
        if let (Some(i), Some(d)) = (
            self.inits.iter_mut().find(|i| i.id == id),
            data.filter(|d| !d.is_empty()),
        ) {
            i.data.get_or_insert(d);
        }
        self.flush(now);
    }

    // MARK: 서빙

    pub(super) fn playlist(&self, start_offset: Option<f64>) -> Option<String> {
        use std::fmt::Write;
        let front = self.ring.front()?;
        if self.stopped {
            return None;
        }
        let target = self
            .ring
            .iter()
            .map(|e| e.duration)
            .fold(1.0_f64, f64::max)
            .ceil() as i64;
        let mut out = String::with_capacity(self.ring.len() * 64 + 256);
        out.push_str("#EXTM3U\n#EXT-X-VERSION:7\n");
        let _ = writeln!(out, "#EXT-X-TARGETDURATION:{target}");
        let _ = writeln!(out, "#EXT-X-MEDIA-SEQUENCE:{}", front.local_id);
        let _ = writeln!(out, "#EXT-X-DISCONTINUITY-SEQUENCE:{}", front.disc_seq);
        out.push_str("#EXT-X-INDEPENDENT-SEGMENTS\n");
        if let Some(start) = start_offset.filter(|s| s.is_finite()) {
            let offset = start.clamp(0.0, self.ring_duration);
            let _ = writeln!(out, "#EXT-X-START:TIME-OFFSET=-{offset:.3},PRECISE=YES");
        }
        let mut prev: Option<&RingEntry> = None;
        for e in &self.ring {
            let discontinuity = prev.is_some_and(|p| p.disc_seq != e.disc_seq);
            if discontinuity {
                out.push_str("#EXT-X-DISCONTINUITY\n");
            }
            if let Some(id) = e.init {
                // 첫 조각·init 변경·불연속 뒤에는 MAP 을 다시 알린다.
                if prev.is_none() || discontinuity || prev.is_some_and(|p| p.init != e.init) {
                    let _ = writeln!(out, "#EXT-X-MAP:URI=\"init/{id}.mp4\"");
                }
            }
            if let Some(pdt) = e.pdt {
                let _ = writeln!(
                    out,
                    "#EXT-X-PROGRAM-DATE-TIME:{}",
                    pdt.to_rfc3339_opts(SecondsFormat::Millis, true)
                );
            }
            let _ = writeln!(out, "#EXTINF:{:.3},", e.duration);
            let _ = writeln!(out, "seg/{}.m4v", e.local_id);
            prev = Some(e);
        }
        Some(out)
    }

    pub(super) fn segment(&mut self, local_id: i64) -> Option<Bytes> {
        let front = self.ring.front()?.local_id;
        let idx = usize::try_from(local_id.checked_sub(front)?).ok()?;
        let data = self.ring.get(idx)?.data.clone();
        self.served_id = Some(local_id);
        Some(data)
    }

    pub(super) fn reset(&mut self) {
        let (max_duration, budget) = (self.max_duration, self.budget);
        *self = State {
            stopped: true,
            max_duration,
            budget,
            ..State::new(&TimeshiftRecordingConfig {
                max_duration,
                budget_limit_bytes: budget as i64,
            })
        };
    }
}

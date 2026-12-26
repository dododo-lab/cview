//! `Sources/CViewNetworking/ResponseCache.swift` 포팅 — 응답 캐시.
//!
//! Swift actor 대신 `std::sync::Mutex` 로 직렬화한다(락은 await 를 넘지 않는다).
//! 값은 타입 소거(`Arc<dyn Any>`)로 보관하고 조회 시 타입이 맞을 때만 돌려준다.

use std::any::Any;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use chrono::{DateTime, Duration as ChronoDuration, Utc};

use crate::constants::response_cache_defaults;

/// 캐시가 쓰는 시계. 테스트는 가짜 시계를 넣어 기한을 잠 없이 넘긴다.
pub type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

/// 조회 결과. 값과 함께 그 값을 저장한 시각(`fetched_at`)을 돌려준다.
#[derive(Debug, Clone, PartialEq)]
pub enum Lookup<T> {
    Fresh { value: T, fetched_at: DateTime<Utc> },
    Stale { value: T, fetched_at: DateTime<Utc> },
    Miss,
}

impl<T> Lookup<T> {
    pub fn value(&self) -> Option<&T> {
        match self {
            Lookup::Fresh { value, .. } | Lookup::Stale { value, .. } => Some(value),
            Lookup::Miss => None,
        }
    }

    pub fn fetched_at(&self) -> Option<DateTime<Utc>> {
        match self {
            Lookup::Fresh { fetched_at, .. } | Lookup::Stale { fetched_at, .. } => {
                Some(*fetched_at)
            }
            Lookup::Miss => None,
        }
    }
}

/// 계측용 수치.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheStats {
    pub entries: usize,
    pub stored_bytes: usize,
    pub evictions: usize,
}

struct CacheEntry {
    data: Arc<dyn Any + Send + Sync>,
    /// 최초 저장 시각 — TTL 계산용 (불변)
    timestamp: DateTime<Utc>,
    /// 이 시각부터는 stale 로도 쓰지 않는다.
    expires_at: DateTime<Utc>,
    /// 마지막 접근 순번 — LRU 퇴출용
    last_access_order: u64,
    bytes: usize,
}

#[derive(Default)]
struct CacheState {
    storage: HashMap<String, CacheEntry>,
    /// 단조 접근 순번. 같은 tick 의 연속 접근도 결정적으로 정렬된다.
    access_sequence: u64,
    /// 용량·바이트 상한·메모리 압력으로 지운 항목 수(누적). 기한 정리와 clear 는 세지 않는다.
    eviction_count: usize,
    /// 접두어 무효화 세대 — `remove_containing(needle)` 마다 `needle` 의 세대를 새 값으로 올린다.
    /// 최근 [`MAX_INVALIDATION_NEEDLES`] 개만 둔다(오래된 것은 `invalidation_floor` 로 접는다).
    invalidations: HashMap<String, u64>,
    invalidation_counter: u64,
    /// 모든 키에 걸리는 무효화 세대 하한 — 걷어 낸 접두어의 세대와 `clear()` 의 세대. 접두어를 지워도 그 전에 잡은
    /// 세대로는 저장하지 못한다(다른 키의 진행 중 요청도 한 번 저장을 건너뛸 뿐 옛 값을 넣지는 않는다).
    invalidation_floor: u64,
}

/// 기억하는 무효화 접두어 수 — 다시보기 상세를 다시 받을 때마다 접두어가 하나씩 늘어, 예전엔 표가 끝없이 커지고
/// 모든 요청이 시작·저장 때 그 표 전체를 훑었다.
const MAX_INVALIDATION_NEEDLES: usize = 64;

impl CacheState {
    fn next_access_order(&mut self) -> u64 {
        self.access_sequence = self.access_sequence.wrapping_add(1);
        self.access_sequence
    }

    /// `key` 에 든 무효화 접두어들 중 가장 최근 세대(없으면 하한).
    fn invalidation_generation(&self, key: &str) -> u64 {
        self.invalidations
            .iter()
            .filter(|(needle, _)| key.contains(needle.as_str()))
            .map(|(_, g)| *g)
            .fold(self.invalidation_floor, u64::max)
    }

    /// 새 무효화 세대를 연다.
    fn next_invalidation(&mut self) -> u64 {
        self.invalidation_counter += 1;
        self.invalidation_counter
    }

    /// 접두어가 상한을 넘으면 오래된 것부터 걷어 그 세대를 하한으로 접는다.
    fn prune_invalidations(&mut self) {
        while self.invalidations.len() > MAX_INVALIDATION_NEEDLES {
            let Some((needle, generation)) = self
                .invalidations
                .iter()
                .min_by_key(|(_, g)| **g)
                .map(|(n, g)| (n.clone(), *g))
            else {
                break;
            };
            self.invalidations.remove(&needle);
            self.invalidation_floor = self.invalidation_floor.max(generation);
        }
    }

    fn stored_bytes(&self) -> usize {
        self.storage.values().map(|e| e.bytes).sum()
    }

    fn sorted_keys_by_lru(&self) -> Vec<String> {
        let mut entries: Vec<(&String, u64)> = self
            .storage
            .iter()
            .map(|(k, v)| (k, v.last_access_order))
            .collect();
        entries.sort_by_key(|(_, order)| *order);
        entries.into_iter().map(|(k, _)| k.clone()).collect()
    }

    fn evict(&mut self, keys: &[String]) {
        for key in keys {
            self.storage.remove(key);
        }
        self.eviction_count += keys.len();
    }

    /// 가장 오래 미접근된 25% 항목 제거 (true LRU).
    fn evict_oldest_quarter(&mut self) {
        let sorted = self.sorted_keys_by_lru();
        let to_remove = (sorted.len() / 4).max(1);
        self.evict(&sorted[..to_remove.min(sorted.len())]);
    }

    /// 바이트 합이 `max_bytes` 이하가 될 때까지 오래 안 쓴 것부터 지운다. 한 번 정렬하고 합을 줄여 가며 센다
    /// (예전엔 한 건 지울 때마다 전체 합산·전체 정렬을 다시 했다). 지우는 순서·개수는 같다.
    fn evict_to_budget(&mut self, max_bytes: usize) {
        let mut total = self.stored_bytes();
        if total <= max_bytes {
            return;
        }
        let sorted = self.sorted_keys_by_lru();
        let mut count = 0;
        for key in &sorted {
            if total <= max_bytes {
                break;
            }
            total -= self.storage.get(key).map_or(0, |e| e.bytes);
            count += 1;
        }
        self.evict(&sorted[..count]);
    }
}

/// 공유 값을 소유 값으로 — 다른 소유자가 없으면 옮기고, 있으면 그때만 복제한다.
pub fn unshare<T: Clone>(value: Arc<T>) -> T {
    Arc::try_unwrap(value).unwrap_or_else(|shared| (*shared).clone())
}

fn seconds_between(later: DateTime<Utc>, earlier: DateTime<Utc>) -> f64 {
    (later - earlier)
        .num_microseconds()
        .map_or(f64::MAX, |us| us as f64 / 1_000_000.0)
}

fn add_seconds(base: DateTime<Utc>, seconds: f64) -> DateTime<Utc> {
    let micros = (seconds.max(0.0) * 1_000_000.0).min(i64::MAX as f64 / 2.0) as i64;
    base.checked_add_signed(ChronoDuration::microseconds(micros))
        .unwrap_or(DateTime::<Utc>::MAX_UTC)
}

/// 응답 캐시 (thread-safe).
pub struct ResponseCache {
    state: Mutex<CacheState>,
    max_entries: usize,
    max_bytes: usize,
    clock: Clock,
}

impl Default for ResponseCache {
    fn default() -> Self {
        Self::new(response_cache_defaults::MAX_ENTRIES)
    }
}

impl std::fmt::Debug for ResponseCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResponseCache")
            .field("stats", &self.stats())
            .finish()
    }
}

impl ResponseCache {
    pub fn new(max_entries: usize) -> Self {
        Self::with_clock(max_entries, Arc::new(Utc::now))
    }

    pub fn with_clock(max_entries: usize, clock: Clock) -> Self {
        Self {
            state: Mutex::new(CacheState::default()),
            max_entries,
            max_bytes: response_cache_defaults::MAX_BYTES,
            clock,
        }
    }

    /// 지금 시각(캐시 시계 기준).
    pub fn now(&self) -> DateTime<Utc> {
        (self.clock)()
    }

    fn lock(&self) -> MutexGuard<'_, CacheState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// TTL 안이면 값을 돌려준다. 접근 시 LRU 순번을 갱신한다.
    pub fn get<T: Clone + 'static>(&self, key: &str, ttl: f64) -> Option<T> {
        let now = self.now();
        let mut st = self.lock();
        let order = st.next_access_order();
        let entry = st.storage.get_mut(key)?;
        let age = seconds_between(now, entry.timestamp);
        // 나이가 음수(시계가 저장 시각보다 뒤로 갔다)면 얼마나 묵었는지 모른다 — 쓰지 않는다.
        if now >= entry.expires_at || age >= ttl || age < 0.0 {
            return None;
        }
        let value = entry.data.downcast_ref::<T>()?.clone();
        entry.last_access_order = order;
        Some(value)
    }

    /// fresh 안이면 `Fresh`, fresh 를 지났지만 stale 안이면 `Stale`.
    /// 저장 때 정한 기한(`expires_at`)을 지난 항목은 stale 창이 더 넓어도 `Miss` 다.
    pub fn lookup<T: Clone + Send + Sync + 'static>(
        &self,
        key: &str,
        fresh: f64,
        stale: f64,
        now: Option<DateTime<Utc>>,
    ) -> Lookup<T> {
        match self.lookup_shared::<T>(key, fresh, stale, now) {
            Lookup::Fresh { value, fetched_at } => Lookup::Fresh {
                value: unshare(value),
                fetched_at,
            },
            Lookup::Stale { value, fetched_at } => Lookup::Stale {
                value: unshare(value),
                fetched_at,
            },
            Lookup::Miss => Lookup::Miss,
        }
    }

    /// [`Self::lookup`] 과 같되 저장된 값을 복제하지 않고 같은 `Arc` 를 돌려준다(33차). 예전 조회는 적중마다 응답(팔로잉
    /// 수백 행·인기 라이브 목록)을 캐시 잠금 안에서 통째로 복제했다 — 요청 경로는 이 값을 공유 GET 대기자에게 그대로 넘기고
    /// 마지막에 한 번만 복제한다.
    pub fn lookup_shared<T: Send + Sync + 'static>(
        &self,
        key: &str,
        fresh: f64,
        stale: f64,
        now: Option<DateTime<Utc>>,
    ) -> Lookup<Arc<T>> {
        let now = now.unwrap_or_else(|| self.now());
        let mut st = self.lock();
        let order = st.next_access_order();
        let Some(entry) = st.storage.get_mut(key) else {
            return Lookup::Miss;
        };
        if !entry.data.is::<T>() {
            return Lookup::Miss;
        }
        let age = seconds_between(now, entry.timestamp);
        if age >= stale || now >= entry.expires_at {
            return Lookup::Miss;
        }
        let Ok(value) = entry.data.clone().downcast::<T>() else {
            return Lookup::Miss;
        };
        entry.last_access_order = order;
        let fetched_at = entry.timestamp;
        // 시계가 저장 시각보다 뒤로 갔으면(나이 음수) fresh 로 치지 않는다 — 예전엔 시계를 한 시간 되돌리면 그 사이 받은 응답이
        // 한 시간 넘게 fresh 로 남아 다시 받지 않았다. stale 로 내주고 뒤에서 다시 받는다(받으면 저장 시각이 바로잡힌다).
        if (0.0..fresh).contains(&age) {
            Lookup::Fresh { value, fetched_at }
        } else {
            Lookup::Stale { value, fetched_at }
        }
    }

    /// 캐시에 저장하고 저장 시각을 돌려준다.
    ///
    /// `stale_for`: 저장 시각부터 이 항목을 쓸 수 있는 전체 기한(초). 예산보다 큰 응답은 보관하지 않고
    /// 같은 키의 이전 응답도 지운다.
    pub fn set<T: Send + Sync + 'static>(
        &self,
        key: &str,
        value: T,
        bytes: usize,
        stale_for: f64,
    ) -> DateTime<Utc> {
        self.set_arc(key, Arc::new(value), bytes, stale_for)
    }

    pub(crate) fn set_arc(
        &self,
        key: &str,
        value: Arc<dyn Any + Send + Sync>,
        bytes: usize,
        stale_for: f64,
    ) -> DateTime<Utc> {
        let now = self.now();
        let mut st = self.lock();
        self.insert_locked(&mut st, key, value, bytes, stale_for, now)
    }

    /// `key` 의 무효화 세대 — 요청을 시작할 때 잡아 두었다가 [`Self::set_if_generation`] 에 넘긴다.
    pub fn invalidation_generation(&self, key: &str) -> u64 {
        self.lock().invalidation_generation(key)
    }

    /// 요청을 시작한 뒤 `key` 에 해당하는 무효화(`remove_containing`)가 없었을 때만 저장한다. 저장했으면 저장 시각.
    ///
    /// 팔로우 직후 무효화보다 먼저 떠난 GET 이 늦게 돌아와 팔로우 이전 목록을 다시 캐시에 넣던 경쟁을 막는다.
    pub fn set_if_generation<T: Send + Sync + 'static>(
        &self,
        key: &str,
        value: T,
        bytes: usize,
        stale_for: f64,
        generation: u64,
    ) -> Option<DateTime<Utc>> {
        self.set_shared_if_generation(key, Arc::new(value), bytes, stale_for, generation)
    }

    /// [`Self::set_if_generation`] 과 같되 호출자가 가진 `Arc` 를 그대로 담는다 — 받은 응답을 캐시에 넣으려고 통째로 복제하지 않는다.
    pub fn set_shared_if_generation<T: Send + Sync + 'static>(
        &self,
        key: &str,
        value: Arc<T>,
        bytes: usize,
        stale_for: f64,
        generation: u64,
    ) -> Option<DateTime<Utc>> {
        let now = self.now();
        let mut st = self.lock();
        if st.invalidation_generation(key) != generation {
            return None;
        }
        Some(self.insert_locked(&mut st, key, value, bytes, stale_for, now))
    }

    fn insert_locked(
        &self,
        st: &mut CacheState,
        key: &str,
        value: Arc<dyn Any + Send + Sync>,
        bytes: usize,
        stale_for: f64,
        now: DateTime<Utc>,
    ) -> DateTime<Utc> {
        if bytes > self.max_bytes {
            st.storage.remove(key);
            return now;
        }
        // 기존 키 갱신은 엔트리 수를 늘리지 않으므로 다른 키를 퇴출하면 안 된다.
        if !st.storage.contains_key(key) && st.storage.len() >= self.max_entries {
            // 39차(core B05): 기한이 지나 어차피 못 쓰는 항목부터 버린다 — 예전엔 정리 주기(5분) 사이에 상한에 닿으면
            // 만료 항목을 남긴 채 아직 쓸 수 있는 응답 25%를 LRU 로 내보냈다.
            st.storage.retain(|_, e| now < e.expires_at);
            if st.storage.len() >= self.max_entries {
                st.evict_oldest_quarter();
            }
        }
        let order = st.next_access_order();
        st.storage.insert(
            key.to_string(),
            CacheEntry {
                data: value,
                timestamp: now,
                expires_at: add_seconds(now, stale_for),
                last_access_order: order,
                bytes: bytes.max(1),
            },
        );
        st.evict_to_budget(self.max_bytes);
        now
    }

    /// 기본 인자(`bytes = 1024`, `stale_for = 300`)로 저장.
    pub fn set_default<T: Send + Sync + 'static>(&self, key: &str, value: T) -> DateTime<Utc> {
        self.set(key, value, 1024, response_cache_defaults::DEFAULT_TTL)
    }

    pub fn remove(&self, key: &str) {
        self.lock().storage.remove(key);
    }

    /// 키에 `needle` 이 든 항목을 모두 지운다(경로 단위 무효화 — 키는 세대·타입·경로·쿼리를 담는다). 그 접두어의 무효화
    /// 세대도 올려, 이보다 먼저 시작한 요청의 응답은 [`Self::set_if_generation`] 이 저장하지 않는다.
    pub fn remove_containing(&self, needle: &str) {
        let mut st = self.lock();
        st.storage.retain(|k, _| !k.contains(needle));
        let generation = st.next_invalidation();
        st.invalidations.insert(needle.to_string(), generation);
        st.prune_invalidations();
    }

    /// 모두 지운다 — 모든 키의 무효화이기도 하다. 접두어 표를 비우고 하한을 새 세대로 올려, 지우기 전에 떠난 요청의
    /// 응답(로그인 세대가 바뀐 뒤의 옛 계정 응답 등)은 저장하지 않는다.
    pub fn clear(&self) {
        let mut st = self.lock();
        st.storage.clear();
        st.invalidations.clear();
        st.invalidation_floor = st.next_invalidation();
    }

    /// 기한이 지난 항목 정리. 항목마다 저장 때 정한 기한으로 지운다.
    pub fn purge_expired(&self, now: Option<DateTime<Utc>>) {
        let now = now.unwrap_or_else(|| self.now());
        self.lock().storage.retain(|_, e| now < e.expires_at);
    }

    /// 메모리 경고. 바이트의 절반이 되도록 오래 안 쓴 항목부터 지운다.
    pub fn respond_to_memory_pressure(&self) {
        let mut st = self.lock();
        let limit = st.stored_bytes() / 2;
        st.evict_to_budget(limit);
    }

    pub fn stats(&self) -> CacheStats {
        let st = self.lock();
        CacheStats {
            entries: st.storage.len(),
            stored_bytes: st.stored_bytes(),
            evictions: st.eviction_count,
        }
    }
}

#[cfg(test)]
mod tests {
    //! `ResponseCacheTests.swift` · `ResponseCacheDeadlineTests.swift` 포팅.
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};

    fn fake_clock() -> (Clock, Arc<AtomicI64>) {
        let offset = Arc::new(AtomicI64::new(0));
        let base = Utc::now();
        let o = offset.clone();
        (
            Arc::new(move || base + ChronoDuration::milliseconds(o.load(Ordering::SeqCst))),
            offset,
        )
    }

    fn advance(offset: &AtomicI64, seconds: f64) {
        offset.fetch_add((seconds * 1000.0) as i64, Ordering::SeqCst);
    }

    #[test]
    fn set_and_get() {
        let cache = ResponseCache::default();
        cache.set_default("k", "v".to_string());
        assert_eq!(cache.get::<String>("k", 60.0), Some("v".into()));
        assert_eq!(cache.get::<i64>("k", 60.0), None, "타입이 다르면 miss");
        assert_eq!(cache.get::<String>("missing", 60.0), None);
        cache.remove("k");
        assert_eq!(cache.get::<String>("k", 60.0), None);
    }

    #[test]
    fn ttl_expiry_and_lookup_states() {
        let (clock, offset) = fake_clock();
        let cache = ResponseCache::with_clock(10, clock);
        let at = cache.set("k", 1_i64, 10, 600.0);
        assert_eq!(
            cache.lookup::<i64>("k", 60.0, 600.0, None),
            Lookup::Fresh {
                value: 1,
                fetched_at: at
            }
        );
        advance(&offset, 61.0);
        assert_eq!(cache.get::<i64>("k", 60.0), None);
        assert_eq!(
            cache.lookup::<i64>("k", 60.0, 600.0, None),
            Lookup::Stale {
                value: 1,
                fetched_at: at
            }
        );
        advance(&offset, 600.0);
        assert_eq!(
            cache.lookup::<i64>("k", 60.0, 600.0, None),
            Lookup::<i64>::Miss
        );
    }

    /// 36차(core N02): 시계가 저장 시각보다 뒤로 가면(나이 음수) fresh 로 치지 않는다 — stale 로 내주어 다시 받게 한다.
    #[test]
    fn clock_moved_back_is_not_fresh() {
        let (clock, offset) = fake_clock();
        let cache = ResponseCache::with_clock(10, clock);
        let at = cache.set("k", 1_i64, 10, 600.0);
        advance(&offset, -3600.0);
        assert_eq!(
            cache.lookup::<i64>("k", 60.0, 600.0, None),
            Lookup::Stale {
                value: 1,
                fetched_at: at
            },
            "시계를 되돌린 뒤에도 fresh 로 남았다"
        );
        assert_eq!(cache.get::<i64>("k", 60.0), None);
        advance(&offset, 3600.0);
        assert!(matches!(
            cache.lookup::<i64>("k", 60.0, 600.0, None),
            Lookup::Fresh { value: 1, .. }
        ));
    }

    #[test]
    fn deadline_caps_wider_stale_window() {
        let (clock, offset) = fake_clock();
        let cache = ResponseCache::with_clock(10, clock);
        cache.set("k", 1_i64, 10, 100.0);
        advance(&offset, 150.0);
        assert_eq!(
            cache.lookup::<i64>("k", 60.0, 3600.0, None),
            Lookup::<i64>::Miss
        );
    }

    #[test]
    fn purge_uses_per_entry_deadline() {
        let (clock, offset) = fake_clock();
        let cache = ResponseCache::with_clock(10, clock);
        cache.set("short", 1_i64, 10, 60.0);
        cache.set("long", 2_i64, 10, 3600.0);
        advance(&offset, 301.0);
        cache.purge_expired(None);
        assert_eq!(cache.stats().entries, 1);
        assert!(matches!(
            cache.lookup::<i64>("long", 60.0, 3600.0, None),
            Lookup::Stale { value: 2, .. }
        ));
        assert_eq!(cache.stats().evictions, 0, "기한 정리는 퇴출로 세지 않는다");
    }

    #[test]
    fn lru_eviction_keeps_recently_used() {
        let cache = ResponseCache::new(4);
        for k in ["a", "b", "c", "d"] {
            cache.set_default(k, 0_i64);
        }
        assert!(cache.get::<i64>("a", 60.0).is_some());
        cache.set_default("e", 0_i64);
        assert_eq!(cache.stats().entries, 4);
        assert!(
            cache.get::<i64>("a", 60.0).is_some(),
            "최근 접근한 a 는 남는다"
        );
        assert!(
            cache.get::<i64>("b", 60.0).is_none(),
            "가장 오래 미접근된 b 가 퇴출"
        );
        assert_eq!(cache.stats().evictions, 1);
    }

    #[test]
    fn updating_existing_key_does_not_evict() {
        let cache = ResponseCache::new(2);
        cache.set_default("a", 1_i64);
        cache.set_default("b", 2_i64);
        cache.set_default("a", 3_i64);
        assert_eq!(cache.stats().entries, 2);
        assert_eq!(cache.get::<i64>("b", 60.0), Some(2));
        assert_eq!(cache.get::<i64>("a", 60.0), Some(3));
    }

    #[test]
    fn byte_budget() {
        let cache = ResponseCache::new(100);
        let max = response_cache_defaults::MAX_BYTES;
        cache.set("old", 1_i64, max / 2, 300.0);
        cache.set("mid", 2_i64, max / 2, 300.0);
        cache.set("new", 3_i64, max / 2, 300.0);
        assert!(cache.stats().stored_bytes <= max);
        assert!(cache.get::<i64>("old", 60.0).is_none());
        assert!(cache.get::<i64>("new", 60.0).is_some());
        // 예산보다 큰 응답은 저장하지 않고 같은 키의 이전 값도 지운다.
        cache.set("new", 4_i64, max + 1, 300.0);
        assert!(cache.get::<i64>("new", 60.0).is_none());
    }

    /// 무효화 뒤에는 그 전에 잡은 세대로 저장하지 않는다. 다른 접두어나 무효화 뒤에 잡은 세대는 저장한다.
    #[test]
    fn invalidation_generation_blocks_stale_writes() {
        let cache = ResponseCache::new(10);
        let key = "0:0:GET:T:/service/v1/channels/following?page=0";
        let other = "0:0:GET:T:/service/v1/channels/abc?";
        let before = cache.invalidation_generation(key);
        let other_before = cache.invalidation_generation(other);
        cache.remove_containing(":/service/v1/channels/following?");
        assert!(
            cache
                .set_if_generation(key, 1_i64, 10, 60.0, before)
                .is_none()
        );
        assert!(
            cache.get::<i64>(key, 60.0).is_none(),
            "무효화 전에 떠난 응답이 저장됐다"
        );
        assert!(
            cache
                .set_if_generation(other, 2_i64, 10, 60.0, other_before)
                .is_some()
        );
        let after = cache.invalidation_generation(key);
        assert_ne!(before, after);
        assert!(
            cache
                .set_if_generation(key, 3_i64, 10, 60.0, after)
                .is_some()
        );
        assert_eq!(cache.get::<i64>(key, 60.0), Some(3));
    }

    /// 접두어 표는 상한까지만 — 걷어 낸 접두어도 그 전에 잡은 세대의 저장을 막는다. clear 도 표를 비우고 그 전의 저장을 막는다.
    #[test]
    fn invalidation_needles_are_bounded_without_letting_stale_writes_in() {
        let cache = ResponseCache::new(10);
        let key = "0:0:GET:T:/service/v1/videos/1?";
        let before = cache.invalidation_generation(key);
        cache.remove_containing(":/service/v1/videos/1?");
        for i in 2..500 {
            cache.remove_containing(&format!(":/service/v1/videos/{i}?"));
        }
        assert!(cache.lock().invalidations.len() <= MAX_INVALIDATION_NEEDLES);
        assert!(
            cache
                .set_if_generation(key, 1_i64, 10, 60.0, before)
                .is_none(),
            "걷어 낸 접두어의 무효화 전에 떠난 응답이 저장됐다"
        );
        let after = cache.invalidation_generation(key);
        assert!(
            cache
                .set_if_generation(key, 2_i64, 10, 60.0, after)
                .is_some()
        );

        let in_flight = cache.invalidation_generation(key);
        cache.clear();
        assert!(
            cache.lock().invalidations.is_empty(),
            "clear 가 접두어 표를 남겼다"
        );
        assert!(cache.get::<i64>(key, 60.0).is_none());
        assert!(
            cache
                .set_if_generation(key, 3_i64, 10, 60.0, in_flight)
                .is_none(),
            "clear 전에 떠난 응답이 저장됐다"
        );
        let fresh = cache.invalidation_generation(key);
        assert!(
            cache
                .set_if_generation(key, 4_i64, 10, 60.0, fresh)
                .is_some()
        );
        assert_eq!(cache.get::<i64>(key, 60.0), Some(4));
    }

    #[test]
    fn memory_pressure_halves_bytes() {
        let cache = ResponseCache::new(100);
        for i in 0..4 {
            cache.set(&format!("k{i}"), i, 100, 300.0);
        }
        cache.respond_to_memory_pressure();
        let stats = cache.stats();
        assert_eq!(stats.stored_bytes, 200);
        assert_eq!(stats.evictions, 2);
        assert!(cache.get::<i32>("k3", 60.0).is_some());
        cache.clear();
        assert_eq!(cache.stats().entries, 0);
    }

    /// 39차(core B05): 상한에 닿은 삽입은 만료 항목부터 버린다. 긴 수명 75개 + 짧은 수명 25개(만료)인 상태에 새 키를
    /// 넣으면 예전엔 유효한 응답 25개를 LRU 로 내보내고 만료된 25개를 남겼다.
    #[test]
    fn pass39_b05_full_insert_drops_expired_entries_before_live_ones() {
        let (clock, offset) = fake_clock();
        let cache = ResponseCache::with_clock(100, clock);
        for i in 0..75 {
            cache.set(&format!("long{i}"), i, 10, 600.0);
        }
        for i in 0..25 {
            cache.set(&format!("short{i}"), i, 10, 5.0);
        }
        advance(&offset, 10.0);
        cache.set("new", 1, 10, 600.0);
        let alive = (0..75)
            .filter(|i| cache.get::<i32>(&format!("long{i}"), 600.0).is_some())
            .count();
        assert_eq!(alive, 75, "만료 항목을 남기고 유효한 응답을 내보냈다");
        assert_eq!(cache.get::<i32>("new", 600.0), Some(1));
        assert_eq!(cache.stats().entries, 76);
        assert_eq!(cache.stats().evictions, 0);

        // 만료 항목이 없으면 예전처럼 오래 안 쓴 25% 를 내보낸다.
        for i in 0..24 {
            cache.set(&format!("more{i}"), i, 10, 600.0);
        }
        cache.set("overflow", 1, 10, 600.0);
        assert_eq!(cache.stats().entries, 76);
        assert_eq!(cache.stats().evictions, 25);
    }
}

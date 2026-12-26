//! 바이트 상한 LRU — 앱의 메모리 이미지 표(`image_service`)가 쓴다. 디스크 캐시([`crate::image_cache`]) 앞단이다.
//!
//! 예전 표는 읽을 때마다 순서 목록(`VecDeque<String>`)을 처음부터 훑어 그 주소를 찾아 뺐다 — 16 MiB 에 작은
//! 아바타·썸네일 2000장이면 한 번 읽는 데 주소 문자열 비교가 평균 1000번 들었다. 이제 항목마다 마지막 사용
//! 번호를 두고, 읽으면 목록 끝에 (번호, 주소)를 하나 더 붙이기만 한다. 앞에서 꺼낸 것의 번호가 항목의 지금 번호와
//! 다르면 이미 뒤에서 다시 쓴 낡은 자리라 건너뛴다. 낡은 자리가 항목 수만큼 쌓이면 한 번에 걷어 목록을 다시 만든다.
//! 주소는 `Arc<str>` 하나를 표와 목록이 함께 쥐어, 읽기마다 문자열을 새로 만들지 않는다.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

struct Slot<V> {
    value: V,
    len: usize,
    /// 마지막으로 넣거나 읽은 번호 — 순서 목록에서 이 번호의 자리만 살아 있다.
    stamp: u64,
}

pub struct ByteLru<V> {
    map: HashMap<Arc<str>, Slot<V>>,
    /// (번호, 주소) — 앞이 오래된 쪽. 번호가 항목의 `stamp` 와 다른 자리는 낡은 것이다.
    order: VecDeque<(u64, Arc<str>)>,
    bytes: usize,
    next_stamp: u64,
}

impl<V> Default for ByteLru<V> {
    fn default() -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            bytes: 0,
            next_stamp: 0,
        }
    }
}

impl<V: Clone> ByteLru<V> {
    fn stamp(&mut self) -> u64 {
        self.next_stamp += 1;
        self.next_stamp
    }

    /// 있으면 값을 돌려주고 가장 최근에 쓴 것으로 옮긴다.
    pub fn get(&mut self, key: &str) -> Option<V> {
        let stamp = self.next_stamp + 1;
        let (k, slot) = self.map.get_key_value(key)?;
        let k = k.clone();
        let value = slot.value.clone();
        self.next_stamp = stamp;
        if let Some(slot) = self.map.get_mut(key) {
            slot.stamp = stamp;
        }
        self.order.push_back((stamp, k));
        self.compact_if_stale();
        Some(value)
    }

    /// 넣거나 바꾼다. `len` 이 `max_entry` 를 넘으면 넣지 않고 같은 주소의 옛 항목만 뺀다. 넣은 뒤 `cap` 바이트
    /// 아래로 오래 안 쓴 것부터 뺀다.
    pub fn put(&mut self, key: &str, value: V, len: usize, max_entry: usize, cap: usize) {
        if let Some(old) = self.map.remove(key) {
            self.bytes -= old.len;
        }
        if len > max_entry {
            self.compact_if_stale();
            return;
        }
        let stamp = self.stamp();
        let k: Arc<str> = Arc::from(key);
        self.bytes += len;
        self.map.insert(k.clone(), Slot { value, len, stamp });
        self.order.push_back((stamp, k));
        self.evict_to(cap);
        self.compact_if_stale();
    }

    fn evict_to(&mut self, target: usize) {
        while self.bytes > target {
            let Some((stamp, oldest)) = self.order.pop_front() else {
                break;
            };
            if self.map.get(&oldest).is_some_and(|s| s.stamp == stamp)
                && let Some(e) = self.map.remove(&oldest)
            {
                self.bytes -= e.len;
            }
        }
    }

    /// 낡은 자리가 살아 있는 항목 수를 넘으면 걷어낸다 — 목록 길이는 항목 수의 두 배(+여유)를 넘지 않는다.
    fn compact_if_stale(&mut self) {
        if self.order.len() > self.map.len() * 2 + 64 {
            self.compact();
        }
    }

    fn compact(&mut self) {
        let map = &self.map;
        self.order
            .retain(|(stamp, k)| map.get(k).is_some_and(|s| s.stamp == *stamp));
    }

    /// 오래 안 쓴 것부터 `target` 바이트 아래로 줄이고 표 자리도 돌려준다(메모리 압박 때).
    pub fn trim(&mut self, target: usize) {
        self.evict_to(target);
        self.compact();
        self.map.shrink_to_fit();
        self.order.shrink_to_fit();
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.map.contains_key(key)
    }

    /// 순서 목록 길이(낡은 자리 포함) — 테스트·진단용.
    pub fn order_len(&self) -> usize {
        self.order.len()
    }

    /// 들어 있는 값들(순서 없음) — 테스트·진단용.
    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.map.values().map(|s| &s.value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 옛 구현(순서 목록을 훑어 옮기기)과 같은 순서로 빼는지 — 무작위 넣기·읽기 섞어 비교한다.
    #[test]
    fn evicts_in_the_same_order_as_a_plain_lru() {
        let mut lru: ByteLru<u32> = ByteLru::default();
        let mut model: VecDeque<(String, usize)> = VecDeque::new();
        let cap = 40;
        let mut seed: u64 = 7;
        for step in 0..5000u32 {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let key = format!("k{}", (seed >> 33) % 30);
            let len = ((seed >> 20) % 7) as usize + 1;
            if (seed >> 40).is_multiple_of(3) {
                let got = lru.get(&key);
                if let Some(pos) = model.iter().position(|(k, _)| *k == key) {
                    let e = model.remove(pos).unwrap();
                    model.push_back(e);
                    assert!(got.is_some(), "step {step}: {key} 가 있어야 한다");
                } else {
                    assert!(got.is_none(), "step {step}: {key} 가 없어야 한다");
                }
            } else {
                lru.put(&key, step, len, 6, cap);
                if let Some(pos) = model.iter().position(|(k, _)| *k == key) {
                    model.remove(pos);
                }
                if len <= 6 {
                    model.push_back((key.clone(), len));
                    while model.iter().map(|(_, l)| l).sum::<usize>() > cap {
                        model.pop_front();
                    }
                }
            }
            let expect: usize = model.iter().map(|(_, l)| l).sum();
            assert_eq!(lru.bytes(), expect, "step {step}");
            assert_eq!(lru.len(), model.len(), "step {step}");
            for (k, _) in &model {
                assert!(lru.contains_key(k), "step {step}: {k}");
            }
            assert!(lru.order_len() <= lru.len() * 2 + 65, "낡은 자리가 쌓인다");
        }
    }

    #[test]
    fn trim_compacts_the_order_and_clear_empties() {
        let mut lru: ByteLru<u8> = ByteLru::default();
        for i in 0..10 {
            lru.put(&format!("k{i}"), 0, 10, 100, 1000);
        }
        for _ in 0..20 {
            lru.get("k3");
        }
        lru.trim(30);
        assert_eq!(lru.bytes(), 30);
        assert!(lru.contains_key("k3"), "최근에 쓴 것은 남는다");
        assert_eq!(lru.order_len(), lru.len());
        lru.clear();
        assert!(lru.is_empty() && lru.order_len() == 0 && lru.bytes() == 0);
    }
}

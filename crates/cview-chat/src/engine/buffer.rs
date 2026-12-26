//! 엔진 메시지 버퍼 — 받은 배치를 `Arc` 묶음째 보관해 내보내는 이벤트와 같은 할당을 나눈다(36차).
//!
//! 예전엔 배치마다 메시지를 통째로 복제해(프로필·배지·extras·이모티콘 표까지) 버퍼에 넣고 원본은 이벤트로 내보냈고, 배치
//! 안 중복을 거르려 id 를 한 번 더 복제해 따로 집합을 만들었다. 이제 디듑을 마친 배치를 `Arc<Vec<_>>` 하나로 만들어 버퍼
//! 묶음과 이벤트가 함께 쥔다. 가리기(cmd 94008·HIDDEN 재수신)처럼 버퍼 안 메시지를 고칠 때만 그 묶음을 `Arc::make_mut`
//! 으로 떼어 낸다 — 소비자가 아직 같은 묶음을 쥐고 있으면 그때 그 묶음(배치 하나)만 복제되고, 소비자가 받은 값은 예전처럼
//! 그대로다. 보관 순서·상한(넘으면 앞에서 정확히 `max` 개가 되게 자른다)·id 디듑 규칙은 예전과 같다.

use std::collections::{HashSet, VecDeque};
use std::sync::Arc;

use cview_core::models::chat::ChatMessage;

#[derive(Debug, Default)]
pub(super) struct MessageBuffer {
    chunks: VecDeque<Arc<Vec<ChatMessage>>>,
    len: usize,
    /// 버퍼 안의 비어 있지 않은 id 집합(디듑 미러). append·trim·clear·remove 가 함께 갱신한다.
    ids: HashSet<String>,
}

impl MessageBuffer {
    pub(super) fn len(&self) -> usize {
        self.len
    }

    pub(super) fn clear(&mut self) {
        self.chunks.clear();
        self.ids.clear();
        self.len = 0;
    }

    pub(super) fn contains_id(&self, id: &str) -> bool {
        self.ids.contains(id)
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = &ChatMessage> {
        self.chunks.iter().flat_map(|c| c.iter())
    }

    pub(super) fn to_vec(&self) -> Vec<ChatMessage> {
        let mut out = Vec::with_capacity(self.len);
        for chunk in &self.chunks {
            out.extend(chunk.iter().cloned());
        }
        out
    }

    /// `id` 가 처음 나오는 메시지.
    pub(super) fn get(&self, id: &str) -> Option<&ChatMessage> {
        self.iter().find(|m| m.id == id)
    }

    /// `id` 가 처음 나오는 메시지를 고칠 수 있게 — 그 묶음을 다른 소유자(이벤트 소비자)와 떼어 낸다.
    pub(super) fn get_mut(&mut self, id: &str) -> Option<&mut ChatMessage> {
        let (ci, mi) = self
            .chunks
            .iter()
            .enumerate()
            .find_map(|(ci, c)| c.iter().position(|m| m.id == id).map(|mi| (ci, mi)))?;
        Arc::make_mut(&mut self.chunks[ci]).get_mut(mi)
    }

    /// 버퍼에 없는 id(빈 id 는 늘 통과)만 남겨 붙이고, 붙인 배치를 이벤트로 내보낼 `Arc` 로 돌려준다. 배치 안 중복은 처음
    /// 것만 남는다. 길이가 `max + slack` 을 넘으면 앞에서부터 잘라 정확히 `max` 개를 남긴다.
    pub(super) fn append(
        &mut self,
        new_messages: Vec<ChatMessage>,
        max: usize,
        slack: usize,
    ) -> Arc<Vec<ChatMessage>> {
        let ids = &mut self.ids;
        // 디듑 집합에 바로 넣는다 — 붙일 메시지의 id 는 어차피 들어가야 하고, 배치 안 두 번째 같은 id 는 여기서 걸린다.
        let fresh: Vec<ChatMessage> = new_messages
            .into_iter()
            .filter(|m| m.id.is_empty() || (!ids.contains(&m.id) && ids.insert(m.id.clone())))
            .collect();
        let fresh = Arc::new(fresh);
        if fresh.is_empty() {
            return fresh;
        }
        self.len += fresh.len();
        self.chunks.push_back(fresh.clone());
        if self.len > max + slack {
            self.trim_front(self.len - max);
        }
        fresh
    }

    /// 앞에서 `count` 개를 지운다(축출될 id 도 디듑 집합에서 뺀다).
    fn trim_front(&mut self, mut count: usize) {
        while count > 0 {
            let Some(front) = self.chunks.front_mut() else {
                break;
            };
            if front.len() <= count {
                for m in front.iter().filter(|m| !m.id.is_empty()) {
                    self.ids.remove(&m.id);
                }
                count -= front.len();
                self.len -= front.len();
                self.chunks.pop_front();
            } else {
                let chunk = Arc::make_mut(front);
                for m in chunk[..count].iter().filter(|m| !m.id.is_empty()) {
                    self.ids.remove(&m.id);
                }
                chunk.drain(..count);
                self.len -= count;
                count = 0;
            }
        }
    }

    #[cfg(test)]
    pub(super) fn remove(&mut self, id: &str) {
        for ci in 0..self.chunks.len() {
            if let Some(mi) = self.chunks[ci].iter().position(|m| m.id == id) {
                let chunk = Arc::make_mut(&mut self.chunks[ci]);
                chunk.remove(mi);
                if chunk.is_empty() {
                    self.chunks.remove(ci);
                }
                self.len -= 1;
                self.ids.remove(id);
                return;
            }
        }
    }
}
